use std::collections::HashSet;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};

use reqwest::Url;

use crate::os_ops::is_sensitive_real_path;
use crate::shell_env::expand_tilde;
use crate::workbench::protocol::{DomainClass, SessionPolicyState, WppError, WppErrorCode};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AllowedTarget {
    pub normalized_url: String,
    pub domain_class: DomainClass,
    pub host: Option<String>,
    pub local_path: Option<PathBuf>,
    pub needs_confirmation: bool,
}

impl AllowedTarget {
    pub fn to_policy_state(&self) -> SessionPolicyState {
        SessionPolicyState {
            domain_class: self.domain_class,
            host: self.host.clone(),
            needs_confirmation: self.needs_confirmation,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfirmationRequired {
    pub normalized_url: String,
    pub host: String,
    pub domain_class: DomainClass,
    pub needs_confirmation: bool,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PolicyDecision {
    Allow(AllowedTarget),
    NeedsConfirmation(ConfirmationRequired),
    Deny(WppError),
}

#[derive(Debug, Clone, Default)]
pub struct PolicyContext {
    pub allowed_local_roots: Vec<PathBuf>,
    pub allowed_external_hosts: HashSet<String>,
    pub home_dir: Option<PathBuf>,
}

fn has_control_chars(raw: &str) -> bool {
    raw.chars().any(|c| c.is_control())
}

fn looks_like_bare_local_path(raw: &str) -> bool {
    raw.starts_with('/') || raw.starts_with("~/") || raw == "~"
}

fn normalize_shorthand_http(raw: &str) -> Option<String> {
    if raw.starts_with(':') {
        let rest = &raw[1..];
        let port_end = rest
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(rest.len());
        if port_end > 0 {
            let port_ok = rest[..port_end].parse::<u16>().is_ok();
            let tail = &rest[port_end..];
            if port_ok && (tail.is_empty() || tail.starts_with('/') || tail.starts_with('?') || tail.starts_with('#')) {
                return Some(format!("http://localhost{raw}"));
            }
        }
    }
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("localhost:")
        || lower == "localhost"
        || lower.starts_with("localhost/")
        || lower.starts_with("127.0.0.1:")
        || lower == "127.0.0.1"
        || lower.starts_with("127.0.0.1/")
        || lower.starts_with("[::1]:")
        || lower == "[::1]"
        || lower.starts_with("[::1]/")
    {
        return Some(format!("http://{raw}"));
    }
    None
}

fn normalize_canonical_roots(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut out = Vec::with_capacity(roots.len());
    for root in roots {
        if let Ok(canon) = std::fs::canonicalize(root) {
            if canon.parent().is_some() && !out.contains(&canon) {
                out.push(canon);
            }
        }
    }
    out
}

fn evaluate_local_file_path(candidate: &Path, ctx: &PolicyContext) -> PolicyDecision {
    let expanded = match ctx.home_dir.as_deref() {
        Some(home) => expand_tilde(&candidate.to_string_lossy(), home),
        None => candidate.to_path_buf(),
    };

    let canon = match std::fs::canonicalize(&expanded) {
        Ok(p) => p,
        Err(_) => {
            return PolicyDecision::Deny(WppError::new(
                WppErrorCode::PolicyDenied,
                "local file does not exist or cannot be resolved within project roots",
            ));
        }
    };

    if !canon.is_file() {
        return PolicyDecision::Deny(WppError::new(
            WppErrorCode::PolicyDenied,
            "local file target must be a regular file",
        ));
    }

    if is_sensitive_real_path(&canon) {
        return PolicyDecision::Deny(WppError::new(
            WppErrorCode::PolicyDenied,
            "access to sensitive local file is denied by policy",
        ));
    }

    let allowed_roots = normalize_canonical_roots(&ctx.allowed_local_roots);
    if !allowed_roots.iter().any(|root| canon.starts_with(root)) {
        return PolicyDecision::Deny(WppError::new(
            WppErrorCode::PolicyDenied,
            "local file path is outside allowed project roots",
        ));
    }

    let normalized_url = match Url::from_file_path(&canon) {
        Ok(u) => u.to_string(),
        Err(_) => {
            return PolicyDecision::Deny(WppError::new(
                WppErrorCode::PolicyDenied,
                "failed to format canonical local file URL",
            ));
        }
    };

    PolicyDecision::Allow(AllowedTarget {
        normalized_url,
        domain_class: DomainClass::LocalFile,
        host: None,
        local_path: Some(canon),
        needs_confirmation: false,
    })
}

/// Evaluates a requested workbench navigation URL or local file path under D3 policy:
/// - Default allow: `localhost` / `127.0.0.1` / `[::1]` (any port), `about:blank`,
///   and non-sensitive local files strictly inside allowed project roots.
/// - Deny (`policy_denied`): dangerous schemes (`javascript:`, `vbscript:`, `data:`,
///   `blob:`, `cmd:`, `tauri:`, `chrome:`, `ftp:`, etc.), URL userinfo spoofing,
///   control characters, and out-of-bounds or sensitive `file://` paths.
/// - External http(s) domains: allowed only if explicitly listed in
///   `ctx.allowed_external_hosts`; otherwise returns `NeedsConfirmation`.
pub fn evaluate_target(raw: &str, ctx: &PolicyContext) -> PolicyDecision {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return PolicyDecision::Deny(WppError::new(
            WppErrorCode::InvalidRequest,
            "target url or path must not be empty",
        ));
    }
    if has_control_chars(trimmed) {
        return PolicyDecision::Deny(WppError::new(
            WppErrorCode::PolicyDenied,
            "target url contains control characters",
        ));
    }

    if trimmed.eq_ignore_ascii_case("about:blank") {
        return PolicyDecision::Allow(AllowedTarget {
            normalized_url: "about:blank".to_string(),
            domain_class: DomainClass::AboutBlank,
            host: None,
            local_path: None,
            needs_confirmation: false,
        });
    }

    if looks_like_bare_local_path(trimmed) {
        return evaluate_local_file_path(Path::new(trimmed), ctx);
    }

    let candidate = normalize_shorthand_http(trimmed).unwrap_or_else(|| trimmed.to_string());

    let parsed = match Url::parse(&candidate) {
        Ok(u) => u,
        Err(_) => {
            return PolicyDecision::Deny(WppError::new(
                WppErrorCode::PolicyDenied,
                "unsupported or malformed URL",
            ));
        }
    };

    match parsed.scheme() {
        "file" => {
            if let Some(host) = parsed.host_str() {
                if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
                    return PolicyDecision::Deny(WppError::new(
                        WppErrorCode::PolicyDenied,
                        "remote file:// authority is denied by policy",
                    ));
                }
            }
            let Ok(file_path) = parsed.to_file_path() else {
                return PolicyDecision::Deny(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "invalid file:// URL path",
                ));
            };
            evaluate_local_file_path(&file_path, ctx)
        }
        "http" | "https" => {
            if !parsed.username().is_empty() || parsed.password().is_some() {
                return PolicyDecision::Deny(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "URLs with embedded credentials are denied by policy",
                ));
            }

            let Some(raw_host) = parsed.host_str() else {
                return PolicyDecision::Deny(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "URL is missing a valid host",
                ));
            };

            let host_trimmed = raw_host.trim_end_matches('.');
            let normalized_host = host_trimmed.to_ascii_lowercase();
            let ip_candidate = host_trimmed.trim_matches(&['[', ']'][..]);
            let is_loopback = match ip_candidate.parse::<std::net::IpAddr>() {
                Ok(std::net::IpAddr::V4(ip)) => ip == Ipv4Addr::LOCALHOST,
                Ok(std::net::IpAddr::V6(ip)) => ip == Ipv6Addr::LOCALHOST,
                Err(_) => normalized_host == "localhost",
            };

            let normalized_url = parsed.to_string();
            if is_loopback {
                return PolicyDecision::Allow(AllowedTarget {
                    normalized_url,
                    domain_class: DomainClass::Loopback,
                    host: Some(normalized_host),
                    local_path: None,
                    needs_confirmation: false,
                });
            }

            let is_confirmed = ctx.allowed_external_hosts.contains(&normalized_host)
                || ctx.allowed_external_hosts.contains(ip_candidate);
            if is_confirmed {
                return PolicyDecision::Allow(AllowedTarget {
                    normalized_url,
                    domain_class: DomainClass::External,
                    host: Some(normalized_host),
                    local_path: None,
                    needs_confirmation: false,
                });
            }

            PolicyDecision::NeedsConfirmation(ConfirmationRequired {
                normalized_url,
                host: normalized_host.clone(),
                domain_class: DomainClass::External,
                needs_confirmation: true,
                reason: format!(
                    "external domain '{}' requires user confirmation under D3 policy",
                    normalized_host
                ),
            })
        }
        other => PolicyDecision::Deny(WppError::new(
            WppErrorCode::PolicyDenied,
            format!("URL scheme '{other}:' is denied by policy"),
        )),
    }
}

