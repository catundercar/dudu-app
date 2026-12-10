pub mod directories;

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use rfd::AsyncFileDialog;
use tauri::State;
use tokio::process::Command;

use crate::hc_client::{hc_put_core, posix_single_quote, qualify_hc_terminal, run_hc_remote_exec};
use crate::host_core::HostCore;
use crate::pmlib_bridge::strip_machine_prefix;
use crate::shell_env::{expand_tilde, ResolvedEnv};
use crate::types::{LocalFileBase64, StagedAttachment};
use crate::AppState;

const DEFAULT_MAX_READ_BYTES: u64 = 25 * 1024 * 1024; // 25 MiB
const DEFAULT_REPO_FILES_LIMIT: usize = 10_000;
const REPO_FILES_FALLBACK_MAX_DEPTH: usize = 6;
const REPO_FILES_SKIP_DIRS: &[&str] = &[".git", "node_modules", ".venv", "target", "__pycache__"];

/// Native macOS clipboard image extractor (PNGf primary, TIFF + `sips` fallback).
/// Arguments passed via `argv`: `item 1` = target `.png` path, `item 2` = destination folder.
#[cfg(target_os = "macos")]
const SAVE_CLIPBOARD_APPLESCRIPT: &str = r#"on run argv
set target to item 1 of argv
set fmt to "png"
try
  set img to the clipboard as «class PNGf»
on error
  try
    set img to the clipboard as TIFF picture
    set fmt to "tiff"
  on error
    return "none"
  end try
end try
do shell script "mkdir -p " & quoted form of (item 2 of argv)
set outPath to target
if fmt is "tiff" then set outPath to target & ".tiff"
set f to open for access POSIX file outPath with write permission
try
  set eof f to 0
  write img to f
  close access f
on error e
  try
    close access f
  end try
  do shell script "rm -f " & quoted form of outPath
  error e
end try
if fmt is "tiff" then do shell script "s=0; sips -s format png " & quoted form of outPath & " --out " & quoted form of target & " >/dev/null || s=$?; rm -f " & quoted form of outPath & "; exit $s"
return "saved"
end run"#;

pub fn is_image_path(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico" | "heic" | "avif" | "tif" | "tiff"
    )
}

pub fn detect_mime_type(path: &Path, bytes: &[u8]) -> String {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return "image/png".to_string();
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg".to_string();
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "image/gif".to_string();
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp".to_string();
    }
    if bytes.starts_with(b"%PDF-") {
        return "application/pdf".to_string();
    }

    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("heic") => "image/heic",
        Some("avif") => "image/avif",
        Some("tif" | "tiff") => "image/tiff",
        Some("pdf") => "application/pdf",
        Some("json") => "application/json",
        Some("md" | "markdown") => "text/markdown",
        Some("txt" | "log") => "text/plain",
        Some("html" | "htm") => "text/html",
        _ => "application/octet-stream",
    }
    .to_string()
}

fn now_timestamp_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn default_staging_dir(ledger_home: &Path, subdir: &str) -> PathBuf {
    // Respect the rule not to create `<ledgerHome>` prematurely if it doesn't exist yet!
    if ledger_home.is_dir() {
        ledger_home.join("tmp").join(subdir)
    } else {
        std::env::temp_dir().join("dudu").join(subdir)
    }
}

pub fn sanitize_file_name(raw: &str) -> String {
    let leaf = raw
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();

    let mut cleaned = String::with_capacity(leaf.len());
    for ch in leaf.chars() {
        if ch.is_control() || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            cleaned.push('_');
        } else if ch.is_whitespace() {
            cleaned.push('_');
        } else {
            cleaned.push(ch);
        }
    }
    let trimmed = cleaned.trim_matches(|c: char| c == '.' || c == '_');
    if trimmed.is_empty() {
        "attachment.bin".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn sanitize_slug(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(trimmed.len());
    for ch in trimmed.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
            out.push(ch);
        } else if !ch.is_control() && ch != '/' && ch != '\\' && !ch.is_whitespace() {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    let clean = out.trim_matches('.');
    if clean.is_empty() || clean == "." || clean == ".." {
        None
    } else {
        Some(clean.to_string())
    }
}

pub fn decode_base64_payload(raw: &str) -> Result<Vec<u8>, String> {
    let trimmed = raw.trim();
    let payload = match trimmed.find(";base64,") {
        Some(idx) if trimmed.starts_with("data:") => &trimmed[idx + 8..],
        _ => trimmed,
    };
    let clean: String = payload.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    BASE64_STANDARD
        .decode(&clean)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(&clean))
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(&clean))
        .map_err(|e| format!("invalid base64 data: {}", e))
}

/// Resolve the remote `<machine>/<terminal>` target for `hc put`, ensuring `<machine>/` is
/// qualified ONCE (e.g. `vps/t7`, never `vps/vps/t7`), or `None` if target is purely local.
pub fn qualify_remote_terminal(machine: Option<&str>, terminal: Option<&str>) -> Option<String> {
    let clean_machine = machine
        .map(str::trim)
        .map(|s| s.trim_matches('/'))
        .filter(|s| !s.is_empty());
    let clean_terminal = terminal.map(str::trim).filter(|s| !s.is_empty())?;

    if clean_machine.is_some() || clean_terminal.contains('/') {
        let qualified = qualify_hc_terminal(clean_machine, clean_terminal);
        if qualified.contains('/') {
            return Some(qualified);
        }
    }
    None
}

pub async fn upload_attachment_core(
    core: &HostCore,
    project_slug: Option<String>,
    dest_dir: Option<String>,
    file_name: String,
    data_base64: String,
    machine: Option<String>,
    terminal: Option<String>,
) -> Result<StagedAttachment, String> {
    let decoded = decode_base64_payload(&data_base64)?;
    if decoded.len() as u64 > DEFAULT_MAX_READ_BYTES {
        return Err(format!(
            "attachment exceeds maximum size ({} > {} bytes)",
            decoded.len(),
            DEFAULT_MAX_READ_BYTES
        ));
    }

    let safe_name = sanitize_file_name(&file_name);
    let env = core.get_env().await;
    let clean_machine = machine.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let clean_terminal = terminal.as_deref().map(str::trim).filter(|s| !s.is_empty());

    let unprefixed_slug = project_slug.as_deref().map(|raw| match clean_machine {
        Some(m) => strip_machine_prefix(m, raw),
        None => raw.to_string(),
    });

    let folder = if let Some(raw_dir) = dest_dir.as_deref().map(str::trim).filter(|s| !s.is_empty())
    {
        expand_tilde(raw_dir, &env.home_dir)
    } else if let Some(slug) = unprefixed_slug.as_deref().and_then(sanitize_slug) {
        if env.ledger_home.is_dir() {
            env.ledger_home.join("projects").join(slug).join("attachments")
        } else {
            std::env::temp_dir()
                .join("dudu")
                .join("projects")
                .join(slug)
                .join("attachments")
        }
    } else {
        default_staging_dir(&env.ledger_home, "attachments")
    };

    tokio::fs::create_dir_all(&folder)
        .await
        .map_err(|e| format!("failed to create attachment dir {}: {}", folder.display(), e))?;

    let final_file_name = format!("{}-{}", now_timestamp_ms(), safe_name);
    let local_dest = folder.join(&final_file_name);
    tokio::fs::write(&local_dest, &decoded)
        .await
        .map_err(|e| format!("failed writing attachment {}: {}", local_dest.display(), e))?;

    let bytes = decoded.len() as u64;
    let is_image = is_image_path(&local_dest);
    let mut result_path = local_dest.to_string_lossy().into_owned();

    if let Some(remote_target) = qualify_remote_terminal(clean_machine, clean_terminal) {
        let put_val = hc_put_core(core, remote_target, result_path.clone()).await?;
        let remote_landed = put_val
            .get("path")
            .or_else(|| put_val.get("remote_path"))
            .or_else(|| put_val.get("dest"))
            .and_then(|v| v.as_str())
            .or_else(|| put_val.as_str());
        if let Some(rp) = remote_landed.map(str::trim).filter(|s| !s.is_empty()) {
            result_path = rp.to_string();
        }
    }

    Ok(StagedAttachment {
        path: result_path,
        name: safe_name,
        bytes,
        is_image,
    })
}

#[tauri::command]
pub async fn pick_folder(default_path: Option<String>, state: State<'_, AppState>) -> Result<Option<String>, String> {
    let env = state.core.get_env().await;
    let mut dialog = AsyncFileDialog::new();
    if let Some(raw) = default_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let dir = expand_tilde(raw, &env.home_dir);
        if dir.is_dir() {
            dialog = dialog.set_directory(dir);
        }
    }
    Ok(dialog
        .pick_folder()
        .await
        .map(|h| h.path().to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn pick_files(
    multiple: Option<bool>,
    extensions: Option<Vec<String>>,
    default_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let env = state.core.get_env().await;
    let mut dialog = AsyncFileDialog::new();
    if let Some(raw) = default_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let dir = expand_tilde(raw, &env.home_dir);
        if dir.is_dir() {
            dialog = dialog.set_directory(dir);
        }
    }
    if let Some(exts) = extensions {
        let cleaned: Vec<String> = exts
            .into_iter()
            .map(|e| e.trim().trim_start_matches('.').to_string())
            .filter(|e| !e.is_empty())
            .collect();
        if !cleaned.is_empty() {
            let refs: Vec<&str> = cleaned.iter().map(String::as_str).collect();
            dialog = dialog.add_filter("Allowed Files", &refs);
        }
    }

    if multiple.unwrap_or(true) {
        let handles = dialog.pick_files().await.unwrap_or_default();
        Ok(handles
            .into_iter()
            .map(|h| h.path().to_string_lossy().into_owned())
            .collect())
    } else {
        Ok(dialog
            .pick_file()
            .await
            .into_iter()
            .map(|h| h.path().to_string_lossy().into_owned())
            .collect())
    }
}

#[tauri::command]
pub async fn save_clipboard_image(
    dest_dir: Option<String>,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    let env = state.core.get_env().await;
    let folder = match dest_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => expand_tilde(raw, &env.home_dir),
        None => default_staging_dir(&env.ledger_home, "pastes"),
    };

    let filename = format!("paste-{}.png", now_timestamp_ms());
    let target = folder.join(filename);

    #[cfg(target_os = "macos")]
    {
        let target_str = target.to_string_lossy().into_owned();
        let folder_str = folder.to_string_lossy().into_owned();

        let out = tokio::time::timeout(
            Duration::from_secs(10),
            Command::new("osascript")
                .args(["-e", SAVE_CLIPBOARD_APPLESCRIPT, "--", &target_str, &folder_str])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .output(),
        )
        .await
        .map_err(|_| "osascript clipboard read timed out".to_string())?
        .map_err(|e| format!("failed to run osascript: {}", e))?;

        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }

        let status_word = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if status_word == "saved" && target.is_file() {
            if let Ok(meta) = target.metadata() {
                if meta.len() > 0 {
                    return Ok(Some(target_str));
                }
            }
        }
        Ok(None)
    }

    #[cfg(target_os = "windows")]
    {
        let target_str = target.to_string_lossy().into_owned();
        let ps_script = concat!(
            "Add-Type -AssemblyName System.Windows.Forms;",
            "Add-Type -AssemblyName System.Drawing;",
            "$img = [System.Windows.Forms.Clipboard]::GetImage();",
            "if ($null -ne $img) {",
            "  $img.Save($env:DUDU_CLIP_TARGET, [System.Drawing.Imaging.ImageFormat]::Png);",
            "  Write-Output 'saved';",
            "}"
        );
        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-NonInteractive", "-STA", "-Command", ps_script])
            .env("DUDU_CLIP_TARGET", &target_str)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::shell_env::hide_console_window(&mut cmd);

        let out = tokio::time::timeout(Duration::from_secs(10), cmd.output())
            .await
            .map_err(|_| "powershell clipboard read timed out".to_string())?
            .map_err(|e| format!("failed to run powershell: {}", e))?;

        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }

        let status_word = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if status_word == "saved" && target.is_file() {
            if let Ok(meta) = target.metadata() {
                if meta.len() > 0 {
                    return Ok(Some(target_str));
                }
            }
        }
        Ok(None)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = target;
        Ok(None)
    }
}

