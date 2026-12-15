use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::{watch, Mutex};
use tokio::task::JoinSet;

use crate::event_bus::{spawn_bg, GatewayEvent};
use crate::host_core::HostCore;
use crate::rpc_children::{RpcChild, RpcChildren};
use crate::shell_env::ResolvedEnv;
use crate::types::{CommandResult, HcListPayload, HcMachine, HcReadResult, HcTerminal};
use crate::AppState;

/// Shell script executed on remote machines via `hc exec --on <machine> -- sh -c <SCRIPT> sh <args...>`.
/// Unsets `HC_TERMINAL_ID` and `HERDR_PANE_ID`, prefers `~/.local/share/dudu/venv/bin/python3 -m pmlib`,
/// then `python3 -m pmlib`, then installed `pm.py` locations.
pub const REMOTE_PM_SH: &str = r#"unset HC_TERMINAL_ID HERDR_PANE_ID
need_mod='pmlib.__main__'
if [ "$1" = "quick" ]; then
  need_mod='pmlib.quick'
elif [ "$1" = "outbox" ]; then
  need_mod='pmlib.project.outbox'
elif [ "$1" = "approval" ]; then
  need_mod='pmlib.commands.approvals'
elif [ "$1" = "advise" ]; then
  need_mod='pmlib.helpers.advisor'
fi
if [ "$1" = "state" ]; then
  if [ -x "$HOME/.local/share/dudu/venv/bin/python3" ] && "$HOME/.local/share/dudu/venv/bin/python3" -c "import importlib.util, sys; sys.exit(0 if (importlib.util.find_spec('pmlib.__main__') and importlib.util.find_spec('pmlib.helpers.advisor')) else 1)" >/dev/null 2>&1; then
    exec "$HOME/.local/share/dudu/venv/bin/python3" -m pmlib "$@"
  fi
  if command -v python3 >/dev/null 2>&1 && python3 -c "import importlib.util, sys; sys.exit(0 if (importlib.util.find_spec('pmlib.__main__') and importlib.util.find_spec('pmlib.helpers.advisor')) else 1)" >/dev/null 2>&1; then
    exec python3 -m pmlib "$@"
  fi
  for f in "$HOME/.claude/skills/pm/scripts/pm.py" "$HOME/.codex/skills/pm/scripts/pm.py" "$HOME/.config/herdr-app/mods/pm-dash/skill/scripts/pm.py" "$HOME/.pi/agent/skills/pm/scripts/pm.py"; do
    if [ -f "$f" ] && [ -f "$(dirname "$f")/pmlib/helpers/advisor.py" ]; then
      exec python3 "$f" "$@"
    fi
  done
fi
if [ -x "$HOME/.local/share/dudu/venv/bin/python3" ] && "$HOME/.local/share/dudu/venv/bin/python3" -c "import importlib.util, sys; sys.exit(0 if (importlib.util.find_spec('pmlib.__main__') and importlib.util.find_spec(sys.argv[1])) else 1)" "$need_mod" >/dev/null 2>&1; then
  exec "$HOME/.local/share/dudu/venv/bin/python3" -m pmlib "$@"
fi
if command -v python3 >/dev/null 2>&1 && python3 -c "import importlib.util, sys; sys.exit(0 if (importlib.util.find_spec('pmlib.__main__') and importlib.util.find_spec(sys.argv[1])) else 1)" "$need_mod" >/dev/null 2>&1; then
  exec python3 -m pmlib "$@"
fi
for f in "$HOME/.claude/skills/pm/scripts/pm.py" "$HOME/.codex/skills/pm/scripts/pm.py" "$HOME/.config/herdr-app/mods/pm-dash/skill/scripts/pm.py" "$HOME/.pi/agent/skills/pm/scripts/pm.py"; do
  if [ -f "$f" ]; then
    exec python3 "$f" "$@"
  fi
done
echo "pmlib or pm.py not found on remote machine" >&2
exit 127"#;

pub fn build_hc_ls_args(all: bool) -> Vec<String> {
    let mut args = vec!["ls".to_string(), "--json".to_string()];
    if all {
        args.push("--all".to_string());
    }
    args
}

pub fn build_hc_read_args(terminal: &str, lines: Option<u32>) -> Vec<String> {
    let mut args = vec!["read".to_string(), "--json".to_string()];
    if let Some(n) = lines {
        args.push("--lines".to_string());
        args.push(n.to_string());
    }
    args.push(terminal.to_string());
    args
}

pub fn build_hc_send_args(terminal: &str, text: &str, force: bool, wait: bool) -> Vec<String> {
    let mut args = vec!["send".to_string(), "--json".to_string()];
    if force {
        args.push("--force".to_string());
    }
    if wait {
        args.push("--wait".to_string());
    }
    args.push("--".to_string());
    args.push(terminal.to_string());
    args.push(text.to_string());
    args
}

pub fn build_hc_keys_args(terminal: &str, keys: &[String]) -> Vec<String> {
    let mut args = vec![
        "keys".to_string(),
        "--json".to_string(),
        "--".to_string(),
        terminal.to_string(),
    ];
    args.extend(keys.iter().cloned());
    args
}

pub const WORKBENCH_SHELL_LABEL_KEY: &str = "dudu_workbench_shell";
pub const WORKBENCH_SHELL_LABEL_VAL: &str = "1";
pub const WORKBENCH_PROJECT_LABEL_KEY: &str = "dudu_project";
pub const WORKBENCH_QUICK_LABEL_KEY: &str = "dudu_quick";

pub fn build_hc_spawn_workbench_shell_args(
    cwd: Option<&str>,
    machine: Option<&str>,
    project: Option<&str>,
) -> Result<Vec<String>, String> {
    build_hc_spawn_workbench_shell_args_for_scope(cwd, machine, project, None)
}

pub fn build_hc_spawn_workbench_shell_args_for_scope(
    cwd: Option<&str>,
    machine: Option<&str>,
    project: Option<&str>,
    quick_id: Option<&str>,
) -> Result<Vec<String>, String> {
    let mut args = vec![
        "run".to_string(),
        "--bg".to_string(),
        "--json".to_string(),
        "--no-parent".to_string(),
        "--no-notify".to_string(),
        "--rm".to_string(),
    ];

    if let Some(m) = machine.map(str::trim).filter(|s| !s.is_empty()) {
        if m.starts_with('-')
            || m.len() > 255
            || m.chars().any(char::is_whitespace)
            || m.chars().any(char::is_control)
        {
            return Err("Invalid machine name".to_string());
        }
        args.push("--on".to_string());
        args.push(m.to_string());
    }

    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        if dir.len() > 4096 || dir.chars().any(char::is_control) {
            return Err("Invalid working directory".to_string());
        }
        args.push("--cwd".to_string());
        args.push(dir.to_string());
    }

    args.push("--label".to_string());
    args.push(format!("{}={}", WORKBENCH_SHELL_LABEL_KEY, WORKBENCH_SHELL_LABEL_VAL));

    if let Some(proj) = project.map(str::trim).filter(|s| !s.is_empty()) {
        let clean_proj: String = proj
            .chars()
            .filter(|c| !c.is_control() && !c.is_whitespace() && *c != '=')
            .take(128)
            .collect();
        if !clean_proj.is_empty() {
            args.push("--label".to_string());
            args.push(format!("{}={}", WORKBENCH_PROJECT_LABEL_KEY, clean_proj));
        }
    }

    if let Some(qid) = quick_id.map(str::trim).filter(|s| !s.is_empty()) {
        if !crate::pmlib_bridge::quick::is_safe_quick_id(qid) {
            return Err(format!("Invalid quick session ID: '{qid}'"));
        }
        args.push("--label".to_string());
        args.push(format!("{}={}", WORKBENCH_QUICK_LABEL_KEY, qid));
    }

    Ok(args)
}

pub fn build_hc_get_args(terminal: &str) -> Vec<String> {
    vec!["get".to_string(), "--json".to_string(), terminal.to_string()]
}

pub fn build_hc_kill_args(terminal: &str) -> Vec<String> {
    vec!["kill".to_string(), "--json".to_string(), terminal.to_string()]
}

pub fn build_hc_rm_args(terminal: &str) -> Vec<String> {
    vec!["rm".to_string(), "--json".to_string(), terminal.to_string()]
}

pub fn is_workbench_shell_terminal(term: &HcTerminal) -> bool {
    let tagged = term
        .labels
        .get(WORKBENCH_SHELL_LABEL_KEY)
        .map(|v| v.trim() == WORKBENCH_SHELL_LABEL_VAL)
        .unwrap_or(false);
    let has_conversation_label = term
        .labels
        .get("pm")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
        || term
            .labels
            .get("task")
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false)
        || term
            .labels
            .get("quick")
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false);
    tagged && !has_conversation_label
}

pub fn check_workbench_shell_ownership(
    term: &HcTerminal,
    expected_project: Option<&str>,
) -> Result<(), String> {
    check_workbench_shell_ownership_for_scope(term, expected_project, None)
}

pub fn check_workbench_shell_ownership_for_scope(
    term: &HcTerminal,
    expected_project: Option<&str>,
    expected_quick_id: Option<&str>,
) -> Result<(), String> {
    if !is_workbench_shell_terminal(term) {
        return Err("access denied: terminal is not a dedicated workbench shell".to_string());
    }
    let actual_quick = term
        .labels
        .get(WORKBENCH_QUICK_LABEL_KEY)
        .map(|v| v.trim())
        .unwrap_or("");
    let expected_quick = expected_quick_id.map(str::trim).filter(|s| !s.is_empty());
    match (expected_quick, actual_quick.is_empty()) {
        (Some(qid), false) if actual_quick == qid => {}
        (Some(qid), _) => {
            return Err(format!(
                "access denied: workbench shell belongs to quick '{}', expected '{}'",
                actual_quick, qid
            ));
        }
        (None, false) => {
            return Err(format!(
                "access denied: workbench shell belongs to quick '{}', caller must specify matching quickId",
                actual_quick
            ));
        }
        (None, true) => {}
    }

    let actual = term
        .labels
        .get(WORKBENCH_PROJECT_LABEL_KEY)
        .map(|v| v.trim())
        .unwrap_or("");
    let expected = expected_project.map(str::trim).filter(|s| !s.is_empty());
    match (expected, actual.is_empty()) {
        (Some(proj), false) if actual.eq_ignore_ascii_case(proj) => Ok(()),
        (Some(proj), _) => Err(format!(
            "access denied: workbench shell belongs to project '{}', expected '{}'",
            actual, proj
        )),
        (None, false) => Err(format!(
            "access denied: workbench shell belongs to project '{}', caller must specify matching project",
            actual
        )),
        (None, true) => Ok(()),
    }
}

pub fn build_hc_interrupt_args(terminal: &str) -> Vec<String> {
    vec![
        "interrupt".to_string(),
        "--json".to_string(),
        terminal.to_string(),
    ]
}

pub fn build_hc_put_args(terminal: &str, local_path: &str) -> Vec<String> {
    vec![
        "put".to_string(),
        "--json".to_string(),
        "--".to_string(),
        terminal.to_string(),
        local_path.to_string(),
    ]
}

pub fn build_hc_label_args(terminal: &str, labels: &[String]) -> Vec<String> {
    let mut args = vec![
        "label".to_string(),
        "--json".to_string(),
        "--".to_string(),
        terminal.to_string(),
    ];
    args.extend(labels.iter().cloned());
    args
}

pub fn build_remote_set_space_args(
    slug: &str,
    bare_space_id: &str,
    display_name: &str,
) -> Vec<String> {
    let mut args = vec![
        "project".to_string(),
        "set-space".to_string(),
        slug.trim().to_string(),
        bare_space_id.trim().to_string(),
    ];
    let clean_name = display_name.trim();
    if !clean_name.is_empty() {
        args.push("--space-name".to_string());
        args.push(clean_name.to_string());
    }
    args
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AttachRemoteSpaceResult {
    pub ok: bool,
    pub space_id: String,
    pub qualified_space_id: String,
    pub tab_id: String,
    pub terminal: String,
    pub space_renamed: bool,
    pub tab_renamed: bool,
    pub set_space_ok: bool,
}

fn generate_random_hex32() -> String {
    let mut bytes = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{:02x}", b);
    }
    out
}

fn strip_machine_prefix_bare(machine: &str, raw: &str) -> String {
    let clean = raw.trim();
    let m = machine.trim().trim_matches('/');
    if m.is_empty() {
        return clean.to_string();
    }
    let prefix = format!("{}/", m);
    let mut cur = clean;
    while let Some(rest) = cur.strip_prefix(&prefix) {
        if rest.is_empty() {
            break;
        }
        cur = rest;
    }
    cur.to_string()
}

fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| (m.permissions().mode() & 0o111) != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn resolve_herdr_app_bin(env: &ResolvedEnv) -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("HERDR_APP_BIN") {
        let p = PathBuf::from(explicit.trim());
        if !explicit.trim().is_empty() && is_executable_file(&p) {
            return Some(p);
        }
    }
    for dir in std::env::split_paths(&env.path) {
        let cand = dir.join("herdr-app");
        if is_executable_file(&cand) {
            return Some(cand);
        }
    }
    let fallbacks = [
        env.home_dir.join(".local/bin/herdr-app"),
        PathBuf::from("/Applications/Herdr.app/Contents/MacOS/herdr-app"),
        env.home_dir
            .join("Applications/Herdr.app/Contents/MacOS/herdr-app"),
    ];
    for cand in fallbacks {
        if is_executable_file(&cand) {
            return Some(cand);
        }
    }
    None
}

