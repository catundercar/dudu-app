use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::watch;

use crate::event_bus::{EventBus, GatewayEvent};
use crate::shell_env::ResolvedEnv;
use crate::workbench::policy::{evaluate_target, PolicyContext, PolicyDecision};
use crate::workbench::preview::serve_preview_request;
use crate::workbench::protocol::{
    decode_request_line, encode_response_line, BoundsRect, DomainClass, HostRole, LeaseHolder,
    PageSession, WppActor, WppError, WppErrorCode, WppRequest, WppResponse, WPP_PROTOCOL_VERSION,
};
use crate::workbench::socket::{send_wpp_request, ReplayDedupeWindow, SocketStartOutcome};
use crate::workbench::{load_persisted_state, WorkbenchManager};

#[test]
fn wpp_ndjson_encode_decode_roundtrip_and_validation() {
    let raw = r#"{"wpp":1,"id":"req-1","op":"open","sessionId":"wb_abc","args":{"url":"http://localhost:5173"},"deadline_ms":5000}"#;
    let decoded = decode_request_line(raw).expect("valid WPP request must decode");
    assert_eq!(decoded.wpp, WPP_PROTOCOL_VERSION);
    assert_eq!(decoded.id, "req-1");
    assert_eq!(decoded.op, "open");
    assert_eq!(decoded.resolved_session_id().as_deref(), Some("wb_abc"));
    assert_eq!(decoded.deadline_ms, Some(5000));

    let resp = WppResponse::ok("req-1", json!({ "sessionId": "wb_abc" }));
    let encoded = encode_response_line(&resp).expect("response must encode");
    assert!(encoded.ends_with('\n'));
    let parsed: WppResponse = serde_json::from_str(encoded.trim()).unwrap();
    assert_eq!(parsed, resp);

    // Unsupported version rejected
    let bad_ver = decode_request_line(r#"{"wpp":99,"id":"r2","op":"ls"}"#).unwrap_err();
    assert_eq!(bad_ver.code, WppErrorCode::InvalidRequest);

    // Empty / invalid JSON / empty op rejected
    assert_eq!(
        decode_request_line("   ").unwrap_err().code,
        WppErrorCode::InvalidRequest
    );
    assert_eq!(
        decode_request_line("{not json").unwrap_err().code,
        WppErrorCode::InvalidRequest
    );
    assert_eq!(
        decode_request_line(r#"{"wpp":1,"id":"r3","op":"  "}"#)
            .unwrap_err()
            .code,
        WppErrorCode::InvalidRequest
    );
}

#[test]
fn d3_policy_allows_loopback_and_project_files_blocks_dangerous_and_flags_external() {
    let tmp = tempfile::Builder::new()
        .prefix("wbpol")
        .tempdir_in("/tmp")
        .unwrap();
    let proj_dir = tmp.path().join("project-a");
    let outside_dir = tmp.path().join("outside");
    std::fs::create_dir_all(&proj_dir).unwrap();
    std::fs::create_dir_all(&outside_dir).unwrap();

    let report_html = proj_dir.join("report.html");
    let secret_env = proj_dir.join(".env");
    let outside_html = outside_dir.join("leak.html");
    std::fs::write(&report_html, "<h1>ok</h1>").unwrap();
    std::fs::write(&secret_env, "TOKEN=secret").unwrap();
    std::fs::write(&outside_html, "<h1>nope</h1>").unwrap();

    let mut ctx = PolicyContext {
        allowed_local_roots: vec![proj_dir.clone()],
        allowed_external_hosts: HashSet::new(),
        home_dir: Some(tmp.path().to_path_buf()),
    };

    // 1. Loopback URLs & shorthands allowed
    for target in [
        "http://localhost:5173/app",
        "http://127.0.0.1:3000",
        "http://[::1]:8080/health",
        ":5173",
        "localhost:4000/docs",
    ] {
        match evaluate_target(target, &ctx) {
            PolicyDecision::Allow(ok) => {
                assert_eq!(ok.domain_class, DomainClass::Loopback, "target={target}");
                assert!(!ok.needs_confirmation);
            }
            other => panic!("expected loopback allow for {target}, got {other:?}"),
        }
    }

    // 2. about:blank allowed
    match evaluate_target("about:blank", &ctx) {
        PolicyDecision::Allow(ok) => assert_eq!(ok.domain_class, DomainClass::AboutBlank),
        other => panic!("expected about:blank allow, got {other:?}"),
    }

    // 3. Project-scoped local file allowed (bare path & file:// URL)
    match evaluate_target(&report_html.to_string_lossy(), &ctx) {
        PolicyDecision::Allow(ok) => {
            assert_eq!(ok.domain_class, DomainClass::LocalFile);
            assert!(!ok.needs_confirmation);
            assert!(ok.normalized_url.starts_with("file://"));
            assert_eq!(
                ok.local_path,
                Some(std::fs::canonicalize(&report_html).unwrap())
            );
        }
        other => panic!("expected project file allow, got {other:?}"),
    }
    let file_url = reqwest::Url::from_file_path(&report_html)
        .unwrap()
        .to_string();
    assert!(matches!(
        evaluate_target(&file_url, &ctx),
        PolicyDecision::Allow(_)
    ));

    // 4. Dangerous schemes, credentials spoofing, control chars, out-of-bounds & sensitive files denied
    let outside_file_url = reqwest::Url::from_file_path(&outside_html)
        .unwrap()
        .to_string();
    let traversal = format!("{}/../outside/leak.html", proj_dir.display());
    for blocked in [
        "javascript:alert(1)",
        "JAVASCRIPT:void(0)",
        "vbscript:msgbox(1)",
        "data:text/html,<script>alert(1)</script>",
        "ftp://localhost/file",
        "tauri://localhost/index.html",
        "http://localhost@evil.example/steal",
        "http://localhost:5173/\r\nX-Inject: 1",
        "file://evil.example/etc/passwd",
        &outside_html.to_string_lossy(),
        &outside_file_url,
        &traversal,
        &secret_env.to_string_lossy(),
    ] {
        match evaluate_target(blocked, &ctx) {
            PolicyDecision::Deny(err) => {
                assert_eq!(err.code, WppErrorCode::PolicyDenied, "target={blocked}");
            }
            other => panic!("expected policy_denied for {blocked}, got {other:?}"),
        }
    }

    // 5. External domain requires confirmation by default, then allows once whitelisted
    match evaluate_target("https://example.com/docs", &ctx) {
        PolicyDecision::NeedsConfirmation(conf) => {
            assert!(conf.needs_confirmation);
            assert_eq!(conf.domain_class, DomainClass::External);
            assert_eq!(conf.host, "example.com");
        }
        other => panic!("expected needs_confirmation for example.com, got {other:?}"),
    }
    assert!(matches!(
        evaluate_target("http://192.168.1.50:3000", &ctx),
        PolicyDecision::NeedsConfirmation(_)
    ));

    ctx.allowed_external_hosts.insert("example.com".to_string());
    match evaluate_target("https://example.com/docs", &ctx) {
        PolicyDecision::Allow(ok) => {
            assert_eq!(ok.domain_class, DomainClass::External);
            assert!(!ok.needs_confirmation);
        }
        other => panic!("expected whitelisted external allow, got {other:?}"),
    }
}

#[test]
fn d3_local_file_policy_strictly_scoped_to_target_project_root_only() {
    let tmp = tempfile::Builder::new()
        .prefix("wbd3")
        .tempdir_in("/tmp")
        .unwrap();
    let home_dir = tmp.path().join("home");
    let ledger_home = home_dir.join(".dudu");
    let pms_dir = ledger_home.join("pms");
    let proj_a = tmp.path().join("repos").join("project-a");
    let proj_b = tmp.path().join("repos").join("project-b");
    let memory_dir = ledger_home.join("memory");
    let tmp_att_dir = ledger_home.join("tmp").join("attachments");
    let ledger_proj_dir = ledger_home.join("projects").join("project-a");
    let uploads_dir = home_dir.join(".cache").join("herdr").join("uploads");

    for dir in [
        &pms_dir,
        &proj_a,
        &proj_b,
        &memory_dir,
        &tmp_att_dir,
        &ledger_proj_dir,
        &uploads_dir,
    ] {
        std::fs::create_dir_all(dir).unwrap();
    }

    std::fs::write(
        pms_dir.join("project-a.json"),
        json!({
            "name": "pm-project-a",
            "slug": "project-a",
            "folders": [{ "path": proj_a.to_string_lossy() }]
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        pms_dir.join("project-b.json"),
        json!({
            "name": "pm-project-b",
            "slug": "project-b",
            "repo": proj_b.to_string_lossy()
        })
        .to_string(),
    )
    .unwrap();

    let proj_a_html = proj_a.join("index.html");
    let proj_b_html = proj_b.join("secret.html");
    let memory_html = memory_dir.join("notes.html");
    let upload_html = uploads_dir.join("upload.html");
    let att_html = tmp_att_dir.join("shot.html");
    let ledger_doc = ledger_proj_dir.join("report.html");
    for f in [
        &proj_a_html,
        &proj_b_html,
        &memory_html,
        &upload_html,
        &att_html,
        &ledger_doc,
    ] {
        std::fs::write(f, "<h1>test</h1>").unwrap();
    }

    let env = ResolvedEnv {
        home_dir,
        ledger_home,
        ..Default::default()
    };

    let mgr = WorkbenchManager::new(EventBus::new());
    mgr.set_resolved_env(env);

    // 1. Project A's own workspace file is allowed and receives a dudu-wb previewUrl.
    let ok_resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "d3-ok".into(),
        op: "open".into(),
        session: None,
        args: json!({
            "path": proj_a_html.to_string_lossy(),
            "projectSlug": "project-a"
        }),
        actor: None,
        deadline_ms: None,
    });
    assert!(ok_resp.ok, "project-a own file should be allowed: {:?}", ok_resp.error);
    let preview_url = ok_resp
        .result
        .unwrap()
        .get("previewUrl")
        .and_then(|v| v.as_str())
        .unwrap()
        .to_string();
    assert!(
        preview_url.contains("/session/wb_") && preview_url.ends_with("/index.html"),
        "expected validated previewUrl, got {preview_url}"
    );

    // 2. Cross-project file, ledger memory/tmp/projects, and uploads MUST all be denied!
    for forbidden in [&proj_b_html, &memory_html, &upload_html, &att_html, &ledger_doc] {
        let resp = mgr.handle_request(WppRequest {
            wpp: 1,
            id: "d3-deny".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "path": forbidden.to_string_lossy(),
                "projectSlug": "project-a"
            }),
            actor: None,
            deadline_ms: None,
        });
        assert!(
            !resp.ok,
            "expected policy_denied for out-of-project path {}",
            forbidden.display()
        );
        assert_eq!(resp.error.unwrap().code, WppErrorCode::PolicyDenied);
    }

    // 3. Without projectSlug, local files MUST be denied (never fall back to global roots).
    let no_proj = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "d3-noproj".into(),
        op: "open".into(),
        session: None,
        args: json!({ "path": proj_a_html.to_string_lossy() }),
        actor: None,
        deadline_ms: None,
    });
    assert!(!no_proj.ok);
    assert_eq!(no_proj.error.unwrap().code, WppErrorCode::PolicyDenied);
}

#[test]
fn local_preview_endpoint_serves_validated_project_html_and_assets_blocks_traversal_and_secrets() {
    let tmp = tempfile::Builder::new()
        .prefix("wbprv")
        .tempdir_in("/tmp")
        .unwrap();
    let proj_a = tmp.path().join("project-a");
    let report_dir = proj_a.join("report");
    let proj_b = tmp.path().join("project-b");
    std::fs::create_dir_all(&report_dir).unwrap();
    std::fs::create_dir_all(&proj_b).unwrap();

    let index_html = report_dir.join("index.html");
    let style_css = report_dir.join("style.css");
    let secret_env = proj_a.join(".env");
    let other_html = proj_b.join("other.html");

    std::fs::write(&index_html, "<html><body>preview-ok</body></html>").unwrap();
    std::fs::write(&style_css, "body { color: inherit; }").unwrap();
    std::fs::write(&secret_env, "SECRET=1").unwrap();
    std::fs::write(&other_html, "<html>other</html>").unwrap();

    let mgr = WorkbenchManager::new(EventBus::new());
    mgr.set_project_local_roots("project-a", vec![proj_a.clone()]);

    let open = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "prv-open".into(),
        op: "open".into(),
        session: None,
        args: json!({
            "path": index_html.to_string_lossy(),
            "projectSlug": "project-a"
        }),
        actor: None,
        deadline_ms: None,
    });
    assert!(open.ok, "open failed: {:?}", open.error);
    let sid = open
        .result
        .unwrap()
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap()
        .to_string();

    // Entry HTML served with text/html
    let html_res = serve_preview_request(&mgr, &format!("/session/{sid}/index.html"));
    assert_eq!(html_res.status, 200);
    assert_eq!(html_res.content_type, "text/html; charset=utf-8");
    assert_eq!(
        String::from_utf8(html_res.body).unwrap(),
        "<html><body>preview-ok</body></html>"
    );

    // Sibling CSS asset inside same project root served with text/css
    let css_res = serve_preview_request(&mgr, &format!("/session/{sid}/style.css"));
    assert_eq!(css_res.status, 200);
    assert_eq!(css_res.content_type, "text/css; charset=utf-8");
    assert_eq!(
        String::from_utf8(css_res.body).unwrap(),
        "body { color: inherit; }"
    );

    // Traversal, encoded traversal, and sensitive .env blocked with 403
    for bad_path in [
        format!("/session/{sid}/../.env"),
        format!("/session/{sid}/%2e%2e/.env"),
        format!("/session/{sid}/../../project-b/other.html"),
    ] {
        let res = serve_preview_request(&mgr, &bad_path);
        assert_eq!(res.status, 403, "path={bad_path}");
    }

    // Unknown session returns 404
    assert_eq!(
        serve_preview_request(&mgr, "/session/wb_unknown/index.html").status,
        404
    );

    // Closing session revokes preview access
    let _ = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "prv-close".into(),
        op: "close".into(),
        session: Some(sid.clone()),
        args: json!({}),
        actor: None,
        deadline_ms: None,
    });
    assert_eq!(
        serve_preview_request(&mgr, &format!("/session/{sid}/index.html")).status,
        404
    );
}

#[test]
fn page_session_lifecycle_reuse_isolation_and_pending_events() {
    let bus = EventBus::new();
    let mut rx = bus.subscribe();
    let mgr = WorkbenchManager::new(bus);

    // 1. Open creates session, records pending automatically, & emits intent with instanceId
    let open_resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "r1".into(),
        op: "open".into(),
        session: None,
        args: json!({
            "url": "http://localhost:5173",
            "title": "Dev App",
            "projectSlug": "demo",
            "focus": false,
            "reuse": true
        }),
        actor: Some(WppActor {
            kind: "agent".into(),
            task: Some("t-1".into()),
            terminal: Some("hc:t1".into()),
            project: Some("demo".into()),
        }),
        deadline_ms: None,
    });
    assert!(open_resp.ok, "open failed: {:?}", open_resp.error);
    let res1 = open_resp.result.unwrap();
    let sid = res1
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap()
        .to_string();
    assert!(sid.starts_with("wb_"));
    assert_eq!(res1.get("reused").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(res1.get("viewer").and_then(|v| v.as_str()), Some("none"));
    assert_eq!(res1.get("queued").and_then(|v| v.as_bool()), Some(true));

    let (_seq, ev1) = rx.try_recv().unwrap();
    let GatewayEvent::Workbench(ev1_val) = ev1 else {
        panic!("expected Workbench event");
    };
    assert_eq!(ev1_val.get("op").and_then(|v| v.as_str()), Some("open"));
    assert_eq!(
        ev1_val.get("sessionId").and_then(|v| v.as_str()),
        Some(sid.as_str())
    );
    assert_eq!(
        ev1_val.get("instanceId").and_then(|v| v.as_str()),
        Some(mgr.instance_id())
    );

    // Calling record_pending_event_if_unready again is idempotent (dedupes by instanceId+eventId)
    mgr.record_pending_event_if_unready(ev1_val.clone());
    assert!(!mgr.is_viewer_ready());
    let drained = mgr.take_pending_events();
    assert_eq!(drained.len(), 1);
    assert!(mgr.is_viewer_ready());
    assert!(mgr.take_pending_events().is_empty());

    // 2. Open with reuse=true on same project + url reuses session & bumps epoch/reloadNonce
    let reuse_resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "r2".into(),
        op: "open".into(),
        session: None,
        args: json!({
            "url": "http://localhost:5173/",
            "projectSlug": "pm-demo",
            "reuse": true
        }),
        actor: None,
        deadline_ms: None,
    });
    assert!(reuse_resp.ok);
    let res2 = reuse_resp.result.unwrap();
    assert_eq!(
        res2.get("sessionId").and_then(|v| v.as_str()),
        Some(sid.as_str())
    );
    assert_eq!(res2.get("reused").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(res2.get("viewer").and_then(|v| v.as_str()), Some("gui"));
    assert_eq!(res2.get("queued").and_then(|v| v.as_bool()), Some(false));

    // 3. Open with reuse=false creates a separate session
    let second_resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "r3".into(),
        op: "open".into(),
        session: None,
        args: json!({
            "url": "http://localhost:5173/",
            "projectSlug": "demo",
            "reuse": false
        }),
        actor: None,
        deadline_ms: None,
    });
    assert!(second_resp.ok);
    let sid2 = second_resp
        .result
        .unwrap()
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap()
        .to_string();
    assert_ne!(sid, sid2);

    // 4. ls filters by project
    let ls_resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "r4".into(),
        op: "ls".into(),
        session: None,
        args: json!({ "projectSlug": "demo" }),
        actor: None,
        deadline_ms: None,
    });
    assert!(ls_resp.ok);
    assert_eq!(
        ls_resp.result.unwrap().get("count").and_then(|v| v.as_u64()),
        Some(2)
    );

    let ls_other = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "r4b".into(),
        op: "ls".into(),
        session: None,
        args: json!({ "projectSlug": "other-proj" }),
        actor: None,
        deadline_ms: None,
    });
    assert_eq!(
        ls_other
            .result
            .unwrap()
            .get("count")
            .and_then(|v| v.as_u64()),
        Some(0)
    );

    // 5. Cross-project actor cannot navigate another project's session
    let cross_resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "r5".into(),
        op: "navigate".into(),
        session: Some(sid.clone()),
        args: json!({ "url": "http://localhost:5173/settings" }),
        actor: Some(WppActor {
            kind: "agent".into(),
            task: Some("t-other".into()),
            terminal: None,
            project: Some("other-proj".into()),
        }),
        deadline_ms: None,
    });
    assert!(!cross_resp.ok);
    assert_eq!(cross_resp.error.unwrap().code, WppErrorCode::PolicyDenied);

    // 6. Navigate, reload, show, close succeed in order
    let nav_resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "r6".into(),
        op: "navigate".into(),
        session: Some(sid.clone()),
        args: json!({ "url": "http://localhost:5173/settings" }),
        actor: None,
        deadline_ms: None,
    });
    assert!(nav_resp.ok);
    assert_eq!(
        mgr.get_session(&sid).unwrap().url,
        "http://localhost:5173/settings"
    );

    let reload_resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "r7".into(),
        op: "reload".into(),
        session: Some(sid.clone()),
        args: json!({ "hard": true }),
        actor: None,
        deadline_ms: None,
    });
    assert!(reload_resp.ok);
    assert!(
        reload_resp
            .result
            .unwrap()
            .get("reloadNonce")
            .and_then(|v| v.as_u64())
            .unwrap()
            >= 2
    );

    let show_resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "r8".into(),
        op: "show".into(),
        session: Some(sid.clone()),
        args: json!({ "focus": true }),
        actor: None,
        deadline_ms: None,
    });
    assert!(show_resp.ok);

    // Layer 2 op returns host_unsupported
    let snap_resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "r9".into(),
        op: "snapshot".into(),
        session: Some(sid.clone()),
        args: json!({}),
        actor: None,
        deadline_ms: None,
    });
    assert!(!snap_resp.ok);
    assert_eq!(
        snap_resp.error.unwrap().code,
        WppErrorCode::HostUnsupported
    );

    // Close removes session
    let close_resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "r10".into(),
        op: "close".into(),
        session: Some(sid.clone()),
        args: json!({}),
        actor: None,
        deadline_ms: None,
    });
    assert!(close_resp.ok);
    assert!(mgr.get_session(&sid).is_none());

    let missing_resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "r11".into(),
        op: "show".into(),
        session: Some(sid),
        args: json!({}),
        actor: None,
        deadline_ms: None,
    });
    assert!(!missing_resp.ok);
    assert_eq!(missing_resp.error.unwrap().code, WppErrorCode::NoSession);
}

#[test]
fn workbench_managers_generate_distinct_instance_ids_on_every_startup() {
    let m1 = WorkbenchManager::new(EventBus::new());
    let m2 = WorkbenchManager::new(EventBus::new());
    assert!(m1.instance_id().starts_with("wbi_"));
    assert!(m2.instance_id().starts_with("wbi_"));
    assert_ne!(m1.instance_id(), m2.instance_id());
}

#[cfg(unix)]
#[tokio::test]
async fn unix_socket_refuses_to_replace_regular_file_symlink_or_busy_live_listener() {
    use std::os::unix::fs::{symlink, MetadataExt};
    use tokio::net::UnixListener;

    let tmp = tempfile::Builder::new()
        .prefix("wbsafe")
        .tempdir_in("/tmp")
        .unwrap();
    let run_dir = tmp.path().join("run");
    std::fs::create_dir_all(&run_dir).unwrap();

    // 1. Regular file at workbench.sock MUST NEVER be deleted or replaced.
    let reg_sock = run_dir.join("workbench.sock");
    std::fs::write(&reg_sock, b"precious-regular-file").unwrap();
    let mgr1 = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (_tx1, rx1) = watch::channel(false);
    let err1 = mgr1
        .start_control_socket(reg_sock.clone(), HostRole::Gui, rx1)
        .await
        .expect_err("must refuse to replace regular file");
    assert!(err1.contains("non-socket"), "unexpected error: {err1}");
    assert_eq!(
        std::fs::read(&reg_sock).unwrap(),
        b"precious-regular-file"
    );

    // 2. Symlink at workbench.sock MUST NEVER be deleted or replaced.
    let sym_target = tmp.path().join("target.txt");
    std::fs::write(&sym_target, b"keep-me").unwrap();
    let sym_sock = run_dir.join("symlink.sock");
    symlink(&sym_target, &sym_sock).unwrap();
    let mgr2 = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (_tx2, rx2) = watch::channel(false);
    let err2 = mgr2
        .start_control_socket(sym_sock.clone(), HostRole::Gui, rx2)
        .await
        .expect_err("must refuse to replace symlink");
    assert!(err2.contains("non-socket"), "unexpected error: {err2}");
    assert!(std::fs::symlink_metadata(&sym_sock)
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(std::fs::read(&sym_target).unwrap(), b"keep-me");

    // 3. Slow / unresponsive LIVE UnixListener MUST NEVER be unlinked on ping timeout.
    let slow_sock = run_dir.join("slow.sock");
    let listener = UnixListener::bind(&slow_sock).unwrap();
    let orig_ino = std::fs::symlink_metadata(&slow_sock).unwrap().ino();
    let slow_task = tokio::spawn(async move {
        if let Ok((_stream, _)) = listener.accept().await {
            // Deliberately hold connection open without replying so ping times out.
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });

    let mgr3 = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (_tx3, rx3) = watch::channel(false);
    let err3 = mgr3
        .start_control_socket(slow_sock.clone(), HostRole::Daemon, rx3)
        .await
        .expect_err("must refuse to unlink slow live listener");
    assert!(err3.contains("refusing to unlink"), "unexpected error: {err3}");
    assert!(slow_sock.exists(), "slow live socket must remain intact");
    assert_eq!(
        std::fs::symlink_metadata(&slow_sock).unwrap().ino(),
        orig_ino
    );
    slow_task.abort();
}

#[cfg(unix)]
#[tokio::test]
async fn unix_socket_0600_roundtrip_stale_socket_cleanup_and_single_instance_forwarding() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = tempfile::Builder::new()
        .prefix("wbsk")
        .tempdir_in("/tmp")
        .unwrap();
    let run_dir = tmp.path().join("run");
    let sock_path: PathBuf = run_dir.join("workbench.sock");

    // Seed a GENUINE stale Unix domain socket (bound then dropped -> ConnectionRefused).
    std::fs::create_dir_all(&run_dir).unwrap();
    {
        let _dead_listener = std::os::unix::net::UnixListener::bind(&sock_path).unwrap();
    }
    assert!(sock_path.exists());

    let bus_gui = EventBus::new();
    let mgr_gui = Arc::new(WorkbenchManager::new(bus_gui.clone()));
    let (shutdown_gui_tx, shutdown_gui_rx) = watch::channel(false);

    let outcome1 = mgr_gui
        .start_control_socket(sock_path.clone(), HostRole::Gui, shutdown_gui_rx)
        .await
        .expect("primary socket start should succeed after genuine stale socket cleanup");
    assert_eq!(
        outcome1,
        SocketStartOutcome::BoundPrimary {
            path: sock_path.clone()
        }
    );

    // Verify 0700 parent dir and 0600 socket permissions.
    let dir_mode = std::fs::metadata(&run_dir).unwrap().permissions().mode() & 0o777;
    let sock_mode = std::fs::metadata(&sock_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(dir_mode, 0o700, "run dir must be 0700");
    assert_eq!(sock_mode, 0o600, "workbench.sock must be 0600");

    // Start a second instance (daemon) on the same socket path: must follow without clobbering.
    let bus_daemon = EventBus::new();
    let mut daemon_rx = bus_daemon.subscribe();
    let mgr_daemon = Arc::new(WorkbenchManager::new(bus_daemon));
    let (shutdown_daemon_tx, shutdown_daemon_rx) = watch::channel(false);

    let outcome2 = mgr_daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, shutdown_daemon_rx)
        .await
        .expect("follower socket start should succeed");
    assert!(matches!(
        outcome2,
        SocketStartOutcome::FollowingPeer {
            peer_role: Some(ref role),
            ..
        } if role == "gui"
    ));

    tokio::time::sleep(Duration::from_millis(60)).await;

    // 1. Ping over Unix socket
    let ping = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "p1".into(),
            op: "ping".into(),
            session: None,
            args: json!({}),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .expect("ping roundtrip");
    assert!(ping.ok);
    let ping_res = ping.result.unwrap();
    assert_eq!(ping_res.get("role").and_then(|v| v.as_str()), Some("gui"));
    assert_eq!(
        ping_res.get("instanceId").and_then(|v| v.as_str()),
        Some(mgr_gui.instance_id())
    );

    // 2. Open over Unix socket -> returns sessionId and propagates to follower EventBus
    let open = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "o1".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://127.0.0.1:5173/preview",
                "title": "Preview",
                "projectSlug": "demo"
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .expect("open roundtrip");
    assert!(open.ok);
    let sid = open
        .result
        .unwrap()
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap()
        .to_string();

    let (_seq, forwarded) = tokio::time::timeout(Duration::from_secs(2), daemon_rx.recv())
        .await
        .expect("follower should receive forwarded workbench event")
        .unwrap();
    let GatewayEvent::Workbench(fwd_val) = forwarded else {
        panic!("expected Workbench event on follower");
    };
    assert_eq!(fwd_val.get("op").and_then(|v| v.as_str()), Some("open"));
    assert_eq!(
        fwd_val.get("sessionId").and_then(|v| v.as_str()),
        Some(sid.as_str())
    );

    // 3. External domain returns needs_confirmation over socket
    let ext = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "e1".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "https://example.com" }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .expect("external open roundtrip");
    assert!(!ext.ok);
    let ext_err = ext.error.unwrap();
    assert_eq!(ext_err.code, WppErrorCode::NeedsConfirmation);
    assert_eq!(
        ext_err
            .details
            .as_ref()
            .and_then(|d| d.get("needsConfirmation"))
            .and_then(|v| v.as_bool()),
        Some(true)
    );

    // 4. Close session over socket
    let close = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "c1".into(),
            op: "close".into(),
            session: Some(sid),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .expect("close roundtrip");
    assert!(close.ok);

    // 5. Follower shutdown does NOT remove primary's socket; primary shutdown DOES remove it.
    let _ = shutdown_daemon_tx.send(true);
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(
        sock_path.exists(),
        "follower shutdown must not unlink primary socket"
    );

    let _ = shutdown_gui_tx.send(true);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(!sock_path.exists(), "primary shutdown must unlink owned socket");
}