/// Evaluates whether an in-webview navigation request (including page-initiated redirects)
/// is permitted for `session_id` under D3 policy.
///
/// Permits:
/// - `about:blank`
/// - `dudu-wb://localhost/session/<session_id>/...` (strictly scoped to this session)
/// - `http(s)` loopback (`localhost`, `127.0.0.1`, `[::1]`)
/// - `http(s)` external hosts present in `ctx.allowed_external_hosts`
///
/// Denies everything else (`file://`, `tauri://`, `javascript:`, `data:`, cross-session
/// `dudu-wb://`, unapproved external hosts, credentialed URLs).
pub fn is_native_navigation_allowed(
    raw_url: &str,
    session_id: &str,
    ctx: &PolicyContext,
) -> bool {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || has_control_chars(trimmed) {
        return false;
    }
    if trimmed.eq_ignore_ascii_case("about:blank") {
        return true;
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return false;
    };
    if parsed.scheme().eq_ignore_ascii_case("dudu-wb") {
        if parsed.host_str().map(|h| h.eq_ignore_ascii_case("localhost")) != Some(true) {
            return false;
        }
        let expected_prefix = format!("/session/{session_id}/");
        let expected_exact = format!("/session/{session_id}");
        let path = parsed.path();
        return path.starts_with(&expected_prefix) || path == expected_exact;
    }
    if matches!(parsed.scheme(), "http" | "https") {
        if parsed.host_str().map(|h| h.eq_ignore_ascii_case("dudu-wb.localhost")) == Some(true) {
            let expected_prefix = format!("/session/{session_id}/");
            let expected_exact = format!("/session/{session_id}");
            let path = parsed.path();
            return path.starts_with(&expected_prefix) || path == expected_exact;
        }
        return matches!(evaluate_target(trimmed, ctx), PolicyDecision::Allow(_));
    }
    false
}

