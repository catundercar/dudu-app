use super::*;
use serde::Serialize;

const APPROVALS_SCRIPT: &str = include_str!("approvals.py");

const REMOTE_PYTHON: &str = r#"unset HC_TERMINAL_ID HERDR_PANE_ID
export PYTHONDONTWRITEBYTECODE=1
PROBE="import inspect, pmlib.commands.approvals; from pmlib.commands.timers import _wake_deliverer; from pmlib.project.approvals import Approvals, SECRET_TOOLS, args_text, parse_id; assert 'expect_fingerprint' in inspect.signature(Approvals.decide).parameters"
for py in "$HOME/.local/share/dudu/venv/bin/python3" python3; do
    if "$py" -c "$PROBE" >/dev/null 2>&1; then
        exec "$py" "$@"
    fi
done
for root in "$HOME/.claude/skills/pm" "$HOME/.gemini/config/skills/pm" "$HOME/.codex/skills/pm" "$HOME/.config/herdr-app/mods/pm-dash/skill" "$HOME/.pi/agent/skills/pm"; do
    if [ -f "$root/scripts/pmlib/commands/approvals.py" ]; then
        if PYTHONPATH="$root/scripts" python3 -c "$PROBE" >/dev/null 2>&1; then
            PYTHONPATH="$root/scripts" exec python3 "$@"
        fi
    fi
done
printf '{"ok":false,"changed":false,"error_key":"unsupported_runtime","message":"pmlib approval runtime unavailable on remote host"}\n'
exit 0"#;

const MAX_SLUG_LEN: usize = 128;
const MAX_NOTE_CHARS: usize = 1000;
const GET_TIMEOUT_SECS: u64 = 30;
const DECIDE_TIMEOUT_SECS: u64 = 45;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalGetRequest {
    pub project: String,
    pub approval_id: String,
    #[serde(default)]
    pub machine: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecideRequest {
    pub project: String,
    pub approval_id: String,
    pub decision: String,
    pub expect_fingerprint: String,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub machine: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApprovalChannel {
    Desktop,
    Gateway { device_id: String },
}

impl ApprovalChannel {
    fn channel_name(&self) -> &'static str {
        match self {
            ApprovalChannel::Desktop => "desktop",
            ApprovalChannel::Gateway { .. } => "gateway",
        }
    }

    fn decided_by(&self) -> String {
        match self {
            ApprovalChannel::Desktop => "dudu-app:desktop".to_string(),
            ApprovalChannel::Gateway { device_id } => {
                let clean: String = device_id
                    .chars()
                    .filter(|c| !c.is_control() && !c.is_whitespace())
                    .take(96)
                    .collect();
                if clean.is_empty() {
                    "dudu-app:device:unknown".to_string()
                } else {
                    format!("dudu-app:device:{clean}")
                }
            }
        }
    }
}

pub(crate) fn validate_project_slug(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SLUG_LEN {
        return Err("requires a non-empty valid project slug".to_string());
    }
    let mut chars = trimmed.chars();
    let Some(first) = chars.next() else {
        return Err("requires a non-empty valid project slug".to_string());
    };
    let first_ok = first.is_ascii_lowercase() || first.is_ascii_digit() || first == '_';
    let rest_ok = chars.all(|c| {
        c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-'
    });
    if !first_ok || !rest_ok {
        return Err(format!("invalid project slug: {trimmed}"));
    }
    Ok(trimmed.to_string())
}

pub(crate) fn normalize_approval_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let stripped = trimmed.strip_prefix("approval:").unwrap_or(trimmed);
    let Some(hex) = stripped.strip_prefix("ap-") else {
        return Err(format!("invalid approval id: {trimmed}"));
    };
    if hex.len() != 10
        || !hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(format!("invalid approval id: {trimmed}"));
    }
    Ok(stripped.to_string())
}

pub(crate) fn normalize_decision(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "approve" | "approved" => Ok("approved"),
        "deny" | "denied" => Ok("denied"),
        other => Err(format!("invalid decision: {other}")),
    }
}