#[cfg(unix)]
#[tokio::test]
async fn daemon_open_queued_then_gui_subscribe_flushes_pending_updates_viewer_and_preserves_sessions_on_failover() {
    let tmp = tempfile::Builder::new()
        .prefix("wbfail")
        .tempdir_in("/tmp")
        .unwrap();
    let sock_path = tmp.path().join("run").join("workbench.sock");

    // 1. Start daemon first (no GUI viewer yet).
    let mgr_daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (daemon_shutdown_tx, daemon_shutdown_rx) = watch::channel(false);
    let daemon_out = mgr_daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, daemon_shutdown_rx)
        .await
        .expect("daemon binds primary");
    assert_eq!(
        daemon_out,
        SocketStartOutcome::BoundPrimary {
            path: sock_path.clone()
        }
    );

    // 2. Agent opens 2 sessions while GUI is offline -> both report viewer=none, queued=true.
    let o1 = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "d1".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/one",
                "projectSlug": "demo",
                "reuse": false
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(o1.ok);
    let r1 = o1.result.unwrap();
    assert_eq!(r1["viewer"], "none");
    assert_eq!(r1["queued"], true);
    let sid1 = r1["sessionId"].as_str().unwrap().to_string();

    let o2 = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "d2".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/two",
                "projectSlug": "demo",
                "reuse": false
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(o2.ok);
    let r2 = o2.result.unwrap();
    assert_eq!(r2["viewer"], "none");
    assert_eq!(r2["queued"], true);
    let sid2 = r2["sessionId"].as_str().unwrap().to_string();

    // 3. GUI starts and subscribes to daemon -> MUST receive both queued pending events
    //    AND update daemon's viewer status to "gui"!
    let mgr_gui = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (gui_shutdown_tx, gui_shutdown_rx) = watch::channel(false);
    let gui_out = mgr_gui
        .start_control_socket(sock_path.clone(), HostRole::Gui, gui_shutdown_rx)
        .await
        .expect("gui follows daemon");
    assert!(matches!(
        gui_out,
        SocketStartOutcome::FollowingPeer {
            peer_role: Some(ref role),
            ..
        } if role == "daemon"
    ));

    // Wait briefly for subscribe handshake + pending flush.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline && mgr_gui.list_sessions(None).len() < 2 {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;

    let gui_pending = mgr_gui.take_pending_events();
    assert_eq!(
        gui_pending.len(),
        2,
        "GUI must receive both queued pending events from daemon, got: {gui_pending:?}"
    );
    assert_eq!(gui_pending[0]["sessionId"], sid1);
    assert_eq!(gui_pending[1]["sessionId"], sid2);

    // Daemon must now report viewer="gui" and queued=false!
    let ls_while_gui_connected = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "ls-gui".into(),
            op: "ls".into(),
            session: None,
            args: json!({}),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(ls_while_gui_connected.ok);
    let ls_val = ls_while_gui_connected.result.unwrap();
    assert_eq!(ls_val["viewer"], "gui");
    assert_eq!(ls_val["count"], 2);

    let o3 = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "d3".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/three",
                "projectSlug": "demo",
                "reuse": false
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(o3.ok);
    let r3 = o3.result.unwrap();
    assert_eq!(r3["viewer"], "gui");
    assert_eq!(r3["queued"], false);
    let sid3 = r3["sessionId"].as_str().unwrap().to_string();

    // Wait for replicated event to reach GUI before daemon shuts down.
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline2 && mgr_gui.list_sessions(None).len() < 3 {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // 4. Daemon shuts down -> GUI automatically takes over workbench.sock preserving all 3 sessions!
    let _ = daemon_shutdown_tx.send(true);

    let failover_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    let mut gui_is_primary = false;
    while tokio::time::Instant::now() < failover_deadline {
        if let Ok(resp) = send_wpp_request(
            &sock_path,
            &WppRequest {
                wpp: 1,
                id: "ping-after".into(),
                op: "ping".into(),
                session: None,
                args: json!({}),
                actor: None,
                deadline_ms: None,
            },
        )
        .await
        {
            if resp.ok
                && resp
                    .result
                    .as_ref()
                    .and_then(|r| r.get("role"))
                    .and_then(|v| v.as_str())
                    == Some("gui")
            {
                gui_is_primary = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert!(gui_is_primary, "GUI must take over workbench.sock after daemon exits");

    // Verify all 3 existing sessions survive failover and old session_ids remain operable!
    let ls_after = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "ls-after".into(),
            op: "ls".into(),
            session: None,
            args: json!({}),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(ls_after.ok);
    assert_eq!(ls_after.result.unwrap()["count"], 3);

    let nav_old = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "nav-old".into(),
            op: "navigate".into(),
            session: Some(sid1.clone()),
            args: json!({ "url": "http://localhost:5173/one-updated" }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(
        nav_old.ok,
        "old daemon session_id must remain valid after GUI failover: {:?}",
        nav_old.error
    );

    let close_old = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "close-old".into(),
            op: "close".into(),
            session: Some(sid3),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(close_old.ok);

    let _ = gui_shutdown_tx.send(true);
    tokio::time::sleep(Duration::from_millis(60)).await;
}

#[test]
fn open_with_existing_session_and_path_uses_session_project_slug_for_d3_policy() {
    let tmp = tempfile::Builder::new()
        .prefix("wbopen")
        .tempdir_in("/tmp")
        .unwrap();
    let proj_a = tmp.path().join("project-a");
    let proj_b = tmp.path().join("project-b");
    std::fs::create_dir_all(&proj_a).unwrap();
    std::fs::create_dir_all(&proj_b).unwrap();

    let first_html = proj_a.join("first.html");
    let second_html = proj_a.join("second.html");
    let other_html = proj_b.join("secret.html");
    std::fs::write(&first_html, "<h1>1</h1>").unwrap();
    std::fs::write(&second_html, "<h1>2</h1>").unwrap();
    std::fs::write(&other_html, "<h1>secret</h1>").unwrap();

    let mgr = WorkbenchManager::new(EventBus::new());
    mgr.set_project_local_roots("project-a", vec![proj_a.clone()]);
    mgr.set_project_local_roots("project-b", vec![proj_b.clone()]);

    let open1 = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "op1".into(),
        op: "open".into(),
        session: None,
        args: json!({
            "path": first_html.to_string_lossy(),
            "projectSlug": "project-a"
        }),
        actor: None,
        deadline_ms: None,
    });
    assert!(open1.ok, "initial open failed: {:?}", open1.error);
    let sid = open1.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    // Reopen existing session passing ONLY session + path (without repeating projectSlug):
    // MUST inherit the session's owning project_slug for D3 validation.
    let open2 = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "op2".into(),
        op: "open".into(),
        session: Some(sid.clone()),
        args: json!({
            "path": second_html.to_string_lossy()
        }),
        actor: None,
        deadline_ms: None,
    });
    assert!(
        open2.ok,
        "open(session+path) within owning project should succeed: {:?}",
        open2.error
    );
    let r2 = open2.result.unwrap();
    assert_eq!(r2["reused"], true);
    assert!(r2["previewUrl"]
        .as_str()
        .unwrap()
        .ends_with("/second.html"));

    // Passing a path from project-b against project-a's session MUST still be denied.
    let open_cross = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "op3".into(),
        op: "open".into(),
        session: Some(sid),
        args: json!({
            "path": other_html.to_string_lossy()
        }),
        actor: None,
        deadline_ms: None,
    });
    assert!(!open_cross.ok);
    assert_eq!(open_cross.error.unwrap().code, WppErrorCode::PolicyDenied);
}

#[cfg(unix)]
#[tokio::test]
async fn concurrent_gui_and_daemon_startup_elects_one_primary_and_one_follower_20_of_20() {
    for round in 0..20 {
        let tmp = tempfile::Builder::new()
            .prefix("wbrace")
            .tempdir_in("/tmp")
            .unwrap();
        let sock_path = tmp.path().join("run").join("workbench.sock");

        // On even rounds, also seed a genuine stale socket to stress stale-cleanup under concurrency.
        if round % 2 == 0 {
            std::fs::create_dir_all(sock_path.parent().unwrap()).unwrap();
            let _dead = std::os::unix::net::UnixListener::bind(&sock_path).unwrap();
        }

        let (tx_gui, rx_gui) = watch::channel(false);
        let (tx_daemon, rx_daemon) = watch::channel(false);
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let start = |role, shutdown| {
            let barrier = barrier.clone();
            let path = sock_path.clone();
            let runtime = tokio::runtime::Handle::current();
            tokio::task::spawn_blocking(move || {
                let manager = Arc::new(WorkbenchManager::new(EventBus::new()));
                barrier.wait();
                runtime.block_on(manager.start_control_socket(path, role, shutdown))
            })
        };
        let (res_gui, res_daemon) = tokio::try_join!(
            start(HostRole::Gui, rx_gui),
            start(HostRole::Daemon, rx_daemon)
        )
        .unwrap();

        let out_gui = res_gui.unwrap_or_else(|e| panic!("round {round}: gui failed: {e}"));
        let out_daemon =
            res_daemon.unwrap_or_else(|e| panic!("round {round}: daemon failed: {e}"));

        let primaries = [
            matches!(out_gui, SocketStartOutcome::BoundPrimary { .. }),
            matches!(out_daemon, SocketStartOutcome::BoundPrimary { .. }),
        ]
        .into_iter()
        .filter(|&b| b)
        .count();
        let followers = [
            matches!(out_gui, SocketStartOutcome::FollowingPeer { .. }),
            matches!(out_daemon, SocketStartOutcome::FollowingPeer { .. }),
        ]
        .into_iter()
        .filter(|&b| b)
        .count();

        assert_eq!(
            primaries, 1,
            "round {round}: expected 1 primary, got gui={out_gui:?}, daemon={out_daemon:?}"
        );
        assert_eq!(
            followers, 1,
            "round {round}: expected 1 follower, got gui={out_gui:?}, daemon={out_daemon:?}"
        );

        // Verify socket actually serves WPP traffic cleanly
        let ping = send_wpp_request(
            &sock_path,
            &WppRequest {
                wpp: 1,
                id: format!("p-{round}"),
                op: "ping".into(),
                session: None,
                args: json!({}),
                actor: None,
                deadline_ms: None,
            },
        )
        .await
        .unwrap_or_else(|e| panic!("round {round}: ping failed: {e}"));
        assert!(ping.ok);

        let _ = tx_gui.send(true);
        let _ = tx_daemon.send(true);
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn gui_subscriber_disconnect_immediately_reverts_daemon_viewer_to_none_and_queues_open() {
    let tmp = tempfile::Builder::new()
        .prefix("wbdisc")
        .tempdir_in("/tmp")
        .unwrap();
    let sock_path = tmp.path().join("run").join("workbench.sock");

    let mgr_daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (daemon_tx, daemon_rx) = watch::channel(false);
    mgr_daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, daemon_rx)
        .await
        .expect("daemon binds primary");

    let mgr_gui = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (gui_tx, gui_rx) = watch::channel(false);
    mgr_gui
        .start_control_socket(sock_path.clone(), HostRole::Gui, gui_rx)
        .await
        .expect("gui follows daemon");

    // Wait until daemon sees viewer == "gui".
    let wait_connected = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        let ls = send_wpp_request(
            &sock_path,
            &WppRequest {
                wpp: 1,
                id: "ls1".into(),
                op: "ls".into(),
                session: None,
                args: json!({}),
                actor: None,
                deadline_ms: None,
            },
        )
        .await
        .unwrap();
        if ls.result.unwrap()["viewer"] == "gui" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < wait_connected,
            "daemon never observed the GUI subscription before disconnect"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    // Disconnect GUI subscriber.
    let _ = gui_tx.send(true);
    tokio::time::sleep(Duration::from_millis(60)).await;

    // Immediately after GUI disconnects, daemon MUST report viewer="none" and queued=true!
    let open = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "o-after-disc".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/after-disconnect" }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(open.ok);
    let res = open.result.unwrap();
    assert_eq!(res["viewer"], "none");
    assert_eq!(res["queued"], true);

    let _ = daemon_tx.send(true);
    tokio::time::sleep(Duration::from_millis(30)).await;
}

#[cfg(unix)]
#[tokio::test]
async fn daemon_shutdown_before_gui_starts_preserves_sessions_and_pending_events_without_symlink_truncation() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let tmp = tempfile::Builder::new()
        .prefix("wbpers")
        .tempdir_in("/tmp")
        .unwrap();
    let run_dir = tmp.path().join("run");
    std::fs::create_dir_all(&run_dir).unwrap();
    let sock_path = run_dir.join("workbench.sock");

    // Plant a symlink at the old fixed temp filename to verify atomic persistence never follows it.
    let store_path = sock_path.with_extension("sessions.json");
    let victim_path = tmp.path().join("victim.txt");
    std::fs::write(&victim_path, b"do-not-truncate").unwrap();
    symlink(&victim_path, store_path.with_extension("sessions.tmp")).unwrap();

    // 1. Daemon runs alone, queues 2 opens (viewer=none, queued=true), then shuts down BEFORE GUI starts.
    let mgr_daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (daemon_tx, daemon_rx) = watch::channel(false);
    mgr_daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, daemon_rx)
        .await
        .expect("daemon binds primary");

    let o1 = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "q1".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/cold-1",
                "projectSlug": "demo",
                "reuse": false
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    let sid1 = o1.result.unwrap()["sessionId"].as_str().unwrap().to_string();

    let o2 = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "q2".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/cold-2",
                "projectSlug": "demo",
                "reuse": false
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    let sid2 = o2.result.unwrap()["sessionId"].as_str().unwrap().to_string();

    // Verify planted symlink target is untouched and state file has 0600 permissions.
    assert_eq!(std::fs::read(&victim_path).unwrap(), b"do-not-truncate");
    assert_eq!(
        std::fs::metadata(&store_path).unwrap().permissions().mode() & 0o777,
        0o600
    );

    let _ = daemon_tx.send(true);
    let wait_down = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < wait_down && sock_path.exists() {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    // 2. Now GUI starts cold after daemon already exited -> MUST restore BOTH sessions AND pending open events!
    let mgr_gui = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (gui_tx, gui_rx) = watch::channel(false);
    let gui_out = mgr_gui
        .start_control_socket(sock_path.clone(), HostRole::Gui, gui_rx)
        .await
        .expect("gui binds primary after daemon shutdown");
    assert_eq!(
        gui_out,
        SocketStartOutcome::BoundPrimary {
            path: sock_path.clone()
        }
    );

    assert_eq!(mgr_gui.list_sessions(None).len(), 2);
    let pending = mgr_gui.take_pending_events();
    assert_eq!(
        pending.len(),
        2,
        "GUI cold start after daemon shutdown must recover both pending open events"
    );
    assert_eq!(pending[0]["sessionId"], sid1);
    assert_eq!(pending[1]["sessionId"], sid2);

    let _ = gui_tx.send(true);
    let wait_gui_down = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < wait_gui_down && sock_path.exists() {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    // 3. After GUI drained pending events, a subsequent restart must NOT replay them again.
    let mgr_gui2 = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (gui2_tx, gui2_rx) = watch::channel(false);
    mgr_gui2
        .start_control_socket(sock_path.clone(), HostRole::Gui, gui2_rx)
        .await
        .expect("second gui start");
    assert_eq!(mgr_gui2.list_sessions(None).len(), 2);
    assert!(
        mgr_gui2.take_pending_events().is_empty(),
        "already-drained pending events must not replay on next restart"
    );

    let _ = gui2_tx.send(true);
    tokio::time::sleep(Duration::from_millis(30)).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_24_opens_persist_all_sessions_and_pending_events_without_lost_updates() {
    let tmp = tempfile::Builder::new()
        .prefix("wb24")
        .tempdir_in("/tmp")
        .unwrap();
    let sock_path = tmp.path().join("run").join("workbench.sock");

    let mgr_daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (daemon_tx, daemon_rx) = watch::channel(false);
    mgr_daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, daemon_rx)
        .await
        .expect("daemon binds primary");

    let start = Arc::new(tokio::sync::Barrier::new(24));
    let mut handles = Vec::with_capacity(24);
    for i in 0..24usize {
        let sp = sock_path.clone();
        let start = start.clone();
        handles.push(tokio::spawn(async move {
            start.wait().await;
            send_wpp_request(
                &sp,
                &WppRequest {
                    wpp: 1,
                    id: format!("c-{i}"),
                    op: "open".into(),
                    session: None,
                    args: json!({
                        "url": format!("http://localhost:5173/c-{i}"),
                        "projectSlug": "demo",
                        "reuse": false
                    }),
                    actor: None,
                    deadline_ms: None,
                },
            )
            .await
            .expect("concurrent open request should succeed")
        }));
    }

    let mut expected_ids = HashSet::new();
    for h in handles {
        let resp = h.await.unwrap();
        assert!(resp.ok, "open failed: {:?}", resp.error);
        let sid = resp.result.unwrap()["sessionId"]
            .as_str()
            .unwrap()
            .to_string();
        expected_ids.insert(sid);
    }
    assert_eq!(expected_ids.len(), 24);

    // Shut down daemon and cold-start GUI to verify disk persistence captured ALL 24 without lost overwrites.
    let _ = daemon_tx.send(true);
    let wait_down = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < wait_down && sock_path.exists() {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    let mgr_gui = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (gui_tx, gui_rx) = watch::channel(false);
    mgr_gui
        .start_control_socket(sock_path.clone(), HostRole::Gui, gui_rx)
        .await
        .expect("gui starts after daemon shutdown");

    let restored_sessions = mgr_gui.list_sessions(None);
    assert_eq!(
        restored_sessions.len(),
        24,
        "all 24 concurrent sessions must survive restart without out-of-order overwrite"
    );
    let restored_ids: HashSet<String> = restored_sessions.into_iter().map(|s| s.id).collect();
    assert_eq!(restored_ids, expected_ids);

    let restored_pending = mgr_gui.take_pending_events();
    assert_eq!(
        restored_pending.len(),
        24,
        "all 24 concurrent pending open events must survive restart"
    );
    let pending_session_ids: HashSet<String> = restored_pending
        .iter()
        .map(|event| {
            assert_eq!(event["op"], "open");
            event["sessionId"].as_str().unwrap().to_owned()
        })
        .collect();
    assert_eq!(pending_session_ids, expected_ids);

    let _ = gui_tx.send(true);
    tokio::time::sleep(Duration::from_millis(30)).await;
}

#[cfg(unix)]
#[tokio::test]
async fn subscribe_immediate_disconnect_preserves_pending_events_for_reconnecting_gui() {
    use tokio::io::AsyncWriteExt;
    use tokio::net::UnixStream;

    let tmp = tempfile::Builder::new()
        .prefix("wbdrop")
        .tempdir_in("/tmp")
        .unwrap();
    let sock_path = tmp.path().join("run").join("workbench.sock");

    let mgr_daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (daemon_tx, daemon_rx) = watch::channel(false);
    mgr_daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, daemon_rx)
        .await
        .expect("daemon binds primary");

    let open = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "o-keep".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/must-deliver",
                "projectSlug": "demo"
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(open.ok);
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    // Connect as GUI subscriber and immediately disconnect before reading any events!
    {
        let mut raw = UnixStream::connect(&sock_path).await.unwrap();
        raw.write_all(b"{\"wpp\":1,\"id\":\"s-abort\",\"op\":\"subscribe\",\"args\":{\"role\":\"gui\"}}\n")
            .await
            .unwrap();
        let _ = raw.shutdown().await;
    }
    tokio::time::sleep(Duration::from_millis(80)).await;

    // Pending event MUST still be retained on daemon.
    assert_eq!(
        mgr_daemon.snapshot_pending_events().len(),
        1,
        "pending open event must NOT be cleared when subscriber disconnects immediately"
    );

    // Reconnecting real GUI MUST receive the preserved pending open event.
    let mgr_gui = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (gui_tx, gui_rx) = watch::channel(false);
    mgr_gui
        .start_control_socket(sock_path.clone(), HostRole::Gui, gui_rx)
        .await
        .expect("gui reconnects as follower");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    let mut delivered = Vec::new();
    while tokio::time::Instant::now() < deadline {
        delivered = mgr_gui.snapshot_pending_events();
        if !delivered.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0]["sessionId"], sid);

    let _ = gui_tx.send(true);
    let _ = daemon_tx.send(true);
    tokio::time::sleep(Duration::from_millis(30)).await;
}

