use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use rand::RngCore;
use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::mpsc;

use crate::hc_client::{hc_verify_workbench_shell_for_scope_core, qualify_hc_terminal};
use crate::host_core::HostCore;
use crate::pmlib_bridge::quick::resolve_quick_sandbox_dir;
use crate::shell_env::ResolvedEnv;
use crate::AppState;

const DEFAULT_COLS: u16 = 100;
const DEFAULT_ROWS: u16 = 30;
const DEFAULT_HISTORY: u32 = 1000;
const MAX_HISTORY: u32 = 5000;

#[derive(Debug, Clone)]
pub enum PtyOutputEvent {
    Data(Vec<u8>),
    Exit(Option<i32>),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchPtyOpenResult {
    pub session_id: String,
    pub terminal: String,
    pub cols: u16,
    pub rows: u16,
}

struct PtySessionHandle {
    target: String,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
}

#[derive(Default)]
pub struct WorkbenchPtyManager {
    sessions: Mutex<HashMap<String, Arc<PtySessionHandle>>>,
}

pub fn clamp_pty_size(cols: Option<u16>, rows: Option<u16>) -> (u16, u16) {
    let c = cols.unwrap_or(DEFAULT_COLS).clamp(10, 500);
    let r = rows.unwrap_or(DEFAULT_ROWS).clamp(3, 200);
    (c, r)
}

fn generate_session_id() -> String {
    let mut bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(28);
    hex.push_str("pty-");
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

fn default_interactive_shell() -> String {
    #[cfg(windows)]
    {
        std::env::var("COMSPEC")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "cmd.exe".to_string())
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty() && std::path::Path::new(s.trim()).is_file())
            .unwrap_or_else(|| "/bin/sh".to_string())
    }
}

