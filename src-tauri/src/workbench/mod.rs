pub mod host;
pub mod host_native;
pub mod policy;
pub mod preview;
pub mod protocol;
pub mod redact;
pub mod socket;

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};

use crate::event_bus::{EventBus, GatewayEvent};
use crate::shell_env::{expand_tilde, ResolvedEnv};
use crate::workbench::host::{NativeCapabilities, PageHost};
use crate::workbench::policy::{
    evaluate_screenshot_output_path, evaluate_target, PolicyContext, PolicyDecision,
};
use crate::workbench::preview::build_local_preview_url;
pub use crate::workbench::protocol::{
    BoundsRect, ClickArgs, ConsoleArgs, DomainClass, HostRole, HoverArgs, LeaseHolder, LeaseState,
    LsArgs, NavigateArgs, OpenArgs, PageSession, PressArgs, ReloadArgs, ScreenshotArgs, ScrollArgs,
    SelectArgs, SessionPolicyState, ShowArgs, SnapshotArgs, TypeArgs, WaitArgs, WppActor, WppError,
    WppErrorCode, WppRequest, WppResponse, WPP_PROTOCOL_VERSION,
};
use crate::workbench::redact::{redact_json_value, redact_text};
pub use crate::workbench::socket::SocketStartOutcome;

const MAX_PENDING_EVENTS: usize = 64;
const MAX_MIRROR_FRAME_CACHE: usize = 8;
const MAX_ANNOTATION_PNG_BYTES: usize = 12 * 1024 * 1024;
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
const PERSISTED_STATE_VERSION: u32 = 1;
const LAYER2_RATE_LIMIT_MAX_OPS: usize = 10;
const LAYER2_RATE_LIMIT_WINDOW: Duration = Duration::from_secs(1);
const DEFAULT_LAYER2_TIMEOUT_MS: u64 = 10_000;
const MAX_LAYER2_TIMEOUT_MS: u64 = 60_000;
static PERSIST_TEMP_NONCE: AtomicU64 = AtomicU64::new(0);
static REMOTE_L2_REQ_SEQ: AtomicU64 = AtomicU64::new(1);

fn default_persisted_version() -> u32 {
    PERSISTED_STATE_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedWorkbenchState {
    #[serde(default = "default_persisted_version")]
    v: u32,
    #[serde(default)]
    sessions: Vec<PageSession>,
    #[serde(default)]
    pending_events: Vec<Value>,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn normalize_project_slug(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.to_string())
}

fn canonical_slug_key(s: &str) -> String {
    s.trim()
        .rsplit('/')
        .next()
        .unwrap_or(s.trim())
        .trim_start_matches("pm-")
        .to_ascii_lowercase()
}

fn canonical_slug_eq(a: &str, b: &str) -> bool {
    let na = canonical_slug_key(a);
    let nb = canonical_slug_key(b);
    !na.is_empty() && na == nb
}

fn generate_session_id() -> String {
    let mut bytes = [0u8; 4];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!(
        "wb_{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3]
    )
}

fn generate_instance_id() -> String {
    let mut bytes = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(20);
    hex.push_str("wbi_");
    for b in bytes {
        hex.push_str(&format!("{:02x}", b));
    }
    hex
}

fn is_layer2_op(op: &str) -> bool {
    matches!(
        op,
        "snapshot"
            | "click"
            | "type"
            | "press"
            | "select"
            | "hover"
            | "scroll"
            | "wait"
            | "screenshot"
            | "console"
    )
}

fn is_layer2_mutating_op(op: &str) -> bool {
    matches!(
        op,
        "click" | "type" | "press" | "select" | "hover" | "scroll"
    )
}

fn is_layer2_or_3_op(op: &str) -> bool {
    is_layer2_op(op)
        || matches!(
            op,
            "network"
                | "eval"
                | "act"
                | "annotate"
                | "annotate.begin"
                | "annotate.commit"
                | "hitTest"
                | "hitTestRect"
        )
}

fn extract_pm_workspace_paths(val: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(folders) = val.get("folders").and_then(|v| v.as_array()) {
        for item in folders {
            if let Some(p) = item
                .get("path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out.push(p.to_string());
            } else if let Some(p) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                out.push(p.to_string());
            }
        }
    }
    if out.is_empty() {
        if let Some(repo) = val
            .get("repo")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.push(repo.to_string());
        }
    }
    out
}

/// Strictly collects workspace root directories belonging ONLY to `project_slug`
/// from `<ledger_home>/pms/*.json`.
///
/// Under D3, workbench local-file access MUST NEVER fall back to global read roots
/// (other projects, `<ledger_home>/memory`, `<ledger_home>/tmp`, uploads, etc.).
pub(crate) fn collect_project_local_roots(
    env: &ResolvedEnv,
    project_slug: Option<&str>,
) -> Vec<PathBuf> {
    let Some(wanted_slug) = normalize_project_slug(project_slug) else {
        return Vec::new();
    };

    let mut roots = Vec::new();
    let mut push_canon = |cand: PathBuf| {
        if let Ok(canon) = std::fs::canonicalize(&cand) {
            if canon.parent().is_some() && !roots.contains(&canon) {
                roots.push(canon);
            }
        }
    };

    let pms_dir = env.ledger_home.join("pms");
    let Ok(entries) = std::fs::read_dir(&pms_dir) else {
        return roots;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let is_json = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("json"))
            .unwrap_or(false);
        if !is_json || !path.is_file() {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };

        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        let matches_target = [
            val.get("slug").and_then(|v| v.as_str()),
            val.get("project").and_then(|v| v.as_str()),
            val.get("name").and_then(|v| v.as_str()),
            val.get("sourceName").and_then(|v| v.as_str()),
            Some(stem),
        ]
        .into_iter()
        .flatten()
        .any(|cand| canonical_slug_eq(&wanted_slug, cand));

        if !matches_target {
            continue;
        }

        for raw_dir in extract_pm_workspace_paths(&val) {
            let expanded = expand_tilde(&raw_dir, &env.home_dir);
            push_canon(expanded);
        }
    }

    roots
}

fn persist_state_atomic(path: &Path, state: &PersistedWorkbenchState) -> Result<(), String> {
    let Some(parent) = path.parent() else {
        return Err("workbench state path has no parent directory".to_string());
    };
    std::fs::create_dir_all(parent).map_err(|e| {
        format!(
            "failed creating workbench state dir '{}': {e}",
            parent.display()
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700)).map_err(|e| {
            format!(
                "failed setting 0700 permissions on '{}': {e}",
                parent.display()
            )
        })?;
    }

    let payload = serde_json::to_vec(state)
        .map_err(|e| format!("failed serializing workbench state: {e}"))?;

    // Create a unique temporary file exclusively (`O_CREAT | O_EXCL`, mode 0600) in the 0700 dir
    // so an existing symlink at a predictable filename can never be followed or truncated.
    let mut created_tmp: Option<(PathBuf, std::fs::File)> = None;
    let mut last_err: Option<std::io::Error> = None;
    for _ in 0..8 {
        let mut rand_bytes = [0u8; 8];
        rand::thread_rng().fill_bytes(&mut rand_bytes);
        let nonce = PERSIST_TEMP_NONCE.fetch_add(1, Ordering::Relaxed);
        let tmp_name = format!(
            ".workbench-state-{}-{}-{:016x}.tmp",
            std::process::id(),
            nonce,
            u64::from_le_bytes(rand_bytes)
        );
        let cand = parent.join(tmp_name);
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&cand) {
            Ok(file) => {
                created_tmp = Some((cand, file));
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                last_err = Some(e);
                continue;
            }
            Err(e) => {
                return Err(format!(
                    "failed creating temporary workbench state file '{}': {e}",
                    cand.display()
                ));
            }
        }
    }

    let Some((tmp_path, mut file)) = created_tmp else {
        return Err(format!(
            "exhausted unique temp file attempts for '{}': {:?}",
            path.display(),
            last_err
        ));
    };

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = file.set_permissions(std::fs::Permissions::from_mode(0o600)) {
            drop(file);
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!(
                "failed setting 0600 permissions on temp state fd '{}': {e}",
                tmp_path.display()
            ));
        }
    }

    if let Err(e) = file.write_all(&payload).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!(
            "failed writing temporary workbench state file '{}': {e}",
            tmp_path.display()
        ));
    }
    drop(file);

    if let Err(e) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!(
            "failed atomically replacing workbench state file '{}': {e}",
            path.display()
        ));
    }

    Ok(())
}

/// Pinned screenshot target holding an open, symlink-validated parent directory file descriptor
/// (`O_DIRECTORY | O_NOFOLLOW` walked segment-by-segment from the allowed project root, with
/// verified `(dev, ino)` identity for both root and target directory) so that post-capture
/// `openat` + `fsync` + `renameat` + post-rename identity re-verification is immune to
/// parent-directory swap / rename TOCTOU races.
#[cfg(unix)]
struct PinnedScreenshotTarget {
    dir_fd: std::os::fd::OwnedFd,
    dir_dev_ino: (u64, u64),
    root_path: PathBuf,
    root_dev_ino: (u64, u64),
    rel_dir: PathBuf,
    file_name: String,
    display_path: PathBuf,
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct WindowsFileIdentity {
    volume_serial: u32,
    index_high: u32,
    index_low: u32,
}

#[cfg(windows)]
struct PinnedScreenshotTarget {
    dir_handle: win_screenshot_io::OwnedWinHandle,
    dir_id: WindowsFileIdentity,
    root_path: PathBuf,
    root_id: WindowsFileIdentity,
    rel_dir: PathBuf,
    file_name: String,
    display_path: PathBuf,
}

#[cfg(not(any(unix, windows)))]
struct PinnedScreenshotTarget {
    target_path: PathBuf,
    display_path: PathBuf,
}

/// Encodes a Win32 `FILE_RENAME_INFO` buffer with `ReplaceIfExists = TRUE` and an explicit
/// `RootDirectory` handle so `SetFileInformationByHandle(..., FileRenameInfo)` atomically
/// renames a file strictly relative to a pinned directory handle (Windows equivalent of `renameat`).
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn encode_windows_file_rename_info(
    root_dir_raw: usize,
    file_name_utf16: &[u16],
    ptr_size: usize,
) -> Result<Vec<u8>, WppError> {
    if file_name_utf16.is_empty()
        || file_name_utf16.contains(&0)
        || file_name_utf16.contains(&(b'\\' as u16))
        || file_name_utf16.contains(&(b'/' as u16))
    {
        return Err(WppError::new(
            WppErrorCode::PolicyDenied,
            "invalid relative file name for Windows handle-pinned rename",
        ));
    }
    let byte_len = file_name_utf16.len().checked_mul(2).ok_or_else(|| {
        WppError::new(WppErrorCode::InvalidRequest, "file name byte length overflow")
    })?;
    let byte_len_u32 = u32::try_from(byte_len).map_err(|_| {
        WppError::new(WppErrorCode::InvalidRequest, "file name too long for FILE_RENAME_INFO")
    })?;

    // Struct layout of Win32 FILE_RENAME_INFO:
    //   BOOLEAN ReplaceIfExists; // 1 byte (+ padding to align HANDLE)
    //   HANDLE  RootDirectory;   // ptr_size bytes
    //   DWORD   FileNameLength;  // 4 bytes (bytes, excluding NUL)
    //   WCHAR   FileName[1];     // UTF-16LE chars (+ trailing NUL)
    let header_len = ptr_size + ptr_size + 4;
    let total_len = header_len + byte_len + 2;
    let mut buf = vec![0u8; total_len];
    buf[0] = 1; // ReplaceIfExists = TRUE
    let root_bytes = if ptr_size == 8 {
        (root_dir_raw as u64).to_le_bytes().to_vec()
    } else {
        (root_dir_raw as u32).to_le_bytes().to_vec()
    };
    buf[ptr_size..ptr_size * 2].copy_from_slice(&root_bytes);
    buf[ptr_size * 2..ptr_size * 2 + 4].copy_from_slice(&byte_len_u32.to_le_bytes());
    let mut offset = header_len;
    for &unit in file_name_utf16 {
        buf[offset..offset + 2].copy_from_slice(&unit.to_le_bytes());
        offset += 2;
    }
    // Trailing NUL WCHAR already zeroed.
    Ok(buf)
}

#[cfg(windows)]
mod win_screenshot_io {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Component;

    type HANDLE = *mut c_void;
    type NTSTATUS = i32;

    const INVALID_HANDLE_VALUE: HANDLE = -1isize as HANDLE;
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_SHARE_ALL: u32 = 0x0000_0001 | 0x0000_0002 | 0x0000_0004;
    const OPEN_EXISTING: u32 = 3;

    const FILE_LIST_DIRECTORY: u32 = 0x0000_0001;
    const FILE_ADD_FILE: u32 = 0x0000_0002;
    const FILE_ADD_SUBDIRECTORY: u32 = 0x0000_0004;
    const FILE_READ_ATTRIBUTES: u32 = 0x0000_0080;
    const FILE_WRITE_DATA: u32 = 0x0000_0002;
    const FILE_WRITE_ATTRIBUTES: u32 = 0x0000_0100;
    const DELETE: u32 = 0x0001_0000;
    const SYNCHRONIZE: u32 = 0x0010_0000;

    const OBJ_CASE_INSENSITIVE: u32 = 0x0000_0040;
    const FILE_OPEN: u32 = 0x0000_0001;
    const FILE_CREATE: u32 = 0x0000_0002;
    const FILE_OPEN_IF: u32 = 0x0000_0003;
    const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
    const FILE_NON_DIRECTORY_FILE: u32 = 0x0000_0040;
    const FILE_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

    const STATUS_OBJECT_NAME_NOT_FOUND: NTSTATUS = 0xC000_0034u32 as NTSTATUS;
    const STATUS_OBJECT_NAME_COLLISION: NTSTATUS = 0xC000_0035u32 as NTSTATUS;

    const FILE_RENAME_INFO_CLASS: u32 = 3;
    const FILE_DISPOSITION_INFO_CLASS: u32 = 4;

    #[repr(C)]
    struct UNICODE_STRING {
        length: u16,
        maximum_length: u16,
        buffer: *mut u16,
    }

    #[repr(C)]
    struct OBJECT_ATTRIBUTES {
        length: u32,
        root_directory: HANDLE,
        object_name: *mut UNICODE_STRING,
        attributes: u32,
        security_descriptor: *mut c_void,
        security_quality_of_service: *mut c_void,
    }

    #[repr(C)]
    struct IO_STATUS_BLOCK {
        status: NTSTATUS,
        information: usize,
    }

    #[repr(C)]
    struct FILETIME {
        low: u32,
        high: u32,
    }

    #[repr(C)]
    struct BY_HANDLE_FILE_INFORMATION {
        file_attributes: u32,
        creation_time: FILETIME,
        last_access_time: FILETIME,
        last_write_time: FILETIME,
        volume_serial_number: u32,
        file_size_high: u32,
        file_size_low: u32,
        number_of_links: u32,
        file_index_high: u32,
        file_index_low: u32,
    }

    #[repr(C)]
    struct FILE_DISPOSITION_INFO {
        delete_file: u8,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileW(
            file_name: *const u16,
            desired_access: u32,
            share_mode: u32,
            security_attributes: *mut c_void,
            creation_disposition: u32,
            flags_and_attributes: u32,
            template_file: HANDLE,
        ) -> HANDLE;
        fn CloseHandle(handle: HANDLE) -> i32;
        fn GetFileInformationByHandle(
            file: HANDLE,
            info: *mut BY_HANDLE_FILE_INFORMATION,
        ) -> i32;
        fn SetFileInformationByHandle(
            file: HANDLE,
            file_info_class: u32,
            file_info: *const c_void,
            buffer_size: u32,
        ) -> i32;
        fn WriteFile(
            file: HANDLE,
            buffer: *const u8,
            number_of_bytes_to_write: u32,
            number_of_bytes_written: *mut u32,
            overlapped: *mut c_void,
        ) -> i32;
        fn FlushFileBuffers(file: HANDLE) -> i32;
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtCreateFile(
            file_handle: *mut HANDLE,
            desired_access: u32,
            object_attributes: *mut OBJECT_ATTRIBUTES,
            io_status_block: *mut IO_STATUS_BLOCK,
            allocation_size: *mut i64,
            file_attributes: u32,
            share_access: u32,
            create_disposition: u32,
            create_options: u32,
            ea_buffer: *mut c_void,
            ea_length: u32,
        ) -> NTSTATUS;
    }

    pub(super) struct OwnedWinHandle(HANDLE);

    // SAFETY: Win32 file/directory handles are kernel objects safe to move across threads.
    unsafe impl Send for OwnedWinHandle {}
    unsafe impl Sync for OwnedWinHandle {}

    impl OwnedWinHandle {
        fn as_raw(&self) -> HANDLE {
            self.0
        }
    }

    impl Drop for OwnedWinHandle {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    fn utf16_non_empty(s: &std::ffi::OsStr) -> Result<Vec<u16>, WppError> {
        let units: Vec<u16> = s.encode_wide().collect();
        if units.is_empty() || units.contains(&0) {
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                "invalid empty or NUL-containing Windows path component",
            ));
        }
        Ok(units)
    }

