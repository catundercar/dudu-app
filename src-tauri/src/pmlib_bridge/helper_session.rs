use super::*;
use serde::Serialize;

const HELPER_SESSION_SCRIPT: &str = include_str!("helper_session.py");

const REMOTE_PYTHON: &str = r#"unset HC_TERMINAL_ID HERDR_PANE_ID
export PYTHONDONTWRITEBYTECODE=1
for py in "$HOME/.local/share/dudu/venv/bin/python3" python3; do
    if "$py" -c "from pmlib.agents.transcripts import default_sessions" >/dev/null 2>&1; then
        exec "$py" "$@"
    fi
done
for root in "$HOME/.claude/skills/pm" "$HOME/.gemini/config/skills/pm" "$HOME/.codex/skills/pm" "$HOME/.config/herdr-app/mods/pm-dash/skill" "$HOME/.pi/agent/skills/pm"; do
    if [ -f "$root/scripts/pmlib/agents/transcripts.py" ]; then
        PYTHONPATH="$root/scripts" exec python3 "$@"
    fi
done
echo 'pmlib transcripts runtime unavailable on this host' >&2
exit 127"#;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperSessionHint {
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperSessionQuery {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub result: Option<String>,
    #[serde(default)]
    pub started: Option<String>,
    #[serde(default, alias = "started_ts")]
    pub started_ts: Option<f64>,
    #[serde(default)]
    pub session: Option<HelperSessionHint>,
    #[serde(default)]
    pub before: Option<u64>,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub machine: Option<String>,
}