async fn run_herdr_app_cli(
    bin: &Path,
    env: &ResolvedEnv,
    args: &[&str],
    timeout_secs: u64,
) -> Result<CommandResult, String> {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .env("PATH", &env.path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    crate::shell_env::hide_console_window(&mut cmd);

    let out = tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
        .await
        .map_err(|_| format!("herdr-app {:?} timed out after {}s", args.first(), timeout_secs))?
        .map_err(|e| format!("failed to spawn herdr-app: {}", e))?;

    Ok(CommandResult {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

pub fn posix_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

pub(crate) fn strip_hc_prefix(raw: &str) -> &str {
    let trimmed = raw.trim();
    if trimmed.len() >= 3 && trimmed[..3].eq_ignore_ascii_case("hc:") {
        trimmed[3..].trim()
    } else {
        trimmed
    }
}

/// Qualify a terminal target for `hc` commands without ever double-prefixing `<machine>/<machine>/<term>`.
pub fn qualify_hc_terminal(machine: Option<&str>, terminal: &str) -> String {
    let trimmed_term = strip_hc_prefix(terminal);
    if trimmed_term.is_empty() {
        return String::new();
    }

    if let Some(m_raw) = machine.map(str::trim).filter(|s| !s.is_empty()) {
        let m = m_raw.trim_matches('/');
        if !m.is_empty() {
            let prefix = format!("{}/", m);
            let mut bare = trimmed_term;
            while let Some(rest) = bare.strip_prefix(&prefix) {
                bare = rest;
            }
            if bare.is_empty() {
                return trimmed_term.to_string();
            }
            if bare.contains('/') {
                return bare.to_string();
            }
            return format!("{}/{}", m, bare);
        }
    }

    // Also collapse accidental duplicate prefix when machine=None (e.g. "vps/vps/t7" -> "vps/t7")
    let parts: Vec<&str> = trimmed_term.split('/').collect();
    if parts.len() >= 3 && !parts[0].is_empty() && parts[0] == parts[1] {
        return format!("{}/{}", parts[0], parts[2..].join("/"));
    }

    trimmed_term.to_string()
}

/// Build a remote POSIX shell script that defines `run_pm()` from `REMOTE_PM_SH` and invokes it
/// with every argument in `pm_argv` strictly POSIX single-quoted (`'...'` escaping embedded `'`).
pub fn build_remote_pm_shell_script(pm_argv: &[String]) -> String {
    let quoted_args: Vec<String> = pm_argv.iter().map(|a| posix_single_quote(a)).collect();
    let invocation = if quoted_args.is_empty() {
        "run_pm".to_string()
    } else {
        format!("run_pm {}", quoted_args.join(" "))
    };
    format!("run_pm() {{\n{}\n}}\n{}", REMOTE_PM_SH, invocation)
}

/// Normalize either a full `terminal.list` JSON-RPC result, a compact `hc ls --json` CLI output,
/// or a bare array fallback into `HcListPayload`.
pub fn parse_hc_list_payload(raw: &str) -> Result<HcListPayload, String> {
    let val: Value =
        serde_json::from_str(raw.trim()).map_err(|e| format!("invalid hc JSON: {}", e))?;
    parse_hc_list_value(val)
}

pub fn parse_hc_list_value(val: Value) -> Result<HcListPayload, String> {
    match val {
        Value::Array(items) => {
            let mut terminals = Vec::with_capacity(items.len());
            for item in items {
                terminals.push(normalize_terminal_value(item)?);
            }
            Ok(HcListPayload {
                terminals,
                machines: Vec::new(),
                hidden_finished: None,
            })
        }
        Value::Object(mut map) => {
            let hidden_finished = map
                .remove("hidden_finished")
                .and_then(|v| v.as_u64());
            let raw_terminals = map
                .remove("terminals")
                .and_then(|v| match v {
                    Value::Array(arr) => Some(arr),
                    _ => None,
                })
                .unwrap_or_default();
            let raw_machines = map
                .remove("machines")
                .and_then(|v| match v {
                    Value::Array(arr) => Some(arr),
                    _ => None,
                })
                .unwrap_or_default();

            let mut terminals = Vec::with_capacity(raw_terminals.len());
            for item in raw_terminals {
                terminals.push(normalize_terminal_value(item)?);
            }
            let mut machines = Vec::with_capacity(raw_machines.len());
            for m in raw_machines {
                let parsed: HcMachine = serde_json::from_value(m)
                    .map_err(|e| format!("invalid hc machine entry: {}", e))?;
                machines.push(parsed);
            }
            Ok(HcListPayload {
                terminals,
                machines,
                hidden_finished,
            })
        }
        other => Err(format!("unexpected hc list payload: {}", other)),
    }
}

fn normalize_terminal_value(mut item: Value) -> Result<HcTerminal, String> {
    if let Some(obj) = item.as_object_mut() {
        let where_val = obj
            .get("where")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let agent_val = obj
            .get("agent")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        // `hc ls --json` emits `"status": "done"` (string) instead of `{"state": "done"}`.
        if let Some(status_str) = obj.get("status").and_then(|v| v.as_str()).map(str::to_string) {
            obj.insert("status".to_string(), json!({ "state": status_str }));
        }

        // Guard against `"labels": null` from compact CLI payloads.
        if obj.get("labels").map(Value::is_null).unwrap_or(false) {
            obj.insert("labels".to_string(), json!({}));
        }

        let labels_entry = obj.entry("labels").or_insert_with(|| json!({}));
        if let Some(labels_obj) = labels_entry.as_object_mut() {
            if let Some(w) = where_val {
                labels_obj.entry("where").or_insert(Value::String(w));
            }
            if let Some(a) = agent_val {
                labels_obj.entry("agent").or_insert(Value::String(a));
            }
        }
    }
    serde_json::from_value::<HcTerminal>(item)
        .map_err(|e| format!("invalid hc terminal entry: {}", e))
}

struct HcRpcChild {
    child: RpcChild,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: AtomicU64,
}

/// Warm request-response `hc connect` client (separate from the `events.subscribe` stream,
/// since plain-mode `events.subscribe` turns a connection into notification-only).
pub struct HcRpcManager {
    children: Arc<RpcChildren>,
    inner: Mutex<Option<HcRpcChild>>,
}

impl HcRpcManager {
    pub fn new() -> Self {
        Self::with_children(Arc::default())
    }

    pub(crate) fn with_children(children: Arc<RpcChildren>) -> Self {
        Self {
            children,
            inner: Mutex::new(None),
        }
    }

    pub async fn shutdown(&self) {
        let mut guard = self.inner.lock().await;
        if let Some(proc) = guard.take() {
            let _ = proc.child.kill().await;
        }
    }

    async fn spawn_rpc_child(&self, hc_bin: &Path, path_env: &str) -> Result<HcRpcChild, String> {
        let mut cmd = Command::new(hc_bin);
        cmd.arg("connect")
            .env("PATH", path_env)
            .env_remove("HC_TERMINAL_ID")
            .env_remove("HERDR_PANE_ID");
        crate::shell_env::hide_console_window(&mut cmd);

        let (child, mut stdin, stdout) = self.children.spawn(&mut cmd)
            .map_err(|e| format!("failed to spawn hc connect: {e}"))?;
        let mut reader = BufReader::new(stdout);

        let hello = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "hello",
            "params": { "generation": 1, "framed": false }
        });
        let mut hello_line = serde_json::to_string(&hello).unwrap();
        hello_line.push('\n');
        stdin
            .write_all(hello_line.as_bytes())
            .await
            .map_err(|e| format!("hc hello write failed: {}", e))?;
        stdin
            .flush()
            .await
            .map_err(|e| format!("hc hello flush failed: {}", e))?;

        let mut resp_line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(4), reader.read_line(&mut resp_line))
            .await
            .map_err(|_| "hc hello timed out".to_string())?
            .map_err(|e| format!("hc hello read failed: {}", e))?;
        if n == 0 {
            return Err("hc connect closed during hello".to_string());
        }

        Ok(HcRpcChild {
            child,
            stdin,
            stdout: reader,
            next_id: AtomicU64::new(2),
        })
    }

    pub async fn call(
        &self,
        hc_bin: &Path,
        path_env: &str,
        method: &str,
        params: Value,
        timeout_dur: Duration,
    ) -> Result<Value, String> {
        let mut guard = self.inner.lock().await;

        if let Some(proc) = guard.as_mut() {
            if let Ok(Some(_)) = proc.child.try_wait() {
                *guard = None;
            }
        }
        if guard.is_none() {
            *guard = Some(self.spawn_rpc_child(hc_bin, path_env).await?);
        }

        let proc = guard.as_mut().unwrap();
        let req_id = proc.next_id.fetch_add(1, Ordering::Relaxed);
        let req = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": method,
            "params": params,
        });
        let mut req_line = serde_json::to_string(&req).unwrap();
        req_line.push('\n');

        let io_res = tokio::time::timeout(timeout_dur, async {
            proc.stdin
                .write_all(req_line.as_bytes())
                .await
                .map_err(|e| format!("hc rpc write error: {}", e))?;
            proc.stdin
                .flush()
                .await
                .map_err(|e| format!("hc rpc flush error: {}", e))?;

            loop {
                let mut line = String::new();
                let n = proc
                    .stdout
                    .read_line(&mut line)
                    .await
                    .map_err(|e| format!("hc rpc read error: {}", e))?;
                if n == 0 {
                    return Err("hc rpc EOF".to_string());
                }
                let parsed: Value = match serde_json::from_str(line.trim()) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                if parsed.get("id").and_then(|v| v.as_u64()) == Some(req_id) {
                    if let Some(err) = parsed.get("error") {
                        let msg = err
                            .get("message")
                            .and_then(|m| m.as_str())
                            .unwrap_or("hc rpc error");
                        return Err(format!("{}: {}", msg, err));
                    }
                    return Ok(parsed.get("result").cloned().unwrap_or(Value::Null));
                }
            }
        })
        .await;

        match io_res {
            Ok(Ok(val)) => Ok(val),
            Ok(Err(e)) => {
                // Reset broken connection on transport EOF/write errors
                if e.contains("EOF") || e.contains("write error") || e.contains("read error") {
                    if let Some(dead) = guard.take() {
                        let _ = dead.child.kill().await;
                    }
                }
                Err(e)
            }
            Err(_) => {
                if let Some(hung) = guard.take() {
                    let _ = hung.child.kill().await;
                }
                Err(format!("hc rpc {} timed out", method))
            }
        }
    }
}

pub async fn run_hc_cli(
    env: &ResolvedEnv,
    args: &[String],
    strip_terminal_env: bool,
    timeout_secs: u64,
) -> Result<CommandResult, String> {
    let hc_bin = env
        .hc_path
        .as_ref()
        .ok_or_else(|| "hc CLI is not installed or not found on PATH".to_string())?;

    let mut cmd = Command::new(hc_bin);
    cmd.args(args)
        .env("PATH", &env.path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    crate::shell_env::hide_console_window(&mut cmd);

    if strip_terminal_env {
        cmd.env_remove("HC_TERMINAL_ID")
            .env_remove("HERDR_PANE_ID");
    }

    let out = tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
        .await
        .map_err(|_| format!("hc {} timed out after {}s", args.first().map(|s| s.as_str()).unwrap_or(""), timeout_secs))?
        .map_err(|e| format!("failed to execute hc: {}", e))?;

    Ok(CommandResult {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

pub async fn run_hc_cli_with_stdin(
    env: &ResolvedEnv,
    args: &[String],
    stdin_bytes: &[u8],
    strip_terminal_env: bool,
    timeout_secs: u64,
) -> Result<CommandResult, String> {
    let hc_bin = env
        .hc_path
        .as_ref()
        .ok_or_else(|| "hc CLI is not installed or not found on PATH".to_string())?;

    let mut cmd = Command::new(hc_bin);
    cmd.args(args)
        .env("PATH", &env.path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    crate::shell_env::hide_console_window(&mut cmd);

    if strip_terminal_env {
        cmd.env_remove("HC_TERMINAL_ID")
            .env_remove("HERDR_PANE_ID");
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn hc: {}", e))?;

    if let Some(mut stdin) = child.stdin.take() {
        let payload = stdin_bytes.to_vec();
        tokio::time::timeout(Duration::from_secs(timeout_secs), async {
            stdin.write_all(&payload).await?;
            stdin.shutdown().await
        })
        .await
        .map_err(|_| {
            format!(
                "hc {} stdin write timed out after {}s",
                args.first().map(|s| s.as_str()).unwrap_or(""),
                timeout_secs
            )
        })?
        .map_err(|e| format!("failed writing stdin to hc: {}", e))?;
    }

    let out = tokio::time::timeout(Duration::from_secs(timeout_secs), child.wait_with_output())
        .await
        .map_err(|_| {
            format!(
                "hc {} timed out after {}s",
                args.first().map(|s| s.as_str()).unwrap_or(""),
                timeout_secs
            )
        })?
        .map_err(|e| format!("failed waiting for hc: {}", e))?;

    Ok(CommandResult {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

pub async fn run_hc_remote_exec(
    env: &ResolvedEnv,
    machine: &str,
    cwd: Option<&str>,
    remote_argv: &[String],
    timeout_secs: u64,
) -> Result<CommandResult, String> {
    let mut args = vec![
        "exec".to_string(),
        "--on".to_string(),
        machine.to_string(),
        "--timeout".to_string(),
        timeout_secs.min(600).to_string(),
    ];
    if let Some(dir) = cwd {
        if !dir.trim().is_empty() {
            args.push("--cwd".to_string());
            args.push(dir.to_string());
        }
    }
    args.push("--".to_string());
    args.extend(remote_argv.iter().cloned());

    run_hc_cli(env, &args, true, timeout_secs + 5).await
}

/// Spawn the resilient background `hc connect` event stream (`hello` + `events.subscribe`)
/// that publishes `GatewayEvent::HcEvent` onto `HostCore::event_bus` and reconnects with 1s -> 5s exponential backoff.
pub fn spawn_hc_event_stream(core: Arc<HostCore>, mut shutdown_rx: watch::Receiver<bool>) {
    spawn_bg(async move {
        let mut backoff_ms: u64 = 1000;

        loop {
            if *shutdown_rx.borrow() {
                break;
            }

            let env = core.get_env().await;

            let Some(hc_bin) = env.hc_path.clone() else {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(4)) => continue,
                    _ = shutdown_rx.changed() => break,
                }
            };

            let mut cmd = Command::new(&hc_bin);
            cmd.arg("connect")
                .env("PATH", &env.path)
                .env_remove("HC_TERMINAL_ID")
                .env_remove("HERDR_PANE_ID");
            crate::shell_env::hide_console_window(&mut cmd);

            let (child, mut stdin, stdout) = match core.rpc_children.spawn(&mut cmd) {
                Ok(process) => process,
                Err(_) => {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {
                            backoff_ms = (backoff_ms * 2).min(5000);
                            continue;
                        }
                        _ = shutdown_rx.changed() => break,
                    }
                }
            };

            let handshake = concat!(
                r#"{"jsonrpc":"2.0","id":1,"method":"hello","params":{"generation":1,"framed":false}}"#,
                "\n",
                r#"{"jsonrpc":"2.0","id":2,"method":"events.subscribe","params":{}}"#,
                "\n"
            );

            if stdin.write_all(handshake.as_bytes()).await.is_err() || stdin.flush().await.is_err()
            {
                let _ = child.kill().await;
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {
                        backoff_ms = (backoff_ms * 2).min(5000);
                        continue;
                    }
                    _ = shutdown_rx.changed() => break,
                }
            }

            let mut lines = BufReader::new(stdout).lines();

            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        let _ = child.kill().await;
                        return;
                    }
                    line_res = lines.next_line() => {
                        match line_res {
                            Ok(Some(line)) => {
                                let trimmed = line.trim();
                                if trimmed.is_empty() {
                                    continue;
                                }
                                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                                    continue;
                                };

                                // Initial subscribe snapshot response (id == 2)
                                if msg.get("id").and_then(|v| v.as_u64()) == Some(2) {
                                    if let Some(result) = msg.get("result") {
                                        backoff_ms = 1000;
                                        core.event_bus.publish(GatewayEvent::HcEvent(json!({
                                            "method": "snapshot",
                                            "params": result,
                                        })));
                                    }
                                    continue;
                                }

                                // Live JSON-RPC notifications ("event", "missed", etc.)
                                if let Some(method) = msg.get("method").and_then(|m| m.as_str()) {
                                    if method == "heartbeat" {
                                        continue;
                                    }
                                    if method == "event" || method == "missed" {
                                        let payload = json!({
                                            "method": method,
                                            "params": msg.get("params").cloned().unwrap_or(Value::Null),
                                        });
                                        core.event_bus.publish(GatewayEvent::HcEvent(payload));
                                    } else {
                                        core.event_bus.publish(GatewayEvent::HcEvent(msg));
                                    }
                                }
                            }
                            Ok(None) | Err(_) => {
                                let _ = child.kill().await;
                                break;
                            }
                        }
                    }
                }
            }

            if *shutdown_rx.borrow() {
                break;
            }

            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {
                    backoff_ms = (backoff_ms * 2).min(5000);
                }
                _ = shutdown_rx.changed() => break,
            }
        }
    });
}

