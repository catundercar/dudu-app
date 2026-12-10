use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Map, Value};

use crate::hc_client::{
    hc_read_core, hc_terminals_core, parse_hc_list_payload, run_hc_cli, run_hc_cli_with_stdin,
    run_hc_remote_exec,
};
use crate::host_core::HostCore;
use crate::os_ops::{is_sensitive_real_path, sanitize_file_name};
use crate::question_answer::{extract_screen_pending_question, parse_question_screen};
use crate::shell_env::{expand_tilde, find_executable_in_path, ResolvedEnv, PATH_ENV_SEP};
use crate::types::{CommandResult, HcTerminal};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum QuickExecAction {
    Start { kind_hint: Option<String> },
    Send { qid: String },
    Stop { qid: String },
}

/// Returns `env.path` augmented with `env.hc_path`'s parent directory (when present and not
/// already included) so `pmlib` Python subprocesses always resolve bundled or managed `hc`.
pub(crate) fn effective_python_path(env: &ResolvedEnv) -> String {
    let Some(hc_dir) = env.hc_path.as_deref().and_then(Path::parent) else {
        return env.path.clone();
    };
    let hc_dir_str = hc_dir.to_string_lossy();
    let trimmed = hc_dir_str.trim();
    if trimmed.is_empty() {
        return env.path.clone();
    }
    let already_present = env
        .path
        .split(PATH_ENV_SEP)
        .any(|entry| entry.trim() == trimmed);
    if already_present {
        return env.path.clone();
    }
    if env.path.trim().is_empty() {
        trimmed.to_string()
    } else {
        format!("{trimmed}{PATH_ENV_SEP}{}", env.path)
    }
}

pub(crate) fn is_safe_quick_id(qid: &str) -> bool {
    let s = qid.trim();
    !s.is_empty()
        && s.len() <= 80
        && !s.contains('/')
        && !s.contains('\\')
        && !s.contains("..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn quick_flag_takes_value(flag: &str) -> bool {
    matches!(
        flag,
        "--text"
            | "--title"
            | "--profile"
            | "--kind"
            | "--model"
            | "--effort"
            | "--advisor"
            | "--project"
            | "--machine"
            | "--on"
            | "--msg-id"
            | "--question"
            | "--attachment"
            | "--limit"
            | "--before"
            | "--after"
            | "--to"
            | "--path"
            | "--if-version"
            | "--name"
            | "--folder"
    )
}

pub(crate) fn parse_quick_exec_action(args: &[String]) -> Option<QuickExecAction> {
    if args.first().map(String::as_str) != Some("quick") {
        return None;
    }
    let sub = args.get(1)?.trim();
    match sub {
        "start" => {
            let mut kind_hint: Option<String> = None;
            let mut i = 2usize;
            while i < args.len() {
                let tok = args[i].as_str();
                if tok == "--" {
                    break;
                }
                if tok == "--kind" {
                    if let Some(val) = args.get(i + 1) {
                        let clean = val.trim();
                        if !clean.is_empty() {
                            kind_hint = Some(clean.to_string());
                        }
                    }
                    i += 2;
                    continue;
                }
                if let Some(val) = tok.strip_prefix("--kind=") {
                    let clean = val.trim();
                    if !clean.is_empty() {
                        kind_hint = Some(clean.to_string());
                    }
                    i += 1;
                    continue;
                }
                if quick_flag_takes_value(tok) {
                    i += 2;
                    continue;
                }
                i += 1;
            }
            Some(QuickExecAction::Start { kind_hint })
        }
        "send" | "stop" => {
            let mut i = 2usize;
            let mut after_double_dash = false;
            while i < args.len() {
                let tok = args[i].as_str();
                if !after_double_dash && tok == "--" {
                    after_double_dash = true;
                    i += 1;
                    continue;
                }
                if !after_double_dash && tok.starts_with('-') {
                    if !tok.contains('=') && quick_flag_takes_value(tok) {
                        i += 2;
                    } else {
                        i += 1;
                    }
                    continue;
                }
                let qid = tok.trim();
                if is_safe_quick_id(qid) {
                    return Some(if sub == "send" {
                        QuickExecAction::Send {
                            qid: qid.to_string(),
                        }
                    } else {
                        QuickExecAction::Stop {
                            qid: qid.to_string(),
                        }
                    });
                }
                return None;
            }
            None
        }
        _ => None,
    }
}

pub(crate) fn is_generic_quick_spawn_error(res: &CommandResult) -> bool {
    if res.code == 0 {
        return false;
    }
    let combined = format!("{}\n{}", res.stderr, res.stdout);
    let lower = combined.to_ascii_lowercase();
    lower.contains("could not start quick agent terminal")
        || combined.contains("无法启动无工作区 Agent 终端")
}

fn normalize_local_path_for_compare(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return String::new();
    }
    Path::new(trimmed)
        .canonicalize()
        .map(|p| p.to_string_lossy().trim_end_matches(['/', '\\']).to_string())
        .unwrap_or_else(|_| trimmed.to_string())
}

pub(crate) fn find_live_quick_terminal<'a>(
    terminals: &'a [HcTerminal],
    qid: &str,
    expected_cwd: Option<&str>,
) -> Option<&'a HcTerminal> {
    if !is_safe_quick_id(qid) {
        return None;
    }
    let expected_name = format!("quick-{qid}");

    let is_local_live = |term: &&HcTerminal| {
        term.state == "live" && !term.address.trim().is_empty() && !term.address.contains('/')
    };

    if let Some(hit) = terminals.iter().find(|t| {
        is_local_live(t) && t.labels.get("quick").map(String::as_str) == Some(qid)
    }) {
        return Some(hit);
    }

    if let Some(hit) = terminals
        .iter()
        .find(|t| is_local_live(t) && t.name.as_deref() == Some(expected_name.as_str()))
    {
        return Some(hit);
    }

    let expected_norm = expected_cwd
        .map(normalize_local_path_for_compare)
        .filter(|s| !s.is_empty());
    if let Some(target_cwd) = expected_norm {
        if let Some(hit) = terminals.iter().find(|t| {
            is_local_live(t)
                && t.labels.get("dudu.role").map(String::as_str) == Some("quick")
                && normalize_local_path_for_compare(&t.cwd) == target_cwd
        }) {
            return Some(hit);
        }
    }

    None
}

pub(crate) fn derive_quick_status_from_terminal(
    term: &HcTerminal,
    has_question: bool,
) -> &'static str {
    match term.status.as_ref().map(|s| s.state.as_str()) {
        Some("working") => "working",
        Some("blocked") | Some("error") => "blocked",
        Some("idle") | Some("done") => {
            if has_question {
                "blocked"
            } else {
                "idle"
            }
        }
        _ => {
            if has_question {
                "blocked"
            } else {
                "working"
            }
        }
    }
}

const SESSION_LOCK_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_QUICK_ATTACHMENT_BYTES: u64 = 25 * 1024 * 1024;

pub(crate) struct SessionLockGuard {
    file: std::fs::File,
}

impl SessionLockGuard {
    pub(crate) fn acquire(lock_path: &Path, timeout: Duration) -> std::io::Result<Self> {
        if let Some(parent) = lock_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(lock_path)?;

        let deadline = Instant::now() + timeout;
        let mut delay = Duration::from_millis(5);
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(Self { file }),
                Err(std::fs::TryLockError::WouldBlock) => {
                    let now = Instant::now();
                    if now >= deadline {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            format!(
                                "timed out waiting for quick session lock {}",
                                lock_path.display()
                            ),
                        ));
                    }
                    let remaining = deadline.saturating_duration_since(now);
                    std::thread::sleep(delay.min(remaining));
                    delay = (delay * 3 / 2).min(Duration::from_millis(50));
                }
                Err(std::fs::TryLockError::Error(err)) => {
                    if err.kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }
                    return Err(err);
                }
            }
        }
    }
}

impl Drop for SessionLockGuard {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

fn is_transient_replace_error(err: &std::io::Error) -> bool {
    if matches!(err.kind(), std::io::ErrorKind::PermissionDenied) {
        return true;
    }
    #[cfg(windows)]
    {
        // ERROR_ACCESS_DENIED (5), ERROR_SHARING_VIOLATION (32), ERROR_LOCK_VIOLATION (33)
        if matches!(err.raw_os_error(), Some(5 | 32 | 33)) {
            return true;
        }
    }
    false
}

fn replace_file_with_retry<F>(
    tmp: &Path,
    dest: &Path,
    max_attempts: usize,
    base_delay: Duration,
    mut op: F,
) -> std::io::Result<()>
where
    F: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    let attempts = max_attempts.max(1);
    for attempt in 0..attempts {
        match op(tmp, dest) {
            Ok(()) => return Ok(()),
            Err(err) if attempt + 1 < attempts && is_transient_replace_error(&err) => {
                if !base_delay.is_zero() {
                    std::thread::sleep(base_delay * (attempt as u32 + 1));
                }
            }
            Err(err) => return Err(err),
        }
    }
    unreachable!("max_attempts is at least 1")
}

#[cfg(windows)]
fn platform_replace_file(tmp: &Path, dest: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;

    extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }

    let mut src: Vec<u16> = tmp.as_os_str().encode_wide().collect();
    src.push(0);
    let mut dst: Vec<u16> = dest.as_os_str().encode_wide().collect();
    dst.push(0);

    let ok = unsafe {
        MoveFileExW(
            src.as_ptr(),
            dst.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(windows))]
fn platform_replace_file(tmp: &Path, dest: &Path) -> std::io::Result<()> {
    std::fs::rename(tmp, dest)
}

/// Atomically replaces `dest` with `tmp` across Unix (`rename`) and Windows (`MoveFileExW` with
/// `MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH` and transient sharing-violation retries).
pub(crate) fn replace_file_atomic(tmp: &Path, dest: &Path) -> std::io::Result<()> {
    replace_file_with_retry(
        tmp,
        dest,
        5,
        Duration::from_millis(10),
        platform_replace_file,
    )
}

fn quick_session_json_path(ledger_home: &Path, qid: &str) -> Option<PathBuf> {
    if !is_safe_quick_id(qid) {
        return None;
    }
    Some(ledger_home.join("quick").join(qid).join("session.json"))
}

fn quick_session_lock_path(ledger_home: &Path, qid: &str) -> Option<PathBuf> {
    if !is_safe_quick_id(qid) {
        return None;
    }
    Some(ledger_home.join("quick").join(qid).join("session.lock"))
}

