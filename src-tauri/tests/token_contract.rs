#![cfg(not(any(target_os = "android", target_os = "ios")))]

use dudu_app_lib::pmlib_bridge::{merge_token_analytics_payloads, namespace_remote_tokens_payload};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

// Small v1 source for standalone dudu-app checkouts. Keep the full producer golden external.
fn inline_source() -> Value {
    let kpi = json!({
        "total_tokens": 17, "input_tokens": 17, "output_tokens": 0, "cache_read_tokens": 0,
        "cache_write_tokens": 0, "prompt_tokens": 17, "requests": 2, "errors": 1,
        "tasks": 1, "sessions": 1, "cost_usd": 0.375, "cache_savings_usd": 0,
        "cache_hit_rate": 0, "pm_tokens": 0, "pm_cost_usd": 0, "pm_requests": 0,
        "pm_sessions": 0, "by_agent_hit_rate": {}, "by_agent_requests": {"claude":2}
    });
    let pm = json!({
        "total_tokens": 0, "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0,
        "cache_write_tokens": 0, "prompt_tokens": 0, "requests": 0, "errors": 0, "sessions": 0,
        "cost_usd": 0, "cache_savings_usd": 0, "cache_hit_rate": 0, "share": 0,
        "agents": [], "models": [], "by_agent": {}
    });
    let bucket = json!({
        "key":"00:00", "label":"00:00", "start_epoch":3600, "end_epoch":7200,
        "total_tokens":17, "cost_usd":0.375, "requests":2, "errors":1,
        "advisor_tokens":7, "advisor_cost":0.125, "by_agent_tokens":{"claude":17},
        "by_agent_cost":{"claude":0.375}, "by_agent_requests":{"claude":2}
    });
    let model = json!({
        "model":"sample", "agent":"claude", "is_advisor":false, "requests":1, "errors":0,
        "total_tokens":10, "input_tokens":10, "output_tokens":0, "cache_read_tokens":0,
        "cache_write_tokens":0, "cache_write_available":true, "cost_usd":0.25,
        "cache_savings_usd":0, "cache_hit_rate":0, "pm_tokens":0, "pm_cost_usd":0, "pm_requests":0
    });
    let mut advisor = model.clone();
    advisor["is_advisor"] = json!(true);
    advisor["input_tokens"] = json!(7);
    advisor["total_tokens"] = json!(7);
    advisor["cost_usd"] = json!(0.125);
    advisor["errors"] = json!(1);
    let agent = json!({
        "agent":"claude", "label":"Claude Code", "requests":2, "errors":1,
        "sessions":1, "tasks":1, "total_tokens":17, "input_tokens":17, "output_tokens":0,
        "cache_read_tokens":0, "cache_write_tokens":0, "cache_write_available":true,
        "cache_hit_rate":0, "cost_usd":0.375, "cache_savings_usd":0, "pm_tokens":0,
        "pm_cost_usd":0, "pm_requests":0, "pm_sessions":0
    });
    let entry = json!({"ranges":{"today":{
        "range":"today", "bucket_mode":"hour", "kpi":kpi, "pm":pm, "buckets":[bucket],
        "by_model":[model, advisor], "by_task":[], "by_agent":[agent]
    }}});
    json!({
        "contract_version":1, "version":1, "generated_at":"2026-11-28 12:00:00",
        "scan_ms":0, "scope":"all", "lang":"en", "projects":{"__all__":entry, "alpha":entry}
    })
}