pub(crate) fn write_atomic_json(target: &Path, value: &impl Serialize) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create {}: {}", parent.display(), e))?;
    }
    let tmp_name = format!(
        ".{}.{}.{}.tmp",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("cache.json"),
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    let tmp_path = target.with_file_name(tmp_name);
    let serialized =
        serde_json::to_vec_pretty(value).map_err(|e| format!("serialize error: {}", e))?;
    std::fs::write(&tmp_path, serialized)
        .map_err(|e| format!("failed writing {}: {}", tmp_path.display(), e))?;
    crate::pmlib_bridge::quick::replace_file_atomic(&tmp_path, target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        format!("failed renaming to {}: {}", target.display(), e)
    })
}

pub async fn hc_terminals_core(
    core: &HostCore,
    all: Option<bool>,
) -> Result<HcListPayload, String> {
    core.until_shutdown(list_terminals(core, all)).await
}

async fn list_terminals(core: &HostCore, all: Option<bool>) -> Result<HcListPayload, String> {
    let env = core.get_env().await;
    let include_all = all.unwrap_or(false);

    if let Some(hc_bin) = env.hc_path.as_deref() {
        // Primary: `terminal.list` over warm `hc connect` RPC returns full Terminal & MachineView schemas.
        if let Ok(val) = core
            .hc_rpc
            .call(
                hc_bin,
                &env.path,
                "terminal.list",
                json!({ "all": include_all }),
                Duration::from_secs(6),
            )
            .await
        {
            if let Ok(payload) = parse_hc_list_value(val) {
                return Ok(payload);
            }
        }
    }

    // Fallback: `hc ls --json [--all]`
    let args = build_hc_ls_args(include_all);
    let res = run_hc_cli(&env, &args, false, 10).await?;
    if res.code != 0 {
        return Err(if res.stderr.trim().is_empty() {
            format!("hc ls exited with code {}", res.code)
        } else {
            res.stderr.trim().to_string()
        });
    }
    parse_hc_list_payload(&res.stdout)
}

pub async fn hc_read_core(
    core: &HostCore,
    terminal: String,
    lines: Option<u32>,
) -> Result<HcReadResult, String> {
    let clean_term = normalize_hc_terminal_arg(&terminal);
    if clean_term.is_empty() {
        return Err("hc_read requires a non-empty terminal address".to_string());
    }
    let env = core.get_env().await;
    let args = build_hc_read_args(&clean_term, lines);
    let res = run_hc_cli(&env, &args, false, 15).await?;
    if res.code != 0 {
        return Err(if res.stderr.trim().is_empty() {
            format!("hc read failed (code {})", res.code)
        } else {
            res.stderr.trim().to_string()
        });
    }
    serde_json::from_str::<HcReadResult>(res.stdout.trim())
        .map_err(|e| format!("failed to parse hc read JSON: {}", e))
}

fn normalize_hc_terminal_arg(raw: &str) -> String {
    let stripped = strip_hc_prefix(raw);
    qualify_hc_terminal(None, stripped)
}

pub async fn hc_send_core(
    core: &HostCore,
    terminal: String,
    text: String,
    force: Option<bool>,
    wait: Option<bool>,
) -> Result<CommandResult, String> {
    let clean_term = normalize_hc_terminal_arg(&terminal);
    if clean_term.is_empty() {
        return Err("hc_send requires a non-empty terminal address".to_string());
    }
    let env = core.get_env().await;
    let is_wait = wait.unwrap_or(false);
    let args = build_hc_send_args(&clean_term, &text, force.unwrap_or(false), is_wait);
    let timeout_secs = if is_wait { 195 } else { 30 };
    // Explicitly strip HC_TERMINAL_ID and HERDR_PANE_ID so PM hooks record message as `user`!
    run_hc_cli(&env, &args, true, timeout_secs).await
}

pub async fn hc_keys_core(
    core: &HostCore,
    terminal: String,
    keys: Vec<String>,
) -> Result<CommandResult, String> {
    let clean_term = normalize_hc_terminal_arg(&terminal);
    if clean_term.is_empty() {
        return Err("hc_keys requires a non-empty terminal address".to_string());
    }
    if keys.is_empty() {
        return Err("hc_keys requires at least one key".to_string());
    }
    let env = core.get_env().await;
    let args = build_hc_keys_args(&clean_term, &keys);
    run_hc_cli(&env, &args, true, 15).await
}

pub async fn hc_interrupt_core(core: &HostCore, terminal: String) -> Result<CommandResult, String> {
    let env = core.get_env().await;
    let args = build_hc_interrupt_args(&terminal);
    run_hc_cli(&env, &args, true, 20).await
}

pub async fn hc_spawn_workbench_shell_core(
    core: &HostCore,
    cwd: Option<String>,
    machine: Option<String>,
    project: Option<String>,
) -> Result<HcTerminal, String> {
    hc_spawn_workbench_shell_for_scope_core(core, cwd, machine, project, None).await
}

pub async fn hc_spawn_workbench_shell_for_scope_core(
    core: &HostCore,
    cwd: Option<String>,
    machine: Option<String>,
    project: Option<String>,
    quick_id: Option<String>,
) -> Result<HcTerminal, String> {
    let env = core.get_env().await;
    let clean_machine = machine
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let clean_quick_id = quick_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let resolved_cwd = match cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            if clean_machine.is_none() {
                let expanded = crate::shell_env::expand_tilde(raw, &env.home_dir);
                if !expanded.is_dir() {
                    return Err(format!(
                        "Project directory does not exist: {}",
                        expanded.display()
                    ));
                }
                Some(expanded.to_string_lossy().into_owned())
            } else {
                Some(raw.to_string())
            }
        }
        None => {
            if let (None, Some(ref qid)) = (&clean_machine, &clean_quick_id) {
                let sandbox =
                    crate::pmlib_bridge::quick::resolve_quick_sandbox_dir(&env.ledger_home, qid)?;
                Some(sandbox.to_string_lossy().into_owned())
            } else {
                None
            }
        }
    };

    let args = build_hc_spawn_workbench_shell_args_for_scope(
        resolved_cwd.as_deref(),
        clean_machine.as_deref(),
        project.as_deref(),
        clean_quick_id.as_deref(),
    )?;
    let res = run_hc_cli(&env, &args, true, 20).await?;
    if res.code != 0 {
        let detail = if !res.stderr.trim().is_empty() {
            res.stderr.trim().to_string()
        } else if !res.stdout.trim().is_empty() {
            res.stdout.trim().to_string()
        } else {
            format!("hc run exited with code {}", res.code)
        };
        return Err(detail);
    }

    let val: Value = serde_json::from_str(res.stdout.trim())
        .map_err(|e| format!("failed to parse hc run JSON: {}", e))?;
    let mut term = normalize_terminal_value(val)?;
    if let Some(ref m) = clean_machine {
        term.address = qualify_hc_terminal(Some(m.as_str()), &term.address);
    }
    Ok(term)
}

pub async fn hc_verify_workbench_shell_core(
    core: &HostCore,
    terminal: String,
    project: Option<String>,
) -> Result<HcTerminal, String> {
    hc_verify_workbench_shell_for_scope_core(core, terminal, project, None).await
}

pub async fn hc_verify_workbench_shell_for_scope_core(
    core: &HostCore,
    terminal: String,
    project: Option<String>,
    quick_id: Option<String>,
) -> Result<HcTerminal, String> {
    let clean_term = normalize_hc_terminal_arg(&terminal);
    if clean_term.is_empty() {
        return Err("hc_verify_workbench_shell requires a non-empty terminal address".to_string());
    }
    let env = core.get_env().await;
    let get_args = build_hc_get_args(&clean_term);
    let get_res = run_hc_cli(&env, &get_args, true, 10).await?;
    if get_res.code != 0 {
        return Err(if get_res.stderr.trim().is_empty() {
            format!("hc get failed (code {})", get_res.code)
        } else {
            get_res.stderr.trim().to_string()
        });
    }
    let val: Value = serde_json::from_str(get_res.stdout.trim())
        .map_err(|e| format!("failed to parse hc get JSON: {}", e))?;
    let term = normalize_terminal_value(val)?;
    check_workbench_shell_ownership_for_scope(&term, project.as_deref(), quick_id.as_deref())?;
    Ok(term)
}

pub async fn hc_close_workbench_shell_core(
    core: &HostCore,
    terminal: String,
    project: Option<String>,
) -> Result<CommandResult, String> {
    hc_close_workbench_shell_for_scope_core(core, terminal, project, None).await
}

pub async fn hc_close_workbench_shell_for_scope_core(
    core: &HostCore,
    terminal: String,
    project: Option<String>,
    quick_id: Option<String>,
) -> Result<CommandResult, String> {
    let clean_term = normalize_hc_terminal_arg(&terminal);
    if clean_term.is_empty() {
        return Err("hc_close_workbench_shell requires a non-empty terminal address".to_string());
    }
    let env = core.get_env().await;

    // Defense-in-depth: verify the target terminal is explicitly a workbench shell and matches scope ownership.
    let get_args = build_hc_get_args(&clean_term);
    let get_res = run_hc_cli(&env, &get_args, true, 10).await?;
    if get_res.code != 0 {
        let combined = format!("{}\n{}", get_res.stderr, get_res.stdout).to_ascii_lowercase();
        if combined.contains("not_found") || combined.contains("not found") || combined.contains("no such") {
            return Ok(CommandResult {
                code: 0,
                stdout: String::new(),
                stderr: String::new(),
            });
        }
        return Err(if get_res.stderr.trim().is_empty() {
            format!("hc get failed (code {})", get_res.code)
        } else {
            get_res.stderr.trim().to_string()
        });
    }

    let val: Value = serde_json::from_str(get_res.stdout.trim())
        .map_err(|e| format!("failed to parse hc get JSON: {}", e))?;
    let term = normalize_terminal_value(val)?;
    check_workbench_shell_ownership_for_scope(&term, project.as_deref(), quick_id.as_deref())?;

    // Detach any active PTY viewer streams attached to this workbench shell before terminating it.
    core.workbench_pty.close_sessions_for_target(&clean_term);

    let mut final_res = CommandResult {
        code: 0,
        stdout: String::new(),
        stderr: String::new(),
    };
    if term.state == "live" {
        let kill_args = build_hc_kill_args(&clean_term);
        final_res = run_hc_cli(&env, &kill_args, true, 15).await?;
    }

    // Best-effort cleanup if the terminal remains in finished state
    let rm_args = build_hc_rm_args(&clean_term);
    let _ = run_hc_cli(&env, &rm_args, true, 10).await;

    Ok(final_res)
}

pub async fn hc_put_core(
    core: &HostCore,
    terminal: String,
    local_path: String,
) -> Result<Value, String> {
    let clean_term = normalize_hc_terminal_arg(&terminal);
    if clean_term.is_empty() {
        return Err("hc_put requires a non-empty terminal address".to_string());
    }
    let trimmed_path = local_path.trim();
    if trimmed_path.is_empty() {
        return Err("hc_put requires a non-empty local file path".to_string());
    }

    let env = core.get_env().await;
    let expanded_path = crate::shell_env::expand_tilde(trimmed_path, &env.home_dir);
    if !expanded_path.is_file() {
        return Err(format!(
            "attachment file does not exist: {}",
            expanded_path.display()
        ));
    }

    let resolved_path = expanded_path.to_string_lossy().into_owned();
    let args = build_hc_put_args(&clean_term, &resolved_path);
    let res = run_hc_cli(&env, &args, true, 60).await?;
    if res.code != 0 {
        let detail = if !res.stderr.trim().is_empty() {
            res.stderr.trim().to_string()
        } else if !res.stdout.trim().is_empty() {
            res.stdout.trim().to_string()
        } else {
            format!("hc put failed with code {}", res.code)
        };
        return Err(detail);
    }
    serde_json::from_str::<Value>(res.stdout.trim())
        .map_err(|e| format!("invalid hc put JSON: {}", e))
}

pub async fn hc_label_core(
    core: &HostCore,
    terminal: String,
    labels: Vec<String>,
) -> Result<CommandResult, String> {
    let clean_term = terminal.trim();
    if clean_term.is_empty() {
        return Err("hc_label requires a non-empty terminal address".to_string());
    }
    let clean_labels: Vec<String> = labels
        .into_iter()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    if clean_labels.is_empty() {
        return Err("hc_label requires at least one key=value label".to_string());
    }
    let env = core.get_env().await;
    let args = build_hc_label_args(clean_term, &clean_labels);
    run_hc_cli(&env, &args, true, 15).await
}

/// Two-stage remote Herdr Space binding matching `mods/pm-dash/projects.js#attachRemoteSpace`:
/// 1) Labels the remote PM terminal `<machine>/<terminal>` with `herdr.space=<bareSpId>` and `herdr.tab=<bareTbId>` via host `hc label`.
/// 2) Best-effort polls `herdr-app ls` on the host and renames the adopted Space to `<displayName>` and Tab to `PM-<displayName>`.
/// 3) Persists `space_id` & `space_name` on the remote project registration via `pm.py project set-space`.
pub async fn hc_attach_remote_space_core(
    core: &HostCore,
    machine: String,
    terminal: String,
    display_name: String,
    slug: Option<String>,
    reuse_space_id: Option<String>,
) -> Result<AttachRemoteSpaceResult, String> {
    let clean_machine = machine.trim().trim_matches('/').to_string();
    let clean_terminal = terminal.trim().to_string();
    if clean_machine.is_empty() {
        return Err("hc_attach_remote_space requires a non-empty machine name".to_string());
    }
    if clean_terminal.is_empty() {
        return Err("hc_attach_remote_space requires a non-empty terminal address".to_string());
    }

    let clean_display = display_name.trim().to_string();
    let clean_slug = slug
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let reuse_bare = reuse_space_id
        .as_deref()
        .map(|s| strip_machine_prefix_bare(&clean_machine, s))
        .filter(|s| !s.is_empty());

    let reusing = reuse_bare.is_some();
    let bare_space_id = reuse_bare.unwrap_or_else(|| format!("sp{}", generate_random_hex32()));
    let bare_tab_id = format!("tb{}", generate_random_hex32());

    let q_term = qualify_hc_terminal(Some(&clean_machine), &clean_terminal);
    let q_space_id = format!("{}/{}", clean_machine, bare_space_id);
    let q_tab_id = format!("{}/{}", clean_machine, bare_tab_id);

    let env = core.get_env().await;

    // Step 1: Tag remote terminal with herdr.space & herdr.tab labels on host hc.
    let labels = vec![
        format!("herdr.space={}", bare_space_id),
        format!("herdr.tab={}", bare_tab_id),
    ];
    let label_args = build_hc_label_args(&q_term, &labels);
    let label_res = run_hc_cli(&env, &label_args, true, 10).await?;
    if label_res.code != 0 {
        let detail = if !label_res.stderr.trim().is_empty() {
            label_res.stderr.trim().to_string()
        } else if !label_res.stdout.trim().is_empty() {
            label_res.stdout.trim().to_string()
        } else {
            format!("hc label exited with code {}", label_res.code)
        };
        return Err(detail);
    }

    let (space_renamed, tab_renamed) =
        rename_remote_space_tab(&env, &q_space_id, &q_tab_id, &clean_display, reusing).await;

    // Step 3: Persist space_id & space_name in the remote project's registration (`pms/<slug>.json`).
    let mut set_space_ok = false;
    if let Some(ref slug_str) = clean_slug {
        let set_args = build_remote_set_space_args(slug_str, &bare_space_id, &clean_display);
        if let Ok(r) =
            crate::pmlib_bridge::pm_exec_cli_core(core, set_args, Some(clean_machine.clone()), None)
                .await
        {
            set_space_ok = r.code == 0;
        }
    }

    Ok(AttachRemoteSpaceResult {
        ok: true,
        space_id: bare_space_id,
        qualified_space_id: q_space_id,
        tab_id: bare_tab_id,
        terminal: q_term,
        space_renamed,
        tab_renamed,
        set_space_ok,
    })
}