/// Resolves and validates the local sandbox working directory for a Quick session (`<ledger>/quick/<qid>/work`,
/// or a validated `cwd` from `session.json` contained within the quick session directory).
pub(crate) fn resolve_quick_sandbox_dir(ledger_home: &Path, qid: &str) -> Result<PathBuf, String> {
    let clean_qid = qid.trim();
    if !is_safe_quick_id(clean_qid) {
        return Err(format!("invalid quick session ID: '{clean_qid}'"));
    }
    let quick_dir = ledger_home.join("quick").join(clean_qid);
    let session_path = quick_dir.join("session.json");
    if !session_path.is_file() {
        return Err(format!("quick session '{clean_qid}' not found"));
    }
    let canonical_quick_dir = quick_dir
        .canonicalize()
        .map_err(|e| format!("failed resolving quick session directory: {e}"))?;
    if is_sensitive_real_path(&canonical_quick_dir) {
        return Err("access denied: quick session directory is a sensitive path".to_string());
    }

    if let Some((_, obj)) = read_quick_session_json(ledger_home, clean_qid) {
        if let Some(raw_cwd) = obj
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let cand = PathBuf::from(raw_cwd);
            if cand.is_dir() {
                if let Ok(canon_cwd) = cand.canonicalize() {
                    if canon_cwd.starts_with(&canonical_quick_dir)
                        && !is_sensitive_real_path(&canon_cwd)
                    {
                        return Ok(canon_cwd);
                    }
                }
            }
        }
    }

    let work_dir = canonical_quick_dir.join("work");
    std::fs::create_dir_all(&work_dir)
        .map_err(|e| format!("failed preparing quick sandbox directory: {e}"))?;
    let canon_work = work_dir
        .canonicalize()
        .map_err(|e| format!("failed resolving quick sandbox directory: {e}"))?;
    if !canon_work.starts_with(&canonical_quick_dir) || is_sensitive_real_path(&canon_work) {
        return Err("access denied: quick sandbox path escapes session directory".to_string());
    }
    Ok(canon_work)
}

fn read_quick_session_json(ledger_home: &Path, qid: &str) -> Option<(PathBuf, Map<String, Value>)> {
    let path = quick_session_json_path(ledger_home, qid)?;
    let raw = std::fs::read_to_string(&path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let obj = val.as_object()?.clone();
    Some((path, obj))
}

fn write_json_atomic(path: &Path, obj: &Map<String, Value>) -> std::io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing parent dir"))?;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(".session.json.heal-{}-{nanos}.tmp", std::process::id()));
    let body = serde_json::to_string_pretty(&Value::Object(obj.clone()))
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    std::fs::write(&tmp, format!("{body}\n"))?;
    if let Err(err) = replace_file_atomic(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

fn session_is_archived(obj: &Map<String, Value>) -> bool {
    obj.get("status").and_then(Value::as_str) == Some("archived")
        || obj
            .get("archived_at")
            .is_some_and(|v| !v.is_null() && v.as_str().map_or(true, |s| !s.trim().is_empty()))
}

fn session_has_question(obj: &Map<String, Value>) -> bool {
    obj.get("question").is_some_and(Value::is_object)
}

/// If a local non-archived Quick session lost its `terminal` field (or points to a dead terminal)
/// while a matching live `hc` terminal (`labels.quick == qid` or `name == quick-<qid>`) is still
/// running, acquire `session.lock` (matching `pmlib.quick.store.change_session`), re-read
/// `session.json` under the lock, and atomically write back the re-linked terminal fields without
/// clobbering concurrent `pmlib` updates.
pub(crate) fn heal_local_quick_session_terminal(
    ledger_home: &Path,
    qid: &str,
    live_terminals: &[HcTerminal],
) -> Option<HcTerminal> {
    heal_local_quick_session_terminal_with_timeout(
        ledger_home,
        qid,
        live_terminals,
        SESSION_LOCK_TIMEOUT,
    )
}

fn heal_local_quick_session_terminal_with_timeout(
    ledger_home: &Path,
    qid: &str,
    live_terminals: &[HcTerminal],
    lock_timeout: Duration,
) -> Option<HcTerminal> {
    let session_path = quick_session_json_path(ledger_home, qid)?;
    if !session_path.is_file() {
        return None;
    }
    let lock_path = quick_session_lock_path(ledger_home, qid)?;
    let _lock = SessionLockGuard::acquire(&lock_path, lock_timeout).ok()?;

    let (path, mut obj) = read_quick_session_json(ledger_home, qid)?;
    if session_is_archived(&obj) {
        return None;
    }
    let machine = obj
        .get("machine")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if !machine.is_empty() {
        return None;
    }

    let recorded_term = obj
        .get("terminal")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .trim_start_matches("hc:");
    let recorded_live = !recorded_term.is_empty()
        && live_terminals
            .iter()
            .any(|t| t.state == "live" && t.address == recorded_term);
    if recorded_live {
        return None;
    }

    let cwd = obj.get("cwd").and_then(Value::as_str);
    let live = find_live_quick_terminal(live_terminals, qid, cwd)?.clone();
    let next_status = derive_quick_status_from_terminal(&live, session_has_question(&obj));

    obj.insert("terminal".to_string(), Value::String(live.address.clone()));
    obj.insert("pane".to_string(), Value::String(format!("hc:{}", live.address)));
    obj.insert("status".to_string(), Value::String(next_status.to_string()));
    write_json_atomic(&path, &obj).ok()?;
    Some(live)
}

async fn heal_local_quick_session_terminal_async(
    ledger_home: PathBuf,
    qid: String,
    live_terminals: Vec<HcTerminal>,
) -> Option<HcTerminal> {
    tokio::task::spawn_blocking(move || {
        heal_local_quick_session_terminal(&ledger_home, &qid, &live_terminals)
    })
    .await
    .ok()
    .flatten()
}

/// Reconciles local non-archived `quick_sessions` entries in a `pm_state` payload whose `terminal`
/// was wiped by a stale-snapshot `reap_idle_terminals` race while their PTY is still live in `hc`.
pub(crate) async fn reconcile_quick_sessions_in_state(core: &HostCore, state: &mut Value) {
    let needs_check = state
        .get("quick_sessions")
        .and_then(Value::as_array)
        .is_some_and(|rows| {
            rows.iter().any(|row| {
                let Some(obj) = row.as_object() else {
                    return false;
                };
                if session_is_archived(obj) {
                    return false;
                }
                let machine = obj
                    .get("machine")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                if !machine.is_empty() {
                    return false;
                }
                let term = obj
                    .get("terminal")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                term.is_empty()
            })
        });
    if !needs_check {
        return;
    }

    let env = core.get_env().await;
    if env.hc_path.is_none() {
        return;
    }
    let Ok(payload) = hc_terminals_core(core, Some(false)).await else {
        return;
    };
    let live_terminals = payload.terminals;
    if live_terminals.is_empty() {
        return;
    }

    let Some(rows) = state
        .get_mut("quick_sessions")
        .and_then(Value::as_array_mut)
    else {
        return;
    };

    for row in rows.iter_mut() {
        let Some(obj) = row.as_object_mut() else {
            continue;
        };
        if session_is_archived(obj) {
            continue;
        }
        let machine = obj
            .get("machine")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !machine.is_empty() {
            continue;
        }
        let term = obj
            .get("terminal")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !term.is_empty() {
            continue;
        }
        let Some(qid) = obj.get("id").and_then(Value::as_str).map(str::to_string) else {
            continue;
        };
        let cwd = obj.get("cwd").and_then(Value::as_str).map(str::to_string);
        let Some(live) = find_live_quick_terminal(&live_terminals, &qid, cwd.as_deref()) else {
            continue;
        };
        let next_status = derive_quick_status_from_terminal(live, session_has_question(obj));
        obj.insert("terminal".to_string(), Value::String(live.address.clone()));
        obj.insert(
            "pane".to_string(),
            Value::String(format!("hc:{}", live.address)),
        );
        obj.insert("status".to_string(), Value::String(next_status.to_string()));

        // Persist healed terminal link back to session.json under session.lock so follow-up `quick send` reuses it.
        let _ = heal_local_quick_session_terminal_async(
            env.ledger_home.clone(),
            qid,
            live_terminals.clone(),
        )
        .await;
    }
}

/// Before running local `quick send <qid>` or `quick stop <qid>`, check whether `session.json`
/// has lost its live terminal pointer and heal it from `hc` before invoking `pmlib`.
pub(crate) async fn pre_heal_local_quick_session(
    core: &HostCore,
    env: &ResolvedEnv,
    qid: &str,
) -> Option<HcTerminal> {
    let (_, obj) = read_quick_session_json(&env.ledger_home, qid)?;
    if session_is_archived(&obj) {
        return None;
    }
    let recorded_term = obj
        .get("terminal")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if !recorded_term.is_empty() {
        // Still check only if hc is available and we need to verify liveness on empty/stale link.
        return None;
    }
    if env.hc_path.is_none() {
        return None;
    }
    let payload = hc_terminals_core(core, Some(false)).await.ok()?;
    heal_local_quick_session_terminal_async(
        env.ledger_home.clone(),
        qid.to_string(),
        payload.terminals,
    )
    .await
}

fn agent_binary_for_kind(kind: &str) -> Option<&'static str> {
    match super::normalize_session_kind(kind).as_str() {
        "claude" => Some("claude"),
        "codex" => Some("codex"),
        "agy" => Some("agy"),
        "pi" => Some("pi"),
        "gemini" => Some("gemini"),
        "opencode" => Some("opencode"),
        _ => None,
    }
}

fn extract_hc_error_detail(res: &CommandResult) -> String {
    let raw = if !res.stderr.trim().is_empty() {
        res.stderr.trim()
    } else {
        res.stdout.trim()
    };
    if raw.is_empty() {
        return format!("hc exited with code {}", res.code);
    }
    if let Ok(val) = serde_json::from_str::<Value>(raw) {
        if let Some(msg) = val
            .get("error")
            .and_then(|e| e.get("message").and_then(Value::as_str).or_else(|| e.as_str()))
        {
            if !msg.trim().is_empty() {
                return msg.trim().to_string();
            }
        }
        if let Some(msg) = val.get("message").and_then(Value::as_str) {
            if !msg.trim().is_empty() {
                return msg.trim().to_string();
            }
        }
    }
    raw.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or(raw)
        .to_string()
}

pub(crate) enum QuickSpawnDiagnosis {
    HealedLiveTerminal(HcTerminal),
    DiagnosticMessage(String),
}

/// Diagnoses why `quick start` or `quick send` failed with the generic pmlib spawn error
/// (`could not start quick agent terminal (is herdr-core running?)`) so we never hide real causes.
pub(crate) async fn diagnose_local_quick_spawn_failure(
    env: &ResolvedEnv,
    action: &QuickExecAction,
) -> QuickSpawnDiagnosis {
    if env.hc_path.is_none() {
        return QuickSpawnDiagnosis::DiagnosticMessage(
            "could not start quick agent terminal: `hc` CLI was not found on PATH or bundled resources"
                .to_string(),
        );
    }

    let ls_args = vec!["ls".to_string(), "--json".to_string()];
    let ls_res = match run_hc_cli(env, &ls_args, true, 8).await {
        Ok(r) => r,
        Err(err) => {
            return QuickSpawnDiagnosis::DiagnosticMessage(format!(
                "could not start quick agent terminal: failed to run `hc ls` ({err})"
            ));
        }
    };

    if ls_res.code != 0 {
        let detail = extract_hc_error_detail(&ls_res);
        return QuickSpawnDiagnosis::DiagnosticMessage(format!(
            "could not start quick agent terminal: herdr-core unreachable ({detail})"
        ));
    }

    let live_terminals = parse_hc_list_payload(&ls_res.stdout)
        .map(|p| p.terminals)
        .unwrap_or_default();

    let mut kind_hint: Option<String> = match action {
        QuickExecAction::Start { kind_hint } => kind_hint.clone(),
        _ => None,
    };

    if let QuickExecAction::Send { qid } | QuickExecAction::Stop { qid } = action {
        if let Some(healed) = heal_local_quick_session_terminal_async(
            env.ledger_home.clone(),
            qid.clone(),
            live_terminals.clone(),
        )
        .await
        {
            return QuickSpawnDiagnosis::HealedLiveTerminal(healed);
        }
        if let Some((_, obj)) = read_quick_session_json(&env.ledger_home, qid) {
            if kind_hint.is_none() {
                kind_hint = obj
                    .get("kind")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
            }
            if let Some(cwd) = obj.get("cwd").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                if !Path::new(cwd).is_dir() {
                    return QuickSpawnDiagnosis::DiagnosticMessage(format!(
                        "could not start quick agent terminal: sandbox directory does not exist ({cwd})"
                    ));
                }
            }
            let expected_name = format!("quick-{qid}");
            if let Some(conflict) = live_terminals
                .iter()
                .find(|t| t.state == "live" && t.name.as_deref() == Some(expected_name.as_str()))
            {
                let st = conflict
                    .status
                    .as_ref()
                    .map(|s| s.state.as_str())
                    .unwrap_or("live");
                return QuickSpawnDiagnosis::DiagnosticMessage(format!(
                    "could not start quick agent terminal: terminal {} ({}) is still live (status: {})",
                    conflict.address, expected_name, st
                ));
            }
        }
    }

    if let Some(ref kind) = kind_hint {
        if let Some(bin) = agent_binary_for_kind(kind) {
            let eff_path = effective_python_path(env);
            if find_executable_in_path(bin, &eff_path).is_none() {
                return QuickSpawnDiagnosis::DiagnosticMessage(format!(
                    "could not start quick agent terminal: agent CLI `{bin}` for kind `{kind}` was not found on PATH"
                ));
            }
        }
    }

    let live_count = live_terminals.iter().filter(|t| t.state == "live").count();
    QuickSpawnDiagnosis::DiagnosticMessage(format!(
        "could not start quick agent terminal: herdr-core is reachable ({live_count} live terminals), but `hc run` rejected the launch (check terminal name conflict, sandbox cwd, or agent CLI configuration)"
    ))
}