pub(crate) fn validate_fingerprint(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() != 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(
            "requires a non-empty 64-character lowercase hex expectFingerprint".to_string(),
        );
    }
    Ok(trimmed.to_string())
}

pub(crate) fn sanitize_note(raw: Option<&str>) -> Result<String, String> {
    let Some(text) = raw else {
        return Ok(String::new());
    };
    let mut cleaned = String::with_capacity(text.len().min(MAX_NOTE_CHARS));
    for ch in text.chars() {
        if ch == '\n' || ch == '\r' || ch == '\t' {
            cleaned.push(' ');
        } else if ch.is_control() {
            continue;
        } else {
            cleaned.push(ch);
        }
    }
    let trimmed = cleaned.trim();
    if trimmed.chars().count() > MAX_NOTE_CHARS {
        return Err(format!("note exceeds maximum size of {MAX_NOTE_CHARS} characters"));
    }
    Ok(trimmed.to_string())
}

fn parse_adapter_output(res: CommandResult, context: &str) -> Result<Value, String> {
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
        return Err(format!("{context} returned empty output"));
    }
    serde_json::from_str::<Value>(trimmed)
        .map_err(|e| format!("failed to parse {context} JSON output: {e}"))
}

fn approvals_pkg_is_capable(pkg_dir: &Path) -> bool {
    let cmd_approvals = pkg_dir.join("commands/approvals.py");
    let proj_approvals = pkg_dir.join("project/approvals.py");
    let cmd_timers = pkg_dir.join("commands/timers.py");
    if !cmd_approvals.is_file() || !proj_approvals.is_file() || !cmd_timers.is_file() {
        return false;
    }
    let Ok(proj_src) = std::fs::read_to_string(&proj_approvals) else {
        return false;
    };
    let Ok(cmd_src) = std::fs::read_to_string(&cmd_approvals) else {
        return false;
    };
    let Ok(timers_src) = std::fs::read_to_string(&cmd_timers) else {
        return false;
    };
    proj_src.contains("expect_fingerprint")
        && proj_src.contains("SECRET_TOOLS")
        && proj_src.contains("def args_text")
        && proj_src.contains("def parse_id")
        && proj_src.contains("class Approvals")
        && cmd_src.contains("TerminalChannel")
        && cmd_src.contains("set_worker_channel")
        && timers_src.contains("def _wake_deliverer")
}

fn has_approvals_modules(root: &Path) -> bool {
    approvals_pkg_is_capable(&root.join("pmlib"))
}

/// Resolve the PYTHONPATH root containing a capable P3 `pmlib` approvals runtime
/// (verifying both required files and required symbols such as `expect_fingerprint`,
/// `SECRET_TOOLS`, `TerminalChannel`, and `_wake_deliverer`) in deterministic priority order:
/// 1) explicit `DUDU_PMLIB_PATH` override
/// 2) user's active installed `pmlib` package (`py.pmlib_package_dir` / `py.pythonpath`)
/// 3) `py.fallback_pm_py` sibling scripts dir
/// 4) installed skill directories under `env.home_dir`
///
/// Old/incomplete candidates are skipped so discovery continues to the next capable candidate.
/// Returns `None` if no approvals-capable runtime exists on disk, allowing `approvals.py`
/// to fail closed with `unsupported_runtime`.
pub(crate) fn resolve_approvals_pythonpath(
    env: &ResolvedEnv,
    py: &PythonRuntime,
) -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("DUDU_PMLIB_PATH") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let custom_root = crate::shell_env::expand_tilde(trimmed, &env.home_dir);
            if has_approvals_modules(&custom_root) {
                return Some(custom_root);
            }
        }
    }

    if let Some(pkg_dir) = py.pmlib_package_dir.as_deref() {
        if approvals_pkg_is_capable(pkg_dir) {
            if let Some(parent) = pkg_dir.parent() {
                return Some(parent.to_path_buf());
            }
        }
    }

    if let Some(pp) = py.pythonpath.as_deref() {
        if has_approvals_modules(pp) {
            return Some(pp.to_path_buf());
        }
    }

    if let Some(fb_dir) = py.fallback_pm_py.as_deref().and_then(Path::parent) {
        if has_approvals_modules(fb_dir) {
            return Some(fb_dir.to_path_buf());
        }
    }

    let skill_rel_dirs = [
        ".claude/skills/pm/scripts",
        ".codex/skills/pm/scripts",
        ".gemini/config/skills/pm/scripts",
        ".config/herdr-app/mods/pm-dash/skill/scripts",
        ".pi/agent/skills/pm/scripts",
    ];
    for rel in skill_rel_dirs {
        let cand = env.home_dir.join(rel);
        if has_approvals_modules(&cand) {
            return Some(cand);
        }
    }

    None
}

