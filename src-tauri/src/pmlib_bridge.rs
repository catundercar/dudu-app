mod approvals;
mod helper_session;
mod pm_switch;
pub(crate) mod quick;

pub use approvals::{
    pm_approval_decide_core, pm_approval_get_core, ApprovalChannel, ApprovalDecideRequest,
    ApprovalGetRequest,
};
pub use helper_session::{
    pm_helper_session_core, HelperSessionHint, HelperSessionQuery,
};

/// Safely normalizes a raw agent/session `kind` string that may contain a full launch command,
/// CLI flags, or an executable path (e.g. `"agy --flag --model foo"`, `"/usr/local/bin/agy --flag"`,
/// `'"/opt/My Tools/claude" --flag'`, `"C:\\Tools\\codex.exe --flag"`).
///
/// Rules:
/// 1. Trim whitespace; empty input returns `""`.
/// 2. Extract the first command token (respecting a leading `"` or `'` quoted executable path).
/// 3. Take the executable basename after the last `/` or `\`, lowercase it, and strip a trailing
///    `.exe` / `.cmd` / `.bat` suffix.
/// 4. Map known aliases (`antigravity` -> `agy`, `claude-code`/`claude_code` -> `claude`,
///    `openai-codex` -> `codex`, `pi` -> `pi`).
/// 5. Preserve non-empty unknown/malformed inputs as non-empty lowercased tokens so callers
///    fail closed instead of treating them as omitted.
pub(crate) fn normalize_session_kind(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let first_token = if let Some(first_ch) = trimmed.chars().next().filter(|&c| c == '"' || c == '\'') {
        let rest = &trimmed[first_ch.len_utf8()..];
        let inner = match rest.find(first_ch) {
            Some(end) => rest[..end].trim(),
            None => rest.trim().split_whitespace().next().unwrap_or(""),
        };
        if inner.is_empty() {
            return trimmed.to_ascii_lowercase();
        }
        inner
    } else {
        match trimmed.split_whitespace().next() {
            Some(tok) if !tok.is_empty() => tok,
            _ => return String::new(),
        }
    };

    let raw_base = match first_token.rfind(['/', '\\']) {
        Some(idx) => &first_token[idx + 1..],
        None => first_token,
    };
    let lower_base = raw_base.to_ascii_lowercase();
    let stripped = lower_base
        .strip_suffix(".exe")
        .or_else(|| lower_base.strip_suffix(".cmd"))
        .or_else(|| lower_base.strip_suffix(".bat"))
        .unwrap_or(&lower_base);

    if stripped.is_empty() {
        return first_token.to_ascii_lowercase();
    }

    match stripped {
        "agy" | "antigravity" => "agy".to_string(),
        "claude" | "claude-code" | "claude_code" => "claude".to_string(),
        "codex" | "openai-codex" => "codex".to_string(),
        "pi" => "pi".to_string(),
        other => other.to_string(),
    }
}

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::Deserialize;
use serde_json::{json, Map, Value};
use tauri::State;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;
use tokio::task::JoinSet;

use crate::hc_client::{
    build_remote_pm_shell_script, list_connected_hc_machines, run_hc_remote_exec,
};
use crate::host_core::HostCore;
use crate::rpc_children::{RpcChild, RpcChildren};
use crate::shell_env::{PythonRuntime, ResolvedEnv};
use crate::types::{BootstrapInfo, CommandResult};
use crate::AppState;

/// Format a single line-delimited JSON-RPC 2.0 request for `python -m pmlib rpc`.
pub fn format_rpc_request_line(id: u64, method: &str, params: Value) -> String {
    let payload = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    let mut line = serde_json::to_string(&payload).expect("valid JSON-RPC request");
    line.push('\n');
    line
}

/// Normalize a JSON-RPC 2.0 response line from `pmlib rpc`.
/// Returns `Ok(Some(result))` if `id` matches, `Ok(None)` if line is for a different id or notification,
/// or `Err(RpcCallError)` on JSON-RPC error.
#[derive(Debug, Clone, PartialEq)]
pub enum RpcCallError {
    Protocol(String),
    InvalidParams(String),
    Identity(String),
    Domain { code: i64, message: String, data: Option<Value> },
}

impl std::fmt::Display for RpcCallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RpcCallError::Protocol(m) => write!(f, "{}", m),
            RpcCallError::InvalidParams(m) | RpcCallError::Identity(m) => write!(f, "{}", m),
            RpcCallError::Domain { message, data, .. } => {
                if let Some(d) = data {
                    if !d.is_null() {
                        return write!(f, "{}: {}", message, d);
                    }
                }
                write!(f, "{}", message)
            }
        }
    }
}

pub fn parse_rpc_response_line(expected_id: u64, line: &str) -> Result<Option<Value>, RpcCallError> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let msg: Value = serde_json::from_str(trimmed)
        .map_err(|e| RpcCallError::Protocol(format!("invalid JSON-RPC line: {}", e)))?;

    let Some(resp_id) = msg.get("id").and_then(|v| v.as_u64()) else {
        return Ok(None);
    };
    if resp_id != expected_id {
        return Ok(None);
    }

    if let Some(err) = msg.get("error") {
        let code = err.get("code").and_then(|c| c.as_i64()).unwrap_or(-32000);
        let message = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("pmlib rpc error")
            .to_string();
        let data = err.get("data").cloned();
        if code == -32602
            || message.contains("invalid_params")
            || message.contains("Invalid params")
            || message.contains("object has no attribute")
        {
            return Err(RpcCallError::InvalidParams(message));
        }
        return Err(RpcCallError::Domain {
            code,
            message,
            data,
        });
    }

    Ok(Some(msg.get("result").cloned().unwrap_or(Value::Null)))
}

/// Extract the JSON payload from a `cli` RPC result (handles both direct JSON payloads
/// and `{ code, stdout, stderr }` envelopes if wrapped).
pub fn unwrap_cli_rpc_result(val: Value) -> Result<Value, String> {
    if let Value::Object(ref map) = val {
        let looks_like_envelope = map.contains_key("code")
            && map.contains_key("stdout")
            && !map.contains_key("pms")
            && !map.contains_key("tasks");
        if looks_like_envelope {
            let code = map.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
            let stdout = map.get("stdout").and_then(|s| s.as_str()).unwrap_or("");
            let stderr = map.get("stderr").and_then(|s| s.as_str()).unwrap_or("");
            if code != 0 {
                let err_msg = if !stderr.trim().is_empty() {
                    stderr.trim().to_string()
                } else if !stdout.trim().is_empty() {
                    stdout.trim().to_string()
                } else {
                    format!("pmlib cli exited with code {}", code)
                };
                return Err(err_msg);
            }
            if let Some(data) = map.get("data").filter(|d| !d.is_null()) {
                return Ok(data.clone());
            }
            if let Some(j) = map.get("json").filter(|d| !d.is_null()) {
                return Ok(j.clone());
            }
            let trimmed = stdout.trim();
            if trimmed.is_empty() {
                return Ok(Value::Null);
            }
            return serde_json::from_str::<Value>(trimmed)
                .or_else(|_| Ok(Value::String(stdout.to_string())));
        }
    }
    Ok(val)
}

fn configure_python_env_with_override(
    cmd: &mut Command,
    env: &ResolvedEnv,
    py: &PythonRuntime,
    pythonpath_override: Option<&Path>,
) {
    let eff_path = quick::effective_python_path(env);
    cmd.env("PATH", &eff_path)
        .env("PYTHONUTF8", "1")
        .env("PYTHONUNBUFFERED", "1")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env_remove("HC_TERMINAL_ID")
        .env_remove("HERDR_PANE_ID");

    if let Some(ref pm_home) = env.pm_home_env {
        cmd.env("PM_HOME", pm_home);
    }

    let mut pp_entries = Vec::new();
    if let Some(override_pp) = pythonpath_override {
        pp_entries.push(override_pp.to_string_lossy().into_owned());
    } else if let Some(ref discovered_pp) = py.pythonpath {
        pp_entries.push(discovered_pp.to_string_lossy().into_owned());
    }
    if let Ok(existing) = std::env::var("PYTHONPATH") {
        if !existing.trim().is_empty() {
            pp_entries.push(existing);
        }
    }
    if !pp_entries.is_empty() {
        let sep = crate::shell_env::PATH_ENV_SEP.to_string();
        cmd.env("PYTHONPATH", pp_entries.join(&sep));
    }
    crate::shell_env::hide_console_window(cmd);
}

fn configure_python_env(cmd: &mut Command, env: &ResolvedEnv, py: &PythonRuntime) {
    configure_python_env_with_override(cmd, env, py, None);
}

const DEFAULT_RELOAD_CHECK_INTERVAL: Duration = Duration::from_millis(2500);
const MAX_FINGERPRINT_WALK_DEPTH: usize = 12;

/// Lightweight fingerprint of on-disk `pmlib` / `pm.py` Python sources used to
/// auto-restart the persistent `python -m pmlib rpc` sidecar when code updates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PmlibSourceFingerprint {
    pub file_count: usize,
    pub max_mtime_secs: u64,
    pub max_mtime_nanos: u32,
    pub digest: u64,
}

fn push_unique_watch_path(out: &mut Vec<PathBuf>, seen: &mut HashSet<PathBuf>, path: PathBuf) {
    let key = path.canonicalize().unwrap_or_else(|_| path.clone());
    if seen.insert(key) {
        out.push(path);
    }
}

/// Resolve the on-disk `pmlib` package directory (and adjacent `pm.py`) that
/// `configure_python_env` will load for the persistent sidecar.
pub fn resolve_pmlib_watch_targets(py: &PythonRuntime) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    if let Some(ref discovered_pp) = py.pythonpath {
        let pkg_dir = discovered_pp.join("pmlib");
        push_unique_watch_path(&mut out, &mut seen, pkg_dir);
        let sibling_pm = discovered_pp.join("pm.py");
        if sibling_pm.is_file() {
            push_unique_watch_path(&mut out, &mut seen, sibling_pm);
        }
        if let Some(ref pkg_dir) = py.pmlib_package_dir {
            push_unique_watch_path(&mut out, &mut seen, pkg_dir.clone());
        }
        return out;
    }

    if let Some(ref pkg_dir) = py.pmlib_package_dir {
        push_unique_watch_path(&mut out, &mut seen, pkg_dir.clone());
        if let Some(parent) = pkg_dir.parent() {
            let sibling_pm = parent.join("pm.py");
            if sibling_pm.is_file() {
                push_unique_watch_path(&mut out, &mut seen, sibling_pm);
            }
        }
    }

    if let Ok(existing) = std::env::var("PYTHONPATH") {
        for raw_entry in existing.split(crate::shell_env::PATH_ENV_SEP) {
            let trimmed = raw_entry.trim();
            if trimmed.is_empty() {
                continue;
            }
            let root = Path::new(trimmed);
            let pkg = root.join("pmlib");
            if pkg.is_dir() {
                push_unique_watch_path(&mut out, &mut seen, pkg);
                let sibling_pm = root.join("pm.py");
                if sibling_pm.is_file() {
                    push_unique_watch_path(&mut out, &mut seen, sibling_pm);
                }
            }
        }
    }

    if let Some(ref fb_pm) = py.fallback_pm_py {
        if fb_pm.is_file() {
            push_unique_watch_path(&mut out, &mut seen, fb_pm.clone());
            if out.len() == 1 {
                if let Some(parent) = fb_pm.parent() {
                    let sibling_pkg = parent.join("pmlib");
                    if sibling_pkg.is_dir() {
                        push_unique_watch_path(&mut out, &mut seen, sibling_pkg);
                    }
                }
            }
        }
    }

    out
}

fn collect_py_file_stats(
    path: &Path,
    depth: usize,
    entries: &mut Vec<(String, u64, u64, u32)>,
) {
    if depth > MAX_FINGERPRINT_WALK_DEPTH {
        return;
    }
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if meta.is_file() {
        if path.extension().and_then(|e| e.to_str()) == Some("py") {
            let (secs, nanos) = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| (d.as_secs(), d.subsec_nanos()))
                .unwrap_or((0, 0));
            entries.push((path.to_string_lossy().into_owned(), meta.len(), secs, nanos));
        }
        return;
    }
    if !meta.is_dir() {
        return;
    }
    let Ok(read_dir) = std::fs::read_dir(path) else {
        return;
    };
    for item in read_dir.flatten() {
        let name = item.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with('.') || name_str == "__pycache__" {
            continue;
        }
        let Ok(ft) = item.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let child_path = item.path();
        if ft.is_dir() {
            collect_py_file_stats(&child_path, depth + 1, entries);
        } else if ft.is_file() && child_path.extension().and_then(|e| e.to_str()) == Some("py") {
            if let Ok(cmeta) = item.metadata() {
                let (secs, nanos) = cmeta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| (d.as_secs(), d.subsec_nanos()))
                    .unwrap_or((0, 0));
                entries.push((
                    child_path.to_string_lossy().into_owned(),
                    cmeta.len(),
                    secs,
                    nanos,
                ));
            }
        }
    }
}