    fn query_handle_info(handle: &OwnedWinHandle) -> Result<(u32, WindowsFileIdentity), WppError> {
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe { GetFileInformationByHandle(handle.as_raw(), &mut info) };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                format!("GetFileInformationByHandle failed: {err}"),
            ));
        }
        Ok((
            info.file_attributes,
            WindowsFileIdentity {
                volume_serial: info.volume_serial_number,
                index_high: info.file_index_high,
                index_low: info.file_index_low,
            },
        ))
    }

    fn nt_open_relative(
        parent: &OwnedWinHandle,
        name_utf16: &[u16],
        desired_access: u32,
        file_attributes: u32,
        create_disposition: u32,
        create_options: u32,
    ) -> Result<OwnedWinHandle, NTSTATUS> {
        let mut buf = name_utf16.to_vec();
        let byte_len = u16::try_from(buf.len().saturating_mul(2)).map_err(|_| -1i32)?;
        let mut ustr = UNICODE_STRING {
            length: byte_len,
            maximum_length: byte_len,
            buffer: buf.as_mut_ptr(),
        };
        let mut oa = OBJECT_ATTRIBUTES {
            length: std::mem::size_of::<OBJECT_ATTRIBUTES>() as u32,
            root_directory: parent.as_raw(),
            object_name: &mut ustr,
            attributes: OBJ_CASE_INSENSITIVE,
            security_descriptor: std::ptr::null_mut(),
            security_quality_of_service: std::ptr::null_mut(),
        };
        let mut iosb = IO_STATUS_BLOCK {
            status: 0,
            information: 0,
        };
        let mut out_handle: HANDLE = std::ptr::null_mut();
        let status = unsafe {
            NtCreateFile(
                &mut out_handle,
                desired_access,
                &mut oa,
                &mut iosb,
                std::ptr::null_mut(),
                file_attributes,
                FILE_SHARE_ALL,
                create_disposition,
                create_options,
                std::ptr::null_mut(),
                0,
            )
        };
        if status < 0 || out_handle.is_null() || out_handle == INVALID_HANDLE_VALUE {
            return Err(status);
        }
        Ok(OwnedWinHandle(out_handle))
    }

    fn open_verified_root(
        canon_root: &Path,
        expected_root_id: Option<WindowsFileIdentity>,
    ) -> Result<(OwnedWinHandle, WindowsFileIdentity), WppError> {
        let mut wide: Vec<u16> = canon_root.as_os_str().encode_wide().collect();
        wide.push(0);
        let raw = unsafe {
            CreateFileW(
                wide.as_ptr(),
                FILE_LIST_DIRECTORY
                    | FILE_ADD_FILE
                    | FILE_ADD_SUBDIRECTORY
                    | FILE_READ_ATTRIBUTES
                    | SYNCHRONIZE,
                FILE_SHARE_ALL,
                std::ptr::null_mut(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                std::ptr::null_mut(),
            )
        };
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            let err = std::io::Error::last_os_error();
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                format!("failed opening Windows root directory with FILE_FLAG_OPEN_REPARSE_POINT: {err}"),
            ));
        }
        let handle = OwnedWinHandle(raw);
        let (attrs, id) = query_handle_info(&handle)?;
        if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 {
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                "refusing Windows root directory that is a reparse point or non-directory",
            ));
        }
        if let Some(exp) = expected_root_id {
            if id != exp {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "Windows root directory identity changed during capture/write",
                ));
            }
        }
        Ok((handle, id))
    }

    fn walk_dir_chain(
        canon_root: &Path,
        expected_root_id: Option<WindowsFileIdentity>,
        rel_dir: &Path,
        create_missing: bool,
    ) -> Result<(OwnedWinHandle, WindowsFileIdentity, WindowsFileIdentity), WppError> {
        let (mut cur, root_id) = open_verified_root(canon_root, expected_root_id)?;
        let mut cur_id = root_id;
        let disposition = if create_missing {
            FILE_OPEN_IF
        } else {
            FILE_OPEN
        };
        let access = FILE_LIST_DIRECTORY
            | FILE_ADD_FILE
            | FILE_ADD_SUBDIRECTORY
            | FILE_READ_ATTRIBUTES
            | SYNCHRONIZE;
        let options =
            FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT;

        for comp in rel_dir.components() {
            match comp {
                Component::CurDir => continue,
                Component::Normal(seg) => {
                    let seg_wide = utf16_non_empty(seg)?;
                    let next = nt_open_relative(
                        &cur,
                        &seg_wide,
                        access,
                        FILE_ATTRIBUTE_DIRECTORY,
                        disposition,
                        options,
                    )
                    .map_err(|status| {
                        WppError::new(
                            WppErrorCode::PolicyDenied,
                            format!(
                                "refusing Windows directory segment '{}' (NTSTATUS 0x{:08x})",
                                seg.to_string_lossy(),
                                status as u32
                            ),
                        )
                    })?;
                    let (attrs, next_id) = query_handle_info(&next)?;
                    if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0
                        || (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0
                    {
                        return Err(WppError::new(
                            WppErrorCode::PolicyDenied,
                            format!(
                                "refusing Windows directory segment '{}' (reparse point / junction or non-directory)",
                                seg.to_string_lossy()
                            ),
                        ));
                    }
                    cur = next;
                    cur_id = next_id;
                }
                _ => {
                    return Err(WppError::new(
                        WppErrorCode::PolicyDenied,
                        "Windows path contains forbidden non-normal directory component",
                    ));
                }
            }
        }

        Ok((cur, root_id, cur_id))
    }

    fn verify_target_not_reparse_at(
        dir_handle: &OwnedWinHandle,
        file_name: &str,
    ) -> Result<(), WppError> {
        let wide = utf16_non_empty(std::ffi::OsStr::new(file_name))?;
        match nt_open_relative(
            dir_handle,
            &wide,
            FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            FILE_ATTRIBUTE_NORMAL,
            FILE_OPEN,
            FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
        ) {
            Ok(existing) => {
                let (attrs, _) = query_handle_info(&existing)?;
                if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0
                    || (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0
                {
                    return Err(WppError::new(
                        WppErrorCode::PolicyDenied,
                        "refusing to overwrite Windows reparse point or directory",
                    ));
                }
                Ok(())
            }
            Err(status) if status == STATUS_OBJECT_NAME_NOT_FOUND => Ok(()),
            Err(status) => Err(WppError::new(
                WppErrorCode::PolicyDenied,
                format!(
                    "unable to inspect Windows target '{}' (NTSTATUS 0x{:08x})",
                    file_name, status as u32
                ),
            )),
        }
    }

    fn mark_handle_for_deletion(handle: &OwnedWinHandle) {
        let disp = FILE_DISPOSITION_INFO { delete_file: 1 };
        unsafe {
            let _ = SetFileInformationByHandle(
                handle.as_raw(),
                FILE_DISPOSITION_INFO_CLASS,
                &disp as *const FILE_DISPOSITION_INFO as *const c_void,
                std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
            );
        }
    }

    pub(super) fn pin_or_create_under_root(
        canon_root: &Path,
        rel_dir: &Path,
        file_name: &str,
        display_path: PathBuf,
        create_missing: bool,
    ) -> Result<PinnedScreenshotTarget, WppError> {
        let (dir_handle, root_id, dir_id) =
            walk_dir_chain(canon_root, None, rel_dir, create_missing)?;
        verify_target_not_reparse_at(&dir_handle, file_name)?;
        Ok(PinnedScreenshotTarget {
            dir_handle,
            dir_id,
            root_path: canon_root.to_path_buf(),
            root_id,
            rel_dir: rel_dir.to_path_buf(),
            file_name: file_name.to_string(),
            display_path,
        })
    }

    pub(super) fn pin_project_output(
        raw_out: &str,
        policy_ctx: &PolicyContext,
    ) -> Result<PinnedScreenshotTarget, WppError> {
        let validated_target = evaluate_screenshot_output_path(raw_out, policy_ctx)?;
        let file_name = validated_target
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| {
                WppError::new(WppErrorCode::InvalidRequest, "invalid screenshot file name")
            })?
            .to_string();
        let validated_parent = validated_target.parent().ok_or_else(|| {
            WppError::new(WppErrorCode::PolicyDenied, "screenshot path missing parent")
        })?;
        for allowed_root in &policy_ctx.allowed_local_roots {
            let Ok(canon_root) = std::fs::canonicalize(allowed_root) else {
                continue;
            };
            if let Ok(rel_dir) = validated_parent.strip_prefix(&canon_root) {
                let rel_owned = rel_dir.to_path_buf();
                return pin_or_create_under_root(
                    &canon_root,
                    &rel_owned,
                    &file_name,
                    validated_target,
                    false,
                );
            }
        }
        Err(WppError::new(
            WppErrorCode::PolicyDenied,
            "screenshot output path is outside allowed project roots",
        ))
    }

    pub(super) fn pin_default_output(
        base_dir: &Path,
        file_name: &str,
    ) -> Result<PinnedScreenshotTarget, WppError> {
        let canon_base = std::fs::canonicalize(base_dir).map_err(|e| {
            WppError::new(
                WppErrorCode::StorageError,
                format!("failed resolving default screenshot dir: {e}"),
            )
        })?;
        pin_or_create_under_root(
            &canon_base,
            Path::new(""),
            file_name,
            canon_base.join(file_name),
            false,
        )
    }

    pub(super) fn write_pinned_atomic(
        pinned: &PinnedScreenshotTarget,
        bytes: &[u8],
    ) -> Result<(), WppError> {
        verify_target_not_reparse_at(&pinned.dir_handle, &pinned.file_name)?;
        let target_wide = utf16_non_empty(std::ffi::OsStr::new(&pinned.file_name))?;

        let mut tmp_handle_opt: Option<OwnedWinHandle> = None;
        let mut last_status: NTSTATUS = 0;
        for _ in 0..8 {
            let mut rand_bytes = [0u8; 8];
            rand::thread_rng().fill_bytes(&mut rand_bytes);
            let nonce = PERSIST_TEMP_NONCE.fetch_add(1, Ordering::Relaxed);
            let tmp_name = format!(
                ".workbench-shot-{}-{}-{:016x}.tmp",
                std::process::id(),
                nonce,
                u64::from_le_bytes(rand_bytes)
            );
            let tmp_wide = utf16_non_empty(std::ffi::OsStr::new(&tmp_name))?;
            match nt_open_relative(
                &pinned.dir_handle,
                &tmp_wide,
                FILE_WRITE_DATA
                    | FILE_WRITE_ATTRIBUTES
                    | FILE_READ_ATTRIBUTES
                    | DELETE
                    | SYNCHRONIZE,
                FILE_ATTRIBUTE_NORMAL,
                FILE_CREATE,
                FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
            ) {
                Ok(h) => {
                    tmp_handle_opt = Some(h);
                    break;
                }
                Err(status) if status == STATUS_OBJECT_NAME_COLLISION => {
                    last_status = status;
                    continue;
                }
                Err(status) => {
                    return Err(WppError::new(
                        WppErrorCode::StorageError,
                        format!(
                            "failed creating handle-pinned temp file (NTSTATUS 0x{:08x})",
                            status as u32
                        ),
                    ));
                }
            }
        }
        let Some(tmp_handle) = tmp_handle_opt else {
            return Err(WppError::new(
                WppErrorCode::StorageError,
                format!(
                    "exhausted unique temp file attempts (NTSTATUS 0x{:08x})",
                    last_status as u32
                ),
            ));
        };

        // Write full payload directly to the pinned handle.
        let mut written_total = 0usize;
        while written_total < bytes.len() {
            let chunk = &bytes[written_total..];
            let to_write = chunk.len().min(u32::MAX as usize) as u32;
            let mut n_written: u32 = 0;
            let ok = unsafe {
                WriteFile(
                    tmp_handle.as_raw(),
                    chunk.as_ptr(),
                    to_write,
                    &mut n_written,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 || n_written == 0 {
                let err = std::io::Error::last_os_error();
                mark_handle_for_deletion(&tmp_handle);
                return Err(WppError::new(
                    WppErrorCode::StorageError,
                    format!("WriteFile failed on handle-pinned temp file: {err}"),
                ));
            }
            written_total += n_written as usize;
        }
        if unsafe { FlushFileBuffers(tmp_handle.as_raw()) } == 0 {
            let err = std::io::Error::last_os_error();
            mark_handle_for_deletion(&tmp_handle);
            return Err(WppError::new(
                WppErrorCode::StorageError,
                format!("FlushFileBuffers failed on handle-pinned temp file: {err}"),
            ));
        }

        let (_, written_id) = match query_handle_info(&tmp_handle) {
            Ok(pair) => pair,
            Err(err) => {
                mark_handle_for_deletion(&tmp_handle);
                return Err(err);
            }
        };

        if let Err(err) = verify_target_not_reparse_at(&pinned.dir_handle, &pinned.file_name) {
            mark_handle_for_deletion(&tmp_handle);
            return Err(err);
        }

        // Atomic handle-relative rename via SetFileInformationByHandle(FileRenameInfo)
        // with RootDirectory = pinned.dir_handle (immune to ancestor directory replacement).
        let rename_buf = match encode_windows_file_rename_info(
            pinned.dir_handle.as_raw() as usize,
            &target_wide,
            std::mem::size_of::<HANDLE>(),
        ) {
            Ok(b) => b,
            Err(err) => {
                mark_handle_for_deletion(&tmp_handle);
                return Err(err);
            }
        };
        let rename_ok = unsafe {
            SetFileInformationByHandle(
                tmp_handle.as_raw(),
                FILE_RENAME_INFO_CLASS,
                rename_buf.as_ptr() as *const c_void,
                rename_buf.len() as u32,
            )
        };
        if rename_ok == 0 {
            let err = std::io::Error::last_os_error();
            mark_handle_for_deletion(&tmp_handle);
            return Err(WppError::new(
                WppErrorCode::StorageError,
                format!("SetFileInformationByHandle(FileRenameInfo) failed: {err}"),
            ));
        }

        // Post-rename verification: re-walk root -> rel_dir -> file_name with FILE_OPEN_REPARSE_POINT
        // and verify root, dir, and final target identities still match the exact file we wrote.
        let verify_res: Result<(), WppError> = (|| {
            let (live_dir, _, live_dir_id) =
                walk_dir_chain(&pinned.root_path, Some(pinned.root_id), &pinned.rel_dir, false)?;
            if live_dir_id != pinned.dir_id {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "Windows attachment parent directory was replaced or moved during write",
                ));
            }
            let live_file = nt_open_relative(
                &live_dir,
                &target_wide,
                FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                FILE_ATTRIBUTE_NORMAL,
                FILE_OPEN,
                FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
            )
            .map_err(|status| {
                WppError::new(
                    WppErrorCode::PolicyDenied,
                    format!(
                        "written file missing at verified Windows destination (NTSTATUS 0x{:08x})",
                        status as u32
                    ),
                )
            })?;
            let (attrs, live_file_id) = query_handle_info(&live_file)?;
            if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || live_file_id != written_id {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "written file identity no longer matches verified Windows destination",
                ));
            }
            Ok(())
        })();

        if let Err(err) = verify_res {
            mark_handle_for_deletion(&tmp_handle);
            return Err(WppError::with_details(
                WppErrorCode::PolicyDenied,
                err.message,
                json!({
                    "reason": "path_identity_changed",
                    "path": pinned.display_path.to_string_lossy(),
                }),
            ));
        }

        Ok(())
    }
}

#[cfg(unix)]
mod unix_screenshot_io {
    use super::*;
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Component;

    fn to_cstring(bytes: &[u8]) -> Result<CString, WppError> {
        CString::new(bytes).map_err(|_| {
            WppError::new(
                WppErrorCode::PolicyDenied,
                "screenshot path contains embedded NUL byte",
            )
        })
    }

    fn fstat_fd(fd: RawFd) -> Result<libc::stat, WppError> {
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::fstat(fd, &mut st) };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                format!("failed inspecting screenshot file descriptor: {err}"),
            ));
        }
        Ok(st)
    }

    fn lstat_path(c_path: &CString) -> Result<libc::stat, WppError> {
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::lstat(c_path.as_ptr(), &mut st) };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                format!("failed inspecting screenshot directory path: {err}"),
            ));
        }
        Ok(st)
    }

    fn stat_dev_ino(st: &libc::stat) -> (u64, u64) {
        (st.st_dev as u64, st.st_ino as u64)
    }

    fn check_not_symlink_at(dir_fd: &OwnedFd, file_name: &str) -> Result<(), WppError> {
        let c_name = to_cstring(file_name.as_bytes())?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::fstatat(
                dir_fd.as_raw_fd(),
                c_name.as_ptr(),
                &mut st,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if rc == 0 {
            let ftype = st.st_mode & libc::S_IFMT;
            if ftype == libc::S_IFLNK || ftype != libc::S_IFREG {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "refusing to write screenshot over symlink or non-regular target",
                ));
            }
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ENOENT) {
            return Ok(());
        }
        Err(WppError::new(
            WppErrorCode::PolicyDenied,
            format!("unable to inspect screenshot target '{file_name}': {err}"),
        ))
    }

    /// Opens `canon_root` with `O_DIRECTORY | O_NOFOLLOW`, verifies its `(dev, ino)` identity
    /// against `lstat` (and `expected_root_dev_ino` if supplied), then walks `rel_dir`
    /// segment-by-segment using `openat(O_DIRECTORY | O_NOFOLLOW)`.
    fn open_verified_dir_chain(
        canon_root: &Path,
        expected_root_dev_ino: Option<(u64, u64)>,
        rel_dir: &Path,
    ) -> Result<(OwnedFd, (u64, u64), (u64, u64)), WppError> {
        let c_root = to_cstring(canon_root.as_os_str().as_bytes())?;
        let lstat_root = lstat_path(&c_root)?;
        if (lstat_root.st_mode & libc::S_IFMT) != libc::S_IFDIR {
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                "allowed screenshot root is not a real directory (or is a symlink)",
            ));
        }
        let lstat_root_id = stat_dev_ino(&lstat_root);
        if let Some(exp) = expected_root_dev_ino {
            if lstat_root_id != exp {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "allowed screenshot root directory identity changed",
                ));
            }
        }

        let root_raw = unsafe {
            libc::open(
                c_root.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if root_raw < 0 {
            let err = std::io::Error::last_os_error();
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                format!("failed opening allowed root directory with O_NOFOLLOW: {err}"),
            ));
        }
        let mut cur_fd = unsafe { OwnedFd::from_raw_fd(root_raw) };
        let fstat_root = fstat_fd(cur_fd.as_raw_fd())?;
        if (fstat_root.st_mode & libc::S_IFMT) != libc::S_IFDIR {
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                "opened screenshot root fd is not a directory",
            ));
        }
        let root_dev_ino = stat_dev_ino(&fstat_root);
        if root_dev_ino != lstat_root_id {
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                "screenshot root directory (dev, ino) changed during open",
            ));
        }
        if let Some(exp) = expected_root_dev_ino {
            if root_dev_ino != exp {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "screenshot root directory (dev, ino) mismatch",
                ));
            }
        }

        for comp in rel_dir.components() {
            match comp {
                Component::CurDir => continue,
                Component::Normal(seg) => {
                    let c_seg = to_cstring(seg.as_bytes())?;
                    let next_raw = unsafe {
                        libc::openat(
                            cur_fd.as_raw_fd(),
                            c_seg.as_ptr(),
                            libc::O_RDONLY
                                | libc::O_DIRECTORY
                                | libc::O_NOFOLLOW
                                | libc::O_CLOEXEC,
                        )
                    };
                    if next_raw < 0 {
                        let err = std::io::Error::last_os_error();
                        return Err(WppError::new(
                            WppErrorCode::PolicyDenied,
                            format!(
                                "refusing screenshot directory segment '{}' (symlink or inaccessible): {err}",
                                seg.to_string_lossy()
                            ),
                        ));
                    }
                    cur_fd = unsafe { OwnedFd::from_raw_fd(next_raw) };
                }
                _ => {
                    return Err(WppError::new(
                        WppErrorCode::PolicyDenied,
                        "screenshot path contains forbidden non-normal directory component",
                    ));
                }
            }
        }

        let dir_st = fstat_fd(cur_fd.as_raw_fd())?;
        let dir_dev_ino = stat_dev_ino(&dir_st);
        Ok((cur_fd, root_dev_ino, dir_dev_ino))
    }

    /// Walks `rel_dir` segment-by-segment starting from `canon_root` using `O_DIRECTORY | O_NOFOLLOW`
    /// so no intermediate symlink inside the project root can ever be traversed, and returns the
    /// pinned directory fd along with verified `(dev, ino)` identities.
    pub(super) fn pin_dir_under_root(
        canon_root: &Path,
        rel_dir: &Path,
        file_name: &str,
        display_path: PathBuf,
    ) -> Result<PinnedScreenshotTarget, WppError> {
        let (cur_fd, root_dev_ino, dir_dev_ino) =
            open_verified_dir_chain(canon_root, None, rel_dir)?;
        check_not_symlink_at(&cur_fd, file_name)?;

        Ok(PinnedScreenshotTarget {
            dir_fd: cur_fd,
            dir_dev_ino,
            root_path: canon_root.to_path_buf(),
            root_dev_ino,
            rel_dir: rel_dir.to_path_buf(),
            file_name: file_name.to_string(),
            display_path,
        })
    }

    /// Walks `rel_dir` under `canon_root`, creating missing directory segments via `mkdirat(0o700)`
    /// and opening every segment strictly with `O_DIRECTORY | O_NOFOLLOW` so symlinks are never
    /// traversed or created over.
    pub(super) fn pin_or_create_dir_under_root(
        canon_root: &Path,
        rel_dir: &Path,
        file_name: &str,
        display_path: PathBuf,
    ) -> Result<PinnedScreenshotTarget, WppError> {
        let (mut cur_fd, root_dev_ino, _) =
            open_verified_dir_chain(canon_root, None, Path::new(""))?;

        for comp in rel_dir.components() {
            match comp {
                Component::CurDir => continue,
                Component::Normal(seg) => {
                    let c_seg = to_cstring(seg.as_bytes())?;
                    let mk_rc = unsafe { libc::mkdirat(cur_fd.as_raw_fd(), c_seg.as_ptr(), 0o700) };
                    if mk_rc != 0 {
                        let err = std::io::Error::last_os_error();
                        if err.raw_os_error() != Some(libc::EEXIST) {
                            return Err(WppError::new(
                                WppErrorCode::StorageError,
                                format!(
                                    "failed creating directory segment '{}': {err}",
                                    seg.to_string_lossy()
                                ),
                            ));
                        }
                    }
                    let next_raw = unsafe {
                        libc::openat(
                            cur_fd.as_raw_fd(),
                            c_seg.as_ptr(),
                            libc::O_RDONLY
                                | libc::O_DIRECTORY
                                | libc::O_NOFOLLOW
                                | libc::O_CLOEXEC,
                        )
                    };
                    if next_raw < 0 {
                        let err = std::io::Error::last_os_error();
                        return Err(WppError::new(
                            WppErrorCode::PolicyDenied,
                            format!(
                                "refusing attachment directory segment '{}' (symlink or inaccessible): {err}",
                                seg.to_string_lossy()
                            ),
                        ));
                    }
                    cur_fd = unsafe { OwnedFd::from_raw_fd(next_raw) };
                }
                _ => {
                    return Err(WppError::new(
                        WppErrorCode::PolicyDenied,
                        "attachment path contains forbidden non-normal directory component",
                    ));
                }
            }
        }

        let dir_st = fstat_fd(cur_fd.as_raw_fd())?;
        let dir_dev_ino = stat_dev_ino(&dir_st);
        check_not_symlink_at(&cur_fd, file_name)?;

        Ok(PinnedScreenshotTarget {
            dir_fd: cur_fd,
            dir_dev_ino,
            root_path: canon_root.to_path_buf(),
            root_dev_ino,
            rel_dir: rel_dir.to_path_buf(),
            file_name: file_name.to_string(),
            display_path,
        })
    }

    pub(super) fn pin_project_output(
        raw_out: &str,
        policy_ctx: &PolicyContext,
    ) -> Result<PinnedScreenshotTarget, WppError> {
        let validated_target = evaluate_screenshot_output_path(raw_out, policy_ctx)?;
        let file_name = validated_target
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| {
                WppError::new(WppErrorCode::InvalidRequest, "invalid screenshot file name")
            })?
            .to_string();
        let validated_parent = validated_target.parent().ok_or_else(|| {
            WppError::new(WppErrorCode::PolicyDenied, "screenshot path missing parent")
        })?;

        let expanded = match policy_ctx.home_dir.as_deref() {
            Some(home) => expand_tilde(raw_out.trim(), home),
            None => PathBuf::from(raw_out.trim()),
        };
        let raw_parent = expanded.parent().unwrap_or(validated_parent);

        for allowed_root in &policy_ctx.allowed_local_roots {
            let Ok(canon_root) = std::fs::canonicalize(allowed_root) else {
                continue;
            };
            if canon_root.parent().is_none() || !validated_parent.starts_with(&canon_root) {
                continue;
            }
            // Match the caller's raw parent against the allowed root (or an OS-level prefix alias
            // such as `/tmp` -> `/private/tmp` whose directory entry itself is not a symlink),
            // so every relative segment under the project root is walked via `O_NOFOLLOW`.
            let rel_dir: PathBuf = if let Ok(r) = raw_parent.strip_prefix(allowed_root) {
                r.to_path_buf()
            } else if let Ok(r) = raw_parent.strip_prefix(&canon_root) {
                r.to_path_buf()
            } else if let Some(matched_anc) = raw_parent.ancestors().find(|anc| {
                std::fs::symlink_metadata(anc)
                    .map(|m| !m.file_type().is_symlink())
                    .unwrap_or(false)
                    && std::fs::canonicalize(anc)
                        .map(|c| c == canon_root)
                        .unwrap_or(false)
            }) {
                raw_parent
                    .strip_prefix(matched_anc)
                    .map(|p| p.to_path_buf())
                    .map_err(|_| {
                        WppError::new(
                            WppErrorCode::PolicyDenied,
                            "screenshot parent directory is outside allowed project root",
                        )
                    })?
            } else {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "screenshot parent path traverses a symlink outside allowed project root",
                ));
            };

            return pin_dir_under_root(&canon_root, &rel_dir, &file_name, validated_target);
        }

        Err(WppError::new(
            WppErrorCode::PolicyDenied,
            "screenshot output path is outside allowed project roots",
        ))
    }

    pub(super) fn pin_default_output(
        base_dir: &Path,
        file_name: &str,
    ) -> Result<PinnedScreenshotTarget, WppError> {
        let canon_base = std::fs::canonicalize(base_dir).map_err(|e| {
            WppError::new(
                WppErrorCode::StorageError,
                format!("failed resolving default screenshot dir: {e}"),
            )
        })?;
        pin_dir_under_root(&canon_base, Path::new(""), file_name, canon_base.join(file_name))
    }

    pub(super) fn write_pinned_atomic(
        pinned: &PinnedScreenshotTarget,
        bytes: &[u8],
    ) -> Result<(), WppError> {
        check_not_symlink_at(&pinned.dir_fd, &pinned.file_name)?;
        let c_target = to_cstring(pinned.file_name.as_bytes())?;

        let mut created: Option<(CString, std::fs::File)> = None;
        let mut last_err: Option<std::io::Error> = None;
        for _ in 0..8 {
            let mut rand_bytes = [0u8; 8];
            rand::thread_rng().fill_bytes(&mut rand_bytes);
            let nonce = PERSIST_TEMP_NONCE.fetch_add(1, Ordering::Relaxed);
            let tmp_name = format!(
                ".workbench-shot-{}-{}-{:016x}.tmp",
                std::process::id(),
                nonce,
                u64::from_le_bytes(rand_bytes)
            );
            let c_tmp = to_cstring(tmp_name.as_bytes())?;
            let fd = unsafe {
                libc::openat(
                    pinned.dir_fd.as_raw_fd(),
                    c_tmp.as_ptr(),
                    libc::O_WRONLY
                        | libc::O_CREAT
                        | libc::O_EXCL
                        | libc::O_NOFOLLOW
                        | libc::O_CLOEXEC,
                    0o600 as libc::c_uint,
                )
            };
            if fd >= 0 {
                let file = unsafe { std::fs::File::from_raw_fd(fd) };
                created = Some((c_tmp, file));
                break;
            }
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EEXIST) {
                last_err = Some(err);
                continue;
            }
            return Err(WppError::new(
                WppErrorCode::StorageError,
                format!("failed creating temporary screenshot via openat: {err}"),
            ));
        }

        let Some((c_tmp, mut file)) = created else {
            return Err(WppError::new(
                WppErrorCode::StorageError,
                format!("exhausted unique temp screenshot attempts: {last_err:?}"),
            ));
        };

        let unlink_tmp = |c_name: &CString| unsafe {
            let _ = libc::unlinkat(pinned.dir_fd.as_raw_fd(), c_name.as_ptr(), 0);
        };

        if let Err(e) = file.set_permissions(std::fs::Permissions::from_mode(0o600)) {
            drop(file);
            unlink_tmp(&c_tmp);
            return Err(WppError::new(
                WppErrorCode::StorageError,
                format!("failed setting 0600 permissions on temp screenshot fd: {e}"),
            ));
        }

        if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
            drop(file);
            unlink_tmp(&c_tmp);
            return Err(WppError::new(
                WppErrorCode::StorageError,
                format!("failed writing temporary screenshot: {e}"),
            ));
        }
        let written_st = match fstat_fd(file.as_raw_fd()) {
            Ok(st) => st,
            Err(err) => {
                drop(file);
                unlink_tmp(&c_tmp);
                return Err(err);
            }
        };
        let written_dev_ino = stat_dev_ino(&written_st);
        drop(file);

        if let Err(err) = check_not_symlink_at(&pinned.dir_fd, &pinned.file_name) {
            unlink_tmp(&c_tmp);
            return Err(err);
        }

        let rc = unsafe {
            libc::renameat(
                pinned.dir_fd.as_raw_fd(),
                c_tmp.as_ptr(),
                pinned.dir_fd.as_raw_fd(),
                c_target.as_ptr(),
            )
        };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            unlink_tmp(&c_tmp);
            return Err(WppError::new(
                WppErrorCode::StorageError,
                format!("failed atomically replacing screenshot via renameat: {err}"),
            ));
        }

        // Post-renameat verification: re-walk root -> rel_dir -> file_name with O_NOFOLLOW and
        // confirm the returned path STILL resolves inside the verified project root to the exact
        // `(dev, ino)` we just wrote (rejecting parent-directory rename / swap mid-capture).
        let verify_res: Result<(), WppError> = (|| {
            let (live_dir_fd, _live_root_id, live_dir_id) = open_verified_dir_chain(
                &pinned.root_path,
                Some(pinned.root_dev_ino),
                &pinned.rel_dir,
            )?;
            if live_dir_id != pinned.dir_dev_ino {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "screenshot parent directory was replaced or moved during capture",
                ));
            }
            let mut st: libc::stat = unsafe { std::mem::zeroed() };
            let fstatat_rc = unsafe {
                libc::fstatat(
                    live_dir_fd.as_raw_fd(),
                    c_target.as_ptr(),
                    &mut st,
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            };
            if fstatat_rc != 0 {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "screenshot path no longer exists at verified destination after rename",
                ));
            }
            let ftype = st.st_mode & libc::S_IFMT;
            if ftype != libc::S_IFREG || stat_dev_ino(&st) != written_dev_ino {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "screenshot destination file (dev, ino) no longer matches written screenshot",
                ));
            }
            let canon_written = std::fs::canonicalize(&pinned.display_path).map_err(|e| {
                WppError::new(
                    WppErrorCode::PolicyDenied,
                    format!("screenshot path could not be verified inside project root: {e}"),
                )
            })?;
            if !canon_written.starts_with(&pinned.root_path) {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "screenshot path escaped allowed project root after write",
                ));
            }
            Ok(())
        })();

        if let Err(err) = verify_res {
            // Best-effort cleanup of the inode we just placed in the moved/replaced directory.
            let mut st: libc::stat = unsafe { std::mem::zeroed() };
            let st_rc = unsafe {
                libc::fstatat(
                    pinned.dir_fd.as_raw_fd(),
                    c_target.as_ptr(),
                    &mut st,
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            };
            if st_rc == 0 && stat_dev_ino(&st) == written_dev_ino {
                unsafe {
                    let _ = libc::unlinkat(pinned.dir_fd.as_raw_fd(), c_target.as_ptr(), 0);
                }
            }
            return Err(WppError::with_details(
                WppErrorCode::PolicyDenied,
                err.message,
                json!({
                    "reason": "path_identity_changed",
                    "path": pinned.display_path.to_string_lossy(),
                }),
            ));
        }

        Ok(())
    }
}