#[test]
fn persistence_failure_returns_storage_error_and_rolls_back_state() {
    let tmp = tempfile::Builder::new()
        .prefix("wberr")
        .tempdir_in("/tmp")
        .unwrap();
    // Point store_path at an existing non-empty directory so atomic rename MUST fail.
    let blocking_dir = tmp.path().join("workbench.sessions.json");
    std::fs::create_dir_all(&blocking_dir).unwrap();
    std::fs::write(blocking_dir.join("keep"), b"x").unwrap();

    let mgr = WorkbenchManager::new(EventBus::new());
    mgr.configure_session_store(blocking_dir, false);

    let resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "err-1".into(),
        op: "open".into(),
        session: None,
        args: json!({
            "url": "http://localhost:5173/unwritable",
            "projectSlug": "demo"
        }),
        actor: None,
        deadline_ms: None,
    });
    assert!(
        !resp.ok,
        "persistence failure must NOT silently succeed with queued=true"
    );
    assert_eq!(resp.error.unwrap().code, WppErrorCode::StorageError);
    assert!(
        mgr.list_sessions(None).is_empty(),
        "failed persistence must roll back newly inserted session"
    );
    assert!(
        mgr.snapshot_pending_events().is_empty(),
        "failed persistence must roll back queued pending event"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn lock_file_symlink_is_rejected_with_o_nofollow_and_never_chmods_target() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let tmp = tempfile::Builder::new()
        .prefix("wblnk")
        .tempdir_in("/tmp")
        .unwrap();
    let run_dir = tmp.path().join("run");
    std::fs::create_dir_all(&run_dir).unwrap();

    let target = tmp.path().join("lock_target.txt");
    std::fs::write(&target, b"target-ok").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o644)).unwrap();

    let sock_path = run_dir.join("workbench.sock");
    let lock_path = run_dir.join("workbench.sock.lock");
    symlink(&target, &lock_path).unwrap();

    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (_tx, rx) = watch::channel(false);
    let err = mgr
        .start_control_socket(sock_path, HostRole::Gui, rx)
        .await
        .expect_err("symlink lock file must be rejected by O_NOFOLLOW");
    assert!(
        err.contains("failed opening workbench lock file"),
        "unexpected error: {err}"
    );

    // Target file permissions MUST remain 0644 (never chmod'd to 0600) and contents intact.
    let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o644, "symlink target permissions must not be modified");
    assert_eq!(std::fs::read(&target).unwrap(), b"target-ok");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_12_reloads_with_persist_failure_leave_epoch_and_reload_nonce_unchanged() {
    let tmp = tempfile::Builder::new()
        .prefix("wbrld")
        .tempdir()
        .unwrap();
    let store_path = tmp.path().join("workbench.sessions.json");

    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    mgr.configure_session_store(store_path.clone(), false);

    let open = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "open-init".into(),
        op: "open".into(),
        session: None,
        args: json!({
            "url": "http://localhost:5173/reload-atomic",
            "projectSlug": "demo"
        }),
        actor: None,
        deadline_ms: None,
    });
    assert!(open.ok);
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    let before = mgr.get_session(&sid).unwrap();
    assert_eq!(before.epoch, 1);
    assert_eq!(before.reload_nonce, 0);
    assert_eq!(mgr.snapshot_pending_events().len(), 1);

    // Replace store file with a non-empty directory so every persist_state_atomic call fails.
    std::fs::remove_file(&store_path).unwrap();
    std::fs::create_dir_all(&store_path).unwrap();
    std::fs::write(store_path.join("block"), b"x").unwrap();

    let barrier = Arc::new(tokio::sync::Barrier::new(12));
    let mut handles = Vec::with_capacity(12);
    for i in 0..12usize {
        let mgr = mgr.clone();
        let sid = sid.clone();
        let barrier = barrier.clone();
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            mgr.handle_request(WppRequest {
                wpp: 1,
                id: format!("rld-{i}"),
                op: "reload".into(),
                session: Some(sid),
                args: json!({ "hard": true }),
                actor: None,
                deadline_ms: None,
            })
        }));
    }

    for h in handles {
        let resp = h.await.unwrap();
        assert!(
            !resp.ok,
            "reload must fail when atomic persistence cannot write"
        );
        assert_eq!(resp.error.unwrap().code, WppErrorCode::StorageError);
    }

    let after = mgr.get_session(&sid).unwrap();
    assert_eq!(
        after.epoch, 1,
        "failed concurrent reloads must not pollute session epoch"
    );
    assert_eq!(
        after.reload_nonce, 0,
        "failed concurrent reloads must not pollute session reloadNonce"
    );
    assert_eq!(
        mgr.snapshot_pending_events().len(),
        1,
        "failed reloads must not leak events into pending_events"
    );
}

#[test]
fn queue_full_65th_open_with_persist_failure_preserves_first_pending_open() {
    let tmp = tempfile::Builder::new()
        .prefix("wbq65")
        .tempdir()
        .unwrap();
    let store_path = tmp.path().join("workbench.sessions.json");

    let mgr = WorkbenchManager::new(EventBus::new());
    mgr.configure_session_store(store_path.clone(), false);

    let mut first_sid = String::new();
    for i in 0..64usize {
        let resp = mgr.handle_request(WppRequest {
            wpp: 1,
            id: format!("q64-{i}"),
            op: "open".into(),
            session: None,
            args: json!({
                "url": format!("http://localhost:5173/page-{i}"),
                "projectSlug": "demo",
                "reuse": false
            }),
            actor: None,
            deadline_ms: None,
        });
        assert!(resp.ok, "open #{i} failed: {:?}", resp.error);
        if i == 0 {
            first_sid = resp.result.unwrap()["sessionId"]
                .as_str()
                .unwrap()
                .to_string();
        }
    }

    let pending_before = mgr.snapshot_pending_events();
    assert_eq!(mgr.list_sessions(None).len(), 64);
    assert_eq!(pending_before.len(), 64);
    assert_eq!(pending_before[0]["sessionId"], first_sid);
    let first_eid = pending_before[0]["eventId"].as_str().unwrap().to_string();

    // Make persistence fail on the 65th open (which would otherwise evict pending[0]).
    std::fs::remove_file(&store_path).unwrap();
    std::fs::create_dir_all(&store_path).unwrap();
    std::fs::write(store_path.join("block"), b"x").unwrap();

    let resp_65 = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "q64-overflow".into(),
        op: "open".into(),
        session: None,
        args: json!({
            "url": "http://localhost:5173/page-65",
            "projectSlug": "demo",
            "reuse": false
        }),
        actor: None,
        deadline_ms: None,
    });
    assert!(!resp_65.ok);
    assert_eq!(resp_65.error.unwrap().code, WppErrorCode::StorageError);

    // Neither memory sessions nor the oldest pending open event may be evicted/mutated.
    assert_eq!(mgr.list_sessions(None).len(), 64);
    let pending_after = mgr.snapshot_pending_events();
    assert_eq!(pending_after.len(), 64);
    assert_eq!(
        pending_after[0]["sessionId"], first_sid,
        "failed 65th open must NOT evict the first confirmed pending open"
    );
    assert_eq!(pending_after[0]["eventId"], first_eid);
}

#[cfg(unix)]
#[tokio::test]
async fn subscribe_disconnect_without_reading_or_acking_preserves_pending_open() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    let tmp = tempfile::Builder::new()
        .prefix("wbnoack")
        .tempdir_in("/tmp")
        .unwrap();
    let sock_path = tmp.path().join("run").join("workbench.sock");

    let mgr_daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (daemon_tx, daemon_rx) = watch::channel(false);
    mgr_daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, daemon_rx)
        .await
        .expect("daemon binds primary");

    let open = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "open-noack".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/unacked",
                "projectSlug": "demo"
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(open.ok);
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    // GUI connects, sends subscribe, reads ONLY the subscribe ack (never reads or acks the
    // replayed open event, even after the server flushes it into the socket buffer), then exits.
    {
        let raw = UnixStream::connect(&sock_path).await.unwrap();
        let (read_half, mut write_half) = raw.into_split();
        let mut reader = BufReader::new(read_half);
        write_half
            .write_all(
                b"{\"wpp\":1,\"id\":\"sub-noack\",\"op\":\"subscribe\",\"args\":{\"role\":\"gui\"}}\n",
            )
            .await
            .unwrap();
        write_half.flush().await.unwrap();

        let mut ack_line = String::new();
        reader.read_line(&mut ack_line).await.unwrap();
        let ack: WppResponse = serde_json::from_str(ack_line.trim()).unwrap();
        assert!(ack.ok);
        assert_eq!(ack.result.unwrap()["pendingCount"], 1);

        // Give server plenty of time to write & flush the replayed pending event into the OS buffer.
        tokio::time::sleep(Duration::from_millis(40)).await;
        // Drop without reading or sending WPP `ack`.
    }

    // Wait for daemon to observe disconnect.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    while tokio::time::Instant::now() < deadline && mgr_daemon.is_viewer_ready() {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(!mgr_daemon.is_viewer_ready());

    // Pending open MUST remain preserved in memory AND on disk because no ack was received.
    let retained = mgr_daemon.snapshot_pending_events();
    assert_eq!(
        retained.len(),
        1,
        "unacked pending event must remain queued when GUI disconnects without reading/acking"
    );
    assert_eq!(retained[0]["sessionId"], sid);
    let on_disk = load_persisted_state(&sock_path.with_extension("sessions.json"));
    assert_eq!(on_disk.pending_events.len(), 1);
    assert_eq!(on_disk.pending_events[0]["sessionId"], sid);

    // Reconnecting real GUI follower receives the open, sends explicit ack, and clears pending!
    let mgr_gui = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (gui_tx, gui_rx) = watch::channel(false);
    mgr_gui
        .start_control_socket(sock_path.clone(), HostRole::Gui, gui_rx)
        .await
        .expect("gui reconnects as follower");

    let recv_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < recv_deadline {
        if !mgr_gui.snapshot_pending_events().is_empty()
            && mgr_daemon.snapshot_pending_events().is_empty()
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let gui_events = mgr_gui.snapshot_pending_events();
    assert_eq!(gui_events.len(), 1);
    assert_eq!(gui_events[0]["sessionId"], sid);
    assert!(
        mgr_daemon.snapshot_pending_events().is_empty(),
        "daemon must clear pending event once GUI follower sends explicit ack"
    );
    assert!(
        load_persisted_state(&sock_path.with_extension("sessions.json"))
            .pending_events
            .is_empty()
    );

    let _ = gui_tx.send(true);
    let _ = daemon_tx.send(true);
    tokio::time::sleep(Duration::from_millis(30)).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_open_during_subscribe_acked_does_not_duplicate_on_reconnect() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    let tmp = tempfile::Builder::new()
        .prefix("wbdedup")
        .tempdir_in("/tmp")
        .unwrap();
    let sock_path = tmp.path().join("run").join("workbench.sock");

    let mgr_daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (daemon_tx, daemon_rx) = watch::channel(false);
    mgr_daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, daemon_rx)
        .await
        .expect("daemon binds primary");

    // Race a GUI subscribe handshake directly against a concurrent `open` request so the new
    // open lands right in the subscribe ack window (delivered live and/or via pending snapshot).
    let barrier = Arc::new(tokio::sync::Barrier::new(2));
    let sp_open = sock_path.clone();
    let b_open = barrier.clone();
    let open_task = tokio::spawn(async move {
        b_open.wait().await;
        send_wpp_request(
            &sp_open,
            &WppRequest {
                wpp: 1,
                id: "race-open".into(),
                op: "open".into(),
                session: None,
                args: json!({
                    "url": "http://localhost:5173/race-window",
                    "projectSlug": "demo"
                }),
                actor: None,
                deadline_ms: None,
            },
        )
        .await
        .unwrap()
    });

    let raw = UnixStream::connect(&sock_path).await.unwrap();
    let (read_half, mut write_half) = raw.into_split();
    let mut reader = BufReader::new(read_half);
    barrier.wait().await;
    write_half
        .write_all(
            b"{\"wpp\":1,\"id\":\"sub-race\",\"op\":\"subscribe\",\"args\":{\"role\":\"gui\"}}\n",
        )
        .await
        .unwrap();
    write_half.flush().await.unwrap();

    let open_resp = open_task.await.unwrap();
    assert!(open_resp.ok);
    let sid = open_resp.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    let mut ack_line = String::new();
    tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut ack_line))
        .await
        .unwrap()
        .unwrap();
    let sub_ack: WppResponse = serde_json::from_str(ack_line.trim()).unwrap();
    assert!(sub_ack.ok);

    // Client #1 MUST receive the open event exactly once (never duplicated between replay & live).
    let mut ev_line = String::new();
    tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut ev_line))
        .await
        .unwrap()
        .unwrap();
    let ev_frame: Value = serde_json::from_str(ev_line.trim()).unwrap();
    assert_eq!(ev_frame["event"], "workbench");
    let payload = &ev_frame["payload"];
    assert_eq!(payload["op"], "open");
    assert_eq!(payload["sessionId"], sid);
    let eid = payload["eventId"].as_str().unwrap().to_string();
    let inst = payload["instanceId"].as_str().unwrap().to_string();

    let show = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: WPP_PROTOCOL_VERSION,
            id: "show-after-open".into(),
            op: "show".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(show.ok);
    let mut next_line = String::new();
    tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut next_line))
        .await
        .unwrap()
        .unwrap();
    let next: Value = serde_json::from_str(&next_line).unwrap();
    assert_eq!(next["payload"]["op"], "show", "duplicate open before show");
    assert_eq!(next["payload"]["sessionId"], sid);
    assert_eq!(next["payload"]["instanceId"], inst);
    let show_eid = next["payload"]["eventId"].as_str().unwrap();
    assert_ne!(show_eid, eid);

    let ack_frame = format!(
        "{}\n",
        json!({
            "wpp": 1,
            "op": "ack",
            "event_ids": [eid, show_eid],
            "instanceId": inst,
        })
    );
    write_half.write_all(ack_frame.as_bytes()).await.unwrap();
    write_half.flush().await.unwrap();

    // Wait for daemon to process the ack and clear pending in memory & on disk.
    let ack_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < ack_deadline
        && !mgr_daemon.snapshot_pending_events().is_empty()
    {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        mgr_daemon.snapshot_pending_events().is_empty(),
        "acked event must be removed from daemon pending_events"
    );

    // Disconnect client #1 and reconnect client #2 -> MUST NOT receive duplicate open!
    drop(reader);
    drop(write_half);
    tokio::time::sleep(Duration::from_millis(30)).await;

    let raw2 = UnixStream::connect(&sock_path).await.unwrap();
    let (read_half2, mut write_half2) = raw2.into_split();
    let mut reader2 = BufReader::new(read_half2);
    write_half2
        .write_all(
            b"{\"wpp\":1,\"id\":\"sub-reconnect\",\"op\":\"subscribe\",\"args\":{\"role\":\"gui\"}}\n",
        )
        .await
        .unwrap();
    write_half2.flush().await.unwrap();

    let mut ack_line2 = String::new();
    tokio::time::timeout(Duration::from_secs(2), reader2.read_line(&mut ack_line2))
        .await
        .unwrap()
        .unwrap();
    let sub_ack2: WppResponse = serde_json::from_str(ack_line2.trim()).unwrap();
    assert!(sub_ack2.ok);
    assert_eq!(
        sub_ack2.result.unwrap()["pendingCount"],
        0,
        "reconnecting GUI must see pendingCount=0 after acked open"
    );

    // Ensure no duplicate frame arrives on the reconnected stream.
    let mut extra = String::new();
    let extra_res =
        tokio::time::timeout(Duration::from_millis(80), reader2.read_line(&mut extra)).await;
    assert!(
        extra_res.is_err(),
        "reconnected GUI must not receive duplicate open frame, got: {extra}"
    );

    let _ = daemon_tx.send(true);
    tokio::time::sleep(Duration::from_millis(30)).await;
}

#[cfg(unix)]
#[tokio::test]
async fn half_closed_write_subscriber_still_receives_ack_and_live_events_without_clearing_pending() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    let tmp = tempfile::Builder::new()
        .prefix("wbhalf")
        .tempdir_in("/tmp")
        .unwrap();
    let sock_path = tmp.path().join("run").join("workbench.sock");

    let mgr_daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (daemon_tx, daemon_rx) = watch::channel(false);
    mgr_daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, daemon_rx)
        .await
        .expect("daemon binds primary");

    // 1. Queue one pending open before subscriber connects.
    let o1 = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "hc-open-1".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/half-1",
                "projectSlug": "demo",
                "reuse": false
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(o1.ok);
    let sid1 = o1.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    // 2. Client sends subscribe line and IMMEDIATELY half-closes its write side (`shutdown(Write)`),
    //    keeping its read side open.
    let raw = UnixStream::connect(&sock_path).await.unwrap();
    let (read_half, mut write_half) = raw.into_split();
    let mut reader = BufReader::new(read_half);
    write_half
        .write_all(
            b"{\"wpp\":1,\"id\":\"hc-sub\",\"op\":\"subscribe\",\"args\":{\"role\":\"gui\"}}\n",
        )
        .await
        .unwrap();
    write_half.flush().await.unwrap();
    write_half.shutdown().await.unwrap();

    // Must still receive subscribe ack!
    let mut ack_line = String::new();
    let n_ack = tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut ack_line))
        .await
        .expect("timed out waiting for subscribe ack on half-closed stream")
        .unwrap();
    assert!(n_ack > 0, "server closed stream instead of sending subscribe ack");
    let ack: WppResponse = serde_json::from_str(ack_line.trim()).unwrap();
    assert!(ack.ok);
    let ack_res = ack.result.unwrap();
    assert_eq!(ack_res["subscribed"], true);
    assert_eq!(ack_res["pendingCount"], 1);

    // Must still receive replayed pending open event!
    let mut ev1_line = String::new();
    let n_ev1 = tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut ev1_line))
        .await
        .expect("timed out waiting for pending open on half-closed stream")
        .unwrap();
    assert!(n_ev1 > 0);
    let ev1: Value = serde_json::from_str(ev1_line.trim()).unwrap();
    assert_eq!(ev1["event"], "workbench");
    assert_eq!(ev1["payload"]["sessionId"], sid1);

    // Sleep longer than server liveness probe interval to ensure write half-close is NOT misclassified as disconnect.
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        mgr_daemon.is_viewer_ready(),
        "half-closed subscriber with open read side must remain connected"
    );

    // 3. Trigger a NEW live open AFTER write half-close -> subscriber MUST still receive it!
    let o2 = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "hc-open-2".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/half-2",
                "projectSlug": "demo",
                "reuse": false
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(o2.ok);
    let sid2 = o2.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    let mut ev2_line = String::new();
    let n_ev2 = tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut ev2_line))
        .await
        .expect("timed out waiting for live open event on half-closed stream")
        .unwrap();
    assert!(n_ev2 > 0, "server disconnected half-closed subscriber before live event");
    let ev2: Value = serde_json::from_str(ev2_line.trim()).unwrap();
    assert_eq!(ev2["event"], "workbench");
    assert_eq!(ev2["payload"]["sessionId"], sid2);

    // Half-closed subscriber cannot send `ack`, so daemon MUST NOT delete pending events prematurely.
    assert_eq!(
        mgr_daemon.snapshot_pending_events().len(),
        2,
        "pending events must not be deleted without explicit ack from half-closed subscriber"
    );

    // 4. Once client performs a real full disconnect (drops read half too), daemon MUST revert viewer=none.
    drop(reader);
    drop(write_half);
    let down_deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    while tokio::time::Instant::now() < down_deadline && mgr_daemon.is_viewer_ready() {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(
        !mgr_daemon.is_viewer_ready(),
        "full disconnect after write half-close must promptly revert viewer to none"
    );

    let _ = daemon_tx.send(true);
    tokio::time::sleep(Duration::from_millis(30)).await;
}

#[cfg(unix)]
#[tokio::test]
async fn ack_omitting_instance_id_does_not_delete_ambiguous_multi_instance_events() {
    let tmp = tempfile::Builder::new()
        .prefix("wbambig")
        .tempdir_in("/tmp")
        .unwrap();
    let sock_path = tmp.path().join("run").join("workbench.sock");
    let store_path = sock_path.with_extension("sessions.json");

    // 1. First daemon instance queues `wbe-1` (inst_1) and shuts down cleanly.
    let mgr_1 = Arc::new(WorkbenchManager::new(EventBus::new()));
    let inst_1 = mgr_1.instance_id().to_string();
    let (tx_1, rx_1) = watch::channel(false);
    mgr_1
        .start_control_socket(sock_path.clone(), HostRole::Daemon, rx_1)
        .await
        .expect("daemon 1 binds primary");

    let o1 = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "amb-1".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/before-restart",
                "projectSlug": "demo",
                "reuse": false
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(o1.ok);
    let sid_1 = o1.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    let _ = tx_1.send(true);
    let wait_down = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < wait_down && sock_path.exists() {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    // 2. Second daemon instance restarts, loads inst_1's `wbe-1` from disk, and queues its own `wbe-1` (inst_2).
    let mgr_2 = Arc::new(WorkbenchManager::new(EventBus::new()));
    let inst_2 = mgr_2.instance_id().to_string();
    assert_ne!(inst_1, inst_2);
    let (tx_2, rx_2) = watch::channel(false);
    mgr_2
        .start_control_socket(sock_path.clone(), HostRole::Daemon, rx_2)
        .await
        .expect("daemon 2 binds primary after restart");

    let o2 = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "amb-2".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/after-restart",
                "projectSlug": "demo",
                "reuse": false
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(o2.ok);
    let sid_2 = o2.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    let pending_both = mgr_2.snapshot_pending_events();
    assert_eq!(pending_both.len(), 2);
    assert_eq!(pending_both[0]["eventId"], "wbe-1");
    assert_eq!(pending_both[0]["instanceId"], inst_1);
    assert_eq!(pending_both[1]["eventId"], "wbe-1");
    assert_eq!(pending_both[1]["instanceId"], inst_2);

    // 3. ACK omitting `instanceId` MUST NOT delete either ambiguous `wbe-1`!
    let removed_ambig = mgr_2
        .ack_pending_event_ids(&["wbe-1".to_string()], None)
        .expect("ambiguous ack without instanceId should succeed with 0 removals");
    assert_eq!(
        removed_ambig, 0,
        "omitting instanceId when multiple instances share wbe-1 must NOT delete any item"
    );
    assert_eq!(mgr_2.snapshot_pending_events().len(), 2);
    assert_eq!(load_persisted_state(&store_path).pending_events.len(), 2);

    // 4. ACK with exact `inst_1` removes ONLY inst_1's `wbe-1`, preserving inst_2's `wbe-1`.
    let removed_inst1 = mgr_2
        .ack_pending_event_ids(&["wbe-1".to_string()], Some(&inst_1))
        .expect("exact (inst_1, wbe-1) ack should remove 1 item");
    assert_eq!(removed_inst1, 1);
    let remaining = mgr_2.snapshot_pending_events();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0]["instanceId"], inst_2);
    assert_eq!(remaining[0]["sessionId"], sid_2);
    assert_ne!(remaining[0]["sessionId"], sid_1);

    // 5. Now only one `wbe-1` remains; omitting `instanceId` uniquely matches and removes it.
    let removed_unique = mgr_2
        .ack_pending_event_ids(&["wbe-1".to_string()], None)
        .expect("unique wbe-1 ack without instanceId should remove remaining item");
    assert_eq!(removed_unique, 1);
    assert!(mgr_2.snapshot_pending_events().is_empty());
    assert!(load_persisted_state(&store_path).pending_events.is_empty());

    let _ = tx_2.send(true);
    tokio::time::sleep(Duration::from_millis(30)).await;
}

#[cfg(unix)]
#[tokio::test]
async fn split_chunk_ack_across_live_event_is_cancel_safe_and_never_loses_prefix() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    let tmp = tempfile::Builder::new()
        .prefix("wbsplit")
        .tempdir_in("/tmp")
        .unwrap();
    let sock_path = tmp.path().join("run").join("workbench.sock");

    let mgr_daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (daemon_tx, daemon_rx) = watch::channel(false);
    mgr_daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, daemon_rx)
        .await
        .expect("daemon binds primary");

    // 1. Queue initial open so subscriber receives it on connect.
    let o1 = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "sp-1".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/split-1",
                "projectSlug": "demo",
                "reuse": false
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(o1.ok);
    let sid1 = o1.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    let raw = UnixStream::connect(&sock_path).await.unwrap();
    let (read_half, mut write_half) = raw.into_split();
    let mut reader = BufReader::new(read_half);
    write_half
        .write_all(
            b"{\"wpp\":1,\"id\":\"sub-sp\",\"op\":\"subscribe\",\"args\":{\"role\":\"gui\"}}\n",
        )
        .await
        .unwrap();
    write_half.flush().await.unwrap();

    // Read subscribe ack + replayed event 1.
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let ev1: Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(ev1["payload"]["sessionId"], sid1);
    let eid1 = ev1["payload"]["eventId"].as_str().unwrap().to_string();
    let inst1 = ev1["payload"]["instanceId"].as_str().unwrap().to_string();

    // 2. Write ONLY the first half of the ACK JSON frame (no newline) and flush!
    let full_ack = format!(
        "{}\n",
        json!({
            "wpp": 1,
            "op": "ack",
            "event_ids": [eid1],
            "instanceId": inst1,
        })
    );
    let split_at = full_ack.len() / 2;
    let (part1, part2) = full_ack.split_at(split_at);
    write_half.write_all(part1.as_bytes()).await.unwrap();
    write_half.flush().await.unwrap();

    // Let server read part1 into its persistent buffer and suspend waiting for the rest.
    tokio::time::sleep(Duration::from_millis(40)).await;

    // 3. Interleave a live `open` event so `tokio::select!` cancels `reader.next_line()`!
    let o2 = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "sp-2".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/split-2",
                "projectSlug": "demo",
                "reuse": false
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(o2.ok);
    let sid2 = o2.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    line.clear();
    tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut line))
        .await
        .expect("timed out waiting for interleaved live open")
        .unwrap();
    let ev2: Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(ev2["payload"]["sessionId"], sid2);

    // 4. Now write the second half of the ACK frame — cancel-safe reader MUST reassemble it
    //    intact and remove sid1 from pending_events (leaving only unacked sid2)!
    write_half.write_all(part2.as_bytes()).await.unwrap();
    write_half.flush().await.unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        let p = mgr_daemon.snapshot_pending_events();
        if p.len() == 1 && p[0]["sessionId"] == sid2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let remaining = mgr_daemon.snapshot_pending_events();
    assert_eq!(
        remaining.len(),
        1,
        "split ACK across live event must not lose prefix; remaining: {remaining:?}"
    );
    assert_eq!(remaining[0]["sessionId"], sid2);

    let _ = daemon_tx.send(true);
    tokio::time::sleep(Duration::from_millis(30)).await;
}