fn normalize_optional_kind(raw: Option<&str>) -> Option<String> {
    let normalized = normalize_session_kind(raw.unwrap_or(""));
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

fn serialize_script_payload(query: &HelperSessionQuery) -> Result<String, String> {
    let payload = json!({
        "name": query.name.trim(),
        "owner": query.owner.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        "project": query.project.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        "kind": normalize_optional_kind(query.kind.as_deref()),
        "cwd": query.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        "result": query.result.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        "started": query.started.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        "started_ts": query.started_ts,
        "session": query.session.as_ref().map(|s| json!({
            "kind": normalize_optional_kind(s.kind.as_deref()),
            "id": s.id.as_deref().map(str::trim).filter(|v| !v.is_empty()),
            "path": s.path.as_deref().map(str::trim).filter(|v| !v.is_empty()),
        })),
        "before": query.before,
        "limit": query.limit.unwrap_or(80).clamp(1, 200),
    });
    serde_json::to_string(&payload).map_err(|e| format!("failed to serialize helper session query: {e}"))
}

fn parse_helper_session_output(res: CommandResult, context: &str) -> Result<Value, String> {
    if res.code != 0 {
        let msg = if !res.stderr.trim().is_empty() {
            res.stderr.trim().to_string()
        } else {
            res.stdout.trim().to_string()
        };
        return Err(if msg.is_empty() {
            format!("{context} failed with code {}", res.code)
        } else {
            msg
        });
    }
    let trimmed = res.stdout.trim();
    if trimmed.is_empty() {
        return Ok(json!({
            "found": false,
            "reason": "empty_response",
            "items": [],
            "from": 0,
            "earlier": false,
        }));
    }
    serde_json::from_str::<Value>(trimmed)
        .map_err(|e| format!("failed to parse {context} JSON output: {e}"))
}

pub async fn pm_helper_session_core(
    core: &HostCore,
    query: HelperSessionQuery,
) -> Result<Value, String> {
    core.until_shutdown(read_helper_session(core, query)).await
}

async fn read_helper_session(core: &HostCore, query: HelperSessionQuery) -> Result<Value, String> {
    let env = core.get_env().await;
    let payload_json = serialize_script_payload(&query)?;
    let machine = query
        .machine
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty());

    if let Some(m) = machine {
        let argv = ["-c", HELPER_SESSION_SCRIPT, payload_json.as_str()];
        let quoted_args = argv
            .iter()
            .map(|arg| crate::hc_client::posix_single_quote(arg))
            .collect::<Vec<_>>()
            .join(" ");
        let script = format!("set -- {quoted_args}\n{REMOTE_PYTHON}");
        let res = run_hc_remote_exec(&env, m, None, &["sh".into(), "-c".into(), script], 30).await?;
        return parse_helper_session_output(res, "remote helper session query");
    }

    let py = env
        .python
        .as_ref()
        .ok_or_else(|| "Python 3.9+ was not found on this machine".to_string())?;
    let mut cmd = Command::new(&py.python_path);
    let skill = py
        .fallback_pm_py
        .as_deref()
        .and_then(Path::parent)
        .filter(|dir| dir.join("pmlib/agents/transcripts.py").is_file());
    let package = py
        .pmlib_package_dir
        .as_deref()
        .filter(|dir| dir.join("agents/transcripts.py").is_file())
        .and_then(Path::parent);
    configure_python_env_with_override(&mut cmd, &env, py, package.or(skill));
    cmd.args(["-c", HELPER_SESSION_SCRIPT, payload_json.as_str()])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let out = tokio::time::timeout(Duration::from_secs(25), cmd.output())
        .await
        .map_err(|_| "helper session query timed out after 25s".to_string())?
        .map_err(|e| format!("failed to spawn python for helper session query: {e}"))?;

    parse_helper_session_output(
        CommandResult {
            code: out.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        },
        "helper session query",
    )
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::PermissionsExt};

    #[tokio::test]
    async fn helper_session_runs_on_local_and_remote_hosts_and_validates_payload() {
        let tmp = tempfile::tempdir().unwrap();
        let make_exec = |name: &str, body: &str| {
            let file = tmp.path().join(name);
            fs::write(&file, body).unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
            file
        };
        let python = make_exec(
            "python3",
            r#"#!/bin/sh
[ "$1" = "-c" ] || exit 1
case "$2" in "from pmlib.agents.transcripts import default_sessions") exit 0;; esac
case "$2" in *'resolve_helper_session'*) :;; *) exit 2;; esac
shift 2
exec /usr/bin/python3 -c '
import json, sys
req = json.loads(sys.argv[1])
print(json.dumps({
    "found": True,
    "kind": req.get("kind") or "agy",
    "id": "conv-test-1",
    "items": [{"type": "user", "text": "check " + req["name"]}, {"type": "text", "text": "all good"}],
    "from": 0,
    "earlier": False,
}))
' "$@"
"#,
        );
        let hc = make_exec(
            "hc",
            r#"#!/bin/sh
[ "$1 $2 $3 $4 $5 $6" = "exec --on dev --timeout 30 --" ] || exit 3
shift 6
HOME="$(dirname "$0")" exec "$@"
"#,
        );
        let core = HostCore::new_with_env(ResolvedEnv {
            hc_path: Some(hc),
            path: format!("{}:/usr/bin:/bin", tmp.path().display()),
            python: Some(PythonRuntime {
                python_path: python,
                pmlib_available: true,
                pmlib_version: None,
                pythonpath: None,
                pmlib_package_dir: None,
                has_module_main: true,
                has_rpc_module: false,
                has_installer_module: false,
                has_quick_module: false,
                has_advisor_module: false,
                fallback_pm_py: None,
                fallback_setup_py: None,
            }),
            ..Default::default()
        });

        for machine in [None, Some("dev".to_string())] {
            let res = pm_helper_session_core(
                &core,
                HelperSessionQuery {
                    name: "sample-helper".to_string(),
                    owner: Some("pm-alpha".to_string()),
                    kind: Some("agy".to_string()),
                    limit: Some(50),
                    machine,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(res["found"], json!(true));
            assert_eq!(res["kind"], json!("agy"));
            assert_eq!(res["items"][0]["text"], json!("check sample-helper"));
            assert_eq!(res["items"][1]["text"], json!("all good"));
        }
    }

    #[test]
    fn helper_session_python_discovers_agy_claude_codex_and_rejects_pm_and_shell() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let archive = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/vendor/pmlib-src.tar.gz");
        let unpacked = std::process::Command::new("tar")
            .arg("-xzf").arg(archive).arg("-C").arg(home)
            .status().unwrap();
        assert!(unpacked.success());
        let pmlib_src = home.join("src");
        let agy_dir = home.join(".gemini/antigravity-cli");
        let agy_logs = agy_dir.join("brain/conv-helper-1/.system_generated/logs");
        fs::create_dir_all(&agy_logs).unwrap();
        let result_path = home.join(".dudu/projects/alpha/helpers/pm/probe-agy.md");
        fs::write(
            agy_logs.join("transcript_full.jsonl"),
            format!(
                "{}\n{}\n",
                json!({
                    "step_index": 0,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": "2026-12-06T09:46:28Z",
                    "content": format!("<USER_REQUEST>\n[Execution Helper probe-agy for pm-alpha]\n\nWorking directory: /tmp/repo\n- Write your concise, actionable conclusion to: {}\n\nTask:\nRun probe\n</USER_REQUEST>", result_path.display()),
                }),
                json!({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "created_at": "2026-12-06T09:46:35Z",
                    "content": "Probe succeeded with structured output.",
                }),
            ),
        )
        .unwrap();

        // Also create a PM session quoting the helper name — must NEVER match!
        let pm_logs = agy_dir.join("brain/conv-pm-1/.system_generated/logs");
        fs::create_dir_all(&pm_logs).unwrap();
        fs::write(
            pm_logs.join("transcript_full.jsonl"),
            format!(
                "{}\n",
                json!({
                    "step_index": 0,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": "2026-12-06T09:46:29Z",
                    "content": "[from pm.py start]\nStarted [Execution Helper probe-agy for pm-alpha]",
                }),
            ),
        )
        .unwrap();

        // Create a Claude helper transcript
        let claude_dir = home.join(".claude/projects/-tmp-repo");
        fs::create_dir_all(&claude_dir).unwrap();
        fs::write(
            claude_dir.join("sess-claude-helper.jsonl"),
            format!(
                "{}\n{}\n",
                json!({
                    "type": "user",
                    "timestamp": "2026-12-06T09:50:00Z",
                    "message": {
                        "role": "user",
                        "content": "[Helper probe-claude for pm-alpha]\n\nTask:\nInspect logs"
                    }
                }),
                json!({
                    "type": "assistant",
                    "timestamp": "2026-12-06T09:50:05Z",
                    "message": {
                        "role": "assistant",
                        "content": [{"type": "text", "text": "Claude helper finished."}]
                    }
                }),
            ),
        )
        .unwrap();

        // Create a Codex helper transcript
        let codex_dir = home.join(".codex/sessions/2026/12/06");
        fs::create_dir_all(&codex_dir).unwrap();
        fs::write(
            codex_dir.join("rollout-2026-12-06-helper.jsonl"),
            format!(
                "{}\n{}\n{}\n",
                json!({
                    "type": "session_meta",
                    "timestamp": "2026-12-06T09:55:00Z",
                    "payload": {"id": "codex-helper-1", "cwd": "/tmp/repo", "timestamp": "2026-12-06T09:55:00Z"}
                }),
                json!({
                    "type": "response_item",
                    "timestamp": "2026-12-06T09:55:01Z",
                    "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "[Helper probe-codex for pm-alpha]\n\nTask:\nCheck diff"}]}
                }),
                json!({
                    "type": "response_item",
                    "timestamp": "2026-12-06T09:55:06Z",
                    "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Codex helper checked diff."}]}
                }),
            ),
        )
        .unwrap();

        let run_py = |req: Value| -> Value {
            let out = std::process::Command::new("python3")
                .env("HOME", home)
                .env("AGY_DATA_DIR", &agy_dir)
                .env("CLAUDE_CONFIG_DIR", home.join(".claude"))
                .env("CODEX_HOME", home.join(".codex"))
                .env("PYTHONPATH", &pmlib_src)
                .env("PYTHONNOUSERSITE", "1")
                .env("PYTHONDONTWRITEBYTECODE", "1")
                .args(["-c", HELPER_SESSION_SCRIPT, &req.to_string()])
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "python failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            serde_json::from_slice(&out.stdout).unwrap()
        };

        let agy_res = run_py(json!({
            "name": "probe-agy",
            "owner": "pm-alpha",
            "kind": "agy",
            "cwd": "/tmp/repo",
            "result": result_path.display().to_string(),
            "started": "2026-12-06T09:46:23Z",
        }));
        assert_eq!(agy_res["found"], json!(true));
        assert_eq!(agy_res["id"], json!("conv-helper-1"));
        assert!(agy_res["items"].as_array().unwrap().len() >= 2);

        // Regression: same-named helper in another project (pm-beta) or task owner (alpha-42) MUST NOT match pm-alpha!
        let cross_project = run_py(json!({
            "name": "probe-agy",
            "owner": "pm-beta",
            "project": "beta",
            "kind": "agy",
            "cwd": "/tmp/repo-beta",
            "started": "2026-12-06T09:46:30Z",
        }));
        assert_eq!(cross_project["found"], json!(false));
        assert_eq!(cross_project["reason"], json!("no_transcript"));

        let cross_task_owner = run_py(json!({
            "name": "probe-agy",
            "owner": "alpha-42",
            "project": "alpha",
            "kind": "agy",
            "cwd": "/tmp/repo",
            "started": "2026-12-06T09:46:30Z",
        }));
        assert_eq!(cross_task_owner["found"], json!(false));
        assert_eq!(cross_task_owner["reason"], json!("no_transcript"));

        let claude_res = run_py(json!({
            "name": "probe-claude",
            "owner": "pm-alpha",
            "kind": "claude",
            "cwd": "/tmp/repo",
            "started": "2026-12-06T09:49:55Z",
        }));
        assert_eq!(claude_res["found"], json!(true));
        assert_eq!(claude_res["id"], json!("sess-claude-helper"));
        assert_eq!(claude_res["items"][1]["text"], "Claude helper finished.");

        let codex_res = run_py(json!({
            "name": "probe-codex",
            "owner": "pm-alpha",
            "kind": "codex",
            "cwd": "/tmp/repo",
            "started": "2026-12-06T09:54:55Z",
        }));
        assert_eq!(codex_res["found"], json!(true));
        assert_eq!(codex_res["id"], json!("codex-helper-1"));
        assert_eq!(codex_res["items"][1]["text"], "Codex helper checked diff.");

        // Shell kind returns found=false immediately
        let shell_res = run_py(json!({
            "name": "probe-agy",
            "kind": "shell",
        }));
        assert_eq!(shell_res["found"], json!(false));
        assert_eq!(shell_res["reason"], json!("unsupported_kind"));

        // Different helper name does not cross-match
        let miss_res = run_py(json!({
            "name": "nonexistent-helper",
            "owner": "pm-alpha",
            "kind": "agy",
        }));
        assert_eq!(miss_res["found"], json!(false));
        assert_eq!(miss_res["reason"], json!("no_transcript"));

        // Two runs of the same helper name are disambiguated by result file path and launch time
        let older_logs = agy_dir.join("brain/conv-repeat-1/.system_generated/logs");
        let newer_logs = agy_dir.join("brain/conv-repeat-2/.system_generated/logs");
        fs::create_dir_all(&older_logs).unwrap();
        fs::create_dir_all(&newer_logs).unwrap();
        let older_result = home.join(".dudu/projects/alpha/helpers/pm/auto-dream.md");
        let newer_result = home.join(".dudu/projects/alpha/helpers/pm/auto-dream-2.md");
        fs::write(
            older_logs.join("transcript_full.jsonl"),
            format!(
                "{}\n{}\n",
                json!({
                    "step_index": 0,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": "2026-12-06T08:00:05Z",
                    "content": format!("[Helper auto-dream for pm-alpha]\n- Write your conclusion ONLY to: {}", older_result.display()),
                }),
                json!({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "created_at": "2026-12-06T08:00:15Z",
                    "content": "Older dream run.",
                }),
            ),
        )
        .unwrap();
        fs::write(
            newer_logs.join("transcript_full.jsonl"),
            format!(
                "{}\n{}\n",
                json!({
                    "step_index": 0,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": "2026-12-06T09:58:05Z",
                    "content": format!("[Helper auto-dream for pm-alpha]\n- Write your conclusion ONLY to: {}", newer_result.display()),
                }),
                json!({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "created_at": "2026-12-06T09:58:15Z",
                    "content": "Newer dream run.",
                }),
            ),
        )
        .unwrap();
        let disambig = run_py(json!({
            "name": "auto-dream",
            "owner": "pm-alpha",
            "kind": "agy",
            "result": newer_result.display().to_string(),
            "started": "2026-12-06T09:58:00Z",
        }));
        assert_eq!(disambig["found"], json!(true));
        assert_eq!(disambig["id"], json!("conv-repeat-2"));

        // Regression: Codex helper with >256 KiB startup metadata (session_meta + base_instructions)
        // MUST still stream past metadata to read user prompt and assistant reply.
        let large_instructions = "x".repeat(320 * 1024);
        fs::write(
            codex_dir.join("rollout-2026-12-06T10-10-00-large-meta.jsonl"),
            format!(
                "{}\n{}\n{}\n",
                json!({
                    "type": "session_meta",
                    "timestamp": "2026-12-06T10:10:00Z",
                    "payload": {
                        "id": "codex-large-meta-1",
                        "cwd": "/tmp/repo",
                        "timestamp": "2026-12-06T10:10:00Z",
                        "base_instructions": {"text": large_instructions},
                    }
                }),
                json!({
                    "type": "response_item",
                    "timestamp": "2026-12-06T10:10:01Z",
                    "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "[Helper large-meta-helper for pm-alpha]\n\nTask:\nAudit big prompt"}]}
                }),
                json!({
                    "type": "response_item",
                    "timestamp": "2026-12-06T10:10:08Z",
                    "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Audited past 320KiB metadata."}]}
                }),
            ),
        )
        .unwrap();
        let large_meta_res = run_py(json!({
            "name": "large-meta-helper",
            "owner": "pm-alpha",
            "kind": "codex",
            "cwd": "/tmp/repo",
            "started": "2026-12-06T10:09:58Z",
        }));
        assert_eq!(large_meta_res["found"], json!(true));
        assert_eq!(large_meta_res["id"], json!("codex-large-meta-1"));
        assert_eq!(
            large_meta_res["items"][1]["text"],
            "Audited past 320KiB metadata."
        );

        // Regression: Codex helper ranked 81st+ behind 85 newer rollouts is still discovered
        // (no hard 80-file mtime cutoff).
        let target_81_path = codex_dir.join("rollout-2026-12-06T10-20-00-target81.jsonl");
        fs::write(
            &target_81_path,
            format!(
                "{}\n{}\n{}\n",
                json!({
                    "type": "session_meta",
                    "timestamp": "2026-12-06T10:20:00Z",
                    "payload": {"id": "codex-rank-81", "cwd": "/tmp/repo", "timestamp": "2026-12-06T10:20:00Z"}
                }),
                json!({
                    "type": "response_item",
                    "timestamp": "2026-12-06T10:20:01Z",
                    "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "[Helper rank-81-helper for pm-alpha]\n\nTask:\nFind me past 80"}]}
                }),
                json!({
                    "type": "response_item",
                    "timestamp": "2026-12-06T10:20:04Z",
                    "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Found beyond 80 rollouts."}]}
                }),
            ),
        )
        .unwrap();
        let target_time = "2026-12-06T10:20:04Z"
            .parse::<chrono::DateTime<chrono::Utc>>()
            .unwrap();
        fs::File::open(&target_81_path)
            .unwrap()
            .set_modified(target_time.into())
            .unwrap();
        for idx in 0..85 {
            let started =
                target_time + chrono::TimeDelta::minutes(10) + chrono::TimeDelta::seconds(idx);
            let timestamp = started.to_rfc3339();
            let dummy = codex_dir.join(format!(
                "rollout-{}-dummy-{idx}.jsonl",
                started.format("%Y-%m-%dT%H-%M-%S")
            ));
            fs::write(
                &dummy,
                format!(
                    "{}\n{}\n",
                    json!({
                        "type": "session_meta",
                        "timestamp": timestamp,
                        "payload": {"id": format!("codex-dummy-{idx}"), "cwd": "/tmp/other", "timestamp": timestamp}
                    }),
                    json!({
                        "type": "response_item",
                        "timestamp": timestamp,
                        "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "unrelated worker prompt"}]}
                    }),
                ),
            )
            .unwrap();
            fs::File::open(&dummy)
                .unwrap()
                .set_modified(started.into())
                .unwrap();
        }
        // Test BOTH with started timestamp AND without started timestamp (pure >80 scan)
        let rank81_with_ts = run_py(json!({
            "name": "rank-81-helper",
            "owner": "pm-alpha",
            "kind": "codex",
            "cwd": "/tmp/repo",
            "started": "2026-12-06T10:19:58Z",
        }));
        assert_eq!(rank81_with_ts["found"], json!(true));
        assert_eq!(rank81_with_ts["id"], json!("codex-rank-81"));

        let rank81_no_ts = run_py(json!({
            "name": "rank-81-helper",
            "owner": "pm-alpha",
            "kind": "codex",
            "cwd": "/tmp/repo",
        }));
        assert_eq!(rank81_no_ts["found"], json!(true));
        assert_eq!(rank81_no_ts["id"], json!("codex-rank-81"));
        assert_eq!(rank81_no_ts["items"][1]["text"], "Found beyond 80 rollouts.");

        // Regression: strict separation between PM owner (`pm-sample-42`) and Task owner (`sample-42`).
        let pm_sample42_logs = agy_dir.join("brain/conv-pm-sample-42/.system_generated/logs");
        let task_sample42_logs = agy_dir.join("brain/conv-task-sample-42/.system_generated/logs");
        fs::create_dir_all(&pm_sample42_logs).unwrap();
        fs::create_dir_all(&task_sample42_logs).unwrap();
        fs::write(
            pm_sample42_logs.join("transcript_full.jsonl"),
            format!(
                "{}\n{}\n",
                json!({
                    "step_index": 0,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": "2026-12-06T10:40:05Z",
                    "content": "[Helper pm-only-check for pm-sample-42]\n\nTask:\nPM check",
                }),
                json!({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "created_at": "2026-12-06T10:40:10Z",
                    "content": "PM sample-42 check done.",
                }),
            ),
        )
        .unwrap();
        fs::write(
            task_sample42_logs.join("transcript_full.jsonl"),
            format!(
                "{}\n{}\n",
                json!({
                    "step_index": 0,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": "2026-12-06T10:40:05Z",
                    "content": "[Helper task-only-check for sample-42]\n\nTask:\nTask check",
                }),
                json!({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "created_at": "2026-12-06T10:40:10Z",
                    "content": "Task sample-42 check done.",
                }),
            ),
        )
        .unwrap();

        // Task `sample-42` in project `sample` MUST NOT read PM `pm-sample-42`'s transcript
        let task_vs_pm = run_py(json!({
            "name": "pm-only-check",
            "owner": "sample-42",
            "project": "sample",
            "kind": "agy",
            "started": "2026-12-06T10:40:00Z",
        }));
        assert_eq!(task_vs_pm["found"], json!(false));
        assert_eq!(task_vs_pm["reason"], json!("no_transcript"));

        // PM `pm-sample-42` (explicit owner or project-only) MUST NOT read Task `sample-42`'s transcript
        let pm_vs_task = run_py(json!({
            "name": "task-only-check",
            "owner": "pm-sample-42",
            "project": "sample-42",
            "kind": "agy",
            "started": "2026-12-06T10:40:00Z",
        }));
        assert_eq!(pm_vs_task["found"], json!(false));
        assert_eq!(pm_vs_task["reason"], json!("no_transcript"));

        let pm_proj_only_vs_task = run_py(json!({
            "name": "task-only-check",
            "project": "sample-42",
            "kind": "agy",
            "started": "2026-12-06T10:40:00Z",
        }));
        assert_eq!(pm_proj_only_vs_task["found"], json!(false));

        // Remote-prefixed owner `peer/sample-42` normalizes cleanly to `sample-42` and matches its transcript
        let remote_owner_hit = run_py(json!({
            "name": "task-only-check",
            "owner": "peer/sample-42",
            "project": "peer/sample",
            "kind": "agy",
            "started": "2026-12-06T10:40:00Z",
        }));
        assert_eq!(remote_owner_hit["found"], json!(true));
        assert_eq!(remote_owner_hit["id"], json!("conv-task-sample-42"));

        // Regression: bounded line reading handles >2 MiB single lines without unbounded readline()
        // and still reads subsequent lines cleanly (and never crashes on a 10 MiB newline-free blob).
        let huge_3mb_blob = "m".repeat(3 * 1024 * 1024);
        fs::write(
            codex_dir.join("rollout-2026-12-06T10-50-00-huge-3mb.jsonl"),
            format!(
                "{}\n{}\n{}\n",
                json!({
                    "type": "session_meta",
                    "timestamp": "2026-12-06T10:50:00Z",
                    "payload": {
                        "id": "codex-huge-3mb-1",
                        "cwd": "/tmp/repo",
                        "timestamp": "2026-12-06T10:50:00Z",
                        "base_instructions": {"text": huge_3mb_blob},
                    }
                }),
                json!({
                    "type": "response_item",
                    "timestamp": "2026-12-06T10:50:01Z",
                    "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "[Helper huge-3mb-codex for pm-alpha]\n\nTask:\nBounded read check"}]}
                }),
                json!({
                    "type": "response_item",
                    "timestamp": "2026-12-06T10:50:05Z",
                    "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Bounded stream succeeded."}]}
                }),
            ),
        )
        .unwrap();
        let huge_3mb_res = run_py(json!({
            "name": "huge-3mb-codex",
            "owner": "pm-alpha",
            "kind": "codex",
            "cwd": "/tmp/repo",
            "started": "2026-12-06T10:49:58Z",
        }));
        assert_eq!(huge_3mb_res["found"], json!(true));
        assert_eq!(huge_3mb_res["id"], json!("codex-huge-3mb-1"));
        assert_eq!(huge_3mb_res["items"][1]["text"], "Bounded stream succeeded.");

        // 10 MiB newline-free corrupt blob in claude & agy must terminate cleanly within bounded cap
        let corrupt_10mb = "z".repeat(10 * 1024 * 1024);
        fs::write(claude_dir.join("sess-corrupt-10mb.jsonl"), &corrupt_10mb).unwrap();
        let agy_corrupt_logs = agy_dir.join("brain/conv-corrupt-10mb/.system_generated/logs");
        fs::create_dir_all(&agy_corrupt_logs).unwrap();
        fs::write(agy_corrupt_logs.join("transcript_full.jsonl"), &corrupt_10mb).unwrap();

        let bounded_claude_miss = run_py(json!({
            "name": "missing-after-corrupt",
            "owner": "pm-alpha",
            "kind": "claude",
            "cwd": "/tmp/repo",
        }));
        assert_eq!(bounded_claude_miss["found"], json!(false));

        let bounded_agy_miss = run_py(json!({
            "name": "missing-after-corrupt",
            "owner": "pm-alpha",
            "kind": "agy",
            "cwd": "/tmp/repo",
        }));
        assert_eq!(bounded_agy_miss["found"], json!(false));

        // Regression: launch command strings with synthetic flags or executable paths normalize cleanly
        let agy_with_flags = run_py(json!({
            "name": "probe-agy",
            "owner": "pm-alpha",
            "kind": "agy --flag --model synthetic-a",
            "cwd": "/tmp/repo",
            "result": result_path.display().to_string(),
            "started": "2026-12-06T09:46:23Z",
        }));
        assert_eq!(agy_with_flags["found"], json!(true));
        assert_eq!(agy_with_flags["id"], json!("conv-helper-1"));

        let claude_with_path = run_py(json!({
            "name": "probe-claude",
            "owner": "pm-alpha",
            "kind": "/usr/local/bin/claude --flag --model synthetic-b",
            "cwd": "/tmp/repo",
            "started": "2026-12-06T09:49:55Z",
            "session": {
                "kind": "\"/opt/tools/claude\" --flag",
                "id": "sess-claude-helper",
            },
        }));
        assert_eq!(claude_with_path["found"], json!(true));
        assert_eq!(claude_with_path["id"], json!("sess-claude-helper"));

        let codex_with_win_path = run_py(json!({
            "name": "probe-codex",
            "owner": "pm-alpha",
            "kind": "C:\\Tools\\codex.exe --flag --model synthetic-c",
            "cwd": "/tmp/repo",
            "started": "2026-12-06T09:54:55Z",
        }));
        assert_eq!(codex_with_win_path["found"], json!(true));
        assert_eq!(codex_with_win_path["id"], json!("codex-helper-1"));

        // Fail-closed: unknown binaries, shells wrapping agent strings, and malformed paths still reject
        for bad_kind in [
            "unknown-cli --model agy",
            "/bin/zsh -i",
            "/usr/bin/bash -lc 'agy --flag'",
            "--model agy",
            "/usr/local/bin/",
            "\"\"",
            "agy-custom --flag",
        ] {
            let rejected = run_py(json!({
                "name": "probe-agy",
                "owner": "pm-alpha",
                "kind": bad_kind,
                "cwd": "/tmp/repo",
                "result": result_path.display().to_string(),
                "started": "2026-12-06T09:46:23Z",
            }));
            assert_eq!(
                rejected["found"],
                json!(false),
                "expected fail-closed for kind={bad_kind:?}"
            );
            assert_eq!(
                rejected["reason"],
                json!("unsupported_kind"),
                "expected unsupported_kind for kind={bad_kind:?}"
            );
        }
    }

    #[test]
    fn normalize_session_kind_handles_flags_paths_and_fails_closed() {
        assert_eq!(normalize_session_kind(""), "");
        assert_eq!(normalize_session_kind("   "), "");
        assert_eq!(normalize_session_kind("agy"), "agy");
        assert_eq!(normalize_session_kind("AGY --flag --model synthetic-a"), "agy");
        assert_eq!(normalize_session_kind("/usr/local/bin/agy --flag"), "agy");
        assert_eq!(normalize_session_kind("'/opt/My Tools/antigravity' --flag"), "agy");
        assert_eq!(normalize_session_kind("claude --flag --model synthetic-b"), "claude");
        assert_eq!(normalize_session_kind("\"/opt/bin/claude-code\" --flag"), "claude");
        assert_eq!(normalize_session_kind("C:\\Tools\\claude.exe --flag"), "claude");
        assert_eq!(normalize_session_kind("codex --flag --model synthetic-c"), "codex");
        assert_eq!(normalize_session_kind("C:\\Users\\dev\\npm\\codex.cmd --flag"), "codex");
        assert_eq!(normalize_session_kind("/usr/bin/openai-codex --flag"), "codex");
        assert_eq!(normalize_session_kind("/usr/local/bin/pi --flag"), "pi");

        // Fail-closed: non-empty unknown/malformed inputs remain non-empty unknown tokens
        assert_eq!(normalize_session_kind("shell"), "shell");
        assert_eq!(normalize_session_kind("/bin/zsh -i"), "zsh");
        assert_eq!(normalize_session_kind("/usr/bin/bash -lc 'agy --flag'"), "bash");
        assert_eq!(normalize_session_kind("unknown-cli --model agy"), "unknown-cli");
        assert_eq!(normalize_session_kind("--model agy"), "--model");
        assert_eq!(normalize_session_kind("agy-custom --flag"), "agy-custom");
        assert_eq!(normalize_session_kind("/usr/local/bin/"), "/usr/local/bin/");
        assert_eq!(normalize_session_kind("\"\""), "\"\"");

        // Rust payload serializer normalizes both top-level kind and recorded session.kind
        let serialized = serialize_script_payload(&HelperSessionQuery {
            name: "probe".to_string(),
            kind: Some("/usr/local/bin/agy --flag --model synthetic-a".to_string()),
            session: Some(HelperSessionHint {
                kind: Some("claude --flag --model synthetic-b".to_string()),
                id: Some("sess-1".to_string()),
                path: None,
            }),
            ..Default::default()
        })
        .unwrap();
        let parsed: Value = serde_json::from_str(&serialized).unwrap();
        assert_eq!(parsed["kind"], json!("agy"));
        assert_eq!(parsed["session"]["kind"], json!("claude"));

        // Non-empty unknown kind is NOT stripped to null (so helper_session.py fails closed)
        let bad_serialized = serialize_script_payload(&HelperSessionQuery {
            name: "probe".to_string(),
            kind: Some("/usr/local/bin/".to_string()),
            ..Default::default()
        })
        .unwrap();
        let bad_parsed: Value = serde_json::from_str(&bad_serialized).unwrap();
        assert_eq!(bad_parsed["kind"], json!("/usr/local/bin/"));
    }
}
