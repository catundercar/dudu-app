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

#[tokio::test]
async fn remote_change_route_keeps_protocol_errors_and_legacy_text_distinct() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let command = dir.join("transport");
    fs::write(
        &command,
        r#"#!/bin/sh
root=$(dirname "$0")
printf '%s\n' "$@" > "$root/args"
cat "$root/out"
exit "$(cat "$root/status")"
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
    let send = |args: &[&str]| {
        client
            .post(format!("http://{addr}/api/v1/project/query"))
            .json(&json!({"subcommand": "change", "machine": "remote-a", "args": args}))
            .send()
    };
    let patch = [
        "project-a",
        "task-a",
        "--format",
        "task-diff-v1",
        "--view",
        "patch",
        "--snapshot",
        "snapshot-a",
        "--repo-id",
        "repo-a",
        "--file-id",
        "file-a",
        "--stage",
        "untracked",
        "--cursor",
        "cursor-a",
    ];
    fs::write(dir.join("status"), "0").unwrap();
    let page = json!({"schema":"task-diff/v1", "view":"patch", "state":"ok",
        "project":"project-a", "task":"task-a", "snapshot":"snapshot-a", "repo_id":"repo-a",
        "file_id":"file-a", "stage":"untracked", "next_cursor":null, "lines":[{"kind":"add","text":"line-a"}]});
    fs::write(dir.join("out"), page.to_string()).unwrap();
    let response = send(&patch).await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.json::<Value>().await.unwrap(), page);
    let forwarded = fs::read_to_string(dir.join("args")).unwrap();
    for selector in patch {
        assert!(forwarded.contains(selector), "missing selector {selector}");
    }
    fs::write(dir.join("out"), "{").unwrap();
    assert_eq!(send(&patch).await.unwrap().status(), 502);
    fs::write(dir.join("status"), "1").unwrap();
    for (code, status) in [
        ("stale_snapshot", 409),
        ("expired", 410),
        ("not_found", 404),
    ] {
        fs::write(
            dir.join("out"),
            json!({"schema":"task-diff/v1", "error":{"code":code}}).to_string(),
        )
        .unwrap();
        let response = send(&patch).await.unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(response.json::<Value>().await.unwrap()["error"], code);
    }
    fs::write(dir.join("status"), "0").unwrap();
    fs::write(dir.join("out"), "diff --git a/a b/a").unwrap();
    assert_eq!(
        send(&["project-a", "task-a"])
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        "diff --git a/a b/a"
    );
    server.abort();
}