pub(crate) async fn rename_remote_space_tab(
    env: &ResolvedEnv,
    q_space_id: &str,
    q_tab_id: &str,
    clean_display: &str,
    reusing: bool,
) -> (bool, bool) {
    // Step 2: Best-effort rename Space & PM Tab in running Herdr desktop app on the host.
    let mut space_renamed = false;
    let mut tab_renamed = false;
    if let Some(app_bin) = resolve_herdr_app_bin(env) {
        let mut matched_space: Option<Value> = None;
        for attempt in 0..16 {
            if let Ok(ls_out) = run_herdr_app_cli(&app_bin, env, &["ls"], 5).await {
                if ls_out.code == 0 {
                    if let Ok(parsed) = serde_json::from_str::<Value>(ls_out.stdout.trim()) {
                        if let Some(spaces) = parsed.get("spaces").and_then(|s| s.as_array()) {
                            if let Some(hit) = spaces.iter().find(|sp| {
                                sp.get("id").and_then(|v| v.as_str()) == Some(q_space_id)
                            }) {
                                matched_space = Some(hit.clone());
                                break;
                            }
                        }
                    }
                } else if attempt == 0 {
                    // herdr-app binary exists, but desktop app is not running — avoid pointless polling.
                    break;
                }
            } else if attempt == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }

        if let Some(ref sp) = matched_space {
            if !reusing && !clean_display.is_empty() {
                let payload = json!({ "id": q_space_id, "name": clean_display }).to_string();
                if let Ok(r) =
                    run_herdr_app_cli(&app_bin, env, &["do", "space.rename", &payload], 8).await
                {
                    space_renamed = r.code == 0;
                }
            }
            if !clean_display.is_empty() {
                let tabs = sp.get("tabs").and_then(|t| t.as_array());
                let matched_tab_id = tabs.and_then(|arr| {
                    arr.iter()
                        .find(|tb| tb.get("id").and_then(|v| v.as_str()) == Some(q_tab_id))
                        .or_else(|| arr.last())
                        .and_then(|tb| tb.get("id").and_then(|v| v.as_str()))
                        .map(str::to_string)
                });
                if let Some(tid) = matched_tab_id {
                    let tab_name = format!("PM-{}", clean_display);
                    let payload = json!({ "id": tid, "name": tab_name }).to_string();
                    if let Ok(r) =
                        run_herdr_app_cli(&app_bin, env, &["do", "tab.rename", &payload], 8).await
                    {
                        tab_renamed = r.code == 0;
                    }
                }
            }
        }
    }

    (space_renamed, tab_renamed)
}

#[derive(Default)]
struct MachinePollTargets {
    connected: Vec<String>,
    retain_snapshots: HashSet<String>,
}

async fn machine_poll_targets(env: &ResolvedEnv) -> Result<MachinePollTargets, String> {
    if env.hc_path.is_none() {
        return Ok(MachinePollTargets::default());
    }

    let ls_res = run_hc_cli(
        env,
        &[
            "machine".to_string(),
            "ls".to_string(),
            "--json".to_string(),
        ],
        true,
        10,
    )
    .await?;

    if ls_res.code != 0 {
        return Err(if ls_res.stderr.trim().is_empty() {
            format!("hc machine ls exited with code {}", ls_res.code)
        } else {
            ls_res.stderr.trim().to_string()
        });
    }

    let parsed: Value = serde_json::from_str(ls_res.stdout.trim())
        .map_err(|e| format!("invalid hc machine ls JSON: {}", e))?;

    let machines_arr = match &parsed {
        Value::Object(map) => map.get("machines").and_then(|m| m.as_array()),
        Value::Array(arr) => Some(arr),
        _ => None,
    };

    let machines = machines_arr.ok_or("hc machine ls response is missing the machines array")?;
    let mut targets = MachinePollTargets::default();
    for machine in machines {
        let state = machine["state"]
            .as_str()
            .ok_or("missing hc machine state")?;
        let name = machine["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("missing hc machine name")?;
        // A listed peer may be reconnecting. Only a terminal state or removal
        // from a successful listing confirms that its snapshot can be dropped.
        if !matches!(state, "disconnected" | "removed" | "offline") {
            targets.retain_snapshots.insert(name.to_string());
        }
        if state == "connected" && !targets.connected.iter().any(|x| x == name) {
            targets.connected.push(name.to_string());
        }
    }

    Ok(targets)
}

pub async fn list_connected_hc_machines(env: &ResolvedEnv) -> Result<Vec<String>, String> {
    Ok(machine_poll_targets(env).await?.connected)
}

const APP_REMOTE_STATES: &str = "dudu-app-remote-states.json";

#[derive(Default, Deserialize)]
struct RemoteStateCache {
    at: u64,
    states: HashMap<String, Value>,
}

fn decode_remote_cache(bytes: &[u8], legacy: bool) -> Result<RemoteStateCache, serde_json::Error> {
    let value: Value = serde_json::from_slice(bytes)?;
    if legacy && !value["contract_version"].is_number() {
        return Ok(RemoteStateCache {
            at: 0,
            states: serde_json::from_value(value)?,
        });
    }
    if value["contract_version"] != 1 {
        return Err(serde::de::Error::custom("unsupported remote cache version"));
    }
    let mut cache: RemoteStateCache = serde_json::from_value(value)?;
    if legacy {
        // The independent App cache starts its own refresh timeline.
        cache.at = 0;
    }
    Ok(cache)
}

fn read_remote_cache(dir: &Path) -> Result<RemoteStateCache, String> {
    // On the first App poll, seed from the pm-nav envelope or the old Rust bare map.
    for name in [APP_REMOTE_STATES, "remote-states.json"] {
        let path = dir.join(name);
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("reading {}: {e}", path.display())),
        };
        let parsed = decode_remote_cache(&bytes, name != APP_REMOTE_STATES);
        match parsed {
            Ok(cache) => return Ok(cache),
            Err(e) => eprintln!(
                "ignoring invalid remote state cache {}: {e}",
                path.display()
            ),
        }
    }
    Ok(RemoteStateCache::default())
}

fn lock_remote_cache(dir: &Path) -> std::io::Result<std::fs::File> {
    std::fs::create_dir_all(dir)?;
    let lock = std::fs::File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join(".dudu-app-remote-states.lock"))?;
    lock.lock()?;
    Ok(lock)
}

// A malformed peer is a failed sample. Keep its last valid snapshot. Well-formed
// peers on another build and older v1 peers remain readable with a diagnostic.
fn validate_remote_identities(
    states: &mut HashMap<String, Value>,
    warnings: &mut HashMap<String, String>,
) {
    states.retain(|name, state| {
        let origin = format!("remote state ({name})");
        match crate::pmlib_bridge::state_identity_warning(state, &origin) {
            Ok(None) => {
                warnings.remove(name);
                true
            }
            Ok(Some(message)) => {
                warnings.insert(name.clone(), message);
                true
            }
            Err(error) => {
                warnings.insert(name.clone(), error);
                false
            }
        }
    });
}

async fn report_remote_warnings(core: &HostCore, warnings: HashMap<String, String>) {
    let mut previous = core.remote_identity_warnings.lock().await;
    for (name, message) in &warnings {
        if previous.get(name) != Some(message) {
            eprintln!("{message}");
        }
    }
    *previous = warnings;
}

fn update_remote_cache(
    dir: &Path,
    at: u64,
    retain_snapshots: &HashSet<String>,
    mut fresh: HashMap<String, Value>,
    warnings: &mut HashMap<String, String>,
) -> HashMap<String, Value> {
    // Tauri and the daemon can refresh concurrently. Lock only the disk transaction.
    let lock = lock_remote_cache(dir);
    if let Err(e) = &lock {
        eprintln!("cannot lock remote state cache in {}: {e}", dir.display());
    }
    let mut cache = match read_remote_cache(dir) {
        Ok(cache) => cache,
        Err(e) => {
            eprintln!("remote state cache: {e}");
            validate_remote_identities(&mut fresh, warnings);
            return fresh;
        }
    };
    validate_remote_identities(&mut cache.states, warnings);
    let now = crate::gateway::pairing::now_epoch_ms();
    if cache.at > at && cache.at <= now.saturating_add(60_000) {
        return cache.states;
    }
    cache.states.retain(|name, _| retain_snapshots.contains(name));
    warnings.retain(|name, _| retain_snapshots.contains(name));
    validate_remote_identities(&mut fresh, warnings);
    cache.states.extend(fresh);
    if lock.is_ok() {
        let envelope = json!({"contract_version": 1, "at": at, "states": cache.states});
        if let Err(err) = write_atomic_json(&dir.join(APP_REMOTE_STATES), &envelope) {
            eprintln!("remote state cache: {err}");
        }
    }
    cache.states
}

/// Per-machine timeout for reading a peer's PM state.
const REMOTE_STATE_TIMEOUT_SECS: u64 = 25;
const REMOTE_BACKOFF_BASE: Duration = Duration::from_secs(15);
const REMOTE_BACKOFF_MAX: Duration = Duration::from_secs(300);

/// Skips a peer that keeps failing (unreachable, timing out, bad output) for a
/// growing while: 15s, 30s, 60s ... up to 5 min, reset by one success. A peer
/// `hc` lists as connected but that does not answer would otherwise hold an
/// `hc exec` open for the whole timeout on every poll. While skipped, its last
/// good snapshot stays in the remote cache.
#[derive(Debug, Default)]
pub struct RemotePollBackoff {
    failures: HashMap<String, (u32, std::time::Instant)>,
}

impl RemotePollBackoff {
    pub fn delay_after(failures: u32) -> Duration {
        let shift = failures.saturating_sub(1).min(16);
        REMOTE_BACKOFF_BASE
            .saturating_mul(1u32 << shift)
            .min(REMOTE_BACKOFF_MAX)
    }

    pub fn ready(&self, machine: &str, now: std::time::Instant) -> bool {
        self.failures
            .get(machine)
            .is_none_or(|(_, retry_at)| now >= *retry_at)
    }

    pub fn record(&mut self, machine: &str, ok: bool, now: std::time::Instant) {
        if ok {
            self.failures.remove(machine);
            return;
        }
        let failures = self.failures.get(machine).map_or(0, |(n, _)| *n) + 1;
        self.failures
            .insert(machine.to_string(), (failures, now + Self::delay_after(failures)));
    }
}

pub async fn pm_remote_states_core(core: &HostCore) -> Result<HashMap<String, Value>, String> {
    core.until_shutdown(poll_remote_states(core)).await
}

/// States from the shared remote cache when it was written within `max_age_ms`
/// of `now_ms`. A legacy cache has no write time and never counts as recent.
fn recent_remote_cache_states(
    dir: &Path,
    now_ms: u64,
    max_age_ms: u64,
) -> Option<HashMap<String, Value>> {
    let cache = read_remote_cache(dir).ok()?;
    // A write time ahead of this clock by more than a minute is not trusted.
    if cache.at == 0 || cache.at > now_ms.saturating_add(60_000) {
        return None;
    }
    if now_ms.saturating_sub(cache.at) > max_age_ms {
        return None;
    }
    Some(cache.states)
}

/// Remote PM states for a background reader: reuse the cache another poller
/// (the app polls every 15s) wrote recently, and only run `hc` remote exec on
/// every machine when that cache is older than `max_age_ms`.
pub async fn pm_remote_states_recent_core(
    core: &HostCore,
    max_age_ms: u64,
) -> Result<HashMap<String, Value>, String> {
    let dir = core.get_env().await.ledger_home.join("cache");
    let now_ms = crate::gateway::pairing::now_epoch_ms();
    let cached = tokio::task::spawn_blocking(move || {
        recent_remote_cache_states(&dir, now_ms, max_age_ms)
    })
    .await
    .ok()
    .flatten();
    if let Some(mut states) = cached {
        validate_remote_identities(&mut states, &mut HashMap::new());
        return Ok(states);
    }
    pm_remote_states_core(core).await
}

async fn poll_remote_states(core: &HostCore) -> Result<HashMap<String, Value>, String> {
    let env = core.get_env().await;
    let dir = env.ledger_home.join("cache");
    let mut warnings = HashMap::new();
    if env.hc_path.is_none() {
        let mut states = read_remote_cache(&dir)?.states;
        validate_remote_identities(&mut states, &mut warnings);
        report_remote_warnings(core, warnings).await;
        return Ok(states);
    }

    let at = crate::gateway::pairing::now_epoch_ms();
    let targets = machine_poll_targets(&env).await?;

    let due: Vec<String> = {
        let backoff = core.remote_poll_backoff.lock().unwrap_or_else(|e| e.into_inner());
        let now = std::time::Instant::now();
        targets
            .connected
            .iter()
            .filter(|m| backoff.ready(m, now))
            .cloned()
            .collect()
    };

    let mut set = JoinSet::new();
    for machine_name in due {
        let env_clone = env.clone();
        set.spawn(async move {
            let script = build_remote_pm_shell_script(&["state".to_string()]);
            let remote_argv = vec!["sh".to_string(), "-c".to_string(), script];
            let exec_res = run_hc_remote_exec(
                &env_clone,
                &machine_name,
                None,
                &remote_argv,
                REMOTE_STATE_TIMEOUT_SECS,
            )
            .await;
            let state = match exec_res {
                Ok(cmd_res) if cmd_res.code == 0 => {
                    match serde_json::from_str::<Value>(cmd_res.stdout.trim()) {
                        Ok(val) if ["pms", "tasks", "events"].iter().all(|key| val[key].is_array()) => {
                            Some(val)
                        }
                        _ => None,
                    }
                }
                _ => None,
            };
            (machine_name, state)
        });
    }

    let mut results = HashMap::new();
    let mut outcomes = Vec::new();
    while let Some(joined) = set.join_next().await {
        if let Ok((name, state)) = joined {
            outcomes.push((name.clone(), state.is_some()));
            if let Some(val) = state {
                results.insert(name, val);
            }
        }
    }
    {
        let mut backoff = core.remote_poll_backoff.lock().unwrap_or_else(|e| e.into_inner());
        let now = std::time::Instant::now();
        for (name, ok) in outcomes {
            backoff.record(&name, ok, now);
        }
    }

    if env.ledger_home.is_dir() {
        (results, warnings) = tokio::task::spawn_blocking(move || {
            let states = update_remote_cache(&dir, at, &targets.retain_snapshots, results, &mut warnings);
            (states, warnings)
        })
        .await
        .map_err(|e| format!("remote state cache worker: {e}"))?;
    } else {
        validate_remote_identities(&mut results, &mut warnings);
    }
    report_remote_warnings(core, warnings).await;
    Ok(results)
}