#[tauri::command]
pub async fn stage_attachment(
    source_path: String,
    dest_dir: Option<String>,
    state: State<'_, AppState>,
) -> Result<StagedAttachment, String> {
    let env = state.core.get_env().await;
    let src = expand_tilde(source_path.trim(), &env.home_dir);
    if !src.is_file() {
        return Err(format!("attachment file does not exist: {}", src.display()));
    }

    let folder = match dest_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => expand_tilde(raw, &env.home_dir),
        None => default_staging_dir(&env.ledger_home, "attachments"),
    };
    tokio::fs::create_dir_all(&folder)
        .await
        .map_err(|e| format!("failed to create staging folder {}: {}", folder.display(), e))?;

    let raw_name = src
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("attachment.bin")
        .to_string();

    let mut dest = folder.join(&raw_name);
    let same_file = match (src.canonicalize(), dest.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    };

    if !same_file {
        if dest.exists() {
            let stem = src
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("attachment");
            let ext = src.extension().and_then(|e| e.to_str());
            let disambiguated = match ext {
                Some(e) if !e.is_empty() => format!("{}-{}.{}", stem, now_timestamp_ms(), e),
                _ => format!("{}-{}", stem, now_timestamp_ms()),
            };
            dest = folder.join(disambiguated);
        }
        tokio::fs::copy(&src, &dest)
            .await
            .map_err(|e| format!("failed copying {} to {}: {}", src.display(), dest.display(), e))?;
    }

    let meta = tokio::fs::metadata(&dest)
        .await
        .map_err(|e| format!("failed reading staged metadata: {}", e))?;
    let final_name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&raw_name)
        .to_string();

    Ok(StagedAttachment {
        path: dest.to_string_lossy().into_owned(),
        name: final_name,
        bytes: meta.len(),
        is_image: is_image_path(&dest),
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn stage_browser_file(
    name: Option<String>,
    file_name: Option<String>,
    mime: Option<String>,
    data_base64: String,
    project_slug: Option<String>,
    dest_dir: Option<String>,
    machine: Option<String>,
    terminal: Option<String>,
    state: State<'_, AppState>,
) -> Result<StagedAttachment, String> {
    let _ = mime;
    let resolved_name = file_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| name.as_deref().map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or("attachment.bin")
        .to_string();

    upload_attachment_core(
        &state.core,
        project_slug,
        dest_dir,
        resolved_name,
        data_base64,
        machine,
        terminal,
    )
    .await
}

pub(crate) const SENSITIVE_DIR_NAMES: &[&str] = &[".git", ".ssh", ".gnupg", ".aws", ".kube", ".docker"];
const SENSITIVE_BASENAMES_EXACT: &[&str] = &[
    ".env",
    ".envrc",
    ".git-credentials",
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".htpasswd",
    "credentials.json",
    "secrets.json",
    "secrets.yaml",
    "secrets.yml",
    "master.key",
];
const ALLOWED_ENV_TEMPLATE_BASENAMES: &[&str] = &[
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env.dist",
];
const SENSITIVE_EXTENSIONS: &[&str] = &[
    "pem", "key", "p12", "pfx", "jks", "keystore", "kdbx", "ppk",
];
const SENSITIVE_KEY_PREFIXES: &[&str] = &["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"];

/// Server-side sensitive path check applied to canonicalized real paths.
/// Blocks secrets/credentials/keys and `.git`/`.ssh`/`.aws`/etc. directories while
/// preserving `.env.example` / `.env.sample` and normal `evidence/` / `briefs/` docs.
pub fn is_sensitive_real_path(path: &Path) -> bool {
    for comp in path.components() {
        if let std::path::Component::Normal(seg) = comp {
            let low = seg.to_string_lossy().to_ascii_lowercase();
            if SENSITIVE_DIR_NAMES.contains(&low.as_str()) {
                return true;
            }
        }
    }

    let Some(base) = path.file_name().and_then(|n| n.to_str()) else {
        return true;
    };
    let low = base.to_ascii_lowercase();

    if ALLOWED_ENV_TEMPLATE_BASENAMES.contains(&low.as_str()) {
        return false;
    }
    if SENSITIVE_BASENAMES_EXACT.contains(&low.as_str()) {
        return true;
    }
    if low.starts_with(".env.") {
        return true;
    }
    if SENSITIVE_KEY_PREFIXES
        .iter()
        .any(|prefix| low.starts_with(prefix))
    {
        return true;
    }
    if low.starts_with("service-account") && low.ends_with(".json") {
        return true;
    }
    if low.contains(".tfstate") {
        return true;
    }
    if let Some(ext) = Path::new(&low).extension().and_then(|e| e.to_str()) {
        if SENSITIVE_EXTENSIONS.contains(&ext) {
            return true;
        }
    }

    false
}

fn extract_registered_workspace_paths(val: &serde_json::Value) -> Vec<String> {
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
    } else if let Some(repo) = val
        .get("repo")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        out.push(repo.to_string());
    }
    out
}

pub(crate) fn collect_local_allowed_read_roots(env: &ResolvedEnv) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut push_canon = |cand: PathBuf| {
        if let Ok(canon) = std::fs::canonicalize(&cand) {
            // Never allow filesystem root (`/`) as an allowed workspace root.
            if canon.parent().is_some() && !roots.contains(&canon) {
                roots.push(canon);
            }
        }
    };

    // 1) `<ledgerHome>/{projects,tmp,memory,quick}` whitelist directories
    for sub in ["projects", "tmp", "memory", "quick"] {
        push_canon(env.ledger_home.join(sub));
    }
    if !env.home_dir.as_os_str().is_empty() {
        let explicit_pm_home = env
            .pm_home_env
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if !explicit_pm_home {
            for alt in [
                env.home_dir.join(".claude").join("pm"),
                env.home_dir.join(".dudu"),
            ] {
                for sub in ["projects", "tmp", "memory", "quick"] {
                    push_canon(alt.join(sub));
                }
            }
        } else {
            let canonical_dudu = env.home_dir.join(".dudu");
            for sub in ["tmp", "quick"] {
                push_canon(canonical_dudu.join(sub));
            }
        }
    }
    // Also allow our temp staging root used when `<ledgerHome>` does not exist yet (e.g. remote-only hosts).
    push_canon(std::env::temp_dir().join("dudu"));

    // 2) Herdr pasted image & evidence directories:
    //    - `~/.herdr/worktrees/` (worker worktree evidence screenshots)
    //    - `~/.cache/herdr/uploads/` (local & remote upload cache)
    //    - `~/.local/state/herdr-core/<instance>/files/` (Herdr pasted images only)
    //    - `~/.gemini/antigravity-cli/brain/` and `~/.gemini/antigravity/brain/` (Antigravity artifact docs & images only)
    push_canon(env.home_dir.join(".herdr").join("worktrees"));
    push_canon(env.home_dir.join(".cache").join("herdr").join("uploads"));
    push_canon(
        env.home_dir
            .join(".gemini")
            .join("antigravity-cli")
            .join("brain"),
    );
    push_canon(env.home_dir.join(".gemini").join("antigravity").join("brain"));
    let herdr_core_state = env.home_dir.join(".local").join("state").join("herdr-core");
    if let Ok(canon_state_root) = std::fs::canonicalize(&herdr_core_state) {
        if let Ok(instances) = std::fs::read_dir(&canon_state_root) {
            for inst in instances.flatten() {
                let files_dir = inst.path().join("files");
                if files_dir.is_dir() {
                    if let Ok(canon_files) = std::fs::canonicalize(&files_dir) {
                        if canon_files.starts_with(&canon_state_root) {
                            push_canon(canon_files);
                        }
                    }
                }
            }
        }
    }

    // 3) Registered project workspace directories from `<ledgerHome>/pms/*.json`
    let pms_dir = env.ledger_home.join("pms");
    if let Ok(entries) = std::fs::read_dir(&pms_dir) {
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
            let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
                continue;
            };
            for raw_dir in extract_registered_workspace_paths(&val) {
                let expanded = expand_tilde(&raw_dir, &env.home_dir);
                push_canon(expanded);
            }
        }
    }

    roots
}

const REMOTE_READ_BASE64_PY: &str = r#"import base64, glob, json, os, sys, tempfile

raw_path = sys.argv[1]
max_bytes = int(sys.argv[2])

if not raw_path or "\x00" in raw_path:
    sys.stderr.write("invalid file path\n")
    sys.exit(1)

expanded = os.path.expanduser(raw_path.strip())
if not os.path.exists(expanded):
    sys.stderr.write(f"file not found: {raw_path}\n")
    sys.exit(1)

real_p = os.path.realpath(expanded)
if not os.path.isfile(real_p):
    sys.stderr.write(f"not a regular file: {raw_path}\n")
    sys.exit(1)

def _same_path(a, b):
    try:
        return os.path.samefile(a, b)
    except OSError:
        return os.path.realpath(a) == os.path.realpath(b)

def _has_pms_entries(base):
    pms_dir = os.path.join(base, "pms")
    return os.path.isdir(pms_dir) and bool(glob.glob(os.path.join(pms_dir, "*.json")))

def resolve_ledger_home(home_dir):
    pm_home_env = (os.environ.get("PM_HOME") or "").strip()
    if pm_home_env:
        return os.path.expanduser(pm_home_env), True
    canonical = os.path.join(home_dir, ".dudu")
    earlier = os.path.join(home_dir, ".claude", "pm")
    if os.path.isdir(earlier):
        if not (os.path.exists(canonical) and _same_path(earlier, canonical)):
            if _has_pms_entries(earlier) or not _has_pms_entries(canonical):
                return earlier, False
    return canonical, False

home = os.path.expanduser("~")
ledger_home, explicit_pm_home = resolve_ledger_home(home)

roots = []
def add_root(cand):
    if not cand:
        return
    exp = os.path.expanduser(cand)
    if not os.path.exists(exp):
        return
    r = os.path.realpath(exp)
    if r and os.path.dirname(r) != r and r not in roots:
        roots.append(r)

def is_within(target, root):
    try:
        return os.path.commonpath([target, root]) == root
    except ValueError:
        return False

for sub in ("projects", "tmp", "memory", "quick"):
    add_root(os.path.join(ledger_home, sub))
if not explicit_pm_home:
    for alt_ledger in (os.path.join(home, ".claude", "pm"), os.path.join(home, ".dudu")):
        for sub in ("projects", "tmp", "memory", "quick"):
            add_root(os.path.join(alt_ledger, sub))
