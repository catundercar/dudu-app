#![cfg(all(unix, not(any(target_os = "android", target_os = "ios"))))]

use dudu_app_lib::{
    gateway::{
        config::{GatewayConfig, GatewayStore},
        pairing::PairingManager,
        routes::{build_gateway_router, GatewayHttpState},
    },
    host_core::HostCore,
    shell_env::ResolvedEnv,
};
use serde_json::{json, Value};
use std::{fs, net::SocketAddr, os::unix::fs::PermissionsExt, sync::Arc};

struct Gateway {
    tmp: tempfile::TempDir,
    url: String,
    client: reqwest::Client,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for Gateway {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Gateway {
    async fn start() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let command = dir.join("transport");
        fs::write(
            &command,
            r#"#!/bin/sh
root=$(dirname "$0")
case "$1" in
    connect) exit 1 ;;
    ls) cat "$root/terminals" ;;
    keys)
        [ "$#" = 5 ] && [ "$2" = "--json" ] && [ "$3" = "--" ] && [ "$5" = esc ] || exit 9
        [ ! -f "$root/refuse" ] || { echo 'terminal unavailable' >&2; exit 7; }
        echo "$4 $5" >> "$root/keys"
        ;;
    *) exit 8 ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&command, fs::Permissions::from_mode(0o755)).unwrap();
        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: dir.into(),
            ledger_home: dir.into(),
            path: "/usr/bin:/bin".into(),
            hc_path: Some(command),
            ..Default::default()
        });
        let pairing = Arc::new(PairingManager::new(GatewayStore::new(dir.join("gateway"))));
        let router = build_gateway_router(GatewayHttpState::new(
            core,
            pairing,
            GatewayConfig::default(),
        ));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        Self {
            tmp,
            url: format!("http://{addr}/api/v1/pm/stop-turn"),
            client,
            server,
        }
    }

    async fn stop(&self, body: Value) -> reqwest::Response {
        self.client
            .post(&self.url)
            .json(&body)
            .send()
            .await
            .unwrap()
    }

    fn terminal(&self, label: &str, turn: Option<u64>) {
        let term = json!({"address":"t1","state":"live","created_ms":111,"status":"working",
                        "labels":{"pm": label}, "turn": turn});
        fs::write(
            self.tmp.path().join("terminals"),
            json!({"terminals":[term]}).to_string(),
        )
        .unwrap();
    }

    fn keys(&self) -> String {
        fs::read_to_string(self.tmp.path().join("keys")).unwrap()
    }
}

#[tokio::test]
async fn older_ledger_turn_cannot_interrupt_the_current_turn() {
    let gateway = Gateway::start().await;
    gateway.terminal("project-a", None);
    for seq in [12, 11, 12] {
        let response = gateway
            .stop(json!({"project":"project-a","turnSeq":seq,"requestId":format!("request-{seq}")}))
            .await;
        assert!(response.status().is_success());
    }
    assert_eq!(gateway.keys(), "t1 esc\n");
}

#[tokio::test]
async fn a_failed_delivery_preserves_sequence_order_and_allows_a_retry() {
    let gateway = Gateway::start().await;
    gateway.terminal("project-a", None);
    let send = |seq| {
        gateway
            .stop(json!({"project":"project-a","turnSeq":seq,"requestId":format!("attempt-{seq}")}))
    };
    let refuse = gateway.tmp.path().join("refuse");
    fs::write(&refuse, "").unwrap();
    assert!(!send(12).await.status().is_success());
    fs::remove_file(refuse).unwrap();
    assert!(send(11).await.status().is_success());
    assert!(!gateway.tmp.path().join("keys").exists());
    assert!(send(12).await.status().is_success());
    assert_eq!(gateway.keys(), "t1 esc\n");
}

#[tokio::test]
async fn newer_ledger_turn_can_stop_before_the_hc_counter_advances() {
    let gateway = Gateway::start().await;
    gateway.terminal("project-a", Some(6));
    for (id, seq) in [13, 14, 14, 13].into_iter().enumerate() {
        let response = gateway.stop(json!({"project":"project-a","turn":6,"turnSeq":seq,"requestId":format!("request-{id}")})).await;
        assert!(response.status().is_success());
    }
    assert_eq!(gateway.keys(), "t1 esc\nt1 esc\n");
}

#[tokio::test]
async fn legacy_directory_label_accepts_a_verified_terminal_for_the_project_slug() {
    let gateway = Gateway::start().await;
    gateway.terminal("Project.A", Some(6));
    let body = json!({"project":"project-a","terminal":"t1","createdMs":111,"turnSeq":12,"requestId":"one"});
    for (field, wrong) in [
        ("project", json!("project-b")),
        ("terminal", json!("t2")),
        ("createdMs", json!(222)),
    ] {
        let mut stale = body.clone();
        stale[field] = wrong;
        assert!(!gateway.stop(stale).await.status().is_success());
    }
    assert!(gateway.stop(body).await.status().is_success());
    let raw = json!({"project":"Project.A","turnSeq":11,"requestId":"older-raw-client"});
    assert!(gateway.stop(raw).await.status().is_success());
    assert_eq!(gateway.keys(), "t1 esc\n");

    gateway.terminal("project-a", Some(7));
    let raw = json!({"project":"Project.A","terminal":"t1","createdMs":111,"turnSeq":13,"requestId":"raw-client"});
    assert!(gateway.stop(raw).await.status().is_success());
    assert_eq!(gateway.keys(), "t1 esc\nt1 esc\n");
}