fn validate_with_producer(scripts: &Path, payloads: &[Value]) {
    let mut input = tempfile::tempfile().unwrap();
    serde_json::to_writer(&mut input, payloads).unwrap();
    std::io::Seek::rewind(&mut input).unwrap();
    let result = Command::new(if cfg!(windows) { "python" } else { "python3" })
        .args([
            "-B",
            "-c",
            r#"
import json, sys
from pmlib.contracts import validate_contract
for payload in json.load(sys.stdin):
    errors = validate_contract('tokens', payload)
    if errors:
        raise AssertionError('\n'.join(errors))
"#,
        ])
        .env("PYTHONPATH", scripts)
        .stdin(Stdio::from(input))
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

fn check_advisor_totals(scripts: Option<&Path>) {
    let mut local = inline_source();
    let mut peer = local.clone();
    // The latest wall time must win regardless of the order machines finish.
    local["generated_at"] = json!("2027-01-01 00:00:01");
    peer["generated_at"] = json!("2026-12-31 23:59:59");
    let today = &mut peer["projects"]["__all__"]["ranges"]["today"];
    today["by_model"][1]["cache_write_available"] = json!(false);
    today["by_agent"][0]["cache_write_available"] = json!(false);

    let remote = namespace_remote_tokens_payload("peer", peer);
    assert!(remote.get("machine").is_none());
    assert!(remote["projects"].get("peer/alpha").is_some());
    assert!(remote["projects"]["peer/alpha"].get("machine").is_none());
    let reversed = merge_token_analytics_payloads(vec![remote.clone(), local.clone()]);
    assert_eq!(reversed["generated_at"], local["generated_at"]);
    let merged = merge_token_analytics_payloads(vec![local, remote.clone()]);
    assert_eq!(merged["generated_at"], "2027-01-01 00:00:01");
    let slice = &merged["projects"]["__all__"]["ranges"]["today"];
    let bucket = &slice["buckets"][0];
    assert_eq!(bucket["end_epoch"], 7200);
    assert_eq!(bucket["errors"], 2);
    assert_eq!(bucket["advisor_tokens"], 14);
    assert_eq!(bucket["advisor_cost"], 0.25);
    assert_eq!(slice["by_agent"][0]["cache_write_available"], false);
    let rows = slice["by_model"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    for (flag, tokens, cost) in [(true, 14, 0.25), (false, 20, 0.50)] {
        let row = rows.iter().find(|r| r["is_advisor"] == flag).unwrap();
        assert_eq!(row["total_tokens"], tokens);
        assert_eq!(row["cost_usd"], cost);
        assert_eq!(row["cache_write_available"], !flag);
    }
    if let Some(dir) = scripts {
        validate_with_producer(dir, &[remote, merged]);
    }
}

fn producer_scripts() -> Option<PathBuf> {
    let sibling = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../dudu");
    let repo = std::env::var_os("DUDU_REPO")
        .map(PathBuf::from)
        .or_else(|| sibling.is_dir().then_some(sibling));
    repo.map(|root| root.join("mods/pm-dash/skill/scripts"))
}

#[test]
fn local_and_remote_tokens_match_v1() {
    let scripts = producer_scripts();
    check_advisor_totals(scripts.as_deref());
    if let Some(dir) = scripts {
        let path = dir.join("pmlib/contracts/fixtures/tokens.fixture.json");
        let file = fs::File::open(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        let golden: Value = serde_json::from_reader(file).unwrap();
        let remote = namespace_remote_tokens_payload("peer", golden.clone());
        let merged = merge_token_analytics_payloads(vec![golden.clone(), remote.clone()]);
        for (range, slice) in golden["projects"]["__all__"]["ranges"].as_object().unwrap() {
            let combined = &merged["projects"]["__all__"]["ranges"][range];
            assert_eq!(
                combined["buckets"].as_array().unwrap().len(),
                slice["buckets"].as_array().unwrap().len()
            );
            assert_eq!(
                combined["by_task"].as_array().unwrap().len(),
                2 * slice["by_task"].as_array().unwrap().len()
            );
        }
        let advisor_tokens = |payload: &Value| -> u64 {
            payload["projects"]["__all__"]["ranges"]["today"]["buckets"]
                .as_array()
                .unwrap()
                .iter()
                .map(|b| b["advisor_tokens"].as_u64().unwrap())
                .sum()
        };
        assert!(advisor_tokens(&golden) > 0);
        assert_eq!(advisor_tokens(&merged), 2 * advisor_tokens(&golden));
        validate_with_producer(&dir, &[remote, merged]);
    }
}

#[cfg(unix)]
#[tokio::test]
async fn gateway_returns_v1_for_empty_stdout_and_partial_failure() {
    use dudu_app_lib::{
        gateway::{
            config::{GatewayConfig, GatewayStore},
            pairing::PairingManager,
            routes::{build_gateway_router, GatewayHttpState},
        },
        host_core::HostCore,
        shell_env::ResolvedEnv,
    };
    use std::{net::SocketAddr, os::unix::fs::PermissionsExt, sync::Arc};

    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let scripts = producer_scripts();
    let source = scripts.as_ref().map_or_else(inline_source, |dir| {
        let file =
            fs::File::open(dir.join("pmlib/contracts/fixtures/tokens.fixture.json")).unwrap();
        serde_json::from_reader(file).unwrap()
    });
    fs::write(dir.join("good.json"), source.to_string()).unwrap();
    let hc = dir.join("hc");
    fs::write(&hc, r#"#!/bin/sh
case "$1:$3" in
    machine:*) echo '[{"name":"good","state":"connected"},{"name":"empty","state":"connected"},{"name":"slow","state":"connected"}]' ;;
    exec:empty) exit 0 ;;
    exec:good) cat "$(dirname "$0")/good.json" ;;
    *) exit 1 ;;
esac
"#).unwrap();
    fs::set_permissions(&hc, fs::Permissions::from_mode(0o755)).unwrap();
    let core = HostCore::new_with_env(ResolvedEnv {
        home_dir: dir.into(),
        ledger_home: dir.into(),
        hc_path: Some(hc),
        path: "/usr/bin:/bin".into(),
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
    let query = |params: &str| {
        let req = client.get(format!("http://{addr}/api/v1/tokens{params}"));
        async move {
            req.send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    };

    let empty = query("?machine=empty&scope=alpha").await;
    assert_eq!(empty["projects"], json!({"__all__":{"ranges":{}}}));
    let strict = query("").await;
    assert!(strict.get("degraded_machines").is_none());
    assert!(strict["projects"].get("good/alpha").is_some());
    fs::remove_file(dir.join("good.json")).unwrap();
    let cached = query("?include_status=true").await;
    assert_eq!(cached["payload"], strict);
    assert_eq!(cached["degraded_machines"], json!(["local", "slow"]));
    let refreshed = query("?include_status=true&force=true").await;
    assert_eq!(
        refreshed["degraded_machines"],
        json!(["local", "good", "slow"])
    );
    assert_eq!(refreshed["payload"]["projects"], empty["projects"]);
    assert!(refreshed["payload"].get("degraded_machines").is_none());
    if let Some(dir) = scripts {
        validate_with_producer(
            &dir,
            &[
                empty,
                strict,
                cached["payload"].clone(),
                refreshed["payload"].clone(),
            ],
        );
    }
    server.abort();
}

#[tokio::test]
async fn producer_state_survives_handshake_and_mismatched_state_is_not_cached() {
    use dudu_app_lib::{
        host_core::HostCore,
        pmlib_bridge::pm_state_core,
        shell_env::{PythonRuntime, ResolvedEnv},
    };
    let sha = "0".repeat(64);
    let mut golden = producer_scripts().map_or_else(
        || json!({
            "source_sha": sha, "build_id": format!("sha256:{sha}"), "capabilities": ["advisor","task_archive"],
            "pms": [{"name":"pm-alpha","archived_tasks":[{"id":"alpha-0"}]}],
            "tasks": [{"id":"alpha-0","archived_at":"2026-11-27"}], "events": []
        }),
        |dir| serde_json::from_reader(fs::File::open(dir.join("pmlib/contracts/fixtures/state.fixture.json")).unwrap()).unwrap()
    );
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let pkg = root.join("pmlib");
    fs::create_dir(&pkg).unwrap();
    // Keep the ledger watcher and script fixture inside this test's temporary directory.
    golden["home"] = json!(root);
    let state_path = root.join("state.json");
    fs::write(&state_path, golden.to_string()).unwrap();
    fs::write(pkg.join("__init__.py"), "").unwrap();
    fs::write(
        pkg.join("__main__.py"),
        r#"
import json, sys
from pathlib import Path
root = Path(__file__).resolve().parents[1]
def state():
    return json.loads((root / 'state.json').read_text(encoding='utf-8'))
for line in sys.stdin:
    req = json.loads(line)
    with (root / 'calls').open('a') as f:
        print(req['method'], file=f)
    if req['method'] == 'ping':
        result = {k: state()[k] for k in ('source_sha', 'build_id', 'capabilities')}
        result['ok'] = True
    else:
        assert req['method'] == 'state'
        result = state()
    print(json.dumps({'id':req['id'], 'result':result}), flush=True)
"#,
    )
    .unwrap();
    let core = HostCore::new_with_env(ResolvedEnv {
        home_dir: root.into(),
        ledger_home: root.into(),
        pm_home_env: Some(root.display().to_string()),
        path: std::env::var("PATH").unwrap(),
        python: Some(PythonRuntime {
            python_path: if cfg!(windows) { "python" } else { "python3" }.into(),
            pmlib_available: true,
            pmlib_version: None,
            pythonpath: Some(root.into()),
            pmlib_package_dir: Some(pkg),
            has_module_main: true,
            has_rpc_module: true,
            has_installer_module: false,
            has_advisor_module: true,
            has_quick_module: true,
            fallback_pm_py: None,
            fallback_setup_py: None,
        }),
        ..Default::default()
    });
    let state = pm_state_core(&core).await.unwrap();
    assert_eq!(state, golden);
    assert!(state["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("task_archive")));
    assert!(state["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("advisor")));
    assert_eq!(
        state["build_id"],
        format!("sha256:{}", state["source_sha"].as_str().unwrap())
    );
    let alpha = state["pms"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["name"] == "pm-alpha")
        .unwrap();
    assert!(alpha["archived_tasks"]
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["id"] == "alpha-0"));
    assert!(state["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["id"] == "alpha-0" && t["archived_at"].is_string()));

    core.invalidate_state_cache().await;
    golden["source_sha"] = json!("a".repeat(64));
    golden["build_id"] = json!(format!("sha256:{}", "a".repeat(64)));
    fs::write(&state_path, golden.to_string()).unwrap();
    let err = pm_state_core(&core).await.unwrap_err();
    assert!(err.contains("ping/state mismatch"), "{err}");

    // A replacement sidecar must ping again and observe the new identity.
    core.pmlib_heavy_rpc.shutdown().await;
    assert_eq!(pm_state_core(&core).await.unwrap(), golden);
    assert_eq!(
        fs::read_to_string(root.join("calls"))
            .unwrap()
            .lines()
            .collect::<Vec<_>>(),
        ["ping", "state", "state", "ping", "state"]
    );
    core.pmlib_heavy_rpc.shutdown().await;
}