#[tauri::command]
pub async fn hc_terminals(
    all: Option<bool>,
    state: State<'_, AppState>,
) -> Result<HcListPayload, String> {
    hc_terminals_core(&state.core, all).await
}

#[tauri::command]
pub async fn hc_read(
    terminal: String,
    lines: Option<u32>,
    require_workbench_shell: Option<bool>,
    workbench_project: Option<String>,
    state: State<'_, AppState>,
) -> Result<HcReadResult, String> {
    if require_workbench_shell.unwrap_or(false) {
        hc_verify_workbench_shell_core(&state.core, terminal.clone(), workbench_project).await?;
    }
    hc_read_core(&state.core, terminal, lines).await
}

#[tauri::command]
pub async fn hc_send(
    terminal: String,
    text: String,
    force: Option<bool>,
    wait: Option<bool>,
    require_workbench_shell: Option<bool>,
    workbench_project: Option<String>,
    state: State<'_, AppState>,
) -> Result<CommandResult, String> {
    if require_workbench_shell.unwrap_or(false) {
        hc_verify_workbench_shell_core(&state.core, terminal.clone(), workbench_project).await?;
    }
    hc_send_core(&state.core, terminal, text, force, wait).await
}

#[tauri::command]
pub async fn hc_keys(
    terminal: String,
    keys: Vec<String>,
    require_workbench_shell: Option<bool>,
    workbench_project: Option<String>,
    state: State<'_, AppState>,
) -> Result<CommandResult, String> {
    if require_workbench_shell.unwrap_or(false) {
        hc_verify_workbench_shell_core(&state.core, terminal.clone(), workbench_project).await?;
    }
    hc_keys_core(&state.core, terminal, keys).await
}

#[tauri::command]
pub async fn hc_interrupt(
    terminal: String,
    require_workbench_shell: Option<bool>,
    workbench_project: Option<String>,
    state: State<'_, AppState>,
) -> Result<CommandResult, String> {
    if require_workbench_shell.unwrap_or(false) {
        hc_verify_workbench_shell_core(&state.core, terminal.clone(), workbench_project).await?;
    }
    hc_interrupt_core(&state.core, terminal).await
}