/// Compute a deterministic, lightweight fingerprint over all `.py` files under `targets`.
pub fn compute_pmlib_source_fingerprint(targets: &[PathBuf]) -> Option<PmlibSourceFingerprint> {
    if targets.is_empty() {
        return None;
    }
    let mut entries: Vec<(String, u64, u64, u32)> = Vec::new();
    for target in targets {
        collect_py_file_stats(target, 0, &mut entries);
    }
    if entries.is_empty() {
        return None;
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    let mut hash: u64 = 0xcbf29ce484222325;
    let fnv_mix = |h: &mut u64, bytes: &[u8]| {
        for &b in bytes {
            *h ^= u64::from(b);
            *h = h.wrapping_mul(0x100000001b3);
        }
    };

    let mut max_mtime_secs = 0u64;
    let mut max_mtime_nanos = 0u32;
    for (path, len, secs, nanos) in &entries {
        if *secs > max_mtime_secs || (*secs == max_mtime_secs && *nanos > max_mtime_nanos) {
            max_mtime_secs = *secs;
            max_mtime_nanos = *nanos;
        }
        fnv_mix(&mut hash, path.as_bytes());
        fnv_mix(&mut hash, &[0xff]);
        fnv_mix(&mut hash, &len.to_le_bytes());
        fnv_mix(&mut hash, &secs.to_le_bytes());
        fnv_mix(&mut hash, &nanos.to_le_bytes());
    }

    Some(PmlibSourceFingerprint {
        file_count: entries.len(),
        max_mtime_secs,
        max_mtime_nanos,
        digest: hash,
    })
}

async fn compute_pmlib_fingerprint_async(targets: Vec<PathBuf>) -> Option<PmlibSourceFingerprint> {
    if targets.is_empty() {
        return None;
    }
    tokio::task::spawn_blocking(move || compute_pmlib_source_fingerprint(&targets))
        .await
        .ok()
        .flatten()
}

#[derive(Debug, PartialEq, Eq)]
struct BuildIdentity {
    source_sha: String,
    build_id: String,
    capabilities: BTreeSet<String>,
}

impl BuildIdentity {
    fn read(value: &Value, origin: &str) -> Result<Option<Self>, String> {
        if ["source_sha", "build_id", "capabilities"].iter().all(|k| value.get(k).is_none()) {
            return Ok(None); // v1 before H3
        }
        let string_field = |key: &str| value[key].as_str()
            .map(str::to_owned)
            .ok_or_else(|| format!("pmlib {origin}: {key} must be a string"));
        let capabilities = value["capabilities"].as_array()
            .ok_or_else(|| format!("pmlib {origin}: capabilities must be an array of strings"))?
            .iter()
            .map(|c| c.as_str().filter(|s| !s.trim().is_empty()).map(str::to_owned)
                .ok_or_else(|| format!("pmlib {origin}: capabilities must contain nonempty strings")))
            .collect::<Result<_, _>>()?;
        let identity = Self {
            source_sha: string_field("source_sha")?,
            build_id: string_field("build_id")?,
            capabilities,
        };
        if identity.source_sha.len() != 64
            || !identity.source_sha.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            || identity.build_id != format!("sha256:{}", identity.source_sha)
        {
            return Err(format!("pmlib {origin}: inconsistent build identity {identity:?}"));
        }
        Ok(Some(identity))
    }

    fn warning(identity: Option<&Self>, origin: &str) -> Option<String> {
        #[derive(Deserialize)]
        struct BackendPin {
            source_sha: String,
            dudu_commit: String,
            capabilities: BTreeSet<String>,
        }
        static PIN: std::sync::LazyLock<BackendPin> = std::sync::LazyLock::new(|| {
            serde_json::from_str(include_str!("../../scripts/backend-source.lock.json")).expect("backend pin")
        });
        let Some(identity) = identity else {
            return Some(format!("pmlib {origin}: backend did not report a build identity (legacy v1)"));
        };
        (identity.source_sha != PIN.source_sha || identity.capabilities != PIN.capabilities).then(|| format!(
            "pmlib {origin}: expected source_sha {} and capabilities {:?} (dudu {}), received {} with {:?}",
            PIN.source_sha, PIN.capabilities, PIN.dudu_commit, identity.build_id, identity.capabilities
        ))
    }
}

pub(crate) fn state_identity_warning(value: &Value, origin: &str) -> Result<Option<String>, String> {
    let identity = BuildIdentity::read(value, origin)?;
    Ok(BuildIdentity::warning(identity.as_ref(), origin))
}

type RpcRoundtrip = (u64, Result<Result<Value, RpcCallError>, tokio::time::error::Elapsed>);

struct PmlibRpcProcess {
    child: RpcChild,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: AtomicU64,
    ping_identity: Option<BuildIdentity>,
    handshaken: bool,
    source_fingerprint: Option<PmlibSourceFingerprint>,
    last_fingerprint_check: Instant,
}

struct RpcUnsupportedMark {
    fingerprint: Option<PmlibSourceFingerprint>,
    checked_at: Instant,
}

struct PmlibRpcState {
    proc: Option<PmlibRpcProcess>,
    unsupported: Option<RpcUnsupportedMark>,
}

async fn stop_sidecar_gracefully(proc: PmlibRpcProcess) {
    // Closing stdin delivers EOF to `python -m pmlib rpc`, letting it flush and exit cleanly.
    drop(proc.stdin);
    let wait_res = tokio::time::timeout(Duration::from_millis(500), proc.child.wait()).await;
    if !matches!(wait_res, Ok(Ok(_))) {
        let _ = proc.child.kill().await;
    }
}

pub struct PmlibRpcManager {
    children: Arc<RpcChildren>,
    inner: Mutex<PmlibRpcState>,
    cli_prefers_array_params: AtomicBool,
    rpc_unsupported: AtomicBool,
    reload_check_interval: Duration,
}

impl PmlibRpcManager {
    pub fn new() -> Self {
        Self::with_children(Arc::default())
    }

    pub fn with_reload_check_interval(reload_check_interval: Duration) -> Self {
        Self {
            reload_check_interval,
            ..Self::with_children(Arc::default())
        }
    }

    pub(crate) fn with_children(children: Arc<RpcChildren>) -> Self {
        Self {
            children,
            inner: Mutex::new(PmlibRpcState {
                proc: None,
                unsupported: None,
            }),
            cli_prefers_array_params: AtomicBool::new(false),
            rpc_unsupported: AtomicBool::new(false),
            reload_check_interval: DEFAULT_RELOAD_CHECK_INTERVAL,
        }
    }

    pub fn reset_availability(&self) {
        self.rpc_unsupported.store(false, Ordering::SeqCst);
    }

    pub async fn shutdown(&self) {
        let mut guard = self.inner.lock().await;
        guard.unsupported = None;
        if let Some(proc) = guard.proc.take() {
            stop_sidecar_gracefully(proc).await;
        }
    }

    fn spawn_sidecar(
        &self,
        env: &ResolvedEnv,
        py: &PythonRuntime,
        source_fingerprint: Option<PmlibSourceFingerprint>,
    ) -> Result<PmlibRpcProcess, String> {
        let mut cmd = Command::new(&py.python_path);
        cmd.args(["-m", "pmlib", "rpc"]);
        configure_python_env(&mut cmd, env, py);

        let (child, stdin, stdout) = self.children.spawn(&mut cmd)
            .map_err(|e| format!("failed to spawn pmlib rpc sidecar: {e}"))?;

        Ok(PmlibRpcProcess {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: AtomicU64::new(1),
            ping_identity: None,
            handshaken: false,
            source_fingerprint,
            last_fingerprint_check: Instant::now(),
        })
    }

    async fn execute_roundtrip(
        proc: &mut PmlibRpcProcess,
        method: &str,
        params: &Value,
    ) -> RpcRoundtrip {
        let id = proc.next_id.fetch_add(1, Ordering::Relaxed);
        let req_line = format_rpc_request_line(id, method, params.clone());

        let call_res = tokio::time::timeout(Duration::from_secs(15), async {
            proc.stdin
                .write_all(req_line.as_bytes())
                .await
                .map_err(|e| RpcCallError::Protocol(format!("pmlib rpc write failed: {}", e)))?;
            proc.stdin
                .flush()
                .await
                .map_err(|e| RpcCallError::Protocol(format!("pmlib rpc flush failed: {}", e)))?;

            loop {
                let mut line = String::new();
                let n = proc
                    .stdout
                    .read_line(&mut line)
                    .await
                    .map_err(|e| RpcCallError::Protocol(format!("pmlib rpc read failed: {}", e)))?;
                if n == 0 {
                    return Err(RpcCallError::Protocol("pmlib rpc EOF".to_string()));
                }
                match parse_rpc_response_line(id, &line)? {
                    Some(result) => return Ok(result),
                    None => continue,
                }
            }
        })
        .await;

        (id, call_res)
    }

    async fn request(proc: &mut PmlibRpcProcess, method: &str, params: &Value) -> RpcRoundtrip {
        // Keep the handshake and request on the same locked pipe, even after a restart.
        if !proc.handshaken {
            let (id, ping) = Self::execute_roundtrip(proc, "ping", &json!({})).await;
            match ping {
                Ok(Ok(value)) => {
                    proc.ping_identity = match BuildIdentity::read(&value, "RPC ping") {
                        Ok(identity) => identity,
                        Err(e) => return (id, Ok(Err(RpcCallError::Identity(e)))),
                    };
                    if let Some(msg) = BuildIdentity::warning(proc.ping_identity.as_ref(), "RPC ping") {
                        eprintln!("{msg}");
                    }
                    if method == "ping" {
                        proc.handshaken = true;
                        return (id, Ok(Ok(value)));
                    }
                }
                Ok(Err(RpcCallError::Domain { code: -32601, .. })) => {
                    eprintln!("pmlib RPC ping unavailable (legacy sidecar)");
                }
                other => return (id, other),
            }
            proc.handshaken = true;
        }
        let (id, result) = Self::execute_roundtrip(proc, method, params).await;
        let state = match result {
            Ok(Ok(value)) if method == "state" => value,
            other => return (id, other),
        };
        let checked = unwrap_cli_rpc_result(state).map_err(RpcCallError::Protocol).and_then(|state| {
            let identity = BuildIdentity::read(&state, "RPC state").map_err(RpcCallError::Identity)?;
            if let Some(ping) = &proc.ping_identity {
                if identity.as_ref() != Some(ping) {
                    return Err(RpcCallError::Identity(format!("pmlib RPC ping/state mismatch: ping={ping:?}, state={identity:?}")));
                }
            }
            Ok(state)
        });
        (id, Ok(checked))
    }

    pub async fn call(
        &self,
        env: &ResolvedEnv,
        py: &PythonRuntime,
        method: &str,
        params: Value,
    ) -> Result<Value, RpcCallError> {
        let watch_targets = resolve_pmlib_watch_targets(py);

        // Single-flight mutex serializes sidecar I/O, throttled fingerprint checks,
        // unsupported recovery on source change, and graceful restarts so concurrent
        // requests never stampede or drop.
        let mut guard = self.inner.lock().await;
        let mut prefetched_fp: Option<Option<PmlibSourceFingerprint>> = None;

        if self.rpc_unsupported.load(Ordering::SeqCst) {
            let should_reprobe = match guard.unsupported.as_ref() {
                Some(mark) => mark.checked_at.elapsed() >= self.reload_check_interval,
                None => true,
            };
            if !should_reprobe {
                return Err(RpcCallError::Protocol(
                    "pmlib rpc sidecar not supported by current pmlib".to_string(),
                ));
            }
            let latest_fp = compute_pmlib_fingerprint_async(watch_targets.clone()).await;
            let fp_changed = match guard.unsupported.as_ref() {
                Some(mark) => latest_fp != mark.fingerprint,
                None => false,
            };
            if fp_changed {
                // On-disk `pmlib` changed (e.g. `./install.sh` completed after a transient
                // mid-install failure): clear the sticky unsupported flag and retry cleanly.
                self.rpc_unsupported.store(false, Ordering::SeqCst);
                guard.unsupported = None;
                prefetched_fp = Some(latest_fp);
            } else {
                guard.unsupported = Some(RpcUnsupportedMark {
                    fingerprint: latest_fp,
                    checked_at: Instant::now(),
                });
                return Err(RpcCallError::Protocol(
                    "pmlib rpc sidecar not supported by current pmlib".to_string(),
                ));
            }
        } else {
            guard.unsupported = None;
        }

        // If probe saw neither `pmlib.rpc` nor `pmlib.__main__` (and watched `pmlib` tree
        // did not gain them since), skip doomed spawn until source changes.
        let rpc_appeared_on_disk = watch_targets
            .iter()
            .any(|t| t.join("rpc.py").is_file() && t.join("__main__.py").is_file());
        if (!py.has_rpc_module || !py.has_module_main) && !rpc_appeared_on_disk {
            let fp = match prefetched_fp {
                Some(fp) => fp,
                None => compute_pmlib_fingerprint_async(watch_targets.clone()).await,
            };
            self.rpc_unsupported.store(true, Ordering::SeqCst);
            guard.unsupported = Some(RpcUnsupportedMark {
                fingerprint: fp,
                checked_at: Instant::now(),
            });
            return Err(RpcCallError::Protocol("pmlib.__main__ / pmlib.rpc not installed".to_string()));
        }

        if let Some(proc) = guard.proc.as_mut() {
            if matches!(proc.child.try_wait(), Ok(Some(_))) {
                guard.proc = None;
            } else if proc.last_fingerprint_check.elapsed() >= self.reload_check_interval {
                let latest_fp = compute_pmlib_fingerprint_async(watch_targets.clone()).await;
                proc.last_fingerprint_check = Instant::now();
                if latest_fp != proc.source_fingerprint {
                    if let Some(stale) = guard.proc.take() {
                        stop_sidecar_gracefully(stale).await;
                    }
                    prefetched_fp = Some(latest_fp);
                }
            }
        }

        if guard.proc.is_none() {
            // Capture source fingerprint BEFORE spawning so any mid-spawn write triggers
            // a reload on the next check rather than pinning a stale module forever.
            let fp = match prefetched_fp {
                Some(fp) => fp,
                None => compute_pmlib_fingerprint_async(watch_targets.clone()).await,
            };
            let spawned = self.spawn_sidecar(env, py, fp)
                .map_err(RpcCallError::Protocol)?;
            guard.proc = Some(spawned);
        }

        for attempt in 0..2 {
            let proc = guard.proc.as_mut().unwrap();
            let (id, call_res) = Self::request(proc, method, &params).await;
            match call_res {
                Ok(Ok(value)) => return Ok(value),
                Ok(Err(RpcCallError::Identity(error))) => {
                    eprintln!("{error}");
                    guard.proc = None;
                    return Err(RpcCallError::Identity(error));
                }
                Ok(Err(err)) => {
                    if matches!(err, RpcCallError::Protocol(_)) {
                        let mut marked_unsupported = false;
                        if let Some(dead) = guard.proc.take() {
                            let dead_fp = dead.source_fingerprint;
                            if let Ok(Some(status)) = dead.child.try_wait() {
                                if !status.success() && id == 1 {
                                    self.rpc_unsupported.store(true, Ordering::SeqCst);
                                    guard.unsupported = Some(RpcUnsupportedMark {
                                        fingerprint: dead_fp,
                                        checked_at: Instant::now(),
                                    });
                                    marked_unsupported = true;
                                }
                            }
                            stop_sidecar_gracefully(dead).await;
                        }
                        // Retry once if a previously healthy sidecar died mid-flight (e.g. EOF / broken pipe).
                        if attempt == 0 && !marked_unsupported && id > 1 {
                            let fp = compute_pmlib_fingerprint_async(watch_targets.clone()).await;
                            let spawned = self.spawn_sidecar(env, py, fp)
                                .map_err(RpcCallError::Protocol)?;
                            guard.proc = Some(spawned);
                            continue;
                        }
                    }
                    return Err(err);
                }
                Err(_) => {
                    if let Some(hung) = guard.proc.take() {
                        let _ = hung.child.kill().await;
                    }
                    return Err(RpcCallError::Protocol(format!(
                        "pmlib rpc '{}' timed out after 15s",
                        method
                    )));
                }
            }
        }

        Err(RpcCallError::Protocol(format!(
            "pmlib rpc '{}' failed after sidecar restart",
            method
        )))
    }

    pub async fn call_cli(&self, env: &ResolvedEnv, py: &PythonRuntime, argv: &[String]) -> Result<Value, RpcCallError> {
        let raw = self.call_cli_raw(env, py, argv).await?;
        unwrap_cli_rpc_result(raw).map_err(RpcCallError::Protocol)
    }

    async fn call_cli_raw(&self, env: &ResolvedEnv, py: &PythonRuntime, argv: &[String]) -> Result<Value, RpcCallError> {
        let prefer_array = self.cli_prefers_array_params.load(Ordering::Relaxed);
        let first_params = if prefer_array {
            json!(argv)
        } else {
            json!({ "args": argv, "argv": argv })
        };

        match self.call(env, py, "cli", first_params).await {
            Ok(v) => Ok(v),
            Err(RpcCallError::InvalidParams(_)) if !prefer_array => {
                let second = self.call(env, py, "cli", json!(argv)).await?;
                self.cli_prefers_array_params.store(true, Ordering::Relaxed);
                Ok(second)
            }
            Err(e) => Err(e),
        }
    }
}

fn fallback_pm_py_has_advisor(py: &PythonRuntime) -> bool {
    py.fallback_pm_py
        .as_deref()
        .and_then(Path::parent)
        .map(|dir| dir.join("pmlib").join("helpers").join("advisor.py").is_file())
        .unwrap_or(false)
}

fn runtime_has_advisor_module(py: &PythonRuntime) -> bool {
    if let Some(ref pkg_dir) = py.pmlib_package_dir {
        return pkg_dir.join("helpers").join("advisor.py").is_file();
    }
    if let Some(ref pp) = py.pythonpath {
        return pp.join("pmlib").join("helpers").join("advisor.py").is_file();
    }
    py.has_advisor_module
}

pub(crate) fn runtime_has_quick_module(py: &PythonRuntime) -> bool {
    let check_pkg = |pkg: &Path| {
        pkg.join("quick").join("__init__.py").is_file()
            || pkg.join("quick").join("service.py").is_file()
            || pkg.join("quick.py").is_file()
    };
    if let Some(ref pkg_dir) = py.pmlib_package_dir {
        if pkg_dir.is_dir() {
            return check_pkg(pkg_dir);
        }
    }
    if let Some(ref pp) = py.pythonpath {
        let pkg_dir = pp.join("pmlib");
        if pkg_dir.is_dir() {
            return check_pkg(&pkg_dir);
        }
    }
    py.has_quick_module
}

fn runtime_has_module_main(py: &PythonRuntime) -> bool {
    if py.has_module_main {
        return true;
    }
    resolve_pmlib_watch_targets(py)
        .iter()
        .any(|t| t.join("__main__.py").is_file())
}

fn runtime_has_rpc_and_main(py: &PythonRuntime) -> bool {
    if py.has_rpc_module && py.has_module_main {
        return true;
    }
    resolve_pmlib_watch_targets(py)
        .iter()
        .any(|t| t.join("rpc.py").is_file() && t.join("__main__.py").is_file())
}

fn runtime_has_installer_module(py: &PythonRuntime) -> bool {
    if py.has_installer_module {
        return true;
    }
    resolve_pmlib_watch_targets(py)
        .iter()
        .any(|t| t.join("installer.py").is_file())
}

fn state_missing_advisor_fields(val: &Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    !matches!(obj.get("profiles"), Some(Value::Array(_)))
        || !matches!(obj.get("advisor"), Some(Value::Object(_)))
}

async fn run_fallback_pm_py_subprocess(
    env: &ResolvedEnv,
    py: &PythonRuntime,
    pm_py: &Path,
    args: &[String],
    cwd: Option<&str>,
    timeout_secs: u64,
) -> Result<CommandResult, String> {
    let mut cmd = Command::new(&py.python_path);
    cmd.arg(pm_py);
    cmd.args(args);
    configure_python_env_with_override(&mut cmd, env, py, pm_py.parent());

    if let Some(dir) = cwd {
        if !dir.trim().is_empty() {
            cmd.current_dir(dir);
        }
    }

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let out = tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
        .await
        .map_err(|_| format!("pm.py {:?} timed out after {}s", args.first(), timeout_secs))?
        .map_err(|e| format!("failed to spawn python for pm.py: {}", e))?;

    Ok(CommandResult {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

async fn run_fallback_pm_py_json(
    env: &ResolvedEnv,
    py: &PythonRuntime,
    pm_py: &Path,
    args: &[String],
    timeout_secs: u64,
) -> Result<Value, String> {
    let res = run_fallback_pm_py_subprocess(env, py, pm_py, args, None, timeout_secs).await?;
    if res.code != 0 {
        let msg = if !res.stderr.trim().is_empty() {
            res.stderr.trim().to_string()
        } else if !res.stdout.trim().is_empty() {
            res.stdout.trim().to_string()
        } else {
            format!("pm.py exited with code {}", res.code)
        };
        return Err(msg);
    }
    let trimmed = res.stdout.trim();
    if trimmed.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str::<Value>(trimmed)
        .map_err(|e| format!("failed to parse pm.py JSON output: {}", e))
}

/// Spawn `<python> -m pmlib <args...>` (or fallback `pm.py <args...>`) as a one-shot CLI subprocess.
pub async fn run_pmlib_cli_subprocess(
    env: &ResolvedEnv,
    args: &[String],
    cwd: Option<&str>,
    timeout_secs: u64,
) -> Result<CommandResult, String> {
    let py = env
        .python
        .as_ref()
        .ok_or_else(|| "Python 3.9+ was not found on this machine".to_string())?;

    let is_quick_cmd = args.first().map(String::as_str) == Some("quick");
    let is_advise_cmd = args.first().map(String::as_str) == Some("advise");
    let use_quick_pm_py_fallback =
        is_quick_cmd && !runtime_has_quick_module(py) && py.fallback_pm_py.is_some();
    let use_advise_pm_py_fallback =
        is_advise_cmd && !runtime_has_advisor_module(py) && fallback_pm_py_has_advisor(py);

    if use_quick_pm_py_fallback || use_advise_pm_py_fallback {
        let pm_py = py.fallback_pm_py.as_ref().unwrap();
        return run_fallback_pm_py_subprocess(env, py, pm_py, args, cwd, timeout_secs).await;
    }

    let mut cmd = Command::new(&py.python_path);
    let invoked_module_main = if runtime_has_module_main(py) {
        cmd.args(["-m", "pmlib"]);
        cmd.args(args);
        true
    } else if let Some(ref pm_py) = py.fallback_pm_py {
        cmd.arg(pm_py);
        cmd.args(args);
        false
    } else {
        cmd.args(["-m", "pmlib"]);
        cmd.args(args);
        true
    };
    configure_python_env(&mut cmd, env, py);

    if let Some(dir) = cwd {
        if !dir.trim().is_empty() {
            cmd.current_dir(dir);
        }
    }

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let out = tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
        .await
        .map_err(|_| format!("pmlib {:?} timed out after {}s", args.first(), timeout_secs))?
        .map_err(|e| format!("failed to spawn python for pmlib: {}", e))?;

    let result = CommandResult {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    };

    // Runtime safety net: if `-m pmlib advise ...` rejects `advise` because the mirrored `pmlib`
    // lags behind installed `pm.py`, retry transparently via `fallback_pm_py`.
    if is_advise_cmd
        && invoked_module_main
        && result.code != 0
        && result.stderr.contains("invalid choice")
        && result.stderr.contains("advise")
    {
        if let Some(ref pm_py) = py.fallback_pm_py {
            if let Ok(fallback_res) =
                run_fallback_pm_py_subprocess(env, py, pm_py, args, cwd, timeout_secs).await
            {
                return Ok(fallback_res);
            }
        }
    }

    Ok(result)
}

async fn run_pmlib_cli_json(
    env: &ResolvedEnv,
    args: &[String],
    timeout_secs: u64,
) -> Result<Value, String> {
    let res = run_pmlib_cli_subprocess(env, args, None, timeout_secs).await?;
    if res.code != 0 {
        let msg = if !res.stderr.trim().is_empty() {
            res.stderr.trim().to_string()
        } else if !res.stdout.trim().is_empty() {
            res.stdout.trim().to_string()
        } else {
            format!("pmlib exited with code {}", res.code)
        };
        return Err(msg);
    }
    let trimmed = res.stdout.trim();
    if trimmed.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str::<Value>(trimmed)
        .map_err(|e| format!("failed to parse pmlib JSON output: {}", e))
}

pub async fn app_bootstrap_core(core: &HostCore) -> Result<BootstrapInfo, String> {
    let env = core.get_or_refresh_bootstrap_env().await;
    if env.ledger_home.is_dir() {
        core.watcher.ensure_watching(&env.ledger_home);
    }
    Ok(env.to_bootstrap_info())
}

const STATE_CACHE_TTL: Duration = Duration::from_millis(1200);
const TOKENS_CACHE_TTL: Duration = Duration::from_secs(20);

pub async fn pm_state_core(core: &HostCore) -> Result<Value, String> {
    core.until_shutdown(read_pm_state(core)).await
}

async fn read_pm_state(core: &HostCore) -> Result<Value, String> {
    let generation = core.state_generation();
    {
        let guard = core.state_cache.read().await;
        if let Some((cached_at, cached_generation, ref val)) = *guard {
            if cached_generation == generation && cached_at.elapsed() < STATE_CACHE_TTL {
                return Ok(val.clone());
            }
        }
    }

    let env = core.get_env().await;

    let mut value = if let Some(ref py) = env.python {
        let use_advisor_state_fallback =
            !runtime_has_advisor_module(py) && fallback_pm_py_has_advisor(py);

        let mut val = if use_advisor_state_fallback {
            let pm_py = py.fallback_pm_py.as_ref().unwrap();
            match run_fallback_pm_py_json(&env, py, pm_py, &["state".to_string()], 20).await {
                Ok(v) => v,
                Err(_) => match core.pmlib_heavy_rpc.call(&env, py, "state", json!({})).await {
                    Ok(v) => v,
                    Err(RpcCallError::Identity(e)) => return Err(e),
                    Err(_) => run_pmlib_cli_json(&env, &["state".to_string()], 20).await?,
                },
            }
        } else {
            match core.pmlib_heavy_rpc.call(&env, py, "state", json!({})).await {
                Ok(v) => v,
                Err(RpcCallError::Identity(e)) => return Err(e),
                Err(_) => run_pmlib_cli_json(&env, &["state".to_string()], 20).await?,
            }
        };

        if !use_advisor_state_fallback
            && fallback_pm_py_has_advisor(py)
            && state_missing_advisor_fields(&val)
        {
            if let Some(ref pm_py) = py.fallback_pm_py {
                if let Ok(enriched) =
                    run_fallback_pm_py_json(&env, py, pm_py, &["state".to_string()], 20).await
                {
                    if !state_missing_advisor_fields(&enriched) {
                        let original = BuildIdentity::read(&val, "original state")?;
                        let fallback = BuildIdentity::read(&enriched, "Advisor fallback state")?;
                        if original.is_some() && original != fallback {
                            return Err(format!("pmlib state/fallback mismatch: original={original:?}, fallback={fallback:?}"));
                        }
                        val = enriched;
                    }
                }
            }
        }

        val
    } else {
        return Err("Python 3.9+ / pmlib is not available".to_string());
    };

    let warning = state_identity_warning(&value, "selected state")?;
    {
        let mut previous = core.state_identity_warning.lock().await;
        if warning != *previous {
            if let Some(msg) = &warning { eprintln!("{msg}"); }
            *previous = warning;
        }
    }

    // Re-check ledger watcher whenever `pm_state` reports an existing ledger home!
    if let Some(home_str) = value.get("home").and_then(|h| h.as_str()) {
        let p = Path::new(home_str);
        if p.is_dir() {
            core.watcher.ensure_watching(p);
        }
    } else if env.ledger_home.is_dir() {
        core.watcher.ensure_watching(&env.ledger_home);
    }

    // Reconcile local Quick sessions whose terminal link was wiped while their PTY is still live.
    quick::reconcile_quick_sessions_in_state(core, &mut value).await;

    *core.state_cache.write().await = Some((std::time::Instant::now(), generation, value.clone()));

    Ok(value)
}

pub fn build_pm_tokens_argv(scope: Option<&str>) -> Vec<String> {
    let mut argv = vec!["tokens".to_string(), "--json".to_string()];
    match scope
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "__all__" && !s.eq_ignore_ascii_case("all"))
    {
        Some(target) => argv.push(target.to_string()),
        None => argv.push("--all".to_string()),
    }
    argv
}

/// Resolve `(machine, project_scope)` from explicit `machine` and/or machine-prefixed `scope`
/// such as `"100.64.20.83/pm-dudu"` or `"dev/dudu"`. Filesystem paths (`/…`, `~/…`, `C:\…`)
/// are left untouched as local scopes.
pub fn resolve_tokens_target(
    scope: Option<&str>,
    machine: Option<&str>,
) -> (Option<String>, Option<String>) {
    let clean_machine = machine
        .map(str::trim)
        .map(|s| s.trim_matches('/'))
        .filter(|s| !s.is_empty());

    let clean_scope = scope
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "__all__" && !s.eq_ignore_ascii_case("all"));

    if let Some(m) = clean_machine {
        let target = clean_scope
            .map(|s| strip_machine_prefix(m, s))
            .filter(|s| !s.is_empty() && s != "__all__" && !s.eq_ignore_ascii_case("all"));
        return (Some(m.to_string()), target);
    }

    if let Some(s) = clean_scope {
        let is_fs_path = s.starts_with('/')
            || s.starts_with('~')
            || s.starts_with('.')
            || (s.len() >= 2 && s.as_bytes()[0].is_ascii_alphabetic() && s.as_bytes()[1] == b':');
        if !is_fs_path {
            if let Some((prefix, rest)) = s.split_once('/') {
                let p = prefix.trim();
                let r = rest.trim();
                if !p.is_empty() && !r.is_empty() {
                    let target = if r == "__all__" || r.eq_ignore_ascii_case("all") {
                        None
                    } else {
                        Some(r.to_string())
                    };
                    return (Some(p.to_string()), target);
                }
            }
        }
        return (None, Some(s.to_string()));
    }

    (None, None)
}

fn qualify_remote_token_id(machine: &str, raw: &str) -> String {
    let clean = raw.trim();
    if clean.is_empty() || clean == "__all__" || clean == "__no_workspace__" {
        return clean.to_string();
    }
    let prefix = format!("{}/", machine);
    if clean.starts_with(&prefix) {
        clean.to_string()
    } else {
        format!("{}{}", prefix, clean)
    }
}

fn namespace_slice_tasks(machine: &str, slice: &mut Value) {
    let Some(obj) = slice.as_object_mut() else {
        return;
    };
    let Some(by_task) = obj.get_mut("by_task").and_then(Value::as_array_mut) else {
        return;
    };
    for row in by_task.iter_mut() {
        let Some(row_obj) = row.as_object_mut() else {
            continue;
        };
        let is_pm_row = row_obj.get("role").and_then(Value::as_str) == Some("pm");
        if let Some(pm_str) = row_obj
            .get("pm")
            .and_then(Value::as_str)
            .map(str::to_string)
        {
            if !pm_str.trim().is_empty() {
                row_obj.insert("pm".to_string(), json!(qualify_remote_token_id(machine, &pm_str)));
            }
        }
        if !is_pm_row {
            if let Some(id_str) = row_obj
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
            {
                if !id_str.trim().is_empty() && !id_str.starts_with("pm:") {
                    row_obj.insert("id".to_string(), json!(qualify_remote_token_id(machine, &id_str)));
                }
            }
        }
    }
}

/// Namespace a remote machine's `pm.py tokens --json` payload so project keys, `pm_name`s,
/// and `by_task` rows carry `<machine>/...` prefixes matching `mergeMachineStates`.
pub fn namespace_remote_tokens_payload(machine: &str, mut payload: Value) -> Value {
    let m = machine.trim().trim_matches('/');
    if m.is_empty() {
        return payload;
    }
    let Some(root) = payload.as_object_mut() else {
        return payload;
    };

    let Some(projects_val) = root.get_mut("projects").and_then(Value::as_object_mut) else {
        return payload;
    };

    let old_entries: Vec<(String, Value)> = projects_val
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    projects_val.clear();

    for (key, mut entry) in old_entries {
        if let Some(ranges) = entry.get_mut("ranges").and_then(Value::as_object_mut) {
            for (_rkey, slice) in ranges.iter_mut() {
                namespace_slice_tasks(m, slice);
            }
        }
        if key == "__all__" {
            projects_val.insert(key, entry);
            continue;
        }
        if let Some(eobj) = entry.as_object_mut() {
            if let Some(pm_name) = eobj
                .get("pm_name")
                .and_then(Value::as_str)
                .map(str::to_string)
            {
                if !pm_name.trim().is_empty() && pm_name != "__no_workspace__" {
                    eobj.insert("pm_name".to_string(), json!(qualify_remote_token_id(m, &pm_name)));
                }
            }
        }
        let namespaced_key = qualify_remote_token_id(m, &key);
        projects_val.insert(namespaced_key, entry);
    }

    payload
}

fn val_i64(v: &Value, key: &str) -> i64 {
    v.get(key)
        .and_then(|x| x.as_i64().or_else(|| x.as_f64().map(|f| f.round() as i64)))
        .unwrap_or(0)
}

fn val_f64(v: &Value, key: &str) -> f64 {
    v.get(key)
        .and_then(|x| x.as_f64().or_else(|| x.as_i64().map(|n| n as f64)))
        .unwrap_or(0.0)
}

fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

fn format_utc_hour_key(utc_hour_index: i64) -> String {
    let days = utc_hour_index.div_euclid(24);
    let hour = utc_hour_index.rem_euclid(24);
    // Howard Hinnant's civil_from_days algorithm (exact proleptic Gregorian UTC date).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02}T{:02}:00Z", year, month, day, hour)
}

fn merge_range_slices(range_name: &str, slices: &[&Value]) -> Value {
    let mut bucket_mode = if range_name == "today" { "hour" } else { "day" }.to_string();

    let mut tot_tok: i64 = 0;
    let mut tot_in: i64 = 0;
    let mut tot_out: i64 = 0;
    let mut tot_cr: i64 = 0;
    let mut tot_cw: i64 = 0;
    let mut tot_prompt: i64 = 0;
    let mut tot_reqs: i64 = 0;
    let mut tot_errs: i64 = 0;
    let mut tot_tasks: i64 = 0;
    let mut tot_sessions: i64 = 0;
    let mut tot_cost: f64 = 0.0;
    let mut tot_save: f64 = 0.0;

    let mut pm_tok: i64 = 0;
    let mut pm_in: i64 = 0;
    let mut pm_out: i64 = 0;
    let mut pm_cr: i64 = 0;
    let mut pm_cw: i64 = 0;
    let mut pm_prompt: i64 = 0;
    let mut pm_reqs: i64 = 0;
    let mut pm_errs: i64 = 0;
    let mut pm_sessions: i64 = 0;
    let mut pm_cost: f64 = 0.0;
    let mut pm_save: f64 = 0.0;
    let mut pm_agents: BTreeSet<String> = BTreeSet::new();
    let mut pm_models: BTreeSet<String> = BTreeSet::new();

    // Agent order matching pmlib/views/tokens.py
    let agent_order = ["claude", "agy", "codex", "pi"];
    let agent_labels = HashMap::from([
        ("claude", "Claude Code"),
        ("agy", "Antigravity (agy)"),
        ("codex", "Codex CLI"),
        ("pi", "pi Agent"),
    ]);

    #[derive(Default)]
    struct AgentAgg {
        label: String,
        requests: i64,
        errors: i64,
        sessions: i64,
        tasks: i64,
        total_tokens: i64,
        input_tokens: i64,
        output_tokens: i64,
        cache_read_tokens: i64,
        cache_write_tokens: i64,
        cache_write_available: Option<bool>,
        cost_usd: f64,
        cache_savings_usd: f64,
        pm_tokens: i64,
        pm_cost_usd: f64,
        pm_requests: i64,
        pm_sessions: i64,
    }

    let mut agent_map: HashMap<String, AgentAgg> = HashMap::new();
    for a in agent_order {
        agent_map.insert(
            a.to_string(),
            AgentAgg {
                label: agent_labels.get(a).copied().unwrap_or(a).to_string(),
                ..AgentAgg::default()
            },
        );
    }

    #[derive(Default)]
    struct PmAgentAgg {
        total_tokens: i64,
        input_tokens: i64,
        output_tokens: i64,
        cache_read_tokens: i64,
        cache_write_tokens: i64,
        prompt_tokens: i64,
        requests: i64,
        errors: i64,
        sessions: i64,
        cost_usd: f64,
        cache_savings_usd: f64,
        models: BTreeSet<String>,
    }
    let mut pm_by_agent: BTreeMap<String, PmAgentAgg> = BTreeMap::new();

    #[derive(Default)]
    struct BucketAgg {
        key: String,
        label: String,
        start_epoch: Option<i64>,
        end_epoch: Option<i64>,
        errors: i64,
        total_tokens: i64,
        cost_usd: f64,
        requests: i64,
        advisor_tokens: i64,
        advisor_cost: f64,
        by_agent_tokens: BTreeMap<String, i64>,
        by_agent_cost: BTreeMap<String, f64>,
        by_agent_requests: BTreeMap<String, i64>,
    }
    let mut buckets_map: HashMap<String, BucketAgg> = HashMap::new();

    #[derive(Default)]
    struct ModelAgg {
        is_advisor: bool,
        cache_write_available: bool,
        model: String,
        agent: String,
        requests: i64,
        errors: i64,
        total_tokens: i64,
        input_tokens: i64,
        output_tokens: i64,
        cache_read_tokens: i64,
        cache_write_tokens: i64,
        cost_usd: f64,
        cache_savings_usd: f64,
        pm_tokens: i64,
        pm_cost_usd: f64,
        pm_requests: i64,
    }
    let mut model_map: HashMap<(String, String, bool), ModelAgg> = HashMap::new();

    let mut all_tasks: Vec<Value> = Vec::new();

    for sl in slices {
        if let Some(bm) = sl.get("bucket_mode").and_then(Value::as_str) {
            if !bm.is_empty() {
                bucket_mode = bm.to_string();
            }
        }
        if let Some(kpi) = sl.get("kpi") {
            tot_tok += val_i64(kpi, "total_tokens");
            tot_in += val_i64(kpi, "input_tokens");
            tot_out += val_i64(kpi, "output_tokens");
            tot_cr += val_i64(kpi, "cache_read_tokens");
            tot_cw += val_i64(kpi, "cache_write_tokens");
            let p_tok = val_i64(kpi, "prompt_tokens");
            tot_prompt += if p_tok > 0 {
                p_tok
            } else {
                val_i64(kpi, "input_tokens")
                    + val_i64(kpi, "cache_read_tokens")
                    + val_i64(kpi, "cache_write_tokens")
            };
            tot_reqs += val_i64(kpi, "requests");
            tot_errs += val_i64(kpi, "errors");
            tot_tasks += val_i64(kpi, "tasks");
            tot_sessions += val_i64(kpi, "sessions");
            tot_cost += val_f64(kpi, "cost_usd");
            tot_save += val_f64(kpi, "cache_savings_usd");
        }
        if let Some(pm) = sl.get("pm") {
            pm_tok += val_i64(pm, "total_tokens");
            pm_in += val_i64(pm, "input_tokens");
            pm_out += val_i64(pm, "output_tokens");
            pm_cr += val_i64(pm, "cache_read_tokens");
            pm_cw += val_i64(pm, "cache_write_tokens");
            let pp = val_i64(pm, "prompt_tokens");
            pm_prompt += if pp > 0 {
                pp
            } else {
                val_i64(pm, "input_tokens")
                    + val_i64(pm, "cache_read_tokens")
                    + val_i64(pm, "cache_write_tokens")
            };
            pm_reqs += val_i64(pm, "requests");
            pm_errs += val_i64(pm, "errors");
            pm_sessions += val_i64(pm, "sessions");
            pm_cost += val_f64(pm, "cost_usd");
            pm_save += val_f64(pm, "cache_savings_usd");
            if let Some(arr) = pm.get("agents").and_then(Value::as_array) {
                for a in arr.iter().filter_map(Value::as_str) {
                    pm_agents.insert(a.to_string());
                }
            }
            if let Some(arr) = pm.get("models").and_then(Value::as_array) {
                for m in arr.iter().filter_map(Value::as_str) {
                    pm_models.insert(m.to_string());
                }
            }
            if let Some(pba) = pm.get("by_agent").and_then(Value::as_object) {
                for (ag, row) in pba {
                    let entry = pm_by_agent.entry(ag.clone()).or_default();
                    entry.total_tokens += val_i64(row, "total_tokens");
                    entry.input_tokens += val_i64(row, "input_tokens");
                    entry.output_tokens += val_i64(row, "output_tokens");
                    entry.cache_read_tokens += val_i64(row, "cache_read_tokens");
                    entry.cache_write_tokens += val_i64(row, "cache_write_tokens");
                    let ap = val_i64(row, "prompt_tokens");
                    entry.prompt_tokens += if ap > 0 {
                        ap
                    } else {
                        val_i64(row, "input_tokens")
                            + val_i64(row, "cache_read_tokens")
                            + val_i64(row, "cache_write_tokens")
                    };
                    entry.requests += val_i64(row, "requests");
                    entry.errors += val_i64(row, "errors");
                    entry.sessions += val_i64(row, "sessions");
                    entry.cost_usd += val_f64(row, "cost_usd");
                    entry.cache_savings_usd += val_f64(row, "cache_savings_usd");
                    if let Some(ms) = row.get("models").and_then(Value::as_array) {
                        for m in ms.iter().filter_map(Value::as_str) {
                            entry.models.insert(m.to_string());
                        }
                    }
                }
            }
        }
        if let Some(by_agent) = sl.get("by_agent").and_then(Value::as_array) {
            for row in by_agent {
                let Some(ag) = row.get("agent").and_then(Value::as_str) else {
                    continue;
                };
                let entry = agent_map.entry(ag.to_string()).or_insert_with(|| AgentAgg {
                    label: row
                        .get("label")
                        .and_then(Value::as_str)
                        .unwrap_or(ag)
                        .to_string(),
                    ..AgentAgg::default()
                });
                // A combined cache-write count is complete only if every contributor measures it.
                let available = row["cache_write_available"].as_bool().unwrap_or(ag != "agy");
                entry.cache_write_available = Some(entry.cache_write_available.unwrap_or(true) && available);
                entry.requests += val_i64(row, "requests");
                entry.errors += val_i64(row, "errors");
                entry.sessions += val_i64(row, "sessions");
                entry.tasks += val_i64(row, "tasks");
                entry.total_tokens += val_i64(row, "total_tokens");
                entry.input_tokens += val_i64(row, "input_tokens");
                entry.output_tokens += val_i64(row, "output_tokens");
                entry.cache_read_tokens += val_i64(row, "cache_read_tokens");
                entry.cache_write_tokens += val_i64(row, "cache_write_tokens");
                entry.cost_usd += val_f64(row, "cost_usd");
                entry.cache_savings_usd += val_f64(row, "cache_savings_usd");
                entry.pm_tokens += val_i64(row, "pm_tokens");
                entry.pm_cost_usd += val_f64(row, "pm_cost_usd");
                entry.pm_requests += val_i64(row, "pm_requests");
                entry.pm_sessions += val_i64(row, "pm_sessions");
            }
        }
        let slice_bucket_mode = sl
            .get("bucket_mode")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(bucket_mode.as_str());
        let is_hour_mode = slice_bucket_mode == "hour";
        if let Some(buckets) = sl.get("buckets").and_then(Value::as_array) {
            for b in buckets {
                let bkey = b
                    .get("key")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let start_epoch = b["start_epoch"].as_i64().or_else(|| {
                    b["start_ms"].as_i64().map(|ms| ms.div_euclid(1000))
                });
                let end_epoch = b["end_epoch"].as_i64();
                let utc_hour_key = if is_hour_mode {
                    start_epoch.map(|ep| format_utc_hour_key(ep.div_euclid(3600)))
                } else {
                    None
                };
                let merge_key = if let Some(ref uk) = utc_hour_key {
                    uk.clone()
                } else if !bkey.is_empty() {
                    bkey.clone()
                } else {
                    continue;
                };
                let output_key = utc_hour_key.unwrap_or(bkey);
                let entry = buckets_map.entry(merge_key).or_insert_with(|| BucketAgg {
                    key: output_key,
                    label: b
                        .get("label")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    start_epoch,
                    end_epoch,
                    ..BucketAgg::default()
                });
                if let Some(start) = start_epoch {
                    entry.start_epoch = Some(entry.start_epoch.unwrap_or(start).min(start));
                }
                entry.end_epoch = entry.end_epoch.max(end_epoch);
                entry.errors += val_i64(b, "errors");
                entry.total_tokens += val_i64(b, "total_tokens");
                entry.cost_usd += val_f64(b, "cost_usd");
                entry.requests += val_i64(b, "requests");
                entry.advisor_tokens += val_i64(b, "advisor_tokens");
                entry.advisor_cost += val_f64(b, "advisor_cost");
                if let Some(m) = b.get("by_agent_tokens").and_then(Value::as_object) {
                    for (k, v) in m {
                        let n = v.as_i64().or_else(|| v.as_f64().map(|f| f.round() as i64)).unwrap_or(0);
                        if n > 0 {
                            *entry.by_agent_tokens.entry(k.clone()).or_insert(0) += n;
                        }
                    }
                }
                if let Some(m) = b.get("by_agent_cost").and_then(Value::as_object) {
                    for (k, v) in m {
                        let n = v.as_f64().unwrap_or(0.0);
                        if n > 0.0 {
                            *entry.by_agent_cost.entry(k.clone()).or_insert(0.0) += n;
                        }
                    }
                }
                if let Some(m) = b.get("by_agent_requests").and_then(Value::as_object) {
                    for (k, v) in m {
                        let n = v.as_i64().or_else(|| v.as_f64().map(|f| f.round() as i64)).unwrap_or(0);
                        if n > 0 {
                            *entry.by_agent_requests.entry(k.clone()).or_insert(0) += n;
                        }
                    }
                }
            }
        }
        if let Some(models) = sl.get("by_model").and_then(Value::as_array) {
            for row in models {
                let model = row.get("model").and_then(Value::as_str).unwrap_or("").to_string();
                let agent = row.get("agent").and_then(Value::as_str).unwrap_or("claude").to_string();
                if model.is_empty() {
                    continue;
                }
                let is_advisor = row["is_advisor"].as_bool().unwrap_or(false);
                let available = row["cache_write_available"].as_bool().unwrap_or(agent != "agy");
                let entry = model_map
                    .entry((agent.clone(), model.clone(), is_advisor))
                    .or_insert_with(|| ModelAgg {
                        model,
                        agent,
                        is_advisor,
                        cache_write_available: true,
                        ..ModelAgg::default()
                    });
                entry.cache_write_available &= available;
                entry.requests += val_i64(row, "requests");
                entry.errors += val_i64(row, "errors");
                entry.total_tokens += val_i64(row, "total_tokens");
                entry.input_tokens += val_i64(row, "input_tokens");
                entry.output_tokens += val_i64(row, "output_tokens");
                entry.cache_read_tokens += val_i64(row, "cache_read_tokens");
                entry.cache_write_tokens += val_i64(row, "cache_write_tokens");
                entry.cost_usd += val_f64(row, "cost_usd");
                entry.cache_savings_usd += val_f64(row, "cache_savings_usd");
                entry.pm_tokens += val_i64(row, "pm_tokens");
                entry.pm_cost_usd += val_f64(row, "pm_cost_usd");
                entry.pm_requests += val_i64(row, "pm_requests");
            }
        }
        if let Some(tasks) = sl.get("by_task").and_then(Value::as_array) {
            for row in tasks {
                all_tasks.push(row.clone());
            }
        }
    }

    let hit_rate = if tot_prompt > 0 {
        round4(tot_cr as f64 / tot_prompt as f64)
    } else {
        0.0
    };
    let pm_hit_rate = if pm_prompt > 0 {
        round4(pm_cr as f64 / pm_prompt as f64)
    } else {
        0.0
    };

    let mut by_agent_hit_rate = Map::new();
    let mut by_agent_requests = Map::new();
    let mut by_agent_out = Vec::new();
    let extra_agents: BTreeSet<_> = agent_map.keys().map(String::as_str)
        .filter(|ag| !agent_order.contains(ag)).collect();
    for ag in agent_order.into_iter().chain(extra_agents) {
        if let Some(row) = agent_map.get(ag) {
            let prompt = row.input_tokens + row.cache_read_tokens + row.cache_write_tokens;
            let ag_hit = if prompt > 0 {
                round4(row.cache_read_tokens as f64 / prompt as f64)
            } else {
                0.0
            };
            if row.requests > 0 {
                by_agent_requests.insert(ag.to_string(), json!(row.requests));
            }
            if ag_hit > 0.0 {
                by_agent_hit_rate.insert(ag.to_string(), json!(ag_hit));
            }
            by_agent_out.push(json!({
                "agent": ag,
                "label": row.label,
                "requests": row.requests,
                "errors": row.errors,
                "sessions": row.sessions,
                "tasks": row.tasks,
                "total_tokens": row.total_tokens,
                "input_tokens": row.input_tokens,
                "output_tokens": row.output_tokens,
                "cache_read_tokens": row.cache_read_tokens,
                "cache_write_tokens": row.cache_write_tokens,
                "cache_write_available": row.cache_write_available.unwrap_or(ag != "agy"),
                "cache_hit_rate": ag_hit,
                "cost_usd": round4(row.cost_usd),
                "cache_savings_usd": round4(row.cache_savings_usd.max(0.0)),
                "pm_tokens": row.pm_tokens,
                "pm_cost_usd": round4(row.pm_cost_usd),
                "pm_requests": row.pm_requests,
                "pm_sessions": row.pm_sessions,
            }));
        }
    }

    let mut pm_by_agent_json = Map::new();
    for (ag, row) in pm_by_agent {
        let ag_hit = if row.prompt_tokens > 0 {
            round4(row.cache_read_tokens as f64 / row.prompt_tokens as f64)
        } else {
            0.0
        };
        pm_by_agent_json.insert(
            ag,
            json!({
                "total_tokens": row.total_tokens,
                "input_tokens": row.input_tokens,
                "output_tokens": row.output_tokens,
                "cache_read_tokens": row.cache_read_tokens,
                "cache_write_tokens": row.cache_write_tokens,
                "prompt_tokens": row.prompt_tokens,
                "requests": row.requests,
                "errors": row.errors,
                "sessions": row.sessions,
                "cost_usd": round4(row.cost_usd),
                "cache_savings_usd": round4(row.cache_savings_usd.max(0.0)),
                "cache_hit_rate": ag_hit,
                "models": row.models.into_iter().collect::<Vec<_>>(),
            }),
        );
    }

    let mut buckets_vec: Vec<BucketAgg> = buckets_map.into_values().collect();
    buckets_vec.sort_by(|a, b| {
        a.start_epoch.cmp(&b.start_epoch).then_with(|| a.key.cmp(&b.key))
    });
    let buckets_out: Vec<Value> = buckets_vec
        .into_iter()
        .map(|b| {
            let mut m = Map::new();
            m.insert("key".to_string(), json!(b.key));
            m.insert("label".to_string(), json!(b.label));
            if let Some(ep) = b.start_epoch {
                m.insert("start_epoch".to_string(), json!(ep));
            }
            if let Some(end) = b.end_epoch {
                m.insert("end_epoch".to_string(), json!(end));
            }
            m.insert("errors".to_string(), json!(b.errors));
            m.insert("total_tokens".to_string(), json!(b.total_tokens));
            m.insert("cost_usd".to_string(), json!(round4(b.cost_usd)));
            m.insert("requests".to_string(), json!(b.requests));
            m.insert("advisor_tokens".to_string(), json!(b.advisor_tokens));
            m.insert("advisor_cost".to_string(), json!(round4(b.advisor_cost)));
            m.insert("by_agent_tokens".to_string(), json!(b.by_agent_tokens));
            let cost_map: BTreeMap<String, f64> = b
                .by_agent_cost
                .into_iter()
                .map(|(k, v)| (k, round4(v)))
                .collect();
            m.insert("by_agent_cost".to_string(), json!(cost_map));
            m.insert("by_agent_requests".to_string(), json!(b.by_agent_requests));
            Value::Object(m)
        })
        .collect();

    let mut models_vec: Vec<ModelAgg> = model_map.into_values().collect();
    models_vec.sort_by(|a, b| {
        b.total_tokens
            .cmp(&a.total_tokens)
            .then_with(|| a.model.cmp(&b.model))
            .then_with(|| a.agent.cmp(&b.agent))
            .then_with(|| a.is_advisor.cmp(&b.is_advisor))
    });
    let by_model_out: Vec<Value> = models_vec
        .into_iter()
        .map(|m| {
            let prompt = m.input_tokens + m.cache_read_tokens + m.cache_write_tokens;
            let mh = if prompt > 0 {
                round4(m.cache_read_tokens as f64 / prompt as f64)
            } else {
                0.0
            };
            json!({
                "model": m.model,
                "agent": m.agent,
                "is_advisor": m.is_advisor,
                "cache_write_available": m.cache_write_available,
                "requests": m.requests,
                "errors": m.errors,
                "total_tokens": m.total_tokens,
                "input_tokens": m.input_tokens,
                "output_tokens": m.output_tokens,
                "cache_read_tokens": m.cache_read_tokens,
                "cache_write_tokens": m.cache_write_tokens,
                "cache_hit_rate": mh,
                "cost_usd": round4(m.cost_usd),
                "cache_savings_usd": round4(m.cache_savings_usd.max(0.0)),
                "pm_tokens": m.pm_tokens,
                "pm_cost_usd": round4(m.pm_cost_usd),
                "pm_requests": m.pm_requests,
            })
        })
        .collect();

    for task in all_tasks.iter_mut() {
        if let Some(obj) = task.as_object_mut() {
            let t_tok = obj.get("total_tokens").and_then(Value::as_i64).unwrap_or(0);
            let share = if tot_tok > 0 {
                round4(t_tok as f64 / tot_tok as f64)
            } else {
                0.0
            };
            obj.insert("share".to_string(), json!(share));
        }
    }
    all_tasks.sort_by(|a, b| {
        val_i64(b, "total_tokens")
            .cmp(&val_i64(a, "total_tokens"))
            .then_with(|| val_i64(b, "requests").cmp(&val_i64(a, "requests")))
    });

    json!({
        "range": range_name,
        "bucket_mode": bucket_mode,
        "kpi": {
            "total_tokens": tot_tok,
            "input_tokens": tot_in,
            "output_tokens": tot_out,
            "cache_read_tokens": tot_cr,
            "cache_write_tokens": tot_cw,
            "prompt_tokens": tot_prompt,
            "requests": tot_reqs,
            "errors": tot_errs,
            "tasks": tot_tasks,
            "sessions": tot_sessions,
            "cost_usd": round4(tot_cost),
            "cache_savings_usd": round4(tot_save.max(0.0)),
            "cache_hit_rate": hit_rate,
            "pm_tokens": pm_tok,
            "pm_cost_usd": round4(pm_cost),
            "pm_requests": pm_reqs,
            "pm_sessions": pm_sessions,
            "by_agent_hit_rate": by_agent_hit_rate,
            "by_agent_requests": by_agent_requests,
        },
        "pm": {
            "total_tokens": pm_tok,
            "input_tokens": pm_in,
            "output_tokens": pm_out,
            "cache_read_tokens": pm_cr,
            "cache_write_tokens": pm_cw,
            "prompt_tokens": pm_prompt,
            "requests": pm_reqs,
            "errors": pm_errs,
            "sessions": pm_sessions,
            "cost_usd": round4(pm_cost),
            "cache_savings_usd": round4(pm_save.max(0.0)),
            "cache_hit_rate": pm_hit_rate,
            "share": if tot_tok > 0 { round4(pm_tok as f64 / tot_tok as f64) } else { 0.0 },
            "agents": pm_agents.into_iter().collect::<Vec<_>>(),
            "models": pm_models.into_iter().collect::<Vec<_>>(),
            "by_agent": pm_by_agent_json,
        },
        "buckets": buckets_out,
        "by_model": by_model_out,
        "by_task": all_tasks,
        "by_agent": by_agent_out,
    })
}

const TOKEN_TIMESTAMP_FORMAT: &str = "%Y-%m-%d %H:%M:%S";

fn empty_tokens_payload(scope: &str) -> Value {
    json!({
        "contract_version": 1,
        "version": 1,
        "generated_at": chrono::Local::now().format(TOKEN_TIMESTAMP_FORMAT).to_string(),
        "scan_ms": 0,
        "scope": scope,
        "lang": "en",
        "projects": {"__all__": {"ranges": {}}},
    })
}

/// Merge local + remote `TokenAnalyticsPayload` JSON documents into a single contract-compliant
/// multi-machine payload (used for global `__all__` Board analytics).
pub fn merge_token_analytics_payloads(sources: Vec<Value>) -> Value {
    if sources.is_empty() {
        return empty_tokens_payload("all");
    }
    if sources.len() == 1 {
        return sources.into_iter().next().unwrap();
    }

    let mut project_entries: BTreeMap<String, Vec<&Value>> = BTreeMap::new();
    let mut scan_ms: i64 = 0;
    let mut generated_at = None;
    let mut lang = "en".to_string();
    let mut range_slices: HashMap<String, Vec<&Value>> = HashMap::new();

    for src in &sources {
        scan_ms += val_i64(src, "scan_ms");
        // v1 timestamps are producer-local wall times with no offset.
        if let Some(stamp) = src["generated_at"].as_str() {
            let parsed = chrono::NaiveDateTime::parse_from_str(stamp, TOKEN_TIMESTAMP_FORMAT).ok();
            generated_at = generated_at.max(parsed);
        }
        if let Some(l) = src.get("lang").and_then(Value::as_str) {
            if !l.is_empty() {
                lang = l.to_string();
            }
        }
        if let Some(projs) = src.get("projects").and_then(Value::as_object) {
            if let Some(all_entry) = projs.get("__all__") {
                if let Some(ranges) = all_entry.get("ranges").and_then(Value::as_object) {
                    for (rname, slice) in ranges {
                        range_slices.entry(rname.clone()).or_default().push(slice);
                    }
                }
            }
            for (k, v) in projs {
                if k == "__all__" {
                    continue;
                }
                project_entries.entry(k.clone()).or_default().push(v);
            }
        }
    }

    let mut merged_projects = Map::new();
    for (k, entries) in project_entries {
        if entries.len() == 1 {
            merged_projects.insert(k, entries[0].clone());
        } else {
            // Merge ranges across duplicate project keys (e.g., `__no_workspace__` across machines).
            let mut per_range: HashMap<String, Vec<&Value>> = HashMap::new();
            for entry in &entries {
                if let Some(ranges) = entry.get("ranges").and_then(Value::as_object) {
                    for (rname, slice) in ranges {
                        per_range.entry(rname.clone()).or_default().push(slice);
                    }
                }
            }
            let mut merged_ranges = Map::new();
            for rname in ["today", "7d", "30d", "all"] {
                if let Some(list) = per_range.remove(rname) {
                    merged_ranges.insert(rname.to_string(), merge_range_slices(rname, &list));
                }
            }
            for (rname, list) in per_range {
                merged_ranges.insert(rname.clone(), merge_range_slices(&rname, &list));
            }
            let mut base = entries[0].as_object().cloned().unwrap_or_default();
            base.insert("ranges".to_string(), Value::Object(merged_ranges));
            merged_projects.insert(k, Value::Object(base));
        }
    }

    let mut merged_all_ranges = Map::new();
    for rname in ["today", "7d", "30d", "all"] {
        if let Some(list) = range_slices.get(rname) {
            merged_all_ranges.insert(rname.to_string(), merge_range_slices(rname, list));
        }
    }
    merged_projects.insert("__all__".to_string(), json!({ "ranges": merged_all_ranges }));

    json!({
        "contract_version": 1,
        "version": 1,
        "generated_at": generated_at.unwrap_or_else(|| chrono::Local::now().naive_local())
            .format(TOKEN_TIMESTAMP_FORMAT).to_string(),
        "scan_ms": scan_ms,
        "scope": "all",
        "lang": lang,
        "projects": merged_projects,
    })
}

async fn run_local_tokens_query(core: &HostCore, env: &ResolvedEnv, scope: Option<&str>) -> Result<Value, String> {
    let argv = build_pm_tokens_argv(scope);
    if let Some(ref py) = env.python {
        match core.pmlib_heavy_rpc.call_cli(env, py, &argv).await {
            Ok(v) => Ok(v),
            Err(RpcCallError::Identity(e)) => Err(e),
            Err(_) => run_pmlib_cli_json(env, &argv, 35).await,
        }
    } else {
        run_pmlib_cli_json(env, &argv, 35).await
    }
}

const REMOTE_TOKENS_SCOPED_TIMEOUT_SECS: u64 = 30;
const REMOTE_TOKENS_AGGREGATE_TIMEOUT_SECS: u64 = 10;

async fn run_remote_tokens_query(
    env: &ResolvedEnv,
    machine: &str,
    scope: Option<&str>,
    timeout_secs: u64,
) -> Result<Value, String> {
    let argv = build_pm_tokens_argv(scope);
    let normalized = normalize_remote_pm_argv(machine, &argv);
    let script = build_remote_pm_shell_script(&normalized);
    let remote_argv = vec!["sh".to_string(), "-c".to_string(), script];
    let res = run_hc_remote_exec(env, machine, None, &remote_argv, timeout_secs).await?;

    let final_res = if res.code != 0
        && scope.is_some()
        && (res.stderr.to_ascii_lowercase().contains("unknown project")
            || res.stdout.to_ascii_lowercase().contains("unknown project"))
    {
        // Fallback: remote machine may use a different slug/display_name alias; fetch `--all`
        // on that machine so frontend `selectTokenScope` can match by `pm_name` / `project`.
        let all_argv = build_pm_tokens_argv(None);
        let all_script = build_remote_pm_shell_script(&all_argv);
        let all_remote_argv = vec!["sh".to_string(), "-c".to_string(), all_script];
        run_hc_remote_exec(env, machine, None, &all_remote_argv, timeout_secs).await?
    } else {
        res
    };

    if final_res.code != 0 {
        let msg = if !final_res.stderr.trim().is_empty() {
            final_res.stderr.trim().to_string()
        } else {
            final_res.stdout.trim().to_string()
        };
        return Err(if msg.is_empty() {
            format!("remote tokens query on {} failed with code {}", machine, final_res.code)
        } else {
            msg
        });
    }
    let trimmed = final_res.stdout.trim();
    if trimmed.is_empty() {
        return Ok(empty_tokens_payload(scope.unwrap_or("all")));
    }
    let parsed = serde_json::from_str::<Value>(trimmed)
        .map_err(|e| format!("invalid remote tokens JSON from {}: {}", machine, e))?;
    Ok(namespace_remote_tokens_payload(machine, parsed))
}

#[derive(Clone, serde::Serialize)]
pub struct TokenQueryResult {
    pub payload: Value,
    pub degraded_machines: Vec<String>,
}

pub async fn pm_tokens_core(
    core: &HostCore,
    scope: Option<String>,
    force: Option<bool>,
    machine: Option<String>,
) -> Result<Value, String> {
    Ok(pm_tokens_with_status_core(core, scope, force, machine).await?.payload)
}

pub async fn pm_tokens_with_status_core(
    core: &HostCore,
    scope: Option<String>,
    force: Option<bool>,
    machine: Option<String>,
) -> Result<TokenQueryResult, String> {
    core.until_shutdown(read_tokens_with_status(core, scope, force, machine)).await
}

async fn read_tokens_with_status(
    core: &HostCore,
    scope: Option<String>,
    force: Option<bool>,
    machine: Option<String>,
) -> Result<TokenQueryResult, String> {
    let force_refresh = force.unwrap_or(false);
    let (target_machine, target_scope) =
        resolve_tokens_target(scope.as_deref(), machine.as_deref());
    let cache_key = format!(
        "{}::{}",
        target_machine.as_deref().unwrap_or(""),
        target_scope.as_deref().unwrap_or("__all__")
    );

    if !force_refresh {
        let guard = core.tokens_cache.read().await;
        if let Some((cached_at, ref val)) = guard.get(&cache_key) {
            if cached_at.elapsed() < TOKENS_CACHE_TTL {
                return Ok(val.clone());
            }
        }
    }

    let env = core.get_env().await;

    let mut degraded_machines = Vec::new();
    let payload = if let Some(ref m) = target_machine {
        run_remote_tokens_query(
            &env,
            m,
            target_scope.as_deref(),
            REMOTE_TOKENS_SCOPED_TIMEOUT_SECS,
        )
        .await?
    } else if target_scope.is_some() {
        run_local_tokens_query(core, &env, target_scope.as_deref()).await?
    } else {
        // Global `__all__` scope: aggregate local + all connected remote `hc` machines concurrently
        // with a tight per-machine timeout so a stalled/half-open peer never hangs the Board.
        let local_fut = run_local_tokens_query(core, &env, None);
        let remote_fut = async {
            let machines = match list_connected_hc_machines(&env).await {
                Ok(list) => list,
                Err(_) => Vec::new(),
            };
            let mut set = JoinSet::new();
            for m in machines {
                let env_clone = env.clone();
                set.spawn(async move {
                    let res = run_remote_tokens_query(
                        &env_clone,
                        &m,
                        None,
                        REMOTE_TOKENS_AGGREGATE_TIMEOUT_SECS,
                    )
                    .await;
                    (m, res)
                });
            }
            let mut payloads = Vec::new();
            let mut degraded_machines = Vec::new();
            while let Some(joined) = set.join_next().await {
                match joined {
                    Ok((_m, Ok(val))) => payloads.push(val),
                    Ok((m, Err(_))) => degraded_machines.push(m),
                    Err(_) => {}
                }
            }
            degraded_machines.sort();
            (payloads, degraded_machines)
        };

        let (local_res, (remote_payloads, failures)) = tokio::join!(local_fut, remote_fut);
        degraded_machines = failures;
        match (local_res, remote_payloads.is_empty()) {
            (Ok(local_val), true) => local_val,
            (Ok(local_val), false) => {
                let mut all = Vec::with_capacity(1 + remote_payloads.len());
                all.push(local_val);
                all.extend(remote_payloads);
                merge_token_analytics_payloads(all)
            }
            (Err(_), false) => {
                degraded_machines.insert(0, "local".to_string());
                merge_token_analytics_payloads(remote_payloads)
            }
            (Err(err), true) => return Err(err),
        }
    };

    let result = TokenQueryResult { payload, degraded_machines };
    core.tokens_cache
        .write()
        .await
        .insert(cache_key, (std::time::Instant::now(), result.clone()));

    Ok(result)
}

/// Strip any accidental leading `<machine>/` namespace prefix from a project slug or task ID.
pub fn strip_machine_prefix(machine: &str, raw: &str) -> String {
    let m = machine.trim().trim_matches('/');
    if m.is_empty() || raw.starts_with('/') {
        return raw.to_string();
    }
    let prefix = format!("{}/", m);
    let mut cur = raw;
    while let Some(rest) = cur.strip_prefix(&prefix) {
        if rest.is_empty() {
            break;
        }
        cur = rest;
    }
    cur.to_string()
}

fn strip_machine_prefix_on_item(machine: &str, raw: &str) -> String {
    if let Some((kind, rest)) = raw.split_once(':') {
        let clean_kind = kind.trim();
        if !clean_kind.is_empty() && !rest.is_empty() {
            return format!("{}:{}", clean_kind, strip_machine_prefix(machine, rest));
        }
    }
    strip_machine_prefix(machine, raw)
}

/// Normalize a `pmlib` CLI argv vector destined for remote execution on `machine`:
/// strips accidental leading `<machine>/` prefixes on project slugs and task IDs
/// while leaving user message bodies, options text, and file paths untouched,
/// and drops `--async` on `quick send` so `hc exec` does not kill background
/// drain child processes when the exec command exits.
pub fn normalize_remote_pm_argv(machine: &str, argv: &[String]) -> Vec<String> {
    let m = machine.trim().trim_matches('/');
    if m.is_empty() || argv.is_empty() {
        return argv.to_vec();
    }

    let id_value_flags = [
        "--pm",
        "-p",
        "--project",
        "--slug",
        "--task",
        "-t",
        "--id",
        "--parent",
        "--thread",
        "--for-task",
    ];
    let id_eq_prefixes = [
        "--pm=",
        "--project=",
        "--slug=",
        "--task=",
        "--id=",
        "--parent=",
        "--thread=",
        "--for-task=",
    ];

    let top_cmd = argv[0].as_str();
    let is_advise_config = top_cmd == "advise" && argv.get(1).map(String::as_str) == Some("config");
    let mut out = Vec::with_capacity(argv.len());
    let mut i = 0usize;
    let mut positional_idx = 0usize;
    let mut after_double_dash = false;
    let mut project_subcmd: Option<&str> = None;
    let mut quick_subcmd: Option<&str> = None;

    while i < argv.len() {
        let tok = &argv[i];

        if !after_double_dash && tok == "--" {
            after_double_dash = true;
            out.push(tok.clone());
            i += 1;
            continue;
        }

        if !after_double_dash {
            // In `pm.py advise --pm --ask "..."` (not `advise config`), `--pm` is a boolean flag.
            if tok == "--pm" && top_cmd == "advise" && !is_advise_config {
                out.push(tok.clone());
                i += 1;
                continue;
            }

            if id_value_flags.contains(&tok.as_str()) {
                out.push(tok.clone());
                if let Some(val) = argv.get(i + 1) {
                    out.push(strip_machine_prefix(m, val));
                    i += 2;
                    continue;
                }
                i += 1;
                continue;
            }

            if tok == "--depends-on" {
                out.push(tok.clone());
                if let Some(val) = argv.get(i + 1) {
                    let cleaned = val
                        .split(',')
                        .map(|part| strip_machine_prefix(m, part.trim()))
                        .collect::<Vec<_>>()
                        .join(",");
                    out.push(cleaned);
                    i += 2;
                    continue;
                }
                i += 1;
                continue;
            }

            if tok == "--repo" {
                out.push(tok.clone());
                if let Some(val) = argv.get(i + 1) {
                    out.push(strip_machine_prefix(m, val));
                    i += 2;
                    continue;
                }
                i += 1;
                continue;
            }

            if tok == "--item" {
                out.push(tok.clone());
                if let Some(val) = argv.get(i + 1) {
                    out.push(strip_machine_prefix_on_item(m, val));
                    i += 2;
                    continue;
                }
                i += 1;
                continue;
            }

            if let Some(eq_pref) = id_eq_prefixes.iter().find(|&&p| tok.starts_with(p)) {
                let val = &tok[eq_pref.len()..];
                out.push(format!("{}{}", eq_pref, strip_machine_prefix(m, val)));
                i += 1;
                continue;
            }

            if let Some(val) = tok.strip_prefix("--depends-on=") {
                let cleaned = val
                    .split(',')
                    .map(|part| strip_machine_prefix(m, part.trim()))
                    .collect::<Vec<_>>()
                    .join(",");
                out.push(format!("--depends-on={}", cleaned));
                i += 1;
                continue;
            }

            if let Some(val) = tok.strip_prefix("--repo=") {
                out.push(format!("--repo={}", strip_machine_prefix(m, val)));
                i += 1;
                continue;
            }

            if let Some(val) = tok.strip_prefix("--item=") {
                out.push(format!("--item={}", strip_machine_prefix_on_item(m, val)));
                i += 1;
                continue;
            }

            // Skip stripping options that take non-ID values (`-m`, `--message`, `--title`, etc.)
            if matches!(
                tok.as_str(),
                "-m" | "--message"
                    | "--text"
                    | "--title"
                    | "--body"
                    | "--content"
                    | "--note"
                    | "--cwd"
                    | "--path"
                    | "--format" | "--view" | "--snapshot" | "--repo-id" | "--file-id"
                    | "--stage" | "--scope" | "--cursor" | "--attribution" | "--list" | "--commit"
                    | "--file"
                    | "--name"
                    | "--alias"
                    | "--space-name"
                    | "--folder"
                    | "--profile"
                    | "--kind"
                    | "--model"
                    | "--effort"
                    | "--advisor"
                    | "--ask"
                    | "--from-file"
                    | "--max-calls"
                    | "--timeout"
                    | "--question"
                    | "--attachment"
                    | "--msg-id"
                    | "--read"
                    | "--limit"
                    | "--before"
                    | "--after"
                    | "--on"
                    | "--from"
                    | "--to"
                    | "--if-version"
                    | "--topic"
                    | "--for"
                    | "--priority"
                    | "--key"
                    | "--quiet"
                    | "--tz"
                    | "--daily-cap"
            ) {
                out.push(tok.clone());
                if let Some(val) = argv.get(i + 1) {
                    out.push(val.clone());
                    i += 2;
                    continue;
                }
                i += 1;
                continue;
            }

            // Remote `hc exec --on <machine>` tears down all child processes when the exec command
            // exits. `quick send --async` spawns a detached drain child and exits immediately,
            // leaving messages stuck in `state=accepted`. Strip `--async` on remote `quick send`
            // so delivery completes synchronously before exec exits.
            if top_cmd == "quick" && quick_subcmd == Some("send") && tok == "--async" {
                i += 1;
                continue;
            }

            if tok.starts_with('-') {
                out.push(tok.clone());
                i += 1;
                continue;
            }
        }

        // Positional token handling
        let should_strip = match top_cmd {
            "project" => match positional_idx {
                0 => false, // "project"
                1 => {
                    project_subcmd = Some(tok.as_str());
                    false // <subcommand>
                }
                2 => project_subcmd != Some("folders"), // <project_slug>, or folders action ("ls"|"add"|"remove"|"rename-alias")
                3 => matches!(
                    project_subcmd,
                    Some("change" | "task" | "thread" | "task-diff" | "task-log" | "steps" | "log" | "folders")
                ),
                _ => false,
            },
            "quick" => match positional_idx {
                0 => false, // "quick"
                1 => {
                    quick_subcmd = Some(tok.as_str());
                    false // <subcommand>
                }
                2 => !matches!(quick_subcmd, Some("new" | "start" | "ls")), // <quick_id>
                _ => false,
            },
            "task" | "tasks" => positional_idx == 2, // `task <subcmd> <task_id>`
            "send" | "say" | "ask" | "reply" | "archive" | "restore" | "close" | "reopen"
            | "pause" | "resume" | "answer" | "status" | "show" | "tokens" => positional_idx == 1,
            "memory" | "library" | "doc" => positional_idx == 1 || positional_idx == 2,
            _ => false,
        };

        if should_strip {
            out.push(strip_machine_prefix(m, tok));
        } else {
            out.push(tok.clone());
        }

        positional_idx += 1;
        i += 1;
    }

    out
}

fn has_change_fields(row: &Value, keys: &[&str]) -> bool {
    keys.iter()
        .all(|key| row[*key].as_str().is_some_and(|s| !s.is_empty()))
}

fn change_rows(page: &Value, field: &str, valid: impl Fn(&Value) -> bool) -> bool {
    page[field]
        .as_array()
        .is_some_and(|rows| rows.iter().all(valid))
}

fn change_file_row(row: &Value) -> bool {
    let stages: &[&str] = match row["scope"].as_str() {
        Some("committed") => &["committed"],
        Some("working") => &["staged", "unstaged"],
        Some("untracked") => &["untracked"],
        _ => return false,
    };
    has_change_fields(row, &["path_key", "path", "status"])
        && row["parts"]
            .as_array()
            .is_some_and(|parts| !parts.is_empty())
        && change_rows(row, "parts", |p| {
            has_change_fields(p, &["file_id", "preview"])
                && p["stage"].as_str().is_some_and(|s| stages.contains(&s))
        })
}

fn change_count(row: &Value, field: &str) -> bool {
    row.get(field).is_some_and(|n| n.is_null() || n.is_u64())
}

#[derive(Clone, Copy, Default)]
struct ChangeQuery<'a> {
    view: Option<&'a str>,
    list: Option<&'a str>,
}

impl<'a> ChangeQuery<'a> {
    fn from_args(args: &'a [String]) -> Self {
        let option = |name: &str| {
            args.iter().enumerate().find_map(|(i, arg)| {
                if arg == name {
                    args.get(i + 1).map(String::as_str)
                } else {
                    arg.strip_prefix(name)?.strip_prefix('=')
                }
            })
        };
        Self {
            view: option("--view").or_else(|| option("--format").map(|_| "summary")),
            list: option("--list"),
        }
    }
}

fn change_value(value: Value, query: ChangeQuery<'_>) -> Result<Value, String> {
    let invalid = || "invalid_diff_response".to_string();
    if query.view.is_none() && value.get("schema").is_none() {
        return match value.as_str() {
            Some(s) if s.trim_start().starts_with(['{', '[']) => Err(invalid()),
            _ => Ok(value),
        };
    }
    if value["schema"] != "task-diff/v1" {
        return Err(invalid());
    }
    if let Some(error) = value.get("error") {
        return Err(error["code"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(invalid)?
            .into());
    }
    let actual = value["view"].as_str().ok_or_else(invalid)?;
    let body_ok = match actual {
        "summary" => {
            change_rows(&value, "repos", |r| {
                has_change_fields(r, &["repo_id", "alias", "state", "ownership"])
                    && r.get("branch").is_some_and(|b| b.is_null() || b.is_string())
                    && r["stats_complete"].is_boolean()
                    && ["files", "plus", "minus"].iter().all(|k| change_count(r, k))
                    && ["committed", "working", "untracked"]
                        .iter()
                        .all(|k| change_count(&r["counts"], k))
            }) && change_rows(&value, "warnings", |w| has_change_fields(w, &["code"]))
                && change_rows(&value, "touched", |f| {
                    has_change_fields(f, &["path", "operation", "availability"])
                })
        }
        "files" => {
            has_change_fields(&value, &["repo_id"])
                && if query.list == Some("commits") {
                    change_rows(&value, "commits", |c| has_change_fields(c, &["oid"]))
                } else {
                    query.list.is_none() && change_rows(&value, "files", change_file_row)
                }
        }
        "patch" => {
            has_change_fields(&value, &["repo_id", "file_id"])
                && matches!(
                    value["stage"].as_str(),
                    Some("committed" | "staged" | "unstaged" | "untracked")
                )
                && change_rows(&value, "lines", |l| {
                    has_change_fields(l, &["kind"]) && l["text"].is_string()
                })
        }
        _ => false,
    };
    if !body_ok
        || query.view.is_some_and(|v| actual != v)
        || !has_change_fields(&value, &["state", "snapshot", "project", "task"])
        || !value
            .get("next_cursor")
            .is_some_and(|v| v.is_null() || v.as_str().is_some_and(|s| !s.is_empty()))
    {
        return Err(invalid());
    }
    Ok(value)
}

fn change_output(
    code: i64,
    stdout: &str,
    stderr: &str,
    query: ChangeQuery<'_>,
) -> Result<Value, String> {
    let output = stdout.trim();
    let parsed = serde_json::from_str::<Value>(output);
    if code != 0 {
        if let Ok(value) = &parsed {
            if value.get("schema").is_some() {
                return Err(change_value(value.clone(), query)
                    .err()
                    .unwrap_or_else(|| "invalid_diff_response".into()));
            }
        }
        if output.starts_with(['{', '[']) {
            return Err("invalid_diff_response".into());
        }
        let diagnostic = stderr.trim().lines().last().unwrap_or_default();
        if code == 2
            && query.view == Some("summary")
            && (diagnostic.contains("unrecognized arguments: --format task-diff-v1")
                || diagnostic.contains("argument --format: invalid choice: 'task-diff-v1'"))
        {
            return Err("unsupported_diff_format".into());
        }
        return Err(if diagnostic.is_empty() {
            format!("change query failed ({code})")
        } else {
            diagnostic.into()
        });
    }
    match parsed {
        Ok(value) => change_value(value, query),
        Err(_) if query.view.is_none() && output.is_empty() => Ok(Value::Null),
        Err(_) if query.view.is_none() && !output.starts_with(['{', '[']) => {
            Ok(Value::String(stdout.into()))
        }
        Err(_) => Err("invalid_diff_response".into()),
    }
}

fn change_rpc_value(raw: Value, query: ChangeQuery<'_>) -> Result<Value, String> {
    if let (Some(code), Some(stdout)) = (raw["code"].as_i64(), raw["stdout"].as_str()) {
        if code == 0 && stdout.trim().is_empty() {
            if let Some(data) = ["data", "json"]
                .iter()
                .find_map(|key| raw.get(*key).filter(|v| !v.is_null()))
            {
                return change_value(data.clone(), query);
            }
        }
        return change_output(code, stdout, raw["stderr"].as_str().unwrap_or(""), query);
    }
    change_value(raw, query)
}

pub async fn pm_project_query_core(
    core: &HostCore,
    subcommand: String,
    args: Vec<String>,
    machine: Option<String>,
) -> Result<Value, String> {
    core.until_shutdown(read_project_query(core, subcommand, args, machine)).await
}

async fn read_project_query(
    core: &HostCore,
    subcommand: String,
    args: Vec<String>,
    machine: Option<String>,
) -> Result<Value, String> {
    let env = core.get_env().await;

    let mut full_argv = Vec::with_capacity(2 + args.len());
    full_argv.push("project".to_string());
    let change = subcommand == "change";
    full_argv.push(subcommand);
    full_argv.extend(args);
    let query = ChangeQuery::from_args(&full_argv);

    if let Some(m) = machine.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let normalized_argv = normalize_remote_pm_argv(m, &full_argv);
        let script = build_remote_pm_shell_script(&normalized_argv);
        let remote_argv = vec!["sh".to_string(), "-c".to_string(), script];
        let res = run_hc_remote_exec(&env, m, None, &remote_argv, 35).await?;
        if change {
            return change_output(res.code.into(), &res.stdout, &res.stderr, query);
        }
        if res.code != 0 {
            let msg = if !res.stderr.trim().is_empty() {
                res.stderr.trim().to_string()
            } else {
                res.stdout.trim().to_string()
            };
            return Err(if msg.is_empty() {
                format!("remote project query failed with code {}", res.code)
            } else {
                msg
            });
        }
        let trimmed = res.stdout.trim();
        if trimmed.is_empty() {
            return Ok(Value::Null);
        }
        return serde_json::from_str::<Value>(trimmed)
            .or_else(|_| Ok(Value::String(res.stdout)));
    }

    if change {
        if let Some(ref py) = env.python {
            match core.pmlib_rpc.call_cli_raw(&env, py, &full_argv).await {
                Ok(raw) => return change_rpc_value(raw, query),
                Err(RpcCallError::Identity(e)) => return Err(e),
                Err(RpcCallError::Domain { data: Some(d), .. }) if d.is_object() => {
                    return if d.get("schema").is_some() {
                        Err(change_value(d, query).err().unwrap_or_else(|| "invalid_diff_response".into()))
                    } else {
                        Err(d.to_string())
                    };
                }
                Err(_) => {}
            }
        }
        let res = run_pmlib_cli_subprocess(&env, &full_argv, None, 25).await?;
        return change_output(res.code.into(), &res.stdout, &res.stderr, query);
    }

    if let Some(ref py) = env.python {
        match core.pmlib_rpc.call_cli(&env, py, &full_argv).await {
            Ok(v) => return Ok(v),
            Err(RpcCallError::Identity(e)) => return Err(e),
            Err(RpcCallError::Domain { message, data, .. }) => {
                if let Some(d) = data {
                    if d.is_object() {
                        return Err(serde_json::to_string(&d).unwrap_or(message));
                    }
                }
                if let Ok(v) = run_pmlib_cli_json(&env, &full_argv, 25).await {
                    return Ok(v);
                }
                return Err(message);
            }
            Err(_) => {}
        }
    }

    run_pmlib_cli_json(&env, &full_argv, 25).await
}

pub async fn pm_quick_query_core(
    core: &HostCore,
    subcommand: String,
    args: Vec<String>,
    machine: Option<String>,
) -> Result<Value, String> {
    core.until_shutdown(read_quick_query(core, subcommand, args, machine)).await
}

async fn read_quick_query(
    core: &HostCore,
    subcommand: String,
    args: Vec<String>,
    machine: Option<String>,
) -> Result<Value, String> {
    let env = core.get_env().await;
    let sub = subcommand.trim().to_string();
    let session_qid = if sub == "session" {
        quick::extract_quick_session_qid_arg(&args)
    } else {
        None
    };
    let mut full_argv = Vec::with_capacity(3 + args.len());
    full_argv.push("quick".to_string());
    full_argv.push(sub.clone());
    full_argv.extend(args);
    // `pm.py quick session` unconditionally outputs JSON and does NOT accept `--json`.
    if sub != "session" && !full_argv.iter().any(|a| a == "--json") {
        full_argv.push("--json".to_string());
    }

    let mut value = if let Some(m) = machine.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let normalized_argv = normalize_remote_pm_argv(m, &full_argv);
        let script = build_remote_pm_shell_script(&normalized_argv);
        let remote_argv = vec!["sh".to_string(), "-c".to_string(), script];
        let res = run_hc_remote_exec(&env, m, None, &remote_argv, 35).await?;
        if res.code != 0 {
            let msg = if !res.stderr.trim().is_empty() {
                res.stderr.trim().to_string()
            } else {
                res.stdout.trim().to_string()
            };
            return Err(if msg.is_empty() {
                format!("remote quick query failed with code {}", res.code)
            } else {
                msg
            });
        }
        let trimmed = res.stdout.trim();
        if trimmed.is_empty() {
            Value::Null
        } else {
            serde_json::from_str::<Value>(trimmed).unwrap_or(Value::String(res.stdout))
        }
    } else {
        let mut rpc_val: Option<Value> = None;
        if let Some(ref py) = env.python {
            if runtime_has_rpc_and_main(py) && runtime_has_quick_module(py) {
                match core.pmlib_rpc.call_cli(&env, py, &full_argv).await {
                    Ok(v) => rpc_val = Some(v),
                    Err(RpcCallError::Identity(e)) => return Err(e),
                    Err(RpcCallError::Domain { message, data, .. }) => {
                        if let Some(d) = data {
                            if d.is_object() {
                                return Err(serde_json::to_string(&d).unwrap_or(message));
                            }
                        }
                        if let Ok(v) = run_pmlib_cli_json(&env, &full_argv, 25).await {
                            rpc_val = Some(v);
                        } else {
                            return Err(message);
                        }
                    }
                    Err(_) => {}
                }
            }
        }
        match rpc_val {
            Some(v) => v,
            None => run_pmlib_cli_json(&env, &full_argv, 25).await?,
        }
    };

    if sub == "session" {
        if let Some(ref qid) = session_qid {
            quick::enrich_quick_session_turns_response(
                core,
                qid,
                machine.as_deref(),
                &mut value,
            )
            .await;
        }
    }

    Ok(value)
}