pub(crate) async fn diagnose_remote_quick_spawn_failure(
    env: &ResolvedEnv,
    machine: &str,
    action: &QuickExecAction,
) -> String {
    let check_argv = vec!["hc".to_string(), "ls".to_string(), "--json".to_string()];
    match run_hc_remote_exec(env, machine, None, &check_argv, 8).await {
        Err(err) => format!(
            "could not start quick agent terminal on `{machine}`: remote host unreachable ({err})"
        ),
        Ok(res) if res.code != 0 => {
            let detail = extract_hc_error_detail(&res);
            format!(
                "could not start quick agent terminal on `{machine}`: remote herdr-core check failed ({detail})"
            )
        }
        Ok(res) => {
            if let QuickExecAction::Send { qid } | QuickExecAction::Stop { qid } = action {
                let expected_name = format!("quick-{qid}");
                if let Ok(parsed) = parse_hc_list_payload(&res.stdout) {
                    if let Some(conflict) = parsed.terminals.iter().find(|t| {
                        t.state == "live"
                            && (t.labels.get("quick").map(String::as_str) == Some(qid.as_str())
                                || t.name.as_deref() == Some(expected_name.as_str()))
                    }) {
                        let st = conflict
                            .status
                            .as_ref()
                            .map(|s| s.state.as_str())
                            .unwrap_or("live");
                        return format!(
                            "could not start quick agent terminal on `{machine}`: remote terminal {} ({}) is still live (status: {})",
                            conflict.address, expected_name, st
                        );
                    }
                }
            }
            format!(
                "could not start quick agent terminal on `{machine}`: remote herdr-core is reachable, but `hc run` failed (check remote agent CLI, sandbox directory, or live terminal name conflict)"
            )
        }
    }
}

pub(crate) fn find_live_quick_terminal_for_machine<'a>(
    terminals: &'a [HcTerminal],
    qid: &str,
    machine: Option<&str>,
    expected_cwd: Option<&str>,
) -> Option<&'a HcTerminal> {
    if !is_safe_quick_id(qid) {
        return None;
    }
    let clean_machine = machine.map(str::trim).unwrap_or("");
    if clean_machine.is_empty() {
        return find_live_quick_terminal(terminals, qid, expected_cwd);
    }
    let expected_name = format!("quick-{qid}");
    let prefix = format!("{clean_machine}/");
    let is_remote_live = |term: &&HcTerminal| {
        term.state == "live" && term.address.starts_with(&prefix)
    };

    if let Some(hit) = terminals.iter().find(|t| {
        is_remote_live(t) && t.labels.get("quick").map(String::as_str) == Some(qid)
    }) {
        return Some(hit);
    }
    if let Some(hit) = terminals
        .iter()
        .find(|t| is_remote_live(t) && t.name.as_deref() == Some(expected_name.as_str()))
    {
        return Some(hit);
    }
    None
}

pub(crate) fn extract_quick_session_qid_arg(args: &[String]) -> Option<String> {
    let mut i = 0usize;
    while i < args.len() {
        let tok = args[i].as_str();
        if tok == "--" {
            return args
                .get(i + 1)
                .map(|s| s.trim().to_string())
                .filter(|s| is_safe_quick_id(s));
        }
        if tok.starts_with('-') {
            if !tok.contains('=') && quick_flag_takes_value(tok) {
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        let clean = tok.trim();
        if is_safe_quick_id(clean) {
            return Some(clean.to_string());
        }
        return None;
    }
    None
}

fn propagate_screen_multiselect_to_pending_question(pending_q: &mut Value, screen: &str) {
    let parsed = parse_question_screen(screen);
    if parsed.is_forbidden_dialog
        || parsed.is_hard_forbidden
        || !parsed.looks_like_question_menu()
        || !parsed.is_multi_select
    {
        return;
    }
    let Some(questions) = pending_q
        .get_mut("input")
        .and_then(|v| v.get_mut("questions"))
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    let step_idx = parsed
        .step
        .map(|(cur, _)| cur.saturating_sub(1))
        .unwrap_or(0);
    if let Some(q_obj) = questions.get_mut(step_idx).and_then(Value::as_object_mut) {
        if q_obj.get("multiSelect").and_then(Value::as_bool) != Some(true) {
            q_obj.insert("multiSelect".to_string(), Value::Bool(true));
        }
    }
}

pub(crate) const QUICK_IDLE_PENDING_GRACE_MS: i64 = 15_000;
const QUICK_PENDING_FUTURE_SKEW_MS: i64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum QuickTerminalLiveness<'a> {
    Dead,
    Live { state: &'a str },
}

fn value_as_epoch_ms(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        return (n > 0).then_some(n);
    }
    if let Some(n) = v.as_u64() {
        let ms = i64::try_from(n).ok()?;
        return (ms > 0).then_some(ms);
    }
    if let Some(n) = v.as_f64() {
        if n.is_finite() && n > 0.0 {
            return Some(n.round() as i64);
        }
    }
    None
}

fn parse_timestamp_str_ms(raw: &str) -> Option<(i64, bool)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(trimmed) {
        return Some((dt.timestamp_millis(), trimmed.contains('.')));
    }
    if trimmed.contains(' ') {
        let iso = trimmed.replacen(' ', "T", 1);
        if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(&iso) {
            return Some((dt.timestamp_millis(), iso.contains('.')));
        }
    }
    for (fmt, has_subsec) in [
        ("%Y-%m-%d %H:%M:%S%.f", true),
        ("%Y-%m-%dT%H:%M:%S%.f", true),
        ("%Y-%m-%d %H:%M:%S", false),
        ("%Y-%m-%dT%H:%M:%S", false),
        ("%Y-%m-%d %H:%M", false),
        ("%Y-%m-%dT%H:%M", false),
    ] {
        if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(trimmed, fmt) {
            use chrono::TimeZone;
            if let Some(local_dt) = chrono::Local.from_local_datetime(&naive).earliest() {
                let subsec = has_subsec && trimmed.contains('.');
                return Some((local_dt.timestamp_millis(), subsec));
            }
        }
    }
    None
}

fn extract_obj_timestamp_ms(obj: &Map<String, Value>) -> Option<(i64, bool)> {
    for key in ["at_ms", "ts_ms"] {
        if let Some(ms) = obj.get(key).and_then(value_as_epoch_ms) {
            return Some((ms, true));
        }
    }
    for key in ["at", "ts", "time"] {
        if let Some(val) = obj.get(key) {
            if let Some(ms) = value_as_epoch_ms(val) {
                return Some((ms, true));
            }
            if let Some(s) = val.as_str() {
                if let Some(parsed) = parse_timestamp_str_ms(s) {
                    return Some(parsed);
                }
            }
        }
    }
    None
}

fn latest_transcript_item_ms(items: &[Value]) -> Option<i64> {
    let mut latest: Option<i64> = None;
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let item_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
        if item_type == "result" {
            continue;
        }
        if let Some((ms, _)) = extract_obj_timestamp_ms(obj) {
            latest = Some(latest.map_or(ms, |cur| cur.max(ms)));
        }
    }
    latest
}

fn is_prompt_superseded_by_transcript(
    prompt_ms: i64,
    has_subsec: bool,
    latest_item_ms: Option<i64>,
) -> bool {
    let Some(latest_ms) = latest_item_ms else {
        return false;
    };
    if has_subsec {
        latest_ms > prompt_ms
    } else {
        latest_ms >= prompt_ms.saturating_add(1_000)
    }
}

