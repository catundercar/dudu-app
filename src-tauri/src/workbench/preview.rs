use std::path::{Component, Path, PathBuf};

use crate::os_ops::is_sensitive_real_path;
use crate::workbench::WorkbenchManager;

pub const PREVIEW_SCHEME: &str = "dudu-wb";
const MAX_PREVIEW_FILE_BYTES: u64 = 25 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewResponse {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
}

impl PreviewResponse {
    fn text(status: u16, message: &str) -> Self {
        Self {
            status,
            content_type: "text/plain; charset=utf-8",
            body: message.as_bytes().to_vec(),
        }
    }
}

fn percent_encode_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let safe = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if safe {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

fn percent_decode(input: &str) -> Result<String, ()> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(());
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).map_err(|_| ())?;
            let val = u8::from_str_radix(hex, 16).map_err(|_| ())?;
            if val == 0 {
                return Err(());
            }
            out.push(val);
            i += 3;
        } else {
            if bytes[i] == 0 {
                return Err(());
            }
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

/// Builds the Tauri custom-scheme preview URL for a validated local-file PageSession.
/// Avoids placing `file://` directly into `<iframe src>` (which macOS WebKit blocks).
pub fn build_local_preview_url(session_id: &str, local_path: &Path) -> String {
    let file_name = local_path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("index.html");
    let encoded_sid = percent_encode_segment(session_id);
    let encoded_name = percent_encode_segment(file_name);
    #[cfg(target_os = "windows")]
    {
        format!("http://{PREVIEW_SCHEME}.localhost/session/{encoded_sid}/{encoded_name}")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("{PREVIEW_SCHEME}://localhost/session/{encoded_sid}/{encoded_name}")
    }
}

pub fn content_type_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("txt" | "log") => "text/plain; charset=utf-8",
        Some("md" | "markdown") => "text/markdown; charset=utf-8",
        Some("pdf") => "application/pdf",
        _ => "application/octet-stream",
    }
}

fn validate_relative_subpath(raw: &str) -> Result<PathBuf, ()> {
    let mut rel = PathBuf::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." || seg.contains('\\') || seg.contains('\0') {
            return Err(());
        }
        rel.push(seg);
    }
    if rel
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err(());
    }
    Ok(rel)
}

/// Serves a validated local file (or relative sibling asset within the same target project root)
/// for a registered `PageSession`.
///
/// Expected URI path: `/session/<session_id>/<relative_path>`
pub fn serve_preview_request(manager: &WorkbenchManager, raw_uri_path: &str) -> PreviewResponse {
    let path_without_query = raw_uri_path
        .split(['?', '#'])
        .next()
        .unwrap_or(raw_uri_path);
    let trimmed = path_without_query.trim_start_matches('/');
    let Some(rest) = trimmed.strip_prefix("session/") else {
        return PreviewResponse::text(404, "invalid preview path");
    };

    let (raw_sid, raw_rel) = match rest.split_once('/') {
        Some((sid, tail)) => (sid, tail),
        None => (rest, ""),
    };
    let Ok(session_id) = percent_decode(raw_sid) else {
        return PreviewResponse::text(400, "invalid session id encoding");
    };
    let session_id = session_id.trim();
    if session_id.is_empty() {
        return PreviewResponse::text(404, "missing session id");
    }

    let Some(session) = manager.get_session(session_id) else {
        return PreviewResponse::text(404, "workbench session not found");
    };
    let Some(entry_path_str) = session.local_path.as_deref() else {
        return PreviewResponse::text(404, "session is not backed by a local file");
    };
    let entry_path = PathBuf::from(entry_path_str);
    let Ok(canon_entry) = std::fs::canonicalize(&entry_path) else {
        return PreviewResponse::text(404, "local entry file no longer exists");
    };

    let Ok(decoded_rel) = percent_decode(raw_rel) else {
        return PreviewResponse::text(400, "invalid asset path encoding");
    };
    let Ok(rel_path) = validate_relative_subpath(&decoded_rel) else {
        return PreviewResponse::text(403, "path traversal is forbidden");
    };

    let candidate = if rel_path.as_os_str().is_empty()
        || canon_entry.file_name().map(|n| Path::new(n) == rel_path.as_path()).unwrap_or(false)
    {
        canon_entry.clone()
    } else {
        let Some(base_dir) = canon_entry.parent() else {
            return PreviewResponse::text(403, "invalid entry parent");
        };
        base_dir.join(rel_path)
    };

    let Ok(canon_target) = std::fs::canonicalize(&candidate) else {
        return PreviewResponse::text(404, "preview asset not found");
    };
    if !canon_target.is_file() {
        return PreviewResponse::text(403, "preview target is not a regular file");
    }
    if is_sensitive_real_path(&canon_target) {
        return PreviewResponse::text(403, "access to sensitive file is forbidden");
    }

    // Re-enforce strict D3 project-root isolation for BOTH entry file and any relative asset.
    let project_roots = manager.allowed_local_roots_for_project(session.project_slug.as_deref());
    if !project_roots.iter().any(|root| canon_target.starts_with(root)) {
        return PreviewResponse::text(403, "preview file is outside target project root");
    }

    let Ok(meta) = std::fs::metadata(&canon_target) else {
        return PreviewResponse::text(404, "failed reading preview file metadata");
    };
    if meta.len() > MAX_PREVIEW_FILE_BYTES {
        return PreviewResponse::text(413, "preview file exceeds size limit");
    }

    let Ok(bytes) = std::fs::read(&canon_target) else {
        return PreviewResponse::text(500, "failed reading preview file");
    };

    PreviewResponse {
        status: 200,
        content_type: content_type_for_path(&canon_target),
        body: bytes,
    }
}
