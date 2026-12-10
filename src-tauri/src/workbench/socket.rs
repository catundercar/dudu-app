use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::watch;

use crate::workbench::protocol::{
    decode_request_line, encode_json_line, encode_response_line, HostRole, PageSession, WppError,
    WppErrorCode, WppRequest, WppResponse, MAX_NDJSON_LINE_BYTES, MAX_SUBSCRIBER_NDJSON_LINE_BYTES,
    WPP_PROTOCOL_VERSION,
};
use crate::workbench::{FollowerSessionSyncOp, WorkbenchFramePayload, WorkbenchManager};

const PROBE_TIMEOUT: Duration = Duration::from_millis(350);
const CLIENT_IO_TIMEOUT: Duration = Duration::from_secs(5);
const FOLLOWER_RETRY_DELAY: Duration = Duration::from_millis(120);
const BIND_RACE_MAX_ATTEMPTS: usize = 4;

fn event_dedupe_key(val: &Value) -> Option<(String, String)> {
    let eid = val
        .get("eventId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let inst = val
        .get("instanceId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    Some((inst.to_string(), eid.to_string()))
}

/// Bounded dedupe window covering ONLY the overlap between initial pending replay and
/// live `EventBus` delivery. Live-only events are never inserted here, preventing
/// unbounded memory growth on long-lived GUI subscriptions.
pub(crate) struct ReplayDedupeWindow {
    keys: HashSet<(String, String)>,
}

impl ReplayDedupeWindow {
    pub(crate) fn new() -> Self {
        Self {
            keys: HashSet::new(),
        }
    }

    /// Records a replayed pending event key (strictly bounded by `MAX_PENDING_EVENTS`).
    pub(crate) fn record_replayed(&mut self, payload: &Value) {
        if let Some(k) = event_dedupe_key(payload) {
            self.keys.insert(k);
        }
    }

    /// Returns `true` and removes the key if a live `EventBus` event was already replayed
    /// during the subscribe handshake. Non-overlapping live events are never stored.
    pub(crate) fn should_skip_live(&mut self, payload: &Value) -> bool {
        event_dedupe_key(payload).is_some_and(|k| self.keys.remove(&k))
    }

    /// Evicts acknowledged keys from the replay overlap window.
    pub(crate) fn on_acked(&mut self, event_ids: &[String], instance_id: Option<&str>) {
        if self.keys.is_empty() {
            return;
        }
        let wanted_ids: HashSet<&str> = event_ids
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();
        if wanted_ids.is_empty() {
            return;
        }
        let wanted_inst = instance_id.map(str::trim).filter(|s| !s.is_empty());
        match wanted_inst {
            Some(inst) => {
                self.keys.retain(|(k_inst, k_eid)| {
                    !(k_inst == inst && wanted_ids.contains(k_eid.as_str()))
                });
            }
            None => {
                let mut counts: HashMap<String, usize> = HashMap::new();
                for (_k_inst, k_eid) in &self.keys {
                    if wanted_ids.contains(k_eid.as_str()) {
                        *counts.entry(k_eid.clone()).or_insert(0) += 1;
                    }
                }
                self.keys.retain(|(_k_inst, k_eid)| {
                    !(wanted_ids.contains(k_eid.as_str())
                        && counts.get(k_eid).copied().unwrap_or(0) == 1)
                });
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.keys.len()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SocketStartOutcome {
    BoundPrimary {
        path: PathBuf,
    },
    FollowingPeer {
        path: PathBuf,
        peer_role: Option<String>,
        peer_pid: Option<u64>,
    },
    UnsupportedPlatform,
}

#[cfg(unix)]
mod unix_impl {
    use super::*;
    use std::fs::{File, OpenOptions};
    use std::io::ErrorKind;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{UnixListener, UnixStream};
    use tokio::sync::broadcast::error::RecvError;

    use crate::event_bus::GatewayEvent;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    struct SocketInode {
        dev: u64,
        ino: u64,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum ProbeResult {
        LivePeer {
            role: Option<String>,
            pid: Option<u64>,
        },
        StaleSocket,
        BusyOrUnresponsive(String),
    }

    /// Exclusive advisory file lock (`flock`) serializing probe + stale cleanup + bind
    /// across concurrent GUI and daemon startups so two processes never race on `bind()`.
    struct FlockGuard {
        file: File,
    }

    impl Drop for FlockGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
            }
        }
    }

    fn lock_path_for(sock_path: &Path) -> PathBuf {
        let mut os = sock_path.as_os_str().to_os_string();
        os.push(".lock");
        PathBuf::from(os)
    }

    async fn acquire_socket_lock(sock_path: &Path) -> Result<FlockGuard, String> {
        let lock_path = lock_path_for(sock_path);
        tokio::task::spawn_blocking(move || {
            let file = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&lock_path)
                .map_err(|e| {
                    format!(
                        "failed opening workbench lock file '{}': {e}",
                        lock_path.display()
                    )
                })?;
            // Enforce 0600 via fd-based fchmod (`File::set_permissions`) instead of path-based chmod.
            file.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|e| {
                    format!(
                        "failed setting 0600 permissions on workbench lock fd '{}': {e}",
                        lock_path.display()
                    )
                })?;
            let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
            if rc != 0 {
                let err = std::io::Error::last_os_error();
                return Err(format!(
                    "failed acquiring flock on '{}': {err}",
                    lock_path.display()
                ));
            }
            Ok(FlockGuard { file })
        })
        .await
        .map_err(|e| format!("workbench lock task failed: {e}"))?
    }

    /// Non-blocking 0-byte `send()` probe on the write half to distinguish a genuine
    /// peer disconnect (`EPIPE` / `ECONNRESET`) from a write half-close (`shutdown(Write)`),
    /// where the client's read side is still open and able to receive events.
    fn is_write_side_broken(write_half: &tokio::net::unix::OwnedWriteHalf) -> bool {
        let fd = write_half.as_ref().as_raw_fd();
        #[cfg(target_os = "linux")]
        let flags = libc::MSG_DONTWAIT | libc::MSG_NOSIGNAL;
        #[cfg(not(target_os = "linux"))]
        let flags = libc::MSG_DONTWAIT;
        let rc = unsafe { libc::send(fd, std::ptr::null(), 0, flags) };
        if rc < 0 {
            let err = std::io::Error::last_os_error();
            return !matches!(err.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted);
        }
        false
    }

    fn parse_subscribe_ack_frame(line: &str) -> Option<(Vec<String>, Option<String>)> {
        let val = serde_json::from_str::<Value>(line.trim()).ok()?;
        let op = val.get("op").and_then(|v| v.as_str())?.trim();
        if !op.eq_ignore_ascii_case("ack") {
            return None;
        }
        let mut ids = Vec::new();
        let sources = [Some(&val), val.get("args")];
        for src in sources.into_iter().flatten() {
            for arr_key in ["event_ids", "eventIds"] {
                if let Some(arr) = src.get(arr_key).and_then(|v| v.as_array()) {
                    for item in arr {
                        if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                            ids.push(s.to_string());
                        }
                    }
                }
            }
            for single_key in ["event_id", "eventId"] {
                if let Some(s) = src
                    .get(single_key)
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    ids.push(s.to_string());
                }
            }
        }
        let instance_id = sources
            .into_iter()
            .flatten()
            .find_map(|src| {
                src.get("instanceId")
                    .or_else(|| src.get("instance_id"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            });
        Some((ids, instance_id))
    }

    fn is_subscribe_close_frame(line: &str) -> bool {
        let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
            return false;
        };
        val.get("op")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .is_some_and(|op| {
                op.eq_ignore_ascii_case("unsubscribe") || op.eq_ignore_ascii_case("close")
            })
    }

    fn read_inode(path: &Path) -> Option<SocketInode> {
        std::fs::symlink_metadata(path).ok().map(|m| SocketInode {
            dev: m.dev(),
            ino: m.ino(),
        })
    }

    fn cleanup_owned_socket(path: &Path, owned: SocketInode) {
        if read_inode(path) == Some(owned) {
            let _ = std::fs::remove_file(path);
        }
    }

    fn sessions_store_path_for(sock_path: &Path) -> PathBuf {
        sock_path.with_extension("sessions.json")
    }

    pub(crate) fn mirror_token_path_for(sock_path: &Path) -> PathBuf {
        sock_path.with_extension("mirror.token")
    }

    fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
        if a.is_empty() || a.len() != b.len() {
            return false;
        }
        let mut diff: u8 = 0;
        for (&x, &y) in a.iter().zip(b.iter()) {
            diff |= x ^ y;
        }
        diff == 0
    }

    fn generate_mirror_bridge_token() -> String {
        use rand::RngCore;
        let mut bytes = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut bytes);
        let mut hex = String::with_capacity(64);
        for b in bytes {
            hex.push_str(&format!("{:02x}", b));
        }
        hex
    }

    /// Atomically writes the primary owner's internal mirror bridge secret (`0600`, `O_NOFOLLOW`,
    /// unique temp file + fsync + rename) next to `workbench.sock`.
    fn write_mirror_token_0600(token_path: &Path, token: &str) -> Result<(), String> {
        use std::io::Write;
        let Some(parent) = token_path.parent() else {
            return Err("mirror token path has no parent directory".to_string());
        };
        ensure_parent_dir_0700(token_path)?;
        if let Ok(meta) = std::fs::symlink_metadata(token_path) {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return Err(format!(
                    "refusing to replace non-regular or symlink mirror token '{}'",
                    token_path.display()
                ));
            }
        }
        let mut rand_bytes = [0u8; 8];
        rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut rand_bytes);
        let tmp_name = format!(
            ".workbench-mirror-token-{}-{:016x}.tmp",
            std::process::id(),
            u64::from_le_bytes(rand_bytes)
        );
        let tmp_path = parent.join(tmp_name);
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&tmp_path)
            .map_err(|e| format!("failed creating temp mirror token file: {e}"))?;
        let write_res = file
            .set_permissions(std::fs::Permissions::from_mode(0o600))
            .and_then(|_| file.write_all(token.as_bytes()))
            .and_then(|_| file.sync_all());
        drop(file);
        if let Err(e) = write_res {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("failed writing mirror token file: {e}"));
        }
        if let Err(e) = std::fs::rename(&tmp_path, token_path) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("failed atomically placing mirror token file: {e}"));
        }
        Ok(())
    }

    /// Reads the internal mirror bridge secret strictly without following symlinks (`O_NOFOLLOW`).
    fn read_mirror_token_nofollow(token_path: &Path) -> Option<String> {
        use std::io::Read;
        let mut file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(token_path)
            .ok()?;
        let meta = file.metadata().ok()?;
        if !meta.file_type().is_file() || meta.len() > 256 {
            return None;
        }
        let mut buf = String::new();
        file.read_to_string(&mut buf).ok()?;
        let trimmed = buf.trim();
        if trimmed.len() >= 32 {
            Some(trimmed.to_string())
        } else {
            None
        }
    }

    fn cleanup_owned_mirror_token(sock_path: &Path, owned: SocketInode) {
        if read_inode(sock_path) == Some(owned) {
            let _ = std::fs::remove_file(mirror_token_path_for(sock_path));
        }
    }

    fn ensure_parent_dir_0700(sock_path: &Path) -> Result<(), String> {
        let Some(parent) = sock_path.parent() else {
            return Err("workbench socket path has no parent directory".to_string());
        };
        std::fs::create_dir_all(parent).map_err(|e| {
            format!(
                "failed creating socket parent dir '{}': {e}",
                parent.display()
            )
        })?;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700)).map_err(|e| {
            format!(
                "failed setting 0700 permissions on '{}': {e}",
                parent.display()
            )
        })?;
        Ok(())
    }

    /// Checks `sock_path` using `symlink_metadata` (never following symlinks):
    /// - `Ok(false)`: path does not exist
    /// - `Ok(true)`: path exists AND is a Unix domain socket
    /// - `Err(_)`: path exists and is NOT a Unix domain socket (e.g. regular file, symlink, dir)
    fn ensure_socket_or_missing(sock_path: &Path) -> Result<bool, String> {
        match std::fs::symlink_metadata(sock_path) {
            Ok(meta) => {
                if !meta.file_type().is_socket() {
                    return Err(format!(
                        "refusing to replace non-socket path '{}'",
                        sock_path.display()
                    ));
                }
                Ok(true)
            }
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
            Err(e) => Err(format!(
                "failed inspecting workbench socket path '{}': {e}",
                sock_path.display()
            )),
        }
    }

    /// Safely removes a confirmed stale Unix socket, re-checking `is_socket()` first.
    fn remove_stale_socket_only(sock_path: &Path) -> Result<(), String> {
        if ensure_socket_or_missing(sock_path)? {
            std::fs::remove_file(sock_path).map_err(|e| {
                format!(
                    "failed removing stale workbench socket '{}': {e}",
                    sock_path.display()
                )
            })?;
        }
        Ok(())
    }

    /// Cancel-safe bounded NDJSON line reader backed by a persistent byte buffer.
    ///
    /// Safe to use directly inside `tokio::select!`: if `next_line()` is cancelled while
    /// awaiting `read_half.read(...)`, any previously received partial line prefix remains
    /// intact in `self.buf` and is completed on the next poll without losing bytes.
    struct CancelSafeLineReader {
        read_half: tokio::net::unix::OwnedReadHalf,
        buf: Vec<u8>,
        max_bytes: usize,
    }

    impl CancelSafeLineReader {
        fn new(read_half: tokio::net::unix::OwnedReadHalf, max_bytes: usize) -> Self {
            Self {
                read_half,
                buf: Vec::with_capacity(512),
                max_bytes,
            }
        }

        fn set_max_bytes(&mut self, max_bytes: usize) {
            self.max_bytes = max_bytes;
        }

        async fn next_line(&mut self) -> std::io::Result<Option<String>> {
            let mut chunk = [0u8; 4096];
            loop {
                if let Some(pos) = self.buf.iter().position(|&b| b == b'\n') {
                    let take = pos + 1;
                    let line_bytes: Vec<u8> = self.buf.drain(..take).collect();
                    if line_bytes.len() > self.max_bytes {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            format!("line exceeds {} bytes", self.max_bytes),
                        ));
                    }
                    return String::from_utf8(line_bytes)
                        .map(Some)
                        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e));
                }

                if self.buf.len() > self.max_bytes {
                    self.buf.clear();
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        format!("line exceeds {} bytes", self.max_bytes),
                    ));
                }

                let n = self.read_half.read(&mut chunk).await?;
                if n == 0 {
                    if self.buf.is_empty() {
                        return Ok(None);
                    }
                    let tail = std::mem::take(&mut self.buf);
                    if tail.len() > self.max_bytes {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            format!("line exceeds {} bytes", self.max_bytes),
                        ));
                    }
                    return String::from_utf8(tail)
                        .map(Some)
                        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e));
                }
                self.buf.extend_from_slice(&chunk[..n]);
            }
        }
    }

    /// Probes an existing Unix domain socket without ever misclassifying a slow or
    /// busy live listener as stale. Only `ConnectionRefused` / `NotFound` during
    /// `connect()` yields `ProbeResult::StaleSocket`.
    async fn probe_existing_socket(sock_path: &Path) -> ProbeResult {
        let stream = match tokio::time::timeout(PROBE_TIMEOUT, UnixStream::connect(sock_path)).await
        {
            Ok(Ok(s)) => s,
            Ok(Err(e))
                if matches!(e.kind(), ErrorKind::ConnectionRefused | ErrorKind::NotFound) =>
            {
                return ProbeResult::StaleSocket;
            }
            Ok(Err(e)) => {
                return ProbeResult::BusyOrUnresponsive(format!("connect error: {e}"));
            }
            Err(_) => {
                return ProbeResult::BusyOrUnresponsive("connect timed out".to_string());
            }
        };

        // Connection succeeded => a live kernel listener exists on this socket.
        // Even if ping times out or errors, NEVER classify this socket as stale.
        let req = WppRequest {
            wpp: WPP_PROTOCOL_VERSION,
            id: "probe".to_string(),
            op: "ping".to_string(),
            session: None,
            args: json!({}),
            actor: None,
            deadline_ms: Some(300),
        };
        let Ok(mut payload) = serde_json::to_string(&req) else {
            return ProbeResult::BusyOrUnresponsive("failed encoding ping".to_string());
        };
        payload.push('\n');

        let (read_half, mut write_half) = stream.into_split();
        if tokio::time::timeout(PROBE_TIMEOUT, write_half.write_all(payload.as_bytes()))
            .await
            .map(|r| r.is_ok())
            .unwrap_or(false)
        {
            let mut reader = CancelSafeLineReader::new(read_half, MAX_NDJSON_LINE_BYTES);
            if let Ok(Ok(Some(line))) =
                tokio::time::timeout(PROBE_TIMEOUT, reader.next_line()).await
            {
                if let Ok(resp) = serde_json::from_str::<WppResponse>(line.trim()) {
                    if resp.ok {
                        let result = resp.result.unwrap_or(Value::Null);
                        let role = result
                            .get("role")
                            .and_then(|v| v.as_str())
                            .map(str::to_string);
                        let pid = result.get("pid").and_then(|v| v.as_u64());
                        return ProbeResult::LivePeer { role, pid };
                    }
                }
            }
        }

        ProbeResult::BusyOrUnresponsive(
            "connected to active listener but ping timed out or failed".to_string(),
        )
    }

    pub async fn send_wpp_request(
        sock_path: &Path,
        req: &WppRequest,
    ) -> Result<WppResponse, String> {
        let mut stream = tokio::time::timeout(CLIENT_IO_TIMEOUT, UnixStream::connect(sock_path))
            .await
            .map_err(|_| "timed out connecting to workbench socket".to_string())?
            .map_err(|e| format!("failed connecting to workbench socket: {e}"))?;

        let mut payload =
            serde_json::to_string(req).map_err(|e| format!("failed encoding WPP request: {e}"))?;
        payload.push('\n');

        tokio::time::timeout(CLIENT_IO_TIMEOUT, stream.write_all(payload.as_bytes()))
            .await
            .map_err(|_| "timed out writing to workbench socket".to_string())?
            .map_err(|e| format!("failed writing WPP request: {e}"))?;

        let (read_half, _write_half) = stream.into_split();
        let mut reader = CancelSafeLineReader::new(read_half, MAX_NDJSON_LINE_BYTES);
        let line = tokio::time::timeout(CLIENT_IO_TIMEOUT, reader.next_line())
            .await
            .map_err(|_| "timed out reading WPP response".to_string())?
            .map_err(|e| format!("failed reading WPP response: {e}"))?
            .ok_or_else(|| "workbench socket closed before response".to_string())?;

        serde_json::from_str::<WppResponse>(line.trim())
            .map_err(|e| format!("invalid WPP JSON response: {e}"))
    }

    async fn handle_client_connection(
        stream: UnixStream,
        manager: Arc<WorkbenchManager>,
        mirror_token: Arc<String>,
        mut shutdown_rx: watch::Receiver<bool>,
    ) {
        let (read_half, mut write_half) = stream.into_split();
        let mut reader = CancelSafeLineReader::new(read_half, MAX_NDJSON_LINE_BYTES);

        loop {
            let line_opt = tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                    continue;
                }
                res = reader.next_line() => {
                    match res {
                        Ok(Some(line)) => line,
                        Ok(None) => break,
                        Err(err) => {
                            let resp = WppResponse::err(
                                "",
                                WppError::new(
                                    WppErrorCode::InvalidRequest,
                                    format!("malformed NDJSON frame: {err}"),
                                ),
                            );
                            if let Ok(encoded) = encode_response_line(&resp) {
                                let _ = write_half.write_all(encoded.as_bytes()).await;
                            }
                            break;
                        }
                    }
                }
            };

            if line_opt.trim().is_empty() {
                continue;
            }

            let req = match decode_request_line(&line_opt) {
                Ok(r) => r,
                Err(err) => {
                    let resp = WppResponse::err("", err);
                    if let Ok(encoded) = encode_response_line(&resp) {
                        if write_half.write_all(encoded.as_bytes()).await.is_err() {
                            break;
                        }
                    }
                    continue;
                }
            };

            if req.op.eq_ignore_ascii_case("subscribe") {
                // Subscribe to EventBus BEFORE taking session/pending snapshot so no event is missed.
                let mut bus_rx = manager.event_bus().subscribe();
                let subscriber_role = req
                    .args
                    .get("role")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_ascii_lowercase());
                let is_gui_subscriber = subscriber_role.as_deref() == Some("gui");
                let is_daemon_subscriber = subscriber_role.as_deref() == Some("daemon");
                let declared_caps: HashSet<String> = req
                    .args
                    .get("capabilities")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|item| item.as_str())
                            .map(|s| s.trim().to_ascii_lowercase())
                            .filter(|s| !s.is_empty())
                            .collect()
                    })
                    .unwrap_or_default();
                let supports_l2 = is_gui_subscriber && declared_caps.contains("l2");
                let wants_mirror_internal = declared_caps.contains("mirror_internal");
                let provided_token = req
                    .args
                    .get("mirrorToken")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let mirror_token_valid = provided_token.is_some_and(|tok| {
                    constant_time_eq(tok.as_bytes(), mirror_token.as_bytes())
                });

                // Fail closed: any subscriber claiming internal mirror privileges (or supplying a
                // mirrorToken) MUST present the valid 0600 shared bridge secret.
                if (wants_mirror_internal || provided_token.is_some()) && !mirror_token_valid {
                    let denied = WppResponse::err(
                        req.id,
                        WppError::new(
                            WppErrorCode::PolicyDenied,
                            "invalid or missing internal mirror bridge token",
                        ),
                    );
                    if let Ok(encoded) = encode_response_line(&denied) {
                        let _ = write_half.write_all(encoded.as_bytes()).await;
                        let _ = write_half.flush().await;
                    }
                    return;
                }

                let trusted_gui_mirror =
                    is_gui_subscriber && wants_mirror_internal && mirror_token_valid;
                let trusted_daemon_mirror = is_daemon_subscriber
                    && wants_mirror_internal
                    && mirror_token_valid
                    && manager.host_role() == HostRole::Gui;
                if supports_l2 || trusted_gui_mirror {
                    reader.set_max_bytes(MAX_SUBSCRIBER_NDJSON_LINE_BYTES);
                }

                // Snapshot sessions & pending without deleting pending yet: events are removed
                // ONLY upon explicit WPP `ack` frames from the subscriber.
                let sessions = manager.list_sessions(None);
                let pending_events = if is_gui_subscriber {
                    manager.snapshot_pending_events()
                } else {
                    Vec::new()
                };

                let ack = WppResponse::ok(
                    req.id,
                    json!({
                        "subscribed": true,
                        "role": manager.host_role().as_str(),
                        "pid": std::process::id(),
                        "instanceId": manager.instance_id(),
                        "sessions": sessions,
                        "pendingCount": pending_events.len(),
                    }),
                );
                let Ok(ack_line) = encode_response_line(&ack) else {
                    break;
                };
                if write_half.write_all(ack_line.as_bytes()).await.is_err()
                    || write_half.flush().await.is_err()
                {
                    return;
                }

                // Register live GUI viewer guard and (ONLY when explicitly negotiated via
                // `capabilities: [..., "l2"]`) the remote Layer 2 RPC bridge.
                let _gui_guard = if is_gui_subscriber {
                    Some(manager.register_remote_gui_subscriber())
                } else {
                    None
                };
                let (mut l2_rx_opt, l2_inflight_opt, _l2_guard) = if supports_l2 {
                    match manager.register_remote_l2_bridge_with_auth(trusted_gui_mirror) {
                        Some((rx, inflight, guard)) => (Some(rx), Some(inflight), Some(guard)),
                        None => (None, None, None),
                    }
                } else {
                    (None, None, None)
                };
                // Trusted internal mirror bridge (Daemon primary -> GUI follower)
                let (mut mirror_rx_opt, mirror_inflight_opt, _mirror_guard) =
                    if trusted_gui_mirror {
                        let (rx, inflight, guard) = manager.register_remote_mirror_bridge();
                        (Some(rx), Some(inflight), Some(guard))
                    } else {
                        (None, None, None)
                    };
                // Outbound async replies (GUI primary -> Daemon follower mirror_frame_response)
                let (mirror_reply_tx, mut mirror_reply_rx) =
                    tokio::sync::mpsc::unbounded_channel::<String>();

                // Replay pending backlog without clearing from pending_events yet (explicit ack clears).
                // Track only replayed keys in `replay_dedupe` (bounded by MAX_PENDING_EVENTS) to skip
                // any overlap with `bus_rx` without retaining live events forever.
                let mut replay_dedupe = ReplayDedupeWindow::new();
                for pending_val in pending_events {
                    let frame = json!({
                        "wpp": WPP_PROTOCOL_VERSION,
                        "event": "workbench",
                        "payload": pending_val,
                    });
                    let Ok(encoded) = encode_json_line(&frame) else {
                        continue;
                    };
                    if write_half.write_all(encoded.as_bytes()).await.is_err()
                        || write_half.flush().await.is_err()
                    {
                        return;
                    }
                    replay_dedupe.record_replayed(&pending_val);
                }

                // Loop handling cancel-safe explicit `ack` frames, `l2_response` replies, `ack_error`
                // reporting, write half-close (`shutdown(Write)`), genuine disconnect,
                // live EventBus forwarding, and primary -> GUI follower Layer 2 RPC forwarding.
                let mut read_eof = false;
                let mut liveness_tick = tokio::time::interval(Duration::from_millis(25));
                liveness_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

                loop {
                    tokio::select! {
                        _ = shutdown_rx.changed() => {
                            if *shutdown_rx.borrow() {
                                return;
                            }
                        }
                        l2_env = async {
                            match l2_rx_opt.as_mut() {
                                Some(rx) => rx.recv().await,
                                None => std::future::pending().await,
                            }
                        } => {
                            if let Some(env) = l2_env {
                                let frame = json!({
                                    "wpp": WPP_PROTOCOL_VERSION,
                                    "event": "l2_request",
                                    "reqId": env.req_id,
                                    "request": env.request,
                                });
                                if let Ok(encoded) = encode_json_line(&frame) {
                                    if write_half.write_all(encoded.as_bytes()).await.is_err()
                                        || write_half.flush().await.is_err()
                                    {
                                        return;
                                    }
                                }
                            }
                        }
                        mirror_env = async {
                            match mirror_rx_opt.as_mut() {
                                Some(rx) => rx.recv().await,
                                None => std::future::pending().await,
                            }
                        } => {
                            if let Some(env) = mirror_env {
                                let frame = json!({
                                    "wpp": WPP_PROTOCOL_VERSION,
                                    "event": "mirror_frame_request",
                                    "reqId": env.req_id,
                                    "sessionId": env.session_id,
                                    "refresh": env.refresh,
                                    "includeSnapshot": env.include_snapshot,
                                });
                                if let Ok(encoded) = encode_json_line(&frame) {
                                    if write_half.write_all(encoded.as_bytes()).await.is_err()
                                        || write_half.flush().await.is_err()
                                    {
                                        return;
                                    }
                                }
                            }
                        }
                        Some(reply_line) = mirror_reply_rx.recv() => {
                            if write_half.write_all(reply_line.as_bytes()).await.is_err()
                                || write_half.flush().await.is_err()
                            {
                                return;
                            }
                        }
                        peer_read = reader.next_line(), if !read_eof => {
                            match peer_read {
                                Ok(Some(line)) => {
                                    if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
                                        let op_str = val.get("op").and_then(|v| v.as_str());
                                        // Explicitly reject privileged internal mirror/session ops
                                        // arriving on any unauthenticated subscriber stream.
                                        let is_privileged_mirror_op = matches!(
                                            op_str,
                                            Some(
                                                "mirror_frame_request"
                                                    | "mirror_frame_response"
                                                    | "ui_session_upsert"
                                                    | "ui_session_remove"
                                            )
                                        );
                                        if is_privileged_mirror_op {
                                            let allowed = match op_str {
                                                Some("mirror_frame_request") => trusted_daemon_mirror,
                                                Some(
                                                    "mirror_frame_response"
                                                        | "ui_session_upsert"
                                                        | "ui_session_remove",
                                                ) => trusted_gui_mirror,
                                                _ => false,
                                            };
                                            if !allowed {
                                                let err_frame = json!({
                                                    "wpp": WPP_PROTOCOL_VERSION,
                                                    "op": "mirror_error",
                                                    "error": {
                                                        "code": WppErrorCode::PolicyDenied,
                                                        "message": "unauthenticated internal mirror/session operation forbidden",
                                                    }
                                                });
                                                if let Ok(encoded) = encode_json_line(&err_frame) {
                                                    let _ = write_half.write_all(encoded.as_bytes()).await;
                                                    let _ = write_half.flush().await;
                                                }
                                                continue;
                                            }
                                        }
                                    }
                                    if trusted_daemon_mirror {
                                        if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
                                            if val.get("op").and_then(|v| v.as_str()) == Some("mirror_frame_request") {
                                                if let (Some(req_id), Some(sid)) = (
                                                    val.get("reqId").and_then(|v| v.as_str()).map(str::to_string),
                                                    val.get("sessionId").and_then(|v| v.as_str()).map(str::to_string),
                                                ) {
                                                    let refresh = val.get("refresh").and_then(|v| v.as_bool()).unwrap_or(true);
                                                    let include_snapshot = val.get("includeSnapshot").and_then(|v| v.as_bool()).unwrap_or(true);
                                                    let mgr_clone = manager.clone();
                                                    let tx_clone = mirror_reply_tx.clone();
                                                    tokio::spawn(async move {
                                                        let frame_msg = match mgr_clone
                                                            .capture_session_frame(&sid, refresh, include_snapshot)
                                                            .await
                                                        {
                                                            Ok(frame) => json!({
                                                                "wpp": WPP_PROTOCOL_VERSION,
                                                                "event": "mirror_frame_response",
                                                                "reqId": req_id,
                                                                "ok": true,
                                                                "frame": frame,
                                                            }),
                                                            Err(err) => json!({
                                                                "wpp": WPP_PROTOCOL_VERSION,
                                                                "event": "mirror_frame_response",
                                                                "reqId": req_id,
                                                                "ok": false,
                                                                "error": err,
                                                            }),
                                                        };
                                                        if let Ok(encoded) = encode_json_line(&frame_msg) {
                                                            let _ = tx_clone.send(encoded);
                                                        }
                                                    });
                                                }
                                                continue;
                                            }
                                        }
                                    }
                                    if is_gui_subscriber {
                                        if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
                                            let op_str = val.get("op").and_then(|v| v.as_str());
                                            if op_str == Some("mirror_frame_response") && trusted_gui_mirror {
                                                if let (Some(req_id), Some(inflight)) = (
                                                    val.get("reqId").and_then(|v| v.as_str()),
                                                    mirror_inflight_opt.as_ref(),
                                                ) {
                                                    let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                                                    let reply = if ok {
                                                        val.get("frame")
                                                            .cloned()
                                                            .and_then(|fv| serde_json::from_value::<WorkbenchFramePayload>(fv).ok())
                                                            .ok_or_else(|| WppError::new(
                                                                WppErrorCode::StorageError,
                                                                "GUI follower returned malformed mirror frame",
                                                            ))
                                                    } else {
                                                        let err = val
                                                            .get("error")
                                                            .cloned()
                                                            .and_then(|ev| serde_json::from_value::<WppError>(ev).ok())
                                                            .unwrap_or_else(|| WppError::new(
                                                                WppErrorCode::NoViewer,
                                                                "GUI follower mirror frame capture failed",
                                                            ));
                                                        Err(err)
                                                    };
                                                    if let Some(tx) = inflight.lock().ok().and_then(|mut m| m.remove(req_id)) {
                                                        let _ = tx.send(reply);
                                                    }
                                                }
                                                continue;
                                            }
                                            if op_str == Some("ui_session_upsert") && trusted_gui_mirror {
                                                if let Some(sess_val) = val.get("session").cloned() {
                                                    if let Ok(sess) = serde_json::from_value::<PageSession>(sess_val) {
                                                        manager.upsert_replicated_ui_session(sess);
                                                    }
                                                }
                                                continue;
                                            }
                                            if op_str == Some("ui_session_remove") && trusted_gui_mirror {
                                                if let Some(sid) = val.get("sessionId").and_then(|v| v.as_str()) {
                                                    manager.remove_replicated_ui_session(sid);
                                                }
                                                continue;
                                            }
                                            if op_str == Some("l2_response") {
                                                if let (Some(req_id), Some(resp_val), Some(inflight)) = (
                                                    val.get("reqId").and_then(|v| v.as_str()),
                                                    val.get("response").cloned(),
                                                    l2_inflight_opt.as_ref(),
                                                ) {
                                                    if let Ok(wpp_resp) = serde_json::from_value::<WppResponse>(resp_val) {
                                                        if let Some(tx) = inflight.lock().ok().and_then(|mut m| m.remove(req_id)) {
                                                            let _ = tx.send(wpp_resp);
                                                        }
                                                    }
                                                }
                                                continue;
                                            }
                                        }
                                        if let Some((ids, inst)) = parse_subscribe_ack_frame(&line) {
                                            match manager.ack_pending_event_ids(&ids, inst.as_deref()) {
                                                Ok(removed) => {
                                                    if removed > 0 && bus_rx.len() == 0 {
                                                        replay_dedupe.on_acked(&ids, inst.as_deref());
                                                    }
                                                }
                                                Err(err) => {
                                                    let err_frame = json!({
                                                        "wpp": WPP_PROTOCOL_VERSION,
                                                        "op": "ack_error",
                                                        "event_ids": ids,
                                                        "instanceId": inst,
                                                        "error": {
                                                            "code": WppErrorCode::StorageError,
                                                            "message": format!("failed persisting workbench ack: {err}"),
                                                        },
                                                    });
                                                    if let Ok(encoded) = encode_json_line(&err_frame) {
                                                        if write_half.write_all(encoded.as_bytes()).await.is_err()
                                                            || write_half.flush().await.is_err()
                                                        {
                                                            return;
                                                        }
                                                    }
                                                }
                                            }
                                            continue;
                                        }
                                    }
                                    if is_subscribe_close_frame(&line) {
                                        return;
                                    }
                                }
                                Ok(None) => {
                                    // Distinguish true full disconnect (write side EPIPE) from
                                    // write half-close (`shutdown(Write)` with read side still open).
                                    if is_write_side_broken(&write_half) {
                                        return;
                                    }
                                    read_eof = true;
                                }
                                Err(_) => return,
                            }
                        }
                        _ = liveness_tick.tick(), if read_eof => {
                            if is_write_side_broken(&write_half) {
                                return;
                            }
                        }
                        ev = bus_rx.recv() => {
                            match ev {
                                Ok((_seq, GatewayEvent::Workbench(val))) => {
                                    if replay_dedupe.should_skip_live(&val) {
                                        continue;
                                    }
                                    let frame = json!({
                                        "wpp": WPP_PROTOCOL_VERSION,
                                        "event": "workbench",
                                        "payload": val,
                                    });
                                    let Ok(encoded) = encode_json_line(&frame) else {
                                        continue;
                                    };
                                    if write_half.write_all(encoded.as_bytes()).await.is_err()
                                        || write_half.flush().await.is_err()
                                    {
                                        return;
                                    }
                                }
                                Ok(_) => continue,
                                Err(RecvError::Lagged(_)) => continue,
                                Err(RecvError::Closed) => return,
                            }
                        }
                    }
                }
            }

            let resp = manager.handle_request_async(req).await;
            if let Ok(encoded) = encode_response_line(&resp) {
                if write_half.write_all(encoded.as_bytes()).await.is_err() {
                    break;
                }
            }
        }
    }

    async fn run_primary_loop(
        listener: UnixListener,
        sock_path: PathBuf,
        owned_inode: SocketInode,
        manager: Arc<WorkbenchManager>,
        mirror_token: Arc<String>,
        mut shutdown_rx: watch::Receiver<bool>,
    ) {
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                accepted = listener.accept() => {
                    match accepted {
                        Ok((stream, _addr)) => {
                            let mgr = manager.clone();
                            let tok = mirror_token.clone();
                            let rx = shutdown_rx.clone();
                            tokio::spawn(async move {
                                handle_client_connection(stream, mgr, tok, rx).await;
                            });
                        }
                        Err(err) => {
                            eprintln!("workbench socket accept error: {err}");
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    }
                }
            }
        }
        cleanup_owned_mirror_token(&sock_path, owned_inode);
        cleanup_owned_socket(&sock_path, owned_inode);
    }

    async fn run_follower_stream_once(
        sock_path: &Path,
        manager: &Arc<WorkbenchManager>,
        shutdown_rx: &mut watch::Receiver<bool>,
    ) -> Result<(), String> {
        let mut stream = tokio::time::timeout(CLIENT_IO_TIMEOUT, UnixStream::connect(sock_path))
            .await
            .map_err(|_| "follower connect timeout".to_string())?
            .map_err(|e| format!("follower connect error: {e}"))?;

        let mirror_token = read_mirror_token_nofollow(&mirror_token_path_for(sock_path));
        let mut follower_caps: Vec<&str> = if manager.host_role() == HostRole::Gui {
            vec!["l1", "l2"]
        } else {
            vec!["l1"]
        };
        let mut sub_args = serde_json::Map::new();
        sub_args.insert("role".to_string(), json!(manager.host_role().as_str()));
        if let Some(ref tok) = mirror_token {
            follower_caps.push("mirror_internal");
            sub_args.insert("mirrorToken".to_string(), json!(tok));
        }
        sub_args.insert("capabilities".to_string(), json!(follower_caps));
        let sub_req = json!({
            "wpp": WPP_PROTOCOL_VERSION,
            "id": "follower-sub",
            "op": "subscribe",
            "args": Value::Object(sub_args),
        });
        let line = encode_json_line(&sub_req)?;
        stream
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("follower subscribe write error: {e}"))?;

        let (read_half, mut write_half) = stream.into_split();
        let mut reader = CancelSafeLineReader::new(read_half, MAX_NDJSON_LINE_BYTES);

        // First line is the subscribe ack containing the primary's full PageSession snapshot.
        let ack_line = tokio::time::timeout(CLIENT_IO_TIMEOUT, reader.next_line())
            .await
            .map_err(|_| "follower ack timeout".to_string())?
            .map_err(|e| format!("follower ack read error: {e}"))?
            .ok_or_else(|| "follower socket closed before ack".to_string())?;
        let ack: WppResponse = serde_json::from_str(ack_line.trim())
            .map_err(|e| format!("invalid follower ack: {e}"))?;
        if !ack.ok {
            return Err("primary rejected subscribe request".to_string());
        }

        let primary_instance_id = ack
            .result
            .as_ref()
            .and_then(|r| r.get("instanceId"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let primary_role = ack
            .result
            .as_ref()
            .and_then(|r| r.get("role"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase());

        let local_human_to_push = if let Some(sessions_val) = ack
            .result
            .as_ref()
            .and_then(|r| r.get("sessions"))
            .cloned()
        {
            if let Ok(sessions) = serde_json::from_value::<Vec<PageSession>>(sessions_val) {
                manager.sync_sessions_snapshot(sessions)
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        let is_gui = manager.host_role() == HostRole::Gui;
        let is_daemon_following_gui = manager.host_role() == HostRole::Daemon
            && primary_role.as_deref() == Some("gui")
            && mirror_token.is_some();
        if is_daemon_following_gui {
            reader.set_max_bytes(MAX_SUBSCRIBER_NDJSON_LINE_BYTES);
        }

        // Daemon follower -> GUI primary internal mirror bridge
        let (mut mirror_req_rx_opt, mirror_inflight_opt, _mirror_guard) =
            if is_daemon_following_gui {
                let (rx, inflight, guard) = manager.register_remote_mirror_bridge();
                (Some(rx), Some(inflight), Some(guard))
            } else {
                (None, None, None)
            };

        // GUI follower -> Daemon primary upstream manual UI session sync
        let (mut session_sync_rx_opt, _session_sync_guard) = if is_gui {
            let (rx, guard) = manager.register_follower_session_sync();
            (Some(rx), Some(guard))
        } else {
            (None, None)
        };

        // Immediately push any locally-opened GUI human tabs upstream to Daemon primary
        if is_gui {
            for local_sess in local_human_to_push {
                let upsert_frame = json!({
                    "wpp": WPP_PROTOCOL_VERSION,
                    "op": "ui_session_upsert",
                    "session": local_sess,
                });
                if let Ok(encoded) = encode_json_line(&upsert_frame) {
                    if write_half.write_all(encoded.as_bytes()).await.is_err()
                        || write_half.flush().await.is_err()
                    {
                        return Err("follower initial ui_session_upsert write failed".to_string());
                    }
                }
            }
        }

        let (l2_reply_tx, mut l2_reply_rx) = tokio::sync::mpsc::unbounded_channel::<String>();

        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        return Ok(());
                    }
                }
                Some(reply_line) = l2_reply_rx.recv() => {
                    if write_half.write_all(reply_line.as_bytes()).await.is_err()
                        || write_half.flush().await.is_err()
                    {
                        return Err("follower l2_response write failed".to_string());
                    }
                }
                mirror_req = async {
                    match mirror_req_rx_opt.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    if let Some(req) = mirror_req {
                        let req_frame = json!({
                            "wpp": WPP_PROTOCOL_VERSION,
                            "op": "mirror_frame_request",
                            "reqId": req.req_id,
                            "sessionId": req.session_id,
                            "refresh": req.refresh,
                            "includeSnapshot": req.include_snapshot,
                        });
                        if let Ok(encoded) = encode_json_line(&req_frame) {
                            if write_half.write_all(encoded.as_bytes()).await.is_err()
                                || write_half.flush().await.is_err()
                            {
                                return Err("follower mirror_frame_request write failed".to_string());
                            }
                        }
                    }
                }
                sync_op = async {
                    match session_sync_rx_opt.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    if let Some(op) = sync_op {
                        let sync_frame = match op {
                            FollowerSessionSyncOp::Upsert(sess) => json!({
                                "wpp": WPP_PROTOCOL_VERSION,
                                "op": "ui_session_upsert",
                                "session": sess,
                            }),
                            FollowerSessionSyncOp::Remove(sid) => json!({
                                "wpp": WPP_PROTOCOL_VERSION,
                                "op": "ui_session_remove",
                                "sessionId": sid,
                            }),
                        };
                        if let Ok(encoded) = encode_json_line(&sync_frame) {
                            if write_half.write_all(encoded.as_bytes()).await.is_err()
                                || write_half.flush().await.is_err()
                            {
                                return Err("follower ui_session sync write failed".to_string());
                            }
                        }
                    }
                }
                res = reader.next_line() => {
                    match res {
                        Ok(Some(raw)) => {
                            let Ok(val) = serde_json::from_str::<Value>(raw.trim()) else {
                                continue;
                            };
                            if val.get("op").and_then(|v| v.as_str()) == Some("ack_error") {
                                eprintln!("workbench follower received ack_error from primary: {val}");
                                continue;
                            }
                            if val.get("event").and_then(|v| v.as_str()) == Some("mirror_frame_request") && is_gui {
                                if let (Some(req_id), Some(sid)) = (
                                    val.get("reqId").and_then(|v| v.as_str()).map(str::to_string),
                                    val.get("sessionId").and_then(|v| v.as_str()).map(str::to_string),
                                ) {
                                    let refresh = val.get("refresh").and_then(|v| v.as_bool()).unwrap_or(true);
                                    let include_snapshot = val.get("includeSnapshot").and_then(|v| v.as_bool()).unwrap_or(true);
                                    let mgr_clone = manager.clone();
                                    let tx_clone = l2_reply_tx.clone();
                                    tokio::spawn(async move {
                                        let reply = match mgr_clone
                                            .capture_session_frame(&sid, refresh, include_snapshot)
                                            .await
                                        {
                                            Ok(frame) => json!({
                                                "wpp": WPP_PROTOCOL_VERSION,
                                                "op": "mirror_frame_response",
                                                "reqId": req_id,
                                                "ok": true,
                                                "frame": frame,
                                            }),
                                            Err(err) => json!({
                                                "wpp": WPP_PROTOCOL_VERSION,
                                                "op": "mirror_frame_response",
                                                "reqId": req_id,
                                                "ok": false,
                                                "error": err,
                                            }),
                                        };
                                        if let Ok(encoded) = encode_json_line(&reply) {
                                            let _ = tx_clone.send(encoded);
                                        }
                                    });
                                }
                                continue;
                            }
                            if val.get("event").and_then(|v| v.as_str()) == Some("mirror_frame_response") && is_daemon_following_gui {
                                if let (Some(req_id), Some(inflight)) = (
                                    val.get("reqId").and_then(|v| v.as_str()),
                                    mirror_inflight_opt.as_ref(),
                                ) {
                                    let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                                    let reply = if ok {
                                        val.get("frame")
                                            .cloned()
                                            .and_then(|fv| serde_json::from_value::<WorkbenchFramePayload>(fv).ok())
                                            .ok_or_else(|| WppError::new(
                                                WppErrorCode::StorageError,
                                                "GUI primary returned malformed mirror frame",
                                            ))
                                    } else {
                                        let err = val
                                            .get("error")
                                            .cloned()
                                            .and_then(|ev| serde_json::from_value::<WppError>(ev).ok())
                                            .unwrap_or_else(|| WppError::new(
                                                WppErrorCode::NoViewer,
                                                "GUI primary mirror frame capture failed",
                                            ));
                                        Err(err)
                                    };
                                    if let Some(tx) = inflight.lock().ok().and_then(|mut m| m.remove(req_id)) {
                                        let _ = tx.send(reply);
                                    }
                                }
                                continue;
                            }
                            if val.get("event").and_then(|v| v.as_str()) == Some("l2_request") {
                                if let (Some(req_id), Some(req_val)) = (
                                    val.get("reqId").and_then(|v| v.as_str()).map(str::to_string),
                                    val.get("request").cloned(),
                                ) {
                                    if let Ok(inner_req) = serde_json::from_value::<WppRequest>(req_val) {
                                        let mgr_clone = manager.clone();
                                        let tx_clone = l2_reply_tx.clone();
                                        tokio::spawn(async move {
                                            let wpp_resp = mgr_clone.handle_request_async(inner_req).await;
                                            let frame = json!({
                                                "wpp": WPP_PROTOCOL_VERSION,
                                                "op": "l2_response",
                                                "reqId": req_id,
                                                "response": wpp_resp,
                                            });
                                            if let Ok(encoded) = encode_json_line(&frame) {
                                                let _ = tx_clone.send(encoded);
                                            }
                                        });
                                    }
                                }
                                continue;
                            }
                            if val.get("event").and_then(|v| v.as_str()) == Some("workbench") {
                                if let Some(payload) = val.get("payload").cloned() {
                                    let ack_eid = payload
                                        .get("eventId")
                                        .and_then(|v| v.as_str())
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(str::to_string);
                                    let ack_inst = payload
                                        .get("instanceId")
                                        .and_then(|v| v.as_str())
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(str::to_string)
                                        .or_else(|| primary_instance_id.clone());

                                    manager.apply_replicated_event(&payload);
                                    // Keep any mounted native child webview in sync on replicated close/reload/navigate
                                    if let Some(host) = manager.page_host() {
                                        let op = payload.get("op").and_then(|v| v.as_str()).unwrap_or("");
                                        if let Some(sid) = payload.get("sessionId").and_then(|v| v.as_str()) {
                                            match op {
                                                "close" => {
                                                    let _ = host.close_view(sid).await;
                                                }
                                                "reload" if host.has_view(sid) => {
                                                    let hard = payload.get("hard").and_then(|v| v.as_bool()).unwrap_or(false);
                                                    let _ = host.reload_view(sid, hard).await;
                                                }
                                                "navigate" | "open" if host.has_view(sid) => {
                                                    if let Some(sess) = manager.get_session(sid) {
                                                        let _ = host.navigate_view(&sess).await;
                                                    }
                                                }
                                                _ => {}
                                            }
                                        }
                                    }
                                    let recorded = manager.record_pending_event_if_unready(payload);
                                    manager.event_bus().publish(GatewayEvent::Workbench(recorded));

                                    // Explicitly acknowledge delivery to primary (always carrying
                                    // `instanceId` to avoid cross-restart ambiguity) so pending_events
                                    // is removed only after GUI actually received the event.
                                    if is_gui {
                                        if let Some(eid) = ack_eid {
                                            let ack_frame = json!({
                                                "wpp": WPP_PROTOCOL_VERSION,
                                                "op": "ack",
                                                "event_ids": [eid],
                                                "instanceId": ack_inst,
                                            });
                                            if let Ok(encoded) = encode_json_line(&ack_frame) {
                                                if write_half.write_all(encoded.as_bytes()).await.is_err()
                                                    || write_half.flush().await.is_err()
                                                {
                                                    return Err("follower ack write failed".to_string());
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        Ok(None) => return Err("primary closed subscribe stream".to_string()),
                        Err(e) => return Err(format!("follower read error: {e}")),
                    }
                }
            }
        }
    }

    enum BindAttemptError {
        AlreadyBound,
        Fatal(String),
    }

    fn bind_fresh_listener(sock_path: &Path) -> Result<(UnixListener, SocketInode), BindAttemptError> {
        ensure_parent_dir_0700(sock_path).map_err(BindAttemptError::Fatal)?;
        let listener = match UnixListener::bind(sock_path) {
            Ok(l) => l,
            Err(e) if matches!(e.kind(), ErrorKind::AddrInUse | ErrorKind::AlreadyExists) => {
                return Err(BindAttemptError::AlreadyBound);
            }
            Err(e) => {
                return Err(BindAttemptError::Fatal(format!(
                    "failed binding workbench socket '{}': {e}",
                    sock_path.display()
                )));
            }
        };
        std::fs::set_permissions(sock_path, std::fs::Permissions::from_mode(0o600)).map_err(
            |e| {
                let _ = std::fs::remove_file(sock_path);
                BindAttemptError::Fatal(format!(
                    "failed setting 0600 permissions on '{}': {e}",
                    sock_path.display()
                ))
            },
        )?;
        let inode = read_inode(sock_path).ok_or_else(|| {
            let _ = std::fs::remove_file(sock_path);
            BindAttemptError::Fatal("failed reading workbench socket metadata".to_string())
        })?;
        Ok((listener, inode))
    }

    enum ClaimDecision {
        BoundPrimary,
        Follow {
            peer_role: Option<String>,
            peer_pid: Option<u64>,
        },
    }

    /// Runs the serialized critical section (`flock` on `workbench.sock.lock`) to
    /// inspect, safely remove confirmed stale sockets, and either bind & start
    /// `run_primary_loop` before releasing the lock or decide to follow an active peer.
    /// Handles `AddrInUse`/`AlreadyExists` races cleanly by re-probing and falling back to `Follow`.
    async fn claim_or_discover_peer(
        sock_path: &Path,
        store_path: &Path,
        manager: &Arc<WorkbenchManager>,
        shutdown_rx: &watch::Receiver<bool>,
    ) -> Result<ClaimDecision, String> {
        ensure_parent_dir_0700(sock_path)?;

        for _attempt in 0..BIND_RACE_MAX_ATTEMPTS {
            let _lock = acquire_socket_lock(sock_path).await?;

            if ensure_socket_or_missing(sock_path)? {
                match probe_existing_socket(sock_path).await {
                    ProbeResult::LivePeer { role, pid } => {
                        return Ok(ClaimDecision::Follow {
                            peer_role: role,
                            peer_pid: pid,
                        });
                    }
                    ProbeResult::BusyOrUnresponsive(reason) => {
                        return Err(format!(
                            "existing workbench socket '{}' is busy or unresponsive ({reason}); refusing to unlink",
                            sock_path.display()
                        ));
                    }
                    ProbeResult::StaleSocket => {
                        remove_stale_socket_only(sock_path)?;
                    }
                }
            }

            match bind_fresh_listener(sock_path) {
                Ok((listener, inode)) => {
                    let mirror_token = Arc::new(generate_mirror_bridge_token());
                    if let Err(e) =
                        write_mirror_token_0600(&mirror_token_path_for(sock_path), &mirror_token)
                    {
                        cleanup_owned_socket(sock_path, inode);
                        return Err(e);
                    }
                    manager.configure_session_store(store_path.to_path_buf(), true);
                    let loop_path = sock_path.to_path_buf();
                    let loop_mgr = manager.clone();
                    let loop_shutdown = shutdown_rx.clone();
                    tokio::spawn(async move {
                        run_primary_loop(
                            listener,
                            loop_path,
                            inode,
                            loop_mgr,
                            mirror_token,
                            loop_shutdown,
                        )
                        .await;
                    });
                    return Ok(ClaimDecision::BoundPrimary);
                }
                Err(BindAttemptError::AlreadyBound) => {
                    // Another non-locking peer won the bind; release lock and re-probe.
                    drop(_lock);
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    continue;
                }
                Err(BindAttemptError::Fatal(msg)) => return Err(msg),
            }
        }

        // Final re-probe if retries exhausted after AlreadyBound
        if ensure_socket_or_missing(sock_path)? {
            if let ProbeResult::LivePeer { role, pid } = probe_existing_socket(sock_path).await {
                return Ok(ClaimDecision::Follow {
                    peer_role: role,
                    peer_pid: pid,
                });
            }
        }
        Err(format!(
            "failed to bind or attach to workbench socket '{}' after concurrent retries",
            sock_path.display()
        ))
    }

    fn spawn_follower_loop(
        follower_path: PathBuf,
        follower_store: PathBuf,
        follower_mgr: Arc<WorkbenchManager>,
        mut follower_shutdown: watch::Receiver<bool>,
    ) {
        tokio::spawn(async move {
            while !*follower_shutdown.borrow() {
                let _ = run_follower_stream_once(
                    &follower_path,
                    &follower_mgr,
                    &mut follower_shutdown,
                )
                .await;
                if *follower_shutdown.borrow() {
                    break;
                }
                tokio::select! {
                    _ = follower_shutdown.changed() => {
                        if *follower_shutdown.borrow() {
                            break;
                        }
                    }
                    _ = tokio::time::sleep(FOLLOWER_RETRY_DELAY) => {}
                }
                if *follower_shutdown.borrow() {
                    break;
                }

                // Attempt serialized failover under flock; if another peer took over first,
                // seamlessly loop back into follower mode.
                match claim_or_discover_peer(
                    &follower_path,
                    &follower_store,
                    &follower_mgr,
                    &follower_shutdown,
                )
                .await
                {
                    Ok(ClaimDecision::BoundPrimary) => return,
                    Ok(ClaimDecision::Follow { .. }) => continue,
                    Err(_) => continue,
                }
            }
        });
    }

    pub async fn start_unix_control_socket(
        sock_path: PathBuf,
        role: HostRole,
        manager: Arc<WorkbenchManager>,
        shutdown_rx: watch::Receiver<bool>,
    ) -> Result<SocketStartOutcome, String> {
        manager.set_host_role(role);
        let store_path = sessions_store_path_for(&sock_path);

        match claim_or_discover_peer(&sock_path, &store_path, &manager, &shutdown_rx).await? {
            ClaimDecision::BoundPrimary => Ok(SocketStartOutcome::BoundPrimary { path: sock_path }),
            ClaimDecision::Follow {
                peer_role,
                peer_pid,
            } => {
                spawn_follower_loop(sock_path.clone(), store_path, manager, shutdown_rx);
                Ok(SocketStartOutcome::FollowingPeer {
                    path: sock_path,
                    peer_role,
                    peer_pid,
                })
            }
        }
    }
}

#[cfg(unix)]
pub use unix_impl::{send_wpp_request, start_unix_control_socket};

#[cfg(not(unix))]
pub async fn start_unix_control_socket(
    _sock_path: PathBuf,
    role: HostRole,
    manager: Arc<WorkbenchManager>,
    _shutdown_rx: watch::Receiver<bool>,
) -> Result<SocketStartOutcome, String> {
    manager.set_host_role(role);
    Ok(SocketStartOutcome::UnsupportedPlatform)
}