#[tokio::test]
async fn gateway_stops_local_and_ssh_pm_once_and_allows_the_next_turn() {
    let gateway = Gateway::start().await;
    let dir = gateway.tmp.path();
    let send = |machine: Option<&str>, turn: u64, id: &str| {
        gateway.stop(json!({"project":"project-a", "machine":machine, "turn":turn, "requestId":id}))
    };
    let snapshot = |turn: u64, status: &str, peer: &str| {
        fs::write(dir.join("terminals"), json!({
            "machines":[{"name":"remote-a","state":peer}],
            "terminals":[
                {"address":"t1","state":"live","turn":turn,"labels":{"pm":"project-a"},"status":status},
                {"address":"remote-a/t1","state":"live","turn":turn,"labels":{"pm":"project-a"},"status":status}
            ]
        }).to_string()).unwrap();
    };
    snapshot(1, "working", "connected");
    let (a, b) = tokio::join!(send(None, 1, "one"), send(None, 1, "two"));
    assert!(a.status().is_success() && b.status().is_success());
    assert!(send(None, 1, "one").await.status().is_success());
    assert!(send(Some("remote-a"), 1, "three")
        .await
        .status()
        .is_success());
    assert_eq!(gateway.keys(), "t1 esc\nremote-a/t1 esc\n");

    snapshot(2, "idle", "connected");
    assert!(send(None, 1, "another-client").await.status().is_success());
    assert!(send(None, 2, "four").await.status().is_success());
    snapshot(2, "working", "unreachable");
    let offline = send(Some("remote-a"), 2, "five").await;
    assert!(!offline.status().is_success());
    assert!(offline.text().await.unwrap().contains("offline"));
    assert!(!send(None, 1, "stale").await.status().is_success());
    fs::write(dir.join("refuse"), "").unwrap();
    let failed = send(None, 2, "six").await;
    assert!(!failed.status().is_success());
    assert!(failed
        .text()
        .await
        .unwrap()
        .contains("terminal unavailable"));
    fs::remove_file(dir.join("refuse")).unwrap();
    assert!(send(None, 2, "six").await.status().is_success());
    assert_eq!(gateway.keys(), "t1 esc\nremote-a/t1 esc\nt1 esc\n");
}

#[tokio::test]
async fn gateway_stops_quick_and_thread_reviewer_with_lock_dedup_without_killing_worker() {
    let gateway = Gateway::start().await;
    let base = gateway.url.trim_end_matches("/api/v1/pm/stop-turn");
    let quick_url = format!("{base}/api/v1/quick/stop-turn");
    let thread_url = format!("{base}/api/v1/thread/stop-turn");

    fs::write(
        gateway.tmp.path().join("terminals"),
        json!({
            "terminals": [
                {
                    "address": "t-qk",
                    "name": "quick-q-20260101-http",
                    "state": "live",
                    "created_ms": 100,
                    "turn": 1,
                    "status": "working",
                    "labels": {"quick": "q-20260101-http", "dudu.role": "quick"}
                },
                {
                    "address": "t-wrk",
                    "state": "live",
                    "created_ms": 200,
                    "turn": 2,
                    "status": "working",
                    "labels": {"task": "task-88"}
                },
                {
                    "address": "t-rev",
                    "state": "live",
                    "created_ms": 300,
                    "turn": 1,
                    "status": "working",
                    "labels": {"task": "task-88", "dudu.role": "reviewer"}
                }
            ]
        })
        .to_string(),
    )
    .unwrap();

    // Concurrent quick stops coalesce into a single Escape
    let q1 = gateway.client.post(&quick_url).json(&json!({
        "quickId": "q-20260101-http",
        "requestId": "q-req-1"
    }));
    let q2 = gateway.client.post(&quick_url).json(&json!({
        "quickId": "q-20260101-http",
        "requestId": "q-req-2"
    }));
    let (r1, r2) = tokio::join!(q1.send(), q2.send());
    assert!(r1.unwrap().status().is_success());
    assert!(r2.unwrap().status().is_success());

    // Thread stop without targetTerminal fails instead of guessing Worker
    let missing_resp = gateway
        .client
        .post(&thread_url)
        .json(&json!({"threadId": "task-88", "requestId": "th-miss"}))
        .send()
        .await
        .unwrap();
    assert!(!missing_resp.status().is_success());

    // Thread stop targeting Reviewer interrupts only t-rev, never t-wrk
    let rev_resp = gateway
        .client
        .post(&thread_url)
        .json(&json!({
            "threadId": "task-88",
            "role": "reviewer",
            "targetTerminal": "t-rev",
            "createdMs": 300,
            "requestId": "th-rev-1"
        }))
        .send()
        .await
        .unwrap();
    assert!(rev_resp.status().is_success());

    assert_eq!(gateway.keys(), "t-qk esc\nt-rev esc\n");
}