fn is_pm_exec_global_value_flag(flag: &str) -> bool {
    matches!(
        flag,
        "--home"
            | "--pm-home"
            | "--ledger"
            | "--project"
            | "-p"
            | "--dir"
            | "--cwd"
            | "--repo"
            | "--machine"
            | "-m"
            | "--on"
            | "--config"
            | "-c"
            | "--profile"
            | "--format"
    )
}

fn is_pm_exec_global_bool_flag(flag: &str) -> bool {
    matches!(
        flag,
        "-h" | "--help"
            | "-V"
            | "--version"
            | "-v"
            | "--verbose"
            | "-q"
            | "--quiet"
            | "--json"
            | "--debug"
            | "--no-color"
            | "--color"
    )
}

fn find_positional_tokens_after(args: &[String], start_idx: usize) -> Vec<usize> {
    let mut visited = vec![false; args.len()];
    let mut stack = Vec::with_capacity(8);
    let mut positions = Vec::new();
    if start_idx < args.len() {
        stack.push(start_idx);
    }

    while let Some(idx) = stack.pop() {
        if idx >= args.len() || visited[idx] {
            continue;
        }
        visited[idx] = true;

        let tok = args[idx].trim();
        if tok.is_empty() {
            stack.push(idx + 1);
            continue;
        }

        if tok == "--" {
            if idx + 1 < args.len() {
                positions.push(idx + 1);
            }
            continue;
        }

        if !tok.starts_with('-') || tok == "-" {
            positions.push(idx);
            continue;
        }

        if tok.contains('=') {
            stack.push(idx + 1);
        } else if is_pm_exec_global_value_flag(tok) {
            stack.push(idx + 2);
        } else if is_pm_exec_global_bool_flag(tok) {
            stack.push(idx + 1);
        } else {
            stack.push(idx + 1);
            stack.push(idx + 2);
        }
    }

    positions
}