fn configure_pty_command_env(cmd: &mut CommandBuilder, env: &ResolvedEnv) {
    // Strip inherited HC_* env vars so nested tools never confuse self-attach with an agent pane.
    for (k, _) in std::env::vars() {
        if k.starts_with("HC_") {
            cmd.env_remove(&k);
        }
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if std::env::var_os("LANG").is_none() {
        cmd.env("LANG", "en_US.UTF-8");
    }
    if !env.path.trim().is_empty() {
        cmd.env("PATH", &env.path);
    }
    if !env.home_dir.as_os_str().is_empty() {
        cmd.env("HOME", env.home_dir.to_string_lossy().as_ref());
    }
}

impl WorkbenchPtyManager {
    pub fn new() -> Self {
        Self::default()
    }

    fn spawn_pty_command(
        self: &Arc<Self>,
        target: String,
        cmd: CommandBuilder,
        cols: Option<u16>,
        rows: Option<u16>,
    ) -> Result<(WorkbenchPtyOpenResult, mpsc::Receiver<PtyOutputEvent>), String> {
        let (clamped_cols, clamped_rows) = clamp_pty_size(cols, rows);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: clamped_rows,
                cols: clamped_cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("failed to allocate PTY: {e}"))?;

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("failed to spawn command in PTY: {e}"))?;
        // Drop slave immediately in parent so master receives EOF as soon as child exits.
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("failed to clone PTY reader: {e}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("failed to acquire PTY writer: {e}"))?;

        let session_id = generate_session_id();
        let handle = Arc::new(PtySessionHandle {
            target: target.clone(),
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            child: Mutex::new(child),
        });

        {
            let mut guard = self
                .sessions
                .lock()
                .map_err(|_| "workbench PTY session map poisoned".to_string())?;
            guard.insert(session_id.clone(), Arc::clone(&handle));
        }

        let (tx, rx) = mpsc::channel::<PtyOutputEvent>(256);
        let mgr_weak = Arc::downgrade(self);
        let sid_clone = session_id.clone();
        let handle_for_exit = Arc::clone(&handle);

        std::thread::Builder::new()
            .name(format!("wb-pty-{}", &sid_clone[..sid_clone.len().min(12)]))
            .spawn(move || {
                let mut buf = [0u8; 16384];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            if tx.blocking_send(PtyOutputEvent::Data(buf[..n].to_vec())).is_err() {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                let exit_code = handle_for_exit
                    .child
                    .lock()
                    .ok()
                    .and_then(|mut ch| ch.try_wait().ok().flatten().map(|s| s.exit_code() as i32));
                if let Some(mgr) = mgr_weak.upgrade() {
                    if let Ok(mut guard) = mgr.sessions.lock() {
                        guard.remove(&sid_clone);
                    }
                }
                let _ = tx.blocking_send(PtyOutputEvent::Exit(exit_code));
            })
            .map_err(|e| {
                self.close_session(&session_id);
                format!("failed to start PTY reader thread: {e}")
            })?;

        Ok((
            WorkbenchPtyOpenResult {
                session_id,
                terminal: target,
                cols: clamped_cols,
                rows: clamped_rows,
            },
            rx,
        ))
    }

    /// Opens a real OS PTY running `hc attach --history <n> <target>` after strictly verifying
    /// that `<target>` is a dedicated workbench shell owned by `project` (never a PM or worker terminal).
    pub async fn open_session(
        self: &Arc<Self>,
        core: &HostCore,
        terminal: String,
        machine: Option<String>,
        project: Option<String>,
        cols: Option<u16>,
        rows: Option<u16>,
        history: Option<u32>,
    ) -> Result<(WorkbenchPtyOpenResult, mpsc::Receiver<PtyOutputEvent>), String> {
        self.open_session_for_scope(core, terminal, machine, project, None, cols, rows, history)
            .await
    }

    /// Generalized workbench PTY opener supporting both project shells and Quick sandbox shells:
    /// - When `terminal` is non-empty: verifies `dudu_workbench_shell=1` + `project`/`quick_id`
    ///   ownership and attaches via `hc attach` in a real OS PTY (works for local and remote SSH).
    /// - When `terminal` is empty and `quick_id` is supplied (local host): opens a direct interactive
    ///   shell PTY rooted inside the validated Quick sandbox directory (`<ledger>/quick/<qid>/work`).
    #[allow(clippy::too_many_arguments)]
    pub async fn open_session_for_scope(
        self: &Arc<Self>,
        core: &HostCore,
        terminal: String,
        machine: Option<String>,
        project: Option<String>,
        quick_id: Option<String>,
        cols: Option<u16>,
        rows: Option<u16>,
        history: Option<u32>,
    ) -> Result<(WorkbenchPtyOpenResult, mpsc::Receiver<PtyOutputEvent>), String> {
        let clean_terminal = terminal.trim();
        let clean_machine = machine
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let clean_quick = quick_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        if clean_terminal.is_empty() {
            if let Some(qid) = clean_quick {
                if clean_machine.is_some() {
                    return Err(
                        "remote quick PTY requires spawning an hc workbench shell terminal first"
                            .to_string(),
                    );
                }
                return self.open_quick_sandbox_session(core, qid, cols, rows).await;
            }
            return Err("workbench_pty_open requires a non-empty terminal address".to_string());
        }

        let target = qualify_hc_terminal(clean_machine.as_deref(), clean_terminal);
        if target.is_empty() {
            return Err("workbench_pty_open requires a non-empty terminal address".to_string());
        }

        // Security invariant: strictly verify `dudu_workbench_shell=1` and project/quick ownership before attaching.
        hc_verify_workbench_shell_for_scope_core(core, target.clone(), project, clean_quick)
            .await?;

        let env = core.get_env().await;
        let hc_bin = env
            .hc_path
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| "hc".to_string());
        let clamped_history = history.unwrap_or(DEFAULT_HISTORY).min(MAX_HISTORY);

        let mut cmd = CommandBuilder::new(hc_bin);
        cmd.arg("attach");
        cmd.arg("--history");
        cmd.arg(clamped_history.to_string());
        cmd.arg(&target);
        configure_pty_command_env(&mut cmd, &env);

        self.spawn_pty_command(target, cmd, cols, rows)
    }

    /// Opens a direct interactive OS PTY shell rooted inside a local Quick session's validated
    /// sandbox directory (`<ledger>/quick/<qid>/work`).
    pub async fn open_quick_sandbox_session(
        self: &Arc<Self>,
        core: &HostCore,
        quick_id: String,
        cols: Option<u16>,
        rows: Option<u16>,
    ) -> Result<(WorkbenchPtyOpenResult, mpsc::Receiver<PtyOutputEvent>), String> {
        let env = core.get_env().await;
        let clean_qid = quick_id.trim().to_string();
        let sandbox_dir = resolve_quick_sandbox_dir(&env.ledger_home, &clean_qid)?;

        let shell = default_interactive_shell();
        let mut cmd = CommandBuilder::new(shell);
        cmd.cwd(&sandbox_dir);
        configure_pty_command_env(&mut cmd, &env);
        cmd.env("DUDU_QUICK_ID", &clean_qid);
        cmd.env("DUDU_QUICK_SANDBOX", sandbox_dir.to_string_lossy().as_ref());

        let target = format!("quick-sandbox:{clean_qid}");
        self.spawn_pty_command(target, cmd, cols, rows)
    }

    pub fn write(&self, session_id: &str, bytes: &[u8]) -> Result<(), String> {
        let handle = {
            let guard = self
                .sessions
                .lock()
                .map_err(|_| "workbench PTY session map poisoned".to_string())?;
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| "workbench PTY session not found".to_string())?
        };
        let mut writer = handle
            .writer
            .lock()
            .map_err(|_| "workbench PTY writer lock poisoned".to_string())?;
        writer
            .write_all(bytes)
            .map_err(|e| format!("failed to write to PTY: {e}"))?;
        let _ = writer.flush();
        Ok(())
    }

    pub fn resize(&self, session_id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let handle = {
            let guard = self
                .sessions
                .lock()
                .map_err(|_| "workbench PTY session map poisoned".to_string())?;
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| "workbench PTY session not found".to_string())?
        };
        let (c, r) = clamp_pty_size(Some(cols), Some(rows));
        let master = handle
            .master
            .lock()
            .map_err(|_| "workbench PTY master lock poisoned".to_string())?;
        master
            .resize(PtySize {
                rows: r,
                cols: c,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("failed to resize PTY: {e}"))
    }

    /// Detaches and terminates ONLY the `hc attach` viewer process, keeping the underlying
    /// `hc` workbench shell alive so switching tabs preserves state and scrollback.
    pub fn close_session(&self, session_id: &str) {
        let removed = self
            .sessions
            .lock()
            .ok()
            .and_then(|mut guard| guard.remove(session_id));
        if let Some(handle) = removed {
            if let Ok(mut ch) = handle.child.lock() {
                let _ = ch.kill();
                let _ = ch.try_wait();
            }
        }
    }

    pub fn close_sessions_for_target(&self, target: &str) {
        let matching: Vec<Arc<PtySessionHandle>> = {
            let Ok(mut guard) = self.sessions.lock() else {
                return;
            };
            let keys: Vec<String> = guard
                .iter()
                .filter(|(_, h)| h.target == target)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| guard.remove(&k)).collect()
        };
        for handle in matching {
            if let Ok(mut ch) = handle.child.lock() {
                let _ = ch.kill();
                let _ = ch.try_wait();
            }
        }
    }

    pub fn close_all(&self) {
        let all: Vec<Arc<PtySessionHandle>> = {
            let Ok(mut guard) = self.sessions.lock() else {
                return;
            };
            guard.drain().map(|(_, h)| h).collect()
        };
        for handle in all {
            if let Ok(mut ch) = handle.child.lock() {
                let _ = ch.kill();
                let _ = ch.try_wait();
            }
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn workbench_pty_open(
    terminal: Option<String>,
    machine: Option<String>,
    project: Option<String>,
    quick_id: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    history: Option<u32>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<WorkbenchPtyOpenResult, String> {
    let (info, mut rx) = state
        .core
        .workbench_pty
        .open_session_for_scope(
            &state.core,
            terminal.unwrap_or_default(),
            machine,
            project,
            quick_id,
            cols,
            rows,
            history,
        )
        .await?;

    let sid = info.session_id.clone();
    tokio::spawn(async move {
        while let Some(ev) = rx.recv().await {
            match ev {
                PtyOutputEvent::Data(bytes) => {
                    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                    let _ = app.emit(
                        "workbench-pty://data",
                        json!({
                            "sessionId": sid,
                            "dataBase64": b64,
                        }),
                    );
                }
                PtyOutputEvent::Exit(code) => {
                    let _ = app.emit(
                        "workbench-pty://exit",
                        json!({
                            "sessionId": sid,
                            "code": code,
                        }),
                    );
                    break;
                }
            }
        }
    });

    Ok(info)
}

#[tauri::command]
pub async fn workbench_pty_write(
    session_id: String,
    data_base64: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.trim())
        .map_err(|e| format!("invalid base64 payload: {e}"))?;
    let mgr = Arc::clone(&state.core.workbench_pty);
    tokio::task::spawn_blocking(move || mgr.write(&session_id, &bytes))
        .await
        .map_err(|e| format!("pty write task failed: {e}"))?
}

#[tauri::command]
pub async fn workbench_pty_resize(
    session_id: String,
    cols: u16,
    rows: u16,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let mgr = Arc::clone(&state.core.workbench_pty);
    tokio::task::spawn_blocking(move || mgr.resize(&session_id, cols, rows))
        .await
        .map_err(|e| format!("pty resize task failed: {e}"))?
}

#[tauri::command]
pub async fn workbench_pty_close(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let mgr = Arc::clone(&state.core.workbench_pty);
    let _ = tokio::task::spawn_blocking(move || mgr.close_session(&session_id)).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::ResolvedEnv;

    #[cfg(unix)]
    #[tokio::test]
    async fn test_workbench_pty_refuses_pm_and_streams_real_interactive_pty_with_resize() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let tmp = tempfile::tempdir().unwrap();
        let mock_hc = tmp.path().join("hc");

        // Mock `hc`:
        // - `get --json <target>` returns workbench shell metadata for `t91` and PM metadata for `t10`.
        // - `attach --history <n> <target>` runs a real interactive `/bin/sh` attached to the allocated PTY,
        //   echoing ANSI color and reporting real `stty size` before & after PTY resize!
        std::fs::write(
            &mock_hc,
            r#"#!/bin/sh
cmd="$1"
shift
case "$cmd" in
  get)
    target="$2"
    if [ "$target" = "t91" ]; then
      printf '{"address":"t91","argv":["sh"],"cwd":"/workspace/project-a","state":"live","created_ms":1000,"labels":{"dudu_workbench_shell":"1","dudu_project":"project-a"}}\n'
    elif [ "$target" = "t10" ]; then
      printf '{"address":"t10","argv":["claude"],"cwd":"/workspace/project-a","state":"live","created_ms":1000,"labels":{"pm":"project-a"}}\n'
    else
      printf '{"error":{"kind":"not_found"}}\n' >&2
      exit 1
    fi
    ;;
  attach)
    exec /bin/sh -i
    ;;
  *)
    exit 2
    ;;
esac
"#,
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

        // 1. Strictly refuses PM terminal and cross-project terminal
        let pm_err = core
            .workbench_pty
            .open_session(
                &core,
                "t10".to_string(),
                None,
                Some("project-a".to_string()),
                Some(90),
                Some(24),
                Some(200),
            )
            .await
            .unwrap_err();
        assert!(pm_err.starts_with("access denied:"), "unexpected err: {pm_err}");

        let cross_err = core
            .workbench_pty
            .open_session(
                &core,
                "t91".to_string(),
                None,
                Some("project-b".to_string()),
                Some(90),
                Some(24),
                Some(200),
            )
            .await
            .unwrap_err();
        assert!(
            cross_err.starts_with("access denied:"),
            "unexpected err: {cross_err}"
        );

        // 2. Opens a real PTY for verified workbench shell `t91`
        let (opened, mut rx) = core
            .workbench_pty
            .open_session(
                &core,
                "t91".to_string(),
                None,
                Some("project-a".to_string()),
                Some(92),
                Some(26),
                Some(200),
            )
            .await
            .unwrap();
        assert_eq!(opened.terminal, "t91");
        assert_eq!(opened.cols, 92);
        assert_eq!(opened.rows, 26);

        // Write ANSI command and check initial PTY dimensions
        core.workbench_pty
            .write(
                &opened.session_id,
                b"printf '\\033[32mSIZE1=%s\\033[0m\\n' \"$(stty size)\"\n",
            )
            .unwrap();

        let mut collected = String::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        while tokio::time::Instant::now() < deadline && !collected.contains("SIZE1=26 92") {
            if let Ok(Some(PtyOutputEvent::Data(bytes))) =
                tokio::time::timeout(Duration::from_millis(200), rx.recv()).await
            {
                collected.push_str(&String::from_utf8_lossy(&bytes));
            }
        }
        assert!(
            collected.contains("\x1b[32mSIZE1=26 92\x1b[0m"),
            "expected ANSI colored 26x92 size output, got: {:?}",
            collected
        );

        // 3. Resize PTY live to 132x38 and verify shell sees updated dimensions!
        core.workbench_pty
            .resize(&opened.session_id, 132, 38)
            .unwrap();
        core.workbench_pty
            .write(
                &opened.session_id,
                b"printf 'SIZE2=%s\\n' \"$(stty size)\"\n",
            )
            .unwrap();

        let deadline2 = tokio::time::Instant::now() + Duration::from_secs(4);
        while tokio::time::Instant::now() < deadline2 && !collected.contains("SIZE2=38 132") {
            if let Ok(Some(PtyOutputEvent::Data(bytes))) =
                tokio::time::timeout(Duration::from_millis(200), rx.recv()).await
            {
                collected.push_str(&String::from_utf8_lossy(&bytes));
            }
        }
        assert!(
            collected.contains("SIZE2=38 132"),
            "expected resized 38x132 size output, got: {:?}",
            collected
        );

        // 4. Clean close terminates PTY viewer session
        core.workbench_pty.close_session(&opened.session_id);
        assert!(core
            .workbench_pty
            .write(&opened.session_id, b"echo gone\n")
            .is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_quick_sandbox_pty_runs_in_quick_work_dir_and_enforces_quick_shell_isolation() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let tmp = tempfile::tempdir().unwrap();
        let ledger = tmp.path().join("ledger");
        let qid = "q-20260101-pty1";
        let qdir = ledger.join("quick").join(qid);
        let work_dir = qdir.join("work");
        std::fs::create_dir_all(&work_dir).unwrap();
        std::fs::write(
            qdir.join("session.json"),
            serde_json::json!({
                "id": qid,
                "status": "idle",
                "cwd": work_dir.to_string_lossy()
            })
            .to_string(),
        )
        .unwrap();

        let mock_hc = tmp.path().join("hc");
        std::fs::write(
            &mock_hc,
            format!(
                r#"#!/bin/sh
cmd="$1"
shift
case "$cmd" in
  get)
    target="$2"
    if [ "$target" = "t95" ]; then
      printf '{{"address":"t95","argv":["sh"],"cwd":"{cwd}","state":"live","created_ms":1000,"labels":{{"dudu_workbench_shell":"1","dudu_quick":"{qid}"}}}}\n'
    elif [ "$target" = "t96" ]; then
      printf '{{"address":"t96","argv":["claude"],"cwd":"{cwd}","state":"live","created_ms":1000,"labels":{{"quick":"{qid}","dudu_workbench_shell":"1"}}}}\n'
    else
      printf '{{"error":{{"kind":"not_found"}}}}\n' >&2
      exit 1
    fi
    ;;
  attach)
    exec /bin/sh -i
    ;;
  *)
    exit 2
    ;;
esac
"#,
                cwd = work_dir.display(),
                qid = qid
            ),
        )
        .unwrap();
        std::fs::set_permissions(&mock_hc, std::fs::Permissions::from_mode(0o755)).unwrap();

        let env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            ledger_home: ledger.clone(),
            path: "/usr/bin:/bin".to_string(),
            hc_path: Some(mock_hc),
            ..Default::default()
        };
        let core = HostCore::new_with_env(env);

        // 1. Direct Quick sandbox PTY starts inside `<ledger>/quick/<qid>/work` with real interactive stdin/stdout
        let (opened, mut rx) = core
            .workbench_pty
            .open_session_for_scope(
                &core,
                String::new(),
                None,
                None,
                Some(qid.to_string()),
                Some(88),
                Some(24),
                None,
            )
            .await
            .unwrap();
        assert_eq!(opened.terminal, format!("quick-sandbox:{qid}"));

        core.workbench_pty
            .write(
                &opened.session_id,
                b"printf 'QPTY_CWD=%s QPTY_ID=%s\\n' \"$(pwd)\" \"$DUDU_QUICK_ID\"\n",
            )
            .unwrap();

        let expected_cwd = work_dir.canonicalize().unwrap().display().to_string();
        let expected_marker = format!("QPTY_CWD={expected_cwd} QPTY_ID={qid}");
        let mut collected = String::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        while tokio::time::Instant::now() < deadline && !collected.contains(&expected_marker) {
            if let Ok(Some(PtyOutputEvent::Data(bytes))) =
                tokio::time::timeout(Duration::from_millis(200), rx.recv()).await
            {
                collected.push_str(&String::from_utf8_lossy(&bytes));
            }
        }
        assert!(
            collected.contains(&expected_marker),
            "expected quick sandbox cwd marker '{expected_marker}', got: {:?}",
            collected
        );
        core.workbench_pty.close_session(&opened.session_id);

        // 2. Quick agent terminal (labeled `quick=<qid>`) is strictly refused even if tagged
        let agent_err = core
            .workbench_pty
            .open_session_for_scope(
                &core,
                "t96".to_string(),
                None,
                None,
                Some(qid.to_string()),
                Some(80),
                Some(24),
                Some(100),
            )
            .await
            .unwrap_err();
        assert!(agent_err.starts_with("access denied:"), "got: {agent_err}");

        // 3. Cross-quick ownership check refuses another quick session ID on t95
        let cross_quick_err = core
            .workbench_pty
            .open_session_for_scope(
                &core,
                "t95".to_string(),
                None,
                None,
                Some("q-20260101-other".to_string()),
                Some(80),
                Some(24),
                Some(100),
            )
            .await
            .unwrap_err();
        assert!(
            cross_quick_err.starts_with("access denied:"),
            "got: {cross_quick_err}"
        );

        // 4. Matching quickId succeeds for verified Quick workbench shell `t95`
        let (hc_opened, _hc_rx) = core
            .workbench_pty
            .open_session_for_scope(
                &core,
                "t95".to_string(),
                None,
                None,
                Some(qid.to_string()),
                Some(80),
                Some(24),
                Some(100),
            )
            .await
            .unwrap();
        assert_eq!(hc_opened.terminal, "t95");
        core.workbench_pty.close_session(&hc_opened.session_id);
    }
}
