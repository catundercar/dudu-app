use std::collections::HashSet;
use std::io::Write;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::shell_env::{detect_home_dir, expand_tilde};

pub const DEFAULT_GATEWAY_PORT: u16 = 7341;
pub const DEFAULT_BIND_HOST: &str = "127.0.0.1";

pub fn default_bind_host() -> String {
    DEFAULT_BIND_HOST.to_string()
}

pub fn default_gateway_port() -> u16 {
    DEFAULT_GATEWAY_PORT
}

pub fn detect_host_name() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
        if rc == 0 {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            if let Ok(raw) = std::str::from_utf8(&buf[..end]) {
                let trimmed = raw.trim();
                let short = trimmed.strip_suffix(".local").unwrap_or(trimmed).trim();
                if !short.is_empty() {
                    return short.to_string();
                }
            }
        }
    }
    let mut host_cmd = Command::new("hostname");
    host_cmd.stdin(Stdio::null()).stderr(Stdio::null());
    crate::shell_env::hide_std_console_window(&mut host_cmd);
    if let Ok(out) = host_cmd.output() {
        if out.status.success() {
            let raw = String::from_utf8_lossy(&out.stdout);
            let trimmed = raw.trim();
            let short = trimmed.strip_suffix(".local").unwrap_or(trimmed).trim();
            if !short.is_empty() {
                return short.to_string();
            }
        }
    }
    "dudu-host".to_string()
}

pub fn detect_mdns_hostname() -> String {
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = Command::new("/usr/sbin/scutil")
            .args(["--get", "LocalHostName"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                let raw = String::from_utf8_lossy(&out.stdout);
                let trimmed = raw.trim().trim_end_matches(".local").trim();
                if !trimmed.is_empty() {
                    return format!("{}.local", trimmed);
                }
            }
        }
    }
    let base = detect_host_name();
    let clean: String = base
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    if clean.is_empty() {
        "dudu-host.local".to_string()
    } else {
        format!("{}.local", clean)
    }
}

pub fn normalize_optional_origin(raw: Option<String>) -> Option<String> {
    raw.and_then(|s| {
        let trimmed = s.trim().trim_end_matches('/').trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GatewayConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_bind_host", alias = "bind_host")]
    pub bind_host: String,
    #[serde(default = "default_gateway_port")]
    pub port: u16,
    #[serde(default, alias = "public_origin")]
    pub public_origin: Option<String>,
    #[serde(default = "detect_host_name", alias = "host_name")]
    pub host_name: String,
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            bind_host: default_bind_host(),
            port: default_gateway_port(),
            public_origin: None,
            host_name: detect_host_name(),
        }
    }
}

impl GatewayConfig {
    pub fn sanitized(mut self) -> Self {
        let host = self.bind_host.trim();
        self.bind_host = if host.is_empty() {
            default_bind_host()
        } else {
            host.to_string()
        };
        if self.port == 0 {
            self.port = DEFAULT_GATEWAY_PORT;
        }
        self.public_origin = normalize_optional_origin(self.public_origin);
        let name = self.host_name.trim();
        self.host_name = if name.is_empty() {
            detect_host_name()
        } else {
            name.to_string()
        };
        self
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayConfigPatch {
    pub enabled: Option<bool>,
    #[serde(alias = "bind_host")]
    pub bind_host: Option<String>,
    pub port: Option<u16>,
    #[serde(default, alias = "public_origin")]
    pub public_origin: Option<String>,
    #[serde(alias = "clear_public_origin")]
    pub clear_public_origin: Option<bool>,
    #[serde(alias = "host_name")]
    pub host_name: Option<String>,
}

impl GatewayConfigPatch {
    pub fn apply_to(self, base: &GatewayConfig) -> GatewayConfig {
        let mut next = base.clone();
        if let Some(en) = self.enabled {
            next.enabled = en;
        }
        if let Some(bh) = self.bind_host {
            next.bind_host = bh;
        }
        if let Some(p) = self.port {
            next.port = p;
        }
        if self.clear_public_origin == Some(true) {
            next.public_origin = None;
        } else if self.public_origin.is_some() {
            next.public_origin = normalize_optional_origin(self.public_origin);
        }
        if let Some(hn) = self.host_name {
            next.host_name = hn;
        }
        next.sanitized()
    }
}

/// Resolve gateway state directory:
/// 1) `$DUDU_GATEWAY_DIR` if set and non-empty
/// 2) `~/.local/share/dudu/gateway/`
/// NEVER inside `~/.dudu`!
pub fn resolve_gateway_dir() -> PathBuf {
    let home = detect_home_dir();
    if let Ok(custom) = std::env::var("DUDU_GATEWAY_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return expand_tilde(trimmed, &home);
        }
    }
    home.join(".local")
        .join("share")
        .join("dudu")
        .join("gateway")
}

#[derive(Debug, Clone)]
pub struct GatewayStore {
    dir: PathBuf,
}

impl GatewayStore {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    pub fn from_env() -> Self {
        Self::new(resolve_gateway_dir())
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn config_path(&self) -> PathBuf {
        self.dir.join("config.json")
    }