/// Detect whether a `pm_exec` argv invokes `approval approve` or `approval deny`
/// (directly or after leading global flags / `--`). Those decisions must go through
/// the dedicated `pm_approval_decide` IPC or PairedDevice Gateway route.
pub(crate) fn blocked_pm_exec_approval_decision(args: &[String]) -> Option<&'static str> {
    for cmd_idx in find_positional_tokens_after(args, 0) {
        if args[cmd_idx].trim().eq_ignore_ascii_case("approval") {
            for sub_idx in find_positional_tokens_after(args, cmd_idx + 1) {
                let sub = args[sub_idx].trim();
                if sub.eq_ignore_ascii_case("approve") {
                    return Some("approve");
                }
                if sub.eq_ignore_ascii_case("deny") {
                    return Some("deny");
                }
            }
        }
    }
    None
}

pub async fn pm_exec_core(
    core: &HostCore,
    args: Vec<String>,
    machine: Option<String>,
    cwd: Option<String>,
) -> Result<CommandResult, String> {
    if let Some(action) = blocked_pm_exec_approval_decision(&args) {
        return Err(format!(
            "access denied: `approval {action}` is forbidden via pm_exec; use the dedicated approval endpoint"
        ));
    }
    if args.first().map(String::as_str) == Some("switch-session") {
        let res = pm_switch::run(core, &args[1..], machine.as_deref()).await;
        core.invalidate_state_cache().await;
        return res;
    }
    pm_exec_cli_core(core, args, machine, cwd).await
}