fn pin_project_screenshot_target(
    raw_out: &str,
    policy_ctx: &PolicyContext,
) -> Result<PinnedScreenshotTarget, WppError> {
    #[cfg(unix)]
    {
        unix_screenshot_io::pin_project_output(raw_out, policy_ctx)
    }
    #[cfg(windows)]
    {
        win_screenshot_io::pin_project_output(raw_out, policy_ctx)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let target = evaluate_screenshot_output_path(raw_out, policy_ctx)?;
        Ok(PinnedScreenshotTarget {
            display_path: target.clone(),
            target_path: target,
        })
    }
}

fn pin_default_screenshot_target(
    base_dir: &Path,
    file_name: &str,
) -> Result<PinnedScreenshotTarget, WppError> {
    #[cfg(unix)]
    {
        unix_screenshot_io::pin_default_output(base_dir, file_name)
    }
    #[cfg(windows)]
    {
        win_screenshot_io::pin_default_output(base_dir, file_name)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let target = base_dir.join(file_name);
        Ok(PinnedScreenshotTarget {
            display_path: target.clone(),
            target_path: target,
        })
    }
}

/// Windows `FILE_ATTRIBUTE_REPARSE_POINT` bitmask (covers symlinks, NTFS directory junctions,
/// mount points, and AppExecLinks).
#[cfg_attr(unix, allow(dead_code))]
pub(crate) const WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

#[cfg_attr(unix, allow(dead_code))]
pub(crate) fn is_windows_reparse_point_attr(attrs: u32) -> bool {
    (attrs & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) != 0
}

#[cfg_attr(unix, allow(dead_code))]
pub(crate) fn is_metadata_symlink_or_reparse(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if is_windows_reparse_point_attr(meta.file_attributes()) {
            return true;
        }
    }
    false
}

/// Segment-by-segment safe directory preparation for non-Unix platforms (including Windows),
/// rejecting symlinks, NTFS directory junctions / reparse points, non-normal path components,
/// and canonical escapes outside `canon_root`.
#[cfg_attr(unix, allow(dead_code))]
pub(crate) fn prepare_safe_attachment_path_non_unix(
    canon_root: &Path,
    rel_dir: &Path,
    file_name: &str,
) -> Result<PathBuf, WppError> {
    use std::path::Component;

    let root_meta = std::fs::symlink_metadata(canon_root).map_err(|e| {
        WppError::new(
            WppErrorCode::PolicyDenied,
            format!("unable to inspect attachment root directory: {e}"),
        )
    })?;
    if is_metadata_symlink_or_reparse(&root_meta) || !root_meta.is_dir() {
        return Err(WppError::new(
            WppErrorCode::PolicyDenied,
            "refusing attachment root that is a symlink, reparse point, or non-directory",
        ));
    }

    let mut cur = canon_root.to_path_buf();
    for comp in rel_dir.components() {
        match comp {
            Component::CurDir => continue,
            Component::Normal(seg) => {
                cur.push(seg);
                match std::fs::symlink_metadata(&cur) {
                    Ok(meta) => {
                        if is_metadata_symlink_or_reparse(&meta) || !meta.is_dir() {
                            return Err(WppError::new(
                                WppErrorCode::PolicyDenied,
                                format!(
                                    "refusing attachment directory segment '{}' (symlink, reparse point, or non-directory)",
                                    seg.to_string_lossy()
                                ),
                            ));
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        std::fs::create_dir(&cur).map_err(|err| {
                            WppError::new(
                                WppErrorCode::StorageError,
                                format!(
                                    "failed creating attachment directory segment '{}': {err}",
                                    seg.to_string_lossy()
                                ),
                            )
                        })?;
                        let created_meta = std::fs::symlink_metadata(&cur).map_err(|err| {
                            WppError::new(
                                WppErrorCode::PolicyDenied,
                                format!("unable to verify created directory segment: {err}"),
                            )
                        })?;
                        if is_metadata_symlink_or_reparse(&created_meta) || !created_meta.is_dir() {
                            return Err(WppError::new(
                                WppErrorCode::PolicyDenied,
                                format!(
                                    "created attachment segment '{}' is a symlink or reparse point",
                                    seg.to_string_lossy()
                                ),
                            ));
                        }
                    }
                    Err(e) => {
                        return Err(WppError::new(
                            WppErrorCode::PolicyDenied,
                            format!(
                                "unable to inspect attachment directory segment '{}': {e}",
                                seg.to_string_lossy()
                            ),
                        ));
                    }
                }
            }
            _ => {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "attachment path contains forbidden non-normal directory component",
                ));
            }
        }
    }

    let canon_dir = std::fs::canonicalize(&cur).map_err(|e| {
        WppError::new(
            WppErrorCode::PolicyDenied,
            format!("unable to canonicalize attachment directory: {e}"),
        )
    })?;
    if !canon_dir.starts_with(canon_root) {
        return Err(WppError::new(
            WppErrorCode::PolicyDenied,
            "attachment directory resolves outside allowed root boundary",
        ));
    }

    let target = canon_dir.join(file_name);
    match std::fs::symlink_metadata(&target) {
        Ok(meta) => {
            if is_metadata_symlink_or_reparse(&meta) || !meta.is_file() {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "refusing to write attachment over symlink, reparse point, or non-regular target",
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                format!("unable to inspect attachment target: {e}"),
            ));
        }
    }

    Ok(target)
}

fn pin_or_create_attachment_target(
    canon_root: &Path,
    rel_dir: &Path,
    file_name: &str,
) -> Result<PinnedScreenshotTarget, WppError> {
    let display_path = canon_root.join(rel_dir).join(file_name);
    #[cfg(unix)]
    {
        unix_screenshot_io::pin_or_create_dir_under_root(
            canon_root,
            rel_dir,
            file_name,
            display_path,
        )
    }
    #[cfg(windows)]
    {
        win_screenshot_io::pin_or_create_under_root(
            canon_root,
            rel_dir,
            file_name,
            display_path,
            true,
        )
    }
    #[cfg(not(any(unix, windows)))]
    {
        let verified_target =
            prepare_safe_attachment_path_non_unix(canon_root, rel_dir, file_name)?;
        Ok(PinnedScreenshotTarget {
            display_path: verified_target.clone(),
            target_path: verified_target,
        })
    }
}

fn write_pinned_screenshot_atomic(
    pinned: &PinnedScreenshotTarget,
    bytes: &[u8],
) -> Result<(), WppError> {
    #[cfg(unix)]
    {
        unix_screenshot_io::write_pinned_atomic(pinned, bytes)
    }
    #[cfg(windows)]
    {
        win_screenshot_io::write_pinned_atomic(pinned, bytes)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let Some(parent) = pinned.target_path.parent() else {
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                "screenshot path has no parent directory",
            ));
        };
        let parent_meta = std::fs::symlink_metadata(parent).map_err(|e| {
            WppError::new(
                WppErrorCode::PolicyDenied,
                format!("unable to verify screenshot parent directory: {e}"),
            )
        })?;
        if is_metadata_symlink_or_reparse(&parent_meta) || !parent_meta.is_dir() {
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                "refusing screenshot write into symlink or reparse point directory",
            ));
        }
        if let Ok(existing_meta) = std::fs::symlink_metadata(&pinned.target_path) {
            if is_metadata_symlink_or_reparse(&existing_meta) || !existing_meta.is_file() {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "refusing screenshot overwrite of symlink or reparse point",
                ));
            }
        }
        let mut rand_bytes = [0u8; 8];
        rand::thread_rng().fill_bytes(&mut rand_bytes);
        let nonce = PERSIST_TEMP_NONCE.fetch_add(1, Ordering::Relaxed);
        let tmp_path = parent.join(format!(
            ".workbench-shot-{}-{}-{:016x}.tmp",
            std::process::id(),
            nonce,
            u64::from_le_bytes(rand_bytes)
        ));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| {
                WppError::new(
                    WppErrorCode::StorageError,
                    format!("failed creating temporary screenshot: {e}"),
                )
            })?;
        if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = std::fs::remove_file(&tmp_path);
            return Err(WppError::new(
                WppErrorCode::StorageError,
                format!("failed writing temporary screenshot: {e}"),
            ));
        }
        drop(file);
        if let Err(e) = std::fs::rename(&tmp_path, &pinned.target_path) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(WppError::new(
                WppErrorCode::StorageError,
                format!("failed atomically replacing screenshot: {e}"),
            ));
        }
        Ok(())
    }
}

fn load_persisted_state(path: &Path) -> PersistedWorkbenchState {
    let Ok(raw) = std::fs::read(path) else {
        return PersistedWorkbenchState::default();
    };
    if let Ok(state) = serde_json::from_slice::<PersistedWorkbenchState>(&raw) {
        return state;
    }
    if let Ok(legacy_sessions) = serde_json::from_slice::<Vec<PageSession>>(&raw) {
        return PersistedWorkbenchState {
            v: PERSISTED_STATE_VERSION,
            sessions: legacy_sessions,
            pending_events: Vec::new(),
        };
    }
    PersistedWorkbenchState::default()
}

struct WorkbenchRegistry {
    sessions: HashMap<String, PageSession>,
    order: Vec<String>,
    resolved_env: Option<ResolvedEnv>,
    project_local_roots: HashMap<String, Vec<PathBuf>>,
    global_allowed_external_hosts: HashSet<String>,
    project_allowed_external_hosts: HashMap<String, HashSet<String>>,
    /// External hosts explicitly entered by a human in a specific browser tab (allows WKWebView
    /// rendering for human browsing without auto-approving external domains for Agent D3 ops).
    session_human_allowed_hosts: HashMap<String, HashSet<String>>,
    /// Per-session ref -> epoch map issued by `snapshot`, enforcing strict `stale_ref` across
    /// any navigation or reload.
    session_ref_epochs: HashMap<String, HashMap<String, u64>>,
    /// Monotonically increasing ref counter base per session so refs are never reused after nav.
    session_next_ref_seq: HashMap<String, u64>,
    host_role: HostRole,
    sessions_store_path: Option<PathBuf>,
}

impl WorkbenchRegistry {
    fn new() -> Self {
        Self {
            sessions: HashMap::new(),
            order: Vec::new(),
            resolved_env: None,
            project_local_roots: HashMap::new(),
            global_allowed_external_hosts: HashSet::new(),
            project_allowed_external_hosts: HashMap::new(),
            session_human_allowed_hosts: HashMap::new(),
            session_ref_epochs: HashMap::new(),
            session_next_ref_seq: HashMap::new(),
            host_role: HostRole::Gui,
            sessions_store_path: None,
        }
    }

    fn allowed_local_roots_for_project(&self, project_slug: Option<&str>) -> Vec<PathBuf> {
        let Some(slug) = normalize_project_slug(project_slug) else {
            return Vec::new();
        };
        let mut roots = Vec::new();
        let mut push_canon = |cand: &Path| {
            if let Ok(canon) = std::fs::canonicalize(cand) {
                if canon.parent().is_some() && !roots.contains(&canon) {
                    roots.push(canon);
                }
            }
        };

        if let Some(ref env) = self.resolved_env {
            for r in collect_project_local_roots(env, Some(&slug)) {
                push_canon(&r);
            }
        }
        let key = canonical_slug_key(&slug);
        if let Some(extra) = self.project_local_roots.get(&key) {
            for r in extra {
                push_canon(r);
            }
        }
        roots
    }

    fn build_policy_context(&self, project_slug: Option<&str>) -> PolicyContext {
        let allowed_local_roots = self.allowed_local_roots_for_project(project_slug);
        let home_dir = self.resolved_env.as_ref().map(|e| e.home_dir.clone());

        let mut allowed_external_hosts = self.global_allowed_external_hosts.clone();
        if let Some(slug) = project_slug {
            let key = canonical_slug_key(slug);
            if let Some(proj_hosts) = self.project_allowed_external_hosts.get(&key) {
                allowed_external_hosts.extend(proj_hosts.iter().cloned());
            }
        }

        PolicyContext {
            allowed_local_roots,
            allowed_external_hosts,
            home_dir,
        }
    }

    fn ordered_sessions(&self) -> Vec<PageSession> {
        self.order
            .iter()
            .filter_map(|id| self.sessions.get(id).cloned())
            .collect()
    }
}

struct PendingWorkbenchEvents {
    listener_ready: bool,
    queue: VecDeque<Value>,
}

/// RAII guard tracking an active remote GUI `subscribe` connection on a primary host (e.g. daemon).
pub struct GuiSubscriberGuard {
    manager: Arc<WorkbenchManager>,
}

impl Drop for GuiSubscriberGuard {
    fn drop(&mut self) {
        self.manager
            .remote_gui_subscribers
            .fetch_sub(1, Ordering::SeqCst);
    }
}

/// Forwarded Layer 2 RPC envelope from a primary host (e.g. `dudu-daemon`) to an attached
/// remote GUI follower subscriber over `workbench.sock`.
pub struct RemoteL2Envelope {
    pub req_id: String,
    pub request: WppRequest,
}

struct RemoteL2Bridge {
    id: u64,
    authenticated: bool,
    tx: mpsc::UnboundedSender<RemoteL2Envelope>,
    inflight: Arc<Mutex<HashMap<String, oneshot::Sender<WppResponse>>>>,
}

/// RAII guard for a remote GUI follower's Layer 2 RPC bridge on a primary host.
pub struct RemoteL2Guard {
    manager: Arc<WorkbenchManager>,
    bridge_id: u64,
}