    pub fn devices_path(&self) -> PathBuf {
        self.dir.join("devices.json")
    }

    pub fn pairing_state_path(&self) -> PathBuf {
        self.dir.join("pairing-state.json")
    }

    pub fn push_config_path(&self) -> PathBuf {
        self.dir.join("push-config.json")
    }

    pub fn legacy_push_config_path(&self) -> PathBuf {
        self.dir.join("push.json")
    }

    pub fn effective_push_config_path(&self) -> PathBuf {
        let primary = self.push_config_path();
        if primary.is_file() {
            return primary;
        }
        let legacy = self.legacy_push_config_path();
        if legacy.is_file() {
            return legacy;
        }
        primary
    }

    pub fn push_seen_path(&self) -> PathBuf {
        self.dir.join("push-seen.json")
    }

    pub fn ensure_dir_0700(&self) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir)
            .map_err(|e| format!("failed creating gateway dir {}: {}", self.dir.display(), e))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let perms = std::fs::Permissions::from_mode(0o700);
            std::fs::set_permissions(&self.dir, perms).map_err(|e| {
                format!(
                    "failed setting 0700 on gateway dir {}: {}",
                    self.dir.display(),
                    e
                )
            })?;
        }
        Ok(())
    }

    pub fn write_json_0600<T: Serialize>(&self, target: &Path, value: &T) -> Result<(), String> {
        self.ensure_dir_0700()?;
        if let Some(parent) = target.parent() {
            if parent != self.dir {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("failed creating {}: {}", parent.display(), e))?;
            }
        }

        let serialized =
            serde_json::to_vec_pretty(value).map_err(|e| format!("JSON serialize error: {}", e))?;

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let file_name = target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("state.json");
        let tmp_path = target.with_file_name(format!(
            ".{}.{}.{}.tmp",
            file_name,
            std::process::id(),
            nanos
        ));

        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&tmp_path)
                .map_err(|e| format!("failed opening temp file {}: {}", tmp_path.display(), e))?;
            f.write_all(&serialized)
                .map_err(|e| format!("failed writing {}: {}", tmp_path.display(), e))?;
            f.sync_all()
                .map_err(|e| format!("failed syncing {}: {}", tmp_path.display(), e))?;
            drop(f);
            let _ = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600));
        }

        #[cfg(not(unix))]
        {
            std::fs::write(&tmp_path, &serialized)
                .map_err(|e| format!("failed writing {}: {}", tmp_path.display(), e))?;
        }

        std::fs::rename(&tmp_path, target).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            format!("failed renaming to {}: {}", target.display(), e)
        })
    }

    pub fn read_json_opt<T: DeserializeOwned>(&self, target: &Path) -> Option<T> {
        let bytes = std::fs::read(target).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    pub fn load_config(&self) -> GatewayConfig {
        self.read_json_opt::<GatewayConfig>(&self.config_path())
            .unwrap_or_default()
            .sanitized()
    }

    pub fn save_config(&self, config: &GatewayConfig) -> Result<GatewayConfig, String> {
        let clean = config.clone().sanitized();
        self.write_json_0600(&self.config_path(), &clean)?;
        Ok(clean)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkAddressInfo {
    pub name: String,
    pub ip: String,
    pub kind: String, // "tailscale" | "lan" | "loopback" | "other"
    pub url: String,
}

pub fn classify_interface_ipv4(iface_name: &str, ip: Ipv4Addr) -> Option<&'static str> {
    if ip.is_unspecified() || ip.is_broadcast() || ip.is_link_local() || ip.is_multicast() {
        return None;
    }
    if ip.is_loopback() {
        return Some("loopback");
    }

    let octets = ip.octets();
    let is_cgnat_tailscale = octets[0] == 100 && (64..=127).contains(&octets[1]);
    let lower_iface = iface_name.to_ascii_lowercase();
    if is_cgnat_tailscale
        || lower_iface.starts_with("tailscale")
        || lower_iface.starts_with("utun")
    {
        return Some("tailscale");
    }

    let is_rfc1918 = octets[0] == 10
        || (octets[0] == 172 && (16..=31).contains(&octets[1]))
        || (octets[0] == 192 && octets[1] == 168);
    if is_rfc1918 {
        return Some("lan");
    }

    Some("other")
}

fn kind_priority(kind: &str) -> u8 {
    match kind {
        "tailscale" => 0,
        "lan" => 1,
        "other" => 2,
        "loopback" => 3,
        _ => 4,
    }
}

fn iface_priority(name: &str) -> u8 {
    let low = name.to_ascii_lowercase();
    if low.starts_with("en") || low.starts_with("eth") || low.starts_with("wl") {
        0
    } else if low.starts_with("bridge")
        || low.starts_with("vmenet")
        || low.starts_with("docker")
        || low.starts_with("virbr")
    {
        2
    } else {
        1
    }
}

fn finalize_addresses(mut items: Vec<NetworkAddressInfo>) -> Vec<NetworkAddressInfo> {
    items.sort_by(|a, b| {
        kind_priority(&a.kind)
            .cmp(&kind_priority(&b.kind))
            .then_with(|| iface_priority(&a.name).cmp(&iface_priority(&b.name)))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.ip.cmp(&b.ip))
    });
    let mut seen_ips = HashSet::new();
    items.retain(|item| seen_ips.insert(item.ip.clone()));
    items
}