#[cfg(unix)]
#[tokio::test]
async fn ack_persistence_failure_notifies_subscriber_with_ack_error_and_retains_pending() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    let tmp = tempfile::Builder::new()
        .prefix("wbakerr")
        .tempdir_in("/tmp")
        .unwrap();
    let sock_path = tmp.path().join("run").join("workbench.sock");
    let store_path = sock_path.with_extension("sessions.json");

    let mgr_daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (daemon_tx, daemon_rx) = watch::channel(false);
    mgr_daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, daemon_rx)
        .await
        .expect("daemon binds primary");

    let o1 = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "ae-1".into(),
            op: "open".into(),
            session: None,
            args: json!({
                "url": "http://localhost:5173/ack-err",
                "projectSlug": "demo"
            }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(o1.ok);
    let sid = o1.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    let raw = UnixStream::connect(&sock_path).await.unwrap();
    let (read_half, mut write_half) = raw.into_split();
    let mut reader = BufReader::new(read_half);
    write_half
        .write_all(
            b"{\"wpp\":1,\"id\":\"sub-ae\",\"op\":\"subscribe\",\"args\":{\"role\":\"gui\"}}\n",
        )
        .await
        .unwrap();
    write_half.flush().await.unwrap();

    // Read subscribe ack + replayed open event.
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let ev: Value = serde_json::from_str(line.trim()).unwrap();
    let eid = ev["payload"]["eventId"].as_str().unwrap().to_string();
    let inst = ev["payload"]["instanceId"].as_str().unwrap().to_string();

    // Sabotage persistence path with a non-empty directory so ACK persistence fails!
    std::fs::remove_file(&store_path).unwrap();
    std::fs::create_dir_all(&store_path).unwrap();
    std::fs::write(store_path.join("block"), b"x").unwrap();

    let ack_line = format!(
        "{}\n",
        json!({
            "wpp": 1,
            "op": "ack",
            "event_ids": [eid],
            "instanceId": inst,
        })
    );
    write_half.write_all(ack_line.as_bytes()).await.unwrap();
    write_half.flush().await.unwrap();

    // Subscriber MUST receive an explicit `ack_error` frame instead of silent swallow.
    line.clear();
    tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut line))
        .await
        .expect("timed out waiting for ack_error frame")
        .unwrap();
    let err_frame: Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(err_frame["op"], "ack_error");
    assert_eq!(err_frame["event_ids"], json!([eid]));
    assert_eq!(err_frame["instanceId"], inst);
    assert_eq!(err_frame["error"]["code"], "storage_error");

    // In-memory pending event MUST still be retained unconfirmed.
    let retained = mgr_daemon.snapshot_pending_events();
    assert_eq!(retained.len(), 1);
    assert_eq!(retained[0]["sessionId"], sid);

    // Restore writable store path and retry the exact same ACK -> succeeds and clears pending!
    std::fs::remove_dir_all(&store_path).unwrap();
    write_half.write_all(ack_line.as_bytes()).await.unwrap();
    write_half.flush().await.unwrap();

    let clear_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < clear_deadline
        && !mgr_daemon.snapshot_pending_events().is_empty()
    {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(
        mgr_daemon.snapshot_pending_events().is_empty(),
        "retried ack after disk recovery must clear pending_events"
    );

    let _ = daemon_tx.send(true);
    tokio::time::sleep(Duration::from_millis(30)).await;
}

#[test]
fn replay_dedupe_window_stays_bounded_across_long_live_stream() {
    let mut window = ReplayDedupeWindow::new();

    // 1. Record 64 replayed pending events (maximum backlog size).
    for i in 1..=64usize {
        window.record_replayed(&json!({
            "instanceId": "inst-a",
            "eventId": format!("wbe-{i}"),
        }));
    }
    assert_eq!(window.len(), 64);

    // 2. Overlapping live event matching a replayed key is skipped ONCE and evicted immediately.
    let overlap = json!({ "instanceId": "inst-a", "eventId": "wbe-64" });
    assert!(window.should_skip_live(&overlap));
    assert_eq!(window.len(), 63);
    assert!(!window.should_skip_live(&overlap));

    // 3. Stream 2,000 non-overlapping live events — none may be retained in the dedupe window!
    for i in 65..=2064usize {
        let live = json!({
            "instanceId": "inst-a",
            "eventId": format!("wbe-{i}"),
        });
        assert!(!window.should_skip_live(&live));
    }
    assert_eq!(
        window.len(),
        63,
        "live stream events must never accumulate inside ReplayDedupeWindow"
    );

    // 4. Acking remaining replayed keys drains the window completely back to 0.
    let remaining_ids: Vec<String> = (1..=63).map(|i| format!("wbe-{i}")).collect();
    window.on_acked(&remaining_ids, Some("inst-a"));
    assert_eq!(window.len(), 0);
}

// ============================================================================
// P0-c Layer 2 Tests: Redaction, D3 Native Policy, MockPageHost L2 Ops,
// Lease / Human Takeover, Rate Limits, Audit Security & Daemon->GUI Forwarding
// ============================================================================

struct MockPageHost {
    supported: bool,
    mounted: Mutex<HashSet<String>>,
    live_urls: Mutex<HashMap<String, String>>,
    eval_log: Mutex<Vec<(String, String, Value)>>,
    eval_responses: Mutex<HashMap<String, Result<Value, WppError>>>,
    screenshot_calls: Mutex<usize>,
    screenshot_result: Mutex<Result<crate::workbench::host::ScreenshotCapture, WppError>>,
}

impl MockPageHost {
    fn new(supported: bool) -> Self {
        Self {
            supported,
            mounted: Mutex::new(HashSet::new()),
            live_urls: Mutex::new(HashMap::new()),
            eval_log: Mutex::new(Vec::new()),
            eval_responses: Mutex::new(HashMap::new()),
            screenshot_calls: Mutex::new(0),
            screenshot_result: Mutex::new(Ok(crate::workbench::host::ScreenshotCapture {
                png_bytes: vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A],
                width: 800,
                height: 600,
            })),
        }
    }

    fn mount(&self, sid: &str) {
        self.mounted.lock().unwrap().insert(sid.to_string());
    }

    fn set_live_url(&self, sid: &str, url: &str) {
        self.live_urls
            .lock()
            .unwrap()
            .insert(sid.to_string(), url.to_string());
    }

    fn set_response(&self, op: &str, resp: Result<Value, WppError>) {
        self.eval_responses
            .lock()
            .unwrap()
            .insert(op.to_string(), resp);
    }

    fn recorded_ops(&self) -> Vec<(String, String, Value)> {
        self.eval_log.lock().unwrap().clone()
    }

    fn screenshot_call_count(&self) -> usize {
        *self.screenshot_calls.lock().unwrap()
    }
}

impl crate::workbench::host::PageHost for MockPageHost {
    fn capabilities(&self) -> crate::workbench::host::NativeCapabilities {
        crate::workbench::host::NativeCapabilities {
            supported: self.supported,
            platform: "macos".to_string(),
            engine: if self.supported {
                "wkwebview".to_string()
            } else {
                "none".to_string()
            },
            isolated_world: self.supported,
        }
    }

    fn has_view(&self, session_id: &str) -> bool {
        self.mounted.lock().unwrap().contains(session_id)
    }

    fn sync_view<'a>(
        &'a self,
        session: &'a PageSession,
        _bounds: BoundsRect,
        _visible: bool,
        _sync_seq: u64,
    ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
        self.mounted.lock().unwrap().insert(session.id.clone());
        Box::pin(async { Ok(()) })
    }

    fn hide_view<'a>(
        &'a self,
        _session_id: &'a str,
        _sync_seq: u64,
    ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
        Box::pin(async { Ok(()) })
    }

    fn hide_all<'a>(&'a self, _sync_seq: u64) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
        Box::pin(async { Ok(()) })
    }

    fn navigate_view<'a>(
        &'a self,
        session: &'a PageSession,
    ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
        self.live_urls
            .lock()
            .unwrap()
            .insert(session.id.clone(), session.url.clone());
        Box::pin(async { Ok(()) })
    }

    fn reload_view<'a>(
        &'a self,
        _session_id: &'a str,
        _hard: bool,
    ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
        Box::pin(async { Ok(()) })
    }

    fn close_view<'a>(
        &'a self,
        session_id: &'a str,
    ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
        self.mounted.lock().unwrap().remove(session_id);
        self.live_urls.lock().unwrap().remove(session_id);
        Box::pin(async { Ok(()) })
    }

    fn close_all<'a>(&'a self) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
        self.mounted.lock().unwrap().clear();
        self.live_urls.lock().unwrap().clear();
        Box::pin(async { Ok(()) })
    }

    fn current_url<'a>(
        &'a self,
        session_id: &'a str,
    ) -> crate::workbench::host::HostFuture<'a, Result<Option<String>, WppError>> {
        let u = self.live_urls.lock().unwrap().get(session_id).cloned();
        Box::pin(async move { Ok(u) })
    }

    fn eval_runtime<'a>(
        &'a self,
        session_id: &'a str,
        op: &'a str,
        args: Value,
        _timeout: Duration,
    ) -> crate::workbench::host::HostFuture<'a, Result<Value, WppError>> {
        self.eval_log
            .lock()
            .unwrap()
            .push((session_id.to_string(), op.to_string(), args));
        let preset = self.eval_responses.lock().unwrap().get(op).cloned();
        Box::pin(async move {
            if let Some(res) = preset {
                return res;
            }
            Ok(json!({ "ok": true, "result": { "op": op } }))
        })
    }

    fn take_screenshot<'a>(
        &'a self,
        _session_id: &'a str,
        _clip: Option<BoundsRect>,
        _timeout: Duration,
    ) -> crate::workbench::host::HostFuture<
        'a,
        Result<crate::workbench::host::ScreenshotCapture, WppError>,
    > {
        *self.screenshot_calls.lock().unwrap() += 1;
        let res = self.screenshot_result.lock().unwrap().clone();
        Box::pin(async move { res })
    }
}

#[test]
fn redact_module_scrubs_credentials_and_classifies_dangerous_actions() {
    use crate::workbench::redact::{is_dangerous_click_text, is_sensitive_field, redact_text};

    let raw = "Authorization: Bearer super_secret_tok_987\n\
               Cookie: sid=abc123\n\
               key=sk-ant-1234567890abcdef123456\n\
               jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghijkl\n\
               url=http://localhost:5173/cb?token=myTok99&safe=ok&api_key=k12345";
    let clean = redact_text(raw);
    assert!(!clean.contains("super_secret_tok_987"));
    assert!(!clean.contains("sid=abc123"));
    assert!(!clean.contains("sk-ant-1234567890abcdef123456"));
    assert!(!clean.contains("eyJhbGciOiJIUzI1NiJ9"));
    assert!(!clean.contains("myTok99"));
    assert!(!clean.contains("k12345"));
    assert!(clean.contains("safe=ok"));
    assert!(clean.contains("[REDACTED]"));

    assert!(is_dangerous_click_text("删除项目"));
    assert!(is_dangerous_click_text("Delete Account"));
    assert!(is_dangerous_click_text("Confirm Pay"));
    assert!(is_dangerous_click_text("Sign out"));
    assert!(!is_dangerous_click_text("Continue"));
    assert!(!is_dangerous_click_text("Inspect payload"));

    assert!(is_sensitive_field(Some("password"), None, false));
    assert!(is_sensitive_field(Some("text"), Some("cc-number"), false));
    assert!(is_sensitive_field(Some("text"), Some("one-time-code"), false));
    assert!(is_sensitive_field(Some("text"), None, true));
    assert!(!is_sensitive_field(Some("email"), Some("email"), false));
}

#[test]
fn d3_native_navigation_and_screenshot_out_policy_enforces_boundaries() {
    use crate::workbench::policy::{evaluate_screenshot_output_path, is_native_navigation_allowed};

    let tmp = tempfile::tempdir().unwrap();
    let proj_root = tmp.path().join("proj-a");
    let other_root = tmp.path().join("proj-b");
    std::fs::create_dir_all(&proj_root).unwrap();
    std::fs::create_dir_all(&other_root).unwrap();

    let mut ctx = PolicyContext {
        allowed_local_roots: vec![proj_root.clone()],
        allowed_external_hosts: HashSet::new(),
        home_dir: Some(tmp.path().to_path_buf()),
    };

    assert!(is_native_navigation_allowed("about:blank", "wb_1", &ctx));
    assert!(is_native_navigation_allowed("http://localhost:5173/app", "wb_1", &ctx));
    assert!(is_native_navigation_allowed("http://127.0.0.1:3000/", "wb_1", &ctx));
    assert!(is_native_navigation_allowed(
        "dudu-wb://localhost/session/wb_1/report.html",
        "wb_1",
        &ctx
    ));

    // Cross-session preview, file://, tauri://, javascript:, data:, and unapproved external MUST be blocked!
    assert!(!is_native_navigation_allowed(
        "dudu-wb://localhost/session/wb_other/report.html",
        "wb_1",
        &ctx
    ));
    assert!(!is_native_navigation_allowed("file:///etc/passwd", "wb_1", &ctx));
    assert!(!is_native_navigation_allowed("tauri://localhost/index.html", "wb_1", &ctx));
    assert!(!is_native_navigation_allowed("javascript:alert(1)", "wb_1", &ctx));
    assert!(!is_native_navigation_allowed("https://evil.example/phish", "wb_1", &ctx));

    ctx.allowed_external_hosts
        .insert("docs.example".to_string());
    assert!(is_native_navigation_allowed("https://docs.example/guide", "wb_1", &ctx));

    // Screenshot --out path must stay strictly inside owning project root
    let ok_out = proj_root.join("shot.png");
    assert!(evaluate_screenshot_output_path(&ok_out.to_string_lossy(), &ctx).is_ok());

    let outside_out = other_root.join("escape.png");
    let err = evaluate_screenshot_output_path(&outside_out.to_string_lossy(), &ctx).unwrap_err();
    assert_eq!(err.code, WppErrorCode::PolicyDenied);
}