pub(crate) async fn pm_exec_cli_core(
    core: &HostCore,
    args: Vec<String>,
    machine: Option<String>,
    cwd: Option<String>,
) -> Result<CommandResult, String> {
    pm_exec_cli_stages(core, args, machine, cwd, |_| {}).await
}

pub(crate) async fn pm_exec_cli_stages(
    core: &HostCore,
    args: Vec<String>,
    machine: Option<String>,
    cwd: Option<String>,
    mut finished: impl FnMut(&'static str),
) -> Result<CommandResult, String> {
    if args.is_empty() {
        return Err("pm_exec requires at least one argument".to_string());
    }
    if let Some(action) = blocked_pm_exec_approval_decision(&args) {
        return Err(format!(
            "access denied: `approval {action}` is forbidden via pm_exec; use the dedicated approval endpoint"
        ));
    }
    let env = core.get_env().await;
    let quick_action = quick::parse_quick_exec_action(&args);
    let remote_machine = machine
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if remote_machine.is_none() {
        if let Some(quick::QuickExecAction::Send { ref qid } | quick::QuickExecAction::Stop { ref qid }) =
            quick_action
        {
            let _ = quick::pre_heal_local_quick_session(core, &env, qid).await;
        }
    }

    finished("resolve_env");
    let mut res = if let Some(m) = remote_machine {
        let staged_args = quick::stage_remote_quick_attachments(&env, m, &args).await?;
        let normalized_argv = normalize_remote_pm_argv(m, &staged_args);
        let script = build_remote_pm_shell_script(&normalized_argv);
        let remote_argv = vec!["sh".to_string(), "-c".to_string(), script];
        run_hc_remote_exec(&env, m, cwd.as_deref(), &remote_argv, 120).await
    } else {
        run_pmlib_cli_subprocess(&env, &args, cwd.as_deref(), 120).await
    };

    if let (Some(ref action), Ok(ref mut cmd_res)) = (&quick_action, &mut res) {
        if quick::is_generic_quick_spawn_error(cmd_res) {
            if let Some(m) = remote_machine {
                cmd_res.stderr = quick::diagnose_remote_quick_spawn_failure(&env, m, action).await;
            } else {
                match quick::diagnose_local_quick_spawn_failure(&env, action).await {
                    quick::QuickSpawnDiagnosis::HealedLiveTerminal(term) => {
                        if matches!(action, quick::QuickExecAction::Send { .. }) {
                            match run_pmlib_cli_subprocess(&env, &args, cwd.as_deref(), 120).await {
                                Ok(retry_res) if retry_res.code == 0 => {
                                    *cmd_res = retry_res;
                                }
                                Ok(mut retry_res) => {
                                    retry_res.stderr =
                                        quick::format_healed_retry_failure(&term, &retry_res);
                                    *cmd_res = retry_res;
                                }
                                Err(err) => {
                                    cmd_res.stderr = format!(
                                        "re-attached live quick terminal {}, but retry failed: {err}",
                                        term.address
                                    );
                                }
                            }
                        } else {
                            cmd_res.stderr = quick::format_healed_retry_failure(&term, cmd_res);
                        }
                    }
                    quick::QuickSpawnDiagnosis::DiagnosticMessage(msg) => {
                        cmd_res.stderr = msg;
                    }
                }
            }
        }
    }

    finished("subprocess");
    core.invalidate_state_cache().await;
    finished("invalidate_cache");
    res
}

#[tauri::command]
pub async fn app_bootstrap(state: State<'_, AppState>) -> Result<BootstrapInfo, String> {
    app_bootstrap_core(&state.core).await
}

#[tauri::command]
pub async fn pm_state(state: State<'_, AppState>) -> Result<Value, String> {
    pm_state_core(&state.core).await
}

#[tauri::command]
pub async fn pm_tokens(
    scope: Option<String>,
    force: Option<bool>,
    machine: Option<String>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    pm_tokens_core(&state.core, scope, force, machine).await
}

#[tauri::command]
pub async fn pm_tokens_with_status(
    scope: Option<String>,
    force: Option<bool>,
    machine: Option<String>,
    state: State<'_, AppState>,
) -> Result<TokenQueryResult, String> {
    pm_tokens_with_status_core(&state.core, scope, force, machine).await
}

#[tauri::command]
pub async fn pm_project_query(
    subcommand: String,
    args: Vec<String>,
    machine: Option<String>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    pm_project_query_core(&state.core, subcommand, args, machine).await
}

#[tauri::command]
pub async fn pm_quick_query(
    subcommand: String,
    args: Vec<String>,
    machine: Option<String>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    pm_quick_query_core(&state.core, subcommand, args, machine).await
}

#[tauri::command]
pub async fn pm_helper_session(
    query: HelperSessionQuery,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    pm_helper_session_core(&state.core, query).await
}

#[tauri::command]
pub async fn pm_approval_get(
    req: ApprovalGetRequest,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    pm_approval_get_core(&state.core, req, true).await
}

#[tauri::command]
pub async fn pm_approval_decide(
    req: ApprovalDecideRequest,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    pm_approval_decide_core(&state.core, req, ApprovalChannel::Desktop).await
}

#[tauri::command]
pub async fn pm_exec(
    args: Vec<String>,
    machine: Option<String>,
    cwd: Option<String>,
    state: State<'_, AppState>,
) -> Result<CommandResult, String> {
    pm_exec_core(&state.core, args, machine, cwd).await
}

async fn run_installer_command(
    env: &ResolvedEnv,
    installer_args: &[String],
) -> Result<CommandResult, String> {
    let py = env
        .python
        .as_ref()
        .ok_or_else(|| "Python 3.9+ was not found on this machine".to_string())?;

    // Try `<python> -m pmlib.installer ...` first whenever available (or unconditionally first, then fallback)
    if runtime_has_installer_module(py) || py.fallback_setup_py.is_none() {
        let mut cmd = Command::new(&py.python_path);
        cmd.args(["-m", "pmlib.installer"]);
        cmd.args(installer_args);
        configure_python_env(&mut cmd, env, py);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let out = tokio::time::timeout(Duration::from_secs(30), cmd.output())
            .await
            .map_err(|_| "pmlib.installer timed out".to_string())?
            .map_err(|e| format!("failed to run pmlib.installer: {}", e))?;

        let stderr_str = String::from_utf8_lossy(&out.stderr).into_owned();
        let missing_installer_mod = !out.status.success()
            && stderr_str.contains("No module named")
            && stderr_str.contains("installer");

        if !missing_installer_mod {
            return Ok(CommandResult {
                code: out.status.code().unwrap_or(-1),
                stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                stderr: stderr_str,
            });
        }
    }

    // Fallback to bundled `setup.py` if `pmlib.installer` module is not yet installed
    if let Some(ref setup_py) = py.fallback_setup_py {
        let mut cmd = Command::new(&py.python_path);
        cmd.arg(setup_py);
        cmd.args(installer_args);
        configure_python_env(&mut cmd, env, py);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let out = tokio::time::timeout(Duration::from_secs(30), cmd.output())
            .await
            .map_err(|_| "setup.py timed out".to_string())?
            .map_err(|e| format!("failed to run setup.py: {}", e))?;

        return Ok(CommandResult {
            code: out.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        });
    }

    Err("pmlib.installer is not installed".to_string())
}

pub async fn pm_setup_status_core(core: &HostCore) -> Result<Value, String> {
    let env = core.get_env().await;
    // The installer reports skills and hooks; whether each CLI is on PATH and signed in is probed
    // here, without running the agents (no prompt, no network).
    let (status, (cli, homes)) = tokio::join!(
        installer_status(&env),
        crate::onboarding::probe_agent_cli_async(env.clone())
    );
    let mut status = status?;
    crate::onboarding::merge_cli_facts(&mut status, &cli, &homes);
    Ok(status)
}

async fn installer_status(env: &ResolvedEnv) -> Result<Value, String> {
    match run_installer_command(env, &["--status".to_string()]).await {
        Ok(res) if res.code == 0 => serde_json::from_str::<Value>(res.stdout.trim())
            .map_err(|e| format!("invalid installer status JSON: {}", e)),
        Ok(res) => {
            let err_text = if !res.stderr.trim().is_empty() {
                res.stderr.trim().to_string()
            } else {
                format!("installer --status exited with code {}", res.code)
            };
            Ok(json!({
                "agents": {},
                "bundled": null,
                "summary": {
                    "detected": [],
                    "installed": [],
                    "ready": [],
                    "outdated": []
                },
                "error": err_text
            }))
        }
        Err(e) => Ok(json!({
            "agents": {},
            "bundled": null,
            "summary": {
                "detected": [],
                "installed": [],
                "ready": [],
                "outdated": []
            },
            "error": e
        })),
    }
}

static INSTALLER_RUN_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn installer_run_guard() -> tokio::sync::MutexGuard<'static, ()> {
    INSTALLER_RUN_LOCK.lock().await
}

pub async fn pm_setup_run_core(
    core: &HostCore,
    agents: Option<Vec<String>>,
    uninstall: Option<bool>,
) -> Result<CommandResult, String> {
    let env = core.get_env().await;
    let mut args = Vec::new();
    if let Some(list) = agents {
        let cleaned: Vec<String> = list
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if !cleaned.is_empty() {
            args.push("--agents".to_string());
            args.push(cleaned.join(","));
        }
    }
    if uninstall.unwrap_or(false) {
        args.push("--uninstall".to_string());
    }

    // Setup runs one at a time: the onboarding installs the skill for several agents at once, and
    // concurrent installer runs would share the ledger's install receipts and backups.
    let _serial = installer_run_guard().await;
    let res = run_installer_command(&env, &args).await?;
    core.pmlib_rpc.shutdown().await;
    core.pmlib_heavy_rpc.shutdown().await;
    core.pmlib_rpc.reset_availability();
    core.pmlib_heavy_rpc.reset_availability();
    core.invalidate_state_cache().await;
    core.tokens_cache.write().await.clear();
    let _ = core.refresh_env().await;
    Ok(res)
}

#[tauri::command]
pub async fn pm_setup_status(state: State<'_, AppState>) -> Result<Value, String> {
    pm_setup_status_core(&state.core).await
}