else:
    for sub in ("tmp", "quick"):
        add_root(os.path.join(home, ".dudu", sub))
add_root(os.path.join(tempfile.gettempdir(), "dudu"))
add_root("/tmp/dudu")
add_root(os.path.join(home, ".herdr", "worktrees"))
add_root(os.path.join(home, ".cache", "herdr", "uploads"))
add_root(os.path.join(home, ".gemini", "antigravity-cli", "brain"))
add_root(os.path.join(home, ".gemini", "antigravity", "brain"))

herdr_state = os.path.join(home, ".local", "state", "herdr-core")
if os.path.isdir(herdr_state):
    real_herdr_state = os.path.realpath(herdr_state)
    for files_dir in glob.glob(os.path.join(real_herdr_state, "*", "files")):
        if os.path.isdir(files_dir):
            real_files = os.path.realpath(files_dir)
            if is_within(real_files, real_herdr_state):
                add_root(real_files)

pms_dir = os.path.join(ledger_home, "pms")
if os.path.isdir(pms_dir):
    for pfile in glob.glob(os.path.join(pms_dir, "*.json")):
        try:
            with open(pfile, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        folders = data.get("folders")
        if isinstance(folders, list):
            for item in folders:
                if isinstance(item, dict):
                    p = str(item.get("path") or "").strip()
                    if p:
                        add_root(p)
                elif isinstance(item, str) and item.strip():
                    add_root(item.strip())
        else:
            repo = str(data.get("repo") or "").strip()
            if repo:
                add_root(repo)

if not any(is_within(real_p, r) for r in roots):
    sys.stderr.write("access denied: path is outside allowed project workspaces and ledger directories\n")
    sys.exit(3)

SENSITIVE_DIRS = {".git", ".ssh", ".gnupg", ".aws", ".kube", ".docker"}
SENSITIVE_EXACT = {
    ".env", ".envrc", ".git-credentials", ".npmrc", ".pypirc", ".netrc",
    ".htpasswd", "credentials.json", "secrets.json", "secrets.yaml",
    "secrets.yml", "master.key",
}
ALLOWED_ENV = {".env.example", ".env.sample", ".env.template", ".env.dist"}
SENSITIVE_EXTS = {".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx", ".ppk"}
SENSITIVE_PREFIXES = ("id_rsa", "id_ed25519", "id_ecdsa", "id_dsa")

parts = [seg.lower() for seg in real_p.replace("\\", "/").split("/") if seg]
if any(seg in SENSITIVE_DIRS for seg in parts):
    sys.stderr.write("access denied: reading sensitive file is not allowed\n")
    sys.exit(4)

base = os.path.basename(real_p).lower()
is_sensitive = False
if base not in ALLOWED_ENV:
    if base in SENSITIVE_EXACT or base.startswith(".env."):
        is_sensitive = True
    elif any(base.startswith(pfx) for pfx in SENSITIVE_PREFIXES):
        is_sensitive = True
    elif base.startswith("service-account") and base.endswith(".json"):
        is_sensitive = True
    elif ".tfstate" in base:
        is_sensitive = True
    else:
        _, ext = os.path.splitext(base)
        if ext in SENSITIVE_EXTS:
            is_sensitive = True

if is_sensitive:
    sys.stderr.write("access denied: reading sensitive file is not allowed\n")
    sys.exit(4)

sz = os.path.getsize(real_p)
if sz > max_bytes:
    sys.stderr.write(f"file exceeds limit ({sz} > {max_bytes} bytes)\n")
    sys.exit(2)

with open(real_p, "rb") as fh:
    sys.stdout.write(base64.b64encode(fh.read()).decode("ascii"))
"#;

fn build_remote_read_base64_script(path: &str, limit: u64) -> String {
    format!(
        r#"PY=""
if [ -x "$HOME/.local/share/dudu/venv/bin/python3" ]; then
  PY="$HOME/.local/share/dudu/venv/bin/python3"
elif command -v python3 >/dev/null 2>&1; then
  PY="python3"
fi
if [ -n "$PY" ]; then
  exec "$PY" -c {} {} {}
fi

canon_path() {{
  if command -v realpath >/dev/null 2>&1; then
    realpath "$1" 2>/dev/null
  elif command -v readlink >/dev/null 2>&1; then
    readlink -f "$1" 2>/dev/null
  else
    return 1
  fi
}}

p={}
max_b={}
case "$p" in
  "~") p="$HOME" ;;
  "~/"*) p="$HOME/${{p#~/}}" ;;
esac
real_p=$(canon_path "$p") || {{ echo "cannot resolve path: $p" >&2; exit 3; }}
if [ ! -f "$real_p" ]; then
  echo "file not found: $p" >&2
  exit 1
fi

has_pms_json() {{
  [ -d "$1/pms" ] || return 1
  for _pf in "$1/pms"/*.json; do
    [ -f "$_pf" ] && return 0
  done
  return 1
}}

pm_home_env=""
if [ -n "${{PM_HOME:-}}" ]; then
  pm_home_env=$(printf '%s' "$PM_HOME" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
fi
explicit_pm_home=0
if [ -n "$pm_home_env" ]; then
  explicit_pm_home=1
  lh="$pm_home_env"
  case "$lh" in
    "~") lh="$HOME" ;;
    "~/"*) lh="$HOME/${{lh#~/}}" ;;
  esac
elif [ -d "$HOME/.claude/pm" ]; then
  same=0
  if [ -e "$HOME/.dudu" ]; then
    rc_e=$(canon_path "$HOME/.claude/pm" || true)
    rc_c=$(canon_path "$HOME/.dudu" || true)
    if [ -n "$rc_e" ] && [ "$rc_e" = "$rc_c" ]; then
      same=1
    fi
  fi
  if [ "$same" -eq 0 ] && {{ has_pms_json "$HOME/.claude/pm" || ! has_pms_json "$HOME/.dudu"; }}; then
    lh="$HOME/.claude/pm"
  else
    lh="$HOME/.dudu"
  fi
else
  lh="$HOME/.dudu"
fi

check_dir() {{
  [ -d "$1" ] || return 1
  rc=$(canon_path "$1") || return 1
  [ "$rc" != "/" ] || return 1
  case "$real_p" in
    "$rc"/*) return 0 ;;
  esac
  return 1
}}

allowed=0
for sub in projects tmp memory quick; do
  if check_dir "$lh/$sub"; then allowed=1; break; fi
done
if [ "$allowed" -ne 1 ]; then
  if [ "$explicit_pm_home" -eq 0 ]; then
    for alt in "$HOME/.claude/pm" "$HOME/.dudu"; do
      for sub in projects tmp memory quick; do
        if check_dir "$alt/$sub"; then allowed=1; break 2; fi
      done
    done
  else
    for sub in tmp quick; do
      if check_dir "$HOME/.dudu/$sub"; then allowed=1; break; fi
    done
  fi
fi
if [ "$allowed" -ne 1 ]; then
  for cand in "/tmp/dudu" "$HOME/.herdr/worktrees" "$HOME/.cache/herdr/uploads" "$HOME/.gemini/antigravity-cli/brain" "$HOME/.gemini/antigravity/brain"; do
    if check_dir "$cand"; then allowed=1; break; fi
  done
fi
if [ "$allowed" -ne 1 ] && [ -d "$HOME/.local/state/herdr-core" ]; then
  hs_rc=$(canon_path "$HOME/.local/state/herdr-core") || hs_rc=""
  if [ -n "$hs_rc" ]; then
    for fdir in "$HOME/.local/state/herdr-core"/*/files; do
      [ -d "$fdir" ] || continue
      rc=$(canon_path "$fdir") || continue
      case "$rc" in
        "$hs_rc"/*) ;;
        *) continue ;;
      esac
      case "$real_p" in
        "$rc"/*) allowed=1; break ;;
      esac
    done
  fi
fi
if [ "$allowed" -ne 1 ]; then
  echo "access denied: path is outside allowed project workspaces and ledger directories" >&2
  exit 3
fi

low_path=$(printf '%s' "$real_p" | tr '[:upper:]' '[:lower:]')
case "/$low_path/" in
  */.git/*|*/.ssh/*|*/.gnupg/*|*/.aws/*|*/.kube/*|*/.docker/*)
    echo "access denied: reading sensitive file is not allowed" >&2
    exit 4 ;;
esac

base=$(basename "$low_path")
case "$base" in
  .env.example|.env.sample|.env.template|.env.dist) ;;
  .env|.env.*|.envrc|.git-credentials|.npmrc|.pypirc|.netrc|.htpasswd|credentials.json|secrets.json|secrets.yaml|secrets.yml|master.key|id_rsa*|id_ed25519*|id_ecdsa*|id_dsa*|service-account*.json|*.tfstate*|*.pem|*.key|*.p12|*.pfx|*.jks|*.keystore|*.kdbx|*.ppk)
    echo "access denied: reading sensitive file is not allowed" >&2
    exit 4 ;;
esac

sz=$(wc -c < "$real_p" | tr -d '[:space:]')
if [ "$sz" -gt "$max_b" ]; then
  echo "file exceeds limit ($sz > $max_b bytes)" >&2
  exit 2
fi
base64 < "$real_p" | tr -d '\r\n'"#,
        posix_single_quote(REMOTE_READ_BASE64_PY),
        posix_single_quote(path),
        posix_single_quote(&limit.to_string()),
        posix_single_quote(path),
        posix_single_quote(&limit.to_string()),
    )
}

pub async fn read_local_file_base64_core(
    core: &HostCore,
    path: String,
    machine: Option<String>,
    max_bytes: Option<u64>,
) -> Result<LocalFileBase64, String> {
    let trimmed_path = path.trim();
    if trimmed_path.is_empty() || trimmed_path.contains('\0') {
        return Err("invalid file path".to_string());
    }

    let env = core.get_env().await;
    let limit = max_bytes.unwrap_or(DEFAULT_MAX_READ_BYTES);

    if let Some(m) = machine.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let remote_script = build_remote_read_base64_script(trimmed_path, limit);

        let argv = vec!["sh".to_string(), "-c".to_string(), remote_script];
        let res = run_hc_remote_exec(&env, m, None, &argv, 30).await?;
        if res.code != 0 {
            return Err(if !res.stderr.trim().is_empty() {
                res.stderr.trim().to_string()
            } else {
                format!("remote file read failed with code {}", res.code)
            });
        }

        let b64: String = res
            .stdout
            .chars()
            .filter(|c| !c.is_ascii_whitespace())
            .collect();
        let decoded = BASE64_STANDARD
            .decode(&b64)
            .map_err(|e| format!("invalid base64 from remote machine: {}", e))?;
        let mime = detect_mime_type(Path::new(trimmed_path), &decoded);
        return Ok(LocalFileBase64 {
            mime,
            data_base64: b64,
            bytes: decoded.len() as u64,
        });
    }

    let resolved = expand_tilde(trimmed_path, &env.home_dir);
    let canonical = tokio::fs::canonicalize(&resolved)
        .await
        .map_err(|e| format!("cannot resolve {}: {}", resolved.display(), e))?;

    let allowed_roots = collect_local_allowed_read_roots(&env);
    let within_allowed = allowed_roots.iter().any(|root| canonical.starts_with(root));
    if !within_allowed {
        return Err(
            "access denied: path is outside allowed project workspaces and ledger directories"
                .to_string(),
        );
    }

    if is_sensitive_real_path(&canonical) {
        return Err("access denied: reading sensitive file is not allowed".to_string());
    }

    let meta = tokio::fs::metadata(&canonical)
        .await
        .map_err(|e| format!("cannot stat {}: {}", canonical.display(), e))?;
    if !meta.is_file() {
        return Err(format!("not a regular file: {}", canonical.display()));
    }
    if meta.len() > limit {
        return Err(format!(
            "file {} exceeds max size ({} > {} bytes)",
            canonical.display(),
            meta.len(),
            limit
        ));
    }

    let bytes = tokio::fs::read(&canonical)
        .await
        .map_err(|e| format!("cannot read {}: {}", canonical.display(), e))?;
    let mime = detect_mime_type(&canonical, &bytes);
    let data_base64 = BASE64_STANDARD.encode(&bytes);

    Ok(LocalFileBase64 {
        mime,
        data_base64,
        bytes: bytes.len() as u64,
    })
}

#[tauri::command]
pub async fn read_local_file_base64(
    path: String,
    machine: Option<String>,
    max_bytes: Option<u64>,
    state: State<'_, AppState>,
) -> Result<LocalFileBase64, String> {
    read_local_file_base64_core(&state.core, path, machine, max_bytes).await
}

#[tauri::command]
pub async fn reveal_in_finder(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let env = state.core.get_env().await;
    let resolved = expand_tilde(path.trim(), &env.home_dir);

    #[cfg(target_os = "macos")]
    {
        let status = Command::new("open")
            .arg("-R")
            .arg(&resolved)
            .status()
            .await
            .map_err(|e| format!("failed to launch Finder: {}", e))?;
        if !status.success() {
            return Err(format!("open -R failed for {}", resolved.display()));
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("explorer.exe");
        if resolved.is_file() {
            cmd.arg(format!("/select,{}", resolved.display()));
        } else {
            cmd.arg(&resolved);
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to launch Explorer: {}", e))?;
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = resolved;
        Err("reveal_in_finder is only supported on macOS and Windows".to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenSystemTarget {
    Url(String),
    LocalPath(PathBuf),
}

fn has_uri_scheme_prefix(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    // Exclude Windows drive-letter paths like `C:\foo` or `C:/foo`
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        if bytes.len() == 2 || bytes[2] == b'\\' || bytes[2] == b'/' {
            return false;
        }
    }
    let Some(colon) = raw.find(':') else {
        return false;
    };
    if colon == 0 {
        return false;
    }
    let scheme = &raw[..colon];
    let mut chars = scheme.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

pub fn validate_open_system_target(raw: &str, home_dir: &Path) -> Result<OpenSystemTarget, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("path cannot be empty".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("invalid characters in path or URL".to_string());
    }

    if has_uri_scheme_prefix(trimmed) {
        if trimmed.chars().any(char::is_whitespace) {
            return Err("URL must not contain whitespace".to_string());
        }
        let parsed = reqwest::Url::parse(trimmed)
            .map_err(|e| format!("invalid URL: {}", e))?;
        match parsed.scheme() {
            "http" | "https" => {
                let after_scheme = &trimmed[parsed.scheme().len() + 1..];
                if !after_scheme.starts_with("//") || after_scheme.starts_with("///") {
                    return Err("URL must include a valid host".to_string());
                }
                if parsed.host_str().is_none() {
                    return Err("URL must include a host".to_string());
                }
                return Ok(OpenSystemTarget::Url(parsed.to_string()));
            }
            "mailto" => return Ok(OpenSystemTarget::Url(parsed.to_string())),
            other => {
                return Err(format!("unsupported URL scheme: {}", other));
            }
        }
    }

    Ok(OpenSystemTarget::LocalPath(expand_tilde(trimmed, home_dir)))
}

#[allow(dead_code)]
pub fn build_windows_open_argv(target: &OpenSystemTarget) -> (&'static str, Vec<String>) {
    let arg = match target {
        OpenSystemTarget::Url(u) => u.clone(),
        OpenSystemTarget::LocalPath(p) => p.to_string_lossy().into_owned(),
    };
    (
        "rundll32.exe",
        vec!["url.dll,FileProtocolHandler".to_string(), arg],
    )
}

#[tauri::command]
pub async fn open_in_system(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let env = state.core.get_env().await;
    let target = validate_open_system_target(&path, &env.home_dir)?;

    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        match &target {
            OpenSystemTarget::Url(u) => {
                cmd.arg(u);
            }
            OpenSystemTarget::LocalPath(p) => {
                cmd.arg(p);
            }
        }
        let status = cmd
            .status()
            .await
            .map_err(|e| format!("failed to open target: {}", e))?;
        if !status.success() {
            return Err("open exited with non-zero status".to_string());
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        let (exe, args) = build_windows_open_argv(&target);
        let mut cmd = Command::new(exe);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        crate::shell_env::hide_console_window(&mut cmd);
        let status = cmd
            .status()
            .await
            .map_err(|e| format!("failed to open target: {}", e))?;
        if !status.success() {
            return Err("rundll32 exited with non-zero status".to_string());
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = target;
        Err("open_in_system is supported on macOS and Windows".to_string())
    }
}

fn walk_repo_files_fallback(
    root: &Path,
    max_items: usize,
    max_depth: usize,
) -> Result<Vec<String>, String> {
    if !root.is_dir() {
        return Err(format!("directory not found: {}", root.display()));
    }
    let mut results = Vec::new();
    let mut queue = std::collections::VecDeque::new();
    queue.push_back((root.to_path_buf(), String::new(), 0usize));

    while let Some((dir, prefix, depth)) = queue.pop_front() {
        let read_dir = match std::fs::read_dir(&dir) {
            Ok(rd) => rd,
            Err(e) if depth == 0 => {
                return Err(format!("failed to read directory {}: {}", dir.display(), e));
            }
            Err(_) => continue,
        };
        let mut entries: Vec<_> = read_dir.filter_map(|e| e.ok()).collect();
        entries.sort_by(|a, b| a.file_name().cmp(&b.file_name()));

        for entry in entries {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.is_empty() {
                continue;
            }
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{}/{}", prefix, name)
            };
            if ft.is_dir() {
                if REPO_FILES_SKIP_DIRS.contains(&name.as_str()) {
                    continue;
                }
                if depth + 1 < max_depth {
                    queue.push_back((entry.path(), rel, depth + 1));
                }
            } else if ft.is_file() {
                results.push(rel);
                if results.len() >= max_items {
                    results.sort();
                    return Ok(results);
                }
            }
        }
    }

    results.sort();
    Ok(results)
}

fn build_remote_repo_files_script(repo: &str, max_items: usize) -> String {
    format!(
        r#"list_repo() {{
repo="$1"
max_items="$2"
case "$repo" in
  "~") repo="$HOME" ;;
  "~/"*) repo="$HOME/${{repo#~/}}" ;;
esac
if [ ! -d "$repo" ]; then
  echo "directory not found: $repo" >&2
  exit 1
fi
if git -C "$repo" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git -C "$repo" -c core.quotepath=false ls-files -co --exclude-standard
  rc=$?
  if [ "$rc" -eq 0 ]; then
    exit 0
  fi
  if [ "$rc" -ne 128 ]; then
    exit "$rc"
  fi
fi
(cd "$repo" && find . -maxdepth {depth} \
  \( -name .git -o -name node_modules -o -name .venv -o -name target -o -name __pycache__ \) -prune \
  -o -type f -print 2>/dev/null) | sed 's|^\./||' | LC_ALL=C sort | head -n "$max_items"
}}
list_repo {} {}"#,
        posix_single_quote(repo),
        max_items,
        depth = REPO_FILES_FALLBACK_MAX_DEPTH,
    )
}

pub async fn repo_files_core(
    core: &HostCore,
    repo: String,
    machine: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<String>, String> {
    let env = core.get_env().await;
    let max_items = limit.unwrap_or(DEFAULT_REPO_FILES_LIMIT).max(1);

    if let Some(m) = machine.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let remote_script = build_remote_repo_files_script(&repo, max_items);
        let argv = vec!["sh".to_string(), "-c".to_string(), remote_script];
        let res = run_hc_remote_exec(&env, m, None, &argv, 20).await?;
        if res.code != 0 {
            return Err(if !res.stderr.trim().is_empty() {
                res.stderr.trim().to_string()
            } else {
                format!("remote repo files listing failed with code {}", res.code)
            });
        }
        return Ok(res
            .stdout
            .lines()
            .map(|l| l.trim_end_matches('\r'))
            .filter(|l| !l.trim().is_empty())
            .take(max_items)
            .map(String::from)
            .collect());
    }

    let resolved_repo = expand_tilde(repo.trim(), &env.home_dir);
    if !resolved_repo.is_dir() {
        return Err(format!("directory not found: {}", resolved_repo.display()));
    }

    let mut git_cmd = Command::new("git");
    git_cmd
        .env("PATH", &env.path)
        .arg("-C")
        .arg(&resolved_repo)
        .args(["-c", "core.quotepath=false", "ls-files", "-co", "--exclude-standard"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::shell_env::hide_console_window(&mut git_cmd);
    let git_result = tokio::time::timeout(Duration::from_secs(15), git_cmd.output())
        .await
        .map_err(|_| "git ls-files timed out".to_string())?;

    match git_result {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            Ok(text
                .lines()
                .map(|l| l.trim_end_matches('\r'))
                .filter(|l| !l.trim().is_empty())
                .take(max_items)
                .map(String::from)
                .collect())
        }
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let is_non_git = out.status.code() == Some(128)
                || !resolved_repo.join(".git").exists()
                || stderr.to_ascii_lowercase().contains("not a git repository");
            if is_non_git {
                let walk_root = resolved_repo.clone();
                tokio::task::spawn_blocking(move || {
                    walk_repo_files_fallback(&walk_root, max_items, REPO_FILES_FALLBACK_MAX_DEPTH)
                })
                .await
                .map_err(|e| format!("fallback directory walk failed: {}", e))?
            } else {
                Err(stderr)
            }
        }
        Err(_) => {
            // `git` executable missing or failed to spawn: gracefully fall back to directory walk
            let walk_root = resolved_repo.clone();
            tokio::task::spawn_blocking(move || {
                walk_repo_files_fallback(&walk_root, max_items, REPO_FILES_FALLBACK_MAX_DEPTH)
            })
            .await
            .map_err(|e| format!("fallback directory walk failed: {}", e))?
        }
    }
}

#[tauri::command]
pub async fn repo_files(
    repo: String,
    machine: Option<String>,
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    repo_files_core(&state.core, repo, machine, limit).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_mime_and_image_detection() {
        assert!(is_image_path(Path::new("/tmp/foo.PNG")));
        assert!(is_image_path(Path::new("/tmp/foo.webp")));
        assert!(!is_image_path(Path::new("/tmp/foo.md")));

        let png_magic = b"\x89PNG\r\n\x1a\n\x00\x00";
        assert_eq!(detect_mime_type(Path::new("unknown.bin"), png_magic), "image/png");
        assert_eq!(detect_mime_type(Path::new("notes.md"), b"# Title"), "text/markdown");
    }

    #[test]
    fn test_open_in_system_validates_schemes_and_avoids_cmd_shell_on_windows() {
        let home = Path::new("/Users/demo");

        // Valid http/https/mailto URLs succeed and use rundll32 directly (never cmd.exe)
        let url_target = validate_open_system_target("https://example.com/a?x=1&y=2", home).unwrap();
        assert_eq!(
            url_target,
            OpenSystemTarget::Url("https://example.com/a?x=1&y=2".to_string())
        );
        let (exe, args) = build_windows_open_argv(&url_target);
        assert_eq!(exe, "rundll32.exe");
        assert_eq!(args[0], "url.dll,FileProtocolHandler");
        assert_eq!(args[1], "https://example.com/a?x=1&y=2");

        // Dangerous schemes and control chars / whitespace are rejected
        for bad in [
            "",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "cmd://calc",
            "https://example.com/bad\ncalc",
            "https://example.com/has space",
            "http:///no-host",
        ] {
            assert!(
                validate_open_system_target(bad, home).is_err(),
                "expected rejection for: {bad}"
            );
        }

        // Local paths (including Windows drive paths) still resolve cleanly
        assert_eq!(
            validate_open_system_target("~/workspace/project-a", home).unwrap(),
            OpenSystemTarget::LocalPath(PathBuf::from("/Users/demo/workspace/project-a"))
        );
        assert_eq!(
            validate_open_system_target("C:\\workspace\\project-a", home).unwrap(),
            OpenSystemTarget::LocalPath(PathBuf::from("C:\\workspace\\project-a"))
        );
    }

    #[tokio::test]
    async fn test_upload_attachment_core_remote_hc_put_never_double_prefixes() {
        assert_eq!(qualify_remote_terminal(Some("vps"), Some("t7")), Some("vps/t7".to_string()));
        assert_eq!(
            qualify_remote_terminal(Some("vps"), Some("vps/t7")),
            Some("vps/t7".to_string())
        );
        assert_eq!(
            qualify_remote_terminal(Some("vps"), Some("vps/vps/t7")),
            Some("vps/t7".to_string())
        );
        assert_eq!(qualify_remote_terminal(None, Some("vps/t7")), Some("vps/t7".to_string()));
        assert_eq!(qualify_remote_terminal(None, Some("t7")), None);

        let tmp = tempfile::tempdir().unwrap();
        let ledger_home = tmp.path().join("ledger");
        std::fs::create_dir_all(&ledger_home).unwrap();
        let calls_log = tmp.path().join("hc_calls.jsonl");
        let mock_hc = tmp.path().join("hc");

        std::fs::write(
            &mock_hc,
            format!(
                "#!/bin/sh\n\
                 # Expect: put --json -- <target> <local_file>\n\
                 printf '%s\\n' \"$*\" >> '{}'\n\
                 target=\"$4\"\n\
                 local_file=\"$5\"\n\
                 base=$(basename \"$local_file\")\n\
                 printf '{{\"path\":\"/home/ubuntu/.cache/herdr/uploads/%s\",\"target\":\"%s\"}}\\n' \"$base\" \"$target\"\n",
                calls_log.display()
            ),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&mock_hc, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let env = crate::shell_env::ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: "/usr/bin:/bin".to_string(),
            pm_home_env: Some(ledger_home.to_string_lossy().into_owned()),
            ledger_home,
            hc_path: Some(mock_hc),
            hc_version: Some("0.1.0".to_string()),
            python: None,
        ..Default::default()
        };
        let core = HostCore::new_with_env(env);
        let payload_b64 = BASE64_STANDARD.encode(b"\x89PNG\r\n\x1a\nremote-shot");

        // Case A: machine = "vps", terminal = "t7" -> `hc put --json -- vps/t7 <staged>`
        let res_a = upload_attachment_core(
            &core,
            Some("vps/demo-proj".to_string()),
            None,
            "screen.png".to_string(),
            payload_b64.clone(),
            Some("vps".to_string()),
            Some("t7".to_string()),
        )
        .await
        .unwrap();
        assert!(res_a.path.starts_with("/home/ubuntu/.cache/herdr/uploads/"));
        assert!(res_a.path.ends_with("-screen.png"));
        assert_eq!(res_a.name, "screen.png");
        assert!(res_a.is_image);

        // Case B: machine = "vps", terminal = "vps/t7" -> still `vps/t7` (NEVER `vps/vps/t7`!)
        let res_b = upload_attachment_core(
            &core,
            Some("vps/demo-proj".to_string()),
            None,
            "diagram.png".to_string(),
            payload_b64,
            Some("vps".to_string()),
            Some("vps/t7".to_string()),
        )
        .await
        .unwrap();
        assert!(res_b.path.starts_with("/home/ubuntu/.cache/herdr/uploads/"));

        let logged = std::fs::read_to_string(&calls_log).unwrap();
        let lines: Vec<&str> = logged.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with("put --json -- vps/t7 "));
        assert!(lines[1].starts_with("put --json -- vps/t7 "));
        assert!(!logged.contains("vps/vps/"));
    }

    #[test]
    fn test_is_sensitive_real_path_rules() {
        // Blocked directories
        assert!(is_sensitive_real_path(Path::new("/repo/.git/config")));
        assert!(is_sensitive_real_path(Path::new("/repo/.git/HEAD")));
        assert!(is_sensitive_real_path(Path::new("/Users/test/.ssh/id_rsa")));
        assert!(is_sensitive_real_path(Path::new("/Users/test/.ssh/.env.example")));
        assert!(is_sensitive_real_path(Path::new("/Users/test/.aws/credentials")));
        assert!(is_sensitive_real_path(Path::new("/Users/test/.gnupg/secring.gpg")));
        assert!(is_sensitive_real_path(Path::new("/Users/test/.kube/config")));

        // Blocked basenames & extensions
        assert!(is_sensitive_real_path(Path::new("/repo/.env")));
        assert!(is_sensitive_real_path(Path::new("/repo/.env.local")));
        assert!(is_sensitive_real_path(Path::new("/repo/deploy/.env.production")));
        assert!(is_sensitive_real_path(Path::new("/repo/.envrc")));
        assert!(is_sensitive_real_path(Path::new("/repo/.git-credentials")));
        assert!(is_sensitive_real_path(Path::new("/repo/certs/server.pem")));
        assert!(is_sensitive_real_path(Path::new("/repo/keys/private.key")));
        assert!(is_sensitive_real_path(Path::new("/repo/id_rsa")));
        assert!(is_sensitive_real_path(Path::new("/repo/id_rsa.pub")));
        assert!(is_sensitive_real_path(Path::new("/repo/id_ed25519")));
        assert!(is_sensitive_real_path(Path::new("/repo/service-account-prod.json")));
        assert!(is_sensitive_real_path(Path::new("/repo/terraform.tfstate")));

        // Allowed template files and normal workspace docs
        assert!(!is_sensitive_real_path(Path::new("/repo/.env.example")));
        assert!(!is_sensitive_real_path(Path::new("/repo/.env.sample")));
        assert!(!is_sensitive_real_path(Path::new("/repo/.env.template")));
        assert!(!is_sensitive_real_path(Path::new("/repo/evidence/walkthrough/README.md")));
        assert!(!is_sensitive_real_path(Path::new("/repo/briefs/spec.md")));
        assert!(!is_sensitive_real_path(Path::new("/repo/docs/design/diagram.png")));
    }

    #[tokio::test]
    async fn test_read_local_file_base64_core_local_security_boundary() {
        let tmp = tempfile::tempdir().unwrap();
        let home_dir = tmp.path().join("home");
        let ledger_home = home_dir.join(".dudu");
        let repo_dir = home_dir.join("repos").join("demo");
        let sibling_evil_dir = home_dir.join("repos").join("demo_evil");
        let outside_dir = tmp.path().join("outside");
        let ssh_dir = home_dir.join(".ssh");
        let herdr_paste_dir = home_dir
            .join(".local")
            .join("state")
            .join("herdr-core")
            .join("default")
            .join("files")
            .join("t1k6");
        let worktree_dir = home_dir
            .join(".herdr")
            .join("worktrees")
            .join("dudu-app")
            .join("fix-branch")
            .join("evidence");
        let herdr_uploads_dir = home_dir.join(".cache").join("herdr").join("uploads");
        let agy_cli_brain_dir = home_dir
            .join(".gemini")
            .join("antigravity-cli")
            .join("brain")
            .join("conv-123");
        let agy_ide_brain_dir = home_dir
            .join(".gemini")
            .join("antigravity")
            .join("brain")
            .join("conv-456");

        for d in [
            ledger_home.join("pms"),
            ledger_home.join("projects").join("demo").join("docs"),
            ledger_home.join("tmp").join("attachments"),
            ledger_home.join("memory"),
            ledger_home.join("quick").join("q1").join("work"),
            repo_dir.join("evidence").join("walkthrough"),
            repo_dir.join("briefs"),
            repo_dir.join(".git"),
            repo_dir.join("certs"),
            herdr_paste_dir.clone(),
            worktree_dir.clone(),
            herdr_uploads_dir.clone(),
            agy_cli_brain_dir.clone(),
            agy_ide_brain_dir.clone(),
            sibling_evil_dir.clone(),
            outside_dir.clone(),
            ssh_dir.clone(),
        ] {
            std::fs::create_dir_all(&d).unwrap();
        }

        // Register `demo` project pointing to `repo_dir`
        let reg_json = serde_json::json!({
            "slug": "demo",
            "repo": repo_dir.to_string_lossy(),
            "folders": [
                { "path": repo_dir.to_string_lossy(), "alias": "demo" }
            ]
        });
        std::fs::write(
            ledger_home.join("pms").join("demo.json"),
            serde_json::to_string_pretty(&reg_json).unwrap(),
        )
        .unwrap();

        // Populate normal whitelisted files
        let evidence_doc = repo_dir.join("evidence").join("walkthrough").join("README.md");
        let brief_doc = repo_dir.join("briefs").join("note.md");
        let env_example = repo_dir.join(".env.example");
        let env_sample = repo_dir.join(".env.sample");
        let project_doc = ledger_home.join("projects").join("demo").join("docs").join("pic.png");
        let tmp_att = ledger_home.join("tmp").join("attachments").join("shot.png");
        let personal_mem = ledger_home.join("memory").join("pref.md");
        let quick_file = ledger_home.join("quick").join("q1").join("work").join("out.txt");
        let herdr_paste_img = herdr_paste_dir.join("paste.png");
        let worktree_shot = worktree_dir.join("shot.png");
        let herdr_upload_img = herdr_uploads_dir.join("a.png");
        let agy_cli_brain_img = agy_cli_brain_dir.join("screenshot.png");
        let agy_cli_brain_doc = agy_cli_brain_dir.join("walkthrough.md");
        let agy_ide_brain_img = agy_ide_brain_dir.join("preview.png");

        std::fs::write(&evidence_doc, b"# Evidence Report").unwrap();
        std::fs::write(&brief_doc, b"# Brief Note").unwrap();
        std::fs::write(&env_example, b"API_URL=https://example.com\n").unwrap();
        std::fs::write(&env_sample, b"DEBUG=false\n").unwrap();
        std::fs::write(&project_doc, b"\x89PNG\r\n\x1a\ndoc-img").unwrap();
        std::fs::write(&tmp_att, b"\x89PNG\r\n\x1a\ntmp-img").unwrap();
        std::fs::write(&personal_mem, b"memory note").unwrap();
        std::fs::write(&quick_file, b"quick output").unwrap();
        std::fs::write(&herdr_paste_img, b"\x89PNG\r\n\x1a\nherdr-paste").unwrap();
        std::fs::write(&worktree_shot, b"\x89PNG\r\n\x1a\nworktree-shot").unwrap();
        std::fs::write(&herdr_upload_img, b"\x89PNG\r\n\x1a\nherdr-upload").unwrap();
        std::fs::write(&agy_cli_brain_img, b"\x89PNG\r\n\x1a\nagy-cli-brain").unwrap();
        std::fs::write(&agy_cli_brain_doc, b"# Walkthrough\n\nArtifact doc.").unwrap();
        std::fs::write(&agy_ide_brain_img, b"\x89PNG\r\n\x1a\nagy-ide-brain").unwrap();

        // Populate sensitive & outside files
        let dot_env = repo_dir.join(".env");
        let dot_env_local = repo_dir.join(".env.local");
        let git_config = repo_dir.join(".git").join("config");
        let git_creds = repo_dir.join(".git-credentials");
        let cert_pem = repo_dir.join("certs").join("server.pem");
        let priv_key = repo_dir.join("certs").join("private.key");
        let repo_id_rsa = repo_dir.join("id_rsa");
        let ssh_id_rsa = ssh_dir.join("id_rsa");
        let outside_file = outside_dir.join("secret.txt");
        let sibling_file = sibling_evil_dir.join("leak.txt");
        let herdr_non_files_state = home_dir
            .join(".local")
            .join("state")
            .join("herdr-core")
            .join("default")
            .join("state.db");
        let worktree_env = worktree_dir.parent().unwrap().join(".env");
        let gemini_outside_creds = home_dir.join(".gemini").join("oauth_creds.json");
        let agy_cli_outside_auth = home_dir
            .join(".gemini")
            .join("antigravity-cli")
            .join("auth.json");
        let agy_brain_env = agy_cli_brain_dir.join(".env");

        std::fs::write(&dot_env, b"SECRET=123").unwrap();
        std::fs::write(&dot_env_local, b"TOKEN=abc").unwrap();
        std::fs::write(&git_config, b"[core]\n").unwrap();
        std::fs::write(&git_creds, b"https://user:pass@example.com\n").unwrap();
        std::fs::write(&cert_pem, b"-----BEGIN PRIVATE KEY-----").unwrap();
        std::fs::write(&priv_key, b"-----BEGIN RSA PRIVATE KEY-----").unwrap();
        std::fs::write(&repo_id_rsa, b"ssh-private-key").unwrap();
        std::fs::write(&ssh_id_rsa, b"REAL-SSH-PRIVATE-KEY").unwrap();
        std::fs::write(&outside_file, b"outside secret").unwrap();
        std::fs::write(&sibling_file, b"sibling prefix leak").unwrap();
        std::fs::write(&herdr_non_files_state, b"herdr internal db").unwrap();
        std::fs::write(&worktree_env, b"WORKTREE_SECRET=1").unwrap();
        std::fs::write(&gemini_outside_creds, b"{\"token\":\"secret\"}").unwrap();
        std::fs::write(&agy_cli_outside_auth, b"{\"token\":\"secret\"}").unwrap();
        std::fs::write(&agy_brain_env, b"BRAIN_SECRET=1").unwrap();

        let env = ResolvedEnv {
            home_dir: home_dir.clone(),
            path: "/usr/bin:/bin".to_string(),
            pm_home_env: Some(ledger_home.to_string_lossy().into_owned()),
            ledger_home: ledger_home.clone(),
            ..Default::default()
        };
        let core = HostCore::new_with_env(env);

        // 1) Normal files inside registered workspace, ledgerHome, and Herdr paste/worktree/upload whitelists succeed
        for allowed_path in [
            &evidence_doc,
            &brief_doc,
            &env_example,
            &env_sample,
            &project_doc,
            &tmp_att,
            &personal_mem,
            &quick_file,
            &herdr_paste_img,
            &worktree_shot,
            &herdr_upload_img,
            &agy_cli_brain_img,
            &agy_cli_brain_doc,
            &agy_ide_brain_img,
        ] {
            let res = read_local_file_base64_core(
                &core,
                allowed_path.to_string_lossy().into_owned(),
                None,
                None,
            )
            .await;
            assert!(
                res.is_ok(),
                "expected allowed file {} to succeed, got {:?}",
                allowed_path.display(),
                res
            );
        }

        // 2) Paths outside whitelist are rejected (including non-`files/` state under herdr-core)
        for outside_path in [
            outside_file.to_string_lossy().into_owned(),
            ssh_id_rsa.to_string_lossy().into_owned(),
            sibling_file.to_string_lossy().into_owned(),
            herdr_non_files_state.to_string_lossy().into_owned(),
            gemini_outside_creds.to_string_lossy().into_owned(),
            agy_cli_outside_auth.to_string_lossy().into_owned(),
            ledger_home.join("pms").join("demo.json").to_string_lossy().into_owned(),
            format!("{}/../../../outside/secret.txt", repo_dir.display()),
        ] {
            let err = read_local_file_base64_core(&core, outside_path.clone(), None, None)
                .await
                .expect_err(&format!("expected outside path {} to be rejected", outside_path));
            assert!(
                err.contains("access denied"),
                "expected access denied for {}, got: {}",
                outside_path,
                err
            );
        }

        // 3) Sensitive files inside registered workspace or worktree are rejected
        for sensitive_path in [
            &dot_env,
            &dot_env_local,
            &git_config,
            &git_creds,
            &cert_pem,
            &priv_key,
            &repo_id_rsa,
            &worktree_env,
            &agy_brain_env,
        ] {
            let err = read_local_file_base64_core(
                &core,
                sensitive_path.to_string_lossy().into_owned(),
                None,
                None,
            )
            .await
            .expect_err(&format!("expected sensitive file {} to be rejected", sensitive_path.display()));
            assert!(
                err.contains("access denied"),
                "expected access denied for {}, got: {}",
                sensitive_path.display(),
                err
            );
        }

        // 4) Symlink bypasses pointing outside whitelist or to sensitive files are rejected
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let sym_ssh = repo_dir.join("briefs").join("key.txt");
            let sym_outside = repo_dir.join("briefs").join("escape.md");
            let sym_env = repo_dir.join("briefs").join("env_alias.txt");
            let sym_git = repo_dir.join("briefs").join("git_alias.txt");
            let sym_from_docs = ledger_home
                .join("projects")
                .join("demo")
                .join("docs")
                .join("leak.md");
            let sym_from_herdr_paste = herdr_paste_dir.join("paste_leak.png");
            let sym_from_worktree = worktree_dir.join("wt_leak.png");
            let sym_from_uploads = herdr_uploads_dir.join("upload_leak.png");
            let sym_from_agy_brain = agy_cli_brain_dir.join("brain_leak.png");

            symlink(&ssh_id_rsa, &sym_ssh).unwrap();
            symlink(&outside_file, &sym_outside).unwrap();
            symlink(Path::new("../.env"), &sym_env).unwrap();
            symlink(Path::new("../.git/config"), &sym_git).unwrap();
            symlink(&outside_file, &sym_from_docs).unwrap();
            symlink(&ssh_id_rsa, &sym_from_herdr_paste).unwrap();
            symlink(&ssh_id_rsa, &sym_from_worktree).unwrap();
            symlink(&ssh_id_rsa, &sym_from_uploads).unwrap();
            symlink(&ssh_id_rsa, &sym_from_agy_brain).unwrap();

            for sym_path in [
                &sym_ssh,
                &sym_outside,
                &sym_env,
                &sym_git,
                &sym_from_docs,
                &sym_from_herdr_paste,
                &sym_from_worktree,
                &sym_from_uploads,
                &sym_from_agy_brain,
            ] {
                let err = read_local_file_base64_core(
                    &core,
                    sym_path.to_string_lossy().into_owned(),
                    None,
                    None,
                )
                .await
                .expect_err(&format!("expected symlink {} to be rejected", sym_path.display()));
                assert!(
                    err.contains("access denied"),
                    "expected access denied for symlink {}, got: {}",
                    sym_path.display(),
                    err
                );
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_read_local_file_base64_core_remote_security_boundary() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let tmp = tempfile::tempdir().unwrap();
        let remote_home = tmp.path().join("remote_home");
        let remote_ledger = remote_home.join(".dudu");
        let remote_repo = remote_home.join("repos").join("app");
        let remote_outside = tmp.path().join("remote_outside");
        let remote_ssh = remote_home.join(".ssh");
        let remote_herdr_paste = remote_home
            .join(".local")
            .join("state")
            .join("herdr-core")
            .join("default")
            .join("files")
            .join("t1k6");
        let remote_worktree = remote_home
            .join(".herdr")
            .join("worktrees")
            .join("dudu-app")
            .join("feat-x")
            .join("evidence");
        let remote_uploads = remote_home.join(".cache").join("herdr").join("uploads");
        let remote_agy_cli_brain = remote_home
            .join(".gemini")
            .join("antigravity-cli")
            .join("brain")
            .join("conv-remote");
        let remote_agy_ide_brain = remote_home
            .join(".gemini")
            .join("antigravity")
            .join("brain")
            .join("conv-remote-ide");

        for d in [
            remote_ledger.join("pms"),
            remote_ledger.join("projects").join("app").join("docs"),
            remote_herdr_paste.clone(),
            remote_worktree.clone(),
            remote_uploads.clone(),
            remote_agy_cli_brain.clone(),
            remote_agy_ide_brain.clone(),
            remote_repo.join("briefs"),
            remote_repo.join(".git"),
            remote_outside.clone(),
            remote_ssh.clone(),
        ] {
            std::fs::create_dir_all(&d).unwrap();
        }

        let reg_json = serde_json::json!({
            "slug": "app",
            "folders": [{ "path": remote_repo.to_string_lossy(), "alias": "app" }]
        });
        std::fs::write(
            remote_ledger.join("pms").join("app.json"),
            serde_json::to_string_pretty(&reg_json).unwrap(),
        )
        .unwrap();

        let ok_brief = remote_repo.join("briefs").join("plan.md");
        let ok_env_example = remote_repo.join(".env.example");
        let ok_upload = remote_uploads.join("a.png");
        let ok_paste = remote_herdr_paste.join("paste.png");
        let ok_worktree_shot = remote_worktree.join("shot.png");
        let ok_agy_brain_img = remote_agy_cli_brain.join("shot.png");
        let ok_agy_brain_doc = remote_agy_cli_brain.join("plan.md");
        let ok_agy_ide_img = remote_agy_ide_brain.join("ide.png");
        let bad_env = remote_repo.join(".env");
        let bad_git = remote_repo.join(".git").join("config");
        let bad_ssh = remote_ssh.join("id_rsa");
        let bad_outside = remote_outside.join("secret.txt");
        let bad_gemini_creds = remote_home.join(".gemini").join("oauth_creds.json");
        let bad_agy_brain_env = remote_agy_cli_brain.join(".env");
        let bad_herdr_state = remote_home
            .join(".local")
            .join("state")
            .join("herdr-core")
            .join("default")
            .join("state.db");

        std::fs::write(&ok_brief, b"remote brief ok").unwrap();
        std::fs::write(&ok_env_example, b"HOST=localhost\n").unwrap();
        std::fs::write(&ok_upload, b"\x89PNG\r\n\x1a\nremote-upload").unwrap();
        std::fs::write(&ok_paste, b"\x89PNG\r\n\x1a\nremote-paste").unwrap();
        std::fs::write(&ok_worktree_shot, b"\x89PNG\r\n\x1a\nremote-wt").unwrap();
        std::fs::write(&ok_agy_brain_img, b"\x89PNG\r\n\x1a\nremote-agy-brain").unwrap();
        std::fs::write(&ok_agy_brain_doc, b"# Remote Brain Plan").unwrap();
        std::fs::write(&ok_agy_ide_img, b"\x89PNG\r\n\x1a\nremote-agy-ide").unwrap();
        std::fs::write(&bad_env, b"SECRET=remote").unwrap();
        std::fs::write(&bad_git, b"[core]\n").unwrap();
        std::fs::write(&bad_ssh, b"REMOTE-SSH-KEY").unwrap();
        std::fs::write(&bad_outside, b"remote outside").unwrap();
        std::fs::write(&bad_gemini_creds, b"{\"secret\":true}").unwrap();
        std::fs::write(&bad_agy_brain_env, b"SECRET=1").unwrap();
        std::fs::write(&bad_herdr_state, b"remote herdr db").unwrap();

        let sym_ssh = remote_repo.join("briefs").join("key.txt");
        let sym_env = remote_repo.join("briefs").join("env_link.txt");
        let sym_paste_ssh = remote_herdr_paste.join("paste_leak.png");
        let sym_wt_ssh = remote_worktree.join("wt_leak.png");
        let sym_upload_ssh = remote_uploads.join("upload_leak.png");
        let sym_agy_brain_ssh = remote_agy_cli_brain.join("brain_leak.png");
        symlink(&bad_ssh, &sym_ssh).unwrap();
        symlink(Path::new("../.env"), &sym_env).unwrap();
        symlink(&bad_ssh, &sym_paste_ssh).unwrap();
        symlink(&bad_ssh, &sym_wt_ssh).unwrap();
        symlink(&bad_ssh, &sym_upload_ssh).unwrap();
        symlink(&bad_ssh, &sym_agy_brain_ssh).unwrap();

        // Mock `hc` that executes `exec --on <machine> -- sh -c <script>` inside the isolated remote HOME/PM_HOME.
        let mock_hc = tmp.path().join("hc");
        std::fs::write(
            &mock_hc,
            format!(
                "#!/bin/sh\n\
                 while [ \"$#\" -gt 0 ]; do\n\
                   if [ \"$1\" = \"--\" ]; then shift; break; fi\n\
                   shift\n\
                 done\n\
                 HOME={} PM_HOME={} exec \"$@\"\n",
                posix_single_quote(&remote_home.to_string_lossy()),
                posix_single_quote(&remote_ledger.to_string_lossy()),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&mock_hc, std::fs::Permissions::from_mode(0o755)).unwrap();

        let env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: "/usr/bin:/bin".to_string(),
            pm_home_env: Some(remote_ledger.to_string_lossy().into_owned()),
            ledger_home: remote_ledger.clone(),
            hc_path: Some(mock_hc),
            hc_version: Some("0.1.0".to_string()),
            ..Default::default()
        };
        let core = HostCore::new_with_env(env);

        // Allowed remote files (workspace, .env.example, herdr paste/worktree/uploads, antigravity brain)
        for p in [
            &ok_brief,
            &ok_env_example,
            &ok_upload,
            &ok_paste,
            &ok_worktree_shot,
            &ok_agy_brain_img,
            &ok_agy_brain_doc,
            &ok_agy_ide_img,
        ] {
            let res = read_local_file_base64_core(
                &core,
                p.to_string_lossy().into_owned(),
                Some("vps".to_string()),
                None,
            )
            .await;
            assert!(res.is_ok(), "expected remote {} allowed, got {:?}", p.display(), res);
        }

        // Rejected remote files (outside, non-files herdr state, non-brain .gemini, sensitive, symlinks to ~/.ssh/id_rsa)
        for p in [
            &bad_env,
            &bad_git,
            &bad_ssh,
            &bad_outside,
            &bad_gemini_creds,
            &bad_agy_brain_env,
            &bad_herdr_state,
            &sym_ssh,
            &sym_env,
            &sym_paste_ssh,
            &sym_wt_ssh,
            &sym_upload_ssh,
            &sym_agy_brain_ssh,
        ] {
            let err = read_local_file_base64_core(
                &core,
                p.to_string_lossy().into_owned(),
                Some("vps".to_string()),
                None,
            )
            .await
            .expect_err(&format!("expected remote {} rejected", p.display()));
            assert!(
                err.contains("access denied"),
                "expected access denied for remote {}, got: {}",
                p.display(),
                err
            );
        }
    }

    #[tokio::test]
    async fn test_repo_files_core_chinese_git_and_nongit_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string()),
            ledger_home: tmp.path().join(".dudu"),
            ..Default::default()
        };
        let core = HostCore::new_with_env(env.clone());

        // 1. Local Git repo with Chinese filename (must not be octal-escaped)
        let git_repo = tmp.path().join("git_repo");
        std::fs::create_dir_all(git_repo.join("工单处理")).unwrap();
        let init_status = std::process::Command::new("git")
            .arg("init")
            .arg(&git_repo)
            .status()
            .unwrap();
        assert!(init_status.success());
        std::fs::write(git_repo.join("工单处理/月度报告.xlsx"), b"fake").unwrap();
        std::fs::write(git_repo.join("README.md"), b"# hi").unwrap();

        let git_files = repo_files_core(
            &core,
            git_repo.to_string_lossy().into_owned(),
            None,
            Some(100),
        )
        .await
        .unwrap();
        assert!(
            git_files.iter().any(|f| f == "工单处理/月度报告.xlsx"),
            "expected unescaped Chinese path, got {:?}",
            git_files
        );
        assert!(
            git_files.iter().all(|f| !f.contains("\\346")),
            "must not contain git octal escapes: {:?}",
            git_files
        );

        // 2. Local non-Git directory fallback: skips .git/node_modules/.venv/target and obeys max_items
        let nongit = tmp.path().join("nongit_dir");
        std::fs::create_dir_all(nongit.join("docs/子目录")).unwrap();
        std::fs::create_dir_all(nongit.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(nongit.join(".venv/lib")).unwrap();
        std::fs::create_dir_all(nongit.join("target/debug")).unwrap();
        std::fs::write(nongit.join("a.txt"), b"a").unwrap();
        std::fs::write(nongit.join("docs/子目录/说明.md"), b"b").unwrap();
        std::fs::write(nongit.join("node_modules/pkg/index.js"), b"skip").unwrap();
        std::fs::write(nongit.join(".venv/lib/site.py"), b"skip").unwrap();
        std::fs::write(nongit.join("target/debug/bin"), b"skip").unwrap();

        let fallback_files = repo_files_core(
            &core,
            nongit.to_string_lossy().into_owned(),
            None,
            Some(50),
        )
        .await
        .unwrap();
        assert!(fallback_files.contains(&"a.txt".to_string()));
        assert!(fallback_files.contains(&"docs/子目录/说明.md".to_string()));
        assert!(
            fallback_files.iter().all(|f| {
                !f.starts_with("node_modules/")
                    && !f.starts_with(".venv/")
                    && !f.starts_with("target/")
            }),
            "ignored dirs must be excluded: {:?}",
            fallback_files
        );

        // Respect max_items
        let limited = repo_files_core(
            &core,
            nongit.to_string_lossy().into_owned(),
            None,
            Some(1),
        )
        .await
        .unwrap();
        assert_eq!(limited.len(), 1);

        // 3. Remote script includes -c core.quotepath=false and non-git fallback
        let remote_script = build_remote_repo_files_script("~/projects/issues", 200);
        assert!(remote_script.contains("core.quotepath=false"));
        assert!(remote_script.contains("node_modules"));
        assert!(remote_script.contains(".venv"));
        assert!(remote_script.contains("target"));
    }

    #[tokio::test]
    async fn test_upload_attachment_core_local_desktop_paste_writes_file_and_allows_preview() {
        let tmp = tempfile::tempdir().unwrap();
        // Deliberately do NOT create `ledger_home` to simulate a clean remote-only MBP host
        let missing_ledger_home = tmp.path().join("nonexistent-dudu-home");
        let env = crate::shell_env::ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: "/usr/bin:/bin".to_string(),
            pm_home_env: Some(missing_ledger_home.to_string_lossy().into_owned()),
            ledger_home: missing_ledger_home,
            hc_path: None,
            hc_version: None,
            python: None,
            ..Default::default()
        };
        let core = HostCore::new_with_env(env);
        let raw_png = b"\x89PNG\r\n\x1a\npasted-screenshot-bytes";
        let payload_b64 = BASE64_STANDARD.encode(raw_png);

        let staged = upload_attachment_core(
            &core,
            Some("studio/dudu".to_string()),
            None,
            "image.png".to_string(),
            payload_b64,
            Some("studio".to_string()),
            None,
        )
        .await
        .expect("desktop browser paste staging must write real file to disk");

        assert_eq!(staged.name, "image.png");
        assert!(staged.is_image);
        assert_eq!(staged.bytes, raw_png.len() as u64);

        let staged_path = PathBuf::from(&staged.path);
        assert!(
            staged_path.is_file(),
            "staged file must exist on disk: {}",
            staged_path.display()
        );
        assert_eq!(std::fs::read(&staged_path).unwrap(), raw_png);

        // Must be readable by `read_local_file_base64_core` for Composer thumbnail preview!
        let preview = read_local_file_base64_core(&core, staged.path.clone(), None, None)
            .await
            .expect("newly staged temp attachment must be readable for thumbnail preview");
        assert_eq!(preview.mime, "image/png");
        assert_eq!(preview.bytes, raw_png.len() as u64);

        // Clean up temp staged file
        let _ = std::fs::remove_file(&staged_path);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_read_local_file_base64_core_coexisting_claude_pm_and_dudu_attachments() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let tmp = tempfile::tempdir().unwrap();
        let remote_home = tmp.path().join("remote_home");
        let claude_ledger = remote_home.join(".claude").join("pm");
        let dudu_dir = remote_home.join(".dudu");
        let remote_repo = remote_home.join("repos").join("project-alpha");
        let outside_dir = tmp.path().join("outside");

        for d in [
            claude_ledger.join("pms"),
            claude_ledger.join("projects").join("project-alpha").join("docs"),
            claude_ledger.join("tmp").join("attachments"),
            dudu_dir.join("tmp").join("attachments"),
            dudu_dir.join("quick").join("q1").join("work"),
            remote_repo.join("briefs"),
            outside_dir.clone(),
        ] {
            std::fs::create_dir_all(&d).unwrap();
        }

        std::fs::write(
            claude_ledger.join("pms").join("project-alpha.json"),
            serde_json::json!({
                "slug": "project-alpha",
                "folders": [{ "path": remote_repo.to_string_lossy(), "alias": "project-alpha" }]
            })
            .to_string(),
        )
        .unwrap();

        let ok_repo_brief = remote_repo.join("briefs").join("spec.md");
        let ok_claude_doc = claude_ledger.join("projects").join("project-alpha").join("docs").join("note.md");
        let ok_claude_att = claude_ledger.join("tmp").join("attachments").join("legacy.png");
        let ok_dudu_att = dudu_dir.join("tmp").join("attachments").join("uploaded.png");
        let ok_dudu_quick = dudu_dir.join("quick").join("q1").join("work").join("out.txt");

        let bad_claude_pms = claude_ledger.join("pms").join("project-alpha.json");
        let bad_claude_settings = remote_home.join(".claude").join("settings.json");
        let bad_dudu_config = dudu_dir.join("config.json");
        let bad_outside = outside_dir.join("secret.txt");
        let bad_env = remote_repo.join(".env");
        let bad_symlink = remote_repo.join("briefs").join("escape.txt");

        std::fs::write(&ok_repo_brief, b"# Alpha Spec").unwrap();
        std::fs::write(&ok_claude_doc, b"# Ledger Doc").unwrap();
        std::fs::write(&ok_claude_att, b"\x89PNG\r\n\x1a\nlegacy").unwrap();
        std::fs::write(&ok_dudu_att, b"\x89PNG\r\n\x1a\nuploaded").unwrap();
        std::fs::write(&ok_dudu_quick, b"quick result").unwrap();
        std::fs::write(&bad_claude_settings, b"{\"token\":\"secret\"}").unwrap();
        std::fs::write(&bad_dudu_config, b"{\"internal\":true}").unwrap();
        std::fs::write(&bad_outside, b"outside secret").unwrap();
        std::fs::write(&bad_env, b"API_KEY=secret").unwrap();
        symlink(&bad_outside, &bad_symlink).unwrap();

        // 1) Remote Python path with PM_HOME unset: must resolve ~/.claude/pm for pms/*.json
        //    and still allow ~/.dudu/{tmp,quick} attachments while rejecting out-of-bounds paths.
        let mock_hc_py = tmp.path().join("hc-py");
        std::fs::write(
            &mock_hc_py,
            format!(
                "#!/bin/sh\n\
                 while [ \"$#\" -gt 0 ]; do\n\
                   if [ \"$1\" = \"--\" ]; then shift; break; fi\n\
                   shift\n\
                 done\n\
                 unset PM_HOME\n\
                 HOME={} exec \"$@\"\n",
                posix_single_quote(&remote_home.to_string_lossy()),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&mock_hc_py, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core_remote_py = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string()),
            hc_path: Some(mock_hc_py),
            hc_version: Some("0.1.0".to_string()),
            ..Default::default()
        });

        for p in [
            &ok_repo_brief,
            &ok_claude_doc,
            &ok_claude_att,
            &ok_dudu_att,
            &ok_dudu_quick,
        ] {
            let res = read_local_file_base64_core(
                &core_remote_py,
                p.to_string_lossy().into_owned(),
                Some("remote-host".to_string()),
                None,
            )
            .await;
            assert!(res.is_ok(), "expected remote (py) {} allowed, got {:?}", p.display(), res);
        }

        for p in [
            &bad_claude_pms,
            &bad_claude_settings,
            &bad_dudu_config,
            &bad_outside,
            &bad_env,
            &bad_symlink,
        ] {
            let err = read_local_file_base64_core(
                &core_remote_py,
                p.to_string_lossy().into_owned(),
                Some("remote-host".to_string()),
                None,
            )
            .await
            .expect_err(&format!("expected remote (py) {} rejected", p.display()));
            assert!(
                err.contains("access denied"),
                "expected access denied for remote (py) {}, got: {}",
                p.display(),
                err
            );
        }

        // 2) Remote POSIX sh fallback path (no python3 on PATH): both ~/.claude/pm and ~/.dudu
        //    ledger/attachment subdirs allowed; out-of-bounds still strictly rejected.
        let minimal_bin = tmp.path().join("minimal_bin");
        std::fs::create_dir_all(&minimal_bin).unwrap();
        for tool in ["sh", "realpath", "readlink", "tr", "basename", "wc", "base64", "sed"] {
            for dir in ["/bin", "/usr/bin"] {
                let candidate = Path::new(dir).join(tool);
                if candidate.is_file() {
                    let _ = symlink(&candidate, minimal_bin.join(tool));
                    break;
                }
            }
        }
        let mock_hc_sh = tmp.path().join("hc-sh");
        std::fs::write(
            &mock_hc_sh,
            format!(
                "#!/bin/sh\n\
                 while [ \"$#\" -gt 0 ]; do\n\
                   if [ \"$1\" = \"--\" ]; then shift; break; fi\n\
                   shift\n\
                 done\n\
                 unset PM_HOME\n\
                 HOME={} PATH={} exec \"$@\"\n",
                posix_single_quote(&remote_home.to_string_lossy()),
                posix_single_quote(&minimal_bin.to_string_lossy()),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&mock_hc_sh, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core_remote_sh = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string()),
            hc_path: Some(mock_hc_sh),
            hc_version: Some("0.1.0".to_string()),
            ..Default::default()
        });

        for p in [&ok_claude_doc, &ok_claude_att, &ok_dudu_att, &ok_dudu_quick] {
            let res = read_local_file_base64_core(
                &core_remote_sh,
                p.to_string_lossy().into_owned(),
                Some("remote-host".to_string()),
                None,
            )
            .await;
            assert!(res.is_ok(), "expected remote (sh) {} allowed, got {:?}", p.display(), res);
        }
        for p in [&bad_claude_pms, &bad_claude_settings, &bad_dudu_config, &bad_outside] {
            let err = read_local_file_base64_core(
                &core_remote_sh,
                p.to_string_lossy().into_owned(),
                Some("remote-host".to_string()),
                None,
            )
            .await
            .expect_err(&format!("expected remote (sh) {} rejected", p.display()));
            assert!(
                err.contains("access denied"),
                "expected access denied for remote (sh) {}, got: {}",
                p.display(),
                err
            );
        }

        // 3) Local path with resolved ledger_home = ~/.claude/pm while ~/.dudu/{tmp,quick} coexist
        let resolved_local_ledger = crate::shell_env::resolve_ledger_home(None, &remote_home);
        assert_eq!(resolved_local_ledger, claude_ledger);
        let core_local = HostCore::new_with_env(ResolvedEnv {
            home_dir: remote_home.clone(),
            path: "/usr/bin:/bin".to_string(),
            pm_home_env: None,
            ledger_home: resolved_local_ledger,
            ..Default::default()
        });

        for p in [
            &ok_repo_brief,
            &ok_claude_doc,
            &ok_claude_att,
            &ok_dudu_att,
            &ok_dudu_quick,
        ] {
            let res = read_local_file_base64_core(
                &core_local,
                p.to_string_lossy().into_owned(),
                None,
                None,
            )
            .await;
            assert!(res.is_ok(), "expected local {} allowed, got {:?}", p.display(), res);
        }
        for p in [
            &bad_claude_pms,
            &bad_claude_settings,
            &bad_dudu_config,
            &bad_outside,
            &bad_env,
            &bad_symlink,
        ] {
            let err = read_local_file_base64_core(
                &core_local,
                p.to_string_lossy().into_owned(),
                None,
                None,
            )
            .await
            .expect_err(&format!("expected local {} rejected", p.display()));
            assert!(
                err.contains("access denied"),
                "expected access denied for local {}, got: {}",
                p.display(),
                err
            );
        }

        // 4) Remote with explicit PM_HOME=~/.claude/pm still allows ~/.dudu/tmp attachments
        let mock_hc_explicit = tmp.path().join("hc-explicit");
        std::fs::write(
            &mock_hc_explicit,
            format!(
                "#!/bin/sh\n\
                 while [ \"$#\" -gt 0 ]; do\n\
                   if [ \"$1\" = \"--\" ]; then shift; break; fi\n\
                   shift\n\
                 done\n\
                 HOME={} PM_HOME={} exec \"$@\"\n",
                posix_single_quote(&remote_home.to_string_lossy()),
                posix_single_quote(&claude_ledger.to_string_lossy()),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&mock_hc_explicit, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core_remote_explicit = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string()),
            hc_path: Some(mock_hc_explicit),
            hc_version: Some("0.1.0".to_string()),
            ..Default::default()
        });
        assert!(
            read_local_file_base64_core(
                &core_remote_explicit,
                ok_repo_brief.to_string_lossy().into_owned(),
                Some("remote-host".to_string()),
                None,
            )
            .await
            .is_ok()
        );
        assert!(
            read_local_file_base64_core(
                &core_remote_explicit,
                ok_dudu_att.to_string_lossy().into_owned(),
                Some("remote-host".to_string()),
                None,
            )
            .await
            .is_ok()
        );
        assert!(
            read_local_file_base64_core(
                &core_remote_explicit,
                bad_outside.to_string_lossy().into_owned(),
                Some("remote-host".to_string()),
                None,
            )
            .await
            .is_err()
        );

        // 5) Remote samefile (~/.claude/pm symlink -> ~/.dudu) and stale empty ~/.claude/pm
        //    without pms/*.json both fall back to ~/.dudu/pms/*.json for workspace reads.
        for (label, use_symlink) in [("samefile", true), ("stale-empty", false)] {
            let h = tmp.path().join(format!("remote_{label}"));
            let dudu = h.join(".dudu");
            let repo = h.join("repos").join(format!("proj-{label}"));
            let out_dir = tmp.path().join(format!("outside-{label}"));
            std::fs::create_dir_all(dudu.join("pms")).unwrap();
            std::fs::create_dir_all(&repo).unwrap();
            std::fs::create_dir_all(&out_dir).unwrap();
            if use_symlink {
                std::fs::create_dir_all(h.join(".claude")).unwrap();
                symlink(&dudu, h.join(".claude").join("pm")).unwrap();
            } else {
                std::fs::create_dir_all(h.join(".claude").join("pm")).unwrap();
            }
            let ok_file = repo.join("README.md");
            let bad_file = out_dir.join("secret.txt");
            std::fs::write(&ok_file, b"# ok").unwrap();
            std::fs::write(&bad_file, b"secret").unwrap();
            std::fs::write(
                dudu.join("pms").join("proj.json"),
                serde_json::json!({ "repo": repo.to_string_lossy() }).to_string(),
            )
            .unwrap();

            let mock_hc = tmp.path().join(format!("hc-{label}"));
            std::fs::write(
                &mock_hc,
                format!(
                    "#!/bin/sh\n\
                     while [ \"$#\" -gt 0 ]; do\n\
                       if [ \"$1\" = \"--\" ]; then shift; break; fi\n\
                       shift\n\
                     done\n\
                     unset PM_HOME\n\
                     HOME={} exec \"$@\"\n",
                    posix_single_quote(&h.to_string_lossy()),
                ),
            )
            .unwrap();
            std::fs::set_permissions(&mock_hc, std::fs::Permissions::from_mode(0o755)).unwrap();

            let core = HostCore::new_with_env(ResolvedEnv {
                home_dir: tmp.path().to_path_buf(),
                path: std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string()),
                hc_path: Some(mock_hc),
                hc_version: Some("0.1.0".to_string()),
                ..Default::default()
            });
            assert!(
                read_local_file_base64_core(
                    &core,
                    ok_file.to_string_lossy().into_owned(),
                    Some("remote-host".to_string()),
                    None,
                )
                .await
                .is_ok(),
                "expected {label} workspace read to succeed"
            );
            let err = read_local_file_base64_core(
                &core,
                bad_file.to_string_lossy().into_owned(),
                Some("remote-host".to_string()),
                None,
            )
            .await
            .expect_err(&format!("expected {label} outside read to be rejected"));
            assert!(err.contains("access denied"), "unexpected err for {label}: {err}");
        }
    }
}
