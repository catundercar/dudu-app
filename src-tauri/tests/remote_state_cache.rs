#![cfg(all(unix, not(any(target_os = "android", target_os = "ios"))))]

use dudu_app_lib::{hc_client::pm_remote_states_core, host_core::HostCore, shell_env::ResolvedEnv};
use serde_json::{json, Value};
use std::{fs, os::unix::fs::PermissionsExt};

#[tokio::test]
async fn failed_peer_survives_cold_polls_until_confirmed_disconnect() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let hc = dir.join("hc");
    fs::write(
        &hc,
        r#"#!/bin/sh
cd "$(dirname "$0")" || exit 2
case "$1" in
    machine) cat machines ;;
    exec) cat "$3.json" ;;
    *) exit 2 ;;
esac
"#,
    )
    .unwrap();
    fs::set_permissions(&hc, fs::Permissions::from_mode(0o755)).unwrap();
    let core = || {
        HostCore::new_with_env(ResolvedEnv {
            home_dir: dir.into(),
            ledger_home: dir.into(),
            hc_path: Some(hc.clone()),
            path: "/usr/bin:/bin".into(),
            ..Default::default()
        })
    };

    let machines = dir.join("machines");
    fs::write(
        &machines,
        r#"[{"name":"a","state":"connected"},{"name":"b","state":"connected"}]"#,
    )
    .unwrap();
    let state = |offset_ms: u64| {
        json!({
            "contract_version": 1, "now": "2026-11-28 12:00:00", "server_tz": "+00:00",
            "server_now_ms": 1_795_867_200_000_u64 + offset_ms,
            "pms": [], "tasks": [], "ready_tasks": [], "events": [], "agents": {},
            "counts": {
                "projects": 0, "working": 0, "waiting": 0, "review": 0,
                "proposed": 0, "merged_today": 0, "unclaimed_blocked": 0
            },
            "lang": "en", "home": "/workspace/ledger", "retired_parts": [],
            "task_numbers": {}, "ended_engines": {}, "compact_tokens": 200000,
            "rotate_tokens": 200000
        })
    };
    let cache_dir = dir.join("cache");
    fs::create_dir(&cache_dir).unwrap();
    let shared = cache_dir.join("remote-states.json");
    let shared_bytes = serde_json::to_vec_pretty(&json!({
        "contract_version": 1, "at": 1, "states": {"a":state(0),"b":state(1)}
    }))
    .unwrap();
    fs::write(&shared, &shared_bytes).unwrap();
    let private = cache_dir.join("dudu-app-remote-states.json");
    let read = || serde_json::from_slice::<Value>(&fs::read(&private).unwrap()).unwrap();
    let poll = || async {
        let result = pm_remote_states_core(&core()).await.unwrap();
        let disk = read();
        assert_eq!(fs::read(&shared).unwrap(), shared_bytes);
        assert_eq!(disk["contract_version"], 1);
        assert!(disk["at"].as_u64().unwrap() > 0);
        assert_eq!(disk["states"], json!(result));
        disk["states"].clone()
    };

    fs::write(dir.join("a.json"), state(2).to_string()).unwrap();
    assert_eq!(poll().await, json!({"a":state(2), "b":state(1)}));

    fs::write(dir.join("b.json"), state(3).to_string()).unwrap();
    assert_eq!(poll().await["b"], state(3));
    fs::remove_file(dir.join("b.json")).unwrap();
    assert_eq!(poll().await["b"], state(3));
    fs::write(dir.join("b.json"), b"{").unwrap();
    assert_eq!(poll().await["b"], state(3));

    for fields in [
        json!({"source_sha":"bad", "build_id":"sha256:bad", "capabilities":[]}),
        json!({"source_sha":"0".repeat(64), "build_id":format!("sha256:{}", "0".repeat(64)), "capabilities":17}),
    ] {
        let mut bad = state(99);
        bad.as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        fs::write(dir.join("b.json"), bad.to_string()).unwrap();
        assert_eq!(
            poll().await["b"],
            state(3),
            "bad remote identity replaced last valid peer"
        );
    }

    for key in ["pms", "tasks", "events"] {
        let mut bad = state(99);
        bad[key] = Value::Null;
        fs::write(dir.join("b.json"), bad.to_string()).unwrap();
        assert_eq!(poll().await["b"], state(3));
        bad.as_object_mut().unwrap().remove(key);
        fs::write(dir.join("b.json"), bad.to_string()).unwrap();
        assert_eq!(poll().await["b"], state(3));
    }
    fs::write(dir.join("b.json"), state(99).to_string()).unwrap();
    for transition in ["connecting", "reconnecting"] {
        fs::write(
            &machines,
            json!([
                {"name":"a","state":"connected"}, {"name":"b","state":transition}
            ])
            .to_string(),
        )
        .unwrap();
        assert_eq!(poll().await["b"], state(3));
    }

    // A read-only cache must still return both the live A and cached B.
    let lock = cache_dir.join(".dudu-app-remote-states.lock");
    fs::remove_file(&lock).unwrap();
    fs::create_dir(&lock).unwrap(); // fails open for write even when the tests run as root
    fs::write(dir.join("a.json"), state(4).to_string()).unwrap();
    let live = pm_remote_states_core(&core()).await.unwrap();
    assert_eq!(json!(live), json!({"a":state(4), "b":state(3)}));
    assert_eq!(read()["states"]["a"], state(2));
    fs::remove_dir(&lock).unwrap();

    let previous = fs::read(&private).unwrap();
    fs::write(&machines, "{}").unwrap();
    assert!(pm_remote_states_core(&core()).await.is_err());
    assert_eq!(fs::read(&private).unwrap(), previous);

    fs::write(
        &machines,
        r#"[{"name":"a","state":"connected"},{"name":"b","state":"disconnected"}]"#,
    )
    .unwrap();
    assert_eq!(poll().await, json!({"a":state(4)}));
    fs::write(
        &machines,
        r#"[{"name":"a","state":"connected"},{"name":"b","state":"connected"}]"#,
    )
    .unwrap();
    assert_eq!(poll().await["b"], state(99));
    fs::write(&machines, r#"[{"name":"a","state":"connected"}]"#).unwrap();
    assert_eq!(poll().await, json!({"a":state(4)}));
}