/// Parse macOS/BSD `ifconfig` output into `NetworkAddressInfo` entries.
pub fn parse_ifconfig_output(raw: &str, port: u16) -> Vec<NetworkAddressInfo> {
    let mut current_iface: Option<String> = None;
    let mut items = Vec::new();

    for line in raw.lines() {
        if !line.starts_with('\t') && !line.starts_with(' ') {
            if let Some((iface, _rest)) = line.split_once(':') {
                let name = iface.trim();
                if !name.is_empty() {
                    current_iface = Some(name.to_string());
                }
            }
            continue;
        }

        let Some(ref iface) = current_iface else {
            continue;
        };

        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("inet ") {
            let addr_token = rest
                .split_whitespace()
                .next()
                .unwrap_or("")
                .split('/')
                .next()
                .unwrap_or("");
            if let Ok(ip) = addr_token.parse::<Ipv4Addr>() {
                if let Some(kind) = classify_interface_ipv4(iface, ip) {
                    let ip_str = ip.to_string();
                    items.push(NetworkAddressInfo {
                        name: iface.clone(),
                        url: format!("http://{}:{}", ip_str, port),
                        ip: ip_str,
                        kind: kind.to_string(),
                    });
                }
            }
        }
    }

    finalize_addresses(items)
}

/// Parse Linux `ip addr` (both `ip -o -4 addr` and standard `ip addr`) output.
pub fn parse_ip_addr_output(raw: &str, port: u16) -> Vec<NetworkAddressInfo> {
    let mut current_iface: Option<String> = None;
    let mut items = Vec::new();

    for line in raw.lines() {
        // One-line format: `2: eth0    inet 192.168.1.42/24 brd ...`
        if !line.starts_with(' ') && !line.starts_with('\t') {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() >= 4 && parts[0].ends_with(':') && parts.contains(&"inet") {
                let iface = parts[1].trim_end_matches(':').split('@').next().unwrap_or(parts[1]);
                if let Some(inet_idx) = parts.iter().position(|&p| p == "inet") {
                    if let Some(cidr) = parts.get(inet_idx + 1) {
                        let ip_part = cidr.split('/').next().unwrap_or("");
                        if let Ok(ip) = ip_part.parse::<Ipv4Addr>() {
                            if let Some(kind) = classify_interface_ipv4(iface, ip) {
                                let ip_str = ip.to_string();
                                items.push(NetworkAddressInfo {
                                    name: iface.to_string(),
                                    url: format!("http://{}:{}", ip_str, port),
                                    ip: ip_str,
                                    kind: kind.to_string(),
                                });
                            }
                        }
                    }
                }
                continue;
            }

            // Multi-line header: `2: enp0s3: <BROADCAST,MULTICAST,UP,LOWER_UP> ...`
            let mut colon_iter = line.split(':');
            let _idx = colon_iter.next();
            if let Some(name_part) = colon_iter.next() {
                let clean = name_part.trim().split('@').next().unwrap_or("").trim();
                if !clean.is_empty() {
                    current_iface = Some(clean.to_string());
                }
            }
            continue;
        }

        let Some(ref iface) = current_iface else {
            continue;
        };
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("inet ") {
            let cidr = rest.split_whitespace().next().unwrap_or("");
            let ip_part = cidr.split('/').next().unwrap_or("");
            if let Ok(ip) = ip_part.parse::<Ipv4Addr>() {
                if let Some(kind) = classify_interface_ipv4(iface, ip) {
                    let ip_str = ip.to_string();
                    items.push(NetworkAddressInfo {
                        name: iface.clone(),
                        url: format!("http://{}:{}", ip_str, port),
                        ip: ip_str,
                        kind: kind.to_string(),
                    });
                }
            }
        }
    }

    finalize_addresses(items)
}