/// Prunes stale `prompts_pending` entries (e.g. historical prompts swallowed by a TUI menu that
/// never entered the transcript) based on live terminal liveness and transcript timestamps:
/// - Dead/exited or errored terminal: clears `prompts_pending` completely.
/// - Idle/done terminal: retains only prompts sent within `QUICK_IDLE_PENDING_GRACE_MS` that have
///   not been superseded by a newer transcript item.
/// - Working/blocked/unknown terminal: leaves `prompts_pending` intact so active delivery is never
///   disrupted.
pub(crate) fn prune_stale_prompts_pending(
    obj: &mut Map<String, Value>,
    liveness: QuickTerminalLiveness<'_>,
    now_ms: i64,
) {
    let has_non_empty_pending = obj
        .get("prompts_pending")
        .and_then(Value::as_array)
        .is_some_and(|arr| !arr.is_empty());
    if !has_non_empty_pending {
        return;
    }

    match liveness {
        QuickTerminalLiveness::Dead => {
            obj.insert("prompts_pending".to_string(), Value::Array(Vec::new()));
            return;
        }
        QuickTerminalLiveness::Live { state } => {
            let clean_state = state.trim().to_ascii_lowercase();
            if clean_state == "error" {
                obj.insert("prompts_pending".to_string(), Value::Array(Vec::new()));
                return;
            }
            if clean_state != "idle" && clean_state != "done" {
                return;
            }
        }
    }

    let latest_item_ms = obj
        .get("items")
        .and_then(Value::as_array)
        .and_then(|items| latest_transcript_item_ms(items));

    if let Some(pending) = obj.get_mut("prompts_pending").and_then(Value::as_array_mut) {
        pending.retain(|entry| {
            let Some(p_obj) = entry.as_object() else {
                return false;
            };
            let Some((p_ms, has_subsec)) = extract_obj_timestamp_ms(p_obj) else {
                return false;
            };
            if is_prompt_superseded_by_transcript(p_ms, has_subsec, latest_item_ms) {
                return false;
            }
            let age_ms = now_ms.saturating_sub(p_ms);
            age_ms < QUICK_IDLE_PENDING_GRACE_MS && age_ms >= -QUICK_PENDING_FUTURE_SKEW_MS
        });
    }
}

/// Enriches a `pm.py quick session <qid>` JSON payload while keeping `pmlib` as the single
/// source of truth for transcript-level `pending_question`:
/// 1. Prunes stale `prompts_pending` when the quick terminal has exited or returned to `idle`/`done`
///    (preferring `server_now_ms` from `pmlib` to avoid cross-machine clock skew).
/// 2. When the live quick terminal is `blocked` (question or empty kind) and no `pending_question`
///    was returned yet (e.g. legacy `pmlib` degradation or Agy blocked on `Question 1/1:` before
///    flushing a transcript row), extracts a verified non-forbidden question menu from the live screen.
/// 3. Propagates `multiSelect: true` from a verified live screen onto `pending_question` when
///    omitted by the transcript normalizer.
pub(crate) async fn enrich_quick_session_turns_response(
    core: &HostCore,
    qid: &str,
    machine: Option<&str>,
    payload: &mut Value,
) {
    let Some(obj) = payload.as_object_mut() else {
        return;
    };

    let has_pending = obj
        .get("pending_question")
        .is_some_and(Value::is_object);

    let env = core.get_env().await;
    if env.hc_path.is_none() || !is_safe_quick_id(qid) {
        return;
    }

    let Ok(list_payload) = hc_terminals_core(core, Some(false)).await else {
        return;
    };
    let clean_machine = machine.map(str::trim).unwrap_or("");
    let remote_disconnected = !clean_machine.is_empty()
        && list_payload
            .machines
            .iter()
            .any(|m| m.name == clean_machine && m.state != "connected");
    if remote_disconnected {
        return;
    }

    let now_ms = obj
        .get("server_now_ms")
        .and_then(value_as_epoch_ms)
        .unwrap_or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0)
        });

    let expected_cwd = if clean_machine.is_empty() {
        read_quick_session_json(&env.ledger_home, qid)
            .and_then(|(_, s)| s.get("cwd").and_then(Value::as_str).map(str::to_string))
    } else {
        None
    };

    let Some(live) = find_live_quick_terminal_for_machine(
        &list_payload.terminals,
        qid,
        machine,
        expected_cwd.as_deref(),
    ) else {
        prune_stale_prompts_pending(obj, QuickTerminalLiveness::Dead, now_ms);
        return;
    };

    let status_state = live
        .status
        .as_ref()
        .map(|s| s.state.as_str())
        .unwrap_or("");
    let status_kind = live
        .status
        .as_ref()
        .and_then(|s| s.kind.as_deref())
        .unwrap_or("");

    prune_stale_prompts_pending(
        obj,
        QuickTerminalLiveness::Live {
            state: status_state,
        },
        now_ms,
    );

    // Hard safety guard: never inspect or classify a known non-question dialog as a question card.
    if status_state != "blocked" {
        return;
    }
    if !status_kind.is_empty() && status_kind != "question" {
        return;
    }

    let Ok(screen_res) = hc_read_core(core, live.address.clone(), Some(0)).await else {
        return;
    };

    if !has_pending {
        let app_hint = live
            .status
            .as_ref()
            .and_then(|s| s.app.as_deref())
            .or_else(|| obj.get("kind").and_then(Value::as_str));
        if let Some(pq) = extract_screen_pending_question(&screen_res.text, app_hint) {
            obj.insert("pending_question".to_string(), pq);
        }
    } else if let Some(pq) = obj.get_mut("pending_question") {
        propagate_screen_multiselect_to_pending_question(pq, &screen_res.text);
    }
}

pub(crate) fn format_healed_retry_failure(term: &HcTerminal, retry_res: &CommandResult) -> String {
    let state = term
        .status
        .as_ref()
        .map(|s| s.state.as_str())
        .unwrap_or("live");
    let kind = term
        .status
        .as_ref()
        .and_then(|s| s.kind.as_deref())
        .unwrap_or("");
    let raw = if !retry_res.stderr.trim().is_empty() {
        retry_res.stderr.trim()
    } else {
        retry_res.stdout.trim()
    };
    if state == "blocked" && kind == "question" {
        return format!(
            "quick terminal {} is still live and waiting for an interactive question answer (open the question card or terminal to respond){}",
            term.address,
            if raw.is_empty() {
                String::new()
            } else {
                format!(": {raw}")
            }
        );
    }
    if raw.is_empty() {
        format!(
            "re-attached live quick terminal {} (status: {}), but follow-up delivery exited with code {}",
            term.address, state, retry_res.code
        )
    } else {
        format!(
            "re-attached live quick terminal {} (status: {}), but follow-up delivery failed: {raw}",
            term.address, state
        )
    }
}

fn collect_local_attachment_staging_roots(env: &ResolvedEnv) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut push_canon = |cand: PathBuf| {
        if let Ok(canon) = std::fs::canonicalize(&cand) {
            if canon.parent().is_some() && !roots.contains(&canon) {
                roots.push(canon);
            }
        }
    };
    push_canon(env.ledger_home.join("tmp").join("attachments"));
    push_canon(env.ledger_home.join("tmp").join("pastes"));
    push_canon(
        env.ledger_home
            .join("projects")
            .join("quick")
            .join("attachments"),
    );
    push_canon(std::env::temp_dir().join("dudu"));
    roots
}

enum RemoteAttachmentResolution {
    StageAndUpload(PathBuf),
    AlreadyRemote,
}

fn path_looks_local_to_host(env: &ResolvedEnv, raw: &str, expanded: &Path) -> bool {
    if raw.starts_with('~') {
        return true;
    }
    let check_prefix = |root: &Path| {
        if root.as_os_str().is_empty() {
            return false;
        }
        if expanded.starts_with(root) {
            return true;
        }
        if let Ok(canon_root) = std::fs::canonicalize(root) {
            if expanded.starts_with(&canon_root) {
                return true;
            }
        }
        false
    };
    check_prefix(&env.ledger_home)
        || check_prefix(&env.home_dir)
        || check_prefix(&std::env::temp_dir().join("dudu"))
}

fn classify_remote_attachment(
    env: &ResolvedEnv,
    raw_path: &str,
) -> Result<RemoteAttachmentResolution, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("invalid empty or malformed remote attachment path".to_string());
    }
    let expanded = expand_tilde(trimmed, &env.home_dir);
    if expanded.exists() {
        if !expanded.is_file() {
            return Err(format!(
                "remote attachment is not a regular file: {}",
                expanded.display()
            ));
        }
        let canon = std::fs::canonicalize(&expanded)
            .map_err(|e| format!("failed resolving local attachment {}: {e}", expanded.display()))?;
        if is_sensitive_real_path(&canon) {
            return Err(format!(
                "refusing to upload sensitive local path as remote attachment: {}",
                trimmed
            ));
        }
        let roots = collect_local_attachment_staging_roots(env);
        if roots.iter().any(|root| canon.starts_with(root)) {
            let meta = std::fs::metadata(&canon)
                .map_err(|e| format!("failed inspecting staged attachment: {e}"))?;
            if meta.len() > MAX_QUICK_ATTACHMENT_BYTES {
                return Err(format!(
                    "attachment exceeds {} MiB limit ({} bytes)",
                    MAX_QUICK_ATTACHMENT_BYTES / (1024 * 1024),
                    meta.len()
                ));
            }
            return Ok(RemoteAttachmentResolution::StageAndUpload(canon));
        }
        return Err(format!(
            "remote attachment must be staged inside an allowed staging directory before sending (refusing to pass local path '{}')",
            trimmed
        ));
    }

    if path_looks_local_to_host(env, trimmed, &expanded) {
        return Err(format!(
            "staged attachment does not exist locally (refusing to pass broken local path '{}')",
            trimmed
        ));
    }

    Ok(RemoteAttachmentResolution::AlreadyRemote)
}

fn remote_attachment_rel_path(local_path: &Path) -> String {
    let raw_name = local_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("attachment.bin");
    let safe_name = sanitize_file_name(raw_name);
    let already_ts_prefixed = safe_name
        .split_once('-')
        .is_some_and(|(head, tail)| head.len() >= 10 && head.bytes().all(|b| b.is_ascii_digit()) && !tail.is_empty());
    let final_name = if already_ts_prefixed {
        safe_name
    } else {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        format!("{now_ms}-{safe_name}")
    };
    format!(".dudu/tmp/attachments/{final_name}")
}

async fn upload_staged_file_to_remote_machine(
    env: &ResolvedEnv,
    machine: &str,
    local_path: &Path,
) -> Result<String, String> {
    let bytes = tokio::fs::read(local_path)
        .await
        .map_err(|e| format!("failed reading staged attachment {}: {e}", local_path.display()))?;
    let rel_path = remote_attachment_rel_path(local_path);
    let args = vec![
        "file".to_string(),
        "write".to_string(),
        "--json".to_string(),
        "--on".to_string(),
        machine.to_string(),
        "--".to_string(),
        rel_path,
    ];
    let res = run_hc_cli_with_stdin(env, &args, &bytes, true, 60).await?;
    if res.code != 0 {
        let detail = extract_hc_error_detail(&res);
        return Err(format!(
            "failed uploading attachment to `{machine}`: {detail}"
        ));
    }
    let parsed: Value = serde_json::from_str(res.stdout.trim())
        .map_err(|e| format!("invalid hc file write JSON: {e}"))?;
    let landed = parsed
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "hc file write response missing remote path".to_string())?;
    Ok(landed.to_string())
}