#[tokio::test]
async fn cached_remote_state_is_validated_without_hc() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("cache");
    fs::create_dir(&dir).unwrap();
    let states = json!({
        "legacy": {"pms": [], "tasks": [], "events": []},
        "bad": {"pms": [], "tasks": [], "events": [], "capabilities": 17}
    });
    fs::write(
        dir.join("remote-states.json"),
        json!({"contract_version": 1, "at": 1, "states":states}).to_string(),
    )
    .unwrap();
    let core = HostCore::new_with_env(ResolvedEnv {
        ledger_home: tmp.path().into(),
        ..Default::default()
    });
    let result = pm_remote_states_core(&core).await.unwrap();
    assert_eq!(json!(result), json!({"legacy":states["legacy"]}));
}

#[tokio::test]
async fn quit_cancels_concurrent_sync_after_a_peer_reconnects() {
    use dudu_app_lib::hc_client::hc_terminals_core;
    use std::time::Duration;
    use tokio::time::{sleep, timeout};

    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let hc = dir.join("hc");
    fs::write(
        &hc,
        r#"#!/bin/sh
cd "$(dirname "$0")" || exit 2
case "$1" in
    machine) cat machines; exit $? ;;
    connect)
        read -r hello || exit 2
        echo '{"id":1,"result":{}}'
        read -r request || exit 2 ;;
    exec) ;;
    *) exit 2 ;;
