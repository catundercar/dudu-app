use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::{
    header::{HOST, ORIGIN},
    HeaderMap, HeaderValue,
};
use rand::rngs::OsRng;
use rand::{Rng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::gateway::config::GatewayStore;

pub const PAIR_CODE_TTL_MS: u64 = 5 * 60 * 1000; // 5 minutes
pub const MAX_CODE_WRONG_TRIES: u32 = 5;
pub const MAX_GLOBAL_WRONG_TRIES: usize = 10;
pub const GLOBAL_WINDOW_MS: u64 = 15 * 60 * 1000; // 15 minutes
pub const GLOBAL_LOCKOUT_MS: u64 = 15 * 60 * 1000; // 15 minutes

const PROXY_HEADERS: &[&str] = &[
    "x-forwarded-for",
    "forwarded",
    "cf-connecting-ip",
    "x-real-ip",
    "via",
];

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const LUT: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(LUT[(b >> 4) as usize] as char);
        out.push(LUT[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256_hex(input: &[u8]) -> String {
    let digest = Sha256::digest(input);
    hex_encode(&digest)
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn url_encode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for &b in raw.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

pub fn format_pair_code_display(code: &str) -> String {
    let digits: String = code.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() == 8 {
        format!("{} {}", &digits[..4], &digits[4..])
    } else {
        code.trim().to_string()
    }
}

pub fn build_web_pair_url(base_url: &str, code: &str) -> String {
    let clean_base = base_url.trim().trim_end_matches('/');
    format!("{}/?mobile=1&pair={}", clean_base, url_encode(code.trim()))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairCodeInfo {
    pub code: String,
    pub expires_at_ms: u64,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alt_base_url: Option<String>,
    pub host_name: String,
    pub uri: String,
    #[serde(default)]
    pub web_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequest {
    pub code: String,
    #[serde(default, alias = "device_name", alias = "name")]
    pub device_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairResponse {
    pub device_id: String,
    pub token: String,
    pub host_name: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairedDevice {
    pub id: String,
    pub name: String,
    pub token_sha256: String,
    pub paired_at: u64,
    pub last_seen_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairedDeviceInfo {
    pub id: String,
    pub name: String,
    pub paired_at: u64,
    pub last_seen_at: u64,
}

impl From<&PairedDevice> for PairedDeviceInfo {
    fn from(d: &PairedDevice) -> Self {
        Self {
            id: d.id.clone(),
            name: d.name.clone(),
            paired_at: d.paired_at,
            last_seen_at: d.last_seen_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PendingCodeRecord {
    code_sha256: String,
    expires_at_ms: u64,
    wrong_tries: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedPairingState {
    #[serde(default)]
    active_code: Option<PendingCodeRecord>,
    #[serde(default)]
    global_failures_ms: Vec<u64>,
    #[serde(default)]
    locked_until_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct DevicesFile {
    #[serde(default)]
    devices: Vec<PairedDevice>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairError {
    pub status: u16,
    pub error: String,
    pub key: String,
}

impl PairError {
    pub fn new(status: u16, key: &str, error: impl Into<String>) -> Self {
        Self {
            status,
            error: error.into(),
            key: key.to_string(),
        }
    }
}

pub struct PairingManager {
    store: GatewayStore,
    lock: Mutex<()>,
}

impl PairingManager {
    pub fn new(store: GatewayStore) -> Self {
        Self {
            store,
            lock: Mutex::new(()),
        }
    }

    pub fn store(&self) -> &GatewayStore {
        &self.store
    }

    fn load_state_unlocked(&self) -> PersistedPairingState {
        self.store
            .read_json_opt::<PersistedPairingState>(&self.store.pairing_state_path())
            .unwrap_or_default()
    }

    fn save_state_unlocked(&self, state: &PersistedPairingState) -> Result<(), String> {
        self.store
            .write_json_0600(&self.store.pairing_state_path(), state)
    }

    fn load_devices_unlocked(&self) -> Vec<PairedDevice> {
        if let Some(wrapped) = self
            .store
            .read_json_opt::<DevicesFile>(&self.store.devices_path())
        {
            return wrapped.devices;
        }
        self.store
            .read_json_opt::<Vec<PairedDevice>>(&self.store.devices_path())
            .unwrap_or_default()
    }

    fn save_devices_unlocked(&self, devices: &[PairedDevice]) -> Result<(), String> {
        let wrapped = DevicesFile {
            devices: devices.to_vec(),
        };
        self.store
            .write_json_0600(&self.store.devices_path(), &wrapped)
    }

    pub fn create_pair_code(
        &self,
        base_url: &str,
        host_name: &str,
    ) -> Result<PairCodeInfo, String> {
        self.create_pair_code_with_alt_at(base_url, None, host_name, now_epoch_ms())
    }

    pub fn create_pair_code_with_alt(
        &self,
        base_url: &str,
        alt_base_url: Option<&str>,
        host_name: &str,
    ) -> Result<PairCodeInfo, String> {
        self.create_pair_code_with_alt_at(base_url, alt_base_url, host_name, now_epoch_ms())
    }

    pub fn create_pair_code_at(
        &self,
        base_url: &str,
        host_name: &str,
        now_ms: u64,
    ) -> Result<PairCodeInfo, String> {
        self.create_pair_code_with_alt_at(base_url, None, host_name, now_ms)
    }

    pub fn create_pair_code_with_alt_at(
        &self,
        base_url: &str,
        alt_base_url: Option<&str>,
        host_name: &str,
        now_ms: u64,
    ) -> Result<PairCodeInfo, String> {
        let _guard = self.lock.lock().map_err(|_| "pairing mutex poisoned")?;

        let raw_num: u32 = OsRng.gen_range(0..100_000_000);
        let code = format!("{:08}", raw_num);
        let expires_at_ms = now_ms.saturating_add(PAIR_CODE_TTL_MS);

        let clean_base = base_url.trim().trim_end_matches('/');
        let clean_alt = alt_base_url
            .map(|s| s.trim().trim_end_matches('/'))
            .filter(|s| !s.is_empty() && *s != clean_base)
            .map(str::to_string);
        let clean_host = if host_name.trim().is_empty() {
            "dudu-host"
        } else {
            host_name.trim()
        };

        let uri = if let Some(ref alt) = clean_alt {
            format!(
                "dudu://pair?url={}&alt={}&code={}&name={}",
                url_encode(clean_base),
                url_encode(alt),
                code,
                url_encode(clean_host)
            )
        } else {
            format!(
                "dudu://pair?url={}&code={}&name={}",
                url_encode(clean_base),
                code,
                url_encode(clean_host)
            )
        };
        let web_url = build_web_pair_url(clean_base, &code);

        let mut state = self.load_state_unlocked();
        state.active_code = Some(PendingCodeRecord {
            code_sha256: sha256_hex(code.as_bytes()),
            expires_at_ms,
            wrong_tries: 0,
        });
        self.save_state_unlocked(&state)?;

        Ok(PairCodeInfo {
            code,
            expires_at_ms,
            base_url: clean_base.to_string(),
            alt_base_url: clean_alt,
            host_name: clean_host.to_string(),
            uri,
            web_url,
        })
    }

    pub fn submit_pair_request(
        &self,
        req: &PairRequest,
        host_name: &str,
    ) -> Result<PairResponse, PairError> {
        self.submit_pair_request_at(req, host_name, now_epoch_ms())
    }

    pub fn submit_pair_request_at(
        &self,
        req: &PairRequest,
        host_name: &str,
        now_ms: u64,
    ) -> Result<PairResponse, PairError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| PairError::new(500, "internal_error", "pairing mutex poisoned"))?;

        let mut state = self.load_state_unlocked();

        // Prune global failures outside 15-minute window
        let cutoff = now_ms.saturating_sub(GLOBAL_WINDOW_MS);
        state.global_failures_ms.retain(|&ts| ts > cutoff);

        // Enforce active global lockout
        if let Some(until) = state.locked_until_ms {
            if now_ms < until {
                let _ = self.save_state_unlocked(&state);
                return Err(PairError::new(
                    429,
                    "pairing_locked",
                    "Too many failed pairing attempts. Pairing is locked for 15 minutes.",
                ));
            } else {
                state.locked_until_ms = None;
            }
        }

        let submitted_code = req.code.trim();
        if submitted_code.is_empty() {
            return Err(PairError::new(
                400,
                "invalid_request",
                "Pairing code cannot be empty",
            ));
        }

        let record_global_failure = |st: &mut PersistedPairingState| -> Option<PairError> {
            st.global_failures_ms.push(now_ms);
            if st.global_failures_ms.len() >= MAX_GLOBAL_WRONG_TRIES {
                st.locked_until_ms = Some(now_ms.saturating_add(GLOBAL_LOCKOUT_MS));
                st.active_code = None;
                return Some(PairError::new(
                    429,
                    "pairing_locked",
                    "Too many failed pairing attempts. Pairing is locked for 15 minutes.",
                ));
            }
            None
        };

        let Some(mut active) = state.active_code.take() else {
            let lock_err = record_global_failure(&mut state);
            let _ = self.save_state_unlocked(&state);
            return Err(lock_err.unwrap_or_else(|| {
                PairError::new(401, "no_active_code", "No active pairing code")
            }));
        };

        if now_ms >= active.expires_at_ms {
            let lock_err = record_global_failure(&mut state);
            let _ = self.save_state_unlocked(&state);
            return Err(lock_err.unwrap_or_else(|| {
                PairError::new(401, "code_expired", "Pairing code has expired")
            }));
        }

        let submitted_hash = sha256_hex(submitted_code.as_bytes());
        if !constant_time_eq(submitted_hash.as_bytes(), active.code_sha256.as_bytes()) {
            active.wrong_tries = active.wrong_tries.saturating_add(1);
            let voided = active.wrong_tries >= MAX_CODE_WRONG_TRIES;
            if !voided {
                state.active_code = Some(active);
            }
            let lock_err = record_global_failure(&mut state);
            let _ = self.save_state_unlocked(&state);

            if let Some(le) = lock_err {
                return Err(le);
            }
            if voided {
                return Err(PairError::new(
                    401,
                    "code_voided",
                    "Pairing code voided after 5 failed attempts",
                ));
            }
            return Err(PairError::new(
                401,
                "invalid_code",
                "Invalid pairing code",
            ));
        }

        // Valid one-time code! Consume active code and mint 32-byte random token.
        let _ = self.save_state_unlocked(&state);

        let mut token_bytes = [0u8; 32];
        OsRng.fill_bytes(&mut token_bytes);
        let token = hex_encode(&token_bytes);
        let token_sha256 = sha256_hex(token.as_bytes());

        let mut id_bytes = [0u8; 8];
        OsRng.fill_bytes(&mut id_bytes);
        let device_id = format!("dev-{}", hex_encode(&id_bytes));

        let device_name = req
            .device_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Remote Device")
            .to_string();

        let mut devices = self.load_devices_unlocked();
        devices.push(PairedDevice {
            id: device_id.clone(),
            name: device_name,
            token_sha256,
            paired_at: now_ms,
            last_seen_at: now_ms,
        });
        self.save_devices_unlocked(&devices)
            .map_err(|e| PairError::new(500, "storage_error", e))?;

        Ok(PairResponse {
            device_id,
            token,
            host_name: host_name.to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
        })
    }

    pub fn list_devices(&self) -> Vec<PairedDeviceInfo> {
        let Ok(_guard) = self.lock.lock() else {
            return Vec::new();
        };
        self.load_devices_unlocked()
            .iter()
            .map(PairedDeviceInfo::from)
            .collect()
    }

    pub fn revoke_device(&self, device_id: &str) -> Result<bool, String> {
        let _guard = self.lock.lock().map_err(|_| "pairing mutex poisoned")?;
        let target = device_id.trim();
        let mut devices = self.load_devices_unlocked();
        let before = devices.len();
        devices.retain(|d| d.id != target);
        let removed = devices.len() != before;
        if removed {
            self.save_devices_unlocked(&devices)?;
        }
        Ok(removed)
    }

    /// Constant-time SHA-256 verification of a Bearer token against `devices.json`.
    pub fn verify_token(&self, token: &str) -> Option<String> {
        self.verify_token_at(token, now_epoch_ms())
    }

    pub fn verify_token_at(&self, token: &str, now_ms: u64) -> Option<String> {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            return None;
        }
        let candidate_sha256 = sha256_hex(trimmed.as_bytes());

        let _guard = self.lock.lock().ok()?;
        let mut devices = self.load_devices_unlocked();

        let mut matched_idx: Option<usize> = None;
        for (idx, dev) in devices.iter().enumerate() {
            if constant_time_eq(dev.token_sha256.as_bytes(), candidate_sha256.as_bytes()) {
                matched_idx = Some(idx);
            }
        }

        if let Some(idx) = matched_idx {
            let id = devices[idx].id.clone();
            if now_ms.saturating_sub(devices[idx].last_seen_at) >= 15_000 {
                devices[idx].last_seen_at = now_ms;
                let _ = self.save_devices_unlocked(&devices);
            }
            Some(id)
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallerIdentity {
    LocalOwner,
    PairedDevice { device_id: String },
}

pub fn is_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4 == Ipv4Addr::LOCALHOST,
        IpAddr::V6(v6) => {
            v6 == Ipv6Addr::LOCALHOST || v6.to_ipv4_mapped() == Some(Ipv4Addr::LOCALHOST)
        }
    }
}

pub fn is_loopback_host_header(raw_host: &str) -> bool {
    let trimmed = raw_host.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return false;
    }

    if let Some(after_open) = trimmed.strip_prefix('[') {
        let Some((ipv6_lit, rest)) = after_open.split_once(']') else {
            return false;
        };
        if ipv6_lit != "::1" {
            return false;
        }
        if rest.is_empty() {
            return true;
        }
        if let Some(port_str) = rest.strip_prefix(':') {
            return port_str.parse::<u16>().map(|p| p > 0).unwrap_or(false);
        }
        return false;
    }

    match trimmed.split_once(':') {
        None => matches!(trimmed.as_str(), "127.0.0.1" | "localhost"),
        Some((host_part, port_str)) => {
            matches!(host_part, "127.0.0.1" | "localhost")
                && port_str.parse::<u16>().map(|p| p > 0).unwrap_or(false)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OriginHeader<'a> {
    Missing,
    Single(&'a str),
    Invalid,
}

pub fn extract_single_host_header(headers: &HeaderMap) -> Option<&str> {
    let mut host_iter = headers.get_all(HOST).iter();
    let host_val = host_iter.next()?;
    if host_iter.next().is_some() {
        return None;
    }
    let host_str = host_val.to_str().ok()?.trim();
    if host_str.is_empty() {
        return None;
    }
    Some(host_str)
}

/// Extract the `Origin` header with strict single-header validation.
/// Multiple `Origin` headers, non-UTF8 values, empty values, or `"null"` return `OriginHeader::Invalid`.
pub fn extract_origin_header(headers: &HeaderMap) -> OriginHeader<'_> {
    let mut origins = headers.get_all(ORIGIN).iter();
    let Some(origin_val) = origins.next() else {
        return OriginHeader::Missing;
    };
    if origins.next().is_some() {
        return OriginHeader::Invalid;
    }
    let Ok(origin_str) = origin_val.to_str() else {
        return OriginHeader::Invalid;
    };
    let trimmed = origin_str.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("null")
        || HeaderValue::from_str(trimmed).is_err()
    {
        return OriginHeader::Invalid;
    }
    OriginHeader::Single(trimmed)
}

/// Returns `true` strictly for built-in Tauri WebView origins.
pub fn is_builtin_tauri_origin(origin: &str) -> bool {
    let trimmed = origin.trim();
    trimmed.eq_ignore_ascii_case("tauri://localhost")
        || trimmed.eq_ignore_ascii_case("http://tauri.localhost")
        || trimmed.eq_ignore_ascii_case("https://tauri.localhost")
}

fn normalize_http_authority(raw_auth: &str, scheme: &str) -> Option<String> {
    let trimmed = raw_auth.trim();
    if trimmed.is_empty()
        || trimmed.bytes().any(|b| {
            b.is_ascii_control()
                || b.is_ascii_whitespace()
                || matches!(b, b'/' | b'?' | b'#' | b'@' | b'\\')
        })
    {
        return None;
    }

    let lower = trimmed.to_ascii_lowercase();
    let (host, port) = if let Some(after_open) = lower.strip_prefix('[') {
        let (ipv6_lit, rest) = after_open.split_once(']')?;
        if ipv6_lit.is_empty()
            || !ipv6_lit
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || matches!(b, b':' | b'.'))
        {
            return None;
        }
        let port = if rest.is_empty() {
            None
        } else if let Some(port_str) = rest.strip_prefix(':') {
            let p = port_str.parse::<u16>().ok()?;
            if p == 0 {
                return None;
            }
            Some(p)
        } else {
            return None;
        };
        (format!("[{ipv6_lit}]"), port)
    } else {
        let (host_part, port) = match lower.split_once(':') {
            None => (lower.as_str(), None),
            Some((h, port_str)) => {
                let p = port_str.parse::<u16>().ok()?;
                if p == 0 {
                    return None;
                }
                (h, Some(p))
            }
        };
        if host_part.is_empty()
            || host_part.starts_with('.')
            || host_part.ends_with('.')
            || host_part.contains("..")
            || !host_part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        {
            return None;
        }
        (host_part.to_string(), port)
    };

    let effective_port = match (scheme, port) {
        ("http", Some(80)) | ("https", Some(443)) => None,
        (_, p) => p,
    };
    Some(match effective_port {
        Some(p) => format!("{host}:{p}"),
        None => host,
    })
}

fn parse_http_origin(raw: &str, allow_trailing_slash: bool) -> Option<(&'static str, String)> {
    let mut s = raw.trim();
    if allow_trailing_slash {
        s = s.trim_end_matches('/');
    }
    if s.is_empty()
        || s.eq_ignore_ascii_case("null")
        || s.bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return None;
    }
    let lower = s.to_ascii_lowercase();
    let (scheme, rest) = if let Some(r) = lower.strip_prefix("http://") {
        ("http", r)
    } else if let Some(r) = lower.strip_prefix("https://") {
        ("https", r)
    } else {
        return None;
    };
    let norm_auth = normalize_http_authority(rest, scheme)?;
    Some((scheme, norm_auth))
}

/// Returns `true` when `origin` is a syntactically valid `http(s)://<authority>` origin
/// without path, query, fragment, userinfo, or control characters.
pub fn is_valid_http_origin(origin: &str) -> bool {
    parse_http_origin(origin, false).is_some()
}

/// Returns `true` when `origin` matches the exact protocol (`http` — direct gateway listener
/// scheme) and validated `Host` authority (normalizing default port 80).
/// `https://` origins on the same port MUST NOT match the plain-HTTP direct gateway as same-origin.
pub fn is_same_origin_as_host(origin: &str, host: &str) -> bool {
    is_same_origin_with_scheme(origin, host, "http")
}

/// Returns `true` when `origin` matches both `expected_scheme` (`"http"` or `"https"`) and
/// the request's validated `Host` authority (normalizing default ports 80/443).
pub fn is_same_origin_with_scheme(origin: &str, host: &str, expected_scheme: &str) -> bool {
    let Some((scheme, origin_auth)) = parse_http_origin(origin, false) else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case(expected_scheme) {
        return false;
    }
    let Some(host_auth) = normalize_http_authority(host, scheme) else {
        return false;
    };
    origin_auth == host_auth
}

/// Returns `true` when `origin` matches a configured trusted frontend `public_origin`
/// (exact scheme and normalized authority match).
pub fn is_configured_origin(origin: &str, public_origin: Option<&str>) -> bool {
    let Some(pub_raw) = public_origin else {
        return false;
    };
    let Some((orig_scheme, orig_auth)) = parse_http_origin(origin, false) else {
        return false;
    };
    let Some((pub_scheme, pub_auth)) = parse_http_origin(pub_raw, true) else {
        return false;
    };
    orig_scheme == pub_scheme && orig_auth == pub_auth
}

/// Trusted origins eligible for local loopback `LocalOwner` elevation:
/// built-in Tauri WebView origins or exact HTTP same-origin matching the validated loopback `Host`.
pub fn is_trusted_local_origin(origin: &str, host: &str) -> bool {
    is_builtin_tauri_origin(origin) || is_same_origin_as_host(origin, host)
}

/// Strict Gateway Origin allowlist (used by CORS middleware and WebSocket upgrade checks):
/// 1) Built-in Tauri WebView origins (`tauri://localhost`, `http(s)://tauri.localhost`)
/// 2) Exact gateway self same-origin (`http://<Host>` matching the HTTP listener)
/// 3) Configured trusted frontend `public_origin`
pub fn is_allowed_origin(
    origin: &str,
    host: Option<&str>,
    public_origin: Option<&str>,
) -> bool {
    let trimmed = origin.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("null")
        || HeaderValue::from_str(trimmed).is_err()
    {
        return false;
    }
    if is_builtin_tauri_origin(trimmed) {
        return true;
    }
    if let Some(h) = host {
        if is_same_origin_as_host(trimmed, h) {
            return true;
        }
    }
    is_configured_origin(trimmed, public_origin)
}

/// Zero-trust `LocalOwner` check:
/// Returns `true` ONLY IF:
/// 1) `peer_ip` is loopback (`127.0.0.1` or `::1` or `::ffff:127.0.0.1`)
/// 2) NONE of `x-forwarded-for`, `forwarded`, `cf-connecting-ip`, `x-real-ip`, `via` headers exist
/// 3) Exactly one `Host` header exists and is `127.0.0.1`, `localhost`, or `[::1]` (with optional port)
/// 4) Either NO `Origin` header is present (local CLI / native client), OR a single valid `Origin`
///    header matches the trusted local allowlist (`tauri://localhost`, `http(s)://tauri.localhost`,
///    or exact HTTP same-origin `http://<Host>`). Any other `Origin` (including `"null"`, `https://`
///    same-port scheme mismatch, arbitrary web origins, or other localhost ports) is strictly rejected.
pub fn is_local_owner(peer_ip: IpAddr, headers: &HeaderMap) -> bool {
    if !is_loopback_ip(peer_ip) {
        return false;
    }
    for &proxy_hdr in PROXY_HEADERS {
        if headers.contains_key(proxy_hdr) {
            return false;
        }
    }
    let Some(host_str) = extract_single_host_header(headers) else {
        return false;
    };
    if !is_loopback_host_header(host_str) {
        return false;
    }
    match extract_origin_header(headers) {
        OriginHeader::Missing => true,
        OriginHeader::Single(origin) => is_trusted_local_origin(origin, host_str),
        OriginHeader::Invalid => false,
    }
}

pub fn extract_bearer_token(headers: &HeaderMap) -> Option<&str> {
    let auth_val = headers.get(axum::http::header::AUTHORIZATION)?.to_str().ok()?;
    let trimmed = auth_val.trim();
    if trimmed.len() <= 7 {
        return None;
    }
    let (scheme, rest) = trimmed.split_at(7);
    if scheme.eq_ignore_ascii_case("bearer ") {
        let tok = rest.trim();
        if !tok.is_empty() {
            return Some(tok);
        }
    }
    None
}

pub fn authenticate_request(
    peer_ip: IpAddr,
    headers: &HeaderMap,
    pairing: &PairingManager,
) -> Option<CallerIdentity> {
    if let Some(tok) = extract_bearer_token(headers) {
        if let Some(device_id) = pairing.verify_token(tok) {
            return Some(CallerIdentity::PairedDevice { device_id });
        }
        // An explicit invalid Bearer token is NEVER upgraded to LocalOwner!
        return None;
    }

    if is_local_owner(peer_ip, headers) {
        return Some(CallerIdentity::LocalOwner);
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn test_pairing_success_uri_and_revocation() {
        let tmp = tempfile::tempdir().unwrap();
        let store = GatewayStore::new(tmp.path().join("gw"));
        let mgr = PairingManager::new(store);

        let t0 = 1_700_000_000_000u64;
        let info = mgr
            .create_pair_code_at("http://100.90.1.2:7341", "My Mac", t0)
            .unwrap();
        assert_eq!(info.code.len(), 8);
        assert!(info.code.chars().all(|c| c.is_ascii_digit()));
        assert_eq!(info.expires_at_ms, t0 + 300_000);
        assert_eq!(
            info.uri,
            format!(
                "dudu://pair?url=http%3A%2F%2F100.90.1.2%3A7341&code={}&name=My%20Mac",
                info.code
            )
        );

        let paired = mgr
            .submit_pair_request_at(
                &PairRequest {
                    code: info.code.clone(),
                    device_name: Some("iPhone 16 Pro".to_string()),
                },
                "My Mac",
                t0 + 1_000,
            )
            .unwrap();
        assert_eq!(paired.token.len(), 64);
        assert_eq!(paired.host_name, "My Mac");
        assert_eq!(paired.version, env!("CARGO_PKG_VERSION"));

        // One-time code cannot be reused
        let reuse = mgr.submit_pair_request_at(
            &PairRequest {
                code: info.code,
                device_name: None,
            },
            "My Mac",
            t0 + 2_000,
        );
        assert!(reuse.is_err());

        // Token verifies in constant time
        assert_eq!(
            mgr.verify_token_at(&paired.token, t0 + 3_000),
            Some(paired.device_id.clone())
        );

        // Revocation invalidates token immediately
        assert_eq!(mgr.list_devices().len(), 1);
        assert!(mgr.revoke_device(&paired.device_id).unwrap());
        assert!(mgr.list_devices().is_empty());
        assert_eq!(mgr.verify_token_at(&paired.token, t0 + 4_000), None);
    }

    #[test]
    fn test_wrong_code_voiding_after_5_tries_and_global_lockout_after_10_tries() {
        let tmp = tempfile::tempdir().unwrap();
        let store = GatewayStore::new(tmp.path().join("gw"));
        let mgr = PairingManager::new(store);

        let t0 = 1_700_000_000_000u64;
        let info1 = mgr
            .create_pair_code_at("http://127.0.0.1:7341", "mac", t0)
            .unwrap();
        let wrong_code = if info1.code == "00000000" {
            "99999999"
        } else {
            "00000000"
        };

        // 4 wrong tries -> 401 invalid_code
        for i in 0..4 {
            let err = mgr
                .submit_pair_request_at(
                    &PairRequest {
                        code: wrong_code.to_string(),
                        device_name: None,
                    },
                    "mac",
                    t0 + i * 100,
                )
                .unwrap_err();
            assert_eq!(err.status, 401);
            assert_eq!(err.key, "invalid_code");
        }

        // 5th wrong try -> voids code!
        let err5 = mgr
            .submit_pair_request_at(
                &PairRequest {
                    code: wrong_code.to_string(),
                    device_name: None,
                },
                "mac",
                t0 + 500,
            )
            .unwrap_err();
        assert_eq!(err5.status, 401);
        assert_eq!(err5.key, "code_voided");

        // Submitting the originally valid code now fails because it was voided! (global failure #6)
        let void_check = mgr
            .submit_pair_request_at(
                &PairRequest {
                    code: info1.code,
                    device_name: None,
                },
                "mac",
                t0 + 600,
            )
            .unwrap_err();
        assert_eq!(void_check.status, 401);

        // Mint second code and trigger remaining 4 failures (total 10 in 15 min) -> 429 global lockout!
        let info2 = mgr
            .create_pair_code_at("http://127.0.0.1:7341", "mac", t0 + 1_000)
            .unwrap();
        let wrong2 = if info2.code == "11111111" {
            "22222222"
        } else {
            "11111111"
        };

        for i in 0..3 {
            let e = mgr
                .submit_pair_request_at(
                    &PairRequest {
                        code: wrong2.to_string(),
                        device_name: None,
                    },
                    "mac",
                    t0 + 1_100 + i * 100,
                )
                .unwrap_err();
            assert_eq!(e.status, 401);
        }

        // 10th global failure triggers 429 pairing_locked!
        let lock_err = mgr
            .submit_pair_request_at(
                &PairRequest {
                    code: wrong2.to_string(),
                    device_name: None,
                },
                "mac",
                t0 + 2_000,
            )
            .unwrap_err();
        assert_eq!(lock_err.status, 429);
        assert_eq!(lock_err.key, "pairing_locked");

        // Even creating a fresh code while locked still rejects with 429 during the 15-min window!
        let info3 = mgr
            .create_pair_code_at("http://127.0.0.1:7341", "mac", t0 + 3_000)
            .unwrap();
        let blocked_during_lock = mgr
            .submit_pair_request_at(
                &PairRequest {
                    code: info3.code.clone(),
                    device_name: None,
                },
                "mac",
                t0 + 60_000,
            )
            .unwrap_err();
        assert_eq!(blocked_during_lock.status, 429);

        // After 15 minutes pass, pairing unlocks and succeeds!
        let after_lock_ms = t0 + 2_000 + GLOBAL_LOCKOUT_MS + 1_000;
        let info4 = mgr
            .create_pair_code_at("http://127.0.0.1:7341", "mac", after_lock_ms)
            .unwrap();
        let ok = mgr
            .submit_pair_request_at(
                &PairRequest {
                    code: info4.code,
                    device_name: Some("iPad".to_string()),
                },
                "mac",
                after_lock_ms + 500,
            )
            .unwrap();
        assert!(!ok.token.is_empty());
    }

    #[test]
    fn test_zero_trust_local_owner_rules() {
        let lo_v4: IpAddr = "127.0.0.1".parse().unwrap();
        let lo_v6: IpAddr = "::1".parse().unwrap();
        let lan_ip: IpAddr = "192.168.1.20".parse().unwrap();

        let mut clean_headers = HeaderMap::new();
        clean_headers.insert(HOST, HeaderValue::from_static("127.0.0.1:7341"));
        assert!(is_local_owner(lo_v4, &clean_headers));

        let mut ipv6_headers = HeaderMap::new();
        ipv6_headers.insert(HOST, HeaderValue::from_static("[::1]:7341"));
        assert!(is_local_owner(lo_v6, &ipv6_headers));

        // Non-loopback peer IP rejected
        assert!(!is_local_owner(lan_ip, &clean_headers));

        // Any reverse-proxy header disqualifies LocalOwner even on 127.0.0.1!
        for &hdr in PROXY_HEADERS {
            let mut proxied = clean_headers.clone();
            proxied.insert(hdr, HeaderValue::from_static("203.0.113.5"));
            assert!(
                !is_local_owner(lo_v4, &proxied),
                "header {} must reject LocalOwner",
                hdr
            );
        }

        // Non-loopback Host header (DNS rebinding / tunnel domain) rejected
        let mut tunnel_host = HeaderMap::new();
        tunnel_host.insert(HOST, HeaderValue::from_static("my-mac.trycloudflare.com"));
        assert!(!is_local_owner(lo_v4, &tunnel_host));

        // Trusted Tauri & exact HTTP same-origin loopback Origins are accepted as LocalOwner
        for allowed in [
            "tauri://localhost",
            "TAURI://LOCALHOST",
            "http://tauri.localhost",
            "https://tauri.localhost",
            "http://127.0.0.1:7341",
        ] {
            let mut h = clean_headers.clone();
            h.insert(ORIGIN, HeaderValue::from_str(allowed).unwrap());
            assert!(
                is_local_owner(lo_v4, &h),
                "expected Origin {} to be accepted as LocalOwner",
                allowed
            );
        }

        let mut v6_same = ipv6_headers.clone();
        v6_same.insert(ORIGIN, HeaderValue::from_static("http://[::1]:7341"));
        assert!(is_local_owner(lo_v6, &v6_same));

        // Direct gateway is plain HTTP: `https://` on the same port MUST NOT be treated as same-origin LocalOwner
        let mut v6_https = ipv6_headers.clone();
        v6_https.insert(ORIGIN, HeaderValue::from_static("https://[::1]:7341"));
        assert!(!is_local_owner(lo_v6, &v6_https));

        // Untrusted, scheme-mismatched, null, mismatched-port, malformed, or duplicate Origins MUST reject LocalOwner
        for rejected in [
            "https://127.0.0.1:7341",
            "http://my_host.local:7341",
            "http://evil.example",
            "https://evil.example",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "http://localhost:7341",
            "http://127.0.0.1:7341/path",
            "http://evil.example@127.0.0.1:7341",
            "tauri://localhost.evil.example",
            "tauri://localhost:7341",
            "capacitor://localhost",
            "null",
            "NULL",
            "",
        ] {
            let mut h = clean_headers.clone();
            h.insert(ORIGIN, HeaderValue::from_str(rejected).unwrap());
            assert!(
                !is_local_owner(lo_v4, &h),
                "expected Origin {:?} to be rejected as LocalOwner",
                rejected
            );
        }

        // Duplicate Origin headers MUST reject LocalOwner even if first is tauri://localhost
        let mut dup_origin = clean_headers.clone();
        dup_origin.append(ORIGIN, HeaderValue::from_static("tauri://localhost"));
        dup_origin.append(ORIGIN, HeaderValue::from_static("http://evil.example"));
        assert!(!is_local_owner(lo_v4, &dup_origin));
    }

    #[test]
    fn test_strict_allowed_origin_matching() {
        let host = Some("127.0.0.1:7341");
        let pub_orig = Some("https://remote.example.com/");

        assert!(is_allowed_origin("tauri://localhost", host, pub_orig));
        assert!(is_allowed_origin("http://tauri.localhost", host, pub_orig));
        assert!(is_allowed_origin("https://tauri.localhost", host, pub_orig));
        assert!(is_allowed_origin("http://127.0.0.1:7341", host, pub_orig));
        assert!(is_allowed_origin("https://remote.example.com", host, pub_orig));
        assert!(is_allowed_origin("https://remote.example.com:443", host, pub_orig));
        assert!(is_allowed_origin("http://localhost:80", Some("localhost"), None));
        assert!(is_allowed_origin("http://localhost", Some("localhost:80"), None));
        // Underscore hostnames (e.g. `my_host.local`, matching `remote.ts`) are valid HTTP origins
        assert!(is_valid_http_origin("http://my_host.local:7341"));
        assert!(is_same_origin_as_host(
            "http://my_host.local:7341",
            "my_host.local:7341"
        ));
        assert!(is_allowed_origin(
            "http://my_host.local:7341",
            Some("my_host.local:7341"),
            None
        ));
        assert!(is_allowed_origin(
            "https://my_host.example.com",
            host,
            Some("https://my_host.example.com")
        ));
        assert!(!is_valid_http_origin("http://..bad.example:7341"));
        assert!(!is_valid_http_origin("http://.bad.example:7341"));
        assert!(!is_valid_http_origin("http://bad.example.:7341"));

        for disallowed in [
            "https://127.0.0.1:7341", // direct gateway is HTTP; https same-port is not same-origin
            "http://evil.example",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "http://remote.example.com", // scheme downgrade
            "https://remote.example.com:8443",
            "https://remote.example.com.evil.example",
            "https://remote.example.com/path",
            "capacitor://localhost",
            "null",
            "",
        ] {
            assert!(
                !is_allowed_origin(disallowed, host, pub_orig),
                "expected Origin {:?} to be disallowed",
                disallowed
            );
        }

        // Non-ASCII / malformed `public_origin` configs MUST NEVER panic on UTF-8 boundaries
        for bad_pub in [
            "中文测试非ASCII地址",
            "🚀https://remote.example.com",
            "ééééééé://example.com",
            "https://测试.example.com",
            "http://\u{200b}example.com",
            "***",
            "null",
            "",
        ] {
            assert!(
                !is_configured_origin("https://remote.example.com", Some(bad_pub)),
                "malformed public_origin {:?} must safely return false",
                bad_pub
            );
            assert!(
                !is_allowed_origin("https://remote.example.com", host, Some(bad_pub)),
                "malformed public_origin {:?} must safely return false in is_allowed_origin",
                bad_pub
            );
            assert!(
                !is_valid_http_origin(bad_pub),
                "malformed origin {:?} must safely return false in is_valid_http_origin",
                bad_pub
            );
        }
    }
}