/// Parse Windows `ipconfig` output (English and Chinese locales) into `NetworkAddressInfo` entries.
pub fn parse_ipconfig_output(raw: &str, port: u16) -> Vec<NetworkAddressInfo> {
    let mut current_iface: Option<String> = None;
    let mut items = Vec::new();

    for line in raw.lines() {
        let trimmed_end = line.trim_end();
        if trimmed_end.is_empty() {
            continue;
        }
        if !line.starts_with(' ') && !line.starts_with('\t') {
            if let Some(header) = trimmed_end.strip_suffix(':') {
                let clean = header.trim();
                if !clean.is_empty() {
                    current_iface = Some(clean.to_string());
                }
            }
            continue;
        }

        let Some(ref iface) = current_iface else {
            continue;
        };
        let trimmed = trimmed_end.trim();
        let Some((key, val)) = trimmed.split_once(':') else {
            continue;
        };
        if !key.contains("IPv4") {
            continue;
        }
        let ip_raw = val
            .trim()
            .split('(')
            .next()
            .unwrap_or("")
            .trim();
        if let Ok(ip) = ip_raw.parse::<Ipv4Addr>() {
            if let Some(kind) = classify_interface_ipv4(iface, ip) {
                let ip_str = ip.to_string();
                items.push(NetworkAddressInfo {
                    name: iface.clone(),
                    url: format!("http://{}:{}", ip_str, port),
                    ip: ip_str,
                    kind: kind.to_string(),
                });
            }
        }
    }

    finalize_addresses(items)
}