impl Drop for RemoteL2Guard {
    fn drop(&mut self) {
        if let Ok(mut slot) = self.manager.remote_l2_bridge.lock() {
            if slot.as_ref().is_some_and(|b| b.id == self.bridge_id) {
                if let Some(bridge) = slot.take() {
                    if let Ok(mut inflight) = bridge.inflight.lock() {
                        inflight.clear();
                    }
                }
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchFrameElement {
    #[serde(rename = "ref")]
    pub element_ref: String,
    pub role: String,
    #[serde(default)]
    pub name: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchFramePayload {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_slug: Option<String>,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub epoch: u64,
    pub width: u32,
    pub height: u32,
    pub viewport_width: u32,
    pub viewport_height: u32,
    pub captured_at_ms: u64,
    pub masked: bool,
    pub stale: bool,
    pub mime_type: String,
    pub image_data_url: String,
    #[serde(default)]
    pub elements: Vec<WorkbenchFrameElement>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorSessionSummary {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_slug: Option<String>,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub epoch: u64,
    pub owner: String,
    pub lease: LeaseState,
    pub updated_at_ms: u64,
    pub has_live_view: bool,
    pub has_cached_frame: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_captured_at_ms: Option<u64>,
}

/// Trusted internal daemon <-> GUI mirror frame capture RPC request.
/// Deliberately separate from public WPP Layer 2 ops so ordinary WPP Agent clients
/// can never invoke human mirror capture or bypass D3 policy/audit boundaries.
pub struct MirrorFrameRpcRequest {
    pub req_id: String,
    pub session_id: String,
    pub refresh: bool,
    pub include_snapshot: bool,
}

type MirrorFrameRpcReply = Result<WorkbenchFramePayload, WppError>;

struct RemoteMirrorBridge {
    id: u64,
    tx: mpsc::UnboundedSender<MirrorFrameRpcRequest>,
    inflight: Arc<Mutex<HashMap<String, oneshot::Sender<MirrorFrameRpcReply>>>>,
}

/// RAII guard for the trusted daemon <-> GUI internal mirror frame bridge (works in BOTH
/// startup orders: daemon-primary -> GUI-follower AND daemon-follower -> GUI-primary).
pub struct RemoteMirrorGuard {
    manager: Arc<WorkbenchManager>,
    bridge_id: u64,
}

impl Drop for RemoteMirrorGuard {
    fn drop(&mut self) {
        if let Ok(mut slot) = self.manager.remote_mirror_bridge.lock() {
            if slot.as_ref().is_some_and(|b| b.id == self.bridge_id) {
                if let Some(bridge) = slot.take() {
                    if let Ok(mut inflight) = bridge.inflight.lock() {
                        inflight.clear();
                    }
                }
            }
        }
    }
}

/// Upstream UI session mutation pushed from a GUI follower to a Daemon primary.
pub enum FollowerSessionSyncOp {
    Upsert(PageSession),
    Remove(String),
}

struct FollowerSessionSyncChannel {
    id: u64,
    tx: mpsc::UnboundedSender<FollowerSessionSyncOp>,
}

pub struct FollowerSessionSyncGuard {
    manager: Arc<WorkbenchManager>,
    channel_id: u64,
}

impl Drop for FollowerSessionSyncGuard {
    fn drop(&mut self) {
        if let Ok(mut slot) = self.manager.follower_session_sync.lock() {
            if slot.as_ref().is_some_and(|c| c.id == self.channel_id) {
                slot.take();
            }
        }
    }
}

pub struct WorkbenchManager {
    instance_id: String,
    event_bus: EventBus,
    registry: Mutex<WorkbenchRegistry>,
    pending_events: Mutex<PendingWorkbenchEvents>,
    /// Serializes snapshot capture + atomic disk writes so concurrent mutations
    /// can never overwrite a newer persisted state with an older snapshot.
    persist_lock: Mutex<()>,
    page_host: Mutex<Option<Arc<dyn PageHost>>>,
    remote_l2_bridge: Mutex<Option<RemoteL2Bridge>>,
    /// Trusted internal daemon <-> GUI mirror frame forwarding bridge (both startup orders).
    remote_mirror_bridge: Mutex<Option<RemoteMirrorBridge>>,
    /// Upstream channel used by a GUI follower to replicate manual UI sessions to a Daemon primary.
    follower_session_sync: Mutex<Option<FollowerSessionSyncChannel>>,
    rate_windows: Mutex<HashMap<String, VecDeque<Instant>>>,
    /// Per-session async mutex serializing `maskSecrets(true) -> take_screenshot -> maskSecrets(false)`
    /// so concurrent screenshots on the same session can never unmask each other prematurely.
    screenshot_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Bounded in-memory cache of the latest masked frames per session for D2 Web/iOS Mirror.
    mirror_frames: Mutex<HashMap<String, WorkbenchFramePayload>>,
    /// Tracks the last `epoch` for which `on_native_page_load` emitted a `page: load`
    /// completion event per session so duplicate `Finished` callbacks never spam EventBus.
    last_loaded_epoch: Mutex<HashMap<String, u64>>,
    remote_gui_subscribers: AtomicUsize,
    event_seq: AtomicU64,
    socket_started: AtomicBool,
}

impl WorkbenchManager {
    pub fn new(event_bus: EventBus) -> Self {
        Self {
            instance_id: generate_instance_id(),
            event_bus,
            registry: Mutex::new(WorkbenchRegistry::new()),
            pending_events: Mutex::new(PendingWorkbenchEvents {
                listener_ready: false,
                queue: VecDeque::with_capacity(16),
            }),
            persist_lock: Mutex::new(()),
            page_host: Mutex::new(None),
            remote_l2_bridge: Mutex::new(None),
            remote_mirror_bridge: Mutex::new(None),
            follower_session_sync: Mutex::new(None),
            rate_windows: Mutex::new(HashMap::new()),
            screenshot_locks: Mutex::new(HashMap::new()),
            mirror_frames: Mutex::new(HashMap::new()),
            last_loaded_epoch: Mutex::new(HashMap::new()),
            remote_gui_subscribers: AtomicUsize::new(0),
            event_seq: AtomicU64::new(0),
            socket_started: AtomicBool::new(false),
        }
    }

    fn screenshot_lock_for(&self, session_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut guard = self
            .screenshot_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    pub fn attach_page_host(&self, host: Arc<dyn PageHost>) {
        if let Ok(mut slot) = self.page_host.lock() {
            *slot = Some(host);
        }
    }

    pub fn page_host(&self) -> Option<Arc<dyn PageHost>> {
        self.page_host.lock().ok().and_then(|g| g.clone())
    }

    pub fn native_capabilities(&self) -> NativeCapabilities {
        self.page_host()
            .map(|h| h.capabilities())
            .unwrap_or_default()
    }

    pub async fn close_all_native_views(&self) {
        if let Some(host) = self.page_host() {
            let _ = host.close_all().await;
        }
    }

    pub fn has_remote_l2_bridge(&self) -> bool {
        self.remote_l2_bridge
            .lock()
            .ok()
            .is_some_and(|slot| slot.is_some())
    }

    pub fn has_remote_mirror_bridge(&self) -> bool {
        self.remote_mirror_bridge
            .lock()
            .ok()
            .is_some_and(|slot| slot.is_some())
    }

    /// Registers a trusted internal daemon <-> GUI mirror frame forwarding bridge.
    pub fn register_remote_mirror_bridge(
        self: &Arc<Self>,
    ) -> (
        mpsc::UnboundedReceiver<MirrorFrameRpcRequest>,
        Arc<Mutex<HashMap<String, oneshot::Sender<MirrorFrameRpcReply>>>>,
        RemoteMirrorGuard,
    ) {
        let (tx, rx) = mpsc::unbounded_channel();
        let inflight = Arc::new(Mutex::new(HashMap::new()));
        let bridge_id = REMOTE_L2_REQ_SEQ.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut slot) = self.remote_mirror_bridge.lock() {
            *slot = Some(RemoteMirrorBridge {
                id: bridge_id,
                tx,
                inflight: inflight.clone(),
            });
        }
        (
            rx,
            inflight,
            RemoteMirrorGuard {
                manager: self.clone(),
                bridge_id,
            },
        )
    }

    /// Registers the GUI follower's upstream session-sync channel to the Daemon primary.
    pub fn register_follower_session_sync(
        self: &Arc<Self>,
    ) -> (
        mpsc::UnboundedReceiver<FollowerSessionSyncOp>,
        FollowerSessionSyncGuard,
    ) {
        let (tx, rx) = mpsc::unbounded_channel();
        let channel_id = REMOTE_L2_REQ_SEQ.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut slot) = self.follower_session_sync.lock() {
            *slot = Some(FollowerSessionSyncChannel { id: channel_id, tx });
        }
        (
            rx,
            FollowerSessionSyncGuard {
                manager: self.clone(),
                channel_id,
            },
        )
    }

    async fn forward_mirror_frame_to_gui(
        &self,
        session_id: &str,
        refresh: bool,
        include_snapshot: bool,
        timeout: Duration,
    ) -> Option<MirrorFrameRpcReply> {
        let (tx, inflight) = {
            let guard = self.remote_mirror_bridge.lock().ok()?;
            let bridge = guard.as_ref()?;
            (bridge.tx.clone(), bridge.inflight.clone())
        };
        let req_id = format!(
            "mfwd-{}",
            REMOTE_L2_REQ_SEQ.fetch_add(1, Ordering::SeqCst)
        );
        let (resp_tx, resp_rx) = oneshot::channel();
        if let Ok(mut map) = inflight.lock() {
            map.insert(req_id.clone(), resp_tx);
        }
        if tx
            .send(MirrorFrameRpcRequest {
                req_id: req_id.clone(),
                session_id: session_id.to_string(),
                refresh,
                include_snapshot,
            })
            .is_err()
        {
            if let Ok(mut map) = inflight.lock() {
                map.remove(&req_id);
            }
            return None;
        }
        match tokio::time::timeout(timeout, resp_rx).await {
            Ok(Ok(reply)) => Some(reply),
            Ok(Err(_)) => Some(Err(WppError::new(
                WppErrorCode::NoViewer,
                "GUI mirror peer disconnected while capturing frame",
            ))),
            Err(_) => {
                if let Ok(mut map) = inflight.lock() {
                    map.remove(&req_id);
                }
                Some(Err(WppError::new(
                    WppErrorCode::Timeout,
                    format!(
                        "timed out waiting for GUI mirror frame after {}ms",
                        timeout.as_millis()
                    ),
                )))
            }
        }
    }

    /// Upserts a UI session pushed upstream from a trusted GUI follower into a Daemon primary's
    /// session registry (and persists to disk if a session store is configured).
    pub fn upsert_replicated_ui_session(&self, sess: PageSession) {
        let _ = self.commit_state_transaction(|sessions, order, _pending, _unready, _reg| {
            let id = sess.id.clone();
            if !sessions.contains_key(&id) {
                order.push(id.clone());
            }
            sessions.insert(id, sess.clone());
            Ok(((), None))
        });
    }

    /// Removes a UI session closed on a trusted GUI follower from a Daemon primary's registry.
    pub fn remove_replicated_ui_session(&self, session_id: &str) {
        let sid = session_id.trim().to_string();
        if sid.is_empty() {
            return;
        }
        self.clear_mirror_frame(&sid);
        let _ = self.commit_state_transaction(|sessions, order, _pending, _unready, _reg| {
            sessions.remove(&sid);
            order.retain(|id| id != &sid);
            Ok(((), None))
        });
    }

    /// Registers a GUI follower's Layer 2 RPC forwarding channel on a primary host.
    /// When an authenticated GUI bridge is already active, an unauthenticated subscriber
    /// is forbidden from overwriting the slot (`returns None`).
    pub fn register_remote_l2_bridge_with_auth(
        self: &Arc<Self>,
        authenticated: bool,
    ) -> Option<(
        mpsc::UnboundedReceiver<RemoteL2Envelope>,
        Arc<Mutex<HashMap<String, oneshot::Sender<WppResponse>>>>,
        RemoteL2Guard,
    )> {
        let mut slot = self.remote_l2_bridge.lock().ok()?;
        if !authenticated && slot.as_ref().is_some_and(|existing| existing.authenticated) {
            return None;
        }
        let (tx, rx) = mpsc::unbounded_channel();
        let inflight = Arc::new(Mutex::new(HashMap::new()));
        let bridge_id = REMOTE_L2_REQ_SEQ.fetch_add(1, Ordering::SeqCst);
        *slot = Some(RemoteL2Bridge {
            id: bridge_id,
            authenticated,
            tx,
            inflight: inflight.clone(),
        });
        Some((
            rx,
            inflight,
            RemoteL2Guard {
                manager: self.clone(),
                bridge_id,
            },
        ))
    }

    /// Registers a GUI follower's Layer 2 RPC forwarding channel on a primary host.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn register_remote_l2_bridge(
        self: &Arc<Self>,
    ) -> (
        mpsc::UnboundedReceiver<RemoteL2Envelope>,
        Arc<Mutex<HashMap<String, oneshot::Sender<WppResponse>>>>,
        RemoteL2Guard,
    ) {
        self.register_remote_l2_bridge_with_auth(true)
            .expect("authenticated remote L2 bridge registration")
    }

    /// Builds a D3 `PolicyContext` for WKWebView `on_navigation` checks on `session_id`,
    /// combining project-level policy with any hosts explicitly entered by a human in that tab.
    pub fn policy_context_for_session(&self, session_id: &str) -> PolicyContext {
        let Ok(reg) = self.registry.lock() else {
            return PolicyContext::default();
        };
        let proj = reg
            .sessions
            .get(session_id)
            .and_then(|s| s.project_slug.as_deref());
        let mut ctx = reg.build_policy_context(proj);
        if let Some(human_hosts) = reg.session_human_allowed_hosts.get(session_id) {
            ctx.allowed_external_hosts
                .extend(human_hosts.iter().cloned());
        }
        ctx
    }

    /// Marks `session_id` as taken over by the human user (revoking any active Agent lease)
    /// and emits a `lease` event so UI & listeners stay in sync.
    pub fn notify_human_takeover(&self, session_id: &str, reason: &str) -> Option<LeaseState> {
        let now_ms = now_epoch_ms();
        let updated = {
            let Ok(mut reg) = self.registry.lock() else {
                return None;
            };
            let sess = reg.sessions.get_mut(session_id)?;
            let changed = sess.lease.holder != LeaseHolder::Human;
            sess.lease = LeaseState {
                holder: LeaseHolder::Human,
                actor_task: None,
                updated_at_ms: now_ms,
            };
            sess.updated_at_ms = now_ms;
            (sess.lease.clone(), sess.project_slug.clone(), changed)
        };
        let (lease, project_slug, changed) = updated;
        if changed {
            let ev = json!({
                "wpp": WPP_PROTOCOL_VERSION,
                "event": "lease",
                "instanceId": self.instance_id,
                "eventId": self.next_event_id(),
                "sessionId": session_id,
                "projectSlug": project_slug,
                "holder": "human",
                "reason": reason,
                "lease": lease,
                "tsMs": now_ms,
            });
            self.event_bus.publish(GatewayEvent::Workbench(ev));
        }
        Some(lease)
    }

    /// Releases a human takeover lock on `session_id` back to `LeaseHolder::None` so an Agent
    /// may resume automated operations.
    pub fn release_human_lease(&self, session_id: &str) -> Option<LeaseState> {
        let now_ms = now_epoch_ms();
        let updated = {
            let Ok(mut reg) = self.registry.lock() else {
                return None;
            };
            let sess = reg.sessions.get_mut(session_id)?;
            sess.lease = LeaseState {
                holder: LeaseHolder::None,
                actor_task: None,
                updated_at_ms: now_ms,
            };
            sess.updated_at_ms = now_ms;
            (sess.lease.clone(), sess.project_slug.clone())
        };
        let (lease, project_slug) = updated;
        let ev = json!({
            "wpp": WPP_PROTOCOL_VERSION,
            "event": "lease",
            "instanceId": self.instance_id,
            "eventId": self.next_event_id(),
            "sessionId": session_id,
            "projectSlug": project_slug,
            "holder": "none",
            "reason": "human_released",
            "lease": lease,
            "tsMs": now_ms,
        });
        self.event_bus.publish(GatewayEvent::Workbench(ev));
        Some(lease)
    }

    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    pub fn event_bus(&self) -> &EventBus {
        &self.event_bus
    }

    pub fn set_host_role(&self, role: HostRole) {
        if let Ok(mut reg) = self.registry.lock() {
            reg.host_role = role;
        }
    }

    pub fn host_role(&self) -> HostRole {
        self.registry
            .lock()
            .map(|reg| reg.host_role)
            .unwrap_or(HostRole::Gui)
    }

    pub fn set_resolved_env(&self, env: ResolvedEnv) {
        if let Ok(mut reg) = self.registry.lock() {
            reg.resolved_env = Some(env);
        }
    }

    pub fn set_project_local_roots(&self, project_slug: &str, roots: Vec<PathBuf>) {
        let key = canonical_slug_key(project_slug);
        if key.is_empty() {
            return;
        }
        if let Ok(mut reg) = self.registry.lock() {
            reg.project_local_roots.insert(key, roots);
        }
    }

    pub fn allowed_local_roots_for_project(&self, project_slug: Option<&str>) -> Vec<PathBuf> {
        self.registry
            .lock()
            .map(|reg| reg.allowed_local_roots_for_project(project_slug))
            .unwrap_or_default()
    }

    pub fn allow_external_host(&self, project_slug: Option<&str>, host: &str) {
        let normalized = host.trim().trim_end_matches('.').to_ascii_lowercase();
        if normalized.is_empty() {
            return;
        }
        if let Ok(mut reg) = self.registry.lock() {
            match project_slug.map(str::trim).filter(|s| !s.is_empty()) {
                Some(slug) => {
                    reg.project_allowed_external_hosts
                        .entry(canonical_slug_key(slug))
                        .or_default()
                        .insert(normalized);
                }
                None => {
                    reg.global_allowed_external_hosts.insert(normalized);
                }
            }
        }
    }

    fn enqueue_pending_into(queue: &mut VecDeque<Value>, payload: &Value) {
        let incoming_id = payload
            .get("eventId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let incoming_inst = payload
            .get("instanceId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let already_queued = incoming_id.is_some_and(|eid| {
            queue.iter().any(|existing| {
                existing.get("eventId").and_then(|v| v.as_str()) == Some(eid)
                    && existing
                        .get("instanceId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        == incoming_inst
            })
        });
        if !already_queued {
            if queue.len() >= MAX_PENDING_EVENTS {
                queue.pop_front();
            }
            queue.push_back(payload.clone());
        }
    }

    /// Executes a state mutation using a strict clone-and-commit transaction under
    /// `persist_lock -> registry -> pending_events`:
    /// 1. Clones candidate `(sessions, order, pending_queue)` copies;
    /// 2. Applies mutation + optional pending enqueue/eviction strictly on the candidate copies;
    /// 3. Atomically persists the candidate snapshot to disk if a session store is configured;
    /// 4. ONLY AFTER disk persistence succeeds, replaces live memory state and broadcasts on `event_bus`.
    ///
    /// On any error (validation, policy, or disk persistence failure), live memory state and disk
    /// remain 100% untouched — zero corrupted epoch/reloadNonce and zero lost evicted events.
    fn commit_state_transaction<T, F>(&self, mutate: F) -> Result<T, WppError>
    where
        F: FnOnce(
            &mut HashMap<String, PageSession>,
            &mut Vec<String>,
            &mut VecDeque<Value>,
            bool,
            &WorkbenchRegistry,
        ) -> Result<(T, Option<Value>), WppError>,
    {
        let (result, event_to_publish) = {
            let _persist_guard = self.persist_lock.lock().map_err(|_| {
                WppError::new(
                    WppErrorCode::StorageError,
                    "workbench persist lock poisoned",
                )
            })?;
            let mut reg = self.registry.lock().map_err(|_| {
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    "workbench registry lock poisoned",
                )
            })?;
            let mut pending = self.pending_events.lock().map_err(|_| {
                WppError::new(
                    WppErrorCode::StorageError,
                    "workbench pending lock poisoned",
                )
            })?;

            let mut next_sessions = reg.sessions.clone();
            let mut next_order = reg.order.clone();
            let mut next_queue = pending.queue.clone();

            let (output, event_opt) = mutate(
                &mut next_sessions,
                &mut next_order,
                &mut next_queue,
                pending.listener_ready,
                &reg,
            )?;

            if let Some(ref ev) = event_opt {
                if !pending.listener_ready {
                    Self::enqueue_pending_into(&mut next_queue, ev);
                }
            }

            if let Some(ref store_path) = reg.sessions_store_path {
                let ordered_sessions: Vec<PageSession> = next_order
                    .iter()
                    .filter_map(|id| next_sessions.get(id).cloned())
                    .collect();
                let persisted = PersistedWorkbenchState {
                    v: PERSISTED_STATE_VERSION,
                    sessions: ordered_sessions,
                    pending_events: next_queue.iter().cloned().collect(),
                };
                persist_state_atomic(store_path, &persisted).map_err(|err| {
                    WppError::new(
                        WppErrorCode::StorageError,
                        format!("failed persisting workbench state: {err}"),
                    )
                })?;
            }

            // Disk write succeeded (or no store configured): commit candidate state atomically.
            reg.sessions = next_sessions;
            reg.order = next_order;
            pending.queue = next_queue;

            (output, event_opt)
        };

        if let Some(ev) = event_to_publish {
            self.event_bus.publish(GatewayEvent::Workbench(ev));
        }
        Ok(result)
    }

    pub(crate) fn configure_session_store(&self, store_path: PathBuf, load_existing: bool) {
        let loaded = if load_existing {
            load_persisted_state(&store_path)
        } else {
            PersistedWorkbenchState::default()
        };
        let events_to_publish: Vec<Value> = {
            let Ok(_persist_guard) = self.persist_lock.lock() else {
                return;
            };
            let Ok(mut reg) = self.registry.lock() else {
                return;
            };
            let Ok(mut pending) = self.pending_events.lock() else {
                return;
            };
            reg.sessions_store_path = Some(store_path.clone());
            if load_existing && !loaded.sessions.is_empty() && reg.sessions.is_empty() {
                for sess in loaded.sessions {
                    let id = sess.id.clone();
                    if !reg.sessions.contains_key(&id) {
                        reg.order.push(id.clone());
                    }
                    reg.sessions.insert(id, sess);
                }
            }
            if load_existing && !loaded.pending_events.is_empty() {
                if pending.listener_ready {
                    let ordered = reg.ordered_sessions();
                    let _ = persist_state_atomic(
                        &store_path,
                        &PersistedWorkbenchState {
                            v: PERSISTED_STATE_VERSION,
                            sessions: ordered,
                            pending_events: Vec::new(),
                        },
                    );
                    loaded.pending_events
                } else {
                    for ev in loaded.pending_events {
                        Self::enqueue_pending_into(&mut pending.queue, &ev);
                    }
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        };
        for ev in events_to_publish {
            self.event_bus.publish(GatewayEvent::Workbench(ev));
        }
    }

    /// Replaces/merges local PageSession registry from a primary host's snapshot.
    /// For a GUI follower, preserves any locally-opened `human` sessions not yet on primary so
    /// they can be pushed upstream immediately after connect.
    pub fn sync_sessions_snapshot(&self, sessions: Vec<PageSession>) -> Vec<PageSession> {
        let mut local_human_to_push = Vec::new();
        if let Ok(mut reg) = self.registry.lock() {
            let is_gui = reg.host_role == HostRole::Gui;
            let mut primary_ids = HashSet::new();
            let prev_sessions = std::mem::take(&mut reg.sessions);
            reg.order.clear();
            for sess in sessions {
                let id = sess.id.clone();
                primary_ids.insert(id.clone());
                reg.order.push(id.clone());
                reg.sessions.insert(id, sess);
            }
            if is_gui {
                for (id, sess) in prev_sessions {
                    if sess.owner == "human" && !primary_ids.contains(&id) {
                        reg.order.push(id.clone());
                        local_human_to_push.push(sess.clone());
                        reg.sessions.insert(id, sess);
                    }
                }
            }
        }
        local_human_to_push
    }

    /// Applies a replicated `GatewayEvent::Workbench` payload into this instance's
    /// local PageSession registry so failover preserves all active sessions & IDs.
    pub fn apply_replicated_event(&self, payload: &Value) {
        let Some(op) = payload.get("op").and_then(|v| v.as_str()) else {
            return;
        };
        let Ok(mut reg) = self.registry.lock() else {
            return;
        };
        match op {
            "close" | "ui_session_remove" => {
                if let Some(sid) = payload.get("sessionId").and_then(|v| v.as_str()) {
                    reg.sessions.remove(sid);
                    reg.order.retain(|id| id != sid);
                    drop(reg);
                    self.clear_mirror_frame(sid);
                }
            }
            "open" | "navigate" | "reload" | "show" | "ui_session_upsert" => {
                if let Some(sess_val) = payload.get("session") {
                    if let Ok(sess) = serde_json::from_value::<PageSession>(sess_val.clone()) {
                        let id = sess.id.clone();
                        if !reg.sessions.contains_key(&id) {
                            reg.order.push(id.clone());
                        }
                        reg.sessions.insert(id, sess);
                    }
                }
            }
            _ => {}
        }
    }

    /// Returns a cloned snapshot of pending events WITHOUT clearing them yet.
    /// Individual events are removed ONLY when explicitly acknowledged by a GUI subscriber
    /// via WPP `ack` (`ack_pending_event_ids`) or drained locally via `take_pending_events`.
    pub fn snapshot_pending_events(&self) -> Vec<Value> {
        self.pending_events
            .lock()
            .map(|guard| guard.queue.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Registers a live remote GUI subscriber (e.g. GUI following daemon over Unix socket),
    /// updating `viewer` to `"gui"` until the returned guard is dropped.
    pub fn register_remote_gui_subscriber(self: &Arc<Self>) -> GuiSubscriberGuard {
        self.remote_gui_subscribers.fetch_add(1, Ordering::SeqCst);
        GuiSubscriberGuard {
            manager: self.clone(),
        }
    }

    /// Removes acknowledged `event_ids` (optionally scoped by `instance_id`) from `pending_events`
    /// using the same clone-and-commit transaction so memory and disk stay strictly consistent.
    ///
    /// Matching rules:
    /// - When `instance_id` is supplied, matches exact `(instance_id, event_id)`.
    /// - When `instance_id` is omitted, removes an `event_id` ONLY when it matches uniquely
    ///   (count == 1) in the pending queue; ambiguous multi-instance duplicates (e.g. `wbe-1`
    ///   across a daemon restart) are retained unconfirmed.
    pub fn ack_pending_event_ids(
        &self,
        event_ids: &[String],
        instance_id: Option<&str>,
    ) -> Result<usize, String> {
        let wanted_ids: HashSet<&str> = event_ids
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();
        if wanted_ids.is_empty() {
            return Ok(0);
        }
        let wanted_inst = instance_id.map(str::trim).filter(|s| !s.is_empty());

        let _persist_guard = self
            .persist_lock
            .lock()
            .map_err(|_| "workbench persist lock poisoned".to_string())?;
        let reg = self
            .registry
            .lock()
            .map_err(|_| "workbench registry lock poisoned".to_string())?;
        let mut pending = self
            .pending_events
            .lock()
            .map_err(|_| "workbench pending lock poisoned".to_string())?;

        let mut id_counts: HashMap<String, usize> = HashMap::new();
        if wanted_inst.is_none() {
            for existing in &pending.queue {
                let eid = existing
                    .get("eventId")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                if wanted_ids.contains(eid) {
                    *id_counts.entry(eid.to_string()).or_insert(0) += 1;
                }
            }
        }

        let mut next_queue = pending.queue.clone();
        let before = next_queue.len();
        next_queue.retain(|existing| {
            let eid = existing
                .get("eventId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if !wanted_ids.contains(eid) {
                return true;
            }
            match wanted_inst {
                Some(inst) => {
                    let existing_inst = existing
                        .get("instanceId")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    existing_inst != inst
                }
                None => id_counts.get(eid).copied().unwrap_or(0) != 1,
            }
        });
        let removed = before.saturating_sub(next_queue.len());
        if removed == 0 {
            return Ok(0);
        }

        if let Some(ref store_path) = reg.sessions_store_path {
            let persisted = PersistedWorkbenchState {
                v: PERSISTED_STATE_VERSION,
                sessions: reg.ordered_sessions(),
                pending_events: next_queue.iter().cloned().collect(),
            };
            persist_state_atomic(store_path, &persisted)?;
        }

        pending.queue = next_queue;
        Ok(removed)
    }

    /// Stashes a workbench event if the local frontend listener is not ready yet.
    /// Deduplicates by `(instanceId, eventId)`.
    pub fn record_pending_event_if_unready(&self, payload: Value) -> Value {
        if let Ok(mut guard) = self.pending_events.lock() {
            if !guard.listener_ready {
                Self::enqueue_pending_into(&mut guard.queue, &payload);
            }
        }
        payload
    }

    /// Marks the local frontend `workbench://event` listener as ready and drains all
    /// queued cold-launch events in FIFO order.
    pub fn take_pending_events(&self) -> Vec<Value> {
        let Ok(_persist_guard) = self.persist_lock.lock() else {
            return Vec::new();
        };
        let Ok(reg) = self.registry.lock() else {
            return Vec::new();
        };
        let Ok(mut pending) = self.pending_events.lock() else {
            return Vec::new();
        };
        pending.listener_ready = true;
        let drained: Vec<Value> = pending.queue.drain(..).collect();
        if !drained.is_empty() {
            if let Some(ref store_path) = reg.sessions_store_path {
                let _ = persist_state_atomic(
                    store_path,
                    &PersistedWorkbenchState {
                        v: PERSISTED_STATE_VERSION,
                        sessions: reg.ordered_sessions(),
                        pending_events: Vec::new(),
                    },
                );
            }
        }
        drained
    }

    pub fn is_viewer_ready(&self) -> bool {
        if self.remote_gui_subscribers.load(Ordering::SeqCst) > 0 {
            return true;
        }
        self.pending_events
            .lock()
            .map(|g| g.listener_ready)
            .unwrap_or(false)
    }

    fn viewer_label(&self) -> &'static str {
        if self.is_viewer_ready() {
            "gui"
        } else {
            "none"
        }
    }

    fn viewer_label_for(&self, listener_ready: bool) -> &'static str {
        if listener_ready || self.remote_gui_subscribers.load(Ordering::SeqCst) > 0 {
            "gui"
        } else {
            "none"
        }
    }

    fn next_event_id(&self) -> String {
        let seq = self.event_seq.fetch_add(1, Ordering::SeqCst) + 1;
        format!("wbe-{seq}")
    }

    /// Starts the local Unix domain control socket once per `WorkbenchManager`.
    pub async fn start_control_socket(
        self: &Arc<Self>,
        sock_path: PathBuf,
        role: HostRole,
        shutdown_rx: watch::Receiver<bool>,
    ) -> Result<SocketStartOutcome, String> {
        if self
            .socket_started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Ok(SocketStartOutcome::BoundPrimary { path: sock_path });
        }

        let res = socket::start_unix_control_socket(sock_path, role, self.clone(), shutdown_rx).await;
        if res.is_err() {
            self.socket_started.store(false, Ordering::SeqCst);
        }
        res
    }

    pub fn list_sessions(&self, project_slug: Option<&str>) -> Vec<PageSession> {
        let Ok(reg) = self.registry.lock() else {
            return Vec::new();
        };
        let filter = normalize_project_slug(project_slug);
        reg.order
            .iter()
            .filter_map(|id| reg.sessions.get(id))
            .filter(|sess| match (&filter, &sess.project_slug) {
                (Some(wanted), Some(actual)) => canonical_slug_eq(wanted, actual),
                (Some(_), None) => false,
                (None, _) => true,
            })
            .cloned()
            .collect()
    }

    pub fn get_session(&self, session_id: &str) -> Option<PageSession> {
        self.registry
            .lock()
            .ok()
            .and_then(|reg| reg.sessions.get(session_id.trim()).cloned())
    }

    /// Dispatches a decoded WPP v1 request against the Host-owned PageSession registry.
    pub fn handle_request(&self, req: WppRequest) -> WppResponse {
        if req.wpp != WPP_PROTOCOL_VERSION {
            return WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    format!("unsupported WPP version {}", req.wpp),
                ),
            );
        }

        let op = req.op.trim();
        match op {
            "ping" => self.handle_ping(req),
            "open" => self.handle_open(req),
            "navigate" => self.handle_navigate(req),
            "reload" => self.handle_reload(req),
            "show" => self.handle_show(req),
            "ls" => self.handle_ls(req),
            "close" => self.handle_close(req),
            other if is_layer2_or_3_op(other) => WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::HostUnsupported,
                    format!("operation '{other}' is not supported in P0-b Layer 1 yet"),
                ),
            ),
            other => WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    format!("unknown WPP op '{other}'"),
                ),
            ),
        }
    }

    fn handle_ping(&self, req: WppRequest) -> WppResponse {
        WppResponse::ok(
            req.id,
            json!({
                "pong": true,
                "protocol": "wpp/1",
                "wpp": WPP_PROTOCOL_VERSION,
                "instanceId": self.instance_id,
                "role": self.host_role().as_str(),
                "pid": std::process::id(),
                "version": env!("CARGO_PKG_VERSION"),
                "viewer": self.viewer_label(),
            }),
        )
    }

    fn check_actor_project_access(
        actor: &Option<WppActor>,
        session_project: Option<&str>,
    ) -> Result<(), WppError> {
        let Some(actor_proj) = actor
            .as_ref()
            .and_then(|a| normalize_project_slug(a.project.as_deref()))
        else {
            return Ok(());
        };
        if let Some(sess_proj) = normalize_project_slug(session_project) {
            if !canonical_slug_eq(&actor_proj, &sess_proj) {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    format!(
                        "actor project '{}' cannot access session owned by project '{}'",
                        actor_proj, sess_proj
                    ),
                ));
            }
        }
        Ok(())
    }

    fn handle_open(&self, req: WppRequest) -> WppResponse {
        let args: OpenArgs = match serde_json::from_value(req.args.clone()) {
            Ok(a) => a,
            Err(e) => {
                return WppResponse::err(
                    req.id,
                    WppError::new(WppErrorCode::InvalidRequest, format!("invalid open args: {e}")),
                );
            }
        };

        let raw_target = args
            .url
            .as_deref()
            .or(args.path.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(raw_target) = raw_target else {
            return WppResponse::err(
                req.id,
                WppError::new(WppErrorCode::InvalidRequest, "open requires 'url' or 'path'"),
            );
        };

        let explicit_session_id = req.resolved_session_id();
        let project_slug = normalize_project_slug(args.project_slug.as_deref()).or_else(|| {
            req.actor
                .as_ref()
                .and_then(|a| normalize_project_slug(a.project.as_deref()))
        });
        let focus = args.focus.unwrap_or(false);
        let reuse = args.reuse.unwrap_or(true);
        let req_title = args
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let req_tab_id = args
            .tab_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let now_ms = now_epoch_ms();

        let req_actor = req.actor.clone();
        let tx_res = self.commit_state_transaction(
            |next_sessions, next_order, _next_queue, listener_ready, reg| {
                // If an explicit session ID is supplied, resolve and authorize it FIRST so D3
                // local-file policy evaluates against that existing session's owning project_slug.
                let existing_session_project = if let Some(ref sid) = explicit_session_id {
                    let Some(existing_sess) = next_sessions.get(sid) else {
                        return Err(WppError::new(
                            WppErrorCode::NoSession,
                            format!("workbench session '{sid}' not found"),
                        ));
                    };
                    Self::check_actor_project_access(&req_actor, existing_sess.project_slug.as_deref())?;
                    if let (Some(req_proj), Some(sess_proj)) = (
                        project_slug.as_deref(),
                        existing_sess.project_slug.as_deref(),
                    ) {
                        if !canonical_slug_eq(req_proj, sess_proj) {
                            return Err(WppError::new(
                                WppErrorCode::PolicyDenied,
                                format!(
                                    "requested project '{}' conflicts with session project '{}'",
                                    req_proj, sess_proj
                                ),
                            ));
                        }
                    }
                    existing_sess.project_slug.clone()
                } else {
                    None
                };

                let effective_project_slug = existing_session_project.or(project_slug);
                let policy_ctx = reg.build_policy_context(effective_project_slug.as_deref());
                let allowed = match evaluate_target(raw_target, &policy_ctx) {
                    PolicyDecision::Allow(target) => target,
                    PolicyDecision::NeedsConfirmation(conf) => {
                        return Err(WppError::with_details(
                            WppErrorCode::NeedsConfirmation,
                            conf.reason,
                            json!({
                                "url": conf.normalized_url,
                                "host": conf.host,
                                "domainClass": conf.domain_class,
                                "needsConfirmation": true,
                                "projectSlug": effective_project_slug,
                            }),
                        ));
                    }
                    PolicyDecision::Deny(err) => return Err(err),
                };

                let policy_state = allowed.to_policy_state();
                let local_path_buf = allowed.local_path.clone();
                let local_path_str = local_path_buf
                    .as_ref()
                    .map(|p| p.to_string_lossy().into_owned());

                let target_existing_id: Option<String> = if let Some(ref sid) = explicit_session_id {
                    Some(sid.clone())
                } else if reuse {
                    next_order
                        .iter()
                        .find(|id| {
                            let Some(sess) = next_sessions.get(*id) else {
                                return false;
                            };
                            let project_matches =
                                match (&effective_project_slug, &sess.project_slug) {
                                    (Some(a), Some(b)) => canonical_slug_eq(a, b),
                                    (None, None) => true,
                                    _ => false,
                                };
                            if !project_matches {
                                return false;
                            }
                            if let Some(ref tid) = req_tab_id {
                                return sess.tab_id == *tid;
                            }
                            sess.url == allowed.normalized_url
                        })
                        .cloned()
                } else {
                    None
                };

                let (session, reused) = if let Some(existing_id) = target_existing_id {
                    let sess = next_sessions.get_mut(&existing_id).unwrap();
                    Self::check_actor_project_access(&req_actor, sess.project_slug.as_deref())?;
                    let preview_url = local_path_buf
                        .as_deref()
                        .map(|p| build_local_preview_url(&sess.id, p));
                    sess.url = allowed.normalized_url;
                    sess.local_path = local_path_str;
                    sess.preview_url = preview_url;
                    if let Some(t) = req_title {
                        sess.title = Some(t);
                    }
                    sess.policy = policy_state;
                    sess.epoch = sess.epoch.saturating_add(1);
                    sess.reload_nonce = sess.reload_nonce.saturating_add(1);
                    sess.updated_at_ms = now_ms;
                    (sess.clone(), true)
                } else {
                    let mut id = generate_session_id();
                    while next_sessions.contains_key(&id) {
                        id = generate_session_id();
                    }
                    let tab_id = req_tab_id.unwrap_or_else(|| id.clone());
                    let preview_url = local_path_buf
                        .as_deref()
                        .map(|p| build_local_preview_url(&id, p));
                    let owner = req_actor
                        .as_ref()
                        .map(|a| a.kind.clone())
                        .unwrap_or_else(|| "agent".to_string());
                    let sess = PageSession {
                        id: id.clone(),
                        project_slug: effective_project_slug,
                        tab_id,
                        url: allowed.normalized_url,
                        local_path: local_path_str,
                        preview_url,
                        title: req_title,
                        epoch: 1,
                        reload_nonce: 0,
                        owner,
                        lease: LeaseState {
                            holder: LeaseHolder::None,
                            actor_task: req_actor.as_ref().and_then(|a| a.task.clone()),
                            updated_at_ms: now_ms,
                        },
                        policy: policy_state,
                        created_at_ms: now_ms,
                        updated_at_ms: now_ms,
                    };
                    next_order.push(id.clone());
                    next_sessions.insert(id, sess.clone());
                    (sess, false)
                };

                let viewer = self.viewer_label_for(listener_ready);
                let queued = viewer == "none";
                let event_id = self.next_event_id();
                let event = json!({
                    "wpp": WPP_PROTOCOL_VERSION,
                    "event": "intent",
                    "instanceId": self.instance_id,
                    "eventId": event_id,
                    "op": "open",
                    "sessionId": session.id,
                    "tabId": session.tab_id,
                    "projectSlug": session.project_slug,
                    "url": session.url,
                    "localPath": session.local_path,
                    "previewUrl": session.preview_url,
                    "title": session.title,
                    "focus": focus,
                    "reuse": reuse,
                    "reused": reused,
                    "epoch": session.epoch,
                    "reloadNonce": session.reload_nonce,
                    "policy": session.policy,
                    "session": session,
                    "actor": req_actor,
                    "tsMs": now_ms,
                });

                Ok((
                    json!({
                        "sessionId": session.id,
                        "tabId": session.tab_id,
                        "reused": reused,
                        "viewer": viewer,
                        "queued": queued,
                        "previewUrl": session.preview_url,
                        "session": session,
                    }),
                    Some(event),
                ))
            },
        );

        match tx_res {
            Ok(result) => WppResponse::ok(req.id, result),
            Err(err) => WppResponse::err(req.id, err),
        }
    }

    fn handle_navigate(&self, req: WppRequest) -> WppResponse {
        let Some(session_id) = req.resolved_session_id() else {
            return WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    "navigate requires a target session id",
                ),
            );
        };
        let args: NavigateArgs = match serde_json::from_value(req.args.clone()) {
            Ok(a) => a,
            Err(e) => {
                return WppResponse::err(
                    req.id,
                    WppError::new(
                        WppErrorCode::InvalidRequest,
                        format!("invalid navigate args: {e}"),
                    ),
                );
            }
        };
        let raw_target = args
            .url
            .as_deref()
            .or(args.path.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(raw_target) = raw_target else {
            return WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    "navigate requires 'url' or 'path'",
                ),
            );
        };
        let focus = args.focus.unwrap_or(false);
        let req_title = args
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let now_ms = now_epoch_ms();

        let req_actor = req.actor.clone();
        let tx_res = self.commit_state_transaction(
            |next_sessions, _next_order, _next_queue, listener_ready, reg| {
                let Some(existing_project) = next_sessions
                    .get(&session_id)
                    .map(|s| s.project_slug.clone())
                else {
                    return Err(WppError::new(
                        WppErrorCode::NoSession,
                        format!("workbench session '{session_id}' not found"),
                    ));
                };

                Self::check_actor_project_access(&req_actor, existing_project.as_deref())?;

                let policy_ctx = reg.build_policy_context(existing_project.as_deref());
                let allowed = match evaluate_target(raw_target, &policy_ctx) {
                    PolicyDecision::Allow(target) => target,
                    PolicyDecision::NeedsConfirmation(conf) => {
                        return Err(WppError::with_details(
                            WppErrorCode::NeedsConfirmation,
                            conf.reason,
                            json!({
                                "url": conf.normalized_url,
                                "host": conf.host,
                                "domainClass": conf.domain_class,
                                "needsConfirmation": true,
                                "sessionId": session_id,
                                "projectSlug": existing_project,
                            }),
                        ));
                    }
                    PolicyDecision::Deny(err) => return Err(err),
                };

                let policy_state = allowed.to_policy_state();
                let preview_url = allowed
                    .local_path
                    .as_deref()
                    .map(|p| build_local_preview_url(&session_id, p));
                let local_path_str = allowed
                    .local_path
                    .as_ref()
                    .map(|p| p.to_string_lossy().into_owned());

                let sess = next_sessions.get_mut(&session_id).unwrap();
                sess.url = allowed.normalized_url;
                sess.local_path = local_path_str;
                sess.preview_url = preview_url;
                if let Some(t) = req_title {
                    sess.title = Some(t);
                }
                sess.policy = policy_state;
                sess.epoch = sess.epoch.saturating_add(1);
                sess.updated_at_ms = now_ms;
                let session = sess.clone();

                let viewer = self.viewer_label_for(listener_ready);
                let queued = viewer == "none";
                let event_id = self.next_event_id();
                let event = json!({
                    "wpp": WPP_PROTOCOL_VERSION,
                    "event": "intent",
                    "instanceId": self.instance_id,
                    "eventId": event_id,
                    "op": "navigate",
                    "sessionId": session.id,
                    "tabId": session.tab_id,
                    "projectSlug": session.project_slug,
                    "url": session.url,
                    "localPath": session.local_path,
                    "previewUrl": session.preview_url,
                    "title": session.title,
                    "focus": focus,
                    "epoch": session.epoch,
                    "reloadNonce": session.reload_nonce,
                    "policy": session.policy,
                    "session": session,
                    "actor": req_actor,
                    "tsMs": now_ms,
                });

                Ok((
                    json!({
                        "sessionId": session.id,
                        "epoch": session.epoch,
                        "viewer": viewer,
                        "queued": queued,
                        "previewUrl": session.preview_url,
                        "session": session,
                    }),
                    Some(event),
                ))
            },
        );

        match tx_res {
            Ok(result) => WppResponse::ok(req.id, result),
            Err(err) => WppResponse::err(req.id, err),
        }
    }

    fn handle_reload(&self, req: WppRequest) -> WppResponse {
        let Some(session_id) = req.resolved_session_id() else {
            return WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    "reload requires a target session id",
                ),
            );
        };
        let args: ReloadArgs = match serde_json::from_value(req.args.clone()) {
            Ok(a) => a,
            Err(e) => {
                return WppResponse::err(
                    req.id,
                    WppError::new(WppErrorCode::InvalidRequest, format!("invalid reload args: {e}")),
                );
            }
        };
        let hard = args.hard.unwrap_or(false);
        let focus = args.focus.unwrap_or(false);
        let now_ms = now_epoch_ms();

        let req_actor = req.actor.clone();
        let tx_res = self.commit_state_transaction(
            |next_sessions, _next_order, _next_queue, listener_ready, _reg| {
                let Some(sess) = next_sessions.get_mut(&session_id) else {
                    return Err(WppError::new(
                        WppErrorCode::NoSession,
                        format!("workbench session '{session_id}' not found"),
                    ));
                };
                Self::check_actor_project_access(&req_actor, sess.project_slug.as_deref())?;
                sess.epoch = sess.epoch.saturating_add(1);
                sess.reload_nonce = sess.reload_nonce.saturating_add(1);
                sess.updated_at_ms = now_ms;
                let session = sess.clone();

                let viewer = self.viewer_label_for(listener_ready);
                let queued = viewer == "none";
                let event_id = self.next_event_id();
                let event = json!({
                    "wpp": WPP_PROTOCOL_VERSION,
                    "event": "intent",
                    "instanceId": self.instance_id,
                    "eventId": event_id,
                    "op": "reload",
                    "sessionId": session.id,
                    "tabId": session.tab_id,
                    "projectSlug": session.project_slug,
                    "url": session.url,
                    "localPath": session.local_path,
                    "previewUrl": session.preview_url,
                    "title": session.title,
                    "hard": hard,
                    "focus": focus,
                    "epoch": session.epoch,
                    "reloadNonce": session.reload_nonce,
                    "session": session,
                    "actor": req_actor,
                    "tsMs": now_ms,
                });

                Ok((
                    json!({
                        "sessionId": session.id,
                        "epoch": session.epoch,
                        "reloadNonce": session.reload_nonce,
                        "hard": hard,
                        "viewer": viewer,
                        "queued": queued,
                        "session": session,
                    }),
                    Some(event),
                ))
            },
        );

        match tx_res {
            Ok(result) => WppResponse::ok(req.id, result),
            Err(err) => WppResponse::err(req.id, err),
        }
    }

    fn handle_show(&self, req: WppRequest) -> WppResponse {
        let Some(session_id) = req.resolved_session_id() else {
            return WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    "show requires a target session id",
                ),
            );
        };
        let args: ShowArgs = match serde_json::from_value(req.args.clone()) {
            Ok(a) => a,
            Err(e) => {
                return WppResponse::err(
                    req.id,
                    WppError::new(WppErrorCode::InvalidRequest, format!("invalid show args: {e}")),
                );
            }
        };
        let focus = args.focus.unwrap_or(false);
        let now_ms = now_epoch_ms();

        let req_actor = req.actor.clone();
        let tx_res = self.commit_state_transaction(
            |next_sessions, _next_order, _next_queue, listener_ready, _reg| {
                let Some(sess) = next_sessions.get_mut(&session_id) else {
                    return Err(WppError::new(
                        WppErrorCode::NoSession,
                        format!("workbench session '{session_id}' not found"),
                    ));
                };
                Self::check_actor_project_access(&req_actor, sess.project_slug.as_deref())?;
                sess.updated_at_ms = now_ms;
                let session = sess.clone();

                let viewer = self.viewer_label_for(listener_ready);
                let queued = viewer == "none";
                let event_id = self.next_event_id();
                let event = json!({
                    "wpp": WPP_PROTOCOL_VERSION,
                    "event": "intent",
                    "instanceId": self.instance_id,
                    "eventId": event_id,
                    "op": "show",
                    "sessionId": session.id,
                    "tabId": session.tab_id,
                    "projectSlug": session.project_slug,
                    "url": session.url,
                    "localPath": session.local_path,
                    "previewUrl": session.preview_url,
                    "title": session.title,
                    "focus": focus,
                    "epoch": session.epoch,
                    "reloadNonce": session.reload_nonce,
                    "session": session,
                    "actor": req_actor,
                    "tsMs": now_ms,
                });

                Ok((
                    json!({
                        "sessionId": session.id,
                        "viewer": viewer,
                        "queued": queued,
                        "session": session,
                    }),
                    Some(event),
                ))
            },
        );

        match tx_res {
            Ok(result) => WppResponse::ok(req.id, result),
            Err(err) => WppResponse::err(req.id, err),
        }
    }

    fn handle_ls(&self, req: WppRequest) -> WppResponse {
        let args: LsArgs = match serde_json::from_value(req.args.clone()) {
            Ok(a) => a,
            Err(e) => {
                return WppResponse::err(
                    req.id,
                    WppError::new(WppErrorCode::InvalidRequest, format!("invalid ls args: {e}")),
                );
            }
        };
        let sessions = self.list_sessions(args.project_slug.as_deref());
        let count = sessions.len();
        WppResponse::ok(
            req.id,
            json!({
                "sessions": sessions,
                "count": count,
                "viewer": self.viewer_label(),
            }),
        )
    }

    fn handle_close(&self, req: WppRequest) -> WppResponse {
        let Some(session_id) = req.resolved_session_id() else {
            return WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    "close requires a target session id",
                ),
            );
        };
        let now_ms = now_epoch_ms();

        let req_actor = req.actor.clone();
        let tx_res = self.commit_state_transaction(
            |next_sessions, next_order, _next_queue, listener_ready, _reg| {
                let Some(existing) = next_sessions.get(&session_id) else {
                    return Err(WppError::new(
                        WppErrorCode::NoSession,
                        format!("workbench session '{session_id}' not found"),
                    ));
                };
                Self::check_actor_project_access(&req_actor, existing.project_slug.as_deref())?;
                let removed = next_sessions.remove(&session_id).unwrap();
                next_order.retain(|id| id != &session_id);

                let viewer = self.viewer_label_for(listener_ready);
                let event_id = self.next_event_id();
                let event = json!({
                    "wpp": WPP_PROTOCOL_VERSION,
                    "event": "intent",
                    "instanceId": self.instance_id,
                    "eventId": event_id,
                    "op": "close",
                    "sessionId": removed.id,
                    "tabId": removed.tab_id,
                    "projectSlug": removed.project_slug,
                    "url": removed.url,
                    "title": removed.title,
                    "actor": req_actor,
                    "tsMs": now_ms,
                });

                Ok((
                    json!({
                        "closed": true,
                        "sessionId": removed.id,
                        "tabId": removed.tab_id,
                        "projectSlug": removed.project_slug,
                        "viewer": viewer,
                    }),
                    Some(event),
                ))
            },
        );

        match tx_res {
            Ok(result) => WppResponse::ok(req.id, result),
            Err(err) => WppResponse::err(req.id, err),
        }
    }

    /// Async WPP v1 dispatcher supporting BOTH Layer 1 lifecycle ops and Layer 2 automated
    /// page operations (`snapshot`, `click`, `type`, `press`, `select`, `hover`, `scroll`,
    /// `wait`, `screenshot`, `console`).
    pub async fn handle_request_async(&self, req: WppRequest) -> WppResponse {
        if req.wpp != WPP_PROTOCOL_VERSION {
            return WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    format!("unsupported WPP version {}", req.wpp),
                ),
            );
        }

        let op = req.op.trim().to_string();
        match op.as_str() {
            "ping" | "ls" | "show" => self.handle_request(req),
            "open" | "navigate" => {
                let resp = self.handle_request(req);
                if resp.ok {
                    if let Some(host) = self.page_host() {
                        if let Some(sid) = resp
                            .result
                            .as_ref()
                            .and_then(|r| r.get("sessionId"))
                            .and_then(|v| v.as_str())
                        {
                            if host.has_view(sid) {
                                if let Some(sess) = self.get_session(sid) {
                                    let _ = host.navigate_view(&sess).await;
                                }
                            }
                        }
                    }
                }
                resp
            }
            "reload" => {
                let hard = req
                    .args
                    .get("hard")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let resp = self.handle_request(req);
                if resp.ok {
                    if let Some(host) = self.page_host() {
                        if let Some(sid) = resp
                            .result
                            .as_ref()
                            .and_then(|r| r.get("sessionId"))
                            .and_then(|v| v.as_str())
                        {
                            if host.has_view(sid) {
                                let _ = host.reload_view(sid, hard).await;
                            }
                        }
                    }
                }
                resp
            }
            "close" => {
                let resp = self.handle_request(req);
                if resp.ok {
                    if let Some(sid) = resp
                        .result
                        .as_ref()
                        .and_then(|r| r.get("sessionId"))
                        .and_then(|v| v.as_str())
                    {
                        if let Ok(mut reg) = self.registry.lock() {
                            reg.session_human_allowed_hosts.remove(sid);
                            reg.session_ref_epochs.remove(sid);
                            reg.session_next_ref_seq.remove(sid);
                        }
                        if let Ok(mut locks) = self.screenshot_locks.lock() {
                            locks.remove(sid);
                        }
                        if let Ok(mut cache) = self.mirror_frames.lock() {
                            cache.remove(sid);
                        }
                        if let Ok(mut loaded) = self.last_loaded_epoch.lock() {
                            loaded.remove(sid);
                        }
                        if let Some(host) = self.page_host() {
                            let _ = host.close_view(sid).await;
                        }
                    }
                }
                resp
            }
            "eval" => WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::PolicyDenied,
                    "operation 'eval' is disabled by default under D3 security policy",
                ),
            ),
            "capture_frame" | "mirror_frame_request" => WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::PolicyDenied,
                    "internal mirror frame capture is restricted to the trusted daemon<->GUI channel and is forbidden for ordinary WPP clients",
                ),
            ),
            other if is_layer2_op(other) => self.handle_layer2_op(req).await,
            other if is_layer2_or_3_op(other) => WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::HostUnsupported,
                    format!("operation '{other}' is not supported yet"),
                ),
            ),
            other => WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    format!("unknown WPP op '{other}'"),
                ),
            ),
        }
    }

    fn check_rate_limit(&self, session_id: &str) -> Result<(), WppError> {
        let now = Instant::now();
        let mut guard = self.rate_windows.lock().map_err(|_| {
            WppError::new(WppErrorCode::StorageError, "workbench rate lock poisoned")
        })?;
        let win = guard.entry(session_id.to_string()).or_default();
        while let Some(&front) = win.front() {
            if now.duration_since(front) >= LAYER2_RATE_LIMIT_WINDOW {
                win.pop_front();
            } else {
                break;
            }
        }
        if win.len() >= LAYER2_RATE_LIMIT_MAX_OPS {
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                format!(
                    "rate limit exceeded: at most {LAYER2_RATE_LIMIT_MAX_OPS} Layer 2 operations per second per session"
                ),
            ));
        }
        win.push_back(now);
        Ok(())
    }

    fn resolve_ledger_home(&self) -> Option<PathBuf> {
        self.registry
            .lock()
            .ok()
            .and_then(|reg| reg.resolved_env.as_ref().map(|e| e.ledger_home.clone()))
    }

    fn write_audit_entry(
        &self,
        session_id: &str,
        op: &str,
        req: &WppRequest,
        ok: bool,
        error_code: Option<WppErrorCode>,
        took_ms: u64,
    ) {
        let Some(ledger_home) = self.resolve_ledger_home() else {
            return;
        };
        let audit_dir = ledger_home.join("workbench").join("audit");
        if std::fs::create_dir_all(&audit_dir).is_err() {
            return;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&audit_dir, std::fs::Permissions::from_mode(0o700));
        }
        let safe_sid: String = session_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        if safe_sid.is_empty() {
            return;
        }
        let audit_path = audit_dir.join(format!("{safe_sid}.ndjson"));

        // Never log typed plaintext! Record only target ref/selector and text length.
        let target_ref = req
            .args
            .get("ref")
            .or_else(|| req.args.get("targetRef"))
            .or_else(|| req.args.get("target"))
            .and_then(|v| v.as_str())
            .map(redact_text);
        let selector = req
            .args
            .get("selector")
            .and_then(|v| v.as_str())
            .map(redact_text);
        let text_len = if op == "type" {
            req.args
                .get("text")
                .and_then(|v| v.as_str())
                .map(|s| s.chars().count())
        } else {
            None
        };

        let entry = json!({
            "tsMs": now_epoch_ms(),
            "sessionId": session_id,
            "op": op,
            "actor": req.actor,
            "ref": target_ref,
            "selector": selector,
            "textLen": text_len,
            "ok": ok,
            "errorCode": error_code,
            "tookMs": took_ms,
        });
        let Ok(mut line) = serde_json::to_string(&entry) else {
            return;
        };
        line.push('\n');

        let mut opts = OpenOptions::new();
        opts.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        if let Ok(mut f) = opts.open(&audit_path) {
            let _ = f.write_all(line.as_bytes());
        }
    }

    fn acquire_agent_lease(
        &self,
        session_id: &str,
        actor: &Option<WppActor>,
        op: &str,
        caption: &str,
    ) -> Result<(), WppError> {
        let now_ms = now_epoch_ms();
        let (transitioned, lease, project_slug) = {
            let mut reg = self.registry.lock().map_err(|_| {
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    "workbench registry lock poisoned",
                )
            })?;
            let Some(sess) = reg.sessions.get_mut(session_id) else {
                return Err(WppError::new(
                    WppErrorCode::NoSession,
                    format!("workbench session '{session_id}' not found"),
                ));
            };
            if sess.lease.holder == LeaseHolder::Human {
                return Err(WppError::new(
                    WppErrorCode::HumanTookOver,
                    format!(
                        "human user took over session '{session_id}'; release control in UI before resuming automated actions"
                    ),
                ));
            }
            let was_agent = sess.lease.holder == LeaseHolder::Agent;
            sess.lease = LeaseState {
                holder: LeaseHolder::Agent,
                actor_task: actor.as_ref().and_then(|a| a.task.clone()),
                updated_at_ms: now_ms,
            };
            sess.updated_at_ms = now_ms;
            (!was_agent, sess.lease.clone(), sess.project_slug.clone())
        };

        let ev = json!({
            "wpp": WPP_PROTOCOL_VERSION,
            "event": "lease",
            "instanceId": self.instance_id,
            "eventId": self.next_event_id(),
            "sessionId": session_id,
            "projectSlug": project_slug,
            "holder": "agent",
            "reason": if transitioned { "agent_acquired" } else { "agent_action" },
            "op": op,
            "caption": redact_text(caption),
            "lease": lease,
            "tsMs": now_ms,
        });
        self.event_bus.publish(GatewayEvent::Workbench(ev));
        Ok(())
    }

    /// Called by `NativeWebviewHost::on_page_load` on real WKWebView document loads (including
    /// in-page link clicks, redirects, meta refreshes, and reloads). Synchronizes `session.url`
    /// and bumps `session.epoch` monotonically so stale refs from previous documents are rejected.
    pub fn on_native_page_load(&self, session_id: &str, live_url: &str, is_started: bool) {
        let trimmed = live_url.trim();
        if trimmed.is_empty() {
            return;
        }
        let now_ms = now_epoch_ms();
        let page_event = {
            let Ok(mut reg) = self.registry.lock() else {
                return;
            };
            let Some(sess) = reg.sessions.get_mut(session_id) else {
                return;
            };
            // Ignore initial bootstrap `about:blank` before first real navigation unless session is about:blank.
            if trimmed.eq_ignore_ascii_case("about:blank")
                && !sess.url.eq_ignore_ascii_case("about:blank")
            {
                return;
            }
            let is_same_local_preview = sess
                .preview_url
                .as_deref()
                .map(|p| p == trimmed)
                .unwrap_or(false);
            let url_changed = !is_same_local_preview && sess.url != trimmed;
            if url_changed {
                sess.url = trimmed.to_string();
                if !trimmed.starts_with("dudu-wb://") {
                    sess.local_path = None;
                    sess.preview_url = None;
                }
            }
            if is_started || url_changed {
                sess.epoch = sess.epoch.saturating_add(1);
                sess.updated_at_ms = now_ms;
                if let Ok(mut loaded) = self.last_loaded_epoch.lock() {
                    if is_started {
                        loaded.remove(session_id);
                    } else {
                        loaded.insert(session_id.to_string(), sess.epoch);
                    }
                }
                Some((
                    sess.url.clone(),
                    sess.epoch,
                    sess.project_slug.clone(),
                ))
            } else {
                // Document finished loading (`PageLoadEvent::Finished`) without URL change:
                // emit `page: load` at most once per `(session_id, epoch)` so the frontend
                // 1px progress line completes cleanly while duplicate Finished callbacks are dropped.
                let should_emit = self
                    .last_loaded_epoch
                    .lock()
                    .map(|mut loaded| {
                        if loaded.get(session_id).copied() == Some(sess.epoch) {
                            false
                        } else {
                            loaded.insert(session_id.to_string(), sess.epoch);
                            true
                        }
                    })
                    .unwrap_or(false);
                if should_emit {
                    Some((
                        sess.url.clone(),
                        sess.epoch,
                        sess.project_slug.clone(),
                    ))
                } else {
                    None
                }
            }
        };
        if let Some((url, epoch, project_slug)) = page_event {
            let ev = json!({
                "wpp": WPP_PROTOCOL_VERSION,
                "event": "page",
                "instanceId": self.instance_id,
                "eventId": self.next_event_id(),
                "sessionId": session_id,
                "projectSlug": project_slug,
                "data": {
                    "type": if is_started { "navigate" } else { "load" },
                    "url": redact_text(&url),
                    "epoch": epoch,
                },
                "tsMs": now_ms,
            });
            self.event_bus.publish(GatewayEvent::Workbench(ev));
        }
    }

    /// Publishes a trusted keyboard shortcut intercepted inside the isolated WKContentWorld
    /// (e.g. `⌘-` / `⌘+` / `⌘0` / `⌘L` / `⌘⇧C`) so the frontend updates panel-scoped zoom or
    /// focus without zooming the host application window.
    pub fn notify_browser_shortcut(&self, session_id: &str, action: &str) {
        let sid = session_id.trim();
        let act = action.trim();
        if sid.is_empty() || act.is_empty() {
            return;
        }
        let allowed = matches!(
            act,
            "zoom_in"
                | "zoom_out"
                | "zoom_reset"
                | "zoom_fit"
                | "focus_address"
                | "toggle_annotate"
                | "reload"
                | "hard_reload"
        );
        if !allowed {
            return;
        }
        let project_slug = self
            .registry
            .lock()
            .ok()
            .and_then(|reg| reg.sessions.get(sid).and_then(|s| s.project_slug.clone()));
        let ev = json!({
            "wpp": WPP_PROTOCOL_VERSION,
            "event": "shortcut",
            "instanceId": self.instance_id,
            "eventId": self.next_event_id(),
            "sessionId": sid,
            "projectSlug": project_slug,
            "action": act,
            "tsMs": now_epoch_ms(),
        });
        self.event_bus.publish(GatewayEvent::Workbench(ev));
    }

    /// Synchronizes `PageSession.url` (and bumps `epoch` if the URL changed via SPA `pushState`
    /// or in-page redirect) against the child WebView's live current URL.
    fn sync_live_url_for_session(
        &self,
        session_id: &str,
        live_url: &str,
    ) -> Result<PageSession, WppError> {
        let trimmed = live_url.trim();
        let now_ms = now_epoch_ms();
        let mut reg = self.registry.lock().map_err(|_| {
            WppError::new(
                WppErrorCode::InvalidRequest,
                "workbench registry lock poisoned",
            )
        })?;
        let Some(sess) = reg.sessions.get_mut(session_id) else {
            return Err(WppError::new(
                WppErrorCode::NoSession,
                format!("workbench session '{session_id}' not found"),
            ));
        };
        if !trimmed.is_empty()
            && !(trimmed.eq_ignore_ascii_case("about:blank")
                && !sess.url.eq_ignore_ascii_case("about:blank"))
        {
            let is_same_local_preview = sess
                .preview_url
                .as_deref()
                .map(|p| p == trimmed)
                .unwrap_or(false);
            if !is_same_local_preview && sess.url != trimmed {
                sess.url = trimmed.to_string();
                if !trimmed.starts_with("dudu-wb://") {
                    sess.local_path = None;
                    sess.preview_url = None;
                }
                sess.epoch = sess.epoch.saturating_add(1);
                sess.updated_at_ms = now_ms;
            }
        }
        Ok(sess.clone())
    }

    fn normalize_ref_id(raw: &str) -> String {
        let trimmed = raw.trim();
        if trimmed.starts_with('@') {
            trimmed.to_string()
        } else if trimmed.len() >= 2
            && (trimmed.starts_with('e') || trimmed.starts_with('E'))
            && trimmed[1..].chars().all(|c| c.is_ascii_digit())
        {
            format!("@{}", trimmed.to_ascii_lowercase())
        } else {
            trimmed.to_string()
        }
    }

    fn extract_ref_number(norm_ref: &str) -> Option<u64> {
        norm_ref
            .strip_prefix("@e")
            .and_then(|digits| digits.parse::<u64>().ok())
    }

    fn validate_host_ref_and_epoch(
        &self,
        session: &PageSession,
        target_ref: Option<&str>,
        requested_epoch: Option<u64>,
    ) -> Result<(), WppError> {
        if let Some(req_ep) = requested_epoch {
            if req_ep != session.epoch {
                return Err(WppError::with_details(
                    WppErrorCode::StaleRef,
                    format!(
                        "requested epoch {req_ep} does not match current session epoch {}; capture a new snapshot",
                        session.epoch
                    ),
                    json!({
                        "requestedEpoch": req_ep,
                        "currentEpoch": session.epoch,
                        "sessionId": session.id,
                    }),
                ));
            }
        }
        if let Some(raw_ref) = target_ref.map(str::trim).filter(|s| !s.is_empty()) {
            let norm = Self::normalize_ref_id(raw_ref);
            let reg = self.registry.lock().map_err(|_| {
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    "workbench registry lock poisoned",
                )
            })?;
            if let Some(ref_map) = reg.session_ref_epochs.get(&session.id) {
                match ref_map.get(&norm).copied() {
                    Some(issued_epoch) if issued_epoch != session.epoch => {
                        return Err(WppError::with_details(
                            WppErrorCode::StaleRef,
                            format!(
                                "ref {norm} from epoch {issued_epoch} is stale; current epoch is {}; capture a new snapshot",
                                session.epoch
                            ),
                            json!({
                                "ref": norm,
                                "refEpoch": issued_epoch,
                                "currentEpoch": session.epoch,
                                "sessionId": session.id,
                            }),
                        ));
                    }
                    None if session.epoch > 1 || !ref_map.is_empty() => {
                        return Err(WppError::with_details(
                            WppErrorCode::StaleRef,
                            format!(
                                "ref {norm} was not issued in current epoch {}; capture a new snapshot",
                                session.epoch
                            ),
                            json!({
                                "ref": norm,
                                "currentEpoch": session.epoch,
                                "sessionId": session.id,
                            }),
                        ));
                    }
                    _ => {}
                }
            }
        }
        Ok(())
    }

    fn current_ref_base(&self, session_id: &str) -> u64 {
        self.registry
            .lock()
            .ok()
            .and_then(|reg| reg.session_next_ref_seq.get(session_id).copied())
            .unwrap_or(0)
    }

    fn record_snapshot_metadata(
        &self,
        session_id: &str,
        start_epoch: u64,
        result: &mut Value,
    ) -> Result<u64, WppError> {
        let runtime_epoch = result.get("epoch").and_then(|v| v.as_u64()).unwrap_or(0);
        let runtime_max_ref = result
            .get("maxRefNum")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);

        let mut issued_refs = Vec::new();
        let mut max_seen_ref = runtime_max_ref;
        if let Some(elements) = result.get("elements").and_then(|v| v.as_array()) {
            for item in elements {
                if let Some(raw_ref) = item.get("ref").and_then(|v| v.as_str()) {
                    let norm = Self::normalize_ref_id(raw_ref);
                    if let Some(n) = Self::extract_ref_number(&norm) {
                        max_seen_ref = max_seen_ref.max(n);
                    }
                    issued_refs.push(norm);
                }
            }
        }

        let effective_epoch = {
            let mut reg = self.registry.lock().map_err(|_| {
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    "workbench registry lock poisoned",
                )
            })?;
            let Some(sess) = reg.sessions.get_mut(session_id) else {
                return Err(WppError::new(
                    WppErrorCode::NoSession,
                    format!("workbench session '{session_id}' was closed during snapshot"),
                ));
            };
            // If navigation occurred while `snapshot` was in flight, DISCARD the stale DOM/refs
            // instead of tagging the old page's refs with the new epoch!
            if sess.epoch != start_epoch {
                return Err(WppError::with_details(
                    WppErrorCode::StaleRef,
                    format!(
                        "navigation occurred during snapshot (started at epoch {start_epoch}, current epoch {}); retry snapshot",
                        sess.epoch
                    ),
                    json!({
                        "reason": "navigation_changed",
                        "startEpoch": start_epoch,
                        "currentEpoch": sess.epoch,
                        "sessionId": session_id,
                    }),
                ));
            }
            if runtime_epoch > 0 && runtime_epoch != start_epoch {
                if runtime_epoch > sess.epoch {
                    sess.epoch = runtime_epoch;
                }
                return Err(WppError::with_details(
                    WppErrorCode::StaleRef,
                    format!(
                        "page navigation epoch drifted during snapshot (started {start_epoch}, runtime {runtime_epoch}); retry snapshot"
                    ),
                    json!({
                        "reason": "navigation_changed",
                        "startEpoch": start_epoch,
                        "runtimeEpoch": runtime_epoch,
                        "currentEpoch": sess.epoch,
                        "sessionId": session_id,
                    }),
                ));
            }

            let seq_entry = reg
                .session_next_ref_seq
                .entry(session_id.to_string())
                .or_insert(0);
            if max_seen_ref > *seq_entry {
                *seq_entry = max_seen_ref;
            }

            let ref_map = reg
                .session_ref_epochs
                .entry(session_id.to_string())
                .or_default();
            for r in issued_refs {
                ref_map.insert(r, start_epoch);
            }
            start_epoch
        };

        if let Some(obj) = result.as_object_mut() {
            obj.insert("epoch".to_string(), json!(effective_epoch));
        }
        Ok(effective_epoch)
    }

    fn verify_session_d3_for_agent(&self, session: &PageSession) -> Result<PolicyContext, WppError> {
        let ctx = self
            .registry
            .lock()
            .map_err(|_| {
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    "workbench registry lock poisoned",
                )
            })?
            // Strictly uses Agent D3 policy (NEVER includes `session_human_allowed_hosts`).
            .build_policy_context(session.project_slug.as_deref());

        let target = session
            .local_path
            .as_deref()
            .unwrap_or(session.url.as_str());
        match evaluate_target(target, &ctx) {
            PolicyDecision::Allow(_) => Ok(ctx),
            PolicyDecision::NeedsConfirmation(conf) => Err(WppError::with_details(
                WppErrorCode::NeedsConfirmation,
                conf.reason,
                json!({
                    "url": conf.normalized_url,
                    "host": conf.host,
                    "domainClass": conf.domain_class,
                    "needsConfirmation": true,
                    "sessionId": session.id,
                    "projectSlug": session.project_slug,
                }),
            )),
            PolicyDecision::Deny(err) => Err(err),
        }
    }

    async fn forward_layer2_to_remote_gui(
        &self,
        req: WppRequest,
        timeout: Duration,
    ) -> Option<WppResponse> {
        let (tx, inflight) = {
            let guard = self.remote_l2_bridge.lock().ok()?;
            let bridge = guard.as_ref()?;
            (bridge.tx.clone(), bridge.inflight.clone())
        };

        let fwd_id = format!("l2-{}", REMOTE_L2_REQ_SEQ.fetch_add(1, Ordering::SeqCst));
        let (resp_tx, resp_rx) = oneshot::channel();
        if let Ok(mut map) = inflight.lock() {
            map.insert(fwd_id.clone(), resp_tx);
        } else {
            return None;
        }

        let req_id = req.id.clone();
        if tx
            .send(RemoteL2Envelope {
                req_id: fwd_id.clone(),
                request: req,
            })
            .is_err()
        {
            if let Ok(mut map) = inflight.lock() {
                map.remove(&fwd_id);
            }
            return None;
        }

        match tokio::time::timeout(timeout, resp_rx).await {
            Ok(Ok(mut resp)) => {
                resp.id = req_id;
                Some(resp)
            }
            Ok(Err(_)) => Some(WppResponse::err(
                req_id,
                WppError::new(
                    WppErrorCode::NoViewer,
                    "attached GUI viewer disconnected before completing Layer 2 operation",
                ),
            )),
            Err(_) => {
                if let Ok(mut map) = inflight.lock() {
                    map.remove(&fwd_id);
                }
                Some(WppResponse::err(
                    req_id,
                    WppError::new(
                        WppErrorCode::Timeout,
                        format!(
                            "timed out waiting for attached GUI viewer ({}ms)",
                            timeout.as_millis()
                        ),
                    ),
                ))
            }
        }
    }

    fn parse_runtime_envelope(raw: Value, session_id: &str) -> Result<Value, WppError> {
        let ok = raw.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
        if ok {
            let mut result = raw.get("result").cloned().unwrap_or_else(|| json!({}));
            redact_json_value(&mut result);
            if let Some(obj) = result.as_object_mut() {
                obj.entry("sessionId".to_string())
                    .or_insert_with(|| Value::String(session_id.to_string()));
            }
            return Ok(result);
        }
        let err_obj = raw.get("error").cloned().unwrap_or(Value::Null);
        let code_str = err_obj
            .get("code")
            .and_then(|v| v.as_str())
            .unwrap_or("invalid_request");
        let code = match code_str {
            "no_session" => WppErrorCode::NoSession,
            "no_viewer" => WppErrorCode::NoViewer,
            "stale_ref" => WppErrorCode::StaleRef,
            "not_visible" => WppErrorCode::NotVisible,
            "not_enabled" => WppErrorCode::NotEnabled,
            "obscured" => WppErrorCode::Obscured,
            "timeout" => WppErrorCode::Timeout,
            "navigated" => WppErrorCode::Navigated,
            "human_took_over" => WppErrorCode::HumanTookOver,
            "policy_denied" => WppErrorCode::PolicyDenied,
            "needs_confirmation" => WppErrorCode::NeedsConfirmation,
            "untrusted_event_blocked" => WppErrorCode::UntrustedEventBlocked,
            "host_unsupported" => WppErrorCode::HostUnsupported,
            "storage_error" => WppErrorCode::StorageError,
            _ => WppErrorCode::InvalidRequest,
        };
        let message = redact_text(
            err_obj
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("page runtime operation failed"),
        );
        let mut details = err_obj.get("details").cloned();
        if let Some(ref mut d) = details {
            redact_json_value(d);
        }
        Err(WppError {
            code,
            message,
            details,
        })
    }

    async fn handle_layer2_op(&self, req: WppRequest) -> WppResponse {
        let started = Instant::now();
        let op = req.op.trim().to_string();
        let Some(session_id) = req.resolved_session_id() else {
            return WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    format!("{op} requires a target session id"),
                ),
            );
        };

        let Some(session) = self.get_session(&session_id) else {
            return WppResponse::err(
                req.id,
                WppError::new(
                    WppErrorCode::NoSession,
                    format!("workbench session '{session_id}' not found"),
                ),
            );
        };

        if let Err(err) = Self::check_actor_project_access(&req.actor, session.project_slug.as_deref()) {
            self.write_audit_entry(&session_id, &op, &req, false, Some(err.code), 0);
            return WppResponse::err(req.id, err);
        }

        if let Err(err) = self.check_rate_limit(&session_id) {
            self.write_audit_entry(&session_id, &op, &req, false, Some(err.code), 0);
            return WppResponse::err(req.id, err);
        }

        let timeout_ms = req
            .deadline_ms
            .unwrap_or(DEFAULT_LAYER2_TIMEOUT_MS)
            .clamp(500, MAX_LAYER2_TIMEOUT_MS);
        let timeout = Duration::from_millis(timeout_ms);

        // If no local PageHost is attached (e.g. headless `dudu-daemon`), try forwarding to an
        // attached L2-capable remote GUI follower; if an older GUI without `"l2"` capability is
        // connected, fail immediately with `l2_unsupported` instead of hanging until timeout.
        let Some(host) = self.page_host() else {
            if let Err(err) = self.verify_session_d3_for_agent(&session) {
                self.write_audit_entry(&session_id, &op, &req, false, Some(err.code), 0);
                return WppResponse::err(req.id, err);
            }
            if let Some(resp) = self.forward_layer2_to_remote_gui(req.clone(), timeout).await {
                let err_code = resp.error.as_ref().map(|e| e.code);
                self.write_audit_entry(
                    &session_id,
                    &op,
                    &req,
                    resp.ok,
                    err_code,
                    started.elapsed().as_millis() as u64,
                );
                return resp;
            }
            let err = if self.remote_gui_subscribers.load(Ordering::SeqCst) > 0 {
                WppError::with_details(
                    WppErrorCode::HostUnsupported,
                    "attached GUI subscriber does not support Layer 2 capability ('l2'); upgrade dudu-app GUI",
                    json!({
                        "reason": "l2_unsupported",
                        "requiredCapability": "l2",
                        "sessionId": session_id,
                    }),
                )
            } else {
                WppError::new(
                    WppErrorCode::NoViewer,
                    "no desktop GUI native workbench host is attached to execute Layer 2 operations",
                )
            };
            self.write_audit_entry(&session_id, &op, &req, false, Some(err.code), 0);
            return WppResponse::err(req.id, err);
        };

        if !host.capabilities().supported {
            let err = WppError::new(
                WppErrorCode::HostUnsupported,
                "native child WebView Layer 2 operations are not supported on this platform",
            );
            self.write_audit_entry(&session_id, &op, &req, false, Some(err.code), 0);
            return WppResponse::err(req.id, err);
        }

        if !host.has_view(&session_id) {
            let err = WppError::new(
                WppErrorCode::NoViewer,
                format!(
                    "desktop native webview for session '{session_id}' is not mounted yet; open or reveal the browser tab first"
                ),
            );
            self.write_audit_entry(&session_id, &op, &req, false, Some(err.code), 0);
            return WppResponse::err(req.id, err);
        }

        let outcome: Result<Value, WppError> = if op == "screenshot" {
            // For screenshots, defer live-URL D3 validation and start_epoch capture until AFTER
            // acquiring the per-session `screenshot_lock`, and re-verify before writing to disk.
            self.execute_screenshot_op(&host, &session_id, &req, timeout)
                .await
        } else {
            // Re-sync session with the child WebView's REAL current URL (fail-closed: NEVER fall back
            // to cached session.url if live URL cannot be read from the native webview) and re-enforce
            // D3 policy against that live URL BEFORE executing any Layer 2 operation.
            let (session, _policy_ctx) = match self
                .read_live_url_and_verify_d3(&host, &session_id)
                .await
            {
                Ok(pair) => pair,
                Err(err) => {
                    self.write_audit_entry(&session_id, &op, &req, false, Some(err.code), 0);
                    return WppResponse::err(req.id, err);
                }
            };

            // Enforce host-authoritative epoch & ref freshness before dispatching mutating/ref ops.
            let req_ref = req
                .args
                .get("ref")
                .or_else(|| req.args.get("targetRef"))
                .or_else(|| req.args.get("target"))
                .and_then(|v| v.as_str());
            let req_epoch = req
                .args
                .get("epoch")
                .or_else(|| req.args.get("expectedEpoch"))
                .or_else(|| req.args.get("expected_epoch"))
                .and_then(|v| v.as_u64());
            if op != "snapshot" && op != "console" {
                if let Err(err) = self.validate_host_ref_and_epoch(&session, req_ref, req_epoch) {
                    self.write_audit_entry(&session_id, &op, &req, false, Some(err.code), 0);
                    return WppResponse::err(req.id, err);
                }
            }

            if is_layer2_mutating_op(&op) {
                let target_hint = req_ref
                    .or_else(|| req.args.get("selector").and_then(|v| v.as_str()))
                    .unwrap_or("");
                let caption = if target_hint.is_empty() {
                    op.clone()
                } else {
                    format!("{op} {target_hint}")
                };
                if let Err(err) = self.acquire_agent_lease(&session_id, &req.actor, &op, &caption) {
                    self.write_audit_entry(&session_id, &op, &req, false, Some(err.code), 0);
                    return WppResponse::err(req.id, err);
                }
            }

            // Validate typed args and inject host-authoritative `_hostEpoch` & `_refBase`
            let mut validated_args = match self.validate_and_normalize_l2_args(&op, &req.args) {
                Ok(v) => v,
                Err(err) => {
                    self.write_audit_entry(&session_id, &op, &req, false, Some(err.code), 0);
                    return WppResponse::err(req.id, err);
                }
            };
            let start_epoch = session.epoch;
            if let Some(obj) = validated_args.as_object_mut() {
                obj.insert("_hostEpoch".to_string(), json!(start_epoch));
                obj.insert(
                    "_refBase".to_string(),
                    json!(self.current_ref_base(&session_id)),
                );
            }
            match host
                .eval_runtime(&session_id, &op, validated_args, timeout)
                .await
            {
                Ok(raw) => match Self::parse_runtime_envelope(raw, &session_id) {
                    Ok(mut res) => {
                        if op == "snapshot" {
                            match self.record_snapshot_metadata(&session_id, start_epoch, &mut res) {
                                Ok(_) => Ok(res),
                                Err(err) => Err(err),
                            }
                        } else {
                            Ok(res)
                        }
                    }
                    Err(err) => Err(err),
                },
                Err(err) => Err(err),
            }
        };

        let took_ms = started.elapsed().as_millis() as u64;
        match outcome {
            Ok(mut result) => {
                if let Some(obj) = result.as_object_mut() {
                    obj.insert("sessionId".to_string(), Value::String(session_id.clone()));
                    obj.insert("tookMs".to_string(), json!(took_ms));
                }
                self.write_audit_entry(&session_id, &op, &req, true, None, took_ms);
                WppResponse::ok(req.id, result)
            }
            Err(err) => {
                self.write_audit_entry(&session_id, &op, &req, false, Some(err.code), took_ms);
                WppResponse::err(req.id, err)
            }
        }
    }

    fn validate_and_normalize_l2_args(&self, op: &str, raw: &Value) -> Result<Value, WppError> {
        match op {
            "snapshot" => {
                let parsed: SnapshotArgs = serde_json::from_value(raw.clone()).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("invalid snapshot args: {e}"))
                })?;
                serde_json::to_value(parsed).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("failed encoding args: {e}"))
                })
            }
            "click" => {
                let parsed: ClickArgs = serde_json::from_value(raw.clone()).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("invalid click args: {e}"))
                })?;
                if parsed.target_ref.is_none()
                    && parsed.selector.is_none()
                    && (parsed.x.is_none() || parsed.y.is_none())
                {
                    return Err(WppError::new(
                        WppErrorCode::InvalidRequest,
                        "click requires ref, selector, or x/y coordinates",
                    ));
                }
                serde_json::to_value(parsed).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("failed encoding args: {e}"))
                })
            }
            "type" => {
                let parsed: TypeArgs = serde_json::from_value(raw.clone()).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("invalid type args: {e}"))
                })?;
                if parsed.target_ref.is_none() && parsed.selector.is_none() {
                    return Err(WppError::new(
                        WppErrorCode::InvalidRequest,
                        "type requires ref or selector",
                    ));
                }
                if parsed.text.is_none() {
                    return Err(WppError::new(
                        WppErrorCode::InvalidRequest,
                        "type requires 'text'",
                    ));
                }
                serde_json::to_value(parsed).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("failed encoding args: {e}"))
                })
            }
            "press" => {
                let parsed: PressArgs = serde_json::from_value(raw.clone()).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("invalid press args: {e}"))
                })?;
                if parsed
                    .key
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .is_none()
                {
                    return Err(WppError::new(
                        WppErrorCode::InvalidRequest,
                        "press requires non-empty 'key'",
                    ));
                }
                serde_json::to_value(parsed).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("failed encoding args: {e}"))
                })
            }
            "select" => {
                let parsed: SelectArgs = serde_json::from_value(raw.clone()).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("invalid select args: {e}"))
                })?;
                if parsed.target_ref.is_none() && parsed.selector.is_none() {
                    return Err(WppError::new(
                        WppErrorCode::InvalidRequest,
                        "select requires ref or selector",
                    ));
                }
                serde_json::to_value(parsed).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("failed encoding args: {e}"))
                })
            }
            "hover" => {
                let parsed: HoverArgs = serde_json::from_value(raw.clone()).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("invalid hover args: {e}"))
                })?;
                if parsed.target_ref.is_none() && parsed.selector.is_none() {
                    return Err(WppError::new(
                        WppErrorCode::InvalidRequest,
                        "hover requires ref or selector",
                    ));
                }
                serde_json::to_value(parsed).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("failed encoding args: {e}"))
                })
            }
            "scroll" => {
                let parsed: ScrollArgs = serde_json::from_value(raw.clone()).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("invalid scroll args: {e}"))
                })?;
                serde_json::to_value(parsed).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("failed encoding args: {e}"))
                })
            }
            "wait" => {
                let mut parsed: WaitArgs = serde_json::from_value(raw.clone()).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("invalid wait args: {e}"))
                })?;
                if let Some(t) = parsed.timeout_ms {
                    parsed.timeout_ms = Some(t.clamp(100, MAX_LAYER2_TIMEOUT_MS));
                }
                serde_json::to_value(parsed).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("failed encoding args: {e}"))
                })
            }
            "console" => {
                let parsed: ConsoleArgs = serde_json::from_value(raw.clone()).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("invalid console args: {e}"))
                })?;
                serde_json::to_value(parsed).map_err(|e| {
                    WppError::new(WppErrorCode::InvalidRequest, format!("failed encoding args: {e}"))
                })
            }
            _ => Ok(raw.clone()),
        }
    }

    /// Reads the live current URL from the native child WebView (fail-closed: never falls back
    /// to cached `session.url`), syncs it into the session (bumping `epoch` if the URL changed),
    /// and enforces D3 policy for Agent Layer 2 operations.
    async fn read_live_url_and_verify_d3(
        &self,
        host: &Arc<dyn PageHost>,
        session_id: &str,
    ) -> Result<(PageSession, PolicyContext), WppError> {
        let live_url = match host.current_url(session_id).await {
            Ok(Some(url)) if !url.trim().is_empty() => url,
            Ok(_) => {
                return Err(WppError::with_details(
                    WppErrorCode::NoViewer,
                    format!(
                        "unable to read live current URL from native webview for session '{session_id}'; refusing Layer 2 operation under D3 fail-closed policy"
                    ),
                    json!({ "reason": "live_url_unavailable", "sessionId": session_id }),
                ));
            }
            Err(err) => return Err(err),
        };
        let session = self.sync_live_url_for_session(session_id, &live_url)?;
        let policy_ctx = self.verify_session_d3_for_agent(&session)?;
        Ok((session, policy_ctx))
    }

    async fn execute_screenshot_op(
        &self,
        host: &Arc<dyn PageHost>,
        session_id: &str,
        req: &WppRequest,
        timeout: Duration,
    ) -> Result<Value, WppError> {
        let args: ScreenshotArgs = serde_json::from_value(req.args.clone()).map_err(|e| {
            WppError::new(
                WppErrorCode::InvalidRequest,
                format!("invalid screenshot args: {e}"),
            )
        })?;

        // Serialize `D3/epoch check -> pin dir -> maskSecrets(true) -> take_screenshot ->
        // maskSecrets(false) -> post-capture D3/epoch re-check -> atomic write` per session.
        // If this request had to queue behind an earlier screenshot, record the epoch at enqueue
        // time so a navigation occurring while queued causes fail-closed `stale_ref`.
        let shot_lock = self.screenshot_lock_for(session_id);
        let (queued_epoch, _shot_guard) = match shot_lock.try_lock() {
            Ok(g) => (None, g),
            Err(_) => {
                let ep = self.get_session(session_id).map(|s| s.epoch);
                let g = shot_lock.lock().await;
                (ep, g)
            }
        };

        // 1. Post-lock live URL D3 verification & host-authoritative `start_epoch` capture.
        let (session, policy_ctx) = self.read_live_url_and_verify_d3(host, session_id).await?;
        if let Some(enqueued_ep) = queued_epoch {
            if session.epoch != enqueued_ep {
                return Err(WppError::with_details(
                    WppErrorCode::StaleRef,
                    format!(
                        "navigation occurred while screenshot was queued (queued at epoch {enqueued_ep}, current epoch {}); retry screenshot",
                        session.epoch
                    ),
                    json!({
                        "reason": "navigation_changed",
                        "startEpoch": enqueued_ep,
                        "currentEpoch": session.epoch,
                        "sessionId": session_id,
                    }),
                ));
            }
        }
        let start_epoch = session.epoch;

        self.validate_host_ref_and_epoch(&session, args.target_ref.as_deref(), args.epoch)?;

        // 2. Pin the validated parent directory fd BEFORE capturing (O_DIRECTORY | O_NOFOLLOW
        //    on root + every segment, recording verified `(dev, ino)` identities).
        let pinned_target = if let Some(ref raw_out) = args.out {
            pin_project_screenshot_target(raw_out, &policy_ctx)?
        } else {
            let base_dir = self
                .resolve_ledger_home()
                .map(|h| h.join("workbench").join("screenshots"))
                .unwrap_or_else(|| std::env::temp_dir().join("dudu-workbench-screenshots"));
            std::fs::create_dir_all(&base_dir).map_err(|e| {
                WppError::new(
                    WppErrorCode::StorageError,
                    format!("failed creating screenshot directory: {e}"),
                )
            })?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ =
                    std::fs::set_permissions(&base_dir, std::fs::Permissions::from_mode(0o700));
            }
            let nonce = PERSIST_TEMP_NONCE.fetch_add(1, Ordering::Relaxed);
            let safe_sid: String = session
                .id
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .collect();
            let file_name = format!("{safe_sid}-{}-{nonce}.png", now_epoch_ms());
            pin_default_screenshot_target(&base_dir, &file_name)?
        };

        let clip = if args.target_ref.is_some() || args.selector.is_some() {
            let rect_raw = host
                .eval_runtime(
                    &session.id,
                    "getElementRect",
                    json!({
                        "targetRef": args.target_ref,
                        "selector": args.selector,
                        "epoch": args.epoch,
                        "_hostEpoch": start_epoch,
                        "_refBase": self.current_ref_base(&session.id),
                    }),
                    timeout,
                )
                .await?;
            let rect_res = Self::parse_runtime_envelope(rect_raw, &session.id)?;
            let b = rect_res.get("bounds").ok_or_else(|| {
                WppError::new(WppErrorCode::NotVisible, "element bounds unavailable")
            })?;
            Some(BoundsRect {
                x: b.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0),
                y: b.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0),
                width: b.get("w").and_then(|v| v.as_f64()).unwrap_or(0.0),
                height: b.get("h").and_then(|v| v.as_f64()).unwrap_or(0.0),
            })
        } else {
            None
        };

        // 3. Fail-closed secret masking -> native screenshot capture -> unmask.
        let mask_raw = host
            .eval_runtime(
                &session.id,
                "maskSecrets",
                json!({
                    "enabled": true,
                    "_hostEpoch": start_epoch,
                }),
                Duration::from_secs(2),
            )
            .await
            .map_err(|e| {
                WppError::new(
                    WppErrorCode::PolicyDenied,
                    format!("refusing screenshot because secret masking failed: {}", e.message),
                )
            })?;
        Self::parse_runtime_envelope(mask_raw, &session.id).map_err(|e| {
            WppError::new(
                WppErrorCode::PolicyDenied,
                format!("refusing screenshot because secret masking failed: {}", e.message),
            )
        })?;

        let is_full_viewport = clip.is_none();
        let capture_res = host.take_screenshot(&session.id, clip, timeout).await;
        let _ = host
            .eval_runtime(
                &session.id,
                "maskSecrets",
                json!({
                    "enabled": false,
                    "_hostEpoch": start_epoch,
                }),
                Duration::from_secs(2),
            )
            .await;

        let capture = capture_res?;

        // 4. Pre-write re-verification: confirm live URL still satisfies D3 AND session epoch
        //    has NOT changed during capture; if navigation occurred, discard PNG and refuse write!
        let (post_session, _post_policy) = self.read_live_url_and_verify_d3(host, session_id).await?;
        if post_session.epoch != start_epoch {
            return Err(WppError::with_details(
                WppErrorCode::StaleRef,
                format!(
                    "navigation occurred during screenshot capture (started at epoch {start_epoch}, current epoch {}); retry screenshot",
                    post_session.epoch
                ),
                json!({
                    "reason": "navigation_changed",
                    "startEpoch": start_epoch,
                    "currentEpoch": post_session.epoch,
                    "sessionId": session_id,
                }),
            ));
        }

        // 5. Atomic fd-pinned write + post-renameat `(dev, ino)` path verification inside root.
        write_pinned_screenshot_atomic(&pinned_target, &capture.png_bytes)?;

        // Warm the bounded D2 mirror frame cache with this already-masked, D3-verified full frame.
        if is_full_viewport {
            let encoded = base64::engine::general_purpose::STANDARD.encode(&capture.png_bytes);
            self.store_mirror_frame(WorkbenchFramePayload {
                session_id: post_session.id.clone(),
                project_slug: post_session.project_slug.clone(),
                url: redact_text(&post_session.url),
                title: post_session.title.as_deref().map(redact_text),
                epoch: start_epoch,
                width: capture.width,
                height: capture.height,
                viewport_width: capture.width,
                viewport_height: capture.height,
                captured_at_ms: now_epoch_ms(),
                masked: true,
                stale: false,
                mime_type: "image/png".to_string(),
                image_data_url: format!("data:image/png;base64,{encoded}"),
                elements: Vec::new(),
            });
        }

        Ok(json!({
            "sessionId": session.id,
            "path": pinned_target.display_path.to_string_lossy(),
            "width": capture.width,
            "height": capture.height,
            "bytes": capture.png_bytes.len(),
            "mimeType": "image/png",
            "epoch": start_epoch,
        }))
    }

    /// Ensures a `PageSession` exists for a desktop UI browser tab (creating one if the tab was
    /// opened manually by the human user rather than by an Agent `open` command).
    pub fn ensure_ui_session(
        &self,
        session_id: Option<&str>,
        url: &str,
        preview_url: Option<&str>,
        project_slug: Option<&str>,
        title: Option<&str>,
        human_initiated: bool,
    ) -> Result<PageSession, WppError> {
        let trimmed_url = url.trim();
        if trimmed_url.is_empty() {
            return Err(WppError::new(
                WppErrorCode::InvalidRequest,
                "url must not be empty",
            ));
        }

        // Extract external host for human-initiated navigation (scoped to this session only).
        let parsed_host = reqwest::Url::parse(trimmed_url)
            .ok()
            .filter(|u| matches!(u.scheme(), "http" | "https"))
            .and_then(|u| {
                u.host_str()
                    .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
            });

        let now_ms = now_epoch_ms();
        let mut reg = self.registry.lock().map_err(|_| {
            WppError::new(
                WppErrorCode::InvalidRequest,
                "workbench registry lock poisoned",
            )
        })?;

        let target_sid = session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                let mut id = generate_session_id();
                while reg.sessions.contains_key(&id) {
                    id = generate_session_id();
                }
                id
            });

        if human_initiated {
            if let Some(ref host) = parsed_host {
                reg.session_human_allowed_hosts
                    .entry(target_sid.clone())
                    .or_default()
                    .insert(host.clone());
            }
        }

        if let Some(existing) = reg.sessions.get_mut(&target_sid) {
            let mut changed = false;
            if existing.url != trimmed_url {
                existing.url = trimmed_url.to_string();
                existing.preview_url = preview_url
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                existing.epoch = existing.epoch.saturating_add(1);
                existing.updated_at_ms = now_ms;
                changed = true;
            }
            if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
                if existing.title.as_deref() != Some(t) {
                    existing.title = Some(t.to_string());
                    changed = true;
                }
            }
            let cloned = existing.clone();
            drop(reg);
            if changed {
                self.broadcast_ui_session_upsert(&cloned);
            }
            return Ok(cloned);
        }

        let domain_class = if trimmed_url.eq_ignore_ascii_case("about:blank") {
            DomainClass::AboutBlank
        } else if trimmed_url.starts_with("file:") || preview_url.is_some() {
            DomainClass::LocalFile
        } else if matches!(
            parsed_host.as_deref(),
            Some("localhost" | "127.0.0.1" | "[::1]")
        ) {
            DomainClass::Loopback
        } else {
            DomainClass::External
        };

        let sess = PageSession {
            id: target_sid.clone(),
            project_slug: normalize_project_slug(project_slug),
            tab_id: target_sid.clone(),
            url: trimmed_url.to_string(),
            local_path: None,
            preview_url: preview_url
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            title: title
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            epoch: 1,
            reload_nonce: 0,
            owner: if human_initiated {
                "human".to_string()
            } else {
                "agent".to_string()
            },
            lease: LeaseState {
                holder: LeaseHolder::None,
                actor_task: None,
                updated_at_ms: now_ms,
            },
            policy: SessionPolicyState {
                domain_class,
                host: parsed_host,
                needs_confirmation: false,
            },
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        };
        reg.order.push(target_sid.clone());
        reg.sessions.insert(target_sid, sess.clone());
        drop(reg);
        self.broadcast_ui_session_upsert(&sess);
        Ok(sess)
    }

    fn broadcast_ui_session_upsert(&self, sess: &PageSession) {
        if let Some(tx) = self
            .follower_session_sync
            .lock()
            .ok()
            .and_then(|slot| slot.as_ref().map(|c| c.tx.clone()))
        {
            let _ = tx.send(FollowerSessionSyncOp::Upsert(sess.clone()));
            return;
        }
        // Primary host: broadcast on EventBus so any subscribed Daemon follower mirrors the session.
        let ev = json!({
            "wpp": WPP_PROTOCOL_VERSION,
            "op": "ui_session_upsert",
            "instanceId": self.instance_id,
            "eventId": self.next_event_id(),
            "sessionId": sess.id,
            "projectSlug": sess.project_slug,
            "session": sess,
            "tsMs": now_epoch_ms(),
        });
        self.event_bus.publish(GatewayEvent::Workbench(ev));
    }

    pub fn notify_ui_session_closed(&self, session_id: &str) {
        let sid = session_id.trim();
        if sid.is_empty() {
            return;
        }
        self.clear_mirror_frame(sid);
        if let Ok(mut reg) = self.registry.lock() {
            reg.sessions.remove(sid);
            reg.order.retain(|id| id != sid);
        }
        if let Some(tx) = self
            .follower_session_sync
            .lock()
            .ok()
            .and_then(|slot| slot.as_ref().map(|c| c.tx.clone()))
        {
            let _ = tx.send(FollowerSessionSyncOp::Remove(sid.to_string()));
            return;
        }
        let ev = json!({
            "wpp": WPP_PROTOCOL_VERSION,
            "op": "ui_session_remove",
            "instanceId": self.instance_id,
            "eventId": self.next_event_id(),
            "sessionId": sid,
            "tsMs": now_epoch_ms(),
        });
        self.event_bus.publish(GatewayEvent::Workbench(ev));
    }

    pub fn store_mirror_frame(&self, frame: WorkbenchFramePayload) {
        let Ok(mut cache) = self.mirror_frames.lock() else {
            return;
        };
        cache.insert(frame.session_id.clone(), frame);
        while cache.len() > MAX_MIRROR_FRAME_CACHE {
            let oldest_key = cache
                .iter()
                .min_by_key(|(_, f)| f.captured_at_ms)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest_key {
                cache.remove(&k);
            } else {
                break;
            }
        }
    }

    pub fn clear_mirror_frame(&self, session_id: &str) {
        if let Ok(mut cache) = self.mirror_frames.lock() {
            cache.remove(session_id);
        }
    }

    /// Lists active desktop workbench sessions for D2 Web/iOS read-only Mirror.
    /// Redacts URLs and titles before leaving the host.
    pub fn list_mirror_sessions(&self, project_slug: Option<&str>) -> Vec<MirrorSessionSummary> {
        let host = self.page_host();
        let sessions = self.list_sessions(project_slug);
        let cache_meta: HashMap<String, u64> = self
            .mirror_frames
            .lock()
            .ok()
            .map(|c| c.iter().map(|(k, v)| (k.clone(), v.captured_at_ms)).collect())
            .unwrap_or_default();

        let remote_gui_attached = host.is_none() && self.has_remote_mirror_bridge();
        let mut out: Vec<MirrorSessionSummary> = sessions
            .into_iter()
            .map(|s| {
                let has_live_view =
                    host.as_ref().is_some_and(|h| h.has_view(&s.id)) || remote_gui_attached;
                let last_captured_at_ms = cache_meta.get(&s.id).copied();
                MirrorSessionSummary {
                    session_id: s.id,
                    project_slug: s.project_slug,
                    url: redact_text(&s.url),
                    title: s.title.as_deref().map(redact_text),
                    epoch: s.epoch,
                    owner: s.owner,
                    lease: s.lease,
                    updated_at_ms: s.updated_at_ms,
                    has_live_view,
                    has_cached_frame: last_captured_at_ms.is_some(),
                    last_captured_at_ms,
                }
            })
            .collect();
        out.sort_by(|a, b| {
            b.has_live_view
                .cmp(&a.has_live_view)
                .then_with(|| b.updated_at_ms.cmp(&a.updated_at_ms))
        });
        out
    }

    /// Captures a fail-closed secret-masked screenshot frame (and optional semantic element list)
    /// for Desktop Annotation Mode (P0-d) or D2 Web/iOS Read-Only Mirror.
    ///
    /// Security invariants:
    /// - Serialized per session with `screenshot_lock_for(session_id)` so concurrent screenshots
    ///   never unmask secrets early.
    /// - Blocks dangerous URL schemes and unauthorized `file://` targets via D3 `evaluate_target`.
    /// - Fail-closed on `maskSecrets(true)`: NEVER captures or returns an unmasked screenshot.
    /// - Re-verifies live URL & session epoch after capture so mid-navigation frames are discarded.
    /// - Falls back to the latest cached masked frame (`stale: true`) when no native view is
    ///   currently mounted (e.g. tab hidden or headless daemon).
    pub async fn capture_session_frame(
        &self,
        session_id: &str,
        refresh: bool,
        include_snapshot: bool,
    ) -> Result<WorkbenchFramePayload, WppError> {
        let sid = session_id.trim();
        if sid.is_empty() {
            return Err(WppError::new(
                WppErrorCode::InvalidRequest,
                "sessionId must not be empty",
            ));
        }

        let initial_session = self.get_session(sid).ok_or_else(|| {
            WppError::new(
                WppErrorCode::NoSession,
                format!("workbench session '{sid}' not found"),
            )
        })?;

        if !refresh {
            if let Ok(cache) = self.mirror_frames.lock() {
                if let Some(cached) = cache.get(sid) {
                    if cached.epoch == initial_session.epoch
                        && (!include_snapshot || !cached.elements.is_empty())
                    {
                        return Ok(cached.clone());
                    }
                }
            }
        }

        let host_opt = self.page_host();
        let can_capture_live = host_opt.as_ref().is_some_and(|h| h.has_view(sid));
        if !can_capture_live {
            // Forward over the trusted internal daemon <-> GUI mirror channel
            // (supports BOTH daemon-primary -> GUI-follower AND daemon-follower -> GUI-primary).
            if self.has_remote_mirror_bridge() {
                if let Some(reply) = self
                    .forward_mirror_frame_to_gui(
                        sid,
                        refresh,
                        include_snapshot,
                        Duration::from_secs(15),
                    )
                    .await
                {
                    match reply {
                        Ok(frame) => {
                            self.store_mirror_frame(frame.clone());
                            return Ok(frame);
                        }
                        Err(err) => {
                            // Fail closed on policy / masking denials (never serve cached frame).
                            if err.code == WppErrorCode::PolicyDenied {
                                return Err(err);
                            }
                            // If GUI has no mounted view yet, serve cached frame if available.
                            if let Ok(cache) = self.mirror_frames.lock() {
                                if let Some(cached) = cache.get(sid) {
                                    let mut stale_frame = cached.clone();
                                    stale_frame.stale = true;
                                    return Ok(stale_frame);
                                }
                            }
                            return Err(err);
                        }
                    }
                }
            }

            if let Ok(cache) = self.mirror_frames.lock() {
                if let Some(cached) = cache.get(sid) {
                    let mut stale_frame = cached.clone();
                    stale_frame.stale = true;
                    return Ok(stale_frame);
                }
            }
            return Err(WppError::new(
                WppErrorCode::NoViewer,
                format!(
                    "desktop native webview for session '{sid}' is not mounted yet; open the page on desktop first"
                ),
            ));
        }

        let host = host_opt.unwrap();
        let shot_lock = self.screenshot_lock_for(sid);
        let (queued_epoch, _shot_guard) = match shot_lock.try_lock() {
            Ok(g) => (None, g),
            Err(_) => {
                let ep = self.get_session(sid).map(|s| s.epoch);
                let g = shot_lock.lock().await;
                (ep, g)
            }
        };

        // 1. Read live URL (fail-closed) & verify D3 scheme/file policy for human-initiated capture.
        let live_url = match host.current_url(sid).await {
            Ok(Some(url)) if !url.trim().is_empty() => url,
            Ok(_) => {
                return Err(WppError::new(
                    WppErrorCode::NoViewer,
                    format!("unable to read live current URL from native webview for session '{sid}'"),
                ));
            }
            Err(err) => return Err(err),
        };
        let session = self.sync_live_url_for_session(sid, &live_url)?;
        if let Some(enqueued_ep) = queued_epoch {
            if session.epoch != enqueued_ep {
                return Err(WppError::new(
                    WppErrorCode::StaleRef,
                    format!(
                        "navigation occurred while frame capture was queued (epoch {enqueued_ep} -> {})",
                        session.epoch
                    ),
                ));
            }
        }
        let policy_ctx = self.policy_context_for_session(&session.id);
        if let PolicyDecision::Deny(err) = evaluate_target(&session.url, &policy_ctx) {
            return Err(err);
        }
        let start_epoch = session.epoch;

        // 2. Fail-closed secret masking -> native screenshot capture -> unmask.
        let mask_raw = host
            .eval_runtime(
                sid,
                "maskSecrets",
                json!({
                    "enabled": true,
                    "_hostEpoch": start_epoch,
                }),
                Duration::from_secs(2),
            )
            .await
            .map_err(|e| {
                WppError::new(
                    WppErrorCode::PolicyDenied,
                    format!("refusing frame capture because secret masking failed: {}", e.message),
                )
            })?;
        Self::parse_runtime_envelope(mask_raw, sid).map_err(|e| {
            WppError::new(
                WppErrorCode::PolicyDenied,
                format!("refusing frame capture because secret masking failed: {}", e.message),
            )
        })?;

        let capture_res = host
            .take_screenshot(sid, None, Duration::from_secs(6))
            .await;

        let _ = host
            .eval_runtime(
                sid,
                "maskSecrets",
                json!({
                    "enabled": false,
                    "_hostEpoch": start_epoch,
                }),
                Duration::from_secs(2),
            )
            .await;

        let capture = capture_res?;

        // 3. Post-capture live URL & epoch verification: discard frame if navigation happened mid-capture.
        let post_live_url = match host.current_url(sid).await {
            Ok(Some(url)) if !url.trim().is_empty() => url,
            Ok(_) => {
                return Err(WppError::new(
                    WppErrorCode::NoViewer,
                    format!("unable to verify post-capture URL for session '{sid}'"),
                ));
            }
            Err(err) => return Err(err),
        };
        let post_session = self.sync_live_url_for_session(sid, &post_live_url)?;
        let post_policy_ctx = self.policy_context_for_session(&post_session.id);
        if let PolicyDecision::Deny(err) = evaluate_target(&post_session.url, &post_policy_ctx) {
            return Err(err);
        }
        if post_session.epoch != start_epoch {
            return Err(WppError::new(
                WppErrorCode::StaleRef,
                format!(
                    "navigation occurred during frame capture (epoch {start_epoch} -> {}); retry",
                    post_session.epoch
                ),
            ));
        }

        // 4. Optional semantic snapshot (non-fatal) so annotations can bind to `@eN` refs & viewport dims.
        let mut viewport_width = capture.width;
        let mut viewport_height = capture.height;
        let mut title = post_session.title.clone();
        let mut elements: Vec<WorkbenchFrameElement> = Vec::new();

        if include_snapshot {
            if let Ok(snap_raw) = host
                .eval_runtime(
                    sid,
                    "snapshot",
                    json!({
                        "interactiveOnly": false,
                        "maxNodes": 160,
                        "_hostEpoch": start_epoch,
                        "_refBase": self.current_ref_base(sid),
                    }),
                    Duration::from_secs(3),
                )
                .await
            {
                if let Ok(mut snap) = Self::parse_runtime_envelope(snap_raw, sid) {
                    if self
                        .record_snapshot_metadata(sid, start_epoch, &mut snap)
                        .is_ok()
                    {
                        if let Some(vp) = snap.get("viewport") {
                            if let Some(vw) = vp.get("width").and_then(|v| v.as_u64()) {
                                if vw > 0 {
                                    viewport_width = vw.min(u32::MAX as u64) as u32;
                                }
                            }
                            if let Some(vh) = vp.get("height").and_then(|v| v.as_u64()) {
                                if vh > 0 {
                                    viewport_height = vh.min(u32::MAX as u64) as u32;
                                }
                            }
                        }
                        if let Some(t) = snap
                            .get("title")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            title = Some(t.to_string());
                        }
                        if let Some(arr) = snap.get("elements").and_then(|v| v.as_array()) {
                            for el in arr {
                                let Some(el_ref) = el
                                    .get("ref")
                                    .and_then(|v| v.as_str())
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                else {
                                    continue;
                                };
                                let Some(bounds) = el.get("bounds") else {
                                    continue;
                                };
                                let x = bounds.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
                                let y = bounds.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
                                let w = bounds.get("w").and_then(|v| v.as_f64()).unwrap_or(0.0);
                                let h = bounds.get("h").and_then(|v| v.as_f64()).unwrap_or(0.0);
                                if !(w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0) {
                                    continue;
                                }
                                let role = el
                                    .get("role")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("generic")
                                    .to_string();
                                let name = el
                                    .get("name")
                                    .and_then(|v| v.as_str())
                                    .map(redact_text)
                                    .unwrap_or_default();
                                elements.push(WorkbenchFrameElement {
                                    element_ref: el_ref.to_string(),
                                    role,
                                    name,
                                    x,
                                    y,
                                    w,
                                    h,
                                });
                            }
                        }
                    }
                }
            }
        }

        let encoded = base64::engine::general_purpose::STANDARD.encode(&capture.png_bytes);
        let payload = WorkbenchFramePayload {
            session_id: post_session.id.clone(),
            project_slug: post_session.project_slug.clone(),
            url: redact_text(&post_session.url),
            title: title.as_deref().map(redact_text),
            epoch: start_epoch,
            width: capture.width,
            height: capture.height,
            viewport_width,
            viewport_height,
            captured_at_ms: now_epoch_ms(),
            masked: true,
            stale: false,
            mime_type: "image/png".to_string(),
            image_data_url: format!("data:image/png;base64,{encoded}"),
            elements,
        };
        self.store_mirror_frame(payload.clone());
        Ok(payload)
    }
}