/// For remote `pm quick start` / `pm quick send` calls carrying `--attachment` paths that live in
/// this host's attachment staging directories, transfers those files to `machine` via
/// `hc file write --on <machine>` (works even before any live terminal exists or while hibernated)
/// and rewrites the `--attachment` argv entries to the landed remote paths.
pub(crate) async fn stage_remote_quick_attachments(
    env: &ResolvedEnv,
    machine: &str,
    args: &[String],
) -> Result<Vec<String>, String> {
    let Some(action) = parse_quick_exec_action(args) else {
        return Ok(args.to_vec());
    };
    if !matches!(
        action,
        QuickExecAction::Start { .. } | QuickExecAction::Send { .. }
    ) {
        return Ok(args.to_vec());
    }

    let mut out = args.to_vec();
    let mut i = 2usize;
    while i < out.len() {
        let tok = out[i].as_str();
        if tok == "--" {
            break;
        }
        if tok == "--attachment" {
            let Some(raw_val) = out.get(i + 1).cloned() else {
                return Err("missing path value for --attachment".to_string());
            };
            if let RemoteAttachmentResolution::StageAndUpload(local_canon) =
                classify_remote_attachment(env, &raw_val)?
            {
                let remote_path =
                    upload_staged_file_to_remote_machine(env, machine, &local_canon).await?;
                out[i + 1] = remote_path;
            }
            i += 2;
            continue;
        }
        if let Some(raw_val) = tok.strip_prefix("--attachment=") {
            if let RemoteAttachmentResolution::StageAndUpload(local_canon) =
                classify_remote_attachment(env, raw_val)?
            {
                let remote_path =
                    upload_staged_file_to_remote_machine(env, machine, &local_canon).await?;
                out[i] = format!("--attachment={remote_path}");
            }
            i += 1;
            continue;
        }
        if quick_flag_takes_value(tok) {
            i += 2;
            continue;
        }
        i += 1;
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::HcStatus;
    use serde_json::json;
    use std::collections::HashMap;

    fn make_terminal(address: &str, name: Option<&str>, labels: &[(&str, &str)], state: &str, status_state: Option<&str>, status_kind: Option<&str>) -> HcTerminal {
        let mut map = HashMap::new();
        for (k, v) in labels {
            map.insert((*k).to_string(), (*v).to_string());
        }
        HcTerminal {
            address: address.to_string(),
            name: name.map(str::to_string),
            title: None,
            labels: map,
            argv: vec![],
            cwd: "/tmp/synthetic-quick/work".to_string(),
            state: state.to_string(),
            status: status_state.map(|st| HcStatus {
                state: st.to_string(),
                app: Some("agy".to_string()),
                kind: status_kind.map(str::to_string),
                msg: None,
                title: None,
                progress: None,
            }),
            status_ms: None,
            turn: Some(1),
            parent: None,
            keep: None,
            reported: None,
            created_ms: 1,
            finished_ms: None,
            exit_code: None,
            reason: None,
            foreground: None,
            cols: None,
            rows: None,
        }
    }

    #[test]
    fn effective_python_path_appends_bundled_hc_dir_once() {
        let env = ResolvedEnv {
            path: "/usr/bin:/bin".to_string(),
            hc_path: Some(PathBuf::from("/opt/dudu-bundle/bin/hc")),
            ..Default::default()
        };
        let eff = effective_python_path(&env);
        assert!(eff.starts_with("/opt/dudu-bundle/bin"));
        assert!(eff.contains("/usr/bin:/bin"));

        let env_dup = ResolvedEnv {
            path: "/opt/dudu-bundle/bin:/usr/bin".to_string(),
            hc_path: Some(PathBuf::from("/opt/dudu-bundle/bin/hc")),
            ..Default::default()
        };
        assert_eq!(effective_python_path(&env_dup), "/opt/dudu-bundle/bin:/usr/bin");
    }

    #[test]
    fn parses_quick_exec_actions_with_flags() {
        assert_eq!(
            parse_quick_exec_action(&[
                "quick".into(),
                "send".into(),
                "--async".into(),
                "--text=follow up".into(),
                "q-20260101-abcd".into(),
                "--json".into(),
            ]),
            Some(QuickExecAction::Send {
                qid: "q-20260101-abcd".into()
            })
        );
        assert_eq!(
            parse_quick_exec_action(&[
                "quick".into(),
                "start".into(),
                "--text=hello".into(),
                "--kind".into(),
                "agy".into(),
            ]),
            Some(QuickExecAction::Start {
                kind_hint: Some("agy".into())
            })
        );
        assert_eq!(
            parse_quick_exec_action(&["quick".into(), "send".into(), "../escape".into()]),
            None
        );
    }

    #[test]
    fn heals_local_quick_session_from_live_terminal_label_or_name() {
        let tmp = tempfile::tempdir().unwrap();
        let ledger = tmp.path();
        let qdir = ledger.join("quick").join("q-20260101-aa11");
        std::fs::create_dir_all(qdir.join("work")).unwrap();
        std::fs::write(
            qdir.join("session.json"),
            serde_json::to_string_pretty(&json!({
                "id": "q-20260101-aa11",
                "status": "idle",
                "kind": "agy",
                "machine": "",
                "terminal": "",
                "pane": "",
                "cwd": qdir.join("work").display().to_string(),
                "archived_at": null
            }))
            .unwrap(),
        )
        .unwrap();

        let terms = vec![
            make_terminal(
                "dev/t99",
                Some("quick-q-20260101-aa11"),
                &[("quick", "q-20260101-aa11")],
                "live",
                Some("working"),
                None,
            ),
            make_terminal(
                "t55",
                Some("quick-q-20260101-aa11"),
                &[("quick", "q-20260101-aa11"), ("dudu.role", "quick")],
                "live",
                Some("blocked"),
                Some("question"),
            ),
        ];

        let healed = heal_local_quick_session_terminal(ledger, "q-20260101-aa11", &terms)
            .expect("should heal from local live terminal, ignoring remote");
        assert_eq!(healed.address, "t55");

        let updated: Value =
            serde_json::from_str(&std::fs::read_to_string(qdir.join("session.json")).unwrap())
                .unwrap();
        assert_eq!(updated["terminal"], json!("t55"));
        assert_eq!(updated["pane"], json!("hc:t55"));
        assert_eq!(updated["status"], json!("blocked"));
    }

    #[test]
    fn never_heals_archived_quick_session() {
        let tmp = tempfile::tempdir().unwrap();
        let ledger = tmp.path();
        let qdir = ledger.join("quick").join("q-20260101-bb22");
        std::fs::create_dir_all(&qdir).unwrap();
        std::fs::write(
            qdir.join("session.json"),
            serde_json::to_string_pretty(&json!({
                "id": "q-20260101-bb22",
                "status": "archived",
                "terminal": "",
                "pane": "",
                "archived_at": "2026-01-01 00:00:00"
            }))
            .unwrap(),
        )
        .unwrap();

        let terms = vec![make_terminal(
            "t56",
            Some("quick-q-20260101-bb22"),
            &[("quick", "q-20260101-bb22")],
            "live",
            Some("working"),
            None,
        )];
        assert!(heal_local_quick_session_terminal(ledger, "q-20260101-bb22", &terms).is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pm_exec_pre_heals_lost_terminal_and_injects_bundled_hc_path() {
        use crate::pmlib_bridge::pm_exec_core;
        use crate::shell_env::PythonRuntime;
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let ledger = tmp.path().join("ledger");
        let hc_dir = tmp.path().join("bundled-hc-bin");
        let py_dir = tmp.path().join("py-bin");
        std::fs::create_dir_all(&hc_dir).unwrap();
        std::fs::create_dir_all(&py_dir).unwrap();

        let qid = "q-20260101-syn1";
        let qdir = ledger.join("quick").join(qid);
        std::fs::create_dir_all(qdir.join("work")).unwrap();
        let session_path = qdir.join("session.json");
        std::fs::write(
            &session_path,
            serde_json::to_string_pretty(&json!({
                "id": qid,
                "status": "idle",
                "kind": "agy",
                "machine": "",
                "terminal": "",
                "pane": "",
                "cwd": qdir.join("work").display().to_string(),
                "archived_at": null
            }))
            .unwrap(),
        )
        .unwrap();

        let make_exec = |path: PathBuf, body: &str| {
            std::fs::write(&path, body).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        };

        let hc_bin = make_exec(
            hc_dir.join("hc"),
            r#"#!/bin/sh
if [ "$1" = "ls" ]; then
  printf '{"terminals":[{"address":"t901","name":"quick-q-20260101-syn1","labels":{"quick":"q-20260101-syn1","dudu.role":"quick"},"cwd":"/tmp/synthetic","state":"live","status":{"state":"working","app":"agy"}}]}\n'
  exit 0
fi
exit 1
"#,
        );

        let py_bin = make_exec(
            py_dir.join("python3"),
            &format!(
                r#"#!/bin/sh
/usr/bin/python3 -c '
import json, os, sys
with open({session:?}) as f:
    rec = json.load(f)
path_has_hc = {hc_dir:?} in os.environ.get("PATH", "").split(":")
print(json.dumps({{"ok": True, "terminal": rec.get("terminal"), "path_has_hc": path_has_hc}}))
'
"#,
                session = session_path.display().to_string(),
                hc_dir = hc_dir.display().to_string(),
            ),
        );

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: "/usr/bin:/bin".to_string(),
            pm_home_env: Some(ledger.display().to_string()),
            ledger_home: ledger.clone(),
            hc_path: Some(hc_bin),
            python: Some(PythonRuntime {
                python_path: py_bin,
                pmlib_available: true,
                pmlib_version: Some("0.1.0".into()),
                pythonpath: None,
                pmlib_package_dir: None,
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

        let res = pm_exec_core(
            &core,
            vec![
                "quick".into(),
                "send".into(),
                qid.into(),
                "--text=hello".into(),
                "--json".into(),
            ],
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(res.code, 0, "stderr: {}", res.stderr);
        let parsed: Value = serde_json::from_str(res.stdout.trim()).unwrap();
        assert_eq!(parsed["terminal"], json!("t901"));
        assert_eq!(parsed["path_has_hc"], json!(true));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pm_exec_recovers_stale_terminal_on_generic_spawn_error_and_retries_once() {
        use crate::pmlib_bridge::pm_exec_core;
        use crate::shell_env::PythonRuntime;
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let ledger = tmp.path().join("ledger");
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();

        let qid = "q-20260101-syn2";
        let qdir = ledger.join("quick").join(qid);
        std::fs::create_dir_all(qdir.join("work")).unwrap();
        let session_path = qdir.join("session.json");
        std::fs::write(
            &session_path,
            serde_json::to_string_pretty(&json!({
                "id": qid,
                "status": "idle",
                "kind": "agy",
                "machine": "",
                "terminal": "t404",
                "pane": "hc:t404",
                "cwd": qdir.join("work").display().to_string(),
                "archived_at": null
            }))
            .unwrap(),
        )
        .unwrap();

        let make_exec = |path: PathBuf, body: &str| {
            std::fs::write(&path, body).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        };

        let hc_bin = make_exec(
            bin_dir.join("hc"),
            r#"#!/bin/sh
if [ "$1" = "ls" ]; then
  printf '{"terminals":[{"address":"t902","name":"quick-q-20260101-syn2","labels":{"quick":"q-20260101-syn2"},"cwd":"/tmp/synthetic","state":"live","status":{"state":"idle","app":"agy"}}]}\n'
  exit 0
fi
exit 1
"#,
        );

        let py_bin = make_exec(
            bin_dir.join("python3"),
            &format!(
                r#"#!/bin/sh
/usr/bin/python3 -c '
import json, sys
with open({session:?}) as f:
    rec = json.load(f)
if rec.get("terminal") != "t902":
    sys.stderr.write("could not start quick agent terminal (is herdr-core running?)\n")
    sys.exit(1)
print(json.dumps({{"ok": True, "retried_with": rec.get("terminal")}}))
'
"#,
                session = session_path.display().to_string(),
            ),
        );

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: format!("{}:/usr/bin:/bin", bin_dir.display()),
            pm_home_env: Some(ledger.display().to_string()),
            ledger_home: ledger.clone(),
            hc_path: Some(hc_bin),
            python: Some(PythonRuntime {
                python_path: py_bin,
                pmlib_available: true,
                pmlib_version: Some("0.1.0".into()),
                pythonpath: None,
                pmlib_package_dir: None,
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

        let res = pm_exec_core(
            &core,
            vec!["quick".into(), "send".into(), qid.into(), "--text=retry me".into()],
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(res.code, 0, "stderr: {}", res.stderr);
        let parsed: Value = serde_json::from_str(res.stdout.trim()).unwrap();
        assert_eq!(parsed["retried_with"], json!("t902"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn diagnose_local_quick_spawn_failure_reports_real_hc_error_or_missing_cli() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();

        let make_exec = |path: PathBuf, body: &str| {
            std::fs::write(&path, body).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        };

        // Case 1: herdr-core unreachable -> surface real stderr instead of generic guess
        let failing_hc = make_exec(
            bin_dir.join("hc-fail"),
            r#"#!/bin/sh
echo '{"error":{"message":"daemon socket refused"}}' >&2
exit 1
"#,
        );
        let env_down = ResolvedEnv {
            path: "/usr/bin:/bin".into(),
            ledger_home: tmp.path().to_path_buf(),
            hc_path: Some(failing_hc),
            ..Default::default()
        };
        match diagnose_local_quick_spawn_failure(
            &env_down,
            &QuickExecAction::Start { kind_hint: None },
        )
        .await
        {
            QuickSpawnDiagnosis::DiagnosticMessage(msg) => {
                assert!(msg.contains("daemon socket refused"), "got: {msg}");
                assert!(!msg.contains("is herdr-core running?"), "got: {msg}");
            }
            QuickSpawnDiagnosis::HealedLiveTerminal(_) => panic!("expected diagnostic message"),
        }

        // Case 2: herdr-core IS reachable, but requested agent binary (`codex`) is missing on PATH
        let ok_hc = make_exec(
            bin_dir.join("hc-ok"),
            r#"#!/bin/sh
echo '{"terminals":[]}'
exit 0
"#,
        );
        let env_missing_cli = ResolvedEnv {
            path: "/usr/bin:/bin".into(),
            ledger_home: tmp.path().to_path_buf(),
            hc_path: Some(ok_hc),
            ..Default::default()
        };
        match diagnose_local_quick_spawn_failure(
            &env_missing_cli,
            &QuickExecAction::Start {
                kind_hint: Some("codex".into()),
            },
        )
        .await
        {
            QuickSpawnDiagnosis::DiagnosticMessage(msg) => {
                assert!(msg.contains("`codex`"), "got: {msg}");
                assert!(!msg.contains("is herdr-core running?"), "got: {msg}");
            }
            QuickSpawnDiagnosis::HealedLiveTerminal(_) => panic!("expected diagnostic message"),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reconcile_quick_sessions_in_state_restores_live_terminal_and_status() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let ledger = tmp.path().join("ledger");
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let qid = "q-20260101-syn3";
        let qdir = ledger.join("quick").join(qid);
        std::fs::create_dir_all(qdir.join("work")).unwrap();
        std::fs::write(
            qdir.join("session.json"),
            serde_json::to_string_pretty(&json!({
                "id": qid,
                "status": "idle",
                "machine": "",
                "terminal": "",
                "pane": "",
                "cwd": qdir.join("work").display().to_string(),
                "archived_at": null
            }))
            .unwrap(),
        )
        .unwrap();

        let hc_bin = bin_dir.join("hc");
        std::fs::write(
            &hc_bin,
            r#"#!/bin/sh
if [ "$1" = "ls" ]; then
  printf '{"terminals":[{"address":"t903","name":"quick-q-20260101-syn3","labels":{"quick":"q-20260101-syn3"},"cwd":"/tmp/synthetic","state":"live","status":{"state":"blocked","app":"agy","kind":"question"}}]}\n'
  exit 0
fi
exit 1
"#,
        )
        .unwrap();
        std::fs::set_permissions(&hc_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: format!("{}:/usr/bin:/bin", bin_dir.display()),
            ledger_home: ledger.clone(),
            hc_path: Some(hc_bin),
            ..Default::default()
        });

        let mut state = json!({
            "quick_sessions": [{
                "id": qid,
                "status": "idle",
                "machine": "",
                "terminal": "",
                "pane": "",
                "cwd": qdir.join("work").display().to_string(),
                "archived_at": null
            }]
        });

        reconcile_quick_sessions_in_state(&core, &mut state).await;
        assert_eq!(state["quick_sessions"][0]["terminal"], json!("t903"));
        assert_eq!(state["quick_sessions"][0]["pane"], json!("hc:t903"));
        assert_eq!(state["quick_sessions"][0]["status"], json!("blocked"));
    }

    #[cfg(unix)]
    #[test]
    fn heal_local_quick_session_waits_for_session_lock_and_preserves_concurrent_writes() {
        let tmp = tempfile::tempdir().unwrap();
        let ledger = tmp.path();
        let qid = "q-20260101-lk1";
        let qdir = ledger.join("quick").join(qid);
        std::fs::create_dir_all(qdir.join("work")).unwrap();
        let session_path = qdir.join("session.json");
        let lock_path = qdir.join("session.lock");

        std::fs::write(
            &session_path,
            serde_json::to_string_pretty(&json!({
                "id": qid,
                "title": "Initial synthetic title",
                "status": "idle",
                "kind": "agy",
                "machine": "",
                "terminal": "",
                "pane": "",
                "turn_count": 1,
                "cwd": qdir.join("work").display().to_string(),
                "archived_at": null
            }))
            .unwrap(),
        )
        .unwrap();

        // Hold exclusive flock on session.lock (simulating pmlib change_session)
        let holder = SessionLockGuard::acquire(&lock_path, Duration::from_secs(2)).unwrap();

        let ledger_bg = ledger.to_path_buf();
        let terms_bg = vec![make_terminal(
            "t910",
            Some("quick-q-20260101-lk1"),
            &[("quick", qid), ("dudu.role", "quick")],
            "live",
            Some("working"),
            None,
        )];
        let started = Instant::now();
        let handle = std::thread::spawn(move || {
            let res = heal_local_quick_session_terminal(&ledger_bg, qid, &terms_bg);
            (res, started.elapsed())
        });

        // While lock is held, sleep briefly and write new fields to session.json
        std::thread::sleep(Duration::from_millis(90));
        std::fs::write(
            &session_path,
            serde_json::to_string_pretty(&json!({
                "id": qid,
                "title": "Concurrent pmlib update",
                "status": "idle",
                "kind": "agy",
                "machine": "",
                "terminal": "",
                "pane": "",
                "turn_count": 4,
                "agent_session": { "kind": "agy", "id": "sess-syn-42" },
                "cwd": qdir.join("work").display().to_string(),
                "archived_at": null
            }))
            .unwrap(),
        )
        .unwrap();
        drop(holder);

        let (healed, elapsed) = handle.join().unwrap();
        assert!(
            elapsed >= Duration::from_millis(80),
            "heal should have waited for session.lock, elapsed={elapsed:?}"
        );
        assert_eq!(healed.expect("should heal after lock release").address, "t910");

        let final_doc: Value =
            serde_json::from_str(&std::fs::read_to_string(&session_path).unwrap()).unwrap();
        assert_eq!(final_doc["terminal"], json!("t910"));
        assert_eq!(final_doc["pane"], json!("hc:t910"));
        assert_eq!(final_doc["status"], json!("working"));
        // Concurrent fields written under session.lock MUST be preserved
        assert_eq!(final_doc["title"], json!("Concurrent pmlib update"));
        assert_eq!(final_doc["turn_count"], json!(4));
        assert_eq!(final_doc["agent_session"]["id"], json!("sess-syn-42"));
    }

    #[cfg(unix)]
    #[test]
    fn heal_local_quick_session_interoperates_with_python_flock_and_respects_timeout() {
        let tmp = tempfile::tempdir().unwrap();
        let ledger = tmp.path();
        let qid = "q-20260101-lk2";
        let qdir = ledger.join("quick").join(qid);
        std::fs::create_dir_all(qdir.join("work")).unwrap();
        let session_path = qdir.join("session.json");
        let lock_path = qdir.join("session.lock");

        std::fs::write(
            &session_path,
            serde_json::to_string_pretty(&json!({
                "id": qid,
                "status": "idle",
                "machine": "",
                "terminal": "",
                "pane": "",
                "cwd": qdir.join("work").display().to_string(),
                "archived_at": null
            }))
            .unwrap(),
        )
        .unwrap();

        // Case 1: Lock timeout returns None without clobbering session.json
        let holder = SessionLockGuard::acquire(&lock_path, Duration::from_secs(2)).unwrap();
        let terms = vec![make_terminal(
            "t911",
            Some("quick-q-20260101-lk2"),
            &[("quick", qid)],
            "live",
            Some("working"),
            None,
        )];
        let timed_out = heal_local_quick_session_terminal_with_timeout(
            ledger,
            qid,
            &terms,
            Duration::from_millis(40),
        );
        assert!(timed_out.is_none());
        let untouched: Value =
            serde_json::from_str(&std::fs::read_to_string(&session_path).unwrap()).unwrap();
        assert_eq!(untouched["terminal"], json!(""));
        drop(holder);

        // Case 2: Cross-process Python fcntl.flock archives session before unlocking -> Rust sees archived and skips
        let ready_flag = tmp.path().join("py-locked.flag");
        let mut py_child = std::process::Command::new("/usr/bin/python3")
            .args([
                "-c",
                r#"
import fcntl, json, sys, time
lock_p, sess_p, flag_p = sys.argv[1], sys.argv[2], sys.argv[3]
with open(lock_p, "a+") as lf:
    fcntl.flock(lf, fcntl.LOCK_EX)
    with open(flag_p, "w") as ff:
        ff.write("locked")
    time.sleep(0.12)
    with open(sess_p, "w") as sf:
        json.dump({"id": "q-20260101-lk2", "status": "archived", "archived_at": "2026-01-01 00:00:00", "terminal": "", "pane": ""}, sf)
    fcntl.flock(lf, fcntl.LOCK_UN)
"#,
                &lock_path.display().to_string(),
                &session_path.display().to_string(),
                &ready_flag.display().to_string(),
            ])
            .spawn()
            .unwrap();

        let wait_flag_deadline = Instant::now() + Duration::from_secs(3);
        while !ready_flag.is_file() && Instant::now() < wait_flag_deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(ready_flag.is_file(), "python helper should acquire flock");

        let after_py = heal_local_quick_session_terminal(ledger, qid, &terms);
        let status = py_child.wait().unwrap();
        assert!(status.success());
        assert!(after_py.is_none(), "must not overwrite session archived under python flock");

        let final_doc: Value =
            serde_json::from_str(&std::fs::read_to_string(&session_path).unwrap()).unwrap();
        assert_eq!(final_doc["status"], json!("archived"));
        assert_eq!(final_doc["terminal"], json!(""));
    }

    #[test]
    fn cross_platform_session_lock_and_atomic_replace_retry_work_reliably() {
        let tmp = tempfile::tempdir().unwrap();
        let lock_path = tmp.path().join("session.lock");
        let target = tmp.path().join("session.json");

        // 1. Cross-platform File::try_lock blocks concurrent acquisition and respects timeout
        let guard = SessionLockGuard::acquire(&lock_path, Duration::from_secs(1)).unwrap();
        let err = SessionLockGuard::acquire(&lock_path, Duration::from_millis(35))
            .err()
            .expect("second lock acquisition while held must time out");
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        drop(guard);

        // Once released, re-acquisition succeeds immediately
        let _reacquired = SessionLockGuard::acquire(&lock_path, Duration::from_secs(1)).unwrap();

        // 2. write_json_atomic cleanly replaces an existing session.json with no leftover .tmp files
        let mut first = Map::new();
        first.insert("id".to_string(), json!("q-20260101-win1"));
        first.insert("turn_count".to_string(), json!(1));
        write_json_atomic(&target, &first).unwrap();

        let mut second = Map::new();
        second.insert("id".to_string(), json!("q-20260101-win1"));
        second.insert("turn_count".to_string(), json!(2));
        write_json_atomic(&target, &second).unwrap();

        let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&target).unwrap()).unwrap();
        assert_eq!(parsed["turn_count"], json!(2));
        let leftover_tmp = std::fs::read_dir(tmp.path())
            .unwrap()
            .filter_map(Result::ok)
            .any(|e| e.file_name().to_string_lossy().ends_with(".tmp"));
        assert!(!leftover_tmp, "no .tmp files should remain after atomic replace");

        // 3. replace_file_with_retry retries transient PermissionDenied (Windows sharing violation)
        let tmp_file = tmp.path().join("src.tmp");
        let dst_file = tmp.path().join("dst.json");
        std::fs::write(&tmp_file, b"new").unwrap();
        std::fs::write(&dst_file, b"old").unwrap();
        let mut attempts = 0usize;
        replace_file_with_retry(&tmp_file, &dst_file, 4, Duration::from_millis(1), |s, d| {
            attempts += 1;
            if attempts < 3 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "simulated sharing violation",
                ));
            }
            std::fs::rename(s, d)
        })
        .unwrap();
        assert_eq!(attempts, 3);
        assert_eq!(std::fs::read(&dst_file).unwrap(), b"new");
    }

    #[test]
    fn resolve_quick_sandbox_dir_validates_id_and_creates_work_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let ledger = tmp.path();
        let qid = "q-20260101-sbx1";
        let qdir = ledger.join("quick").join(qid);
        std::fs::create_dir_all(&qdir).unwrap();
        std::fs::write(
            qdir.join("session.json"),
            json!({ "id": qid, "status": "idle" }).to_string(),
        )
        .unwrap();

        // Missing work/ is created automatically for a valid session
        let resolved = resolve_quick_sandbox_dir(ledger, qid).unwrap();
        assert!(resolved.is_dir());
        assert!(resolved.ends_with("work"));

        // Invalid IDs and nonexistent sessions are rejected
        assert!(resolve_quick_sandbox_dir(ledger, "../escape").is_err());
        assert!(resolve_quick_sandbox_dir(ledger, "q-20260101-nope").is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn enrich_quick_session_turns_extracts_live_screen_question_and_rejects_permission_dialog() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let ledger = tmp.path().join("ledger");
        let hc_dir = tmp.path().join("hc-bin");
        std::fs::create_dir_all(&ledger).unwrap();
        std::fs::create_dir_all(&hc_dir).unwrap();

        let make_exec = |path: PathBuf, body: &str| {
            std::fs::write(&path, body).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        };

        let hc_bin = make_exec(
            hc_dir.join("hc"),
            r#"#!/bin/sh
if [ "$1" = "ls" ]; then
  printf '{"terminals":[{"address":"t810","name":"quick-q-20260101-scr1","labels":{"quick":"q-20260101-scr1","dudu.role":"quick"},"cwd":"/tmp/synth","state":"live","status":{"state":"blocked","app":"antigravity","kind":"question"}},{"address":"t811","name":"quick-q-20260101-perm","labels":{"quick":"q-20260101-perm","dudu.role":"quick"},"cwd":"/tmp/synth2","state":"live","status":{"state":"blocked","app":"claude","kind":"permission"}},{"address":"t812","name":"quick-q-20260101-multi","labels":{"quick":"q-20260101-multi","dudu.role":"quick"},"cwd":"/tmp/synth3","state":"live","status":{"state":"blocked","app":"claude","kind":"question"}}]}\n'
  exit 0
fi
if [ "$1" = "read" ]; then
  case "$*" in
    *t810*)
      printf '{"text":"Question 1/1: Select synthetic target:\\n\\n> 1. (Recommended) target-alpha\\n  2. target-beta\\n  3. Write-in...\\n\\n  ↑/↓ Navigate · enter Select · esc Skip\\n","complete":true,"how":"screen"}\n'
      exit 0
      ;;
    *t811*)
      printf '{"text":"Permission required\\nDo you want to run this command?\\n> 1. Allow once\\n  2. Deny\\n","complete":true,"how":"screen"}\n'
      exit 0
      ;;
    *t812*)
      printf '{"text":"Pick modules:\\n\\n❯ 1. [ ] Mod A\\n  2. [ ] Mod B\\n  3. Type something.\\n\\nSpace to toggle · Enter to confirm\\n","complete":true,"how":"screen"}\n'
      exit 0
      ;;
  esac
fi
exit 1
"#,
        );

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: "/usr/bin:/bin".to_string(),
            pm_home_env: Some(ledger.display().to_string()),
            ledger_home: ledger.clone(),
            hc_path: Some(hc_bin),
            ..Default::default()
        });

        // Case 1: Transcript has no question yet, live terminal is blocked(question) -> extracted from screen
        let mut screen_payload = json!({
            "kind": "agy",
            "items": [{"type": "user", "text": "Help pick a target"}],
            "prompts_pending": [{"msg_id": "m1", "text": "1"}]
        });
        enrich_quick_session_turns_response(&core, "q-20260101-scr1", None, &mut screen_payload)
            .await;
        assert_eq!(screen_payload["pending_question"]["tool"], json!("ask_question"));
        assert_eq!(screen_payload["pending_question"]["source"], json!("screen"));
        assert_eq!(
            screen_payload["pending_question"]["input"]["questions"][0]["options"][0]["label"],
            json!("target-alpha")
        );
        assert_eq!(
            screen_payload["pending_question"]["input"]["questions"][0]["options"][0]["recommended"],
            json!(true)
        );

        // Case 2: Live terminal is blocked(permission) -> MUST NOT populate pending_question
        let mut perm_payload = json!({
            "kind": "claude",
            "items": [{"type": "user", "text": "Run check"}]
        });
        enrich_quick_session_turns_response(&core, "q-20260101-perm", None, &mut perm_payload)
            .await;
        assert!(perm_payload.get("pending_question").is_none());

        // Case 3: Modern pmlib returns transcript pending_question without multiSelect, live screen shows [ ] -> propagates multiSelect: true
        let mut multi_payload = json!({
            "kind": "claude",
            "server_now_ms": 1_796_000_000_000i64,
            "items": [{
                "type": "tool",
                "id": "call-m1",
                "name": "AskUserQuestion",
                "output": "",
                "questions": [{
                    "header": "Modules",
                    "question": "Pick modules:",
                    "options": [{"label": "Mod A"}, {"label": "Mod B"}]
                }]
            }],
            "pending_question": {
                "tool": "AskUserQuestion",
                "source": "transcript",
                "input": {
                    "questions": [{
                        "header": "Modules",
                        "question": "Pick modules:",
                        "options": [{"label": "Mod A"}, {"label": "Mod B"}]
                    }]
                }
            }
        });
        enrich_quick_session_turns_response(&core, "q-20260101-multi", None, &mut multi_payload)
            .await;
        assert_eq!(
            multi_payload["pending_question"]["input"]["questions"][0]["multiSelect"],
            json!(true)
        );
        assert_eq!(multi_payload["pending_question"]["source"], json!("transcript"));

        // Case 4: Legacy pmlib (no pending_question in payload) degrades to live-screen extraction with multiSelect
        let mut legacy_payload = json!({
            "kind": "claude",
            "items": [{
                "type": "tool",
                "id": "call-m1",
                "name": "AskUserQuestion",
                "output": "",
                "questions": [{
                    "header": "Modules",
                    "question": "Pick modules:",
                    "options": [{"label": "Mod A"}, {"label": "Mod B"}]
                }]
            }]
        });
        enrich_quick_session_turns_response(&core, "q-20260101-multi", None, &mut legacy_payload)
            .await;
        assert_eq!(legacy_payload["pending_question"]["source"], json!("screen"));
        assert_eq!(
            legacy_payload["pending_question"]["input"]["questions"][0]["multiSelect"],
            json!(true)
        );
    }

    #[test]
    fn prune_stale_prompts_pending_handles_dead_idle_superseded_and_inflight_states() {
        let now_ms: i64 = 1_796_000_100_000;

        // 1. Dead/exited terminal: clears even a very recent prompt
        let mut dead_doc = json!({
            "items": [{"type": "user", "text": "hello", "at_ms": now_ms - 20_000}],
            "prompts_pending": [{"msg_id": "m-fresh", "text": "follow-up", "ts_ms": now_ms - 2_000}]
        });
        prune_stale_prompts_pending(
            dead_doc.as_object_mut().unwrap(),
            QuickTerminalLiveness::Dead,
            now_ms,
        );
        assert_eq!(dead_doc["prompts_pending"], json!([]));

        // 2. Live idle terminal: drops stale (>15s), drops untimestamped, keeps fresh (<15s) without later reply
        let mut idle_mixed = json!({
            "items": [
                {"type": "user", "text": "Initial task", "at_ms": now_ms - 60_000},
                {"type": "text", "text": "Initial reply", "at_ms": now_ms - 55_000}
            ],
            "prompts_pending": [
                {"msg_id": "m-stale", "text": "1", "ts_ms": now_ms - 40_000},
                {"msg_id": "m-exact-expiry", "text": "old", "ts_ms": now_ms - QUICK_IDLE_PENDING_GRACE_MS},
                {"msg_id": "m-notime", "text": "legacy"},
                {"msg_id": "m-fresh", "text": "next step", "ts_ms": now_ms - 3_000}
            ]
        });
        prune_stale_prompts_pending(
            idle_mixed.as_object_mut().unwrap(),
            QuickTerminalLiveness::Live { state: "idle" },
            now_ms,
        );
        assert_eq!(
            idle_mixed["prompts_pending"],
            json!([{"msg_id": "m-fresh", "text": "next step", "ts_ms": now_ms - 3_000}])
        );

        // 3. Live idle/done terminal: even a fresh (<15s) prompt is dropped if a later transcript turn exists
        let mut idle_superseded = json!({
            "items": [
                {"type": "user", "text": "Question turn", "at_ms": now_ms - 10_000},
                {"type": "text", "text": "Already answered after swallowed prompt", "at_ms": now_ms - 2_000}
            ],
            "prompts_pending": [
                {"msg_id": "m-swallowed", "text": "1", "ts_ms": now_ms - 5_000}
            ]
        });
        prune_stale_prompts_pending(
            idle_superseded.as_object_mut().unwrap(),
            QuickTerminalLiveness::Live { state: "done" },
            now_ms,
        );
        assert_eq!(idle_superseded["prompts_pending"], json!([]));

        // 4. Live working / blocked terminal: preserves pending prompts for active in-flight delivery
        let mut working_doc = json!({
            "items": [{"type": "user", "text": "Long run", "at_ms": now_ms - 90_000}],
            "prompts_pending": [{"msg_id": "m-busy", "text": "queued follow-up", "ts_ms": now_ms - 30_000}]
        });
        prune_stale_prompts_pending(
            working_doc.as_object_mut().unwrap(),
            QuickTerminalLiveness::Live { state: "working" },
            now_ms,
        );
        assert_eq!(
            working_doc["prompts_pending"].as_array().unwrap().len(),
            1
        );

        // 5. Live error terminal: clears prompts_pending
        let mut err_doc = json!({
            "items": [],
            "prompts_pending": [{"msg_id": "m-err", "text": "retry", "ts_ms": now_ms - 1_000}]
        });
        prune_stale_prompts_pending(
            err_doc.as_object_mut().unwrap(),
            QuickTerminalLiveness::Live { state: "error" },
            now_ms,
        );
        assert_eq!(err_doc["prompts_pending"], json!([]));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn enrich_quick_session_turns_prunes_stale_pending_on_exited_and_idle_terminals() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let ledger = tmp.path().join("ledger");
        let hc_dir = tmp.path().join("hc-bin");
        std::fs::create_dir_all(&ledger).unwrap();
        std::fs::create_dir_all(&hc_dir).unwrap();

        let hc_bin = hc_dir.join("hc");
        std::fs::write(
            &hc_bin,
            r#"#!/bin/sh
if [ "$1" = "ls" ]; then
  printf '{"terminals":[{"address":"t820","name":"quick-q-20260101-idle","labels":{"quick":"q-20260101-idle","dudu.role":"quick"},"cwd":"/tmp/synth-idle","state":"live","status":{"state":"idle","app":"agy"}},{"address":"t821","name":"quick-q-20260101-work","labels":{"quick":"q-20260101-work","dudu.role":"quick"},"cwd":"/tmp/synth-work","state":"live","status":{"state":"working","app":"agy"}}]}\n'
  exit 0
fi
exit 1
"#,
        )
        .unwrap();
        std::fs::set_permissions(&hc_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: "/usr/bin:/bin".to_string(),
            pm_home_env: Some(ledger.display().to_string()),
            ledger_home: ledger.clone(),
            hc_path: Some(hc_bin),
            ..Default::default()
        });

        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;

        // Case A: Terminal exited (not in hc ls) -> prompts_pending cleared
        let mut dead_payload = json!({
            "kind": "agy",
            "items": [{"type": "user", "text": "hello", "at_ms": now_ms - 10_000}],
            "prompts_pending": [{"msg_id": "m-dead", "text": "1", "ts_ms": now_ms - 2_000}]
        });
        enrich_quick_session_turns_response(&core, "q-20260101-dead", None, &mut dead_payload)
            .await;
        assert_eq!(dead_payload["prompts_pending"], json!([]));

        // Case B: Live idle terminal with stale + fresh prompt -> stale dropped, fresh kept
        let mut idle_payload = json!({
            "kind": "agy",
            "items": [
                {"type": "user", "text": "first", "at_ms": now_ms - 120_000},
                {"type": "text", "text": "done", "at_ms": now_ms - 110_000}
            ],
            "prompts_pending": [
                {"msg_id": "m-stale", "text": "1", "ts_ms": now_ms - 60_000},
                {"msg_id": "m-fresh", "text": "check", "ts_ms": now_ms - 2_000}
            ]
        });
        enrich_quick_session_turns_response(&core, "q-20260101-idle", None, &mut idle_payload)
            .await;
        assert_eq!(
            idle_payload["prompts_pending"],
            json!([{"msg_id": "m-fresh", "text": "check", "ts_ms": now_ms - 2_000}])
        );

        // Case C: Live working terminal -> prompts_pending preserved even after 60s
        let mut work_payload = json!({
            "kind": "agy",
            "items": [{"type": "user", "text": "first", "at_ms": now_ms - 120_000}],
            "prompts_pending": [{"msg_id": "m-work", "text": "queued", "ts_ms": now_ms - 60_000}]
        });
        enrich_quick_session_turns_response(&core, "q-20260101-work", None, &mut work_payload)
            .await;
        assert_eq!(work_payload["prompts_pending"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn agent_binary_for_kind_normalizes_command_flags_and_paths_fail_closed() {
        assert_eq!(
            agent_binary_for_kind("agy --flag --model synthetic-a"),
            Some("agy")
        );
        assert_eq!(
            agent_binary_for_kind("/usr/local/bin/agy --flag"),
            Some("agy")
        );
        assert_eq!(
            agent_binary_for_kind("claude --flag --model synthetic-b"),
            Some("claude")
        );
        assert_eq!(
            agent_binary_for_kind("C:\\Tools\\codex.exe --flag"),
            Some("codex")
        );
        assert_eq!(agent_binary_for_kind("/usr/bin/pi --flag"), Some("pi"));
        assert_eq!(agent_binary_for_kind("unknown-cli --model agy"), None);
        assert_eq!(agent_binary_for_kind("/bin/zsh -i"), None);
        assert_eq!(agent_binary_for_kind("/usr/local/bin/"), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stage_remote_quick_attachments_transfers_local_staged_files_only() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let ledger = tmp.path().join(".dudu");
        let staged_dir = ledger.join("tmp").join("attachments");
        let outside_dir = tmp.path().join("outside");
        std::fs::create_dir_all(&staged_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let staged_img = staged_dir.join("1796000000000-shot.png");
        let png_bytes = b"\x89PNG\r\n\x1a\nquick-remote-test";
        std::fs::write(&staged_img, png_bytes).unwrap();

        let outside_secret = outside_dir.join("notes.txt");
        std::fs::write(&outside_secret, b"do not upload").unwrap();

        let captured_args = tmp.path().join("hc_args.log");
        let captured_body = tmp.path().join("hc_stdin.bin");
        let hc_bin = tmp.path().join("hc");
        std::fs::write(
            &hc_bin,
            format!(
                r#"#!/bin/sh
printf '%s\n' "$*" >> "{args_log}"
cat > "{body_log}"
rel="$7"
printf '{{"bytes":25,"path":"/home/dev/%s"}}\n' "$rel"
"#,
                args_log = captured_args.display(),
                body_log = captured_body.display(),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&hc_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: "/usr/bin:/bin".to_string(),
            pm_home_env: Some(ledger.display().to_string()),
            ledger_home: ledger.clone(),
            hc_path: Some(hc_bin),
            ..Default::default()
        };

        // Valid staged local file + already-remote path succeed
        let argv = vec![
            "quick".to_string(),
            "start".to_string(),
            "--text=Check screenshot".to_string(),
            "--attachment".to_string(),
            staged_img.to_string_lossy().into_owned(),
            "--attachment=/home/dev/.local/state/herdr-core/default/files/t1/already-remote.png"
                .to_string(),
            "--json".to_string(),
        ];

        let rewritten = stage_remote_quick_attachments(&env, "dev", &argv)
            .await
            .expect("staged attachment should transfer cleanly");

        assert_eq!(
            rewritten[4],
            "/home/dev/.dudu/tmp/attachments/1796000000000-shot.png"
        );
        // Already-remote path stays untouched
        assert_eq!(
            rewritten[5],
            "--attachment=/home/dev/.local/state/herdr-core/default/files/t1/already-remote.png"
        );

        let logged = std::fs::read_to_string(&captured_args).unwrap();
        let lines: Vec<&str> = logged.lines().collect();
        assert_eq!(lines.len(), 1);
        assert_eq!(
            lines[0],
            "file write --json --on dev -- .dudu/tmp/attachments/1796000000000-shot.png"
        );
        assert_eq!(std::fs::read(&captured_body).unwrap(), png_bytes);

        // Non-staging local file MUST return explicit error instead of silently passing local path to remote
        let outside_argv = vec![
            "quick".to_string(),
            "start".to_string(),
            "--text=Check outside".to_string(),
            "--attachment".to_string(),
            outside_secret.to_string_lossy().into_owned(),
        ];
        let outside_err = stage_remote_quick_attachments(&env, "dev", &outside_argv)
            .await
            .unwrap_err();
        assert!(
            outside_err.contains("staging"),
            "expected explicit staging error, got: {outside_err}"
        );

        // Missing local staged file MUST return explicit error instead of silently passing broken local path
        let missing_staged = staged_dir.join("missing.png");
        let missing_argv = vec![
            "quick".to_string(),
            "send".to_string(),
            "q-20260101-test".to_string(),
            "--attachment".to_string(),
            missing_staged.to_string_lossy().into_owned(),
        ];
        let missing_err = stage_remote_quick_attachments(&env, "dev", &missing_argv)
            .await
            .unwrap_err();
        assert!(
            missing_err.contains("does not exist locally"),
            "expected explicit missing local error, got: {missing_err}"
        );

        // Verify neither rejected case triggered an upload
        assert_eq!(std::fs::read_to_string(&captured_args).unwrap().lines().count(), 1);
    }
}