pub fn discover_network_addresses(port: u16) -> Vec<NetworkAddressInfo> {
    let eff_port = if port == 0 { DEFAULT_GATEWAY_PORT } else { port };

    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("ipconfig");
        cmd.stdin(Stdio::null()).stderr(Stdio::null());
        crate::shell_env::hide_std_console_window(&mut cmd);
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                let parsed = parse_ipconfig_output(&text, eff_port);
                if !parsed.is_empty() {
                    return parsed;
                }
            }
        }
    }

    for bin in ["/sbin/ifconfig", "ifconfig"] {
        if let Ok(out) = Command::new(bin)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                let parsed = parse_ifconfig_output(&text, eff_port);
                if !parsed.is_empty() {
                    return parsed;
                }
            }
        }
    }

    for bin in ["/sbin/ip", "/usr/sbin/ip", "ip"] {
        if let Ok(out) = Command::new(bin)
            .args(["-4", "addr", "show"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                let parsed = parse_ip_addr_output(&text, eff_port);
                if !parsed.is_empty() {
                    return parsed;
                }
            }
        }
    }

    vec![NetworkAddressInfo {
        name: "lo0".to_string(),
        ip: "127.0.0.1".to_string(),
        kind: "loopback".to_string(),
        url: format!("http://127.0.0.1:{}", eff_port),
    }]
}

pub fn is_loopback_bind_host(bind_host: &str) -> bool {
    matches!(
        bind_host.trim().to_ascii_lowercase().as_str(),
        "" | "127.0.0.1" | "localhost" | "::1" | "[::1]"
    )
}

pub fn is_pair_config_phone_reachable(config: &GatewayConfig) -> bool {
    if config
        .public_origin
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        return true;
    }
    !is_loopback_bind_host(&config.bind_host)
}

fn is_loopback_url(url: &str) -> bool {
    let trimmed = url.trim().to_ascii_lowercase();
    let without_scheme = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .unwrap_or(&trimmed);
    let authority = without_scheme.split('/').next().unwrap_or("");
    let host = if let Some(rest) = authority.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    matches!(host, "" | "127.0.0.1" | "localhost" | "::1")
}

/// Resolve primary and optional fallback pairing URLs for a gateway config.
/// Refuses to generate an unreachable loopback (`127.0.0.1`) pairing URL unless the caller
/// explicitly passed `custom_base_url` or configured a `public_origin` (reverse proxy / tunnel).
pub fn resolve_pair_urls(
    config: &GatewayConfig,
    addresses: &[NetworkAddressInfo],
    custom_base_url: Option<&str>,
) -> Result<(String, Option<String>), String> {
    if let Some(custom) = custom_base_url.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok((custom.to_string(), None));
    }

    if !is_pair_config_phone_reachable(config) {
        return Err(format!(
            "Gateway is bound to loopback ({}) with no Public Origin URL, so a phone cannot connect. \
             Choose a Tailscale or LAN bind address (or set a Public Origin URL / pass --url) before generating a pairing code.",
            config.bind_host.trim()
        ));
    }

    let base_url = preferred_pair_base_url(config, addresses);
    if is_loopback_url(&base_url) {
        return Err(
            "No reachable Tailscale or LAN network address was detected for pairing. \
             Connect to a network, set a Public Origin URL, or pass --url explicitly."
                .to_string(),
        );
    }

    let alt_url = fallback_pair_base_url(config, addresses, &base_url);
    Ok((base_url, alt_url))
}

pub fn preferred_pair_base_url(config: &GatewayConfig, addresses: &[NetworkAddressInfo]) -> String {
    if let Some(ref origin) = config.public_origin {
        let trimmed = origin.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }

    let bh = config.bind_host.trim();
    if bh == "0.0.0.0" || bh == "::" || bh == "[::]" {
        if let Some(ts) = addresses.iter().find(|a| a.kind == "tailscale") {
            return ts.url.clone();
        }
        if let Some(lan) = addresses.iter().find(|a| a.kind == "lan") {
            return lan.url.clone();
        }
        return format!("http://127.0.0.1:{}", config.port);
    }

    if bh != "127.0.0.1" && bh != "localhost" && bh != "::1" && bh != "[::1]" {
        if bh.contains(':') && !bh.starts_with('[') {
            return format!("http://[{}]:{}", bh, config.port);
        }
        return format!("http://{}:{}", bh, config.port);
    }

    format!("http://127.0.0.1:{}", config.port)
}