/// Validates an explicit screenshot `--out` path against D3 project-root isolation.
pub fn evaluate_screenshot_output_path(
    raw_out: &str,
    ctx: &PolicyContext,
) -> Result<PathBuf, WppError> {
    let trimmed = raw_out.trim();
    if trimmed.is_empty() || has_control_chars(trimmed) {
        return Err(WppError::new(
            WppErrorCode::InvalidRequest,
            "screenshot output path must not be empty or contain control characters",
        ));
    }
    let expanded = match ctx.home_dir.as_deref() {
        Some(home) => expand_tilde(trimmed, home),
        None => PathBuf::from(trimmed),
    };
    let Some(parent) = expanded.parent() else {
        return Err(WppError::new(
            WppErrorCode::PolicyDenied,
            "screenshot output path must have a valid parent directory",
        ));
    };
    let Some(file_name) = expanded.file_name().and_then(|n| n.to_str()) else {
        return Err(WppError::new(
            WppErrorCode::InvalidRequest,
            "screenshot output path must include a file name",
        ));
    };
    if file_name.is_empty() || file_name == "." || file_name == ".." || file_name.contains('\0') {
        return Err(WppError::new(
            WppErrorCode::PolicyDenied,
            "invalid screenshot file name",
        ));
    }
    let canon_parent = std::fs::canonicalize(parent).map_err(|_| {
        WppError::new(
            WppErrorCode::PolicyDenied,
            "screenshot output parent directory does not exist or cannot be resolved",
        )
    })?;
    let target = canon_parent.join(file_name);
    if is_sensitive_real_path(&target) {
        return Err(WppError::new(
            WppErrorCode::PolicyDenied,
            "writing screenshot to sensitive path is denied by policy",
        ));
    }
    // Check `symlink_metadata` unconditionally (`Path::exists()` returns `false` on dangling symlinks!).
    match std::fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(WppError::new(
                    WppErrorCode::PolicyDenied,
                    "refusing to overwrite symlink or non-regular screenshot target",
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => {
            return Err(WppError::new(
                WppErrorCode::PolicyDenied,
                "unable to inspect screenshot target path",
            ));
        }
    }
    let allowed_roots = normalize_canonical_roots(&ctx.allowed_local_roots);
    if !allowed_roots.iter().any(|root| canon_parent.starts_with(root)) {
        return Err(WppError::new(
            WppErrorCode::PolicyDenied,
            "screenshot output path is outside allowed project roots",
        ));
    }
    Ok(target)
}