esac
echo "$$" > "$1.pid"
exec sleep 30
"#,
    )
    .unwrap();
    fs::set_permissions(&hc, fs::Permissions::from_mode(0o755)).unwrap();
    let core = HostCore::new_with_env(ResolvedEnv {
        home_dir: dir.into(),
        ledger_home: dir.into(),
        hc_path: Some(hc),
        path: "/usr/bin:/bin".into(),
        ..Default::default()
    });
    let machines = dir.join("machines");
    fs::write(&machines, r#"[{"name":"remote-a","state":"offline"}]"#).unwrap();
    assert!(pm_remote_states_core(&core).await.unwrap().is_empty());

    fs::write(&machines, r#"[{"name":"remote-a","state":"connected"}]"#).unwrap();
    let reads = {
        let core = core.clone();
        tokio::spawn(async move {
            tokio::join!(pm_remote_states_core(&core), hc_terminals_core(&core, None))
        })
    };
    let pids = timeout(Duration::from_secs(5), async {
        loop {
            let pids: Vec<i32> = ["connect.pid", "exec.pid"]
                .iter()
                .filter_map(|file| fs::read_to_string(dir.join(file)).ok()?.trim().parse().ok())
                .collect();
            if pids.len() == 2 {
                break pids;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("both sync processes should be awaiting replies");

    timeout(Duration::from_secs(2), async {
        core.cleanup_children().await;
        let (remote, terminals) = reads.await.unwrap();
        assert_eq!(remote.unwrap_err(), "host is shutting down");
        assert_eq!(terminals.unwrap_err(), "host is shutting down");
        assert!(hc_terminals_core(&core, None).await.is_err());
        for pid in pids {
            while unsafe { libc::kill(pid, 0) } == 0 {
                sleep(Duration::from_millis(10)).await;
            }
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ESRCH)
            );
        }
    })
    .await
    .expect("quit should cancel reads and reap both children before their RPC timeouts");
}

#[tokio::test]
async fn exit_reaps_a_slow_project_rpc_while_the_query_still_holds_its_lock() {
    use dudu_app_lib::{pmlib_bridge::pm_project_query_core, shell_env::PythonRuntime};
    use std::time::Duration;
    use tokio::time::{sleep, timeout};

    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let executable = dir.join("rpc");
    fs::write(
        &executable,
        r#"#!/bin/sh
cd "$(dirname "$0")" || exit 2
if [ "$3" != rpc ]; then
    touch fallback
    exit 2
fi
read -r ping || exit 2
echo '{"id":1,"result":{}}'
read -r query || exit 2
echo "$$" > child.pid
exec sleep 30
"#,
    )
    .unwrap();
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).unwrap();
    let core = HostCore::new_with_env(ResolvedEnv {
        home_dir: dir.into(),
        ledger_home: dir.into(),
        path: "/usr/bin:/bin".into(),
        python: Some(PythonRuntime {
            python_path: executable,
            pmlib_available: true,
            pmlib_version: None,
            pythonpath: Some(dir.into()),
            pmlib_package_dir: Some(dir.into()),
            has_module_main: true,
            has_rpc_module: true,
            has_quick_module: false,
            has_installer_module: false,
            has_advisor_module: false,
            fallback_pm_py: None,
            fallback_setup_py: None,
        }),
        ..Default::default()
    });

    let query = pm_project_query_core(&core, "tasks".into(), vec!["project-a".into()], None);
    tokio::pin!(query);
    let pid: i32 = tokio::select! {
        result = &mut query => panic!("query ended before shutdown: {result:?}"),
        pid = timeout(Duration::from_secs(5), async {
            loop {
                if let Some(pid) = fs::read_to_string(dir.join("child.pid")).ok()
                    .and_then(|s| s.trim().parse().ok()) {
                    break pid;
                }
                sleep(Duration::from_millis(10)).await;
            }
        }) => pid.expect("sidecar should have received the query"),
    };
    assert!(pid > 1);
    // Keep the future alive and unpolled. Its pipe mutex cannot be released by EOF.
    timeout(Duration::from_secs(1), core.cleanup_children())
        .await
        .expect("reaping must be independent of the query lock");
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
    assert_eq!(
        std::io::Error::last_os_error().raw_os_error(),
        Some(libc::ESRCH)
    );
    assert_eq!(query.await.unwrap_err(), "host is shutting down");
    let restart = core
        .hc_rpc
        .call(
            &dir.join("rpc"),
            "/usr/bin:/bin",
            "hello",
            json!({}),
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
    assert!(restart.contains("host is shutting down"));
    assert!(!dir.join("fallback").exists());
}