pub fn fallback_pair_base_url(
    config: &GatewayConfig,
    addresses: &[NetworkAddressInfo],
    primary_url: &str,
) -> Option<String> {
    let bh = config.bind_host.trim();
    if bh != "0.0.0.0" && bh != "::" && bh != "[::]" {
        return None;
    }
    let clean_primary = primary_url.trim().trim_end_matches('/');
    for kind in ["lan", "tailscale"] {
        if let Some(cand) = addresses
            .iter()
            .find(|a| a.kind == kind && a.url.trim_end_matches('/') != clean_primary)
        {
            return Some(cand.url.clone());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_gateway_store_permissions_and_roundtrip() {
        let tmp = tempfile::tempdir().unwrap();
        let gw_dir = tmp.path().join("gateway");
        let store = GatewayStore::new(gw_dir.clone());

        let cfg = GatewayConfig {
            enabled: true,
            bind_host: "0.0.0.0".to_string(),
            port: 7341,
            public_origin: Some("https://mac.tailnet.ts.net/".to_string()),
            host_name: "studio-mac".to_string(),
        };
        let saved = store.save_config(&cfg).unwrap();
        assert_eq!(
            saved.public_origin.as_deref(),
            Some("https://mac.tailnet.ts.net")
        );
        assert_eq!(store.load_config(), saved);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = std::fs::metadata(&gw_dir).unwrap().permissions().mode() & 0o777;
            let file_mode = std::fs::metadata(store.config_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }
    }

    #[test]
    fn test_ifconfig_and_ip_addr_classification() {
        let sample_ifconfig = "\
lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
\tinet 127.0.0.1 netmask 0xff000000
en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet 169.254.12.9 netmask 0xffff0000 broadcast 169.254.255.255
\tinet 192.168.1.44 netmask 0xffffff00 broadcast 192.168.1.255
utun4: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1280
\tinet 100.101.202.55 --> 100.101.202.55 netmask 0xffffffff
";
        let addrs = parse_ifconfig_output(sample_ifconfig, 7341);
        assert_eq!(addrs.len(), 3);
        assert_eq!(addrs[0].kind, "tailscale");
        assert_eq!(addrs[0].ip, "100.101.202.55");
        assert_eq!(addrs[0].url, "http://100.101.202.55:7341");
        assert_eq!(addrs[1].kind, "lan");
        assert_eq!(addrs[1].ip, "192.168.1.44");
        assert_eq!(addrs[2].kind, "loopback");
        assert_eq!(addrs[2].ip, "127.0.0.1");

        let sample_ip = "\
1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536
    inet 127.0.0.1/8 scope host lo
2: eth0@if3: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500
    inet 172.20.10.5/20 brd 172.20.15.255 scope global eth0
3: tailscale0: <POINTOPOINT,MULTICAST,NOARP,UP,LOWER_UP> mtu 1280
    inet 100.75.12.8/32 scope global tailscale0
";
        let linux_addrs = parse_ip_addr_output(sample_ip, 8080);
        assert_eq!(linux_addrs[0].kind, "tailscale");
        assert_eq!(linux_addrs[0].ip, "100.75.12.8");
        assert_eq!(linux_addrs[1].kind, "lan");
        assert_eq!(linux_addrs[1].ip, "172.20.10.5");

        let cfg = GatewayConfig {
            enabled: true,
            bind_host: "0.0.0.0".to_string(),
            port: 7341,
            public_origin: None,
            host_name: "mac".to_string(),
        };
        assert_eq!(
            preferred_pair_base_url(&cfg, &addrs),
            "http://100.101.202.55:7341"
        );
    }

    #[test]
    fn test_parse_ipconfig_output_en_and_zh() {
        let sample_win = "\r
Windows IP Configuration\r
\r
Ethernet adapter Tailscale:\r
   Connection-specific DNS Suffix  . :\r
   IPv4 Address. . . . . . . . . . . : 100.88.12.4(Preferred)\r
   Subnet Mask . . . . . . . . . . . : 255.255.255.255\r
\r
无线局域网适配器 WLAN:\r
   IPv4 地址 . . . . . . . . . . . . : 192.168.1.188(首选)\r
   默认网关. . . . . . . . . . . . . : 192.168.1.1\r
";
        let addrs = parse_ipconfig_output(sample_win, 7341);
        assert_eq!(addrs.len(), 2);
        assert_eq!(addrs[0].kind, "tailscale");
        assert_eq!(addrs[0].ip, "100.88.12.4");
        assert_eq!(addrs[1].kind, "lan");
        assert_eq!(addrs[1].ip, "192.168.1.188");
    }

    #[test]
    fn test_resolve_pair_urls_rejects_unreachable_loopback_and_allows_reachable_configs() {
        let loopback_only = vec![NetworkAddressInfo {
            name: "lo0".to_string(),
            ip: "127.0.0.1".to_string(),
            kind: "loopback".to_string(),
            url: "http://127.0.0.1:7341".to_string(),
        }];
        let lan_and_ts = vec![
            NetworkAddressInfo {
                name: "utun4".to_string(),
                ip: "100.64.10.2".to_string(),
                kind: "tailscale".to_string(),
                url: "http://100.64.10.2:7341".to_string(),
            },
            NetworkAddressInfo {
                name: "en0".to_string(),
                ip: "192.168.1.20".to_string(),
                kind: "lan".to_string(),
                url: "http://192.168.1.20:7341".to_string(),
            },
        ];

        // Default 127.0.0.1 without public_origin -> rejected
        let default_cfg = GatewayConfig::default();
        let err = resolve_pair_urls(&default_cfg, &lan_and_ts, None).unwrap_err();
        assert!(err.contains("127.0.0.1"));
        assert!(!is_pair_config_phone_reachable(&default_cfg));

        // 127.0.0.1 WITH public_origin (e.g. Cloudflare Tunnel) -> allowed
        let tunnel_cfg = GatewayConfig {
            public_origin: Some("https://dudu.example.com".to_string()),
            ..GatewayConfig::default()
        };
        assert!(is_pair_config_phone_reachable(&tunnel_cfg));
        assert_eq!(
            resolve_pair_urls(&tunnel_cfg, &loopback_only, None).unwrap(),
            ("https://dudu.example.com".to_string(), None)
        );

        // Explicit custom_base_url override -> allowed even when bound to 127.0.0.1
        assert_eq!(
            resolve_pair_urls(&default_cfg, &loopback_only, Some("http://127.0.0.1:7341")).unwrap(),
            ("http://127.0.0.1:7341".to_string(), None)
        );

        // Specific LAN bind -> allowed
        let lan_cfg = GatewayConfig {
            bind_host: "192.168.1.20".to_string(),
            ..GatewayConfig::default()
        };
        assert_eq!(
            resolve_pair_urls(&lan_cfg, &lan_and_ts, None).unwrap(),
            ("http://192.168.1.20:7341".to_string(), None)
        );

        // Wildcard 0.0.0.0 with interfaces -> primary tailscale + fallback LAN
        let all_cfg = GatewayConfig {
            bind_host: "0.0.0.0".to_string(),
            ..GatewayConfig::default()
        };
        assert_eq!(
            resolve_pair_urls(&all_cfg, &lan_and_ts, None).unwrap(),
            (
                "http://100.64.10.2:7341".to_string(),
                Some("http://192.168.1.20:7341".to_string())
            )
        );

        // Wildcard 0.0.0.0 with NO non-loopback interfaces -> rejected instead of emitting 127.0.0.1
        let offline_err = resolve_pair_urls(&all_cfg, &loopback_only, None).unwrap_err();
        assert!(offline_err.contains("No reachable Tailscale or LAN"));
    }
}