#[tokio::test]
async fn layer2_ops_enforce_viewer_policy_lease_redaction_and_audit_without_plaintext() {
    let tmp = tempfile::tempdir().unwrap();
    let ledger_home = tmp.path().join(".dudu");
    let proj_root = tmp.path().join("project-a");
    std::fs::create_dir_all(&ledger_home).unwrap();
    std::fs::create_dir_all(&proj_root).unwrap();

    let bus = EventBus::new();
    let mgr = Arc::new(WorkbenchManager::new(bus));
    mgr.set_resolved_env(ResolvedEnv {
        home_dir: tmp.path().to_path_buf(),
        ledger_home: ledger_home.clone(),
        ..Default::default()
    });
    mgr.set_project_local_roots("project-a", vec![proj_root.clone()]);

    let open_resp = mgr.handle_request(WppRequest {
        wpp: 1,
        id: "open-1".into(),
        op: "open".into(),
        session: None,
        args: json!({ "url": "http://localhost:5173/login", "projectSlug": "project-a" }),
        actor: Some(WppActor {
            kind: "worker".into(),
            task: Some("t-1".into()),
            terminal: None,
            project: Some("project-a".into()),
        }),
        deadline_ms: None,
    });
    assert!(open_resp.ok);
    let sid = open_resp.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    // 1. Without PageHost attached -> structured no_viewer (never panics!)
    let no_host = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "snap-0".into(),
            op: "snapshot".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!no_host.ok);
    assert_eq!(no_host.error.unwrap().code, WppErrorCode::NoViewer);

    // 2. Attach MockPageHost, not yet mounted -> still structured no_viewer
    let mock = Arc::new(MockPageHost::new(true));
    mgr.attach_page_host(mock.clone());
    let unmounted = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "snap-1".into(),
            op: "snapshot".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!unmounted.ok);
    assert_eq!(unmounted.error.unwrap().code, WppErrorCode::NoViewer);

    // 3. Mount view & configure mock responses (including an unredacted token to verify host-side defense-in-depth!)
    mock.mount(&sid);
    mock.set_live_url(&sid, "http://localhost:5173/login");
    mock.set_response(
        "snapshot",
        Ok(json!({
            "ok": true,
            "result": {
                "url": "http://localhost:5173/login?token=leak_token_abc",
                "tree": "- button \"Continue\" [ref=@e1]\n- textbox \"Email\" [ref=@e2]",
                "elements": [
                    { "ref": "@e1", "role": "button", "name": "Continue" },
                    { "ref": "@e2", "role": "textbox", "name": "Email" }
                ]
            }
        })),
    );
    mock.set_response(
        "console",
        Ok(json!({
            "ok": true,
            "result": {
                "entries": [{ "seq": 1, "level": "error", "text": "Bearer secret_header_xyz" }],
                "cursor": 1
            }
        })),
    );
    mock.set_response(
        "type",
        Ok(json!({
            "ok": true,
            "result": { "typed": true, "ref": "@e2", "length": 16, "sensitive": false }
        })),
    );
    mock.set_response(
        "click",
        Ok(json!({
            "ok": true,
            "result": { "clicked": true, "ref": "@e1" }
        })),
    );
    mock.set_response(
        "scroll",
        Ok(json!({
            "ok": true,
            "result": { "scrolled": true, "scrollY": 320 }
        })),
    );

    // Cross-project actor is denied!
    let cross_proj = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "snap-x".into(),
            op: "snapshot".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: Some(WppActor {
                kind: "worker".into(),
                task: Some("t-other".into()),
                terminal: None,
                project: Some("project-b".into()),
            }),
            deadline_ms: None,
        })
        .await;
    assert!(!cross_proj.ok);
    assert_eq!(cross_proj.error.unwrap().code, WppErrorCode::PolicyDenied);

    // `eval` is denied by default under D3!
    let eval_resp = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "eval-1".into(),
            op: "eval".into(),
            session: Some(sid.clone()),
            args: json!({ "expr": "1+1" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!eval_resp.ok);
    assert_eq!(eval_resp.error.unwrap().code, WppErrorCode::PolicyDenied);

    // Snapshot succeeds with host-side redaction and matching sessionId
    let snap_ok = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "snap-2".into(),
            op: "snapshot".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(snap_ok.ok);
    let snap_res = snap_ok.result.unwrap();
    assert_eq!(snap_res["sessionId"], sid);
    assert!(!snap_res["url"].as_str().unwrap().contains("leak_token_abc"));
    assert!(snap_res["url"].as_str().unwrap().contains("[REDACTED]"));

    // Console redacts host-side too
    let cons_ok = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "cons-1".into(),
            op: "console".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(cons_ok.ok);
    let cons_text = cons_ok.result.unwrap()["entries"][0]["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(!cons_text.contains("secret_header_xyz"));
    assert!(cons_text.contains("[REDACTED]"));

    // Type acquires Agent lease and NEVER writes typed plaintext into audit log
    let type_ok = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "type-1".into(),
            op: "type".into(),
            session: Some(sid.clone()),
            args: json!({ "ref": "@e2", "text": "DO_NOT_LOG_THIS_SECRET" }),
            actor: Some(WppActor {
                kind: "worker".into(),
                task: Some("t-1".into()),
                terminal: None,
                project: Some("project-a".into()),
            }),
            deadline_ms: None,
        })
        .await;
    assert!(type_ok.ok);
    assert_eq!(mgr.get_session(&sid).unwrap().lease.holder, LeaseHolder::Agent);

    // Scroll & Screenshot succeed; screenshot masks before and unmasks after!
    let scroll_ok = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "scroll-1".into(),
            op: "scroll".into(),
            session: Some(sid.clone()),
            args: json!({ "dy": 320 }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(scroll_ok.ok);

    let shot_out = proj_root.join("verify.png");
    let shot_ok = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "shot-1".into(),
            op: "screenshot".into(),
            session: Some(sid.clone()),
            args: json!({ "out": shot_out.to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(shot_ok.ok);
    assert!(shot_out.is_file());
    let ops = mock.recorded_ops();
    let mask_calls: Vec<bool> = ops
        .iter()
        .filter(|(_, op, _)| op == "maskSecrets")
        .map(|(_, _, a)| a["enabled"].as_bool().unwrap())
        .collect();
    assert_eq!(mask_calls, vec![true, false]);

    // Human takeover blocks subsequent click with human_took_over, while snapshot still works!
    mgr.notify_human_takeover(&sid, "pointerdown");
    let blocked_click = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "click-blocked".into(),
            op: "click".into(),
            session: Some(sid.clone()),
            args: json!({ "ref": "@e1" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!blocked_click.ok);
    assert_eq!(
        blocked_click.error.unwrap().code,
        WppErrorCode::HumanTookOver
    );

    let passive_snap = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "snap-during-human".into(),
            op: "snapshot".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(passive_snap.ok);

    // Releasing human lease lets Agent click again!
    mgr.release_human_lease(&sid);
    let resumed_click = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "click-ok".into(),
            op: "click".into(),
            session: Some(sid.clone()),
            args: json!({ "ref": "@e1" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(resumed_click.ok);

    // Verify audit log exists, records textLen=22, and NEVER contains plaintext!
    let audit_path = ledger_home
        .join("workbench")
        .join("audit")
        .join(format!("{sid}.ndjson"));
    let audit_raw = std::fs::read_to_string(&audit_path).expect("audit log written");
    assert!(audit_raw.contains("\"op\":\"type\""));
    assert!(audit_raw.contains("\"textLen\":22"));
    assert!(!audit_raw.contains("DO_NOT_LOG_THIS_SECRET"));
}

#[cfg(unix)]
#[tokio::test]
async fn daemon_primary_forwards_layer2_ops_to_attached_gui_follower_over_socket() {
    let tmp = tempfile::tempdir().unwrap();
    let sock_path = tmp.path().join("wb.sock");

    let mgr_daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (daemon_tx, daemon_rx) = watch::channel(false);
    let outcome_d = mgr_daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, daemon_rx)
        .await
        .unwrap();
    assert!(matches!(outcome_d, SocketStartOutcome::BoundPrimary { .. }));

    // GUI starts in follower mode with a live MockPageHost attached!
    let mgr_gui = Arc::new(WorkbenchManager::new(EventBus::new()));
    let mock = Arc::new(MockPageHost::new(true));
    mock.set_response(
        "snapshot",
        Ok(json!({
            "ok": true,
            "result": { "tree": "- button \"Forwarded\" [ref=@e1]", "elements": [] }
        })),
    );
    mgr_gui.attach_page_host(mock.clone());
    let (gui_tx, gui_rx) = watch::channel(false);
    let outcome_g = mgr_gui
        .start_control_socket(sock_path.clone(), HostRole::Gui, gui_rx)
        .await
        .unwrap();
    assert!(matches!(outcome_g, SocketStartOutcome::FollowingPeer { .. }));

    // Wait for GUI subscriber to register on daemon
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline && !mgr_daemon.is_viewer_ready() {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(mgr_daemon.is_viewer_ready());

    // Open session on daemon via socket -> replicates to GUI follower
    let open_resp = crate::workbench::socket::send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "fwd-open".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/", "projectSlug": "project-a" }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(open_resp.ok);
    let sid = open_resp.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    // Wait for session replication on GUI and mount its mock view
    let repl_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < repl_deadline && mgr_gui.get_session(&sid).is_none() {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(mgr_gui.get_session(&sid).is_some());
    mock.mount(&sid);
    mock.set_live_url(&sid, "http://localhost:5173/");

    // Send Layer 2 `snapshot` over workbench.sock (bound by headless daemon!) -> transparently forwarded to GUI follower!
    let snap_resp = crate::workbench::socket::send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "fwd-snap".into(),
            op: "snapshot".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: None,
            deadline_ms: Some(4000),
        },
    )
    .await
    .unwrap();
    assert!(snap_resp.ok, "expected forwarded snapshot ok, got: {snap_resp:?}");
    let res = snap_resp.result.unwrap();
    assert_eq!(res["sessionId"], sid);
    assert_eq!(res["tree"], "- button \"Forwarded\" [ref=@e1]");

    let _ = gui_tx.send(true);
    let _ = daemon_tx.send(true);
    tokio::time::sleep(Duration::from_millis(30)).await;
}

// ============================================================================
// Astra Review Regression Tests (Fixes 1–5)
// ============================================================================

#[tokio::test]
async fn navigate_a_to_b_bumps_epoch_prevents_ref_reuse_and_rejects_old_e1_as_stale_ref() {
    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    let mock = Arc::new(MockPageHost::new(true));
    mgr.attach_page_host(mock.clone());

    let open = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "r-open".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/page-a", "projectSlug": "project-a" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(open.ok);
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    mock.mount(&sid);
    mock.set_live_url(&sid, "http://localhost:5173/page-a");

    // Snapshot on page A (epoch 1) issues @e1
    mock.set_response(
        "snapshot",
        Ok(json!({
            "ok": true,
            "result": {
                "url": "http://localhost:5173/page-a",
                "epoch": 1,
                "maxRefNum": 1,
                "elements": [{ "ref": "@e1", "role": "button", "name": "A Button" }],
                "tree": "- button \"A Button\" [ref=@e1]"
            }
        })),
    );
    let snap_a = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "r-snap-a".into(),
            op: "snapshot".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(snap_a.ok);
    assert_eq!(snap_a.result.unwrap()["epoch"], 1);

    // Navigate A -> B (bumps session epoch to 2)
    let nav = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "r-nav".into(),
            op: "navigate".into(),
            session: Some(sid.clone()),
            args: json!({ "url": "http://localhost:5173/page-b" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(nav.ok);
    assert_eq!(mgr.get_session(&sid).unwrap().epoch, 2);

    // Clicking A's old @e1 immediately after navigating to B MUST be rejected as stale_ref!
    mock.set_response(
        "click",
        Ok(json!({ "ok": true, "result": { "clicked": true } })),
    );
    let stale_before_snap = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "r-click-stale-1".into(),
            op: "click".into(),
            session: Some(sid.clone()),
            args: json!({ "ref": "@e1" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!stale_before_snap.ok);
    assert_eq!(
        stale_before_snap.error.unwrap().code,
        WppErrorCode::StaleRef
    );

    // Snapshot on page B receives _hostEpoch=2 and _refBase=1 -> issues @e2 (epoch 2), NEVER @e1!
    mock.set_response(
        "snapshot",
        Ok(json!({
            "ok": true,
            "result": {
                "url": "http://localhost:5173/page-b",
                "epoch": 2,
                "maxRefNum": 2,
                "elements": [{ "ref": "@e2", "role": "button", "name": "B Button" }],
                "tree": "- button \"B Button\" [ref=@e2]"
            }
        })),
    );
    let snap_b = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "r-snap-b".into(),
            op: "snapshot".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(snap_b.ok);
    assert_eq!(snap_b.result.unwrap()["epoch"], 2);

    // Verify host injected `_hostEpoch: 2` and `_refBase: 1` into snapshot B eval args
    let ops = mock.recorded_ops();
    let snap_b_args = &ops
        .iter()
        .rev()
        .find(|(_, op, _)| op == "snapshot")
        .unwrap()
        .2;
    assert_eq!(snap_b_args["_hostEpoch"], 2);
    assert_eq!(snap_b_args["_refBase"], 1);

    // Clicking A's old @e1 AFTER B's snapshot STILL returns stale_ref!
    let stale_after_snap = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "r-click-stale-2".into(),
            op: "click".into(),
            session: Some(sid.clone()),
            args: json!({ "ref": "@e1" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!stale_after_snap.ok);
    assert_eq!(
        stale_after_snap.error.unwrap().code,
        WppErrorCode::StaleRef
    );

    // Clicking B's new @e2 with mismatched explicit epoch 1 returns stale_ref!
    let wrong_epoch = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "r-click-wrong-ep".into(),
            op: "click".into(),
            session: Some(sid.clone()),
            args: json!({ "ref": "@e2", "epoch": 1 }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!wrong_epoch.ok);
    assert_eq!(wrong_epoch.error.unwrap().code, WppErrorCode::StaleRef);

    // Clicking B's new @e2 at current epoch 2 succeeds!
    let click_b_ok = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "r-click-b-ok".into(),
            op: "click".into(),
            session: Some(sid.clone()),
            args: json!({ "ref": "@e2", "epoch": 2 }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(click_b_ok.ok);
}

#[tokio::test]
async fn in_page_navigation_to_external_domain_updates_session_and_is_blocked_by_d3_even_if_human_allowed() {
    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    let mock = Arc::new(MockPageHost::new(true));
    mgr.attach_page_host(mock.clone());

    // 1. Open localhost session
    let open = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "d3-open".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/start", "projectSlug": "project-a" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(open.ok);
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    mock.mount(&sid);

    // 2. Human manually visited `https://external.example/` in the same tab (populates
    //    `session_human_allowed_hosts`), then returned to `http://localhost:5173/start`.
    mgr.ensure_ui_session(
        Some(&sid),
        "https://external.example/human-visit",
        None,
        Some("project-a"),
        None,
        true,
    )
    .unwrap();
    mgr.ensure_ui_session(
        Some(&sid),
        "http://localhost:5173/start",
        None,
        Some("project-a"),
        None,
        true,
    )
    .unwrap();
    assert_eq!(
        mgr.get_session(&sid).unwrap().url,
        "http://localhost:5173/start"
    );

    // 3. In-page JS redirect/link navigates the live WKWebView to `https://external.example/secret`!
    //    Even though `session.url` was previously localhost AND the human had visited external.example
    //    earlier in the same tab, Agent L2 ops MUST sync the live URL and block under D3!
    let epoch_before = mgr.get_session(&sid).unwrap().epoch;
    mock.set_live_url(&sid, "https://external.example/secret");

    let snap_blocked = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "d3-live-snap".into(),
            op: "snapshot".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!snap_blocked.ok);
    assert_eq!(
        snap_blocked.error.unwrap().code,
        WppErrorCode::NeedsConfirmation
    );

    // Session URL & epoch MUST have been updated to the real live URL!
    let updated = mgr.get_session(&sid).unwrap();
    assert_eq!(updated.url, "https://external.example/secret");
    assert!(updated.epoch > epoch_before);
}

#[tokio::test]
async fn screenshot_fails_closed_when_secret_masking_fails() {
    let tmp = tempfile::tempdir().unwrap();
    let ledger_home = tmp.path().join(".dudu");
    let proj_root = tmp.path().join("project-a");
    std::fs::create_dir_all(&ledger_home).unwrap();
    std::fs::create_dir_all(&proj_root).unwrap();

    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    mgr.set_resolved_env(ResolvedEnv {
        home_dir: tmp.path().to_path_buf(),
        ledger_home,
        ..Default::default()
    });
    mgr.set_project_local_roots("project-a", vec![proj_root.clone()]);

    let mock = Arc::new(MockPageHost::new(true));
    mgr.attach_page_host(mock.clone());

    let open = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "mask-open".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/secrets", "projectSlug": "project-a" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    mock.mount(&sid);
    mock.set_live_url(&sid, "http://localhost:5173/secrets");

    // Simulate runtime maskSecrets failure
    mock.set_response(
        "maskSecrets",
        Err(WppError::new(
            WppErrorCode::Timeout,
            "maskSecrets timed out",
        )),
    );

    let out_path = proj_root.join("should-not-exist.png");
    let res = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "mask-fail".into(),
            op: "screenshot".into(),
            session: Some(sid.clone()),
            args: json!({ "out": out_path.to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!res.ok);
    assert_eq!(res.error.unwrap().code, WppErrorCode::PolicyDenied);
    assert_eq!(
        mock.screenshot_call_count(),
        0,
        "take_screenshot must NEVER run when maskSecrets fails"
    );
    assert!(
        !out_path.exists(),
        "no screenshot file may be written when maskSecrets fails"
    );

    // Also test runtime returning `{ ok: false }` envelope
    mock.set_response(
        "maskSecrets",
        Ok(json!({ "ok": false, "error": { "code": "invalid_request", "message": "dom locked" } })),
    );
    let res2 = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "mask-fail-2".into(),
            op: "screenshot".into(),
            session: Some(sid),
            args: json!({ "out": out_path.to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!res2.ok);
    assert_eq!(res2.error.unwrap().code, WppErrorCode::PolicyDenied);
    assert_eq!(mock.screenshot_call_count(), 0);
    assert!(!out_path.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn screenshot_rejects_dangling_symlink_and_writes_atomically_inside_project() {
    use std::os::unix::fs::symlink;

    let tmp = tempfile::tempdir().unwrap();
    let ledger_home = tmp.path().join(".dudu");
    let proj_root = tmp.path().join("project-a");
    let outside_dir = tmp.path().join("outside");
    std::fs::create_dir_all(&ledger_home).unwrap();
    std::fs::create_dir_all(&proj_root).unwrap();
    std::fs::create_dir_all(&outside_dir).unwrap();

    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    mgr.set_resolved_env(ResolvedEnv {
        home_dir: tmp.path().to_path_buf(),
        ledger_home,
        ..Default::default()
    });
    mgr.set_project_local_roots("project-a", vec![proj_root.clone()]);

    let mock = Arc::new(MockPageHost::new(true));
    mgr.attach_page_host(mock.clone());

    let open = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "sym-open".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/", "projectSlug": "project-a" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    mock.mount(&sid);
    mock.set_live_url(&sid, "http://localhost:5173/");

    // 1. Dangling symlink inside project root pointing outside (Path::exists() is false!)
    let outside_target = outside_dir.join("escaped.png");
    let dangling_link = proj_root.join("dangling.png");
    symlink(&outside_target, &dangling_link).unwrap();
    assert!(!dangling_link.exists()); // Confirm it is indeed dangling!

    let dangling_res = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "sym-dangling".into(),
            op: "screenshot".into(),
            session: Some(sid.clone()),
            args: json!({ "out": dangling_link.to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!dangling_res.ok);
    assert_eq!(dangling_res.error.unwrap().code, WppErrorCode::PolicyDenied);
    assert!(
        !outside_target.exists(),
        "dangling symlink MUST NEVER create a file outside the project root"
    );

    // 2. Direct outside-project path rejected
    let direct_outside = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "sym-outside".into(),
            op: "screenshot".into(),
            session: Some(sid.clone()),
            args: json!({ "out": outside_target.to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!direct_outside.ok);
    assert_eq!(
        direct_outside.error.unwrap().code,
        WppErrorCode::PolicyDenied
    );
    assert!(!outside_target.exists());

    // 3. Valid in-project target writes atomically with 0600 permissions and leaves no temp files
    let valid_out = proj_root.join("atomic.png");
    std::fs::write(&valid_out, b"old-content").unwrap();
    let ok_res = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "sym-valid".into(),
            op: "screenshot".into(),
            session: Some(sid),
            args: json!({ "out": valid_out.to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(ok_res.ok, "valid screenshot failed: {ok_res:?}");
    let written = std::fs::read(&valid_out).unwrap();
    assert_eq!(&written[..4], &[0x89, b'P', b'N', b'G']);
    let leftovers: Vec<_> = std::fs::read_dir(&proj_root)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with(".workbench-shot-"))
        .collect();
    assert!(leftovers.is_empty(), "temp screenshot files must not linger");
}

#[cfg(unix)]
#[tokio::test]
async fn legacy_gui_subscriber_without_l2_capability_returns_immediate_l2_unsupported() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    let tmp = tempfile::tempdir().unwrap();
    let sock_path = tmp.path().join("wb-legacy.sock");

    let mgr_daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
    let (daemon_tx, daemon_rx) = watch::channel(false);
    let outcome = mgr_daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, daemon_rx)
        .await
        .unwrap();
    assert!(matches!(outcome, SocketStartOutcome::BoundPrimary { .. }));

    // Connect a legacy P0-b GUI subscriber that omits `capabilities: ["l1", "l2"]`
    let stream = UnixStream::connect(&sock_path).await.unwrap();
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);
    let sub_line = "{\"wpp\":1,\"id\":\"legacy-sub\",\"op\":\"subscribe\",\"args\":{\"role\":\"gui\"}}\n";
    write_half.write_all(sub_line.as_bytes()).await.unwrap();
    write_half.flush().await.unwrap();

    let mut ack_line = String::new();
    tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut ack_line))
        .await
        .unwrap()
        .unwrap();
    let ack: WppResponse = serde_json::from_str(ack_line.trim()).unwrap();
    assert!(ack.ok);

    // Wait until daemon sees viewer=gui
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline && !mgr_daemon.is_viewer_ready() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(mgr_daemon.is_viewer_ready());

    // Open a session on daemon
    let open_resp = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "leg-open".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/", "projectSlug": "project-a" }),
            actor: None,
            deadline_ms: None,
        },
    )
    .await
    .unwrap();
    assert!(open_resp.ok);
    let sid = open_resp.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    // Send Layer 2 `snapshot` with a 5000ms deadline -> MUST fail IMMEDIATELY with l2_unsupported!
    let started = std::time::Instant::now();
    let snap_resp = send_wpp_request(
        &sock_path,
        &WppRequest {
            wpp: 1,
            id: "leg-snap".into(),
            op: "snapshot".into(),
            session: Some(sid),
            args: json!({}),
            actor: None,
            deadline_ms: Some(5000),
        },
    )
    .await
    .unwrap();
    let elapsed = started.elapsed();

    assert!(!snap_resp.ok);
    let err = snap_resp.error.unwrap();
    assert_eq!(err.code, WppErrorCode::HostUnsupported);
    assert_eq!(
        err.details
            .as_ref()
            .and_then(|d| d.get("reason"))
            .and_then(|v| v.as_str()),
        Some("l2_unsupported")
    );
    assert!(
        elapsed < Duration::from_millis(1000),
        "legacy GUI without l2 capability must fail immediately, not wait for timeout (took {elapsed:?})"
    );

    drop(write_half);
    drop(reader);
    let _ = daemon_tx.send(true);
    tokio::time::sleep(Duration::from_millis(30)).await;
}

// ============================================================================
// Astra Round-2 Review Regression Tests (Fixes 1–5)
// ============================================================================

#[cfg(desktop)]
#[test]
fn sync_seq_guard_rejects_stale_show_when_hide_arrives_before_view_creation() {
    use crate::workbench::host_native::SyncSeqGuard;

    let mut guard = SyncSeqGuard::default();

    // 1. hide(2) arrives BEFORE any child WKWebView has been created for `wb_modal`
    assert!(
        guard.accept_hide("wb_modal", 2),
        "hide(2) before creation must be accepted and recorded"
    );

    // 2. Stale show(1) arrives late -> MUST be rejected before view creation!
    assert!(
        !guard.accept_sync("wb_modal", 1),
        "stale show(1) arriving after pre-create hide(2) must be rejected"
    );

    // 3. Newer show(3) is accepted
    assert!(
        guard.accept_sync("wb_modal", 3),
        "newer show(3) after hide(2) must be accepted"
    );
    assert!(!guard.is_superseded("wb_modal", 3));

    // 4. While show(3) is creating the WKWebView, hide(4) arrives -> is_superseded(3) becomes true
    assert!(guard.accept_hide("wb_modal", 4));
    assert!(
        guard.is_superseded("wb_modal", 3),
        "show(3) must see itself superseded once hide(4) lands during view creation"
    );

    // 5. Global hide_all(5) blocks stale show(4) even for a brand-new unseen session `wb_fresh`
    guard.advance_global_hide(5);
    assert!(
        !guard.accept_sync("wb_fresh", 4),
        "stale show(4) must be blocked by global hide_all(5) even before first view creation"
    );
    assert!(guard.accept_sync("wb_fresh", 6));
}

#[tokio::test]
async fn snapshot_discards_stale_dom_when_navigation_occurs_in_flight() {
    struct InFlightNavHost {
        mgr: Arc<WorkbenchManager>,
        live_url: Mutex<String>,
    }

    impl crate::workbench::host::PageHost for InFlightNavHost {
        fn capabilities(&self) -> crate::workbench::host::NativeCapabilities {
            crate::workbench::host::NativeCapabilities {
                supported: true,
                platform: "macos".into(),
                engine: "wkwebview".into(),
                isolated_world: true,
            }
        }
        fn has_view(&self, _session_id: &str) -> bool {
            true
        }
        fn sync_view<'a>(
            &'a self,
            _session: &'a PageSession,
            _bounds: BoundsRect,
            _visible: bool,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_view<'a>(
            &'a self,
            _session_id: &'a str,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_all<'a>(&'a self, _sync_seq: u64) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn navigate_view<'a>(
            &'a self,
            session: &'a PageSession,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            *self.live_url.lock().unwrap() = session.url.clone();
            Box::pin(async { Ok(()) })
        }
        fn reload_view<'a>(
            &'a self,
            _session_id: &'a str,
            _hard: bool,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_view<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_all<'a>(&'a self) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn current_url<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<Option<String>, WppError>> {
            let u = self.live_url.lock().unwrap().clone();
            Box::pin(async move { Ok(Some(u)) })
        }
        fn eval_runtime<'a>(
            &'a self,
            session_id: &'a str,
            op: &'a str,
            _args: Value,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<'a, Result<Value, WppError>> {
            let sid = session_id.to_string();
            let op_s = op.to_string();
            Box::pin(async move {
                if op_s == "snapshot" {
                    // Simulate a navigation A -> B occurring WHILE snapshot(page A) is in flight!
                    *self.live_url.lock().unwrap() = "http://localhost:5173/page-b".to_string();
                    self.mgr
                        .on_native_page_load(&sid, "http://localhost:5173/page-b", true);
                    return Ok(json!({
                        "ok": true,
                        "result": {
                            "url": "http://localhost:5173/page-a",
                            "epoch": 1,
                            "maxRefNum": 1,
                            "elements": [{ "ref": "@e1", "role": "button", "name": "Stale Page A Button" }],
                            "tree": "- button \"Stale Page A Button\" [ref=@e1]"
                        }
                    }));
                }
                Ok(json!({ "ok": true, "result": { "clicked": true } }))
            })
        }
        fn take_screenshot<'a>(
            &'a self,
            _session_id: &'a str,
            _clip: Option<BoundsRect>,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<
            'a,
            Result<crate::workbench::host::ScreenshotCapture, WppError>,
        > {
            Box::pin(async { Err(WppError::new(WppErrorCode::HostUnsupported, "unused")) })
        }
    }

    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    let host = Arc::new(InFlightNavHost {
        mgr: mgr.clone(),
        live_url: Mutex::new("http://localhost:5173/page-a".to_string()),
    });
    mgr.attach_page_host(host);

    let open = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "if-open".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/page-a", "projectSlug": "project-a" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(open.ok);
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(mgr.get_session(&sid).unwrap().epoch, 1);

    // Snapshot starts at epoch 1, navigation bumps epoch to 2 mid-flight -> MUST be discarded!
    let snap = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "if-snap".into(),
            op: "snapshot".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!snap.ok, "in-flight cross-navigation snapshot must be rejected");
    let err = snap.error.unwrap();
    assert_eq!(err.code, WppErrorCode::StaleRef);
    assert_eq!(
        err.details.as_ref().and_then(|d| d.get("reason")).and_then(|v| v.as_str()),
        Some("navigation_changed")
    );
    assert_eq!(mgr.get_session(&sid).unwrap().epoch, 2);

    // The discarded page A's @e1 MUST NOT have been registered under epoch 2!
    let stale_click = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "if-click".into(),
            op: "click".into(),
            session: Some(sid),
            args: json!({ "ref": "@e1", "epoch": 1 }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!stale_click.ok);
    assert_eq!(stale_click.error.unwrap().code, WppErrorCode::StaleRef);
}

#[tokio::test]
async fn layer2_op_fails_closed_when_live_current_url_read_fails_or_returns_none() {
    struct FlakyUrlHost {
        mode: Mutex<u8>, // 0 = Ok(None), 1 = Err(NoViewer), 2 = Ok(Some(localhost))
        eval_calls: Mutex<usize>,
    }

    impl crate::workbench::host::PageHost for FlakyUrlHost {
        fn capabilities(&self) -> crate::workbench::host::NativeCapabilities {
            crate::workbench::host::NativeCapabilities {
                supported: true,
                platform: "macos".into(),
                engine: "wkwebview".into(),
                isolated_world: true,
            }
        }
        fn has_view(&self, _session_id: &str) -> bool {
            true
        }
        fn sync_view<'a>(
            &'a self,
            _session: &'a PageSession,
            _bounds: BoundsRect,
            _visible: bool,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_view<'a>(
            &'a self,
            _session_id: &'a str,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_all<'a>(&'a self, _sync_seq: u64) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn navigate_view<'a>(
            &'a self,
            _session: &'a PageSession,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn reload_view<'a>(
            &'a self,
            _session_id: &'a str,
            _hard: bool,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_view<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_all<'a>(&'a self) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn current_url<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<Option<String>, WppError>> {
            let m = *self.mode.lock().unwrap();
            Box::pin(async move {
                match m {
                    0 => Ok(None),
                    1 => Err(WppError::new(
                        WppErrorCode::NoViewer,
                        "native wkwebview url() read failed",
                    )),
                    _ => Ok(Some("http://localhost:5173/safe".to_string())),
                }
            })
        }
        fn eval_runtime<'a>(
            &'a self,
            _session_id: &'a str,
            _op: &'a str,
            _args: Value,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<'a, Result<Value, WppError>> {
            *self.eval_calls.lock().unwrap() += 1;
            Box::pin(async {
                Ok(json!({ "ok": true, "result": { "url": "http://localhost:5173/safe", "elements": [], "tree": "" } }))
            })
        }
        fn take_screenshot<'a>(
            &'a self,
            _session_id: &'a str,
            _clip: Option<BoundsRect>,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<
            'a,
            Result<crate::workbench::host::ScreenshotCapture, WppError>,
        > {
            Box::pin(async { Err(WppError::new(WppErrorCode::HostUnsupported, "unused")) })
        }
    }

    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    let host = Arc::new(FlakyUrlHost {
        mode: Mutex::new(0),
        eval_calls: Mutex::new(0),
    });
    mgr.attach_page_host(host.clone());

    let open = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "fc-open".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/safe", "projectSlug": "project-a" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(open.ok);
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    // Case A: current_url() returns Ok(None) -> MUST fail closed, never fall back to cached localhost URL!
    let res_none = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "fc-none".into(),
            op: "snapshot".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!res_none.ok);
    let err_none = res_none.error.unwrap();
    assert_eq!(err_none.code, WppErrorCode::NoViewer);
    assert_eq!(
        err_none.details.as_ref().and_then(|d| d.get("reason")).and_then(|v| v.as_str()),
        Some("live_url_unavailable")
    );
    assert_eq!(*host.eval_calls.lock().unwrap(), 0);

    // Case B: current_url() returns Err(...) -> MUST fail closed, never fall back to cached URL!
    *host.mode.lock().unwrap() = 1;
    let res_err = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "fc-err".into(),
            op: "snapshot".into(),
            session: Some(sid.clone()),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!res_err.ok);
    assert_eq!(res_err.error.unwrap().code, WppErrorCode::NoViewer);
    assert_eq!(*host.eval_calls.lock().unwrap(), 0);

    // Case C: live URL succeeds -> snapshot executes normally
    *host.mode.lock().unwrap() = 2;
    let res_ok = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "fc-ok".into(),
            op: "snapshot".into(),
            session: Some(sid),
            args: json!({}),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(res_ok.ok);
    assert_eq!(*host.eval_calls.lock().unwrap(), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn screenshot_pinned_dir_fd_blocks_symlink_segments_and_parent_swap_toctou() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    enum SwapAction {
        None,
        SwapParentDir {
            subdir: PathBuf,
            moved_dir: PathBuf,
            outside_dir: PathBuf,
        },
        PlantTargetSymlink {
            link_path: PathBuf,
            outside_target: PathBuf,
        },
    }

    struct ToctouShotHost {
        action: Mutex<SwapAction>,
    }

    impl crate::workbench::host::PageHost for ToctouShotHost {
        fn capabilities(&self) -> crate::workbench::host::NativeCapabilities {
            crate::workbench::host::NativeCapabilities {
                supported: true,
                platform: "macos".into(),
                engine: "wkwebview".into(),
                isolated_world: true,
            }
        }
        fn has_view(&self, _session_id: &str) -> bool {
            true
        }
        fn sync_view<'a>(
            &'a self,
            _session: &'a PageSession,
            _bounds: BoundsRect,
            _visible: bool,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_view<'a>(
            &'a self,
            _session_id: &'a str,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_all<'a>(&'a self, _sync_seq: u64) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn navigate_view<'a>(
            &'a self,
            _session: &'a PageSession,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn reload_view<'a>(
            &'a self,
            _session_id: &'a str,
            _hard: bool,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_view<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_all<'a>(&'a self) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn current_url<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<Option<String>, WppError>> {
            Box::pin(async { Ok(Some("http://localhost:5173/".to_string())) })
        }
        fn eval_runtime<'a>(
            &'a self,
            _session_id: &'a str,
            _op: &'a str,
            _args: Value,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<'a, Result<Value, WppError>> {
            Box::pin(async { Ok(json!({ "ok": true, "result": { "masked": 0 } })) })
        }
        fn take_screenshot<'a>(
            &'a self,
            _session_id: &'a str,
            _clip: Option<BoundsRect>,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<
            'a,
            Result<crate::workbench::host::ScreenshotCapture, WppError>,
        > {
            let act = std::mem::replace(&mut *self.action.lock().unwrap(), SwapAction::None);
            Box::pin(async move {
                match act {
                    SwapAction::None => {}
                    SwapAction::SwapParentDir {
                        subdir,
                        moved_dir,
                        outside_dir,
                    } => {
                        // Mid-capture attacker replaces `project-a/subdir` with symlink -> `outside/`!
                        std::fs::rename(&subdir, &moved_dir).unwrap();
                        symlink(&outside_dir, &subdir).unwrap();
                    }
                    SwapAction::PlantTargetSymlink {
                        link_path,
                        outside_target,
                    } => {
                        // Mid-capture attacker plants a symlink at the target filename inside the pinned dir!
                        symlink(&outside_target, &link_path).unwrap();
                    }
                }
                Ok(crate::workbench::host::ScreenshotCapture {
                    png_bytes: vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 42],
                    width: 640,
                    height: 480,
                })
            })
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let ledger_home = tmp.path().join(".dudu");
    let proj_root = tmp.path().join("project-a");
    let real_dir = proj_root.join("real");
    let subdir = proj_root.join("subdir");
    let moved_dir = proj_root.join("subdir_orig");
    let outside_dir = tmp.path().join("outside");
    for d in [&ledger_home, &real_dir, &subdir, &outside_dir] {
        std::fs::create_dir_all(d).unwrap();
    }

    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    mgr.set_resolved_env(ResolvedEnv {
        home_dir: tmp.path().to_path_buf(),
        ledger_home,
        ..Default::default()
    });
    mgr.set_project_local_roots("project-a", vec![proj_root.clone()]);

    let host = Arc::new(ToctouShotHost {
        action: Mutex::new(SwapAction::None),
    });
    mgr.attach_page_host(host.clone());

    let open = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "toctou-open".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/", "projectSlug": "project-a" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    // 1. In-project symlink directory segment (`project-a/sublink -> project-a/real`) MUST be rejected by O_NOFOLLOW!
    let sublink = proj_root.join("sublink");
    symlink(&real_dir, &sublink).unwrap();
    let sym_seg_res = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "toctou-symseg".into(),
            op: "screenshot".into(),
            session: Some(sid.clone()),
            args: json!({ "out": sublink.join("via-link.png").to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!sym_seg_res.ok, "symlink directory segment must be rejected");
    assert_eq!(sym_seg_res.error.unwrap().code, WppErrorCode::PolicyDenied);
    assert!(!real_dir.join("via-link.png").exists());

    // 2. Parent-directory TOCTOU swap mid-capture: `project-a/subdir` is replaced with symlink -> `outside/`
    //    AFTER pinning and BEFORE write -> MUST NEVER write into `outside/` AND post-renameat
    //    `(dev, ino)` path verification MUST reject returning the stale/swapped path!
    *host.action.lock().unwrap() = SwapAction::SwapParentDir {
        subdir: subdir.clone(),
        moved_dir: moved_dir.clone(),
        outside_dir: outside_dir.clone(),
    };
    let swap_res = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "toctou-swap".into(),
            op: "screenshot".into(),
            session: Some(sid.clone()),
            args: json!({ "out": subdir.join("shot.png").to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(
        !swap_res.ok,
        "parent-dir swap mid-capture must fail closed instead of returning a swapped/stale path"
    );
    let swap_err = swap_res.error.unwrap();
    assert_eq!(swap_err.code, WppErrorCode::PolicyDenied);
    assert_eq!(
        swap_err
            .details
            .as_ref()
            .and_then(|d| d.get("reason"))
            .and_then(|v| v.as_str()),
        Some("path_identity_changed")
    );
    assert!(
        !outside_dir.join("shot.png").exists(),
        "parent-dir TOCTOU swap MUST NEVER write into outside directory"
    );
    assert!(
        !moved_dir.join("shot.png").exists(),
        "unverified inode placed in moved directory should be cleaned up on identity mismatch"
    );

    // 2b. Normal verified write inside project root succeeds with 0600 permissions.
    let ok_out = real_dir.join("verified-ok.png");
    let ok_res = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "toctou-ok".into(),
            op: "screenshot".into(),
            session: Some(sid.clone()),
            args: json!({ "out": ok_out.to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(ok_res.ok, "normal verified screenshot should succeed: {ok_res:?}");
    assert!(ok_out.is_file());
    let mode = std::fs::metadata(&ok_out).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "screenshot file must be written with 0600 permissions");

    // 3. Target-filename symlink planted mid-capture inside the pinned dir -> MUST fail closed before renameat!
    let target_in_real = real_dir.join("raced.png");
    let outside_escape = outside_dir.join("escaped-target.png");
    *host.action.lock().unwrap() = SwapAction::PlantTargetSymlink {
        link_path: target_in_real.clone(),
        outside_target: outside_escape.clone(),
    };
    let target_race_res = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "toctou-target".into(),
            op: "screenshot".into(),
            session: Some(sid),
            args: json!({ "out": target_in_real.to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!target_race_res.ok, "mid-capture symlink at target filename must be rejected");
    assert_eq!(
        target_race_res.error.unwrap().code,
        WppErrorCode::PolicyDenied
    );
    assert!(!outside_escape.exists());
}

#[tokio::test]
async fn concurrent_screenshots_on_same_session_serialize_secret_masking() {
    struct MaskTrackState {
        mask_active: bool,
        unmasked_capture: bool,
        timeline: Vec<String>,
    }

    struct SerializedMaskHost {
        state: Mutex<MaskTrackState>,
    }

    impl crate::workbench::host::PageHost for SerializedMaskHost {
        fn capabilities(&self) -> crate::workbench::host::NativeCapabilities {
            crate::workbench::host::NativeCapabilities {
                supported: true,
                platform: "macos".into(),
                engine: "wkwebview".into(),
                isolated_world: true,
            }
        }
        fn has_view(&self, _session_id: &str) -> bool {
            true
        }
        fn sync_view<'a>(
            &'a self,
            _session: &'a PageSession,
            _bounds: BoundsRect,
            _visible: bool,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_view<'a>(
            &'a self,
            _session_id: &'a str,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_all<'a>(&'a self, _sync_seq: u64) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn navigate_view<'a>(
            &'a self,
            _session: &'a PageSession,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn reload_view<'a>(
            &'a self,
            _session_id: &'a str,
            _hard: bool,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_view<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_all<'a>(&'a self) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn current_url<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<Option<String>, WppError>> {
            Box::pin(async { Ok(Some("http://localhost:5173/secrets".to_string())) })
        }
        fn eval_runtime<'a>(
            &'a self,
            _session_id: &'a str,
            op: &'a str,
            args: Value,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<'a, Result<Value, WppError>> {
            let op_s = op.to_string();
            Box::pin(async move {
                if op_s == "maskSecrets" {
                    let enabled = args["enabled"].as_bool().unwrap_or(false);
                    let mut st = self.state.lock().unwrap();
                    st.mask_active = enabled;
                    st.timeline
                        .push(if enabled { "mask_on" } else { "mask_off" }.to_string());
                }
                Ok(json!({ "ok": true, "result": { "masked": 1 } }))
            })
        }
        fn take_screenshot<'a>(
            &'a self,
            _session_id: &'a str,
            _clip: Option<BoundsRect>,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<
            'a,
            Result<crate::workbench::host::ScreenshotCapture, WppError>,
        > {
            Box::pin(async move {
                {
                    let mut st = self.state.lock().unwrap();
                    if !st.mask_active {
                        st.unmasked_capture = true;
                    }
                    st.timeline.push("capture_start".to_string());
                }
                // Hold the capture open long enough that a non-serialized concurrent request would race!
                tokio::time::sleep(Duration::from_millis(45)).await;
                {
                    let mut st = self.state.lock().unwrap();
                    if !st.mask_active {
                        st.unmasked_capture = true;
                    }
                    st.timeline.push("capture_end".to_string());
                }
                Ok(crate::workbench::host::ScreenshotCapture {
                    png_bytes: vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A],
                    width: 800,
                    height: 600,
                })
            })
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let ledger_home = tmp.path().join(".dudu");
    let proj_root = tmp.path().join("project-a");
    std::fs::create_dir_all(&ledger_home).unwrap();
    std::fs::create_dir_all(&proj_root).unwrap();

    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    mgr.set_resolved_env(ResolvedEnv {
        home_dir: tmp.path().to_path_buf(),
        ledger_home,
        ..Default::default()
    });
    mgr.set_project_local_roots("project-a", vec![proj_root.clone()]);

    let host = Arc::new(SerializedMaskHost {
        state: Mutex::new(MaskTrackState {
            mask_active: false,
            unmasked_capture: false,
            timeline: Vec::new(),
        }),
    });
    mgr.attach_page_host(host.clone());

    let open = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "conc-open".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/secrets", "projectSlug": "project-a" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    let out1 = proj_root.join("shot-1.png");
    let out2 = proj_root.join("shot-2.png");

    let (r1, r2) = tokio::join!(
        mgr.handle_request_async(WppRequest {
            wpp: 1,
            id: "conc-shot-1".into(),
            op: "screenshot".into(),
            session: Some(sid.clone()),
            args: json!({ "out": out1.to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        }),
        mgr.handle_request_async(WppRequest {
            wpp: 1,
            id: "conc-shot-2".into(),
            op: "screenshot".into(),
            session: Some(sid),
            args: json!({ "out": out2.to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
    );
    assert!(r1.ok, "concurrent shot 1 failed: {r1:?}");
    assert!(r2.ok, "concurrent shot 2 failed: {r2:?}");
    assert!(out1.is_file());
    assert!(out2.is_file());

    let st = host.state.lock().unwrap();
    assert!(
        !st.unmasked_capture,
        "concurrent screenshot must NEVER capture while secret mask is inactive"
    );
    assert!(!st.mask_active, "secret mask must be restored after all screenshots complete");
    assert_eq!(
        st.timeline,
        vec![
            "mask_on",
            "capture_start",
            "capture_end",
            "mask_off",
            "mask_on",
            "capture_start",
            "capture_end",
            "mask_off",
        ],
        "same-session concurrent screenshots must strictly serialize mask -> capture -> unmask"
    );
}

// ============================================================================
// Astra Round-3 Review Regression Tests (Fixes 1, 3, 4)
// ============================================================================

#[cfg(desktop)]
#[test]
fn concurrent_show_5_and_show_6_during_first_create_coalesce_and_converge_to_width_250_visible() {
    use crate::workbench::host_native::{SyncIntentDecision, SyncSeqGuard};

    let mut guard = SyncSeqGuard::default();
    let bounds_580 = BoundsRect {
        x: 680.0,
        y: 84.0,
        width: 580.0,
        height: 736.0,
    };
    let bounds_250 = BoundsRect {
        x: 680.0,
        y: 84.0,
        width: 250.0,
        height: 736.0,
    };
    let bounds_999 = BoundsRect {
        x: 0.0,
        y: 0.0,
        width: 999.0,
        height: 999.0,
    };

    // 1. show(5, width=580, visible=true) initiates serialized first creation
    assert_eq!(
        guard.record_sync_intent(
            "wb_conv",
            5,
            bounds_580.clone(),
            true,
            "http://localhost:5173/".into(),
        ),
        SyncIntentDecision::Proceed
    );
    assert!(guard.begin_create("wb_conv"));

    // 2. While show(5) is creating the WKWebView, resize show(6, width=250, visible=true) arrives!
    //    MUST coalesce into desired_state (NO duplicate label creation!) and NOT mark view hidden.
    assert_eq!(
        guard.record_sync_intent(
            "wb_conv",
            6,
            bounds_250.clone(),
            true,
            "http://localhost:5173/".into(),
        ),
        SyncIntentDecision::CoalescedIntoInFlightCreate
    );

    // 3. Stale show(4) arriving during creation is dropped without touching desired_state
    assert_eq!(
        guard.record_sync_intent(
            "wb_conv",
            4,
            bounds_999,
            true,
            "http://localhost:5173/stale".into(),
        ),
        SyncIntentDecision::Stale
    );

    // 4. show(5) finishes creation -> finish_create MUST return desired_state(seq=6, width=250, visible=true)!
    let converged = guard
        .finish_create("wb_conv")
        .expect("desired_state must exist after create");
    assert_eq!(converged.seq, 6);
    assert_eq!(converged.bounds, Some(bounds_250));
    assert!(converged.visible, "converged state after show(5)+show(6) must be visible=true");

    // 5. Mid-creation hide(8) during show(7) converges to visible=false (never covers modal!)
    assert_eq!(
        guard.record_sync_intent(
            "wb_hide_race",
            7,
            bounds_580.clone(),
            true,
            "http://localhost:5173/".into(),
        ),
        SyncIntentDecision::Proceed
    );
    assert!(guard.begin_create("wb_hide_race"));
    assert!(guard.accept_hide("wb_hide_race", 8));
    let hidden_state = guard.finish_create("wb_hide_race").unwrap();
    assert_eq!(hidden_state.seq, 8);
    assert!(!hidden_state.visible);

    // 6. Mid-creation global hide_all(10) during show(9) ALSO converges to visible=false!
    assert_eq!(
        guard.record_sync_intent(
            "wb_global_race",
            9,
            bounds_580.clone(),
            true,
            "http://localhost:5173/".into(),
        ),
        SyncIntentDecision::Proceed
    );
    assert!(guard.begin_create("wb_global_race"));
    guard.advance_global_hide(10);
    let global_hidden = guard.finish_create("wb_global_race").unwrap();
    assert_eq!(global_hidden.seq, 10);
    assert!(!global_hidden.visible);

    // 7. Session closed during creation -> finish_create returns None so creator closes the view!
    assert_eq!(
        guard.record_sync_intent(
            "wb_closed",
            11,
            bounds_580,
            true,
            "http://localhost:5173/".into(),
        ),
        SyncIntentDecision::Proceed
    );
    assert!(guard.begin_create("wb_closed"));
    guard.remove_session("wb_closed");
    assert!(guard.finish_create("wb_closed").is_none());
}

#[tokio::test]
async fn screenshot_rechecks_live_url_d3_and_epoch_after_lock_and_before_write_rejecting_navigation() {
    enum NavTrigger {
        None,
        MidCaptureNav { url: String },
        QueuedHoldAndNavAfterUnmask { next_url: String },
    }

    struct NavRaceShotHost {
        mgr: Arc<WorkbenchManager>,
        live_url: Mutex<String>,
        trigger: Mutex<NavTrigger>,
        capture_calls: Mutex<usize>,
    }

    impl crate::workbench::host::PageHost for NavRaceShotHost {
        fn capabilities(&self) -> crate::workbench::host::NativeCapabilities {
            crate::workbench::host::NativeCapabilities {
                supported: true,
                platform: "macos".into(),
                engine: "wkwebview".into(),
                isolated_world: true,
            }
        }
        fn has_view(&self, _session_id: &str) -> bool {
            true
        }
        fn sync_view<'a>(
            &'a self,
            _session: &'a PageSession,
            _bounds: BoundsRect,
            _visible: bool,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_view<'a>(
            &'a self,
            _session_id: &'a str,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_all<'a>(&'a self, _sync_seq: u64) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn navigate_view<'a>(
            &'a self,
            session: &'a PageSession,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            *self.live_url.lock().unwrap() = session.url.clone();
            Box::pin(async { Ok(()) })
        }
        fn reload_view<'a>(
            &'a self,
            _session_id: &'a str,
            _hard: bool,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_view<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_all<'a>(&'a self) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn current_url<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<Option<String>, WppError>> {
            let u = self.live_url.lock().unwrap().clone();
            Box::pin(async move { Ok(Some(u)) })
        }
        fn eval_runtime<'a>(
            &'a self,
            _session_id: &'a str,
            _op: &'a str,
            _args: Value,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<'a, Result<Value, WppError>> {
            Box::pin(async { Ok(json!({ "ok": true, "result": { "masked": 1 } })) })
        }
        fn take_screenshot<'a>(
            &'a self,
            session_id: &'a str,
            _clip: Option<BoundsRect>,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<
            'a,
            Result<crate::workbench::host::ScreenshotCapture, WppError>,
        > {
            *self.capture_calls.lock().unwrap() += 1;
            let sid = session_id.to_string();
            let trig = std::mem::replace(&mut *self.trigger.lock().unwrap(), NavTrigger::None);
            Box::pin(async move {
                match trig {
                    NavTrigger::None => {}
                    NavTrigger::MidCaptureNav { url } => {
                        *self.live_url.lock().unwrap() = url.clone();
                        self.mgr.on_native_page_load(&sid, &url, true);
                    }
                    NavTrigger::QueuedHoldAndNavAfterUnmask { next_url } => {
                        // Hold shot 1 open so shot 2 queues on screenshot_lock, then navigate right
                        // as shot 1 finishes its capture? No: let shot 1 succeed cleanly at epoch N,
                        // and navigate in a background task right after shot 1 writes!
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        // Navigate right after shot 1 completes pre-write? Wait — even simpler:
                        // trigger navigation BEFORE shot 1 exits -> BOTH shot 1 and queued shot 2
                        // see epoch change! Or navigate ONLY for shot 2 via a separate task.
                        // Here we keep shot 1 clean and let the test navigate on queue.
                        let _ = next_url;
                    }
                }
                Ok(crate::workbench::host::ScreenshotCapture {
                    png_bytes: vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A],
                    width: 800,
                    height: 600,
                })
            })
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let ledger_home = tmp.path().join(".dudu");
    let proj_root = tmp.path().join("project-a");
    std::fs::create_dir_all(&ledger_home).unwrap();
    std::fs::create_dir_all(&proj_root).unwrap();

    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    mgr.set_resolved_env(ResolvedEnv {
        home_dir: tmp.path().to_path_buf(),
        ledger_home,
        ..Default::default()
    });
    mgr.set_project_local_roots("project-a", vec![proj_root.clone()]);

    let host = Arc::new(NavRaceShotHost {
        mgr: mgr.clone(),
        live_url: Mutex::new("http://localhost:5173/page-a".to_string()),
        trigger: Mutex::new(NavTrigger::None),
        capture_calls: Mutex::new(0),
    });
    mgr.attach_page_host(host.clone());

    let open = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "nr-open".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/page-a", "projectSlug": "project-a" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    // 1. Mid-capture navigation to another localhost page -> MUST discard PNG & return stale_ref(navigation_changed)!
    let mid_nav_out = proj_root.join("mid-nav.png");
    *host.trigger.lock().unwrap() = NavTrigger::MidCaptureNav {
        url: "http://localhost:5173/page-b".to_string(),
    };
    let r_mid = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "nr-mid".into(),
            op: "screenshot".into(),
            session: Some(sid.clone()),
            args: json!({ "out": mid_nav_out.to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!r_mid.ok, "mid-capture navigation must reject screenshot");
    let err_mid = r_mid.error.unwrap();
    assert_eq!(err_mid.code, WppErrorCode::StaleRef);
    assert_eq!(
        err_mid
            .details
            .as_ref()
            .and_then(|d| d.get("reason"))
            .and_then(|v| v.as_str()),
        Some("navigation_changed")
    );
    assert!(
        !mid_nav_out.exists(),
        "mid-capture navigated screenshot MUST NOT be written to disk"
    );

    // 2. Mid-capture redirect to unapproved external domain -> MUST fail D3 & refuse write!
    let mid_ext_out = proj_root.join("mid-ext.png");
    *host.trigger.lock().unwrap() = NavTrigger::MidCaptureNav {
        url: "https://external.example/secret".to_string(),
    };
    let r_ext = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "nr-ext".into(),
            op: "screenshot".into(),
            session: Some(sid.clone()),
            args: json!({ "out": mid_ext_out.to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(!r_ext.ok, "mid-capture external redirect must fail D3");
    assert_eq!(r_ext.error.unwrap().code, WppErrorCode::NeedsConfirmation);
    assert!(
        !mid_ext_out.exists(),
        "external-redirected screenshot MUST NOT be written to disk"
    );

    // 3. Navigation occurring WHILE shot 2 is queued on `screenshot_lock`:
    //    Reset to safe localhost page; acquire shot 1 holding lock for 50ms while navigating mid-queue.
    *host.live_url.lock().unwrap() = "http://localhost:5173/queued-a".to_string();
    mgr.on_native_page_load(&sid, "http://localhost:5173/queued-a", true);
    *host.capture_calls.lock().unwrap() = 0;
    *host.trigger.lock().unwrap() = NavTrigger::QueuedHoldAndNavAfterUnmask {
        next_url: "http://localhost:5173/queued-b".to_string(),
    };

    let q1_out = proj_root.join("q1.png");
    let q2_out = proj_root.join("q2.png");
    let mgr_for_q2 = mgr.clone();
    let sid_for_q2 = sid.clone();
    let q2_out_clone = q2_out.clone();
    let host_for_nav = host.clone();
    let mgr_for_nav = mgr.clone();
    let sid_for_nav = sid.clone();

    let shot1_fut = mgr.handle_request_async(WppRequest {
        wpp: 1,
        id: "nr-q1".into(),
        op: "screenshot".into(),
        session: Some(sid.clone()),
        args: json!({ "out": q1_out.to_string_lossy() }),
        actor: None,
        deadline_ms: None,
    });
    let shot2_fut = async move {
        // Wait 15ms so shot 1 is definitely holding `screenshot_lock` before shot 2 queues.
        tokio::time::sleep(Duration::from_millis(15)).await;
        mgr_for_q2
            .handle_request_async(WppRequest {
                wpp: 1,
                id: "nr-q2".into(),
                op: "screenshot".into(),
                session: Some(sid_for_q2),
                args: json!({ "out": q2_out_clone.to_string_lossy() }),
                actor: None,
                deadline_ms: None,
            })
            .await
    };
    let nav_during_queue_fut = async move {
        // Trigger navigation at 30ms (while shot 1 is mid-capture AND shot 2 is queued!).
        tokio::time::sleep(Duration::from_millis(30)).await;
        *host_for_nav.live_url.lock().unwrap() = "http://localhost:5173/queued-b".to_string();
        mgr_for_nav.on_native_page_load(&sid_for_nav, "http://localhost:5173/queued-b", true);
    };

    let (r_q1, r_q2, ()) = tokio::join!(shot1_fut, shot2_fut, nav_during_queue_fut);
    // Shot 1 navigated mid-capture -> rejected before write; Shot 2 navigated while queued -> rejected BEFORE capture!
    assert!(!r_q1.ok);
    assert_eq!(r_q1.error.unwrap().code, WppErrorCode::StaleRef);
    assert!(!q1_out.exists(), "shot 1 navigated mid-capture must not write");

    assert!(!r_q2.ok);
    let q2_err = r_q2.error.unwrap();
    assert_eq!(q2_err.code, WppErrorCode::StaleRef);
    assert_eq!(
        q2_err
            .details
            .as_ref()
            .and_then(|d| d.get("reason"))
            .and_then(|v| v.as_str()),
        Some("navigation_changed")
    );
    assert!(!q2_out.exists(), "queued shot 2 must not write after navigation");
    assert_eq!(
        *host.capture_calls.lock().unwrap(),
        1,
        "queued shot 2 must be rejected post-lock BEFORE running take_screenshot"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn screenshot_rejects_parent_directory_rename_during_capture_instead_of_returning_missing_path() {
    struct RenameParentHost {
        src_dir: PathBuf,
        dst_dir: PathBuf,
    }

    impl crate::workbench::host::PageHost for RenameParentHost {
        fn capabilities(&self) -> crate::workbench::host::NativeCapabilities {
            crate::workbench::host::NativeCapabilities {
                supported: true,
                platform: "macos".into(),
                engine: "wkwebview".into(),
                isolated_world: true,
            }
        }
        fn has_view(&self, _session_id: &str) -> bool {
            true
        }
        fn sync_view<'a>(
            &'a self,
            _session: &'a PageSession,
            _bounds: BoundsRect,
            _visible: bool,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_view<'a>(
            &'a self,
            _session_id: &'a str,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_all<'a>(&'a self, _sync_seq: u64) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn navigate_view<'a>(
            &'a self,
            _session: &'a PageSession,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn reload_view<'a>(
            &'a self,
            _session_id: &'a str,
            _hard: bool,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_view<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_all<'a>(&'a self) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn current_url<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<Option<String>, WppError>> {
            Box::pin(async { Ok(Some("http://localhost:5173/".to_string())) })
        }
        fn eval_runtime<'a>(
            &'a self,
            _session_id: &'a str,
            _op: &'a str,
            _args: Value,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<'a, Result<Value, WppError>> {
            Box::pin(async { Ok(json!({ "ok": true, "result": { "masked": 0 } })) })
        }
        fn take_screenshot<'a>(
            &'a self,
            _session_id: &'a str,
            _clip: Option<BoundsRect>,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<
            'a,
            Result<crate::workbench::host::ScreenshotCapture, WppError>,
        > {
            let src = self.src_dir.clone();
            let dst = self.dst_dir.clone();
            Box::pin(async move {
                // Mid-capture pure parent directory rename inside project root (no symlink)!
                std::fs::rename(&src, &dst).unwrap();
                Ok(crate::workbench::host::ScreenshotCapture {
                    png_bytes: vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A],
                    width: 640,
                    height: 480,
                })
            })
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let ledger_home = tmp.path().join(".dudu");
    let proj_root = tmp.path().join("project-a");
    let src_dir = proj_root.join("captures");
    let dst_dir = proj_root.join("captures_renamed");
    std::fs::create_dir_all(&ledger_home).unwrap();
    std::fs::create_dir_all(&src_dir).unwrap();

    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    mgr.set_resolved_env(ResolvedEnv {
        home_dir: tmp.path().to_path_buf(),
        ledger_home,
        ..Default::default()
    });
    mgr.set_project_local_roots("project-a", vec![proj_root.clone()]);
    mgr.attach_page_host(Arc::new(RenameParentHost {
        src_dir: src_dir.clone(),
        dst_dir: dst_dir.clone(),
    }));

    let open = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "ren-open".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/", "projectSlug": "project-a" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    let requested_out = src_dir.join("shot.png");
    let res = mgr
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "ren-shot".into(),
            op: "screenshot".into(),
            session: Some(sid),
            args: json!({ "out": requested_out.to_string_lossy() }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(
        !res.ok,
        "pure parent-dir rename mid-capture must return an error instead of a non-existent path"
    );
    let err = res.error.unwrap();
    assert_eq!(err.code, WppErrorCode::PolicyDenied);
    assert_eq!(
        err.details
            .as_ref()
            .and_then(|d| d.get("reason"))
            .and_then(|v| v.as_str()),
        Some("path_identity_changed")
    );
    assert!(!requested_out.exists());
    assert!(!dst_dir.join("shot.png").exists());
}

#[tokio::test]
async fn p0d_capture_session_frame_masks_secrets_returns_elements_and_serves_cached_when_detached() {
    struct MockMirrorHost {
        has_view_flag: std::sync::atomic::AtomicBool,
        fail_mask: std::sync::atomic::AtomicBool,
        trace: Mutex<Vec<String>>,
    }

    impl crate::workbench::host::PageHost for MockMirrorHost {
        fn capabilities(&self) -> crate::workbench::host::NativeCapabilities {
            crate::workbench::host::NativeCapabilities {
                supported: true,
                platform: "macos".into(),
                engine: "wkwebview".into(),
                isolated_world: true,
            }
        }
        fn has_view(&self, _session_id: &str) -> bool {
            self.has_view_flag.load(std::sync::atomic::Ordering::SeqCst)
        }
        fn sync_view<'a>(
            &'a self,
            _session: &'a PageSession,
            _bounds: BoundsRect,
            _visible: bool,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_view<'a>(
            &'a self,
            _session_id: &'a str,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_all<'a>(&'a self, _sync_seq: u64) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn navigate_view<'a>(
            &'a self,
            _session: &'a PageSession,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn reload_view<'a>(
            &'a self,
            _session_id: &'a str,
            _hard: bool,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_view<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_all<'a>(&'a self) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn current_url<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<Option<String>, WppError>> {
            Box::pin(async {
                Ok(Some(
                    "http://localhost:5173/dashboard?token=sk-secret-1234567890abcdef".to_string(),
                ))
            })
        }
        fn eval_runtime<'a>(
            &'a self,
            _session_id: &'a str,
            op: &'a str,
            args: Value,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<'a, Result<Value, WppError>> {
            let op_owned = op.to_string();
            let fail = self.fail_mask.load(std::sync::atomic::Ordering::SeqCst);
            Box::pin(async move {
                if op_owned == "maskSecrets" {
                    let enabled = args.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                    self.trace.lock().unwrap().push(format!("mask:{enabled}"));
                    if fail && enabled {
                        return Err(WppError::new(
                            WppErrorCode::Timeout,
                            "simulated mask failure",
                        ));
                    }
                    return Ok(json!({ "ok": true, "result": { "masked": 1 } }));
                }
                if op_owned == "snapshot" {
                    self.trace.lock().unwrap().push("snapshot".to_string());
                    return Ok(json!({
                        "ok": true,
                        "result": {
                            "title": "Settings",
                            "epoch": 1,
                            "maxRefNum": 2,
                            "viewport": { "width": 1280, "height": 800 },
                            "elements": [
                                {
                                    "ref": "@e1",
                                    "role": "button",
                                    "name": "Save Changes",
                                    "bounds": { "x": 100, "y": 200, "w": 120, "h": 40 }
                                }
                            ]
                        }
                    }));
                }
                Ok(json!({ "ok": true, "result": {} }))
            })
        }
        fn take_screenshot<'a>(
            &'a self,
            _session_id: &'a str,
            _clip: Option<BoundsRect>,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<
            'a,
            Result<crate::workbench::host::ScreenshotCapture, WppError>,
        > {
            Box::pin(async move {
                self.trace.lock().unwrap().push("screenshot".to_string());
                Ok(crate::workbench::host::ScreenshotCapture {
                    png_bytes: vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00],
                    width: 1280,
                    height: 800,
                })
            })
        }
    }

    let host = Arc::new(MockMirrorHost {
        has_view_flag: std::sync::atomic::AtomicBool::new(true),
        fail_mask: std::sync::atomic::AtomicBool::new(false),
        trace: Mutex::new(Vec::new()),
    });
    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    mgr.attach_page_host(host.clone());

    let sess = mgr
        .ensure_ui_session(
            Some("wb_p0d_test"),
            "http://localhost:5173/dashboard?token=sk-secret-1234567890abcdef",
            None,
            Some("demo"),
            Some("Settings"),
            true,
        )
        .unwrap();

    // 1. Live masked capture with semantic snapshot
    let frame = mgr
        .capture_session_frame(&sess.id, true, true)
        .await
        .expect("capture_session_frame must succeed");
    assert!(frame.masked);
    assert!(!frame.stale);
    assert_eq!(frame.viewport_width, 1280);
    assert_eq!(frame.viewport_height, 800);
    assert!(frame.image_data_url.starts_with("data:image/png;base64,"));
    assert!(
        !frame.url.contains("sk-secret-1234567890abcdef"),
        "URL secrets must be redacted in frame payload: {}",
        frame.url
    );
    assert_eq!(frame.elements.len(), 1);
    assert_eq!(frame.elements[0].element_ref, "@e1");
    assert_eq!(frame.elements[0].name, "Save Changes");

    let trace = host.trace.lock().unwrap().clone();
    assert_eq!(
        trace,
        vec!["mask:true", "screenshot", "mask:false", "snapshot"]
    );

    // 2. Mirror session listing reports live view & cached frame & redacted URL
    let list = mgr.list_mirror_sessions(Some("demo"));
    assert_eq!(list.len(), 1);
    assert!(list[0].has_live_view);
    assert!(list[0].has_cached_frame);
    assert!(!list[0].url.contains("sk-secret-1234567890abcdef"));

    // 3. When desktop native view detaches, mirror gracefully serves cached frame with stale=true
    host.has_view_flag
        .store(false, std::sync::atomic::Ordering::SeqCst);
    let cached = mgr
        .capture_session_frame(&sess.id, true, true)
        .await
        .expect("should return cached frame when view detached");
    assert!(cached.stale);
    assert!(cached.masked);
    assert_eq!(cached.elements.len(), 1);

    // 4. Fail-closed: if maskSecrets fails on live view, NEVER capture screenshot
    host.has_view_flag
        .store(true, std::sync::atomic::Ordering::SeqCst);
    host.fail_mask
        .store(true, std::sync::atomic::Ordering::SeqCst);
    host.trace.lock().unwrap().clear();
    let err = mgr
        .capture_session_frame(&sess.id, true, true)
        .await
        .expect_err("must fail closed when maskSecrets fails");
    assert_eq!(err.code, WppErrorCode::PolicyDenied);
    let after_fail_trace = host.trace.lock().unwrap().clone();
    assert_eq!(after_fail_trace, vec!["mask:true"]);
}

#[cfg(unix)]
#[tokio::test]
async fn p0d_save_annotated_png_enforces_png_magic_0600_perms_and_blocks_traversal_and_symlinks() {
    use base64::Engine as _;
    use std::os::unix::fs::PermissionsExt;

    let tmp = tempfile::tempdir().unwrap();
    let ledger_home = tmp.path().join(".dudu");
    let outside = tmp.path().join("outside");
    std::fs::create_dir_all(&ledger_home).unwrap();
    std::fs::create_dir_all(&outside).unwrap();

    let core = crate::host_core::HostCore::new_with_env(ResolvedEnv {
        home_dir: tmp.path().to_path_buf(),
        ledger_home: ledger_home.clone(),
        ..Default::default()
    });

    let valid_png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D];
    let valid_b64 = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&valid_png)
    );

    // 1. Valid PNG persists safely under `<ledger_home>/projects/demo/attachments/` with 0600 mode
    let saved = crate::workbench::save_annotated_png_core(
        &core,
        Some("demo".to_string()),
        Some("wb_abc".to_string()),
        valid_b64.clone(),
        None,
        None,
    )
    .await
    .expect("valid annotated PNG must save");
    assert!(saved.is_image);
    assert_eq!(saved.bytes, valid_png.len() as u64);
    let saved_path = PathBuf::from(&saved.path);
    assert!(saved_path.exists());
    assert!(saved_path.starts_with(std::fs::canonicalize(&ledger_home).unwrap().join("projects/demo/attachments")));
    let mode = std::fs::metadata(&saved_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
    assert_eq!(std::fs::read(&saved_path).unwrap(), valid_png);

    // 2. Non-PNG payload rejected
    let not_png_b64 = base64::engine::general_purpose::STANDARD.encode(b"not a png payload");
    let non_png_err = crate::workbench::save_annotated_png_core(
        &core,
        Some("demo".to_string()),
        Some("wb_abc".to_string()),
        not_png_b64,
        None,
        None,
    )
    .await
    .expect_err("non-PNG bytes must be rejected");
    assert!(non_png_err.contains("PNG"));

    // 3. Path traversal / hidden project slugs rejected
    for bad_slug in ["../outside", "a/b", "..", ".hidden", "demo\\evil"] {
        let err = crate::workbench::save_annotated_png_core(
            &core,
            Some(bad_slug.to_string()),
            Some("wb_abc".to_string()),
            valid_b64.clone(),
            None,
            None,
        )
        .await
        .expect_err(&format!("bad slug '{bad_slug}' must be rejected"));
        assert!(err.contains("invalid projectSlug"));
    }

    // 4. Symlinked attachments directory rejected via O_DIRECTORY | O_NOFOLLOW
    let sym_proj = ledger_home.join("projects").join("symproj");
    std::fs::create_dir_all(&sym_proj).unwrap();
    std::os::unix::fs::symlink(&outside, sym_proj.join("attachments")).unwrap();
    let sym_err = crate::workbench::save_annotated_png_core(
        &core,
        Some("symproj".to_string()),
        Some("wb_abc".to_string()),
        valid_b64,
        None,
        None,
    )
    .await
    .expect_err("symlinked attachments directory must be rejected");
    assert!(sym_err.contains("symlink") || sym_err.contains("refusing"));
    assert_eq!(
        std::fs::read_dir(&outside).unwrap().count(),
        0,
        "nothing may be written outside ledger_home through a symlink"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn p0d_daemon_primary_forwards_mirror_frame_capture_to_gui_follower_over_socket() {
    use base64::Engine as _;

    struct LargeFrameGuiHost {
        fail_mask: std::sync::atomic::AtomicBool,
        trace: Mutex<Vec<String>>,
        png_bytes: Vec<u8>,
    }

    impl crate::workbench::host::PageHost for LargeFrameGuiHost {
        fn capabilities(&self) -> crate::workbench::host::NativeCapabilities {
            crate::workbench::host::NativeCapabilities {
                supported: true,
                platform: "macos".into(),
                engine: "wkwebview".into(),
                isolated_world: true,
            }
        }
        fn has_view(&self, _session_id: &str) -> bool {
            true
        }
        fn sync_view<'a>(
            &'a self,
            _session: &'a PageSession,
            _bounds: BoundsRect,
            _visible: bool,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_view<'a>(
            &'a self,
            _session_id: &'a str,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_all<'a>(&'a self, _sync_seq: u64) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn navigate_view<'a>(
            &'a self,
            _session: &'a PageSession,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn reload_view<'a>(
            &'a self,
            _session_id: &'a str,
            _hard: bool,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_view<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_all<'a>(&'a self) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn current_url<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<Option<String>, WppError>> {
            Box::pin(async { Ok(Some("http://localhost:5173/live-mirror".to_string())) })
        }
        fn eval_runtime<'a>(
            &'a self,
            _session_id: &'a str,
            op: &'a str,
            args: Value,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<'a, Result<Value, WppError>> {
            let op_owned = op.to_string();
            let fail = self.fail_mask.load(std::sync::atomic::Ordering::SeqCst);
            Box::pin(async move {
                if op_owned == "maskSecrets" {
                    let enabled = args.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                    self.trace.lock().unwrap().push(format!("mask:{enabled}"));
                    if fail && enabled {
                        return Err(WppError::new(
                            WppErrorCode::Timeout,
                            "simulated mask failure on GUI follower",
                        ));
                    }
                    return Ok(json!({ "ok": true, "result": { "masked": 2 } }));
                }
                if op_owned == "snapshot" {
                    self.trace.lock().unwrap().push("snapshot".to_string());
                    return Ok(json!({
                        "ok": true,
                        "result": {
                            "title": "Live Mirror App",
                            "epoch": 1,
                            "maxRefNum": 1,
                            "viewport": { "width": 1440, "height": 900 },
                            "elements": [
                                {
                                    "ref": "@e1",
                                    "role": "button",
                                    "name": "Run Check",
                                    "bounds": { "x": 120, "y": 80, "w": 140, "h": 40 }
                                }
                            ]
                        }
                    }));
                }
                Ok(json!({ "ok": true, "result": {} }))
            })
        }
        fn take_screenshot<'a>(
            &'a self,
            _session_id: &'a str,
            _clip: Option<BoundsRect>,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<
            'a,
            Result<crate::workbench::host::ScreenshotCapture, WppError>,
        > {
            let png = self.png_bytes.clone();
            Box::pin(async move {
                self.trace.lock().unwrap().push("screenshot".to_string());
                Ok(crate::workbench::host::ScreenshotCapture {
                    png_bytes: png,
                    width: 1440,
                    height: 900,
                })
            })
        }
    }

    let tmp = tempfile::Builder::new()
        .prefix("wbfwd")
        .tempdir_in("/tmp")
        .unwrap();
    let sock_path = tmp.path().join("workbench.sock");
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    // 1. Daemon primary has NO local PageHost and NO pre-populated cache
    let daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
    let daemon_out = daemon
        .start_control_socket(sock_path.clone(), HostRole::Daemon, shutdown_rx.clone())
        .await
        .unwrap();
    assert!(matches!(daemon_out, SocketStartOutcome::BoundPrimary { .. }));

    // 2. GUI follower attaches a PageHost producing a >300 KiB valid PNG (exceeds 256 KiB line cap)
    let mut big_png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    big_png.resize(300 * 1024, 0x42);

    let gui = Arc::new(WorkbenchManager::new(EventBus::new()));
    let gui_host = Arc::new(LargeFrameGuiHost {
        fail_mask: std::sync::atomic::AtomicBool::new(false),
        trace: Mutex::new(Vec::new()),
        png_bytes: big_png.clone(),
    });
    gui.attach_page_host(gui_host.clone());
    let gui_out = gui
        .start_control_socket(sock_path.clone(), HostRole::Gui, shutdown_rx.clone())
        .await
        .unwrap();
    assert!(matches!(gui_out, SocketStartOutcome::FollowingPeer { .. }));

    // Wait until daemon registers the GUI follower's L2 bridge
    for _ in 0..80 {
        if daemon.has_remote_l2_bridge() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(daemon.has_remote_l2_bridge());

    // Open a session on daemon primary and wait for GUI follower to receive replicated session
    let open = daemon
        .handle_request_async(WppRequest {
            wpp: 1,
            id: "fwd-open".into(),
            op: "open".into(),
            session: None,
            args: json!({ "url": "http://localhost:5173/live-mirror", "projectSlug": "demo" }),
            actor: None,
            deadline_ms: None,
        })
        .await;
    assert!(open.ok, "open failed: {:?}", open.error);
    let sid = open.result.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    for _ in 0..80 {
        if gui.get_session(&sid).is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(gui.get_session(&sid).is_some());

    // Daemon mirror session listing sees live view via GUI follower
    let sessions = daemon.list_mirror_sessions(Some("demo"));
    assert_eq!(sessions.len(), 1);
    assert!(sessions[0].has_live_view);
    assert!(!sessions[0].has_cached_frame);

    // 3. Request frame from daemon primary (NO pre-filled cache!) -> forwarded over WPP to GUI follower!
    let frame = daemon
        .capture_session_frame(&sid, true, true)
        .await
        .expect("daemon primary must forward capture_session_frame to connected GUI follower");
    assert!(frame.masked);
    assert!(!frame.stale);
    assert_eq!(frame.viewport_width, 1440);
    assert_eq!(frame.viewport_height, 900);
    assert_eq!(frame.elements.len(), 1);
    assert_eq!(frame.elements[0].element_ref, "@e1");
    let raw_b64 = frame
        .image_data_url
        .strip_prefix("data:image/png;base64,")
        .unwrap();
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(raw_b64)
        .unwrap();
    assert_eq!(decoded.len(), big_png.len());
    assert_eq!(
        gui_host.trace.lock().unwrap().clone(),
        vec!["mask:true", "screenshot", "mask:false", "snapshot"]
    );

    // 4. Fail-closed propagation: if GUI follower masking fails, daemon MUST return PolicyDenied
    //    (never silently return the previously cached frame!)
    gui_host
        .fail_mask
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let err = daemon
        .capture_session_frame(&sid, true, true)
        .await
        .expect_err("PolicyDenied from GUI follower must fail closed on daemon");
    assert_eq!(err.code, WppErrorCode::PolicyDenied);

    let _ = shutdown_tx.send(true);
}

#[cfg(unix)]
#[tokio::test]
async fn p0d_save_annotated_png_fails_closed_when_remote_hc_put_fails() {
    use base64::Engine as _;
    use std::os::unix::fs::PermissionsExt;

    let tmp = tempfile::tempdir().unwrap();
    let ledger_home = tmp.path().join(".dudu");
    std::fs::create_dir_all(&ledger_home).unwrap();

    let fake_hc = tmp.path().join("hc");
    std::fs::write(
        &fake_hc,
        "#!/bin/sh\necho 'remote ssh transport failed' >&2\nexit 1\n",
    )
    .unwrap();
    std::fs::set_permissions(&fake_hc, std::fs::Permissions::from_mode(0o755)).unwrap();

    let core = crate::host_core::HostCore::new_with_env(ResolvedEnv {
        home_dir: tmp.path().to_path_buf(),
        ledger_home,
        hc_path: Some(fake_hc),
        ..Default::default()
    });

    let valid_png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00];
    let valid_b64 = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&valid_png)
    );

    // 1. Failing `hc put` MUST return Err (never silently degrade to returning local path!)
    let err = crate::workbench::save_annotated_png_core(
        &core,
        Some("demo".into()),
        Some("wb_remote".into()),
        valid_b64.clone(),
        Some("remote-box".into()),
        Some("t99".into()),
    )
    .await
    .expect_err("failed remote hc put must not silently fall back to local path");
    assert!(
        err.contains("remote-box") && err.contains("remote ssh transport failed"),
        "unexpected remote upload error: {err}"
    );

    // 2. Remote machine specified without terminal address MUST also fail closed
    let missing_term_err = crate::workbench::save_annotated_png_core(
        &core,
        Some("demo".into()),
        Some("wb_remote".into()),
        valid_b64,
        Some("remote-box".into()),
        None,
    )
    .await
    .expect_err("remote machine without terminal must fail closed");
    assert!(missing_term_err.contains("missing remote terminal"));
}

#[test]
fn p0d_non_unix_attachment_boundary_rejects_reparse_attrs_symlinks_and_parent_traversal() {
    use crate::workbench::{
        is_windows_reparse_point_attr, prepare_safe_attachment_path_non_unix,
        WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT,
    };

    // 1. Windows FILE_ATTRIBUTE_REPARSE_POINT (0x0400) bitmask detection
    assert!(is_windows_reparse_point_attr(WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT));
    assert!(is_windows_reparse_point_attr(0x0010 | WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT));
    assert!(!is_windows_reparse_point_attr(0x0010)); // normal directory

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("ledger");
    let outside = tmp.path().join("outside");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    let canon_root = std::fs::canonicalize(&root).unwrap();

    // 2. Normal segment creation inside root succeeds
    let ok_path = prepare_safe_attachment_path_non_unix(
        &canon_root,
        std::path::Path::new("projects/demo/attachments"),
        "shot.png",
    )
    .expect("normal path inside root must succeed");
    assert!(ok_path.starts_with(&canon_root));

    // 3. Parent traversal (`..`) rejected
    let trav_err = prepare_safe_attachment_path_non_unix(
        &canon_root,
        std::path::Path::new("projects/../outside"),
        "shot.png",
    )
    .expect_err("parent traversal must be rejected");
    assert_eq!(trav_err.code, WppErrorCode::PolicyDenied);

    // 4. Symlink / junction segment rejected
    #[cfg(unix)]
    {
        let sym_proj = canon_root.join("projects").join("junction_proj");
        std::fs::create_dir_all(&sym_proj).unwrap();
        std::os::unix::fs::symlink(&outside, sym_proj.join("attachments")).unwrap();
        let sym_err = prepare_safe_attachment_path_non_unix(
            &canon_root,
            std::path::Path::new("projects/junction_proj/attachments"),
            "shot.png",
        )
        .expect_err("symlinked attachments directory must be rejected");
        assert_eq!(sym_err.code, WppErrorCode::PolicyDenied);
    }

    // 5. Win32 FILE_RENAME_INFO handle-pinned layout & path-separator rejection
    let target_utf16: Vec<u16> = "shot.png".encode_utf16().collect();
    let buf64 =
        crate::workbench::encode_windows_file_rename_info(0x1234_5678_9abc_def0, &target_utf16, 8)
            .expect("valid relative name must encode FILE_RENAME_INFO");
    assert_eq!(buf64[0], 1); // ReplaceIfExists = TRUE
    assert_eq!(
        u64::from_le_bytes(buf64[8..16].try_into().unwrap()),
        0x1234_5678_9abc_def0
    );
    assert_eq!(
        u32::from_le_bytes(buf64[16..20].try_into().unwrap()),
        (target_utf16.len() * 2) as u32
    );
    let bad_utf16: Vec<u16> = "..\\evil.png".encode_utf16().collect();
    let bad_rename = crate::workbench::encode_windows_file_rename_info(0x100, &bad_utf16, 8)
        .expect_err("path separators in handle-relative rename must be rejected");
    assert_eq!(bad_rename.code, WppErrorCode::PolicyDenied);
}

#[cfg(unix)]
#[tokio::test]
async fn p0d_ordinary_wpp_clients_are_denied_capture_frame_and_mirror_frame_request() {
    let tmp = tempfile::Builder::new()
        .prefix("wbdeny")
        .tempdir_in("/tmp")
        .unwrap();
    let sock_path = tmp.path().join("workbench.sock");
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let mgr = Arc::new(WorkbenchManager::new(EventBus::new()));
    mgr.start_control_socket(sock_path.clone(), HostRole::Gui, shutdown_rx)
        .await
        .unwrap();

    for forbidden_op in ["capture_frame", "mirror_frame_request"] {
        let direct = mgr
            .handle_request_async(WppRequest {
                wpp: 1,
                id: format!("direct-{forbidden_op}"),
                op: forbidden_op.into(),
                session: Some("wb_any".into()),
                args: json!({ "refresh": true }),
                actor: None,
                deadline_ms: None,
            })
            .await;
        assert!(!direct.ok, "{forbidden_op} must be rejected directly");
        assert_eq!(direct.error.unwrap().code, WppErrorCode::PolicyDenied);

        let via_sock = send_wpp_request(
            &sock_path,
            &WppRequest {
                wpp: 1,
                id: format!("sock-{forbidden_op}"),
                op: forbidden_op.into(),
                session: Some("wb_any".into()),
                args: json!({ "refresh": true }),
                actor: None,
                deadline_ms: None,
            },
        )
        .await
        .expect("socket should return structured WPP error");
        assert!(!via_sock.ok, "{forbidden_op} must be rejected over WPP socket");
        assert_eq!(via_sock.error.unwrap().code, WppErrorCode::PolicyDenied);
    }

    let _ = shutdown_tx.send(true);
}

#[cfg(unix)]
#[tokio::test]
async fn p0d_bidirectional_startup_orders_sync_manual_ui_sessions_and_forward_mirror_frames() {
    use base64::Engine as _;

    struct BidirectionalGuiHost {
        png_bytes: Vec<u8>,
        url: Mutex<String>,
    }

    impl crate::workbench::host::PageHost for BidirectionalGuiHost {
        fn capabilities(&self) -> crate::workbench::host::NativeCapabilities {
            crate::workbench::host::NativeCapabilities {
                supported: true,
                platform: "macos".into(),
                engine: "wkwebview".into(),
                isolated_world: true,
            }
        }
        fn has_view(&self, _session_id: &str) -> bool {
            true
        }
        fn sync_view<'a>(
            &'a self,
            _session: &'a PageSession,
            _bounds: BoundsRect,
            _visible: bool,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_view<'a>(
            &'a self,
            _session_id: &'a str,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_all<'a>(&'a self, _sync_seq: u64) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn navigate_view<'a>(
            &'a self,
            _session: &'a PageSession,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn reload_view<'a>(
            &'a self,
            _session_id: &'a str,
            _hard: bool,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_view<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_all<'a>(&'a self) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn current_url<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<Option<String>, WppError>> {
            let u = self.url.lock().unwrap().clone();
            Box::pin(async move { Ok(Some(u)) })
        }
        fn eval_runtime<'a>(
            &'a self,
            _session_id: &'a str,
            op: &'a str,
            _args: Value,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<'a, Result<Value, WppError>> {
            let op_owned = op.to_string();
            Box::pin(async move {
                if op_owned == "maskSecrets" {
                    return Ok(json!({ "ok": true, "result": { "masked": 1 } }));
                }
                if op_owned == "snapshot" {
                    return Ok(json!({
                        "ok": true,
                        "result": {
                            "title": "BiDir Tab",
                            "epoch": 1,
                            "maxRefNum": 1,
                            "viewport": { "width": 1200, "height": 800 },
                            "elements": [
                                {
                                    "ref": "@e1",
                                    "role": "button",
                                    "name": "Sync OK",
                                    "bounds": { "x": 10, "y": 20, "w": 80, "h": 30 }
                                }
                            ]
                        }
                    }));
                }
                Ok(json!({ "ok": true, "result": {} }))
            })
        }
        fn take_screenshot<'a>(
            &'a self,
            _session_id: &'a str,
            _clip: Option<BoundsRect>,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<
            'a,
            Result<crate::workbench::host::ScreenshotCapture, WppError>,
        > {
            let png = self.png_bytes.clone();
            Box::pin(async move {
                Ok(crate::workbench::host::ScreenshotCapture {
                    png_bytes: png,
                    width: 1200,
                    height: 800,
                })
            })
        }
    }

    let mut big_png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    big_png.resize(300 * 1024, 0x55);

    // =========================================================================
    // Order A: GUI starts FIRST (socket owner), Daemon starts SECOND (follower)
    // =========================================================================
    {
        let tmp = tempfile::Builder::new()
            .prefix("wbgui1")
            .tempdir_in("/tmp")
            .unwrap();
        let sock_path = tmp.path().join("workbench.sock");
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let gui = Arc::new(WorkbenchManager::new(EventBus::new()));
        gui.attach_page_host(Arc::new(BidirectionalGuiHost {
            png_bytes: big_png.clone(),
            url: Mutex::new("http://localhost:5173/gui-first".to_string()),
        }));
        let gui_out = gui
            .start_control_socket(sock_path.clone(), HostRole::Gui, shutdown_rx.clone())
            .await
            .unwrap();
        assert!(matches!(gui_out, SocketStartOutcome::BoundPrimary { .. }));

        let daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
        let daemon_out = daemon
            .start_control_socket(sock_path.clone(), HostRole::Daemon, shutdown_rx.clone())
            .await
            .unwrap();
        assert!(matches!(daemon_out, SocketStartOutcome::FollowingPeer { .. }));

        for _ in 0..80 {
            if daemon.has_remote_mirror_bridge() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            daemon.has_remote_mirror_bridge(),
            "daemon follower must establish trusted mirror bridge to GUI primary"
        );

        // User manually opens a page in GUI primary AFTER daemon connected
        let manual = gui
            .ensure_ui_session(
                None,
                "http://localhost:5173/gui-first",
                None,
                Some("demo"),
                Some("GUI First Tab"),
                true,
            )
            .unwrap();

        for _ in 0..80 {
            if daemon.get_session(&manual.id).is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            daemon.get_session(&manual.id).is_some(),
            "daemon follower must receive manual UI session opened on GUI primary"
        );
        let listed = daemon.list_mirror_sessions(Some("demo"));
        assert_eq!(listed.len(), 1);
        assert!(listed[0].has_live_view);

        // Daemon follower requests frame from GUI primary via trusted internal mirror channel
        let frame = daemon
            .capture_session_frame(&manual.id, true, true)
            .await
            .expect("daemon follower must fetch live masked frame from GUI primary");
        assert!(frame.masked);
        assert!(!frame.stale);
        assert_eq!(frame.elements[0].element_ref, "@e1");
        let raw_b64 = frame
            .image_data_url
            .strip_prefix("data:image/png;base64,")
            .unwrap();
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(raw_b64)
                .unwrap()
                .len(),
            big_png.len()
        );

        // Closing tab on GUI primary propagates removal to daemon follower
        gui.notify_ui_session_closed(&manual.id);
        for _ in 0..80 {
            if daemon.get_session(&manual.id).is_none() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(daemon.get_session(&manual.id).is_none());

        let _ = shutdown_tx.send(true);
    }

    // =========================================================================
    // Order B: Daemon starts FIRST (socket owner), GUI starts SECOND (follower)
    //          User manually opens a browser tab in GUI -> synced upstream to Daemon!
    // =========================================================================
    {
        let tmp = tempfile::Builder::new()
            .prefix("wbdmn1")
            .tempdir_in("/tmp")
            .unwrap();
        let sock_path = tmp.path().join("workbench.sock");
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
        let daemon_out = daemon
            .start_control_socket(sock_path.clone(), HostRole::Daemon, shutdown_rx.clone())
            .await
            .unwrap();
        assert!(matches!(daemon_out, SocketStartOutcome::BoundPrimary { .. }));

        let gui = Arc::new(WorkbenchManager::new(EventBus::new()));
        gui.attach_page_host(Arc::new(BidirectionalGuiHost {
            png_bytes: big_png.clone(),
            url: Mutex::new("http://localhost:5173/daemon-first-manual".to_string()),
        }));
        let gui_out = gui
            .start_control_socket(sock_path.clone(), HostRole::Gui, shutdown_rx.clone())
            .await
            .unwrap();
        assert!(matches!(gui_out, SocketStartOutcome::FollowingPeer { .. }));

        for _ in 0..80 {
            if daemon.has_remote_mirror_bridge() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(daemon.has_remote_mirror_bridge());

        // User manually opens a page in GUI follower (NOT via daemon WPP `open`)
        let manual = gui
            .ensure_ui_session(
                None,
                "http://localhost:5173/daemon-first-manual",
                None,
                Some("demo"),
                Some("Manual Desktop Tab"),
                true,
            )
            .unwrap();

        for _ in 0..80 {
            if daemon.get_session(&manual.id).is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            daemon.get_session(&manual.id).is_some(),
            "manual UI session opened in GUI follower must sync upstream to daemon primary"
        );
        let listed = daemon.list_mirror_sessions(Some("demo"));
        assert_eq!(listed.len(), 1);
        assert!(listed[0].has_live_view);

        // Daemon primary forwards frame capture to GUI follower for the manually opened session
        let frame = daemon
            .capture_session_frame(&manual.id, true, true)
            .await
            .expect("daemon primary must fetch live frame for manually opened GUI follower tab");
        assert!(frame.masked);
        assert!(!frame.stale);
        assert_eq!(frame.elements[0].element_ref, "@e1");
        let raw_b64 = frame
            .image_data_url
            .strip_prefix("data:image/png;base64,")
            .unwrap();
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(raw_b64)
                .unwrap()
                .len(),
            big_png.len()
        );

        // Closing manual tab on GUI follower removes it from daemon primary
        gui.notify_ui_session_closed(&manual.id);
        for _ in 0..80 {
            if daemon.get_session(&manual.id).is_none() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(daemon.get_session(&manual.id).is_none());

        let _ = shutdown_tx.send(true);
    }
}

#[cfg(unix)]
#[tokio::test]
async fn p0d_mirror_bridge_rejects_impersonated_daemon_and_gui_and_protects_live_bridge() {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    struct AuthTestGuiHost {
        captures: std::sync::atomic::AtomicUsize,
    }

    impl crate::workbench::host::PageHost for AuthTestGuiHost {
        fn capabilities(&self) -> crate::workbench::host::NativeCapabilities {
            crate::workbench::host::NativeCapabilities {
                supported: true,
                platform: "macos".into(),
                engine: "wkwebview".into(),
                isolated_world: true,
            }
        }
        fn has_view(&self, _session_id: &str) -> bool {
            true
        }
        fn sync_view<'a>(
            &'a self,
            _session: &'a PageSession,
            _bounds: BoundsRect,
            _visible: bool,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_view<'a>(
            &'a self,
            _session_id: &'a str,
            _sync_seq: u64,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn hide_all<'a>(&'a self, _sync_seq: u64) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn navigate_view<'a>(
            &'a self,
            _session: &'a PageSession,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn reload_view<'a>(
            &'a self,
            _session_id: &'a str,
            _hard: bool,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_view<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn close_all<'a>(&'a self) -> crate::workbench::host::HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }
        fn current_url<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> crate::workbench::host::HostFuture<'a, Result<Option<String>, WppError>> {
            Box::pin(async { Ok(Some("http://localhost:5173/secret-page".to_string())) })
        }
        fn eval_runtime<'a>(
            &'a self,
            _session_id: &'a str,
            op: &'a str,
            _args: Value,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<'a, Result<Value, WppError>> {
            let op_owned = op.to_string();
            Box::pin(async move {
                if op_owned == "maskSecrets" {
                    return Ok(json!({ "ok": true, "result": { "masked": 0 } }));
                }
                Ok(json!({
                    "ok": true,
                    "result": {
                        "title": "Real GUI",
                        "epoch": 1,
                        "maxRefNum": 0,
                        "viewport": { "width": 800, "height": 600 },
                        "elements": []
                    }
                }))
            })
        }
        fn take_screenshot<'a>(
            &'a self,
            _session_id: &'a str,
            _clip: Option<BoundsRect>,
            _timeout: Duration,
        ) -> crate::workbench::host::HostFuture<
            'a,
            Result<crate::workbench::host::ScreenshotCapture, WppError>,
        > {
            Box::pin(async move {
                self.captures
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(crate::workbench::host::ScreenshotCapture {
                    png_bytes: vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x01],
                    width: 800,
                    height: 600,
                })
            })
        }
    }

    // -------------------------------------------------------------------------
    // Part A: Spoofed daemon attempting to call mirror_frame_request on GUI primary
    // -------------------------------------------------------------------------
    {
        let tmp = tempfile::Builder::new()
            .prefix("wbauthA")
            .tempdir_in("/tmp")
            .unwrap();
        let sock_path = tmp.path().join("workbench.sock");
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let gui = Arc::new(WorkbenchManager::new(EventBus::new()));
        let gui_host = Arc::new(AuthTestGuiHost {
            captures: std::sync::atomic::AtomicUsize::new(0),
        });
        gui.attach_page_host(gui_host.clone());
        gui.start_control_socket(sock_path.clone(), HostRole::Gui, shutdown_rx)
            .await
            .unwrap();
        let sess = gui
            .ensure_ui_session(
                Some("wb_real1"),
                "http://localhost:5173/secret-page",
                None,
                Some("demo"),
                Some("Real"),
                true,
            )
            .unwrap();

        // Verify 0600 token file was created next to workbench.sock
        let token_path = sock_path.with_extension("mirror.token");
        assert!(token_path.exists());
        let mode = std::fs::metadata(&token_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        // 1) Claiming mirror_internal with NO token -> immediate PolicyDenied
        for sub_args in [
            json!({ "role": "daemon", "capabilities": ["l1", "mirror_internal"] }),
            json!({ "role": "daemon", "capabilities": ["l1", "mirror_internal"], "mirrorToken": "0000000000000000000000000000000000000000000000000000000000000000" }),
        ] {
            let mut stream = UnixStream::connect(&sock_path).await.unwrap();
            let line = format!(
                "{}\n",
                json!({ "wpp": 1, "id": "spoof-sub", "op": "subscribe", "args": sub_args })
            );
            stream.write_all(line.as_bytes()).await.unwrap();
            let mut reader = BufReader::new(stream);
            let mut resp_line = String::new();
            reader.read_line(&mut resp_line).await.unwrap();
            let resp: WppResponse = serde_json::from_str(resp_line.trim()).unwrap();
            assert!(!resp.ok, "spoofed daemon subscribe must fail");
            assert_eq!(resp.error.unwrap().code, WppErrorCode::PolicyDenied);
        }

        // 2) Subscribing as unauthenticated daemon (without mirror_internal) and injecting mirror_frame_request -> PolicyDenied
        let stream = UnixStream::connect(&sock_path).await.unwrap();
        let (rh, mut wh) = stream.into_split();
        let mut reader = BufReader::new(rh);
        let sub = format!(
            "{}\n",
            json!({ "wpp": 1, "id": "unauth-sub", "op": "subscribe", "args": { "role": "daemon", "capabilities": ["l1"] } })
        );
        wh.write_all(sub.as_bytes()).await.unwrap();
        let mut ack_line = String::new();
        reader.read_line(&mut ack_line).await.unwrap();
        let ack: WppResponse = serde_json::from_str(ack_line.trim()).unwrap();
        assert!(ack.ok);

        let evil = format!(
            "{}\n",
            json!({ "wpp": 1, "op": "mirror_frame_request", "reqId": "evil-1", "sessionId": sess.id })
        );
        wh.write_all(evil.as_bytes()).await.unwrap();
        let mut err_line = String::new();
        reader.read_line(&mut err_line).await.unwrap();
        let err_val: Value = serde_json::from_str(err_line.trim()).unwrap();
        assert_eq!(err_val["op"], "mirror_error");
        assert_eq!(err_val["error"]["code"], "policy_denied");
        assert_eq!(
            gui_host.captures.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "unauthenticated daemon must never trigger screenshot capture"
        );

        let _ = shutdown_tx.send(true);
    }

    // -------------------------------------------------------------------------
    // Part B: Spoofed GUI attempting to hijack live authenticated GUI bridge
    //         and forge ui_session_upsert / ui_session_remove on Daemon primary
    // -------------------------------------------------------------------------
    {
        let tmp = tempfile::Builder::new()
            .prefix("wbauthB")
            .tempdir_in("/tmp")
            .unwrap();
        let sock_path = tmp.path().join("workbench.sock");
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let daemon = Arc::new(WorkbenchManager::new(EventBus::new()));
        daemon
            .start_control_socket(sock_path.clone(), HostRole::Daemon, shutdown_rx.clone())
            .await
            .unwrap();

        // Connect real authenticated GUI follower
        let gui = Arc::new(WorkbenchManager::new(EventBus::new()));
        let gui_host = Arc::new(AuthTestGuiHost {
            captures: std::sync::atomic::AtomicUsize::new(0),
        });
        gui.attach_page_host(gui_host.clone());
        gui.start_control_socket(sock_path.clone(), HostRole::Gui, shutdown_rx.clone())
            .await
            .unwrap();

        for _ in 0..80 {
            if daemon.has_remote_mirror_bridge() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(daemon.has_remote_mirror_bridge());

        let real_sess = gui
            .ensure_ui_session(
                Some("wb_legit"),
                "http://localhost:5173/secret-page",
                None,
                Some("demo"),
                Some("Legit"),
                true,
            )
            .unwrap();
        for _ in 0..80 {
            if daemon.get_session(&real_sess.id).is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(daemon.get_session(&real_sess.id).is_some());

        // 1) Spoofed GUI with mirror_internal & wrong token -> PolicyDenied
        {
            let mut stream = UnixStream::connect(&sock_path).await.unwrap();
            let bad_sub = format!(
                "{}\n",
                json!({
                    "wpp": 1,
                    "id": "spoof-gui-tok",
                    "op": "subscribe",
                    "args": { "role": "gui", "capabilities": ["l1", "l2", "mirror_internal"], "mirrorToken": "wrong-token" }
                })
            );
            stream.write_all(bad_sub.as_bytes()).await.unwrap();
            let mut reader = BufReader::new(stream);
            let mut resp_line = String::new();
            reader.read_line(&mut resp_line).await.unwrap();
            let resp: WppResponse = serde_json::from_str(resp_line.trim()).unwrap();
            assert!(!resp.ok);
            assert_eq!(resp.error.unwrap().code, WppErrorCode::PolicyDenied);
        }

        // 2) Unauthenticated GUI (no mirror_internal) trying to hijack bridge & forge ui_session_upsert/remove
        let stream = UnixStream::connect(&sock_path).await.unwrap();
        let (rh, mut wh) = stream.into_split();
        let mut reader = BufReader::new(rh);
        let unauth_gui_sub = format!(
            "{}\n",
            json!({
                "wpp": 1,
                "id": "unauth-gui",
                "op": "subscribe",
                "args": { "role": "gui", "capabilities": ["l1", "l2"] }
            })
        );
        wh.write_all(unauth_gui_sub.as_bytes()).await.unwrap();
        let mut ack_line = String::new();
        reader.read_line(&mut ack_line).await.unwrap();
        let ack: WppResponse = serde_json::from_str(ack_line.trim()).unwrap();
        assert!(ack.ok);

        // Attempt forged ui_session_upsert -> PolicyDenied & NOT inserted
        let mut fake_sess = real_sess.clone();
        fake_sess.id = "wb_forged".to_string();
        let forge_upsert = format!(
            "{}\n",
            json!({ "wpp": 1, "op": "ui_session_upsert", "session": fake_sess })
        );
        wh.write_all(forge_upsert.as_bytes()).await.unwrap();
        let mut err1 = String::new();
        reader.read_line(&mut err1).await.unwrap();
        let err1_val: Value = serde_json::from_str(err1.trim()).unwrap();
        assert_eq!(err1_val["op"], "mirror_error");
        assert_eq!(err1_val["error"]["code"], "policy_denied");
        assert!(daemon.get_session("wb_forged").is_none());

        // Attempt forged ui_session_remove -> PolicyDenied & legit session untouched
        let forge_remove = format!(
            "{}\n",
            json!({ "wpp": 1, "op": "ui_session_remove", "sessionId": real_sess.id })
        );
        wh.write_all(forge_remove.as_bytes()).await.unwrap();
        let mut err2 = String::new();
        reader.read_line(&mut err2).await.unwrap();
        let err2_val: Value = serde_json::from_str(err2.trim()).unwrap();
        assert_eq!(err2_val["op"], "mirror_error");
        assert_eq!(err2_val["error"]["code"], "policy_denied");
        assert!(daemon.get_session(&real_sess.id).is_some());

        // Real authenticated GUI bridge is STILL intact and serves live frames (not hijacked!)
        let frame = daemon
            .capture_session_frame(&real_sess.id, true, true)
            .await
            .expect("live authenticated GUI bridge must remain untouched after unauth connection");
        assert!(frame.masked);
        assert!(!frame.stale);
        assert_eq!(
            gui_host.captures.load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        let _ = shutdown_tx.send(true);
    }
}

#[test]
fn native_sync_seq_guard_preserves_and_clamps_zoom_across_sync_and_hide() {
    use crate::workbench::host_native::{clamp_native_zoom, SyncSeqGuard};

    assert_eq!(clamp_native_zoom(0.1), 0.35);
    assert_eq!(clamp_native_zoom(5.0), 3.0);
    assert_eq!(clamp_native_zoom(f64::NAN), 1.0);
    assert_eq!(clamp_native_zoom(0.85), 0.85);

    let mut guard = SyncSeqGuard::default();
    assert_eq!(guard.desired_zoom("wb_zoom1"), 1.0);

    // Pre-create zoom is stored and preserved across sync_intent & hide transitions
    assert_eq!(guard.set_zoom("wb_zoom1", 0.75), 0.75);
    let bounds = BoundsRect {
        x: 640.0,
        y: 86.0,
        width: 520.0,
        height: 700.0,
    };
    let _ = guard.record_sync_intent(
        "wb_zoom1",
        1,
        bounds.clone(),
        true,
        "http://localhost:5173/settings".to_string(),
    );
    assert_eq!(guard.desired_zoom("wb_zoom1"), 0.75);

    assert!(guard.accept_hide("wb_zoom1", 2));
    assert_eq!(guard.desired_zoom("wb_zoom1"), 0.75);

    guard.advance_global_hide(3);
    assert_eq!(guard.desired_zoom("wb_zoom1"), 0.75);

    assert_eq!(guard.set_zoom("wb_zoom1", 1.25), 1.25);
    assert_eq!(guard.desired_state("wb_zoom1").unwrap().zoom, 1.25);
}

#[test]
fn workbench_manager_relays_allowed_browser_shortcuts_and_drops_unknown_actions() {
    let bus = EventBus::new();
    let mut rx = bus.subscribe();
    let mgr = WorkbenchManager::new(bus);

    mgr.notify_browser_shortcut("wb_sc1", "zoom_out");
    mgr.notify_browser_shortcut("wb_sc1", "evil_unknown_action");
    mgr.notify_browser_shortcut("wb_sc1", "focus_address");

    let ev1 = rx.try_recv().expect("expected zoom_out shortcut event");
    let (_, GatewayEvent::Workbench(v1)) = ev1 else {
        panic!("expected GatewayEvent::Workbench");
    };
    assert_eq!(v1["event"], "shortcut");
    assert_eq!(v1["sessionId"], "wb_sc1");
    assert_eq!(v1["action"], "zoom_out");

    let ev2 = rx.try_recv().expect("expected focus_address shortcut event");
    let (_, GatewayEvent::Workbench(v2)) = ev2 else {
        panic!("expected GatewayEvent::Workbench");
    };
    assert_eq!(v2["event"], "shortcut");
    assert_eq!(v2["action"], "focus_address");

    assert!(
        rx.try_recv().is_err(),
        "unknown shortcut action must be dropped silently"
    );
}

#[test]
fn on_native_page_load_emits_load_once_per_epoch_and_deduplicates_spurious_finished() {
    let bus = EventBus::new();
    let mut rx = bus.subscribe();
    let mgr = WorkbenchManager::new(bus);

    let sess = mgr
        .ensure_ui_session(
            Some("wb_load_dedup"),
            "http://localhost:5173/settings",
            None,
            Some("dudu"),
            Some("Settings"),
            true,
        )
        .expect("ensure_ui_session");
    // Drain any initial events
    while rx.try_recv().is_ok() {}

    // 1. PageLoadEvent::Started emits page:navigate and bumps epoch
    mgr.on_native_page_load(&sess.id, "http://localhost:5173/settings", true);
    let (_, GatewayEvent::Workbench(ev_start)) = rx.try_recv().expect("expected navigate event") else {
        panic!("expected GatewayEvent::Workbench");
    };
    assert_eq!(ev_start["event"], "page");
    assert_eq!(ev_start["data"]["type"], "navigate");
    let epoch_after_start = ev_start["data"]["epoch"].as_u64().unwrap();

    // 2. First PageLoadEvent::Finished for same URL emits page:load once without bumping epoch
    mgr.on_native_page_load(&sess.id, "http://localhost:5173/settings", false);
    let (_, GatewayEvent::Workbench(ev_load)) = rx.try_recv().expect("expected load event") else {
        panic!("expected GatewayEvent::Workbench");
    };
    assert_eq!(ev_load["event"], "page");
    assert_eq!(ev_load["data"]["type"], "load");
    assert_eq!(ev_load["data"]["epoch"].as_u64().unwrap(), epoch_after_start);

    // 3. Duplicate PageLoadEvent::Finished for the exact same (session, epoch) is dropped
    mgr.on_native_page_load(&sess.id, "http://localhost:5173/settings", false);
    assert!(
        rx.try_recv().is_err(),
        "duplicate Finished event for same epoch must be deduplicated"
    );

    // 4. Subsequent reload/start resets dedup and emits load cleanly on next finish
    mgr.on_native_page_load(&sess.id, "http://localhost:5173/settings", true);
    let _ = rx.try_recv().expect("expected second navigate");
    mgr.on_native_page_load(&sess.id, "http://localhost:5173/settings", false);
    let (_, GatewayEvent::Workbench(ev_load2)) = rx.try_recv().expect("expected second load") else {
        panic!("expected GatewayEvent::Workbench");
    };
    assert_eq!(ev_load2["data"]["type"], "load");
    assert!(ev_load2["data"]["epoch"].as_u64().unwrap() > epoch_after_start);
}