#[tauri::command]
pub async fn pm_setup_run(
    agents: Option<Vec<String>>,
    uninstall: Option<bool>,
    state: State<'_, AppState>,
) -> Result<CommandResult, String> {
    pm_setup_run_core(&state.core, agents, uninstall).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn installer_runs_are_serialized() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        let running = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let runs = (0..4).map(|_| {
            let (running, peak) = (running.clone(), peak.clone());
            tokio::spawn(async move {
                let _g = installer_run_guard().await;
                let now = running.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(now, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(15)).await;
                running.fetch_sub(1, Ordering::SeqCst);
            })
        });
        for r in runs.collect::<Vec<_>>() {
            r.await.unwrap();
        }
        assert_eq!(peak.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn runtime_identity_diagnoses_legacy_malformed_and_different_builds() {
        let empty = BuildIdentity::read(&json!({}), "test").unwrap();
        assert!(BuildIdentity::warning(empty.as_ref(), "test").unwrap().contains("legacy"));
        let pin: Value = serde_json::from_str(include_str!("../../scripts/backend-source.lock.json")).unwrap();
        let sha = pin["source_sha"].as_str().unwrap();
        let mut value = json!({"source_sha":sha, "build_id":format!("sha256:{sha}"), "capabilities":["advisor","task_archive"]});
        let identity = BuildIdentity::read(&value, "ping").unwrap();
        assert!(BuildIdentity::warning(identity.as_ref(), "ping").is_none());
        value["capabilities"] = json!([true]);
        assert!(BuildIdentity::read(&value, "state").is_err());
        value["capabilities"] = json!(["advisor"]);
        value["build_id"] = json!("incorrect");
        assert!(BuildIdentity::read(&value, "state").is_err());
        let other = "1".repeat(64);
        value["source_sha"] = json!(other);
        value["build_id"] = json!(format!("sha256:{other}"));
        let different = BuildIdentity::read(&value, "state").unwrap();
        let warning = BuildIdentity::warning(different.as_ref(), "state").unwrap();
        assert!(warning.contains(sha) && warning.contains(&other));
    }

    #[test]
    fn test_format_and_parse_rpc_framing() {
        let req = format_rpc_request_line(42, "state", json!({}));
        assert!(req.ends_with('\n'));
        let parsed: Value = serde_json::from_str(req.trim()).unwrap();
        assert_eq!(parsed["jsonrpc"], "2.0");
        assert_eq!(parsed["id"], 42);
        assert_eq!(parsed["method"], "state");

        // Unrelated id ignored
        let other = r#"{"jsonrpc":"2.0","id":7,"result":{"ok":true}}"#;
        assert_eq!(parse_rpc_response_line(42, other).unwrap(), None);

        // Matching id parsed
        let ok_line = r#"{"jsonrpc":"2.0","id":42,"result":{"home":"/Users/test/.dudu","pms":[],"tasks":[],"events":[]}}"#;
        let res = parse_rpc_response_line(42, ok_line).unwrap().unwrap();
        assert_eq!(res["home"], "/Users/test/.dudu");

        // InvalidParams error detected
        let invalid_params = r#"{"jsonrpc":"2.0","id":42,"error":{"code":-32602,"message":"Invalid params"}}"#;
        assert!(matches!(
            parse_rpc_response_line(42, invalid_params),
            Err(RpcCallError::InvalidParams(_))
        ));

        // Domain error detected
        let domain_err = r#"{"jsonrpc":"2.0","id":42,"error":{"code":1,"message":"project not found"}}"#;
        assert!(matches!(
            parse_rpc_response_line(42, domain_err),
            Err(RpcCallError::Domain { code: 1, .. })
        ));
    }

    #[test]
    fn test_unwrap_cli_rpc_result_variants() {
        // Direct JSON payload
        let direct = json!({ "events": [{ "kind": "turn" }] });
        assert_eq!(unwrap_cli_rpc_result(direct.clone()).unwrap(), direct);

        // Wrapped stdout envelope
        let wrapped = json!({
            "code": 0,
            "stdout": "{\"files\":[\"README.md\"]}\n",
            "stderr": ""
        });
        assert_eq!(
            unwrap_cli_rpc_result(wrapped).unwrap(),
            json!({ "files": ["README.md"] })
        );

        // Non-zero exit envelope
        let failed = json!({
            "code": 2,
            "stdout": "",
            "stderr": "unknown project slug"
        });
        assert_eq!(
            unwrap_cli_rpc_result(failed).unwrap_err(),
            "unknown project slug"
        );
    }

    #[tokio::test]
    async fn test_mock_pmlib_rpc_sidecar_roundtrip() {
        let tmp = tempfile::tempdir().unwrap();
        let pkg_dir = tmp.path().join("pmlib");
        std::fs::create_dir_all(&pkg_dir).unwrap();
        std::fs::write(pkg_dir.join("__init__.py"), "__version__ = '0.9.9'\n").unwrap();
        std::fs::write(
            pkg_dir.join("__main__.py"),
            r#"import json, sys
if sys.argv[1:2] == ["rpc"]:
    for raw in sys.stdin:
        req = json.loads(raw)
        rid = req.get("id")
        method = req.get("method")
        if method == "state":
            resp = {"jsonrpc": "2.0", "id": rid, "result": {"home": "/tmp/mock", "pms": [], "tasks": [], "events": []}}
        elif method == "cli":
            params = req.get("params")
            argv = params if isinstance(params, list) else params.get("args", [])
            resp = {"jsonrpc": "2.0", "id": rid, "result": {"echo": argv}}
        else:
            resp = {"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "Method not found"}}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()
"#,
        )
        .unwrap();
        std::fs::write(pkg_dir.join("rpc.py"), "# marker\n").unwrap();

        let env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = env.python.clone() else {
            return;
        };
        let mock_py = PythonRuntime {
            python_path: base_py.python_path,
            pmlib_available: true,
            pmlib_version: Some("0.9.9".to_string()),
            pythonpath: Some(tmp.path().to_path_buf()),
            pmlib_package_dir: Some(pkg_dir.clone()),
            has_module_main: true,
            has_rpc_module: true,
            has_installer_module: false,
            has_quick_module: true,
            has_advisor_module: true,
            fallback_pm_py: None,
            fallback_setup_py: None,
        };

        let mgr = PmlibRpcManager::new();
        let state_res = mgr.call(&env, &mock_py, "state", json!({})).await.unwrap();
        assert_eq!(state_res["home"], "/tmp/mock");

        let cli_res = mgr
            .call_cli(
                &env,
                &mock_py,
                &["project".to_string(), "events".to_string(), "dudu".to_string()],
            )
            .await
            .unwrap();
        assert_eq!(cli_res["echo"], json!(["project", "events", "dudu"]));
        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn test_remote_hc_machine_prefix_stripping_and_posix_shell_quoting() {
        // 1) Pure argv normalization checks
        assert_eq!(
            normalize_remote_pm_argv(
                "vps",
                &[
                    "project".to_string(),
                    "conversation".to_string(),
                    "vps/my-proj".to_string(),
                    "--task".to_string(),
                    "vps/t-42".to_string(),
                ]
            ),
            vec!["project", "conversation", "my-proj", "--task", "t-42"]
        );

        // User message text starting with `vps/` MUST NOT be stripped, while slug IS stripped!
        assert_eq!(
            normalize_remote_pm_argv(
                "vps",
                &[
                    "send".to_string(),
                    "vps/my-proj".to_string(),
                    "vps/deploy looks good; it's $(ready)".to_string(),
                    "--task=vps/t-7".to_string(),
                ]
            ),
            vec![
                "send",
                "my-proj",
                "vps/deploy looks good; it's $(ready)",
                "--task=t-7",
            ]
        );

        // 2) Live subprocess test with a mock `hc` script executing `sh -c <script>` locally
        //    to verify POSIX single-quoting preserves `'`, spaces, `$()`, and `--flags` verbatim!
        let tmp = tempfile::tempdir().unwrap();
        let fake_home = tmp.path().join("remote-home");
        let fake_pm_dir = fake_home.join(".claude/skills/pm/scripts");
        std::fs::create_dir_all(&fake_pm_dir).unwrap();

        let fake_pm_py = fake_pm_dir.join("pm.py");
        std::fs::write(
            &fake_pm_py,
            "import json, sys\nprint(json.dumps({'received': sys.argv[1:]}))\n",
        )
        .unwrap();

        let mock_hc = tmp.path().join("hc");
        std::fs::write(
            &mock_hc,
            format!(
                "#!/bin/sh\n\
                 # Verify `exec --on vps --timeout ... -- sh -c <script>`\n\
                 while [ $# -gt 0 ]; do\n\
                   if [ \"$1\" = \"--\" ]; then shift; break; fi\n\
                   shift\n\
                 done\n\
                 HOME='{}' exec \"$@\"\n",
                fake_home.display()
            ),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&mock_hc, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: format!("{}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", tmp.path().display()),
            pm_home_env: Some(tmp.path().join("ledger").to_string_lossy().into_owned()),
            ledger_home: tmp.path().join("ledger"),
            hc_path: Some(mock_hc),
            hc_version: Some("0.1.0-mock".to_string()),
            python: None,
        ..Default::default()
        };
        let core = HostCore::new_with_env(env);

        let tricky_note = "it's a 'quoted' $HOME $(echo NO_EXEC) `uname` --flag";
        let query_val = pm_project_query_core(
            &core,
            "tasks".to_string(),
            vec![
                "vps/orbit".to_string(),
                "--task".to_string(),
                "vps/t-99".to_string(),
                "--note".to_string(),
                tricky_note.to_string(),
            ],
            Some("vps".to_string()),
        )
        .await
        .unwrap();

        assert_eq!(
            query_val["received"],
            json!(["project", "tasks", "orbit", "--task", "t-99", "--note", tricky_note])
        );

        let exec_res = pm_exec_core(
            &core,
            vec![
                "send".to_string(),
                "vps/orbit".to_string(),
                tricky_note.to_string(),
            ],
            Some("vps".to_string()),
            None,
        )
        .await
        .unwrap();
        assert_eq!(exec_res.code, 0);
        let parsed_exec: Value = serde_json::from_str(exec_res.stdout.trim()).unwrap();
        assert_eq!(parsed_exec["received"], json!(["send", "orbit", tricky_note]));
    }

    #[tokio::test]
    async fn test_pm_tokens_core_argv_and_cli_fallback() {
        assert_eq!(
            build_pm_tokens_argv(None),
            vec!["tokens", "--json", "--all"]
        );
        assert_eq!(
            build_pm_tokens_argv(Some("  ")),
            vec!["tokens", "--json", "--all"]
        );
        assert_eq!(
            build_pm_tokens_argv(Some("__all__")),
            vec!["tokens", "--json", "--all"]
        );
        assert_eq!(
            build_pm_tokens_argv(Some("all")),
            vec!["tokens", "--json", "--all"]
        );
        assert_eq!(
            build_pm_tokens_argv(Some(" pm-dudu ")),
            vec!["tokens", "--json", "pm-dudu"]
        );

        let base_env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = base_env.python else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let ledger_dir = tmp.path().join("ledger");
        std::fs::create_dir_all(&ledger_dir).unwrap();

        let pkg_dir = tmp.path().join("pmlib");
        std::fs::create_dir_all(&pkg_dir).unwrap();
        std::fs::write(pkg_dir.join("__init__.py"), "__version__ = '0.9.9'\n").unwrap();
        std::fs::write(
            pkg_dir.join("__main__.py"),
            r#"import json, os, sys
if sys.argv[1:2] == ["rpc"]:
    sys.exit(1)
print(json.dumps({
    "ok": True,
    "argv": sys.argv[1:],
    "pm_home": os.environ.get("PM_HOME", ""),
    "projects": {}
}))
"#,
        )
        .unwrap();

        let mock_env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: base_env.path,
            pm_home_env: Some(ledger_dir.to_string_lossy().into_owned()),
            ledger_home: ledger_dir.clone(),
            hc_path: None,
            hc_version: None,
            python: Some(PythonRuntime {
                python_path: base_py.python_path,
                pmlib_available: true,
                pmlib_version: Some("0.9.9".to_string()),
                pythonpath: Some(tmp.path().to_path_buf()),
                pmlib_package_dir: Some(pkg_dir.clone()),
                has_module_main: true,
                has_rpc_module: false,
                has_installer_module: false,
                has_quick_module: false,
                has_advisor_module: false,
                fallback_pm_py: None,
                fallback_setup_py: None,
            }),
            ..Default::default()
        };

        let core = HostCore::new_with_env(mock_env);
        let all_res = pm_tokens_core(&core, Some("__all__".to_string()), Some(true), None)
            .await
            .unwrap();
        assert_eq!(all_res["ok"], true);
        assert_eq!(all_res["argv"], json!(["tokens", "--json", "--all"]));
        assert_eq!(all_res["pm_home"], ledger_dir.to_string_lossy().as_ref());

        let scoped_res = pm_tokens_core(&core, Some("pm-dudu".to_string()), None, None)
            .await
            .unwrap();
        assert_eq!(scoped_res["argv"], json!(["tokens", "--json", "pm-dudu"]));
    }

    #[tokio::test]
    async fn test_pm_state_cache_ttl_and_invalidation() {
        let base_env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = base_env.python else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let ledger_dir = tmp.path().join("ledger");
        std::fs::create_dir_all(&ledger_dir).unwrap();
        let counter_file = tmp.path().join("calls.txt");

        let pkg_dir = tmp.path().join("pmlib");
        std::fs::create_dir_all(&pkg_dir).unwrap();
        std::fs::write(pkg_dir.join("__init__.py"), "__version__ = '0.9.9'\n").unwrap();
        std::fs::write(
            pkg_dir.join("__main__.py"),
            format!(
                r#"import json, pathlib, sys
if sys.argv[1:2] == ["rpc"]:
    sys.exit(1)
p = pathlib.Path({counter:?})
n = int(p.read_text()) + 1 if p.exists() else 1
p.write_text(str(n))
print(json.dumps({{"call_count": n, "pms": [], "tasks": [], "events": []}}))
"#,
                counter = counter_file.to_string_lossy()
            ),
        )
        .unwrap();

        let mock_env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: base_env.path,
            pm_home_env: Some(ledger_dir.to_string_lossy().into_owned()),
            ledger_home: ledger_dir,
            hc_path: None,
            hc_version: None,
            python: Some(PythonRuntime {
                python_path: base_py.python_path,
                pmlib_available: true,
                pmlib_version: Some("0.9.9".to_string()),
                pythonpath: Some(tmp.path().to_path_buf()),
                pmlib_package_dir: Some(pkg_dir.clone()),
                has_module_main: true,
                has_rpc_module: false,
                has_installer_module: false,
                has_quick_module: false,
                has_advisor_module: false,
                fallback_pm_py: None,
                fallback_setup_py: None,
            }),
            ..Default::default()
        };

        let core = HostCore::new_with_env(mock_env);
        let first = pm_state_core(&core).await.unwrap();
        assert_eq!(first["call_count"], 1);

        let second = pm_state_core(&core).await.unwrap();
        assert_eq!(second["call_count"], 1, "expected cached pm_state response within TTL");

        core.invalidate_state_cache().await;
        let third = pm_state_core(&core).await.unwrap();
        assert_eq!(third["call_count"], 2, "expected fresh call after invalidate_state_cache");
    }

    const SUMMARY_QUERY: ChangeQuery = ChangeQuery { view: Some("summary"), list: None };
    const PATCH_QUERY: ChangeQuery = ChangeQuery { view: Some("patch"), list: None };

    #[test]
    fn change_transport_requires_whole_versioned_pages() {
        let summary = json!({
            "schema": "task-diff/v1", "view": "summary", "state": "ok",
            "project": "project-a", "task": "task-a", "snapshot": "snapshot-a",
            "repos": [], "warnings": [], "touched": [], "next_cursor": null
        });
        assert_eq!(
            change_output(0, &summary.to_string(), "", SUMMARY_QUERY),
            Ok(summary.clone())
        );
        for stdout in ["{", "{}", "", "diff --git a/a b/a"] {
            let rpc = json!({ "code": 0, "stdout": stdout, "stderr": "" });
            assert_eq!(
                change_rpc_value(rpc, SUMMARY_QUERY),
                Err("invalid_diff_response".into())
            );
        }
        let mut missing = summary.clone();
        missing.as_object_mut().unwrap().remove("touched");
        assert!(change_rpc_value(missing, SUMMARY_QUERY).is_err());
        let mut incomplete_row = summary.clone();
        incomplete_row["repos"] = json!([{"repo_id": "repo-a"}]);
        assert!(change_rpc_value(incomplete_row, SUMMARY_QUERY).is_err());
        assert!(change_rpc_value(summary, PATCH_QUERY).is_err());
        assert!(change_output(0, "{", "", ChangeQuery::default()).is_err());
        assert_eq!(
            change_output(0, "diff --git a/a b/a", "", ChangeQuery::default()),
            Ok(json!("diff --git a/a b/a"))
        );
        assert_eq!(
            change_output(0, r#"{"state":"no_repo"}"#, "", ChangeQuery::default()),
            Ok(json!({"state": "no_repo"}))
        );
        let stale = json!({"schema": "task-diff/v1", "error": {"code": "stale_snapshot"}});
        assert_eq!(
            change_output(1, &stale.to_string(), "failed", PATCH_QUERY),
            Err("stale_snapshot".into())
        );
        assert_eq!(
            change_output(
                2,
                "",
                "unrecognized arguments: --format task-diff-v1 --view summary",
                SUMMARY_QUERY
            ),
            Err("unsupported_diff_format".into())
        );
    }

    #[test]
    fn change_summary_requires_nullable_repository_statistics() {
        let summary = json!({
            "schema": "task-diff/v1", "view": "summary", "state": "ok", "project": "project-a",
            "task": "task-a", "snapshot": "snapshot-a", "warnings": [], "touched": [], "next_cursor": null,
            "repos": [{"repo_id":"repo-a", "alias":"repo-a", "ownership":"shared", "state":"unavailable",
                "files":null, "plus":null, "minus":null, "branch":null, "stats_complete":false,
                "counts":{"committed":null,"working":null,"untracked":null}}]
        });
        assert!(change_value(summary.clone(), SUMMARY_QUERY).is_ok());
        for key in ["files", "plus", "minus"] {
            let mut page = summary.clone();
            page["repos"][0].as_object_mut().unwrap().remove(key);
            assert!(change_value(page, SUMMARY_QUERY).is_err(), "missing {key}");
        }
    }

    #[test]
    fn change_files_requires_requested_list() {
        let commits = json!({
            "schema": "task-diff/v1", "view": "files", "state":"ok", "project":"project-a",
            "task":"task-a", "snapshot":"snapshot-a", "repo_id":"repo-a", "next_cursor":null,
            "commits":[{"oid":"commit-a"}]
        });
        let mut files = commits.clone();
        files.as_object_mut().unwrap().remove("commits");
        files["files"] = json!([]);
        for (args, want_commits) in [
            (vec!["--view", "files"], false),
            (vec!["--view", "files", "--commit", "commit-a"], false),
            (vec!["--view", "files", "--list", "commits"], true),
            (vec!["--list=commits", "--view=files"], true),
        ] {
            let argv: Vec<_> = args.into_iter().map(str::to_owned).collect();
            let query = ChangeQuery::from_args(&argv);
            assert_eq!(change_value(commits.clone(), query).is_ok(), want_commits);
            assert_eq!(change_value(files.clone(), query).is_ok(), !want_commits);
        }
    }

    #[test]
    fn change_remote_selectors_are_opaque() {
        let args = [
            "project",
            "change",
            "remote-a/project-a",
            "remote-a/task-a",
            "--repo-id",
            "remote-a/repo-a",
            "--file-id",
            "file-a",
            "--stage",
            "unstaged",
            "--cursor",
            "remote-a/cursor-a",
        ];
        let normalized = normalize_remote_pm_argv("remote-a", &args.map(String::from));
        assert_eq!(&normalized[2..4], &["project-a", "task-a"]);
        assert_eq!(&normalized[4..], &args[4..]);
    }

    #[test]
    fn test_normalize_remote_pm_argv_quick_commands() {
        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "quick".to_string(),
                    "send".to_string(),
                    "dev/q-123".to_string(),
                    "--text".to_string(),
                    "dev/foo".to_string(),
                ]
            ),
            vec!["quick", "send", "q-123", "--text", "dev/foo"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "project".to_string(),
                    "set-space".to_string(),
                    "dev/dudu-stack".to_string(),
                    "sp123".to_string(),
                    "--space-name".to_string(),
                    "dev/Dudu Stack".to_string(),
                ]
            ),
            vec![
                "project",
                "set-space",
                "dudu-stack",
                "sp123",
                "--space-name",
                "dev/Dudu Stack",
            ]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "quick".to_string(),
                    "session".to_string(),
                    "dev/q-123".to_string(),
                    "--limit".to_string(),
                    "80".to_string(),
                ]
            ),
            vec!["quick", "session", "q-123", "--limit", "80"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "quick".to_string(),
                    "files".to_string(),
                    "dev/q-123".to_string(),
                    "--read".to_string(),
                    "dev/out.csv".to_string(),
                ]
            ),
            vec!["quick", "files", "q-123", "--read", "dev/out.csv"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "quick".to_string(),
                    "promote".to_string(),
                    "dev/q-123".to_string(),
                    "--name".to_string(),
                    "dev/tool".to_string(),
                    "--folder".to_string(),
                    "/tmp/x".to_string(),
                ]
            ),
            vec!["quick", "promote", "q-123", "--name", "dev/tool", "--folder", "/tmp/x"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "project".to_string(),
                    "rename".to_string(),
                    "dev/pm-dudu".to_string(),
                    "dev/Dudu Studio".to_string(),
                ]
            ),
            vec!["project", "rename", "pm-dudu", "dev/Dudu Studio"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "project".to_string(),
                    "folders".to_string(),
                    "ls".to_string(),
                    "dev/pm-dudu".to_string(),
                ]
            ),
            vec!["project", "folders", "ls", "pm-dudu"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "project".to_string(),
                    "folders".to_string(),
                    "add".to_string(),
                    "dev/pm-dudu".to_string(),
                    "~/project/repos/extra".to_string(),
                    "--alias".to_string(),
                    "dev/extra".to_string(),
                ]
            ),
            vec![
                "project",
                "folders",
                "add",
                "pm-dudu",
                "~/project/repos/extra",
                "--alias",
                "dev/extra",
            ]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "project".to_string(),
                    "folders".to_string(),
                    "remove".to_string(),
                    "dev/pm-dudu".to_string(),
                    "extra".to_string(),
                    "--force".to_string(),
                ]
            ),
            vec!["project", "folders", "remove", "pm-dudu", "extra", "--force"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "quick".to_string(),
                    "start".to_string(),
                    "--profile".to_string(),
                    "carbon".to_string(),
                    "dev/hello".to_string(),
                ]
            ),
            vec!["quick", "start", "--profile", "carbon", "dev/hello"]
        );
    }

    #[test]
    fn test_normalize_remote_pm_argv_advise_commands() {
        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "advise".to_string(),
                    "config".to_string(),
                    "--project".to_string(),
                    "dev/dudu".to_string(),
                    "--profile".to_string(),
                    "carbon".to_string(),
                    "--max-calls".to_string(),
                    "3".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec![
                "advise",
                "config",
                "--project",
                "dudu",
                "--profile",
                "carbon",
                "--max-calls",
                "3",
                "--json",
            ]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "advise".to_string(),
                    "config".to_string(),
                    "--project=dev/dudu".to_string(),
                    "--profile".to_string(),
                    "off".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec!["advise", "config", "--project=dudu", "--profile", "off", "--json"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "advise".to_string(),
                    "config".to_string(),
                    "--pm".to_string(),
                    "dev/pm-dudu".to_string(),
                    "--clear".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec!["advise", "config", "--pm", "pm-dudu", "--clear", "--json"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "advise".to_string(),
                    "config".to_string(),
                    "--profile".to_string(),
                    "neon".to_string(),
                    "--max-calls".to_string(),
                    "4".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec!["advise", "config", "--profile", "neon", "--max-calls", "4", "--json"]
        );

        // `pm.py advise --pm --ask "..."` treats `--pm` as boolean flag and keeps `--ask` intact
        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "advise".to_string(),
                    "--pm".to_string(),
                    "--ask".to_string(),
                    "dev/keep-this-question".to_string(),
                    "--profile".to_string(),
                    "carbon".to_string(),
                    "--timeout".to_string(),
                    "180".to_string(),
                ]
            ),
            vec![
                "advise",
                "--pm",
                "--ask",
                "dev/keep-this-question",
                "--profile",
                "carbon",
                "--timeout",
                "180",
            ]
        );

        // `pm.py advise --task dev/task-1 --ask "dev/q" --diff` strips `--task` but keeps `--ask`
        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "advise".to_string(),
                    "--task".to_string(),
                    "dev/task-1".to_string(),
                    "--ask".to_string(),
                    "dev/q".to_string(),
                    "--diff".to_string(),
                ]
            ),
            vec!["advise", "--task", "task-1", "--ask", "dev/q", "--diff"]
        );
    }

    #[tokio::test]
    async fn test_pm_quick_query_core_json_flags_and_pm_py_fallback() {
        let base_env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = base_env.python else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let ledger_dir = tmp.path().join("ledger");
        std::fs::create_dir_all(&ledger_dir).unwrap();

        let pm_py = tmp.path().join("pm.py");
        std::fs::write(
            &pm_py,
            "import json, sys\nprint(json.dumps({'argv': sys.argv[1:]}))\n",
        )
        .unwrap();

        let mock_env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: base_env.path,
            pm_home_env: Some(ledger_dir.to_string_lossy().into_owned()),
            ledger_home: ledger_dir,
            hc_path: None,
            hc_version: None,
            python: Some(PythonRuntime {
                python_path: base_py.python_path,
                pmlib_available: true,
                pmlib_version: Some("0.9.9".to_string()),
                pythonpath: Some(tmp.path().to_path_buf()),
                pmlib_package_dir: None,
                has_module_main: false,
                has_rpc_module: false,
                has_installer_module: false,
                has_quick_module: true,
                has_advisor_module: false,
                fallback_pm_py: Some(pm_py),
                fallback_setup_py: None,
            }),
            ..Default::default()
        };

        let core = HostCore::new_with_env(mock_env);

        let session_res = pm_quick_query_core(
            &core,
            "session".to_string(),
            vec!["q-1".to_string(), "--limit".to_string(), "80".to_string()],
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            session_res["argv"],
            json!(["quick", "session", "q-1", "--limit", "80"])
        );

        let files_res = pm_quick_query_core(
            &core,
            "files".to_string(),
            vec!["q-1".to_string()],
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            files_res["argv"],
            json!(["quick", "files", "q-1", "--json"])
        );

        let summary_res = pm_quick_query_core(
            &core,
            "summary".to_string(),
            vec!["q-1".to_string(), "--limit".to_string(), "6".to_string()],
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            summary_res["argv"],
            json!(["quick", "summary", "q-1", "--limit", "6", "--json"])
        );

        let ls_project_res = pm_quick_query_core(
            &core,
            "ls".to_string(),
            vec![
                "--project".to_string(),
                "alpha".to_string(),
                "--summary".to_string(),
            ],
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            ls_project_res["argv"],
            json!(["quick", "ls", "--project", "alpha", "--summary", "--json"])
        );
    }

    #[test]
    fn test_normalize_remote_pm_argv_quick_project_link_handoff_and_outbox() {
        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "quick".to_string(),
                    "start".to_string(),
                    "--project".to_string(),
                    "dev/alpha".to_string(),
                    "--text".to_string(),
                    "dev/keep-me".to_string(),
                    "--async".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec!["quick", "start", "--project", "alpha", "--text", "dev/keep-me", "--async", "--json"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "quick".to_string(),
                    "link".to_string(),
                    "dev/q-42".to_string(),
                    "--project".to_string(),
                    "dev/alpha".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec!["quick", "link", "q-42", "--project", "alpha", "--json"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "quick".to_string(),
                    "unlink".to_string(),
                    "dev/q-42".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec!["quick", "unlink", "q-42", "--json"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "quick".to_string(),
                    "handoff".to_string(),
                    "--to".to_string(),
                    "library".to_string(),
                    "dev/q-42".to_string(),
                    "--project".to_string(),
                    "dev/alpha".to_string(),
                    "--path".to_string(),
                    "dev/notes.md".to_string(),
                    "--if-version".to_string(),
                    "dev/v1".to_string(),
                    "--text".to_string(),
                    "dev/body".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec![
                "quick", "handoff", "--to", "library", "q-42",
                "--project", "alpha", "--path", "dev/notes.md",
                "--if-version", "dev/v1", "--text", "dev/body", "--json"
            ]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "quick".to_string(),
                    "send-to-pm".to_string(),
                    "dev/q-42".to_string(),
                    "--project=dev/alpha".to_string(),
                    "--text".to_string(),
                    "dev/summary".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec!["quick", "send-to-pm", "q-42", "--project=alpha", "--text", "dev/summary", "--json"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "quick".to_string(),
                    "ls".to_string(),
                    "--project".to_string(),
                    "dev/alpha".to_string(),
                    "--summary".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec!["quick", "ls", "--project", "alpha", "--summary", "--json"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "outbox".to_string(),
                    "snooze".to_string(),
                    "--item".to_string(),
                    "quick:dev/q-42".to_string(),
                    "--for".to_string(),
                    "1d".to_string(),
                    "--project".to_string(),
                    "dev/alpha".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec![
                "outbox", "snooze", "--item", "quick:q-42",
                "--for", "1d", "--project", "alpha", "--json"
            ]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "outbox".to_string(),
                    "mute".to_string(),
                    "--item=quick:dev/q-42".to_string(),
                    "--project".to_string(),
                    "dev/alpha".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec!["outbox", "mute", "--item=quick:q-42", "--project", "alpha", "--json"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "dev",
                &[
                    "outbox".to_string(),
                    "snooze".to_string(),
                    "--topic".to_string(),
                    "stale".to_string(),
                    "--for".to_string(),
                    "1d".to_string(),
                    "--project".to_string(),
                    "dev/alpha".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec!["outbox", "snooze", "--topic", "stale", "--for", "1d", "--project", "alpha", "--json"]
        );
    }

    #[tokio::test]
    async fn test_quick_fallback_to_pm_py_preserves_persistent_rpc_for_non_quick() {
        let base_env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = base_env.python else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let rpc_root = tmp.path().join("rpc_root");
        let quick_root = tmp.path().join("quick_root");
        let ledger_dir = tmp.path().join("ledger");
        std::fs::create_dir_all(rpc_root.join("pmlib")).unwrap();
        std::fs::create_dir_all(quick_root.join("pmlib").join("quick")).unwrap();
        std::fs::create_dir_all(&ledger_dir).unwrap();

        // rpc_root has __init__.py, __main__.py, and rpc.py — NO `pmlib.quick`.
        std::fs::write(rpc_root.join("pmlib/__init__.py"), "__version__ = '0.9.9'\n").unwrap();
        std::fs::write(
            rpc_root.join("pmlib/rpc.py"),
            r#"import json, os, sys
calls = 0
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    rid = req.get("id")
    method = req.get("method")
    params = req.get("params") or {}
    if method == "state":
        calls += 1
        resp = {"id": rid, "result": {"via": "rpc", "pid": os.getpid(), "calls": calls, "pms": [], "tasks": [], "events": []}}
    else:
        resp = {"id": rid, "error": {"code": -32601, "message": f"unexpected rpc method: {method} {params}"}}
    sys.stdout.write(json.dumps(resp) + "\n")
    sys.stdout.flush()
"#,
        )
        .unwrap();
        std::fs::write(
            rpc_root.join("pmlib/__main__.py"),
            r#"import json, sys
if len(sys.argv) > 1 and sys.argv[1] == "rpc":
    import pmlib.rpc
else:
    print(json.dumps({"via": "module_main", "argv": sys.argv[1:]}))
"#,
        )
        .unwrap();

        // quick_root has fallback pm.py + sibling pmlib.quick.
        std::fs::write(quick_root.join("pmlib/__init__.py"), "__version__ = '0.9.9'\n").unwrap();
        std::fs::write(quick_root.join("pmlib/quick/__init__.py"), "HAS_QUICK = True\n").unwrap();
        std::fs::write(
            quick_root.join("pm.py"),
            r#"import json, sys
import pmlib.quick
print(json.dumps({"via": "pm_py", "quick_loaded": getattr(pmlib.quick, "HAS_QUICK", False), "argv": sys.argv[1:]}))
"#,
        )
        .unwrap();

        let mock_env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: base_env.path,
            pm_home_env: Some(ledger_dir.to_string_lossy().into_owned()),
            ledger_home: ledger_dir,
            hc_path: None,
            hc_version: None,
            python: Some(PythonRuntime {
                python_path: base_py.python_path,
                pmlib_available: true,
                pmlib_version: Some("0.9.9".to_string()),
                pythonpath: Some(rpc_root),
                pmlib_package_dir: None,
                has_module_main: true,
                has_rpc_module: true,
                has_installer_module: false,
                has_quick_module: false,
                has_advisor_module: false,
                fallback_pm_py: Some(quick_root.join("pm.py")),
                fallback_setup_py: None,
            }),
            ..Default::default()
        };

        let core = HostCore::new_with_env(mock_env);

        // 1. Non-quick `state` starts and uses persistent RPC sidecar.
        let st1 = pm_state_core(&core).await.unwrap();
        assert_eq!(st1["via"], "rpc");
        assert_eq!(st1["calls"], 1);
        let pid1 = st1["pid"].as_i64().unwrap();

        // 2. Quick query falls back cleanly to fallback_pm_py (without poisoning RPC).
        let files_res = pm_quick_query_core(&core, "files".to_string(), vec!["q-1".to_string()], None)
            .await
            .unwrap();
        assert_eq!(files_res["via"], "pm_py");
        assert_eq!(files_res["quick_loaded"], true);
        assert_eq!(files_res["argv"], json!(["quick", "files", "q-1", "--json"]));

        // 3. `pm_exec_core` for `quick` subcommand also falls back to fallback_pm_py.
        let quick_exec = pm_exec_core(
            &core,
            vec!["quick".to_string(), "archive".to_string(), "q-1".to_string(), "--json".to_string()],
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(quick_exec.code, 0);
        let quick_exec_json: Value = serde_json::from_str(quick_exec.stdout.trim()).unwrap();
        assert_eq!(quick_exec_json["via"], "pm_py");
        assert_eq!(quick_exec_json["quick_loaded"], true);

        // 4. `pm_exec_core` for non-quick subcommand still uses `-m pmlib`.
        let ver_exec = pm_exec_core(&core, vec!["version".to_string()], None, None)
            .await
            .unwrap();
        assert_eq!(ver_exec.code, 0);
        let ver_json: Value = serde_json::from_str(ver_exec.stdout.trim()).unwrap();
        assert_eq!(ver_json["via"], "module_main");
        assert_eq!(ver_json["argv"], json!(["version"]));

        // 5. Persistent RPC sidecar is still alive with the same PID and incremented call count.
        let st2 = pm_state_core(&core).await.unwrap();
        assert_eq!(st2["via"], "rpc");
        assert_eq!(st2["pid"].as_i64().unwrap(), pid1);
        assert_eq!(st2["calls"], 2);
    }

    #[test]
    fn test_pmlib_source_fingerprint_detects_nested_edit_add_delete_and_ignores_pycache() {
        let tmp = tempfile::tempdir().unwrap();
        let pkg_dir = tmp.path().join("pmlib");
        let quick_dir = pkg_dir.join("quick");
        let pycache_dir = quick_dir.join("__pycache__");
        std::fs::create_dir_all(&pycache_dir).unwrap();

        let init_py = pkg_dir.join("__init__.py");
        let service_py = quick_dir.join("service.py");
        let pm_py = tmp.path().join("pm.py");
        std::fs::write(&init_py, "__version__ = '0.9.9'\n").unwrap();
        std::fs::write(&service_py, "VERSION = 'v1'\n").unwrap();
        std::fs::write(&pm_py, "# pm entry v1\n").unwrap();

        let targets = vec![pkg_dir.clone(), pm_py.clone()];
        let fp1 = compute_pmlib_source_fingerprint(&targets).unwrap();
        assert_eq!(fp1.file_count, 3);

        // Writing __pycache__ bytecode or hidden files must NOT alter the fingerprint.
        std::fs::write(pycache_dir.join("service.cpython-313.pyc"), b"compiled-bytes").unwrap();
        std::fs::write(quick_dir.join(".hidden.py"), "# ignored\n").unwrap();
        let fp_after_noise = compute_pmlib_source_fingerprint(&targets).unwrap();
        assert_eq!(fp_after_noise, fp1);

        // Updating a nested submodule `.py` changes the fingerprint.
        std::fs::write(&service_py, "VERSION = 'v2-updated-length'\n").unwrap();
        let fp2 = compute_pmlib_source_fingerprint(&targets).unwrap();
        assert_ne!(fp2, fp1);
        assert_eq!(fp2.file_count, 3);

        // Adding a new `.py` file changes file_count and digest.
        let extra_py = quick_dir.join("pi_sessions.py");
        std::fs::write(&extra_py, "HAS_PI = True\n").unwrap();
        let fp3 = compute_pmlib_source_fingerprint(&targets).unwrap();
        assert_ne!(fp3, fp2);
        assert_eq!(fp3.file_count, 4);

        // Deleting that `.py` file restores file_count and changes digest.
        std::fs::remove_file(&extra_py).unwrap();
        let fp4 = compute_pmlib_source_fingerprint(&targets).unwrap();
        assert_ne!(fp4, fp3);
        assert_eq!(fp4.file_count, 3);

        // Updating sibling `pm.py` also changes the fingerprint.
        std::fs::write(&pm_py, "# pm entry v2 with new code\n").unwrap();
        let fp5 = compute_pmlib_source_fingerprint(&targets).unwrap();
        assert_ne!(fp5, fp4);
    }

    fn write_versioned_mock_pmlib(root: &Path, spawn_log: &Path, version_tag: &str) {
        let pkg_dir = root.join("pmlib");
        let quick_dir = pkg_dir.join("quick");
        std::fs::create_dir_all(&quick_dir).unwrap();
        std::fs::write(pkg_dir.join("__init__.py"), "__version__ = '0.9.9'\n").unwrap();
        std::fs::write(
            quick_dir.join("__init__.py"),
            "from .service import QUICK_VERSION\n",
        )
        .unwrap();
        std::fs::write(
            quick_dir.join("service.py"),
            format!("QUICK_VERSION = {:?}\n", version_tag),
        )
        .unwrap();
        std::fs::write(
            pkg_dir.join("rpc.py"),
            format!(
                r#"import json, os, pathlib, sys
from pmlib.quick import QUICK_VERSION

log_path = pathlib.Path({spawn_log:?})
with log_path.open("a", encoding="utf-8") as fh:
    fh.write(f"{{os.getpid()}}:{{QUICK_VERSION}}\n")

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    req = json.loads(line)
    rid = req.get("id")
    method = req.get("method")
    if method == "cli":
        params = req.get("params")
        argv = params if isinstance(params, list) else params.get("args", [])
        resp = {{"jsonrpc": "2.0", "id": rid, "result": {{"version": QUICK_VERSION, "pid": os.getpid(), "argv": argv}}}}
    elif method == "state":
        resp = {{"jsonrpc": "2.0", "id": rid, "result": {{"version": QUICK_VERSION, "pid": os.getpid(), "pms": [], "tasks": [], "events": []}}}}
    else:
        resp = {{"jsonrpc": "2.0", "id": rid, "error": {{"code": -32601, "message": "Method not found"}}}}
    sys.stdout.write(json.dumps(resp) + "\n")
    sys.stdout.flush()
"#,
                spawn_log = spawn_log.to_string_lossy()
            ),
        )
        .unwrap();
        std::fs::write(
            pkg_dir.join("__main__.py"),
            r#"import sys
if sys.argv[1:2] == ["rpc"]:
    import pmlib.rpc
"#,
        )
        .unwrap();
    }

    #[tokio::test]
    async fn test_sidecar_auto_restarts_on_pmlib_source_update_and_reloads_new_code() {
        let env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = env.python.clone() else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let spawn_log = tmp.path().join("spawns.log");
        write_versioned_mock_pmlib(tmp.path(), &spawn_log, "v1-old");

        let mock_py = PythonRuntime {
            python_path: base_py.python_path,
            pmlib_available: true,
            pmlib_version: Some("0.9.9".to_string()),
            pythonpath: Some(tmp.path().to_path_buf()),
            pmlib_package_dir: Some(tmp.path().join("pmlib")),
            has_module_main: true,
            has_rpc_module: true,
            has_installer_module: false,
            has_quick_module: true,
            has_advisor_module: true,
            fallback_pm_py: None,
            fallback_setup_py: None,
        };

        let mgr = PmlibRpcManager::with_reload_check_interval(Duration::from_millis(40));
        let argv = vec!["quick".to_string(), "session".to_string(), "q-1".to_string()];

        // Warm calls reuse the same persistent sidecar PID.
        let r1 = mgr.call_cli(&env, &mock_py, &argv).await.unwrap();
        let r2 = mgr.call_cli(&env, &mock_py, &argv).await.unwrap();
        assert_eq!(r1["version"], "v1-old");
        assert_eq!(r2["version"], "v1-old");
        let pid1 = r1["pid"].as_i64().unwrap();
        assert_eq!(r2["pid"].as_i64().unwrap(), pid1);

        // Update on-disk `pmlib/quick/service.py` (simulating `./install.sh` or `git pull`).
        std::fs::write(
            tmp.path().join("pmlib/quick/service.py"),
            "QUICK_VERSION = 'v2-reloaded-with-pi-reader'\n",
        )
        .unwrap();

        tokio::time::sleep(Duration::from_millis(60)).await;

        // Next call detects the fingerprint change, gracefully restarts sidecar, and loads v2!
        let r3 = mgr.call_cli(&env, &mock_py, &argv).await.unwrap();
        assert_eq!(r3["version"], "v2-reloaded-with-pi-reader");
        let pid2 = r3["pid"].as_i64().unwrap();
        assert_ne!(pid2, pid1, "expected fresh sidecar PID after pmlib update");

        // Subsequent call reuses the reloaded sidecar without restarting again.
        tokio::time::sleep(Duration::from_millis(60)).await;
        let r4 = mgr.call_cli(&env, &mock_py, &argv).await.unwrap();
        assert_eq!(r4["version"], "v2-reloaded-with-pi-reader");
        assert_eq!(r4["pid"].as_i64().unwrap(), pid2);

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn test_sidecar_concurrent_requests_single_restart_no_thundering_herd_no_drops() {
        let env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = env.python.clone() else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let spawn_log = tmp.path().join("spawns.log");
        write_versioned_mock_pmlib(tmp.path(), &spawn_log, "v1-initial");

        let mock_py = PythonRuntime {
            python_path: base_py.python_path,
            pmlib_available: true,
            pmlib_version: Some("0.9.9".to_string()),
            pythonpath: Some(tmp.path().to_path_buf()),
            pmlib_package_dir: Some(tmp.path().join("pmlib")),
            has_module_main: true,
            has_rpc_module: true,
            has_installer_module: false,
            has_quick_module: true,
            has_advisor_module: true,
            fallback_pm_py: None,
            fallback_setup_py: None,
        };

        let mgr = std::sync::Arc::new(PmlibRpcManager::with_reload_check_interval(
            Duration::from_millis(40),
        ));
        let warm = mgr
            .call_cli(
                &env,
                &mock_py,
                &["quick".to_string(), "ls".to_string()],
            )
            .await
            .unwrap();
        let pid1 = warm["pid"].as_i64().unwrap();
        assert_eq!(warm["version"], "v1-initial");

        // Update source on disk and wait past throttle window.
        std::fs::write(
            tmp.path().join("pmlib/quick/service.py"),
            "QUICK_VERSION = 'v2-concurrent-safe'\n",
        )
        .unwrap();
        tokio::time::sleep(Duration::from_millis(60)).await;

        // Fire 8 concurrent requests at once: all must succeed on a single restarted sidecar PID.
        let mut futs = Vec::new();
        for idx in 0..8usize {
            let mgr_c = mgr.clone();
            let env_c = env.clone();
            let py_c = mock_py.clone();
            futs.push(async move {
                let argv = vec!["quick".to_string(), "session".to_string(), format!("q-{}", idx)];
                mgr_c.call_cli(&env_c, &py_c, &argv).await
            });
        }
        let results = futures_util::future::join_all(futs).await;
        assert_eq!(results.len(), 8);

        let mut new_pids = HashSet::new();
        for (idx, res) in results.into_iter().enumerate() {
            let val = res.unwrap_or_else(|e| panic!("concurrent call {} dropped: {}", idx, e));
            assert_eq!(val["version"], "v2-concurrent-safe");
            assert_eq!(val["argv"], json!(["quick", "session", format!("q-{}", idx)]));
            new_pids.insert(val["pid"].as_i64().unwrap());
        }

        assert_eq!(new_pids.len(), 1, "expected exactly one restarted sidecar PID, got {:?}", new_pids);
        let pid2 = *new_pids.iter().next().unwrap();
        assert_ne!(pid2, pid1);

        let spawns: Vec<String> = std::fs::read_to_string(&spawn_log)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        assert_eq!(
            spawns.len(),
            2,
            "expected exactly 2 sidecar spawns total (initial + single reload), got {:?}",
            spawns
        );

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn test_sidecar_throttles_fingerprint_checks_within_interval() {
        let env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = env.python.clone() else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let spawn_log = tmp.path().join("spawns.log");
        write_versioned_mock_pmlib(tmp.path(), &spawn_log, "v1-throttled");

        let mock_py = PythonRuntime {
            python_path: base_py.python_path,
            pmlib_available: true,
            pmlib_version: Some("0.9.9".to_string()),
            pythonpath: Some(tmp.path().to_path_buf()),
            pmlib_package_dir: Some(tmp.path().join("pmlib")),
            has_module_main: true,
            has_rpc_module: true,
            has_installer_module: false,
            has_quick_module: true,
            has_advisor_module: true,
            fallback_pm_py: None,
            fallback_setup_py: None,
        };

        let mgr = PmlibRpcManager::with_reload_check_interval(Duration::from_secs(60));
        let argv = vec!["quick".to_string(), "ls".to_string()];

        let r1 = mgr.call_cli(&env, &mock_py, &argv).await.unwrap();
        let pid1 = r1["pid"].as_i64().unwrap();
        assert_eq!(r1["version"], "v1-throttled");

        // Update file immediately; within the 60s throttle window, sidecar is NOT restarted on every call.
        std::fs::write(
            tmp.path().join("pmlib/quick/service.py"),
            "QUICK_VERSION = 'v2-pending-window'\n",
        )
        .unwrap();

        let r2 = mgr.call_cli(&env, &mock_py, &argv).await.unwrap();
        assert_eq!(r2["pid"].as_i64().unwrap(), pid1);
        assert_eq!(r2["version"], "v1-throttled");

        mgr.shutdown().await;
    }

    #[test]
    fn test_resolve_pmlib_watch_targets_includes_package_dir_when_pythonpath_is_none() {
        let tmp = tempfile::tempdir().unwrap();
        let pkg_dir = tmp.path().join("site-packages/pmlib");
        std::fs::create_dir_all(&pkg_dir).unwrap();
        std::fs::write(pkg_dir.join("__init__.py"), "__version__ = '1.0.0'\n").unwrap();

        let py = PythonRuntime {
            python_path: PathBuf::from("/tmp/venv/bin/python3"),
            pmlib_available: true,
            pmlib_version: Some("1.0.0".to_string()),
            pythonpath: None,
            pmlib_package_dir: Some(pkg_dir.clone()),
            has_module_main: true,
            has_rpc_module: true,
            has_installer_module: true,
            has_quick_module: true,
            has_advisor_module: true,
            fallback_pm_py: None,
            fallback_setup_py: None,
        };

        let targets = resolve_pmlib_watch_targets(&py);
        let canon_pkg = pkg_dir.canonicalize().unwrap();
        assert!(
            targets
                .iter()
                .any(|p| p.canonicalize().unwrap_or_else(|_| p.clone()) == canon_pkg),
            "expected resolved watch targets {:?} to include {}",
            targets,
            canon_pkg.display()
        );
    }

    #[tokio::test]
    async fn test_sidecar_retries_once_on_unexpected_eof_without_dropping_request() {
        let env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = env.python.clone() else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let pkg_dir = tmp.path().join("pmlib");
        std::fs::create_dir_all(&pkg_dir).unwrap();
        std::fs::write(pkg_dir.join("__init__.py"), "__version__ = '0.9.9'\n").unwrap();
        std::fs::write(
            pkg_dir.join("rpc.py"),
            r#"import json, os, sys
count = 0
for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    req = json.loads(line)
    if req["method"] == "ping":
        print(json.dumps({"id":req["id"], "result":{"ok":True}}), flush=True)
        continue
    count += 1
    # Simulate an abrupt mid-flight crash on the 2nd request of any sidecar instance.
    if count == 2:
        sys.exit(0)
    resp = {"jsonrpc": "2.0", "id": req.get("id"), "result": {"pid": os.getpid(), "count": count}}
    sys.stdout.write(json.dumps(resp) + "\n")
    sys.stdout.flush()
"#,
        )
        .unwrap();
        std::fs::write(
            pkg_dir.join("__main__.py"),
            "import sys\nif sys.argv[1:2] == ['rpc']:\n    import pmlib.rpc\n",
        )
        .unwrap();

        let mock_py = PythonRuntime {
            python_path: base_py.python_path,
            pmlib_available: true,
            pmlib_version: Some("0.9.9".to_string()),
            pythonpath: Some(tmp.path().to_path_buf()),
            pmlib_package_dir: Some(pkg_dir),
            has_module_main: true,
            has_rpc_module: true,
            has_installer_module: false,
            has_quick_module: true,
            has_advisor_module: true,
            fallback_pm_py: None,
            fallback_setup_py: None,
        };

        let mgr = PmlibRpcManager::with_reload_check_interval(Duration::from_secs(60));
        let r1 = mgr.call(&env, &mock_py, "state", json!({})).await.unwrap();
        let pid1 = r1["pid"].as_i64().unwrap();
        assert_eq!(r1["count"], 1);

        // 2nd call hits abrupt EOF on pid1 -> manager restarts sidecar and retries seamlessly.
        let r2 = mgr.call(&env, &mock_py, "state", json!({})).await.unwrap();
        let pid2 = r2["pid"].as_i64().unwrap();
        assert_ne!(pid2, pid1);
        assert_eq!(r2["count"], 1);

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn test_sidecar_recovers_from_transient_startup_failure_when_source_fingerprint_changes() {
        let env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = env.python.clone() else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let spawn_log = tmp.path().join("spawns.log");
        write_versioned_mock_pmlib(tmp.path(), &spawn_log, "v1-healthy");

        let mock_py = PythonRuntime {
            python_path: base_py.python_path,
            pmlib_available: true,
            pmlib_version: Some("0.9.9".to_string()),
            pythonpath: Some(tmp.path().to_path_buf()),
            pmlib_package_dir: Some(tmp.path().join("pmlib")),
            has_module_main: true,
            has_rpc_module: true,
            has_installer_module: false,
            has_quick_module: true,
            has_advisor_module: true,
            fallback_pm_py: None,
            fallback_setup_py: None,
        };

        let mgr = PmlibRpcManager::with_reload_check_interval(Duration::from_millis(40));
        let argv = vec!["quick".to_string(), "ls".to_string()];

        // 1. Initial healthy call works.
        let r1 = mgr.call_cli(&env, &mock_py, &argv).await.unwrap();
        assert_eq!(r1["version"], "v1-healthy");
        let pid1 = r1["pid"].as_i64().unwrap();

        // 2. Simulate `./install.sh` mid-install transient breakage causing startup exit(1).
        std::fs::write(
            tmp.path().join("pmlib/rpc.py"),
            "import sys\nsys.exit(1)\n",
        )
        .unwrap();
        tokio::time::sleep(Duration::from_millis(60)).await;

        let mid_err = mgr.call_cli(&env, &mock_py, &argv).await;
        assert!(mid_err.is_err(), "expected failure during mid-install broken rpc.py");

        // While still broken and unchanged, subsequent call fails fast without locking forever.
        let still_broken = mgr.call_cli(&env, &mock_py, &argv).await;
        assert!(still_broken.is_err());

        // 3. Simulate `./install.sh` finishing: healthy v2 files are now on disk.
        write_versioned_mock_pmlib(tmp.path(), &spawn_log, "v2-recovered-after-install");
        tokio::time::sleep(Duration::from_millis(60)).await;

        // Next call sees the new fingerprint, resets `rpc_unsupported`, and recovers automatically!
        let r2 = mgr.call_cli(&env, &mock_py, &argv).await.unwrap();
        assert_eq!(r2["version"], "v2-recovered-after-install");
        assert_ne!(r2["pid"].as_i64().unwrap(), pid1);

        mgr.shutdown().await;
    }

    #[test]
    fn test_resolve_tokens_target_and_merge_multi_machine_payloads() {
        assert_eq!(resolve_tokens_target(None, None), (None, None));
        assert_eq!(resolve_tokens_target(Some("__all__"), None), (None, None));
        assert_eq!(
            resolve_tokens_target(Some("100.64.20.83/pm-dudu"), None),
            (Some("100.64.20.83".to_string()), Some("pm-dudu".to_string()))
        );
        assert_eq!(
            resolve_tokens_target(Some("100.64.20.83/pm-dudu"), Some("100.64.20.83")),
            (Some("100.64.20.83".to_string()), Some("pm-dudu".to_string()))
        );
        assert_eq!(
            resolve_tokens_target(Some("dudu"), Some("100.64.20.83")),
            (Some("100.64.20.83".to_string()), Some("dudu".to_string()))
        );
        assert_eq!(
            resolve_tokens_target(Some("dev/__all__"), None),
            (Some("dev".to_string()), None)
        );
        assert_eq!(
            resolve_tokens_target(Some("/workspace/project-a"), None),
            (None, Some("/workspace/project-a".to_string()))
        );

        let local_payload = json!({
            "contract_version": 1,
            "version": 1,
            "scan_ms": 15,
            "scope": "all",
            "projects": {
                "__all__": {
                    "ranges": {
                        "today": {
                            "range": "today",
                            "bucket_mode": "hour",
                            "kpi": {
                                "total_tokens": 1000,
                                "input_tokens": 200,
                                "output_tokens": 100,
                                "cache_read_tokens": 600,
                                "cache_write_tokens": 100,
                                "prompt_tokens": 900,
                                "requests": 4,
                                "errors": 0,
                                "tasks": 1,
                                "sessions": 1,
                                "cost_usd": 0.25,
                                "cache_savings_usd": 0.50,
                                "cache_hit_rate": 0.6667
                            },
                            "pm": { "total_tokens": 300, "cost_usd": 0.10, "requests": 1, "agents": ["claude"], "models": ["opus"] },
                            "buckets": [
                                {
                                    "key": "2026-11-30T12",
                                    "label": "12:00",
                                    "start_epoch": 1796040000,
                                    "total_tokens": 1000,
                                    "cost_usd": 0.25,
                                    "requests": 4,
                                    "by_agent_tokens": { "claude": 1000 },
                                    "by_agent_cost": { "claude": 0.25 },
                                    "by_agent_requests": { "claude": 4 }
                                }
                            ],
                            "by_model": [
                                { "model": "opus", "agent": "claude", "requests": 4, "total_tokens": 1000, "input_tokens": 200, "output_tokens": 100, "cache_read_tokens": 600, "cache_write_tokens": 100, "cost_usd": 0.25 }
                            ],
                            "by_task": [
                                { "id": "local-1", "pm": "pm-local", "total_tokens": 1000, "cost_usd": 0.25, "requests": 4 }
                            ],
                            "by_agent": [
                                { "agent": "claude", "label": "Claude Code", "requests": 4, "total_tokens": 1000, "input_tokens": 200, "output_tokens": 100, "cache_read_tokens": 600, "cache_write_tokens": 100, "cost_usd": 0.25 }
                            ]
                        }
                    }
                },
                "local": {
                    "slug": "local",
                    "pm_name": "pm-local",
                    "project": "local",
                    "ranges": {}
                }
            }
        });

        let remote_raw = json!({
            "contract_version": 1,
            "version": 1,
            "scan_ms": 25,
            "scope": "all",
            "projects": {
                "__all__": {
                    "ranges": {
                        "today": {
                            "range": "today",
                            "bucket_mode": "hour",
                            "kpi": {
                                "total_tokens": 3000,
                                "input_tokens": 500,
                                "output_tokens": 300,
                                "cache_read_tokens": 2000,
                                "cache_write_tokens": 200,
                                "prompt_tokens": 2700,
                                "requests": 10,
                                "errors": 1,
                                "tasks": 2,
                                "sessions": 2,
                                "cost_usd": 1.75,
                                "cache_savings_usd": 2.00,
                                "cache_hit_rate": 0.7407
                            },
                            "pm": { "total_tokens": 500, "cost_usd": 0.20, "requests": 2, "agents": ["agy"], "models": ["gemini"] },
                            "buckets": [
                                {
                                    "key": "2026-11-30T12",
                                    "label": "12:00",
                                    "start_epoch": 1796040000,
                                    "total_tokens": 3000,
                                    "cost_usd": 1.75,
                                    "requests": 10,
                                    "by_agent_tokens": { "agy": 3000 },
                                    "by_agent_cost": { "agy": 1.75 },
                                    "by_agent_requests": { "agy": 10 }
                                }
                            ],
                            "by_model": [
                                { "model": "gemini", "agent": "agy", "requests": 10, "total_tokens": 3000, "input_tokens": 500, "output_tokens": 300, "cache_read_tokens": 2000, "cache_write_tokens": 200, "cost_usd": 1.75 }
                            ],
                            "by_task": [
                                { "id": "t-451", "pm": "pm-dudu", "total_tokens": 3000, "cost_usd": 1.75, "requests": 10 }
                            ],
                            "by_agent": [
                                { "agent": "agy", "label": "Antigravity (agy)", "requests": 10, "total_tokens": 3000, "input_tokens": 500, "output_tokens": 300, "cache_read_tokens": 2000, "cache_write_tokens": 200, "cost_usd": 1.75 }
                            ]
                        }
                    }
                },
                "dudu": {
                    "slug": "dudu",
                    "pm_name": "pm-dudu",
                    "project": "dudu",
                    "ranges": {}
                }
            }
        });

        let namespaced_remote = namespace_remote_tokens_payload("100.64.20.83", remote_raw);
        assert!(namespaced_remote["projects"].get("100.64.20.83/dudu").is_some());
        assert_eq!(
            namespaced_remote["projects"]["100.64.20.83/dudu"]["pm_name"],
            "100.64.20.83/pm-dudu"
        );
        assert_eq!(
            namespaced_remote["projects"]["__all__"]["ranges"]["today"]["by_task"][0]["id"],
            "100.64.20.83/t-451"
        );

        let merged = merge_token_analytics_payloads(vec![local_payload, namespaced_remote]);
        assert!(merged["projects"].get("local").is_some());
        assert!(merged["projects"].get("100.64.20.83/dudu").is_some());
        let today = &merged["projects"]["__all__"]["ranges"]["today"];
        assert_eq!(today["kpi"]["total_tokens"], 4000);
        assert_eq!(today["kpi"]["requests"], 14);
        assert_eq!(today["kpi"]["cost_usd"], 2.0);
        assert_eq!(today["buckets"][0]["total_tokens"], 4000);
        assert_eq!(today["buckets"][0]["by_agent_tokens"]["claude"], 1000);
        assert_eq!(today["buckets"][0]["by_agent_tokens"]["agy"], 3000);
        assert_eq!(today["by_task"].as_array().unwrap().len(), 2);
        assert_eq!(today["by_task"][0]["id"], "100.64.20.83/t-451");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_pm_tokens_core_forwards_remote_machine_and_aggregates_all() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let ledger_dir = tmp.path().join("ledger");
        std::fs::create_dir_all(&ledger_dir).unwrap();

        let fake_hc = tmp.path().join("hc");
        let timeout_log = tmp.path().join("hc_timeouts.log");
        std::fs::write(
            &fake_hc,
            format!(
                r#"#!/bin/sh
if [ "$1" = "machine" ] && [ "$2" = "ls" ]; then
  echo '{{"machines":[{{"name":"100.64.20.83","state":"connected"}}]}}'
  exit 0
fi
if [ "$1" = "exec" ] && [ "$2" = "--on" ] && [ "$3" = "100.64.20.83" ]; then
  echo "$4=$5" >> "{}"
  cat <<'JSON'
{{"contract_version":1,"version":1,"scan_ms":19,"scope":"dudu","projects":{{"__all__":{{"ranges":{{"today":{{"range":"today","bucket_mode":"hour","kpi":{{"total_tokens":500000,"input_tokens":100000,"output_tokens":50000,"cache_read_tokens":350000,"cache_write_tokens":0,"prompt_tokens":450000,"requests":12,"errors":0,"tasks":1,"sessions":1,"cost_usd":1.25,"cache_savings_usd":0.8,"cache_hit_rate":0.7778}},"buckets":[],"by_model":[],"by_task":[{{"id":"t-9","pm":"pm-dudu","total_tokens":500000,"cost_usd":1.25,"requests":12}}],"by_agent":[]}}}}}},"dudu":{{"slug":"dudu","pm_name":"pm-dudu","project":"dudu","ranges":{{"today":{{"range":"today","bucket_mode":"hour","kpi":{{"total_tokens":500000,"input_tokens":100000,"output_tokens":50000,"cache_read_tokens":350000,"cache_write_tokens":0,"prompt_tokens":450000,"requests":12,"errors":0,"tasks":1,"sessions":1,"cost_usd":1.25,"cache_savings_usd":0.8,"cache_hit_rate":0.7778}},"buckets":[],"by_model":[],"by_task":[{{"id":"t-9","pm":"pm-dudu","total_tokens":500000,"cost_usd":1.25,"requests":12}}],"by_agent":[]}}}}}}}}}}
JSON
  exit 0
fi
echo "unexpected hc args: $*" >&2
exit 1
"#,
                timeout_log.display()
            ),
        )
        .unwrap();
        let mut perms = std::fs::metadata(&fake_hc).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&fake_hc, perms).unwrap();

        let mock_env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: std::env::var("PATH").unwrap_or_default(),
            pm_home_env: Some(ledger_dir.to_string_lossy().into_owned()),
            ledger_home: ledger_dir,
            hc_path: Some(fake_hc),
            hc_version: Some("0.4.0".to_string()),
            python: None,
            git_path: None,
            git_version: None,
            bundled_python: false,
            bundled_pmlib: false,
            bundled_hc: false,
            ..Default::default()
        };

        let core = HostCore::new_with_env(mock_env);

        // 1. Scoped remote project via explicit `machine`
        let remote_scoped = pm_tokens_core(
            &core,
            Some("dudu".to_string()),
            Some(true),
            Some("100.64.20.83".to_string()),
        )
        .await
        .unwrap();
        assert_eq!(
            remote_scoped["projects"]["100.64.20.83/dudu"]["ranges"]["today"]["kpi"]["total_tokens"],
            500000
        );
        assert_eq!(
            remote_scoped["projects"]["100.64.20.83/dudu"]["pm_name"],
            "100.64.20.83/pm-dudu"
        );

        // 2. Scoped remote project via machine-prefixed scope (no explicit machine arg)
        let remote_prefixed = pm_tokens_core(
            &core,
            Some("100.64.20.83/pm-dudu".to_string()),
            Some(true),
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            remote_prefixed["projects"]["100.64.20.83/dudu"]["ranges"]["today"]["kpi"]["total_tokens"],
            500000
        );

        // 3. Global `__all__` aggregates connected remote machines even when local python is absent
        //    and enforces the tighter 10s per-machine aggregate timeout.
        let global_res = pm_tokens_core(&core, Some("__all__".to_string()), Some(true), None)
            .await
            .unwrap();
        assert_eq!(
            global_res["projects"]["__all__"]["ranges"]["today"]["kpi"]["total_tokens"],
            500000
        );
        assert!(global_res["projects"].get("100.64.20.83/dudu").is_some());

        let logged_timeouts = std::fs::read_to_string(&timeout_log).unwrap();
        let lines: Vec<&str> = logged_timeouts.lines().collect();
        assert_eq!(lines, vec!["--timeout=30", "--timeout=30", "--timeout=10"]);
    }

    #[test]
    fn test_merge_tokens_accumulates_no_workspace_and_merges_utc_hour_buckets() {
        // Local machine (UTC-5) at 2026-11-30 12:00 local = 17:00 UTC (epoch 1796058000)
        // Remote machine (UTC+8) at the SAME instant = 2026-12-01 01:00 local (epoch 1796058000)
        // Remote machine ALSO has a DIFFERENT instant whose local key is "2026-11-30T12" (04:00 UTC, epoch 1796011200)
        let local_payload = json!({
            "contract_version": 1,
            "version": 1,
            "scan_ms": 10,
            "scope": "all",
            "projects": {
                "__all__": {
                    "ranges": {
                        "today": {
                            "range": "today",
                            "bucket_mode": "hour",
                            "kpi": { "total_tokens": 100, "requests": 1, "cost_usd": 0.1 },
                            "buckets": [
                                {
                                    "key": "2026-11-30T12",
                                    "label": "12:00",
                                    "start_epoch": 1796058000,
                                    "total_tokens": 100,
                                    "cost_usd": 0.1,
                                    "requests": 1
                                }
                            ]
                        }
                    }
                },
                "__no_workspace__": {
                    "slug": "__no_workspace__",
                    "pm_name": "__no_workspace__",
                    "ranges": {
                        "today": {
                            "range": "today",
                            "bucket_mode": "hour",
                            "kpi": { "total_tokens": 100, "requests": 1, "cost_usd": 0.1 },
                            "buckets": []
                        }
                    }
                }
            }
        });

        let remote_raw = json!({
            "contract_version": 1,
            "version": 1,
            "scan_ms": 20,
            "scope": "all",
            "projects": {
                "__all__": {
                    "ranges": {
                        "today": {
                            "range": "today",
                            "bucket_mode": "hour",
                            "kpi": { "total_tokens": 350, "requests": 3, "cost_usd": 0.35 },
                            "buckets": [
                                {
                                    "key": "2026-11-30T12",
                                    "label": "12:00",
                                    "start_epoch": 1796011200,
                                    "total_tokens": 50,
                                    "cost_usd": 0.05,
                                    "requests": 1
                                },
                                {
                                    "key": "2026-12-01T01",
                                    "label": "01:00",
                                    "start_epoch": 1796058000,
                                    "total_tokens": 300,
                                    "cost_usd": 0.30,
                                    "requests": 2
                                }
                            ]
                        }
                    }
                },
                "__no_workspace__": {
                    "slug": "__no_workspace__",
                    "pm_name": "__no_workspace__",
                    "ranges": {
                        "today": {
                            "range": "today",
                            "bucket_mode": "hour",
                            "kpi": { "total_tokens": 350, "requests": 3, "cost_usd": 0.35 },
                            "buckets": []
                        }
                    }
                }
            }
        });

        let namespaced_remote = namespace_remote_tokens_payload("dev", remote_raw);
        let merged = merge_token_analytics_payloads(vec![local_payload, namespaced_remote]);

        // 1. `__no_workspace__` must be summed across machines, not overwritten
        let nw_today = &merged["projects"]["__no_workspace__"]["ranges"]["today"];
        assert_eq!(nw_today["kpi"]["total_tokens"], 450);
        assert_eq!(nw_today["kpi"]["requests"], 4);
        assert!(merged["projects"]["__no_workspace__"].get("machine").is_none());

        // 2. UTC hour buckets: epoch 1796011200 stays separate (50), epoch 1796058000 merges local 100 + remote 300 = 400,
        // and each output bucket carries a unique UTC-derived `key` (preventing React key / hover collisions across timezones).
        let buckets = merged["projects"]["__all__"]["ranges"]["today"]["buckets"]
            .as_array()
            .unwrap();
        assert_eq!(buckets.len(), 2);
        assert_eq!(buckets[0]["start_epoch"], 1796011200);
        assert_eq!(buckets[0]["total_tokens"], 50);
        assert_eq!(buckets[0]["key"], "2026-11-30T04:00Z");
        assert_eq!(buckets[1]["start_epoch"], 1796058000);
        assert_eq!(buckets[1]["total_tokens"], 400);
        assert_eq!(buckets[1]["key"], "2026-11-30T17:00Z");
        let unique_keys: BTreeSet<&str> = buckets
            .iter()
            .filter_map(|b| b["key"].as_str())
            .collect();
        assert_eq!(unique_keys.len(), buckets.len());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_pm_tokens_core_reports_degraded_machines_on_partial_failure() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let ledger_dir = tmp.path().join("ledger");
        std::fs::create_dir_all(&ledger_dir).unwrap();

        let fake_hc = tmp.path().join("hc");
        std::fs::write(
            &fake_hc,
            r#"#!/bin/sh
if [ "$1" = "machine" ] && [ "$2" = "ls" ]; then
  echo '{"machines":[{"name":"good-box","state":"connected"},{"name":"slow-box","state":"connected"}]}'
  exit 0
fi
if [ "$1" = "exec" ] && [ "$2" = "--on" ] && [ "$3" = "good-box" ]; then
  cat <<'JSON'
{"contract_version":1,"version":1,"scan_ms":10,"scope":"all","projects":{"__all__":{"ranges":{"today":{"range":"today","bucket_mode":"hour","kpi":{"total_tokens":200,"requests":2,"cost_usd":0.2},"buckets":[],"by_model":[],"by_task":[],"by_agent":[]}}}}}
JSON
  exit 0
fi
if [ "$1" = "exec" ] && [ "$2" = "--on" ] && [ "$3" = "slow-box" ]; then
  echo "timed out" >&2
  exit 124
fi
exit 1
"#,
        )
        .unwrap();
        let mut perms = std::fs::metadata(&fake_hc).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&fake_hc, perms).unwrap();

        let mock_env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: std::env::var("PATH").unwrap_or_default(),
            pm_home_env: Some(ledger_dir.to_string_lossy().into_owned()),
            ledger_home: ledger_dir,
            hc_path: Some(fake_hc),
            hc_version: Some("0.4.0".to_string()),
            python: None,
            git_path: None,
            git_version: None,
            bundled_python: false,
            bundled_pmlib: false,
            bundled_hc: false,
            ..Default::default()
        };
        let core = HostCore::new_with_env(mock_env);
        let res = pm_tokens_with_status_core(&core, Some("__all__".to_string()), Some(true), None)
            .await
            .unwrap();
        assert_eq!(res.degraded_machines, ["local", "slow-box"]);
        assert!(res.payload.get("degraded_machines").is_none());
    }

    #[tokio::test]
    async fn test_state_and_advise_fallback_when_mirror_pmlib_lacks_advisor_module() {
        let base_env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = base_env.python else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let ledger_dir = tmp.path().join("ledger");
        std::fs::create_dir_all(&ledger_dir).unwrap();

        // 1. Stale mirrored `pmlib` (has rpc + __main__, NO `helpers/advisor.py`, omits `profiles`/`advisor`)
        let stale_root = tmp.path().join("stale_pmlib");
        let stale_pkg = stale_root.join("pmlib");
        std::fs::create_dir_all(&stale_pkg).unwrap();
        std::fs::write(stale_pkg.join("__init__.py"), "__version__ = '0.9.9'\n").unwrap();
        std::fs::write(
            stale_pkg.join("rpc.py"),
            r#"import json, os, sys
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    has_adv = os.path.isfile(os.path.join(os.path.dirname(__file__), "helpers", "advisor.py"))
    res = {"via": "rpc", "pms": [], "tasks": [], "events": []}
    if has_adv:
        res["advisor"] = {"profile": "opus", "max_calls": 2}
        res["profiles"] = [{"name": "opus", "kind": "claude", "model": "opus", "effort": "high"}]
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": res}) + "\n")
    sys.stdout.flush()
"#,
        )
        .unwrap();
        std::fs::write(
            stale_pkg.join("__main__.py"),
            r#"import json, sys
if sys.argv[1:2] == ["rpc"]:
    import pmlib.rpc
elif sys.argv[1:2] == ["advise"]:
    sys.stderr.write("pm.py: error: argument cmd: invalid choice: 'advise'\n")
    sys.exit(2)
else:
    print(json.dumps({"via": "module_main", "argv": sys.argv[1:]}))
"#,
        )
        .unwrap();

        // 2. Newer skill `pm.py` with `pmlib/helpers/advisor.py` returning full profiles + advisor
        let skill_root = tmp.path().join("skill_scripts");
        let skill_helpers = skill_root.join("pmlib").join("helpers");
        std::fs::create_dir_all(&skill_helpers).unwrap();
        std::fs::write(skill_root.join("pmlib").join("__init__.py"), "__version__ = '1.0.0'\n")
            .unwrap();
        std::fs::write(skill_helpers.join("__init__.py"), "").unwrap();
        std::fs::write(skill_helpers.join("advisor.py"), "ADVISOR_OK = True\n").unwrap();
        let skill_pm_py = skill_root.join("pm.py");
        std::fs::write(
            &skill_pm_py,
            r#"import json, sys
from pmlib.helpers.advisor import ADVISOR_OK
if sys.argv[1:2] == ["state"]:
    print(json.dumps({
        "via": "fallback_pm_py",
        "advisor_loaded": ADVISOR_OK,
        "advisor": {"profile": "", "max_calls": 2},
        "profiles": [
            {"name": "light", "kind": "claude", "model": "sonnet", "effort": "medium"},
            {"name": "deep", "kind": "claude", "model": "fable", "effort": "high"}
        ],
        "pms": [{
            "name": "pm-dudu",
            "slug": "dudu",
            "advisor": {"profile": "deep", "max_calls": 2, "source": "project", "override": {"profile": "deep", "max_calls": 2}}
        }],
        "tasks": [],
        "events": []
    }))
elif sys.argv[1:2] == ["advise"]:
    print(json.dumps({
        "via": "fallback_pm_py",
        "argv": sys.argv[1:],
        "global": {"profile": "", "max_calls": 2},
        "project": {"profile": "deep", "max_calls": 2},
        "effective": {"profile": "deep", "max_calls": 2, "source": "project"},
        "available_profiles": [
            {"name": "light", "kind": "claude", "model": "sonnet", "effort": "medium"},
            {"name": "deep", "kind": "claude", "model": "fable", "effort": "high"}
        ]
    }))
"#,
        )
        .unwrap();

        let mock_env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: base_env.path,
            pm_home_env: Some(ledger_dir.to_string_lossy().into_owned()),
            ledger_home: ledger_dir,
            hc_path: None,
            hc_version: None,
            python: Some(PythonRuntime {
                python_path: base_py.python_path,
                pmlib_available: true,
                pmlib_version: Some("0.9.9".to_string()),
                pythonpath: Some(stale_root.clone()),
                pmlib_package_dir: Some(stale_pkg.clone()),
                has_module_main: true,
                has_rpc_module: true,
                has_installer_module: false,
                has_quick_module: true,
                has_advisor_module: false,
                fallback_pm_py: Some(skill_pm_py),
                fallback_setup_py: None,
            }),
            ..Default::default()
        };

        let core = HostCore::new_with_env(mock_env);

        // 1) `pm_state_core` routes to advisor-capable `fallback_pm_py` so `profiles`, `advisor`, and `pm.advisor` are never lost
        let st = pm_state_core(&core).await.unwrap();
        assert_eq!(st["via"], "fallback_pm_py");
        assert_eq!(st["advisor_loaded"], true);
        assert_eq!(st["profiles"].as_array().unwrap().len(), 2);
        assert_eq!(st["advisor"]["max_calls"], 2);
        assert_eq!(st["pms"][0]["advisor"]["profile"], "deep");

        // 2) `pm_exec_core` for `advise config --show --json` also routes to advisor-capable `fallback_pm_py`
        let adv_res = pm_exec_core(
            &core,
            vec![
                "advise".to_string(),
                "config".to_string(),
                "--project".to_string(),
                "dudu".to_string(),
                "--show".to_string(),
                "--json".to_string(),
            ],
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(adv_res.code, 0, "stderr: {}", adv_res.stderr);
        let adv_json: Value = serde_json::from_str(adv_res.stdout.trim()).unwrap();
        assert_eq!(adv_json["via"], "fallback_pm_py");
        assert_eq!(adv_json["available_profiles"].as_array().unwrap().len(), 2);
        assert_eq!(adv_json["effective"]["profile"], "deep");

        // 3) Once mirrored `pmlib` gains `helpers/advisor.py` on disk, `pm_state_core` automatically returns to warm RPC
        std::fs::create_dir_all(stale_pkg.join("helpers")).unwrap();
        std::fs::write(stale_pkg.join("helpers").join("advisor.py"), "# synced\n").unwrap();
        core.invalidate_state_cache().await;

        let synced_st = pm_state_core(&core).await.unwrap();
        assert_eq!(synced_st["via"], "rpc");
        assert_eq!(synced_st["profiles"][0]["name"], "opus");
        assert_eq!(synced_st["advisor"]["profile"], "opus");
    }

    #[test]
    fn blocked_pm_exec_approval_decision_catches_direct_and_flagged_approve_deny() {
        let blocked_cases: &[(&[&str], &str)] = &[
            (&["approval", "approve", "ap-0123456789"], "approve"),
            (&["approval", "deny", "ap-0123456789"], "deny"),
            (&["APPROVAL", "APPROVE", "ap-0123456789"], "approve"),
            (&["--home", "/tmp/demo", "approval", "approve", "ap-0123456789"], "approve"),
            (&["--project=demo", "approval", "--json", "deny", "ap-0123456789"], "deny"),
            (&["--verbose", "approval", "--project", "demo", "approve", "ap-0123456789"], "approve"),
            (&["--", "approval", "deny", "ap-0123456789"], "deny"),
            (&["approval", "--", "approve", "ap-0123456789"], "approve"),
        ];
        for (case, expected) in blocked_cases {
            let args: Vec<String> = case.iter().map(|s| (*s).to_string()).collect();
            assert_eq!(
                blocked_pm_exec_approval_decision(&args),
                Some(*expected),
                "expected {:?} to be blocked as {}",
                args,
                expected
            );
        }

        let allowed_cases: &[&[&str]] = &[
            &[],
            &["approval", "ls", "--project", "demo", "--json"],
            &["approval", "ls", "--all", "--json"],
            &["approval", "cancel", "ap-0123456789", "--project", "demo"],
            &["outbox", "snooze", "--item", "quick:q-1", "--for", "1d", "--project", "demo", "--json"],
            &["project", "send", "demo", "--text=approval approve"],
        ];
        for case in allowed_cases {
            let args: Vec<String> = case.iter().map(|s| (*s).to_string()).collect();
            assert_eq!(
                blocked_pm_exec_approval_decision(&args),
                None,
                "expected {:?} to be allowed",
                args
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pm_exec_core_rejects_approval_approve_and_deny_without_spawning() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let marker = tmp.path().join("approval-exec-should-not-run");
        let fake_py = tmp.path().join("fake_py.sh");
        std::fs::write(
            &fake_py,
            format!("#!/bin/sh\necho ran >> \"{}\"\nexit 0\n", marker.display()),
        )
        .unwrap();
        std::fs::set_permissions(&fake_py, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().into(),
            ledger_home: tmp.path().into(),
            python: Some(PythonRuntime {
                python_path: fake_py,
                pmlib_available: true,
                pmlib_version: None,
                pythonpath: None,
                pmlib_package_dir: None,
                has_module_main: true,
                has_rpc_module: true,
                has_installer_module: false,
                has_quick_module: true,
                has_advisor_module: true,
                fallback_pm_py: None,
                fallback_setup_py: None,
            }),
            ..Default::default()
        });

        for sub in ["approve", "deny"] {
            let err = pm_exec_core(
                &core,
                vec![
                    "--project".to_string(),
                    "demo".to_string(),
                    "approval".to_string(),
                    sub.to_string(),
                    "ap-0123456789".to_string(),
                ],
                None,
                None,
            )
            .await
            .unwrap_err();
            assert!(err.starts_with("access denied:"), "unexpected err: {err}");
        }
        assert!(!marker.exists(), "blocked approval exec must never spawn python");
    }

    #[test]
    fn runtime_has_quick_module_detects_hot_updated_pmlib_dynamically() {
        let tmp = tempfile::tempdir().unwrap();
        let pkg_dir = tmp.path().join("pmlib");
        std::fs::create_dir_all(&pkg_dir).unwrap();
        std::fs::write(pkg_dir.join("__init__.py"), "").unwrap();

        let py = PythonRuntime {
            python_path: PathBuf::from("python3"),
            pmlib_available: true,
            pmlib_version: Some("0.9.0".to_string()),
            pythonpath: Some(tmp.path().to_path_buf()),
            pmlib_package_dir: Some(pkg_dir.clone()),
            has_module_main: true,
            has_rpc_module: true,
            has_installer_module: false,
            // Cached as false at startup
            has_quick_module: false,
            has_advisor_module: false,
            fallback_pm_py: None,
            fallback_setup_py: None,
        };

        assert!(!runtime_has_quick_module(&py));

        // Simulate hot-updating pmlib on disk without restarting daemon/app
        let quick_dir = pkg_dir.join("quick");
        std::fs::create_dir_all(&quick_dir).unwrap();
        std::fs::write(quick_dir.join("__init__.py"), "").unwrap();
        assert!(runtime_has_quick_module(&py));
    }

    #[test]
    fn normalize_remote_pm_argv_strips_async_only_for_quick_send_flag() {
        assert_eq!(
            normalize_remote_pm_argv(
                "peer-a",
                &[
                    "quick".to_string(),
                    "send".to_string(),
                    "peer-a/q-123".to_string(),
                    "--text=hello".to_string(),
                    "--async".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec!["quick", "send", "q-123", "--text=hello", "--json"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "peer-a",
                &[
                    "quick".to_string(),
                    "send".to_string(),
                    "--async".to_string(),
                    "peer-a/q-123".to_string(),
                    "--question".to_string(),
                    "AskUserQuestion".to_string(),
                    "--text=Option A".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec![
                "quick",
                "send",
                "q-123",
                "--question",
                "AskUserQuestion",
                "--text=Option A",
                "--json"
            ]
        );

        // Preserve literal `--async` when passed as `--text` value, `--text=--async`, or after `--`.
        assert_eq!(
            normalize_remote_pm_argv(
                "peer-a",
                &[
                    "quick".to_string(),
                    "send".to_string(),
                    "peer-a/q-123".to_string(),
                    "--text".to_string(),
                    "--async".to_string(),
                    "--async".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec!["quick", "send", "q-123", "--text", "--async", "--json"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "peer-a",
                &[
                    "quick".to_string(),
                    "send".to_string(),
                    "peer-a/q-123".to_string(),
                    "--text=--async".to_string(),
                    "--async".to_string(),
                    "--json".to_string(),
                ]
            ),
            vec!["quick", "send", "q-123", "--text=--async", "--json"]
        );

        assert_eq!(
            normalize_remote_pm_argv(
                "peer-a",
                &[
                    "quick".to_string(),
                    "send".to_string(),
                    "peer-a/q-123".to_string(),
                    "--".to_string(),
                    "--async".to_string(),
                ]
            ),
            vec!["quick", "send", "q-123", "--", "--async"]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pm_exec_core_remote_quick_send_drops_async_while_local_keeps_async() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::Builder::new()
            .prefix("qs-sync-")
            .tempdir_in("/tmp")
            .unwrap();
        let ledger = tmp.path().join("ledger");
        std::fs::create_dir_all(&ledger).unwrap();
        let hc_log = tmp.path().join("hc-args.log");
        let py_log = tmp.path().join("py-args.log");

        let fake_hc = tmp.path().join("fake-hc");
        std::fs::write(
            &fake_hc,
            format!(
                "#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\"; done > \"{}\"\nprintf '{{\"ok\":true,\"status\":\"delivered\"}}\\n'\nexit 0\n",
                hc_log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_hc, std::fs::Permissions::from_mode(0o755)).unwrap();

        let fake_py = tmp.path().join("fake-py");
        std::fs::write(
            &fake_py,
            format!(
                "#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\"; done > \"{}\"\nprintf '{{\"ok\":true,\"status\":\"queued\"}}\\n'\nexit 0\n",
                py_log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_py, std::fs::Permissions::from_mode(0o755)).unwrap();

        let pkg_dir = tmp.path().join("site").join("pmlib");
        std::fs::create_dir_all(pkg_dir.join("quick")).unwrap();
        std::fs::write(pkg_dir.join("__init__.py"), "").unwrap();
        std::fs::write(pkg_dir.join("quick").join("__init__.py"), "").unwrap();

        let core = HostCore::new_with_env(ResolvedEnv {
            ledger_home: ledger,
            path: "/usr/bin:/bin".to_string(),
            hc_path: Some(fake_hc),
            python: Some(PythonRuntime {
                python_path: fake_py,
                pmlib_available: true,
                pmlib_version: Some("0.9.0".to_string()),
                pythonpath: Some(tmp.path().join("site")),
                pmlib_package_dir: Some(pkg_dir),
                has_module_main: true,
                has_rpc_module: false,
                has_installer_module: false,
                has_quick_module: true,
                has_advisor_module: false,
                fallback_pm_py: None,
                fallback_setup_py: None,
            }),
            ..Default::default()
        });

        let remote_res = pm_exec_core(
            &core,
            vec![
                "quick".to_string(),
                "send".to_string(),
                "peer-a/q-20260101-abcd".to_string(),
                "--text=follow up".to_string(),
                "--msg-id".to_string(),
                "m-1".to_string(),
                "--async".to_string(),
                "--json".to_string(),
            ],
            Some("peer-a".to_string()),
            None,
        )
        .await
        .expect("remote quick send should succeed");
        assert_eq!(remote_res.code, 0);

        let hc_logged = std::fs::read_to_string(&hc_log).unwrap();
        assert!(hc_logged.contains("exec\n--on\npeer-a\n--timeout\n120\n"), "hc args: {hc_logged}");
        assert!(
            hc_logged.contains("run_pm 'quick' 'send' 'q-20260101-abcd' '--text=follow up' '--msg-id' 'm-1' '--json'"),
            "remote quick send must omit --async, got: {hc_logged}"
        );
        assert!(
            !hc_logged.contains("'--async'"),
            "remote quick send must never forward --async to hc exec, got: {hc_logged}"
        );

        let local_res = pm_exec_core(
            &core,
            vec![
                "quick".to_string(),
                "send".to_string(),
                "q-20260101-abcd".to_string(),
                "--text=local follow up".to_string(),
                "--async".to_string(),
                "--json".to_string(),
            ],
            None,
            None,
        )
        .await
        .expect("local quick send should succeed");
        assert_eq!(local_res.code, 0);

        let py_logged = std::fs::read_to_string(&py_log).unwrap();
        assert!(
            py_logged.lines().any(|line| line == "--async"),
            "local quick send must keep --async unchanged, got: {py_logged}"
        );
    }
}