#[tauri::command]
pub async fn hc_spawn_workbench_shell(
    cwd: Option<String>,
    machine: Option<String>,
    project: Option<String>,
    quick_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<HcTerminal, String> {
    hc_spawn_workbench_shell_for_scope_core(&state.core, cwd, machine, project, quick_id).await
}

#[tauri::command]
pub async fn hc_verify_workbench_shell(
    terminal: String,
    machine: Option<String>,
    project: Option<String>,
    quick_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<HcTerminal, String> {
    let target = qualify_hc_terminal(machine.as_deref(), &terminal);
    hc_verify_workbench_shell_for_scope_core(&state.core, target, project, quick_id).await
}

#[tauri::command]
pub async fn hc_close_workbench_shell(
    terminal: String,
    machine: Option<String>,
    project: Option<String>,
    quick_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<CommandResult, String> {
    let target = qualify_hc_terminal(machine.as_deref(), &terminal);
    hc_close_workbench_shell_for_scope_core(&state.core, target, project, quick_id).await
}

#[tauri::command]
pub async fn hc_put(
    terminal: String,
    local_path: String,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    hc_put_core(&state.core, terminal, local_path).await
}

#[tauri::command]
pub async fn hc_label(
    terminal: String,
    labels: Vec<String>,
    state: State<'_, AppState>,
) -> Result<CommandResult, String> {
    hc_label_core(&state.core, terminal, labels).await
}

#[tauri::command]
pub async fn hc_attach_remote_space(
    machine: String,
    terminal: String,
    display_name: String,
    slug: Option<String>,
    reuse_space_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<AttachRemoteSpaceResult, String> {
    hc_attach_remote_space_core(
        &state.core,
        machine,
        terminal,
        display_name,
        slug,
        reuse_space_id,
    )
    .await
}

#[tauri::command]
pub async fn pm_remote_states(
    state: State<'_, AppState>,
) -> Result<HashMap<String, Value>, String> {
    pm_remote_states_core(&state.core).await
}

fn detect_terminal_app(requested: Option<&str>) -> String {
    if let Some(req) = requested {
        let trimmed = req.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let candidates = [
        ("Ghostty", "/Applications/Ghostty.app"),
        ("iTerm", "/Applications/iTerm.app"),
    ];
    for (name, app_path) in candidates {
        if Path::new(app_path).exists() {
            return name.to_string();
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let user_apps = PathBuf::from(home).join("Applications");
        if user_apps.join("Ghostty.app").exists() {
            return "Ghostty".to_string();
        }
        if user_apps.join("iTerm.app").exists() {
            return "iTerm".to_string();
        }
    }
    "Terminal".to_string()
}

#[tauri::command]
pub async fn open_external_terminal(
    terminal: Option<String>,
    cwd: Option<String>,
    app_name: Option<String>,
    machine_login: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let env = state.core.get_env().await;
    let hc_bin = env
        .hc_path
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "hc".to_string());

    let clean_term = terminal
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let clean_cwd = cwd.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let clean_login = machine_login.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if let Some(m) = clean_login {
        check_hc_word("machine", m).map_err(|e| e.message)?;
    }
    // What hc runs in the new terminal: log a remote machine in again (it asks for a password or
    // code, so it needs a person at a terminal), or attach to a terminal.
    let hc_tail: Option<Vec<&str>> = match (clean_login, clean_term) {
        (Some(m), _) => Some(vec!["machine", "login", m]),
        (None, Some(t)) => Some(vec!["attach", t]),
        (None, None) => None,
    };
    let hc_line = hc_tail.as_ref().map(|tail| {
        let mut parts = vec![posix_single_quote(&hc_bin)];
        parts.extend(tail.iter().map(|a| posix_single_quote(a)));
        parts.join(" ")
    });

    let shell_cmd = match (hc_line.as_deref(), clean_cwd) {
        (Some(line), Some(dir)) => format!("cd {} 2>/dev/null; exec {}", posix_single_quote(dir), line),
        (Some(line), None) => format!("exec {}", line),
        (None, Some(dir)) => format!("cd {} && exec \"${{SHELL:-/bin/zsh}}\" -l", posix_single_quote(dir)),
        (None, None) => "exec \"${SHELL:-/bin/zsh}\" -l".to_string(),
    };

    #[cfg(target_os = "macos")]
    {
        let chosen = detect_terminal_app(app_name.as_deref());
        let lower = chosen.to_lowercase();

        if lower.contains("ghostty") {
            let mut cmd = Command::new("open");
            cmd.args(["-na", "Ghostty.app", "--args"]);
            if let Some(dir) = clean_cwd {
                cmd.arg(format!("--working-directory={}", dir));
            }
            if hc_line.is_some() {
                cmd.args(["-e", "/bin/zsh", "-lic", &shell_cmd]);
            }
            let status = cmd
                .status()
                .await
                .map_err(|e| format!("failed to launch Ghostty: {}", e))?;
            if status.success() {
                return Ok(());
            }
        } else if lower.contains("iterm") {
            let script = concat!(
                "on run argv\n",
                "  set cmdLine to item 1 of argv\n",
                "  tell application \"iTerm\"\n",
                "    activate\n",
                "    create window with default profile command cmdLine\n",
                "  end tell\n",
                "end run"
            );
            let iterm_cmd = format!("/bin/zsh -lic {}", posix_single_quote(&shell_cmd));
            let status = Command::new("osascript")
                .args(["-e", script, "--", &iterm_cmd])
                .status()
                .await
                .map_err(|e| format!("failed to launch iTerm: {}", e))?;
            if status.success() {
                return Ok(());
            }
        }

        // Default / fallback: macOS Terminal.app via osascript argv
        let term_script = concat!(
            "on run argv\n",
            "  set cmdLine to item 1 of argv\n",
            "  tell application \"Terminal\"\n",
            "    activate\n",
            "    do script cmdLine\n",
            "  end tell\n",
            "end run"
        );
        let out = Command::new("osascript")
            .args(["-e", term_script, "--", &shell_cmd])
            .output()
            .await
            .map_err(|e| format!("failed to launch Terminal.app: {}", e))?;

        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        let _ = (app_name, shell_cmd, hc_line);
        let dir_opt = clean_cwd.map(|d| crate::shell_env::expand_tilde(d, &env.home_dir));
        if let Some(wt_bin) = crate::shell_env::find_executable_in_path("wt", &env.path) {
            let mut cmd = Command::new(wt_bin);
            if let Some(ref dir) = dir_opt {
                cmd.arg("-d").arg(dir);
            }
            if let Some(ref tail) = hc_tail {
                cmd.arg(hc_bin.as_str()).args(tail);
            }
            cmd.env("PATH", &env.path);
            if cmd.spawn().is_ok() {
                return Ok(());
            }
        }

        let ps_bin = crate::shell_env::find_executable_in_path("pwsh", &env.path)
            .or_else(|| crate::shell_env::find_executable_in_path("powershell", &env.path))
            .unwrap_or_else(|| std::path::PathBuf::from("powershell.exe"));
        let mut ps_cmd = Command::new(&ps_bin);
        if let Some(ref dir) = dir_opt {
            ps_cmd.current_dir(dir);
        }
        ps_cmd.arg("-NoExit");
        if let Some(ref tail) = hc_tail {
            let quoted: Vec<String> = std::iter::once(hc_bin.as_str())
                .chain(tail.iter().copied())
                .map(|a| format!("'{}'", a.replace('\'', "''")))
                .collect();
            ps_cmd.args(["-Command", &format!("& {}", quoted.join(" "))]);
        }
        ps_cmd.env("PATH", &env.path);
        if ps_cmd.spawn().is_ok() {
            return Ok(());
        }

        let mut cmd_exe = Command::new("cmd.exe");
        if let Some(ref dir) = dir_opt {
            cmd_exe.current_dir(dir);
        }
        if let Some(ref tail) = hc_tail {
            cmd_exe.args(["/K", hc_bin.as_str()]).args(tail);
        } else {
            cmd_exe.arg("/K");
        }
        cmd_exe.env("PATH", &env.path);
        cmd_exe
            .spawn()
            .map_err(|e| format!("failed to open Windows terminal: {}", e))?;
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app_name, shell_cmd, hc_tail);
        Err("open_external_terminal is currently supported on macOS and Windows".to_string())
    }
}

// ---------------------------------------------------------------------------
// Remote machines: `hc machine ls/add/rename/rm/update --json` and a reachability test
// ---------------------------------------------------------------------------

/// Adding a machine may copy hc there (`--install`); updating always does.
const HC_MACHINE_INSTALL_TIMEOUT_SECS: u64 = 240;
const HC_MACHINE_QUICK_TIMEOUT_SECS: u64 = 20;
const HC_MACHINE_TEST_TIMEOUT_SECS: u64 = 20;

/// hc's own error for a machine command (`{"error":{"kind","message","hint"}}`), or one dudu
/// makes when hc could not run (`hc_missing`, `timeout`, `invalid_params`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HcMachineError {
    pub kind: String,
    pub message: String,
    #[serde(default)]
    pub hint: String,
}

impl HcMachineError {
    fn new(kind: &str, message: impl Into<String>) -> Self {
        Self { kind: kind.to_string(), message: message.into(), hint: String::new() }
    }
}

/// What a machine command did: `result` is hc's JSON on success.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HcMachineOutcome {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<HcMachineError>,
}

impl HcMachineOutcome {
    fn ok(result: Value) -> Self {
        Self { ok: true, result: Some(result), error: None }
    }
    fn err(error: HcMachineError) -> Self {
        Self { ok: false, result: None, error: Some(error) }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HcMachineAddInput {
    /// How ssh reaches it (`vps`, `user@host`, `user@host:2222`, a Host from ~/.ssh/config).
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub name: Option<String>,
    /// Copy hc there without asking when it has none or one too old.
    #[serde(default = "default_true")]
    pub install: bool,
    #[serde(default)]
    pub temporary: bool,
    /// Reach it with this command instead of ssh (needs a name).
    #[serde(default)]
    pub via: Option<String>,
    #[serde(default)]
    pub session: Option<String>,
}

fn default_true() -> bool {
    true
}

fn clean_opt(v: &Option<String>) -> Option<String> {
    v.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

/// A machine name, target or session goes to hc as a positional argument or an option value:
/// one starting with `-` would be read as an option (and a target like `-oProxyCommand=…`
/// would reach ssh), so it is refused.
fn check_hc_word(what: &str, value: &str) -> Result<(), HcMachineError> {
    if value.is_empty() {
        return Err(HcMachineError::new("invalid_params", format!("{what} is empty")));
    }
    if value.starts_with('-') {
        return Err(HcMachineError::new("invalid_params", format!("{what} cannot start with '-'")));
    }
    if value.chars().any(|c| c.is_control()) {
        return Err(HcMachineError::new("invalid_params", format!("{what} has control characters")));
    }
    Ok(())
}

pub fn build_hc_machine_add_args(input: &HcMachineAddInput) -> Result<Vec<String>, HcMachineError> {
    let target = input.target.trim();
    let name = clean_opt(&input.name);
    let via = clean_opt(&input.via);
    let session = clean_opt(&input.session);
    let mut args = vec!["machine".to_string(), "add".to_string()];
    if let Some(ref via) = via {
        if name.is_none() {
            return Err(HcMachineError::new("invalid_params", "--via needs a name"));
        }
        if via.chars().any(|c| c == '\n' || c == '\r' || c == '\0') {
            return Err(HcMachineError::new("invalid_params", "--via must be one line"));
        }
        args.push("--via".to_string());
        args.push(via.clone());
    }
    if let Some(ref name) = name {
        check_hc_word("name", name)?;
        args.push("--name".to_string());
        args.push(name.clone());
    }
    if let Some(ref session) = session {
        check_hc_word("session", session)?;
        args.push("--session".to_string());
        args.push(session.clone());
    }
    if input.install {
        args.push("--install".to_string());
    }
    if input.temporary {
        args.push("--temp".to_string());
    }
    args.push("--json".to_string());
    if via.is_none() || !target.is_empty() {
        check_hc_word("target", target)?;
        // After `--`, so nothing in it is read as an option.
        args.push("--".to_string());
        args.push(target.to_string());
    }
    Ok(args)
}

/// `hc machine <sub> [--json] -- <machine> [extra…]`
pub fn build_hc_machine_args(sub: &str, machine: &str, extra: &[&str]) -> Result<Vec<String>, HcMachineError> {
    let machine = machine.trim();
    check_hc_word("machine", machine)?;
    for e in extra {
        check_hc_word("new name", e.trim())?;
    }
    let mut args = vec!["machine".to_string(), sub.to_string(), "--json".to_string(), "--".to_string()];
    args.push(machine.to_string());
    args.extend(extra.iter().map(|e| e.trim().to_string()));
    Ok(args)
}

/// hc prints its JSON on stdout (errors too, with `--json`); fall back to stderr text.
pub fn parse_hc_machine_output(res: &CommandResult) -> HcMachineOutcome {
    let parsed = serde_json::from_str::<Value>(res.stdout.trim())
        .or_else(|_| serde_json::from_str::<Value>(res.stderr.trim()));
    if let Ok(val) = &parsed {
        if let Some(err) = val.get("error") {
            if let Ok(e) = serde_json::from_value::<HcMachineError>(err.clone()) {
                return HcMachineOutcome::err(e);
            }
        }
        if res.code == 0 {
            return HcMachineOutcome::ok(val.clone());
        }
    }
    if res.code == 0 {
        return HcMachineOutcome::ok(Value::Null);
    }
    let text = if res.stderr.trim().is_empty() { res.stdout.trim() } else { res.stderr.trim() };
    HcMachineOutcome::err(HcMachineError::new(
        "failed",
        if text.is_empty() { format!("hc exited with code {}", res.code) } else { text.to_string() },
    ))
}

async fn run_hc_machine(core: &HostCore, args: Result<Vec<String>, HcMachineError>, timeout_secs: u64) -> HcMachineOutcome {
    let args = match args {
        Ok(a) => a,
        Err(e) => return HcMachineOutcome::err(e),
    };
    let env = core.get_env().await;
    if env.hc_path.is_none() {
        return HcMachineOutcome::err(HcMachineError::new("hc_missing", "hc is not installed on this computer"));
    }
    match run_hc_cli(&env, &args, true, timeout_secs).await {
        Ok(res) => parse_hc_machine_output(&res),
        Err(e) if e.contains("timed out") => HcMachineOutcome::err(HcMachineError::new("timeout", e)),
        Err(e) => HcMachineOutcome::err(HcMachineError::new("failed", e)),
    }
}

/// A machine was fixed (tested, updated, logged in again): poll it on the next round instead of
/// waiting out the backoff its earlier failures earned.
fn reset_remote_backoff(core: &HostCore, machine: &str) {
    let mut backoff = core.remote_poll_backoff.lock().unwrap_or_else(|e| e.into_inner());
    backoff.record(machine, true, std::time::Instant::now());
}

pub async fn hc_machine_list_core(core: &HostCore) -> HcMachineOutcome {
    run_hc_machine(
        core,
        Ok(vec!["machine".to_string(), "ls".to_string(), "--json".to_string()]),
        HC_MACHINE_QUICK_TIMEOUT_SECS,
    )
    .await
}

pub async fn hc_machine_add_core(core: &HostCore, input: HcMachineAddInput) -> HcMachineOutcome {
    let timeout = if input.install { HC_MACHINE_INSTALL_TIMEOUT_SECS } else { HC_MACHINE_QUICK_TIMEOUT_SECS * 3 };
    run_hc_machine(core, build_hc_machine_add_args(&input), timeout).await
}

pub async fn hc_machine_rename_core(core: &HostCore, machine: String, new_name: String) -> HcMachineOutcome {
    let out = run_hc_machine(
        core,
        build_hc_machine_args("rename", &machine, &[new_name.as_str()]),
        HC_MACHINE_QUICK_TIMEOUT_SECS,
    )
    .await;
    if out.ok {
        reset_remote_backoff(core, new_name.trim());
    }
    out
}

pub async fn hc_machine_remove_core(core: &HostCore, machine: String) -> HcMachineOutcome {
    run_hc_machine(core, build_hc_machine_args("rm", &machine, &[]), HC_MACHINE_QUICK_TIMEOUT_SECS).await
}

pub async fn hc_machine_update_core(core: &HostCore, machine: String) -> HcMachineOutcome {
    let out = run_hc_machine(core, build_hc_machine_args("update", &machine, &[]), HC_MACHINE_INSTALL_TIMEOUT_SECS).await;
    if out.ok {
        reset_remote_backoff(core, machine.trim());
    }
    out
}

/// Probe run on the machine: is git there, and can dudu's pm run (pmlib in dudu's venv or
/// python3, else a pm.py skill copy). One `key=value` per line.
pub const MACHINE_PROBE_SH: &str = r#"unset HC_TERMINAL_ID HERDR_PANE_ID
if command -v git >/dev/null 2>&1; then echo "git=$(git --version 2>/dev/null | head -n 1)"; else echo "git="; fi
pm=""
for py in "$HOME/.local/share/dudu/venv/bin/python3" python3; do
  if command -v "$py" >/dev/null 2>&1 && "$py" -c "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('pmlib.__main__') else 1)" >/dev/null 2>&1; then
    pm="$("$py" -c "import importlib.metadata as m; print(m.version('pmlib'))" 2>/dev/null)"
    [ -n "$pm" ] || pm="installed"
    break
  fi
done
if [ -z "$pm" ]; then
  for f in "$HOME/.claude/skills/pm/scripts/pm.py" "$HOME/.codex/skills/pm/scripts/pm.py" "$HOME/.config/herdr-app/mods/pm-dash/skill/scripts/pm.py" "$HOME/.pi/agent/skills/pm/scripts/pm.py"; do
    if [ -f "$f" ] && command -v python3 >/dev/null 2>&1; then pm="pm.py"; break; fi
  done
fi
echo "pmlib=$pm""#;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MachineProbe {
    /// `git --version` there, None when git is missing.
    pub git: Option<String>,
    /// pmlib's version (or `installed` / `pm.py`), None when pm cannot run there.
    pub pmlib: Option<String>,
}

pub fn parse_machine_probe(stdout: &str) -> MachineProbe {
    let mut probe = MachineProbe::default();
    for line in stdout.lines() {
        let Some((key, value)) = line.split_once('=') else { continue };
        let value = value.trim();
        let value = (!value.is_empty()).then(|| value.to_string());
        match key.trim() {
            "git" => probe.git = value,
            "pmlib" => probe.pmlib = value,
            _ => {}
        }
    }
    probe
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HcMachineTestResult {
    pub machine: String,
    /// Its state in `hc machine ls` (`connected`, `connecting`, `needs_login`, …), None when it is not listed.
    pub state: Option<String>,
    pub why: Option<String>,
    pub version: Option<String>,
    /// `hc exec` there ran the probe.
    pub reachable: bool,
    /// How long that round trip took.
    pub latency_ms: Option<u64>,
    pub git: Option<String>,
    pub pmlib: Option<String>,
    pub error: Option<HcMachineError>,
}

/// State from `hc machine ls`, then a timed `hc exec` of the probe on it.
pub async fn hc_machine_test_core(core: &HostCore, machine: String) -> HcMachineTestResult {
    let name = machine.trim().to_string();
    let mut out = HcMachineTestResult { machine: name.clone(), ..Default::default() };
    if let Err(e) = check_hc_word("machine", &name) {
        out.error = Some(e);
        return out;
    }
    let listed = hc_machine_list_core(core).await;
    if let Some(error) = listed.error {
        out.error = Some(error);
        return out;
    }
    let entry = listed
        .result
        .as_ref()
        .and_then(|v| v.get("machines"))
        .and_then(Value::as_array)
        .and_then(|arr| arr.iter().find(|m| m.get("name").and_then(Value::as_str) == Some(name.as_str())))
        .cloned();
    let Some(entry) = entry else {
        out.error = Some(HcMachineError::new("machine_unknown", format!("unknown machine \"{name}\"")));
        return out;
    };
    let text = |k: &str| entry.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    out.state = text("state");
    out.why = text("why");
    out.version = text("version");

    let env = core.get_env().await;
    let argv = vec!["sh".to_string(), "-c".to_string(), MACHINE_PROBE_SH.to_string()];
    let started = std::time::Instant::now();
    let res = run_hc_remote_exec(&env, &name, None, &argv, HC_MACHINE_TEST_TIMEOUT_SECS).await;
    let elapsed = started.elapsed().as_millis() as u64;
    match res {
        Ok(r) if r.code == 0 => {
            let probe = parse_machine_probe(&r.stdout);
            out.reachable = true;
            out.latency_ms = Some(elapsed);
            out.git = probe.git;
            out.pmlib = probe.pmlib;
            reset_remote_backoff(core, &name);
        }
        Ok(r) => out.error = parse_hc_machine_output(&r).error,
        Err(e) if e.contains("timed out") => out.error = Some(HcMachineError::new("timeout", e)),
        Err(e) => out.error = Some(HcMachineError::new("failed", e)),
    }
    out
}

#[tauri::command]
pub async fn hc_machine_list(state: State<'_, AppState>) -> Result<HcMachineOutcome, String> {
    Ok(hc_machine_list_core(&state.core).await)
}

#[tauri::command]
pub async fn hc_machine_add(input: HcMachineAddInput, state: State<'_, AppState>) -> Result<HcMachineOutcome, String> {
    Ok(hc_machine_add_core(&state.core, input).await)
}

#[tauri::command]
pub async fn hc_machine_rename(
    machine: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<HcMachineOutcome, String> {
    Ok(hc_machine_rename_core(&state.core, machine, new_name).await)
}

#[tauri::command]
pub async fn hc_machine_remove(machine: String, state: State<'_, AppState>) -> Result<HcMachineOutcome, String> {
    Ok(hc_machine_remove_core(&state.core, machine).await)
}

#[tauri::command]
pub async fn hc_machine_update(machine: String, state: State<'_, AppState>) -> Result<HcMachineOutcome, String> {
    Ok(hc_machine_update_core(&state.core, machine).await)
}

#[tauri::command]
pub async fn hc_machine_test(machine: String, state: State<'_, AppState>) -> Result<HcMachineTestResult, String> {
    Ok(hc_machine_test_core(&state.core, machine).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn machine_add(target: &str) -> HcMachineAddInput {
        HcMachineAddInput { target: target.into(), install: true, ..Default::default() }
    }

    #[test]
    fn machine_add_args_put_the_target_after_double_dash_and_refuse_options() {
        assert_eq!(
            build_hc_machine_add_args(&machine_add("  dev@example.test:2222 ")).unwrap(),
            ["machine", "add", "--install", "--json", "--", "dev@example.test:2222"]
        );
        let full = HcMachineAddInput {
            target: "vps".into(),
            name: Some(" box ".into()),
            install: false,
            temporary: true,
            via: None,
            session: Some("work".into()),
        };
        assert_eq!(
            build_hc_machine_add_args(&full).unwrap(),
            ["machine", "add", "--name", "box", "--session", "work", "--temp", "--json", "--", "vps"]
        );
        // --via needs a name, and then the target may be left out.
        let via = HcMachineAddInput { via: Some("fly ssh console -a app -C".into()), ..machine_add("") };
        assert_eq!(build_hc_machine_add_args(&via).unwrap_err().kind, "invalid_params");
        let via = HcMachineAddInput { name: Some("fly".into()), ..via };
        assert_eq!(
            build_hc_machine_add_args(&via).unwrap(),
            ["machine", "add", "--via", "fly ssh console -a app -C", "--name", "fly", "--install", "--json"]
        );
        for bad in ["", "-oProxyCommand=touch x", "a\nb"] {
            assert!(build_hc_machine_add_args(&machine_add(bad)).is_err(), "{bad:?}");
        }
        let bad_name = HcMachineAddInput { name: Some("--json".into()), ..machine_add("vps") };
        assert!(build_hc_machine_add_args(&bad_name).is_err());
        let bad_via = HcMachineAddInput { via: Some("ssh a\nrm x".into()), name: Some("a".into()), ..machine_add("") };
        assert!(build_hc_machine_add_args(&bad_via).is_err());
    }

    #[test]
    fn machine_args_and_outputs() {
        assert_eq!(
            build_hc_machine_args("rename", " dev ", &["dev2"]).unwrap(),
            ["machine", "rename", "--json", "--", "dev", "dev2"]
        );
        assert!(build_hc_machine_args("rm", "-x", &[]).is_err());
        assert!(build_hc_machine_args("rename", "dev", &["--force"]).is_err());

        let ok = parse_hc_machine_output(&CommandResult { code: 0, stdout: r#"{"removed":"dev"}"#.into(), stderr: String::new() });
        assert!(ok.ok);
        assert_eq!(ok.result.unwrap()["removed"], "dev");

        let err = parse_hc_machine_output(&CommandResult {
            code: 4,
            stdout: r#"{"error":{"hint":"see `hc machine ls`","kind":"machine_unknown","message":"unknown machine \"x\""}}"#.into(),
            stderr: String::new(),
        });
        assert!(!err.ok);
        let e = err.error.unwrap();
        assert_eq!((e.kind.as_str(), e.hint.as_str()), ("machine_unknown", "see `hc machine ls`"));

        let plain = parse_hc_machine_output(&CommandResult { code: 1, stdout: String::new(), stderr: "boom\n".into() });
        assert_eq!(plain.error.unwrap().message, "boom");
    }

    #[test]
    fn machine_probe_lines() {
        let p = parse_machine_probe("git=git version 2.43.0\npmlib=0.9.1\nnoise\n");
        assert_eq!(p.git.as_deref(), Some("git version 2.43.0"));
        assert_eq!(p.pmlib.as_deref(), Some("0.9.1"));
        assert_eq!(parse_machine_probe("git=\npmlib=\n"), MachineProbe::default());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn machine_test_reports_state_latency_and_readiness() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let log = tmp.path().join("hc.log");
        let hc = tmp.path().join("hc");
        std::fs::write(
            &hc,
            format!(
                r#"#!/bin/sh
echo "$@" >> "{log}"
if [ "$1" = "machine" ] && [ "$2" = "ls" ]; then
  printf '{{"machines":[{{"name":"dev","state":"connected","version":"0.1.22","host":"dev","target":"dev","id":"1"}},{{"name":"off","state":"needs_login","why":"password needed","version":"0.1.22","host":"off","target":"off","id":"2"}}]}}\n'
  exit 0
fi
if [ "$1" = "exec" ]; then
  case "$*" in
    *"--on dev "*) printf 'git=git version 2.43.0\npmlib=0.9.1\n'; exit 0 ;;
    *) printf '{{"error":{{"kind":"login_needed","message":"off needs a login","hint":"hc machine login off"}}}}\n'; exit 1 ;;
  esac
fi
exit 9
"#,
                log = log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&hc, std::fs::Permissions::from_mode(0o755)).unwrap();
        let core = HostCore::new_with_env(ResolvedEnv {
            path: "/usr/bin:/bin".into(),
            home_dir: tmp.path().into(),
            ledger_home: tmp.path().into(),
            hc_path: Some(hc),
            ..Default::default()
        });

        let ok = hc_machine_test_core(&core, "dev".into()).await;
        assert!(ok.reachable && ok.error.is_none(), "{ok:?}");
        assert_eq!(ok.state.as_deref(), Some("connected"));
        assert!(ok.latency_ms.is_some());
        assert_eq!(ok.git.as_deref(), Some("git version 2.43.0"));
        assert_eq!(ok.pmlib.as_deref(), Some("0.9.1"));

        let off = hc_machine_test_core(&core, "off".into()).await;
        assert!(!off.reachable);
        assert_eq!(off.state.as_deref(), Some("needs_login"));
        assert_eq!(off.why.as_deref(), Some("password needed"));
        assert_eq!(off.error.unwrap().kind, "login_needed");

        let unknown = hc_machine_test_core(&core, "nope".into()).await;
        assert_eq!(unknown.error.unwrap().kind, "machine_unknown");

        let calls = std::fs::read_to_string(&log).unwrap();
        assert!(calls.contains("exec --on dev --timeout 20 -- sh -c"), "{calls}");
        assert!(!calls.contains("--on nope"), "an unknown machine is not exec'd: {calls}");

        let missing = HostCore::new_with_env(ResolvedEnv { hc_path: None, ..Default::default() });
        assert_eq!(hc_machine_list_core(&missing).await.error.unwrap().kind, "hc_missing");
    }

    #[test]
    fn test_recent_remote_cache_is_reused_only_while_fresh() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let now = 1_700_000_000_000u64;
        assert!(recent_remote_cache_states(dir, now, 45_000).is_none());

        let write = |at: u64| {
            let envelope = json!({"contract_version": 1, "at": at, "states": {"devbox": {"pms": [], "tasks": [], "events": []}}});
            std::fs::write(dir.join(APP_REMOTE_STATES), envelope.to_string()).unwrap();
        };
        write(now - 10_000);
        let states = recent_remote_cache_states(dir, now, 45_000).unwrap();
        assert!(states.contains_key("devbox"));

        write(now - 46_000);
        assert!(recent_remote_cache_states(dir, now, 45_000).is_none());

        // A write time far ahead of this clock is not trusted.
        write(now + 120_000);
        assert!(recent_remote_cache_states(dir, now, 45_000).is_none());

        // A legacy bare map has no write time: always poll.
        std::fs::remove_file(dir.join(APP_REMOTE_STATES)).unwrap();
        std::fs::write(dir.join("remote-states.json"), json!({"devbox": {"pms": []}}).to_string()).unwrap();
        assert!(recent_remote_cache_states(dir, now, 45_000).is_none());
    }

    #[test]
    fn remote_poll_backoff_grows_caps_and_resets() {
        assert_eq!(RemotePollBackoff::delay_after(1), Duration::from_secs(15));
        assert_eq!(RemotePollBackoff::delay_after(2), Duration::from_secs(30));
        assert_eq!(RemotePollBackoff::delay_after(4), Duration::from_secs(120));
        assert_eq!(RemotePollBackoff::delay_after(5), Duration::from_secs(240));
        assert_eq!(RemotePollBackoff::delay_after(6), Duration::from_secs(300));
        assert_eq!(RemotePollBackoff::delay_after(60), Duration::from_secs(300));

        let t0 = std::time::Instant::now();
        let mut b = RemotePollBackoff::default();
        assert!(b.ready("peer-a", t0));
        b.record("peer-a", false, t0);
        assert!(!b.ready("peer-a", t0 + Duration::from_secs(14)));
        assert!(b.ready("peer-a", t0 + Duration::from_secs(15)));
        // Other peers are unaffected.
        assert!(b.ready("peer-b", t0));

        let t1 = t0 + Duration::from_secs(15);
        b.record("peer-a", false, t1);
        assert!(!b.ready("peer-a", t1 + Duration::from_secs(29)));
        assert!(b.ready("peer-a", t1 + Duration::from_secs(30)));

        b.record("peer-a", true, t1 + Duration::from_secs(30));
        assert!(b.ready("peer-a", t1 + Duration::from_secs(30)));
        b.record("peer-a", false, t1 + Duration::from_secs(30));
        assert!(b.ready("peer-a", t1 + Duration::from_secs(45)), "a success resets the delay");
    }

    /// A peer that hangs is polled once, then skipped while backing off, and its
    /// last good snapshot stays in the cache; a healthy peer is polled every time.
    #[cfg(unix)]
    #[tokio::test]
    async fn offline_peer_is_skipped_during_backoff_and_keeps_its_snapshot() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let ledger_home = tmp.path().join("ledger");
        std::fs::create_dir_all(ledger_home.join("cache")).unwrap();
        let log = tmp.path().join("exec.log");
        let mock_hc = tmp.path().join("hc");
        std::fs::write(
            &mock_hc,
            format!(
                r#"#!/bin/sh
if [ "$1" = "ls" ] || [ "$1" = "machine" ]; then
  printf '{{"terminals":[],"machines":[{{"name":"peer-up","state":"connected"}},{{"name":"peer-down","state":"connected"}}]}}\n'
  exit 0
fi
if [ "$1" = "exec" ]; then
  for a in "$@"; do
    case "$a" in
      peer-down) echo down >> "{log}"; exit 1 ;;
      peer-up) echo up >> "{log}"; printf '{{"pms":[],"tasks":[],"events":[]}}\n'; exit 0 ;;
    esac
  done
fi
printf '{{}}\n'
"#,
                log = log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&mock_hc, std::fs::Permissions::from_mode(0o755)).unwrap();

        // An earlier good snapshot of the peer that is now down.
        let envelope = json!({"contract_version": 1, "at": 1, "states": {"peer-down": {"pms": [], "tasks": [], "events": [], "marker": "last-good"}}});
        std::fs::write(
            ledger_home.join("cache").join(APP_REMOTE_STATES),
            envelope.to_string(),
        )
        .unwrap();

        let env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            ledger_home,
            hc_path: Some(mock_hc),
            hc_version: Some("0.1.0".to_string()),
            ..Default::default()
        };
        let core = HostCore::new_with_env(env);

        let first = pm_remote_states_core(&core).await.unwrap();
        assert!(first.contains_key("peer-up"));
        assert_eq!(first["peer-down"]["marker"], "last-good");
        let second = pm_remote_states_core(&core).await.unwrap();
        assert_eq!(second["peer-down"]["marker"], "last-good");

        let calls = std::fs::read_to_string(&log).unwrap();
        assert_eq!(calls.matches("down").count(), 1, "peer-down is backing off: {calls}");
        assert_eq!(calls.matches("up").count(), 2, "{calls}");
        assert!(!core
            .remote_poll_backoff
            .lock()
            .unwrap()
            .ready("peer-down", std::time::Instant::now()));
    }

    #[test]
    fn remote_build_warnings_identify_peer_and_distinguish_drift_from_invalid_data() {
        let pin: Value = serde_json::from_str(include_str!("../../scripts/backend-source.lock.json")).unwrap();
        let sha = pin["source_sha"].as_str().unwrap();
        let identity = json!({"source_sha":sha, "build_id":format!("sha256:{sha}"), "capabilities":pin["capabilities"].clone()});
        let mut states = HashMap::from([
            ("match".to_string(), identity.clone()), ("caps".into(), identity.clone()),
            ("sha".into(), identity.clone()), ("bad".into(), identity),
        ]);
        states.get_mut("caps").unwrap()["capabilities"] = json!(["advisor"]);
        let other = "0".repeat(64);
        states.get_mut("sha").unwrap()["source_sha"] = json!(other);
        states.get_mut("sha").unwrap()["build_id"] = json!(format!("sha256:{other}"));
        states.get_mut("bad").unwrap()["capabilities"] = json!(17);
        let mut warnings = HashMap::new();
        validate_remote_identities(&mut states, &mut warnings);
        assert_eq!(states.len(), 3);
        assert!(!states.contains_key("bad"));
        assert!(!warnings.contains_key("match"));
        assert!(warnings["bad"].contains("remote state (bad)"));
        assert!(warnings["caps"].contains("remote state (caps)") && warnings["caps"].contains("task_archive"));
        assert!(warnings["sha"].contains(sha) && warnings["sha"].contains(&other));
    }

    #[test]
    fn test_hc_command_formatting() {
        assert_eq!(build_hc_ls_args(false), vec!["ls", "--json"]);
        assert_eq!(build_hc_ls_args(true), vec!["ls", "--json", "--all"]);
        assert_eq!(
            build_hc_read_args("t7", Some(120)),
            vec!["read", "--json", "--lines", "120", "t7"]
        );
        assert_eq!(
            build_hc_send_args("dev/t3", "- leading dash", true, false),
            vec!["send", "--json", "--force", "--", "dev/t3", "- leading dash"]
        );
        assert_eq!(
            build_hc_keys_args("t1", &["esc".to_string(), "enter".to_string()]),
            vec!["keys", "--json", "--", "t1", "esc", "enter"]
        );
        assert_eq!(
            build_hc_interrupt_args("t9"),
            vec!["interrupt", "--json", "t9"]
        );
        assert_eq!(
            build_hc_put_args("dev/t2", "/tmp/shot.png"),
            vec!["put", "--json", "--", "dev/t2", "/tmp/shot.png"]
        );
        assert_eq!(
            build_hc_label_args(
                "dev/t4k2",
                &[
                    "herdr.space=sp123".to_string(),
                    "herdr.tab=tb456".to_string(),
                ]
            ),
            vec![
                "label",
                "--json",
                "--",
                "dev/t4k2",
                "herdr.space=sp123",
                "herdr.tab=tb456",
            ]
        );
        assert_eq!(
            build_remote_set_space_args("dudu-stack", "sp123", "Dudu Stack"),
            vec![
                "project",
                "set-space",
                "dudu-stack",
                "sp123",
                "--space-name",
                "Dudu Stack",
            ]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_hc_attach_remote_space_two_stage_flow() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let log_file = dir.path().join("calls.log");
        let state_file = dir.path().join("space_ids.txt");

        let hc_bin = bin_dir.join("hc");
        let hc_script = format!(
            r#"#!/bin/sh
echo "HC: $*" >> "{log}"
if [ "$1" = "label" ]; then
  # Args: label --json -- <term> herdr.space=<sp> herdr.tab=<tb>
  echo "$4|$5|$6" > "{state}"
  echo '{{"ok":true}}'
  exit 0
fi
if [ "$1" = "exec" ]; then
  echo '{{"ok":true}}'
  exit 0
fi
exit 0
"#,
            log = log_file.display(),
            state = state_file.display()
        );
        std::fs::write(&hc_bin, hc_script).unwrap();
        std::fs::set_permissions(&hc_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let app_bin = bin_dir.join("herdr-app");
        let app_script = format!(
            r#"#!/bin/sh
echo "APP: $*" >> "{log}"
if [ "$1" = "ls" ]; then
  IFS='|' read -r TERM_ADDR SP_KV TB_KV < "{state}"
  SP_ID="${{SP_KV#herdr.space=}}"
  TB_ID="${{TB_KV#herdr.tab=}}"
  printf '{{"spaces":[{{"id":"dev/%s","tabs":[{{"id":"dev/%s"}}]}}]}}\n' "$SP_ID" "$TB_ID"
  exit 0
fi
if [ "$1" = "do" ]; then
  echo '{{"ok":true}}'
  exit 0
fi
exit 0
"#,
            log = log_file.display(),
            state = state_file.display()
        );
        std::fs::write(&app_bin, app_script).unwrap();
        std::fs::set_permissions(&app_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let env = ResolvedEnv {
            home_dir: dir.path().to_path_buf(),
            path: format!("{}:/usr/bin:/bin", bin_dir.display()),
            pm_home_env: None,
            ledger_home: dir.path().join(".dudu"),
            hc_path: Some(hc_bin),
            hc_version: Some("0.1.0".to_string()),
            python: None,
        ..Default::default()
        };
        let core = HostCore::new_with_env(env);

        let res = hc_attach_remote_space_core(
            &core,
            "dev".to_string(),
            "t4k2".to_string(),
            "Dudu Stack".to_string(),
            Some("dudu-stack".to_string()),
            None,
        )
        .await
        .expect("attach remote space should succeed");

        assert!(res.ok);
        assert!(res.space_id.starts_with("sp"));
        assert_eq!(res.space_id.len(), 34);
        assert!(res.tab_id.starts_with("tb"));
        assert_eq!(res.tab_id.len(), 34);
        assert_eq!(res.qualified_space_id, format!("dev/{}", res.space_id));
        assert_eq!(res.terminal, "dev/t4k2");
        assert!(res.space_renamed);
        assert!(res.tab_renamed);
        assert!(res.set_space_ok);

        let calls = std::fs::read_to_string(&log_file).unwrap();
        assert!(calls.contains(&format!(
            "HC: label --json -- dev/t4k2 herdr.space={} herdr.tab={}",
            res.space_id, res.tab_id
        )));
        assert!(calls.contains("APP: do space.rename"));
        assert!(calls.contains("Dudu Stack"));
        assert!(calls.contains("APP: do tab.rename"));
        assert!(calls.contains("PM-Dudu Stack"));
        assert!(calls.contains("HC: exec --on dev"));
        assert!(calls.contains("set-space"));
        assert!(calls.contains(&res.space_id));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_hc_attach_remote_space_fails_when_hc_label_fails() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();

        let hc_bin = bin_dir.join("hc");
        std::fs::write(&hc_bin, "#!/bin/sh\necho 'terminal not found' >&2\nexit 1\n").unwrap();
        std::fs::set_permissions(&hc_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let env = ResolvedEnv {
            home_dir: dir.path().to_path_buf(),
            path: format!("{}:/usr/bin:/bin", bin_dir.display()),
            pm_home_env: None,
            ledger_home: dir.path().join(".dudu"),
            hc_path: Some(hc_bin),
            hc_version: Some("0.1.0".to_string()),
            python: None,
        ..Default::default()
        };
        let core = HostCore::new_with_env(env);

        let err = hc_attach_remote_space_core(
            &core,
            "dev".to_string(),
            "t999".to_string(),
            "Broken".to_string(),
            Some("broken".to_string()),
            None,
        )
        .await
        .expect_err("label failure must return error");
        assert!(err.contains("terminal not found"));
    }

    #[test]
    fn test_parse_hc_list_payload_full_and_compact_and_array() {
        // Full RPC terminal.list payload
        let full_json = r#"{
            "hidden_finished": 4,
            "machines": [{
                "name": "dev",
                "target": "dev",
                "id": "abc",
                "host": "worker-1",
                "version": "0.1.22",
                "state": "connected"
            }],
            "terminals": [{
                "address": "t1h",
                "argv": ["/bin/zsh", "-l"],
                "cwd": "/Users/user/project/repos/dudu",
                "state": "live",
                "created_ms": 1794405328693,
                "labels": {"where": "pm-hub"},
                "status": {"state": "working", "app": "claude"}
            }]
        }"#;
        let parsed_full = parse_hc_list_payload(full_json).unwrap();
        assert_eq!(parsed_full.hidden_finished, Some(4));
        assert_eq!(parsed_full.machines.len(), 1);
        assert_eq!(parsed_full.machines[0].host, "worker-1");
        assert_eq!(parsed_full.terminals[0].address, "t1h");
        assert_eq!(
            parsed_full.terminals[0]
                .status
                .as_ref()
                .unwrap()
                .state
                .as_str(),
            "working"
        );

        // Compact CLI `hc ls --json` payload (with string `status` and null `labels`)
        let compact_json = r#"{
            "hidden_finished": 2,
            "machines": [{"name": "dev", "state": "connected"}],
            "terminals": [{"address": "t2", "agent": "claude-code", "cwd": "/repo", "state": "live", "status": "done", "labels": null, "turn": 5, "where": "dudu / PM"}]
        }"#;
        let parsed_compact = parse_hc_list_payload(compact_json).unwrap();
        assert_eq!(parsed_compact.terminals[0].address, "t2");
        assert_eq!(
            parsed_compact.terminals[0]
                .status
                .as_ref()
                .map(|s| s.state.as_str()),
            Some("done")
        );
        assert_eq!(
            parsed_compact.terminals[0]
                .labels
                .get("where")
                .map(String::as_str),
            Some("dudu / PM")
        );
        assert_eq!(
            parsed_compact.terminals[0]
                .labels
                .get("agent")
                .map(String::as_str),
            Some("claude-code")
        );

        // Array fallback
        let arr_json = r#"[{"address": "t9", "cwd": "/tmp", "state": "finished"}]"#;
        let parsed_arr = parse_hc_list_payload(arr_json).unwrap();
        assert_eq!(parsed_arr.terminals.len(), 1);
        assert!(parsed_arr.machines.is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_hc_put_core_expands_tilde_normalizes_terminal_and_rejects_missing_file() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let shot = dir.path().join("image.png");
        std::fs::write(&shot, b"\x89PNG\r\n\x1a\nfake").unwrap();

        let calls_log = dir.path().join("hc_put_calls.log");
        let mock_hc = dir.path().join("hc");
        std::fs::write(
            &mock_hc,
            format!(
                "#!/bin/sh\n\
                 printf '%s\\n' \"$*\" >> '{}'\n\
                 printf '{{\"path\":\"/remote/files/%s\"}}\\n' \"$(basename \"$5\")\"\n",
                calls_log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&mock_hc, std::fs::Permissions::from_mode(0o755)).unwrap();

        let env = ResolvedEnv {
            home_dir: dir.path().to_path_buf(),
            path: "/usr/bin:/bin".to_string(),
            pm_home_env: None,
            ledger_home: dir.path().join(".dudu"),
            hc_path: Some(mock_hc),
            hc_version: Some("0.1.22".to_string()),
            python: None,
            ..Default::default()
        };
        let core = HostCore::new_with_env(env);

        // 1) Normalizes `hc:dev/dev/t2` -> `dev/t2` and expands `~/image.png`
        let res = hc_put_core(
            &core,
            "hc:dev/dev/t2".to_string(),
            "~/image.png".to_string(),
        )
        .await
        .expect("hc_put_core should succeed for existing tilde path");
        assert_eq!(res.get("path").and_then(|v| v.as_str()), Some("/remote/files/image.png"));

        let logged = std::fs::read_to_string(&calls_log).unwrap();
        assert_eq!(
            logged.trim(),
            format!("put --json -- dev/t2 {}", shot.display())
        );

        // 2) Rejects non-existent file immediately before calling `hc`
        let missing_err = hc_put_core(
            &core,
            "dev/t2".to_string(),
            dir.path().join("ghost.png").to_string_lossy().into_owned(),
        )
        .await
        .expect_err("missing local file must fail");
        assert!(missing_err.contains("attachment file does not exist"));

        // 3) Rejects empty terminal
        let empty_term_err = hc_put_core(
            &core,
            "   ".to_string(),
            shot.to_string_lossy().into_owned(),
        )
        .await
        .expect_err("empty terminal must fail");
        assert!(empty_term_err.contains("non-empty terminal"));
    }

    #[test]
    fn test_hc_put_and_send_args_match_real_hc_cli_help() {
        let home = crate::shell_env::detect_home_dir();
        let path_env = crate::shell_env::augment_path(std::env::var("PATH").ok().as_deref(), &home);
        let Some(hc_bin) = crate::shell_env::find_executable_in_path("hc", &path_env) else {
            return;
        };

        let put_help = std::process::Command::new(&hc_bin)
            .args(["put", "--help"])
            .output()
            .expect("hc put --help should run");
        assert!(put_help.status.success());
        let put_help_text = String::from_utf8_lossy(&put_help.stdout);
        assert!(put_help_text.contains("--json"));
        assert!(put_help_text.contains("<TERMINAL>"));
        assert!(put_help_text.contains("<FILE>"));

        let send_help = std::process::Command::new(&hc_bin)
            .args(["send", "--help"])
            .output()
            .expect("hc send --help should run");
        assert!(send_help.status.success());
        let send_help_text = String::from_utf8_lossy(&send_help.stdout);
        assert!(send_help_text.contains("--json"));
        assert!(send_help_text.contains("--force"));
        assert!(send_help_text.contains("--wait"));
        assert!(send_help_text.contains("<TERMINAL>"));
        assert!(send_help_text.contains("<TEXT>"));

        // Verify `build_hc_put_args` against the real `hc` binary with an existing temp file:
        // Must fail with `kind: "not_found"` (for fake terminal), NEVER `kind: "usage"`!
        let dir = tempfile::tempdir().unwrap();
        let tmp_img = dir.path().join("-dash-image.png");
        std::fs::write(&tmp_img, b"\x89PNG\r\n\x1a\n").unwrap();

        let put_args = build_hc_put_args(
            "t_nonexistent_unit_test_term",
            &tmp_img.to_string_lossy(),
        );
        let put_out = std::process::Command::new(&hc_bin)
            .args(&put_args)
            .output()
            .expect("hc put invocation should run");
        let put_err_str = String::from_utf8_lossy(&put_out.stderr);
        if let Ok(parsed) = serde_json::from_str::<Value>(put_err_str.trim()) {
            let kind = parsed
                .get("error")
                .and_then(|e| e.get("kind"))
                .and_then(|k| k.as_str())
                .unwrap_or("");
            assert_ne!(
                kind, "usage",
                "hc put args {:?} triggered usage error: {}",
                put_args, put_err_str
            );
        }

        // Verify `build_hc_send_args` with leading `-` text against real `hc` binary:
        // Must NOT trigger `kind: "usage"`.
        let send_args = build_hc_send_args(
            "t_nonexistent_unit_test_term",
            "- leading dash text",
            true,
            false,
        );
        let send_out = std::process::Command::new(&hc_bin)
            .args(&send_args)
            .output()
            .expect("hc send invocation should run");
        let send_err_str = String::from_utf8_lossy(&send_out.stderr);
        if let Ok(parsed) = serde_json::from_str::<Value>(send_err_str.trim()) {
            let kind = parsed
                .get("error")
                .and_then(|e| e.get("kind"))
                .and_then(|k| k.as_str())
                .unwrap_or("");
            assert_ne!(
                kind, "usage",
                "hc send args {:?} triggered usage error: {}",
                send_args, send_err_str
            );
        }
    }

    #[test]
    fn test_remote_pm_sh_prefers_advisor_capable_runtime_for_advise_and_state() {
        let advise_script = build_remote_pm_shell_script(&[
            "advise".to_string(),
            "config".to_string(),
            "--show".to_string(),
            "--json".to_string(),
        ]);
        assert!(advise_script.contains("elif [ \"$1\" = \"advise\" ]; then"));
        assert!(advise_script.contains("need_mod='pmlib.helpers.advisor'"));
        assert!(advise_script.contains("pmlib/helpers/advisor.py"));
        assert!(advise_script.contains("run_pm 'advise' 'config' '--show' '--json'"));

        let state_script = build_remote_pm_shell_script(&["state".to_string()]);
        assert!(state_script.contains("if [ \"$1\" = \"state\" ]; then"));
        assert!(state_script.contains("importlib.util.find_spec('pmlib.helpers.advisor')"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_workbench_shell_spawn_and_close_refuses_conversation_terminals() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let proj_dir = tmp.path().join("project-a");
        std::fs::create_dir_all(&proj_dir).unwrap();
        let log_path = tmp.path().join("hc_calls.log");
        let mock_hc = tmp.path().join("hc");

        std::fs::write(
            &mock_hc,
            format!(
                r#"#!/bin/sh
printf '%s\n' "$*" >> '{}'
cmd="$1"
shift
case "$cmd" in
  run)
    printf '{{"address":"t91","agent":"sh","cwd":"{}","state":"live","turn":0}}\n'
    ;;
  get)
    # args: --json <target>
    target="$2"
    if [ "$target" = "t91" ] || [ "$target" = "remote-a/t91" ]; then
      printf '{{"address":"%s","argv":["zsh"],"cwd":"{}","state":"live","created_ms":1000,"labels":{{"dudu_workbench_shell":"1","dudu_project":"project-a"}}}}\n' "$target"
    elif [ "$target" = "t10" ]; then
      printf '{{"address":"t10","argv":["claude"],"cwd":"{}","state":"live","created_ms":1000,"labels":{{"pm":"project-a"}}}}\n'
    else
      printf '{{"error":{{"kind":"not_found"}}}}\n' >&2
      exit 1
    fi
    ;;
  kill|rm)
    printf '{{"ok":true}}\n'
    ;;
  *)
    exit 2
    ;;
esac
"#,
                log_path.display(),
                proj_dir.display(),
                proj_dir.display(),
                proj_dir.display(),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&mock_hc, std::fs::Permissions::from_mode(0o755)).unwrap();

        let env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: "/usr/bin:/bin".to_string(),
            hc_path: Some(mock_hc),
            ..Default::default()
        };
        let core = HostCore::new_with_env(env);

        // Local spawn succeeds with workbench shell label and project cwd
        let spawned = hc_spawn_workbench_shell_core(
            &core,
            Some(proj_dir.to_string_lossy().into_owned()),
            None,
            Some("project-a".to_string()),
        )
        .await
        .unwrap();
        assert_eq!(spawned.address, "t91");
        assert_eq!(spawned.cwd, proj_dir.to_string_lossy());

        // Remote spawn qualifies returned address with machine prefix
        let remote_spawned = hc_spawn_workbench_shell_core(
            &core,
            Some("/workspace/project-a".to_string()),
            Some("remote-a".to_string()),
            Some("project-a".to_string()),
        )
        .await
        .unwrap();
        assert_eq!(remote_spawned.address, "remote-a/t91");

        // Verify workbench shell ownership: allows matching project, rejects wrong project and PM terminals
        let verified = hc_verify_workbench_shell_core(
            &core,
            "t91".to_string(),
            Some("project-a".to_string()),
        )
        .await
        .unwrap();
        assert_eq!(verified.address, "t91");

        let wrong_proj_err = hc_verify_workbench_shell_core(
            &core,
            "t91".to_string(),
            Some("project-b".to_string()),
        )
        .await
        .unwrap_err();
        assert!(wrong_proj_err.starts_with("access denied:"), "unexpected err: {wrong_proj_err}");

        let pm_verify_err = hc_verify_workbench_shell_core(
            &core,
            "t10".to_string(),
            Some("project-a".to_string()),
        )
        .await
        .unwrap_err();
        assert!(pm_verify_err.starts_with("access denied:"), "unexpected err: {pm_verify_err}");

        // Refuses to close a PM/worker conversation terminal or a shell from another project!
        let err = hc_close_workbench_shell_core(&core, "t10".to_string(), Some("project-a".to_string()))
            .await
            .unwrap_err();
        assert!(err.starts_with("access denied:"), "unexpected err: {err}");

        let cross_close_err = hc_close_workbench_shell_core(
            &core,
            "t91".to_string(),
            Some("project-b".to_string()),
        )
        .await
        .unwrap_err();
        assert!(
            cross_close_err.starts_with("access denied:"),
            "unexpected err: {cross_close_err}"
        );

        // Omitting `project` when closing or verifying a project-owned workbench shell MUST also be rejected!
        let missing_proj_verify_err = hc_verify_workbench_shell_core(
            &core,
            "t91".to_string(),
            None,
        )
        .await
        .unwrap_err();
        assert!(
            missing_proj_verify_err.starts_with("access denied:"),
            "unexpected err: {missing_proj_verify_err}"
        );
        let missing_proj_close_err = hc_close_workbench_shell_core(
            &core,
            "t91".to_string(),
            None,
        )
        .await
        .unwrap_err();
        assert!(
            missing_proj_close_err.starts_with("access denied:"),
            "unexpected err: {missing_proj_close_err}"
        );

        // Cleanly closes a dedicated workbench shell matching project ownership
        let closed = hc_close_workbench_shell_core(&core, "t91".to_string(), Some("project-a".to_string()))
            .await
            .unwrap();
        assert_eq!(closed.code, 0);

        // Already-gone terminal close is idempotent
        let gone = hc_close_workbench_shell_core(&core, "t999".to_string(), None)
            .await
            .unwrap();
        assert_eq!(gone.code, 0);

        let calls = std::fs::read_to_string(&log_path).unwrap();
        assert!(calls.contains("run --bg --json --no-parent --no-notify --rm --cwd"));
        assert!(calls.contains("--on remote-a"));
        assert!(calls.contains("--label dudu_workbench_shell=1"));
        assert!(calls.contains("--label dudu_project=project-a"));
        assert!(calls.contains("kill --json t91"));
        assert!(!calls.contains("kill --json t10"));
    }

    #[test]
    fn test_qualify_hc_terminal_strips_hc_prefix_and_deduplicates_machine() {
        assert_eq!(qualify_hc_terminal(None, "hc:t274"), "t274");
        assert_eq!(qualify_hc_terminal(None, "HC: t274"), "t274");
        assert_eq!(qualify_hc_terminal(Some("host-a"), "hc:t274"), "host-a/t274");
        assert_eq!(
            qualify_hc_terminal(Some("host-a"), "hc:host-a/t274"),
            "host-a/t274"
        );
        assert_eq!(
            qualify_hc_terminal(Some("host-a"), "host-a/host-a/t274"),
            "host-a/t274"
        );
        assert_eq!(qualify_hc_terminal(Some("host-a"), "hc:  "), "");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_hc_read_core_normalizes_hc_prefix_and_rejects_empty() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let log_file = dir.path().join("hc-read.log");
        let hc_bin = dir.path().join("hc");
        let script = format!(
            r#"#!/bin/sh
echo "$*" >> "{log}"
echo '{{"text":"helper screen output","complete":true,"how":"screen","why":null}}'
"#,
            log = log_file.display()
        );
        std::fs::write(&hc_bin, script).unwrap();
        std::fs::set_permissions(&hc_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: dir.path().to_path_buf(),
            ledger_home: dir.path().to_path_buf(),
            hc_path: Some(hc_bin),
            ..Default::default()
        });

        let local = hc_read_core(&core, "hc:t274".to_string(), Some(120))
            .await
            .expect("local hc: prefix should normalize");
        assert_eq!(local.text, "helper screen output");

        let remote = hc_read_core(&core, "hc:host-a/t274".to_string(), Some(120))
            .await
            .expect("remote hc: prefix should normalize");
        assert_eq!(remote.text, "helper screen output");

        let err = hc_read_core(&core, "hc:  ".to_string(), Some(120))
            .await
            .expect_err("empty terminal must error");
        assert!(err.contains("requires a non-empty terminal address"));

        let logged = std::fs::read_to_string(&log_file).unwrap();
        let lines: Vec<&str> = logged.lines().collect();
        assert_eq!(
            lines,
            vec![
                "read --json --lines 120 t274",
                "read --json --lines 120 host-a/t274",
            ]
        );
    }
}