async fn run_approval_adapter(
    env: &ResolvedEnv,
    mode: &str,
    payload_json: &str,
    machine: Option<&str>,
    timeout_secs: u64,
) -> Result<Result<Value, ()>, String> {
    let machine = machine.map(str::trim).filter(|m| !m.is_empty());
    if let Some(m) = machine {
        let argv = ["-c", APPROVALS_SCRIPT, mode, payload_json];
        let quoted_args = argv
            .iter()
            .map(|arg| crate::hc_client::posix_single_quote(arg))
            .collect::<Vec<_>>()
            .join(" ");
        let script = format!("set -- {quoted_args}\n{REMOTE_PYTHON}");
        let res = match tokio::time::timeout(
            Duration::from_secs(timeout_secs),
            run_hc_remote_exec(env, m, None, &["sh".into(), "-c".into(), script], timeout_secs),
        )
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(e)) if e.to_ascii_lowercase().contains("timed out") => return Ok(Err(())),
            Ok(Err(e)) => return Err(e),
            Err(_) => return Ok(Err(())),
        };
        return Ok(Ok(parse_adapter_output(res, "remote approval adapter")?));
    }

    let py = env
        .python
        .as_ref()
        .ok_or_else(|| "Python 3.9+ was not found on this machine".to_string())?;
    let mut cmd = Command::new(&py.python_path);
    let approvals_pp = resolve_approvals_pythonpath(env, py);
    configure_python_env_with_override(&mut cmd, env, py, approvals_pp.as_deref());
    cmd.args(["-c", APPROVALS_SCRIPT, mode, payload_json])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let out = match tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output()).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return Err(format!("failed to run approval adapter: {e}")),
        Err(_) => return Ok(Err(())),
    };
    let res = CommandResult {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    };
    Ok(Ok(parse_adapter_output(res, "approval adapter")?))
}

pub async fn pm_approval_get_core(
    core: &HostCore,
    req: ApprovalGetRequest,
    can_decide: bool,
) -> Result<Value, String> {
    let slug = validate_project_slug(&req.project)?;
    let approval_id = normalize_approval_id(&req.approval_id)?;
    let env = core.get_env().await;
    let payload_json = serde_json::to_string(&json!({
        "project": slug,
        "approval_id": approval_id,
    }))
    .map_err(|e| format!("failed to serialize approval get payload: {e}"))?;

    let mut val = match run_approval_adapter(
        &env,
        "get",
        &payload_json,
        req.machine.as_deref(),
        GET_TIMEOUT_SECS,
    )
    .await?
    {
        Ok(v) => v,
        Err(()) => json!({
            "ok": false,
            "found": false,
            "error_key": "timeout_unknown",
            "message": "approval status lookup timed out",
        }),
    };

    if let Some(obj) = val.as_object_mut() {
        obj.insert("can_decide".to_string(), Value::Bool(can_decide));
    }
    Ok(val)
}

