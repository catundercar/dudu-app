//! Shared credential/secret redaction & dangerous-action classification for Workbench Layer 2.
//!
//! Mirrors the source-side redaction rules in `src/workbench-runtime/dudu-page-runtime.js`
//! as a host-side defense-in-depth pass before returning snapshot/console output or writing
//! audit entries.

use serde_json::Value;

const REDACTED: &str = "[REDACTED]";

/// Redacts common credentials, tokens, JWTs, sensitive query parameters, and auth/cookie headers
/// from arbitrary text.
pub fn redact_text(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = input.to_string();
    out = redact_bearer_tokens(&out);
    out = redact_header_lines(&out);
    out = redact_prefixed_tokens(&out);
    out = redact_jwts(&out);
    out = redact_sensitive_query_params(&out);
    out
}

/// Recursively redacts all string fields in a JSON value except safe structural keys.
pub fn redact_json_value(val: &mut Value) {
    match val {
        Value::String(s) => {
            let clean = redact_text(s);
            if clean != *s {
                *s = clean;
            }
        }
        Value::Array(arr) => {
            for item in arr {
                redact_json_value(item);
            }
        }
        Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                if matches!(k.as_str(), "ref" | "sessionId" | "id" | "role" | "tag" | "level") {
                    continue;
                }
                redact_json_value(v);
            }
        }
        _ => {}
    }
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'+' | b'/' | b'=' | b'~')
}

fn redact_bearer_tokens(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if lower[i..].starts_with("bearer ") {
            let prefix_end = i + 7;
            // Ensure word boundary before "bearer"
            let boundary_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            if boundary_ok {
                let mut j = prefix_end;
                while j < bytes.len() && bytes[j] == b' ' {
                    j += 1;
                }
                let tok_start = j;
                while j < bytes.len() && is_token_char(bytes[j]) {
                    j += 1;
                }
                if j.saturating_sub(tok_start) >= 6 {
                    out.push_str(&input[i..tok_start]);
                    out.push_str(REDACTED);
                    i = j;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_header_lines(input: &str) -> String {
    let mut lines = Vec::new();
    for line in input.split('\n') {
        let trimmed = line.trim_start();
        let lower = trimmed.to_ascii_lowercase();
        if let Some(colon_pos) = trimmed.find(':') {
            let header_name = lower[..colon_pos].trim();
            if matches!(header_name, "authorization" | "cookie" | "set-cookie" | "x-api-key") {
                let leading_ws = &line[..line.len() - trimmed.len()];
                let orig_name = &trimmed[..colon_pos];
                lines.push(format!("{leading_ws}{orig_name}: {REDACTED}"));
                continue;
            }
        }
        lines.push(line.to_string());
    }
    lines.join("\n")
}

fn redact_prefixed_tokens(input: &str) -> String {
    const PREFIXES: &[(&str, usize)] = &[
        ("sk-ant-", 16),
        ("sk-proj-", 16),
        ("sk-", 16),
        ("ghp_", 16),
        ("gho_", 16),
        ("ghu_", 16),
        ("ghs_", 16),
        ("github_pat_", 16),
        ("xoxb-", 12),
        ("xoxp-", 12),
        ("xoxa-", 12),
        ("xoxr-", 12),
        ("xoxs-", 12),
        ("AKIA", 16),
    ];

    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        let mut matched = false;
        let boundary_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        if boundary_ok {
            for &(prefix, min_tail) in PREFIXES {
                if input[i..].starts_with(prefix) {
                    let mut j = i + prefix.len();
                    while j < bytes.len()
                        && (bytes[j].is_ascii_alphanumeric() || matches!(bytes[j], b'-' | b'_'))
                    {
                        j += 1;
                    }
                    if j - (i + prefix.len()) >= min_tail {
                        out.push_str(REDACTED);
                        i = j;
                        matched = true;
                        break;
                    }
                }
            }
        }
        if !matched {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn is_b64url_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_'
}

fn redact_jwts(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        let boundary_ok = i == 0 || !is_b64url_char(bytes[i - 1]);
        if boundary_ok && input[i..].starts_with("eyJ") {
            let mut j = i;
            let mut dot1 = None;
            let mut dot2 = None;
            while j < bytes.len() {
                if is_b64url_char(bytes[j]) {
                    j += 1;
                } else if bytes[j] == b'.' && dot1.is_none() {
                    dot1 = Some(j);
                    j += 1;
                } else if bytes[j] == b'.' && dot2.is_none() {
                    dot2 = Some(j);
                    j += 1;
                } else {
                    break;
                }
            }
            if let (Some(d1), Some(d2)) = (dot1, dot2) {
                if d1 - i >= 8 && d2 - (d1 + 1) >= 8 && j - (d2 + 1) >= 8 {
                    out.push_str(REDACTED);
                    i = j;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_sensitive_query_params(input: &str) -> String {
    const KEYS: &[&str] = &[
        "access_token",
        "refresh_token",
        "id_token",
        "api_key",
        "apikey",
        "token",
        "secret",
        "password",
        "passwd",
        "pwd",
        "sig",
        "signature",
        "code",
        "key",
        "auth",
    ];

    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if matches!(bytes[i], b'?' | b'&') {
            out.push(bytes[i] as char);
            i += 1;
            let rest_lower = input[i..].to_ascii_lowercase();
            let mut redacted = false;
            for &k in KEYS {
                if rest_lower.starts_with(k) && rest_lower[k.len()..].starts_with('=') {
                    let eq_idx = i + k.len() + 1;
                    let mut val_end = eq_idx;
                    while val_end < bytes.len()
                        && !matches!(bytes[val_end], b'&' | b'#' | b' ' | b'"' | b'\'' | b'\r' | b'\n' | b')')
                    {
                        val_end += 1;
                    }
                    if val_end > eq_idx {
                        out.push_str(&input[i..eq_idx]);
                        out.push_str(REDACTED);
                        i = val_end;
                        redacted = true;
                        break;
                    }
                }
            }
            if redacted {
                continue;
            }
        } else {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

/// Checks whether a button/link label matches D3 dangerous-action confirmation keywords.
pub fn is_dangerous_click_text(label: &str) -> bool {
    let trimmed = label.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    const CN_KEYWORDS: &[&str] = &["删除", "支付", "购买", "转账", "注销", "清空"];
    if CN_KEYWORDS.iter().any(|kw| trimmed.contains(kw)) {
        return true;
    }
    const EN_KEYWORDS: &[&str] = &[
        "delete", "remove", "pay", "purchase", "transfer", "logout", "log out", "sign out",
    ];
    for kw in EN_KEYWORDS {
        if kw.contains(' ') {
            if lower.contains(kw) {
                return true;
            }
        } else {
            for word in lower.split(|c: char| !c.is_ascii_alphanumeric()) {
                if word == *kw {
                    return true;
                }
            }
        }
    }
    false
}

/// Checks whether an input field's type/autocomplete/secret metadata makes it a sensitive field.
pub fn is_sensitive_field(
    input_type: Option<&str>,
    autocomplete: Option<&str>,
    has_secret_attr: bool,
) -> bool {
    if has_secret_attr {
        return true;
    }
    if let Some(t) = input_type.map(|s| s.trim().to_ascii_lowercase()) {
        if t == "password" {
            return true;
        }
    }
    if let Some(ac) = autocomplete.map(|s| s.trim().to_ascii_lowercase()) {
        for token in ac.split_whitespace() {
            if matches!(
                token,
                "current-password" | "new-password" | "one-time-code"
            ) || token.starts_with("cc-")
            {
                return true;
            }
        }
    }
    false
}