fn validate_safe_slug(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.starts_with('.')
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        return Err(format!("invalid {label}: contains disallowed path characters"));
    }
    Ok(trimmed.to_string())
}

/// Persists a client-composited annotated PNG safely into `<ledger_home>/projects/<slug>/attachments`
/// (or `<ledger_home>/tmp/attachments` if no project slug is given), defending against path
/// traversal, symlinks (`O_DIRECTORY | O_NOFOLLOW`), non-PNG payloads, and oversized uploads.
pub async fn save_annotated_png_core(
    core: &crate::host_core::HostCore,
    project_slug: Option<String>,
    session_id: Option<String>,
    png_base64: String,
    machine: Option<String>,
    terminal: Option<String>,
) -> Result<crate::types::StagedAttachment, String> {
    let raw = png_base64.trim();
    let payload = raw
        .strip_prefix("data:image/png;base64,")
        .or_else(|| raw.strip_prefix("DATA:IMAGE/PNG;BASE64,"))
        .unwrap_or(raw)
        .trim();
    if payload.is_empty() {
        return Err("annotated image payload is empty".to_string());
    }
    let max_b64_len = (MAX_ANNOTATION_PNG_BYTES / 3 + 2) * 4;
    if payload.len() > max_b64_len {
        return Err(format!(
            "annotated PNG exceeds maximum allowed size ({} MiB)",
            MAX_ANNOTATION_PNG_BYTES / (1024 * 1024)
        ));
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|e| format!("invalid base64 PNG payload: {e}"))?;
    if decoded.is_empty() || decoded.len() > MAX_ANNOTATION_PNG_BYTES {
        return Err(format!(
            "annotated PNG size {} bytes is out of allowed bounds",
            decoded.len()
        ));
    }
    if decoded.len() < PNG_MAGIC.len() || decoded[..PNG_MAGIC.len()] != PNG_MAGIC {
        return Err("annotated image payload must be a valid PNG".to_string());
    }

    let safe_slug = match project_slug
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(s) => Some(validate_safe_slug(s, "projectSlug")?),
        None => None,
    };

    let safe_sid: String = session_id
        .as_deref()
        .unwrap_or("mirror")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(32)
        .collect();
    let safe_sid = if safe_sid.is_empty() {
        "mirror".to_string()
    } else {
        safe_sid
    };

    let env = core.get_env().await;
    let base_root = env.ledger_home.clone();
    std::fs::create_dir_all(&base_root)
        .map_err(|e| format!("failed preparing ledger home: {e}"))?;
    let canon_root = std::fs::canonicalize(&base_root)
        .map_err(|e| format!("failed resolving ledger home: {e}"))?;

    let rel_dir = match safe_slug {
        Some(ref slug) => PathBuf::from("projects").join(slug).join("attachments"),
        None => PathBuf::from("tmp").join("attachments"),
    };

    let mut rand_bytes = [0u8; 4];
    rand::thread_rng().fill_bytes(&mut rand_bytes);
    let rand_hex = format!(
        "{:02x}{:02x}{:02x}{:02x}",
        rand_bytes[0], rand_bytes[1], rand_bytes[2], rand_bytes[3]
    );
    let file_name = format!("wb-annotate-{safe_sid}-{}-{rand_hex}.png", now_epoch_ms());

    let pinned = pin_or_create_attachment_target(&canon_root, &rel_dir, &file_name)
        .map_err(|e| e.message)?;
    write_pinned_screenshot_atomic(&pinned, &decoded).map_err(|e| e.message)?;

    let local_path = pinned.display_path.to_string_lossy().to_string();
    let mut result_path = local_path.clone();

    let norm_machine = machine
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let norm_term = terminal
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if let Some(m) = norm_machine {
        let Some(t) = norm_term else {
            return Err(format!(
                "failed uploading annotated image to remote machine '{m}': missing remote terminal address"
            ));
        };
        let remote_target = crate::hc_client::qualify_hc_terminal(Some(m.as_str()), &t);
        let put_val = crate::hc_client::hc_put_core(core, remote_target, local_path.clone())
            .await
            .map_err(|e| format!("failed uploading annotated image to remote machine '{m}': {e}"))?;
        let Some(rp) = put_val
            .get("remote_path")
            .or_else(|| put_val.get("path"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Err(format!(
                "remote upload to machine '{m}' succeeded without returning a remote attachment path"
            ));
        };
        result_path = rp.to_string();
    }

    Ok(crate::types::StagedAttachment {
        path: result_path,
        name: file_name,
        bytes: decoded.len() as u64,
        is_image: true,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSyncArgs {
    #[serde(default)]
    pub session_id: Option<String>,
    pub url: String,
    #[serde(default)]
    pub preview_url: Option<String>,
    #[serde(default)]
    pub project_slug: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    pub bounds: BoundsRect,
    pub visible: bool,
    #[serde(default)]
    pub human_initiated: bool,
    #[serde(default)]
    pub sync_seq: Option<u64>,
    #[serde(default)]
    pub zoom: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSyncResult {
    pub session_id: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_url: Option<String>,
    pub lease: LeaseState,
}

#[tauri::command]
pub fn take_pending_workbench_events(state: tauri::State<'_, crate::AppState>) -> Vec<Value> {
    state.core.workbench.take_pending_events()
}

#[tauri::command]
pub fn workbench_native_capabilities(
    state: tauri::State<'_, crate::AppState>,
) -> NativeCapabilities {
    state.core.workbench.native_capabilities()
}

#[tauri::command]
pub async fn workbench_native_sync(
    state: tauri::State<'_, crate::AppState>,
    args: NativeSyncArgs,
) -> Result<NativeSyncResult, String> {
    let wb = state.core.workbench.clone();
    let Some(host) = wb.page_host() else {
        return Err("native workbench host is not attached".to_string());
    };
    if !host.capabilities().supported {
        return Err("native child webview is not supported on this platform".to_string());
    }
    let session = wb
        .ensure_ui_session(
            args.session_id.as_deref(),
            &args.url,
            args.preview_url.as_deref(),
            args.project_slug.as_deref(),
            args.title.as_deref(),
            args.human_initiated,
        )
        .map_err(|e| e.message)?;
    if let Some(zoom) = args.zoom {
        let clamped = crate::workbench::host_native::clamp_native_zoom(zoom);
        let _ = host.set_zoom(&session.id, clamped).await;
    }
    host.sync_view(
        &session,
        args.bounds,
        args.visible,
        args.sync_seq.unwrap_or(0),
    )
    .await
    .map_err(|e| e.message)?;
    Ok(NativeSyncResult {
        session_id: session.id,
        url: session.url,
        preview_url: session.preview_url,
        lease: session.lease,
    })
}

#[tauri::command]
pub async fn workbench_native_hide(
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
    sync_seq: Option<u64>,
) -> Result<(), String> {
    if let Some(host) = state.core.workbench.page_host() {
        host.hide_view(session_id.trim(), sync_seq.unwrap_or(0))
            .await
            .map_err(|e| e.message)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn workbench_native_hide_all(
    state: tauri::State<'_, crate::AppState>,
    sync_seq: Option<u64>,
) -> Result<(), String> {
    if let Some(host) = state.core.workbench.page_host() {
        host.hide_all(sync_seq.unwrap_or(0))
            .await
            .map_err(|e| e.message)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn workbench_native_navigate(
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
    url: String,
    project_slug: Option<String>,
) -> Result<NativeSyncResult, String> {
    let wb = state.core.workbench.clone();
    let session = wb
        .ensure_ui_session(
            Some(session_id.trim()),
            &url,
            None,
            project_slug.as_deref(),
            None,
            true,
        )
        .map_err(|e| e.message)?;
    if let Some(host) = wb.page_host() {
        if host.has_view(&session.id) {
            host.navigate_view(&session).await.map_err(|e| e.message)?;
        }
    }
    Ok(NativeSyncResult {
        session_id: session.id,
        url: session.url,
        preview_url: session.preview_url,
        lease: session.lease,
    })
}

#[tauri::command]
pub async fn workbench_native_reload(
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
    hard: Option<bool>,
) -> Result<(), String> {
    if let Some(host) = state.core.workbench.page_host() {
        host.reload_view(session_id.trim(), hard.unwrap_or(false))
            .await
            .map_err(|e| e.message)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn workbench_native_set_zoom(
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
    zoom: f64,
) -> Result<f64, String> {
    let clamped = crate::workbench::host_native::clamp_native_zoom(zoom);
    if let Some(host) = state.core.workbench.page_host() {
        host.set_zoom(session_id.trim(), clamped)
            .await
            .map_err(|e| e.message)?;
    }
    Ok(clamped)
}

#[tauri::command]
pub async fn workbench_native_clear_cache(
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
) -> Result<(), String> {
    if let Some(host) = state.core.workbench.page_host() {
        host.clear_cache(session_id.trim())
            .await
            .map_err(|e| e.message)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn workbench_native_console(
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
    limit: Option<u32>,
) -> Result<Value, String> {
    let sid = session_id.trim();
    let Some(host) = state.core.workbench.page_host() else {
        return Ok(json!({ "entries": [] }));
    };
    if !host.has_view(sid) {
        return Ok(json!({ "entries": [] }));
    }
    let lim = limit.unwrap_or(100).clamp(1, 500);
    let raw = host
        .eval_runtime(
            sid,
            "console",
            json!({ "limit": lim }),
            Duration::from_secs(3),
        )
        .await
        .map_err(|e| e.message)?;
    let mut parsed = WorkbenchManager::parse_runtime_envelope(raw, sid).map_err(|e| e.message)?;
    redact_json_value(&mut parsed);
    Ok(parsed)
}

#[tauri::command]
pub async fn workbench_native_close(
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
) -> Result<(), String> {
    let sid = session_id.trim();
    state.core.workbench.notify_ui_session_closed(sid);
    if let Some(host) = state.core.workbench.page_host() {
        host.close_view(sid).await.map_err(|e| e.message)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn workbench_native_capture_preview(
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
) -> Result<Option<String>, String> {
    let sid = session_id.trim();
    match state
        .core
        .workbench
        .capture_session_frame(sid, true, false)
        .await
    {
        Ok(frame) => Ok(Some(frame.image_data_url)),
        Err(_) => Ok(None),
    }
}

#[tauri::command]
pub fn workbench_list_sessions(
    state: tauri::State<'_, crate::AppState>,
    project_slug: Option<String>,
) -> Vec<MirrorSessionSummary> {
    state
        .core
        .workbench
        .list_mirror_sessions(project_slug.as_deref())
}

#[tauri::command]
pub async fn workbench_capture_frame(
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
    refresh: Option<bool>,
    include_snapshot: Option<bool>,
) -> Result<WorkbenchFramePayload, String> {
    state
        .core
        .workbench
        .capture_session_frame(
            session_id.trim(),
            refresh.unwrap_or(true),
            include_snapshot.unwrap_or(true),
        )
        .await
        .map_err(|e| e.message)
}

#[tauri::command]
pub async fn workbench_save_annotation_image(
    state: tauri::State<'_, crate::AppState>,
    project_slug: Option<String>,
    session_id: Option<String>,
    png_base64: String,
    machine: Option<String>,
    terminal: Option<String>,
) -> Result<crate::types::StagedAttachment, String> {
    save_annotated_png_core(
        &state.core,
        project_slug,
        session_id,
        png_base64,
        machine,
        terminal,
    )
    .await
}

#[tauri::command]
pub fn workbench_lease_takeover(
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
) -> Option<LeaseState> {
    state
        .core
        .workbench
        .notify_human_takeover(session_id.trim(), "user_button")
}

#[tauri::command]
pub fn workbench_lease_release(
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
) -> Option<LeaseState> {
    state.core.workbench.release_human_lease(session_id.trim())
}

#[cfg(test)]
mod tests;