pub async fn pm_approval_decide_core(
    core: &HostCore,
    req: ApprovalDecideRequest,
    channel: ApprovalChannel,
) -> Result<Value, String> {
    let slug = validate_project_slug(&req.project)?;
    let approval_id = normalize_approval_id(&req.approval_id)?;
    let decision = normalize_decision(&req.decision)?;
    let fingerprint = validate_fingerprint(&req.expect_fingerprint)?;
    let note = sanitize_note(req.note.as_deref())?;
    let by = channel.decided_by();
    let ch_name = channel.channel_name();
    let fp_prefix = &fingerprint[..16];

    let env = core.get_env().await;
    let payload_json = serde_json::to_string(&json!({
        "project": slug,
        "approval_id": approval_id,
        "decision": decision,
        "expect_fingerprint": fingerprint,
        "note": note,
        "by": by,
        "channel": ch_name,
    }))
    .map_err(|e| format!("failed to serialize approval decide payload: {e}"))?;

    let result = match run_approval_adapter(
        &env,
        "decide",
        &payload_json,
        req.machine.as_deref(),
        DECIDE_TIMEOUT_SECS,
    )
    .await?
    {
        Ok(v) => v,
        Err(()) => json!({
            "ok": false,
            "changed": false,
            "error_key": "timeout_unknown",
            "message": "approval decision timed out; re-checking current state",
        }),
    };

    core.invalidate_state_cache().await;

    let outcome = result
        .get("error_key")
        .and_then(|v| v.as_str())
        .unwrap_or_else(|| {
            if result.get("changed").and_then(|v| v.as_bool()).unwrap_or(false) {
                "decided"
            } else {
                "unchanged"
            }
        });
    eprintln!(
        "[approval_decide] channel={ch_name} by={by} project={slug} id={approval_id} decision={decision} fp={fp_prefix} outcome={outcome}"
    );

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validators_accept_valid_inputs_and_reject_malformed() {
        assert_eq!(validate_project_slug("dudu").unwrap(), "dudu");
        assert_eq!(validate_project_slug("project_1-alpha").unwrap(), "project_1-alpha");
        assert!(validate_project_slug("").is_err());
        assert!(validate_project_slug("../evil").is_err());
        assert!(validate_project_slug("-bad").is_err());
        assert!(validate_project_slug("Upper").is_err());

        assert_eq!(normalize_approval_id("ap-0123456789").unwrap(), "ap-0123456789");
        assert_eq!(normalize_approval_id("approval:ap-abcdef0123").unwrap(), "ap-abcdef0123");
        assert!(normalize_approval_id("ap-short").is_err());
        assert!(normalize_approval_id("ap-ABCDEF0123").is_err());
        assert!(normalize_approval_id("ap-0123456789;rm").is_err());

        assert_eq!(normalize_decision("approve").unwrap(), "approved");
        assert_eq!(normalize_decision("APPROVED").unwrap(), "approved");
        assert_eq!(normalize_decision("deny").unwrap(), "denied");
        assert_eq!(normalize_decision("denied").unwrap(), "denied");
        assert!(normalize_decision("cancel").is_err());

        let good_fp = "a".repeat(64);
        assert_eq!(validate_fingerprint(&good_fp).unwrap(), good_fp);
        assert!(validate_fingerprint("").is_err());
        assert!(validate_fingerprint(&"a".repeat(63)).is_err());
        assert!(validate_fingerprint(&"A".repeat(64)).is_err());
        assert!(validate_fingerprint(&"g".repeat(64)).is_err());

        assert_eq!(sanitize_note(Some("ok\nline2\r\t\x07end")).unwrap(), "ok line2  end");
        assert_eq!(sanitize_note(None).unwrap(), "");
        assert!(sanitize_note(Some(&"x".repeat(1001))).is_err());
    }

    #[test]
    fn approval_channel_derives_server_actor_identity() {
        assert_eq!(ApprovalChannel::Desktop.channel_name(), "desktop");
        assert_eq!(ApprovalChannel::Desktop.decided_by(), "dudu-app:desktop");

        let gw = ApprovalChannel::Gateway {
            device_id: "dev-iphone-1".to_string(),
        };
        assert_eq!(gw.channel_name(), "gateway");
        assert_eq!(gw.decided_by(), "dudu-app:device:dev-iphone-1");
    }

    fn write_capable_approvals_pkg(pkg_dir: &Path) {
        std::fs::create_dir_all(pkg_dir.join("commands")).unwrap();
        std::fs::create_dir_all(pkg_dir.join("project")).unwrap();
        std::fs::write(
            pkg_dir.join("commands/approvals.py"),
            "class TerminalChannel:\n    pass\nset_worker_channel(TerminalChannel())\n",
        )
        .unwrap();
        std::fs::write(
            pkg_dir.join("commands/timers.py"),
            "def _wake_deliverer(ctx, slug):\n    pass\n",
        )
        .unwrap();
        std::fs::write(
            pkg_dir.join("project/approvals.py"),
            "SECRET_TOOLS = frozenset({'secret.use'})\ndef args_text(x): return str(x)\ndef parse_id(x): return x\nclass Approvals:\n    def decide(self, approval_id, decision, *, by='', note='', expect_fingerprint=''): pass\n",
        )
        .unwrap();
    }

    #[test]
    fn resolve_approvals_pythonpath_skips_legacy_pmlib_and_selects_capable_newer_skill() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let legacy_pkg_root = tmp.path().join("legacy-bundled");
        let legacy_pkg = legacy_pkg_root.join("pmlib");
        std::fs::create_dir_all(legacy_pkg.join("commands")).unwrap();
        std::fs::create_dir_all(legacy_pkg.join("project")).unwrap();
        // Legacy pmlib has approvals files on disk, but lacks `expect_fingerprint` / `SECRET_TOOLS`.
        std::fs::write(legacy_pkg.join("commands/approvals.py"), "# legacy\n").unwrap();
        std::fs::write(
            legacy_pkg.join("project/approvals.py"),
            "class Approvals:\n    def decide(self, approval_id, decision, *, by='', note=''): pass\n",
        )
        .unwrap();

        // First skill dir is also incomplete; second skill dir has full P3 approvals support.
        let old_skill = home.join(".claude/skills/pm/scripts");
        std::fs::create_dir_all(old_skill.join("pmlib/commands")).unwrap();
        std::fs::write(old_skill.join("pmlib/commands/approvals.py"), "# incomplete\n").unwrap();

        let new_skill = home.join(".codex/skills/pm/scripts");
        write_capable_approvals_pkg(&new_skill.join("pmlib"));

        let py = PythonRuntime {
            python_path: PathBuf::from("python3"),
            pmlib_available: true,
            pmlib_version: None,
            pythonpath: Some(legacy_pkg_root.clone()),
            pmlib_package_dir: Some(legacy_pkg.clone()),
            has_module_main: true,
            has_rpc_module: true,
            has_installer_module: false,
            has_quick_module: true,
            has_advisor_module: true,
            fallback_pm_py: Some(old_skill.join("pm.py")),
            fallback_setup_py: None,
        };
        let env = ResolvedEnv {
            home_dir: home.clone(),
            ledger_home: home.join(".dudu"),
            ..Default::default()
        };

        // 1. Legacy bundled package + incomplete .claude skill are skipped -> selects capable .codex skill.
        assert_eq!(
            resolve_approvals_pythonpath(&env, &py),
            Some(new_skill.clone())
        );

        // 2. Once active package dir is upgraded with full approvals capability, it takes precedence.
        write_capable_approvals_pkg(&legacy_pkg);
        assert_eq!(
            resolve_approvals_pythonpath(&env, &py),
            Some(legacy_pkg_root.clone())
        );

        // 3. When no runtime has capable approvals, returns None (allowing adapter to fail closed).
        let empty_home = tmp.path().join("empty-home");
        std::fs::create_dir_all(&empty_home).unwrap();
        let py_none = PythonRuntime {
            pythonpath: None,
            pmlib_package_dir: None,
            fallback_pm_py: None,
            ..py
        };
        let empty_env = ResolvedEnv {
            home_dir: empty_home,
            ..env
        };
        assert_eq!(resolve_approvals_pythonpath(&empty_env, &py_none), None);
    }
}
