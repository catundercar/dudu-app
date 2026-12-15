pub mod activity;
pub mod config;
pub mod pairing;
pub mod push;
pub mod qr;
pub mod routes;
pub mod snapshot_cache;
pub mod ws;

use std::net::SocketAddr;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Mutex};

use crate::event_bus::spawn_bg;
use crate::gateway::config::{
    discover_network_addresses, preferred_pair_base_url, GatewayConfig, GatewayConfigPatch,
    GatewayStore, NetworkAddressInfo,
};
use crate::gateway::pairing::{PairCodeInfo, PairedDeviceInfo, PairingManager};
use crate::gateway::push::{
    DesktopFocusTracker, PushConfig, PushConfigUpdate, PushEngine, SecretFieldUpdate,
    TestPushResult,
};
use crate::gateway::routes::{build_gateway_router, GatewayHttpState};
use crate::host_core::HostCore;
use crate::AppState;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum GatewayRuntimeMode {
    #[default]
    Stopped,
    Embedded,
    External,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayStatusPayload {
    pub running: bool,
    #[serde(default)]
    pub daemon_mode: GatewayRuntimeMode,
    pub listen_addr: Option<String>,
    pub last_error: Option<String>,
    pub config: GatewayConfig,
    pub push_config: PushConfig,
    pub devices: Vec<PairedDeviceInfo>,
    pub addresses: Vec<NetworkAddressInfo>,
    pub recommended_url: String,
}

struct RunningServer {
    listen_addr: SocketAddr,
    bind_host: String,
    port: u16,
    http_state: Arc<GatewayHttpState>,
    stop_tx: oneshot::Sender<()>,
}

pub struct GatewayManager {
    core: Arc<HostCore>,
    store: GatewayStore,
    pairing: Arc<PairingManager>,
    push: Arc<PushEngine>,
    server: Mutex<Option<RunningServer>>,
    last_error: Mutex<Option<String>>,
    probe_external_daemon: bool,
}

#[derive(Debug, Clone)]
struct ExternalDaemonProbe {
    listen_addr: String,
    bind_host: Option<String>,
    port: u16,
    host_name: Option<String>,
}

fn format_host_port(host: &str, port: u16) -> String {
    let trimmed = host.trim();
    if trimmed.contains(':') && !trimmed.starts_with('[') {
        format!("[{}]:{}", trimmed, port)
    } else {
        format!("{}:{}", trimmed, port)
    }
}

fn build_local_probe_hosts(bind_host: &str) -> Vec<String> {
    let bh = bind_host.trim();
    let primary = if bh.is_empty() || bh == "0.0.0.0" {
        "127.0.0.1".to_string()
    } else if bh == "::" || bh == "[::]" {
        "[::1]".to_string()
    } else if bh.contains(':') && !bh.starts_with('[') {
        format!("[{}]", bh)
    } else {
        bh.to_string()
    };
    let mut hosts = vec![primary.clone()];
    if primary != "127.0.0.1" {
        hosts.push("127.0.0.1".to_string());
    }
    hosts
}

fn is_wildcard_bind_host(bind_host: &str) -> bool {
    matches!(bind_host.trim(), "" | "0.0.0.0" | "::" | "[::]")
}

fn shared_local_probe_client() -> Option<&'static reqwest::Client> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .no_proxy()
                .connect_timeout(Duration::from_millis(250))
                .timeout(Duration::from_millis(400))
                .pool_idle_timeout(Duration::from_secs(30))
                .build()
                .ok()
        })
        .as_ref()
}

async fn probe_external_local_daemon(config: &GatewayConfig) -> Option<ExternalDaemonProbe> {
    let port = if config.port == 0 {
        crate::gateway::config::DEFAULT_GATEWAY_PORT
    } else {
        config.port
    };
    let client = shared_local_probe_client()?;

    for host in build_local_probe_hosts(&config.bind_host) {
        let url = format!("http://{}:{}/api/v1/health", host, port);
        let Ok(resp) = client.get(&url).send().await else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(val) = resp.json::<Value>().await else {
            continue;
        };
        let ok = val.get("ok").and_then(|v| v.as_bool()) == Some(true);
        let is_gateway = val.get("service").and_then(|v| v.as_str()) == Some("dudu-gateway");
        if !ok || !is_gateway {
            continue;
        }

        let live_port = val
            .get("port")
            .and_then(|v| v.as_u64())
            .filter(|&p| (1..=65535).contains(&p))
            .map(|p| p as u16)
            .unwrap_or(port);
        let live_bind_host = val
            .get("bindHost")
            .or_else(|| val.get("bind_host"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let live_host_name = val
            .get("hostName")
            .or_else(|| val.get("host_name"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let display_host = live_bind_host
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                let bh = config.bind_host.trim();
                if bh.is_empty() {
                    "127.0.0.1"
                } else {
                    bh
                }
            });
        let listen_addr = val
            .get("listenAddr")
            .or_else(|| val.get("listen_addr"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format_host_port(display_host, live_port));

        return Some(ExternalDaemonProbe {
            listen_addr,
            bind_host: live_bind_host,
            port: live_port,
            host_name: live_host_name,
        });
    }

    None
}

impl GatewayManager {
    pub fn new(core: Arc<HostCore>, store: GatewayStore, focus: Arc<DesktopFocusTracker>) -> Self {
        let pairing = Arc::new(PairingManager::new(store.clone()));
        let push = Arc::new(PushEngine::new(store.clone(), focus));
        Self {
            core,
            store,
            pairing,
            push,
            server: Mutex::new(None),
            last_error: Mutex::new(None),
            probe_external_daemon: false,
        }
    }

    pub fn with_external_daemon_probe(mut self, enabled: bool) -> Self {
        self.probe_external_daemon = enabled;
        self
    }

    pub fn from_env(core: Arc<HostCore>, focus: Arc<DesktopFocusTracker>) -> Self {
        Self::new(core, GatewayStore::from_env(), focus).with_external_daemon_probe(true)
    }

    pub fn store(&self) -> &GatewayStore {
        &self.store
    }

    pub fn pairing_manager(&self) -> &Arc<PairingManager> {
        &self.pairing
    }

    pub fn push_engine(&self) -> &Arc<PushEngine> {
        &self.push
    }

    pub async fn start_with_config(&self, config: &GatewayConfig) -> Result<SocketAddr, String> {
        let mut guard = self.server.lock().await;

        if let Some(ref existing) = *guard {
            if existing.bind_host == config.bind_host && existing.port == config.port {
                existing.http_state.update_config(config.clone());
                *self.last_error.lock().await = None;
                return Ok(existing.listen_addr);
            }
        }

        if let Some(old) = guard.take() {
            let _ = old.stop_tx.send(());
        }

        let bind_spec = if config.bind_host.contains(':') && !config.bind_host.starts_with('[') {
            format!("[{}]:{}", config.bind_host, config.port)
        } else {
            format!("{}:{}", config.bind_host, config.port)
        };

        let listener = match TcpListener::bind(&bind_spec).await {
            Ok(l) => l,
            Err(e) => {
                let msg = format!("failed to bind {}: {}", bind_spec, e);
                *self.last_error.lock().await = Some(msg.clone());
                return Err(msg);
            }
        };

        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("failed reading bound local_addr: {}", e))?;

        let http_state =
            GatewayHttpState::new(self.core.clone(), self.pairing.clone(), config.clone());
        routes::spawn_snapshot_warmer(&http_state);
        let router = build_gateway_router(http_state.clone());
        let (stop_tx, stop_rx) = oneshot::channel::<()>();

        let advertise_mdns = !matches!(
            config.bind_host.trim().to_ascii_lowercase().as_str(),
            "127.0.0.1" | "::1" | "[::1]" | "localhost"
        );
        let mdns_service_name = config.host_name.clone();
        let mdns_port = local_addr.port();

        spawn_bg(async move {
            #[cfg(target_os = "macos")]
            let _mdns_guard = if advertise_mdns && std::path::Path::new("/usr/bin/dns-sd").is_file() {
                let mdns_host = crate::gateway::config::detect_mdns_hostname();
                tokio::process::Command::new("/usr/bin/dns-sd")
                    .args([
                        "-R",
                        &mdns_service_name,
                        "_dudu._tcp",
                        "local",
                        &mdns_port.to_string(),
                        "service=dudu-gateway",
                        &format!("version={}", env!("CARGO_PKG_VERSION")),
                        &format!("host={}", mdns_host),
                    ])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .kill_on_drop(true)
                    .spawn()
                    .ok()
            } else {
                None
            };

            let svc = router.into_make_service_with_connect_info::<SocketAddr>();
            let _ = axum::serve(listener, svc)
                .with_graceful_shutdown(async move {
                    let _ = stop_rx.await;
                })
                .await;
        });

        *guard = Some(RunningServer {
            listen_addr: local_addr,
            bind_host: config.bind_host.clone(),
            port: config.port,
            http_state,
            stop_tx,
        });
        *self.last_error.lock().await = None;

        Ok(local_addr)
    }

    /// Tests: forget cached snapshots, as a write through the gateway would.
    #[cfg(test)]
    pub(crate) async fn drop_cached_snapshots(&self) {
        if let Some(running) = self.server.lock().await.as_ref() {
            running.http_state.snapshots.after_write();
        }
    }

    pub async fn stop(&self) {
        let mut guard = self.server.lock().await;
        if let Some(running) = guard.take() {
            let _ = running.stop_tx.send(());
        }
    }

    pub async fn auto_start_if_enabled(&self) {
        let cfg = self.store.load_config();
        if cfg.enabled {
            let _ = self.start_with_config(&cfg).await;
        }
    }

    async fn probe_runtime(&self) -> (bool, GatewayRuntimeMode, Option<String>, Option<String>, GatewayConfig, Vec<PairedDeviceInfo>) {
        let mut config = self.store.load_config();
        let devices = self.pairing.list_devices();

        let guard = self.server.lock().await;
        let (mut running, mut daemon_mode, mut listen_addr) = match *guard {
            Some(ref srv) => (
                true,
                GatewayRuntimeMode::Embedded,
                Some(srv.listen_addr.to_string()),
            ),
            None => (false, GatewayRuntimeMode::Stopped, None),
        };
        drop(guard);

        let mut last_error = self.last_error.lock().await.clone();

        if !running && self.probe_external_daemon {
            if let Some(ext) = probe_external_local_daemon(&config).await {
                running = true;
                daemon_mode = GatewayRuntimeMode::External;
                listen_addr = Some(ext.listen_addr);
                last_error = None;
                config.port = ext.port;
                if let Some(bh) = ext.bind_host {
                    config.bind_host = bh;
                }
                if config.host_name.trim().is_empty() {
                    if let Some(hn) = ext.host_name {
                        config.host_name = hn;
                    }
                }
            }
        }

        (running, daemon_mode, listen_addr, last_error, config, devices)
    }

    pub async fn status(&self) -> GatewayStatusPayload {
        let push_config = self.push.load_config().masked();
        let (running, daemon_mode, listen_addr, last_error, config, devices) =
            self.probe_runtime().await;

        let port = config.port;
        let addresses = tokio::task::spawn_blocking(move || discover_network_addresses(port))
            .await
            .unwrap_or_default();
        let recommended_url = preferred_pair_base_url(&config, &addresses);

        GatewayStatusPayload {
            running,
            daemon_mode,
            listen_addr,
            last_error,
            config,
            push_config,
            devices,
            addresses,
            recommended_url,
        }
    }

    /// Lightweight status probe tailored for periodic system tray refresh:
    /// reuses the exact same in-process + external daemon probe logic, but avoids
    /// spawning `ifconfig`/`ipconfig` when the daemon is stopped or its preferred URL
    /// does not depend on interface enumeration.
    pub async fn status_for_tray(&self) -> GatewayStatusPayload {
        let (running, daemon_mode, listen_addr, last_error, config, devices) =
            self.probe_runtime().await;

        let need_iface_scan = running
            && config
                .public_origin
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_none()
            && is_wildcard_bind_host(&config.bind_host);

        let addresses = if need_iface_scan {
            let port = config.port;
            tokio::task::spawn_blocking(move || discover_network_addresses(port))
                .await
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let recommended_url = if running {
            preferred_pair_base_url(&config, &addresses)
        } else {
            String::new()
        };

        GatewayStatusPayload {
            running,
            daemon_mode,
            listen_addr,
            last_error,
            config,
            push_config: PushConfig::default(),
            devices,
            addresses,
            recommended_url,
        }
    }

    pub async fn configure(&self, patch: GatewayConfigPatch) -> Result<GatewayStatusPayload, String> {
        let current = self.store.load_config();
        let next = patch.apply_to(&current);
        let saved = self.store.save_config(&next)?;

        if saved.enabled {
            self.start_with_config(&saved).await?;
        } else {
            self.stop().await;
            *self.last_error.lock().await = None;
        }

        Ok(self.status().await)
    }

    pub fn create_pair_code(&self, custom_base_url: Option<&str>) -> Result<PairCodeInfo, String> {
        let cfg = self.store.load_config();
        let addresses = discover_network_addresses(cfg.port);
        let (base_url, alt_url) =
            crate::gateway::config::resolve_pair_urls(&cfg, &addresses, custom_base_url)?;
        self.pairing
            .create_pair_code_with_alt(&base_url, alt_url.as_deref(), &cfg.host_name)
    }

    pub fn revoke_device(&self, device_id: &str) -> Result<bool, String> {
        self.pairing.revoke_device(device_id)
    }

    pub fn save_push_config(&self, update: &PushConfigUpdate) -> Result<PushConfig, String> {
        let existing = self.push.load_config();
        let resolved = update.apply_to(&existing);
        let saved = self.push.save_config(&resolved)?;
        Ok(saved.masked())
    }

    pub async fn test_push(&self, update: Option<&PushConfigUpdate>) -> Result<TestPushResult, String> {
        let existing = self.push.load_config();
        let eff = match update {
            Some(u) => u.apply_to(&existing),
            None => existing,
        };
        let host_name = self.store.load_config().host_name;
        self.push.test_push(&eff, &host_name).await
    }
}

// ---------------------------------------------------------------------------
// Desktop Tauri Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn gateway_status(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<GatewayStatusPayload, String> {
    let status = state.gateway.status().await;
    crate::tray::apply_gateway_status(&app, &status);
    Ok(status)
}

#[tauri::command]
pub async fn gateway_configure(
    config: Option<GatewayConfigPatch>,
    enabled: Option<bool>,
    bind_host: Option<String>,
    port: Option<u16>,
    public_origin: Option<String>,
    clear_public_origin: Option<bool>,
    host_name: Option<String>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<GatewayStatusPayload, String> {
    let patch = match config {
        Some(c) => c,
        None => GatewayConfigPatch {
            enabled,
            bind_host,
            port,
            public_origin,
            clear_public_origin,
            host_name,
        },
    };
    let result = state.gateway.configure(patch).await;
    match &result {
        Ok(status) => crate::tray::apply_gateway_status(&app, status),
        Err(_) => crate::tray::refresh_daemon_status(&app).await,
    }
    result
}

#[tauri::command]
pub async fn gateway_create_pair_code(
    base_url: Option<String>,
    url: Option<String>,
    state: State<'_, AppState>,
) -> Result<PairCodeInfo, String> {
    let chosen = base_url.or(url);
    state.gateway.create_pair_code(chosen.as_deref())
}

#[tauri::command]
pub async fn gateway_revoke_device(
    device_id: Option<String>,
    id: Option<String>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<GatewayStatusPayload, String> {
    let target = device_id
        .or(id)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "deviceId is required".to_string())?;
    let _ = state.gateway.revoke_device(&target)?;
    let status = state.gateway.status().await;
    crate::tray::apply_gateway_status(&app, &status);
    Ok(status)
}

#[tauri::command]
pub async fn gateway_save_push_config(
    config: Option<PushConfigUpdate>,
    push_config: Option<PushConfigUpdate>,
    enabled: Option<bool>,
    quiet_when_focused_secs: Option<u64>,
    notify_blocked: Option<bool>,
    notify_pm_dialog: Option<bool>,
    notify_pm_reply: Option<bool>,
    channel: Option<String>,
    bark_url_update: Option<SecretFieldUpdate>,
    webhook_url_update: Option<SecretFieldUpdate>,
    bark_url: Option<String>,
    ntfy_url: Option<String>,
    ntfy_topic: Option<String>,
    webhook_url: Option<String>,
    state: State<'_, AppState>,
) -> Result<PushConfig, String> {
    let update = config.or(push_config).unwrap_or(PushConfigUpdate {
        enabled,
        quiet_when_focused_secs,
        notify_blocked,
        notify_pm_dialog,
        notify_pm_reply,
        channel,
        bark_url_update,
        webhook_url_update,
        ntfy_url: ntfy_url.map(Some),
        ntfy_topic: ntfy_topic.map(Some),
        bark_url,
        webhook_url,
    });
    state.gateway.save_push_config(&update)
}

#[tauri::command]
pub async fn gateway_test_push(
    config: Option<PushConfigUpdate>,
    push_config: Option<PushConfigUpdate>,
    state: State<'_, AppState>,
) -> Result<TestPushResult, String> {
    let chosen = config.or(push_config);
    state.gateway.test_push(chosen.as_ref()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
    use futures_util::{SinkExt, StreamExt};
    use serde_json::{json, Value};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::Message as TungsteniteMsg;

    use crate::event_bus::GatewayEvent;
    use crate::shell_env::ResolvedEnv;
    use crate::types::LedgerChangedEvent;

    async fn spawn_test_gateway() -> (
        tempfile::TempDir,
        Arc<HostCore>,
        Arc<GatewayManager>,
        SocketAddr,
    ) {
        let tmp = tempfile::tempdir().unwrap();
        let home_dir = tmp.path().join("home");
        let ledger_home = home_dir.join(".dudu");
        std::fs::create_dir_all(&ledger_home).unwrap();
        let gw_dir = tmp.path().join("gateway-state");

        let env = ResolvedEnv {
            home_dir,
            path: "/usr/bin:/bin".to_string(),
            pm_home_env: Some(ledger_home.to_string_lossy().into_owned()),
            ledger_home,
            hc_path: None,
            hc_version: None,
            python: None,
        ..Default::default()
        };

        let core = HostCore::new_with_env(env);
        let store = GatewayStore::new(gw_dir);
        let focus = Arc::new(DesktopFocusTracker::new());
        let manager = Arc::new(GatewayManager::new(core.clone(), store.clone(), focus));

        let cfg = GatewayConfig {
            enabled: true,
            bind_host: "127.0.0.1".to_string(),
            port: 0,
            public_origin: Some("https://remote.example.com".to_string()),
            host_name: "test-mac".to_string(),
        };
        store.save_config(&cfg).unwrap();
        let addr = manager.start_with_config(&cfg).await.unwrap();

        (tmp, core, manager, addr)
    }

    #[tokio::test]
    async fn test_live_axum_zero_trust_auth_pairing_cors_and_upload() {
        let (_tmp, _core, manager, addr) = spawn_test_gateway().await;
        let client = reqwest::Client::new();
        let base = format!("http://127.0.0.1:{}", addr.port());

        // 1) CORS preflight for tauri://localhost succeeds with 204
        let preflight = client
            .request(reqwest::Method::OPTIONS, format!("{}/api/v1/bootstrap", base))
            .header("Origin", "tauri://localhost")
            .header("Access-Control-Request-Method", "GET")
            .send()
            .await
            .unwrap();
        assert_eq!(preflight.status(), 204);
        assert_eq!(
            preflight
                .headers()
                .get("access-control-allow-origin")
                .unwrap()
                .to_str()
                .unwrap(),
            "tauri://localhost"
        );

        // 2) Health check from direct loopback (LocalOwner -> paired: true) vs proxied (paired: false)
        let health_local: Value = client
            .get(format!("{}/api/v1/health", base))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(health_local["ok"], true);
        assert_eq!(health_local["hostName"], "test-mac");
        assert_eq!(health_local["paired"], true);

        let health_proxied: Value = client
            .get(format!("{}/api/v1/health", base))
            .header("X-Forwarded-For", "203.0.113.5")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(health_proxied["ok"], true);
        assert_eq!(health_proxied["paired"], false);

        // 3) Zero-trust: direct loopback WITHOUT proxy headers passes 200 on protected route
        let boot_local = client
            .get(format!("{}/api/v1/bootstrap", base))
            .send()
            .await
            .unwrap();
        assert_eq!(boot_local.status(), 200);

        // 4) Zero-trust: loopback WITH X-Forwarded-For: 203.0.113.5 is REJECTED 401 without Bearer token!
        let boot_proxied_unauth = client
            .get(format!("{}/api/v1/bootstrap", base))
            .header("X-Forwarded-For", "203.0.113.5")
            .send()
            .await
            .unwrap();
        assert_eq!(boot_proxied_unauth.status(), 401);

        // 5) Pair a mobile device via 8-digit code and verify Bearer token is ACCEPTED 200 even with X-Forwarded-For!
        let code_info = manager.create_pair_code(Some(&base)).unwrap();
        let pair_http_resp = client
            .post(format!("{}/api/v1/pair", base))
            .header("X-Forwarded-For", "203.0.113.5")
            .json(&json!({
                "code": code_info.code,
                "deviceName": "My iPhone"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(pair_http_resp.status(), 200);
        let pair_body: Value = pair_http_resp.json().await.unwrap();
        let token = pair_body["token"].as_str().unwrap().to_string();
        let device_id = pair_body["deviceId"].as_str().unwrap().to_string();

        let boot_proxied_auth = client
            .get(format!("{}/api/v1/bootstrap", base))
            .header("X-Forwarded-For", "203.0.113.5")
            .header("Authorization", format!("Bearer {}", token))
            .send()
            .await
            .unwrap();
        assert_eq!(boot_proxied_auth.status(), 200);

        // 6) Live /api/v1/attachments/upload + /api/v1/files/base64 roundtrip
        let png_bytes = b"\x89PNG\r\n\x1a\nmock-image-payload";
        let upload_resp = client
            .post(format!("{}/api/v1/attachments/upload", base))
            .header("X-Forwarded-For", "203.0.113.5")
            .header("Authorization", format!("Bearer {}", token))
            .json(&json!({
                "projectSlug": "demo-proj",
                "fileName": "../Screenshot 2026.png",
                "dataBase64": BASE64_STANDARD.encode(png_bytes),
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(upload_resp.status(), 200);
        let staged: Value = upload_resp.json().await.unwrap();
        assert_eq!(staged["name"], "Screenshot_2026.png");
        assert_eq!(staged["bytes"], png_bytes.len());
        assert_eq!(staged["isImage"], true);
        let staged_path = staged["path"].as_str().unwrap();
        assert_eq!(std::fs::read(staged_path).unwrap(), png_bytes);

        let read_back = client
            .post(format!("{}/api/v1/files/base64", base))
            .header("X-Forwarded-For", "203.0.113.5")
            .header("Authorization", format!("Bearer {}", token))
            .json(&json!({ "path": staged_path }))
            .send()
            .await
            .unwrap();
        assert_eq!(read_back.status(), 200);
        let read_json: Value = read_back.json().await.unwrap();
        assert_eq!(read_json["mime"], "image/png");

        // 6b) /api/v1/files/base64 MUST reject paths outside allowed workspace/ledger directories with 403
        let outside_file = _tmp.path().join("outside-secret.txt");
        std::fs::write(&outside_file, b"top-secret").unwrap();
        let read_outside = client
            .post(format!("{}/api/v1/files/base64", base))
            .header("X-Forwarded-For", "203.0.113.5")
            .header("Authorization", format!("Bearer {}", token))
            .json(&json!({ "path": outside_file.to_string_lossy() }))
            .send()
            .await
            .unwrap();
        assert_eq!(read_outside.status(), 403);

        // 7) Revoke device -> same Bearer token immediately rejected with 401!
        assert!(manager.revoke_device(&device_id).unwrap());
        let after_revoke = client
            .get(format!("{}/api/v1/bootstrap", base))
            .header("X-Forwarded-For", "203.0.113.5")
            .header("Authorization", format!("Bearer {}", token))
            .send()
            .await
            .unwrap();
        assert_eq!(after_revoke.status(), 401);

        manager.stop().await;
    }

    #[tokio::test]
    async fn test_live_websocket_first_frame_auth_and_event_bus_delivery() {
        let (_tmp, core, manager, addr) = spawn_test_gateway().await;
        let http_base = format!("http://127.0.0.1:{}", addr.port());
        let code_info = manager.create_pair_code(Some(&http_base)).unwrap();
        let paired = manager
            .pairing_manager()
            .submit_pair_request(
                &crate::gateway::pairing::PairRequest {
                    code: code_info.code,
                    device_name: Some("WS Test iOS".to_string()),
                },
                "test-mac",
            )
            .unwrap();

        // Connect as a proxied remote client (X-Forwarded-For) with NO header/query token,
        // authenticating via first client WebSocket frame `{"type":"auth","token":...,"lastSeq":0}`.
        let ws_url = format!("ws://127.0.0.1:{}/api/v1/ws", addr.port());
        let mut ws_req = ws_url.into_client_request().unwrap();
        ws_req
            .headers_mut()
            .insert("X-Forwarded-For", "203.0.113.99".parse().unwrap());

        let (mut ws_stream, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();

        ws_stream
            .send(TungsteniteMsg::Text(
                json!({
                    "type": "auth",
                    "token": paired.token,
                    "lastSeq": 0
                })
                .to_string(),
            ))
            .await
            .unwrap();

        // Expect `ready` frame
        let ready_raw = ws_stream.next().await.unwrap().unwrap().into_text().unwrap();
        let ready: Value = serde_json::from_str(&ready_raw).unwrap();
        assert_eq!(ready["type"], "ready");
        assert_eq!(ready["hostName"], "test-mac");
        assert_eq!(ready["version"], env!("CARGO_PKG_VERSION"));

        // Publish HcEvent & LedgerChanged onto EventBus and verify WS delivery!
        core.event_bus
            .publish(GatewayEvent::HcEvent(json!({"method": "snapshot", "params": {"terminals": []}})));
        core.event_bus
            .publish(GatewayEvent::LedgerChanged(LedgerChangedEvent {
                kind: "tasks".to_string(),
                paths: vec!["/tmp/tasks/t-1.json".to_string()],
            }));

        let ev1_raw = ws_stream.next().await.unwrap().unwrap().into_text().unwrap();
        let ev1: Value = serde_json::from_str(&ev1_raw).unwrap();
        assert_eq!(ev1["type"], "hc_event");
        assert_eq!(ev1["seq"], 1);
        assert_eq!(ev1["payload"]["method"], "snapshot");

        let ev2_raw = ws_stream.next().await.unwrap().unwrap().into_text().unwrap();
        let ev2: Value = serde_json::from_str(&ev2_raw).unwrap();
        assert_eq!(ev2["type"], "ledger_changed");
        assert_eq!(ev2["seq"], 2);
        assert_eq!(ev2["payload"]["kind"], "tasks");

        let _ = ws_stream.close(None).await;
        manager.stop().await;
    }

    #[tokio::test]
    async fn mobile_socket_confirms_auth_and_echoes_probe_during_replay() {
        let (_tmp, core, manager, addr) = spawn_test_gateway().await;
        let pairing = manager.pairing_manager();
        let code = manager
            .create_pair_code(Some(&format!("http://{addr}")))
            .unwrap()
            .code;
        let device = pairing
            .submit_pair_request(
                &crate::gateway::pairing::PairRequest { code, device_name: None },
                "host-a",
            )
            .unwrap();
        for _ in 0..2 {
            core.event_bus.publish(GatewayEvent::HcEvent(json!({"method": "snapshot"})));
        }
        let url = format!("ws://{addr}/api/v1/ws?token={}&lastSeq=1", device.token);
        let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        let probe_ts = 1_800_000_000_123_u64;
        // Mobile sends auth on open even when the upgrade used a query token.
        for frame in [
            json!({"type": "auth", "token": device.token, "lastSeq": 1}),
            json!({"type": "ping", "ts": probe_ts}),
        ] {
            ws.send(TungsteniteMsg::Text(frame.to_string())).await.unwrap();
        }
        for expected in ["ready", "hc_event", "pong"] {
            let frame = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                .await.expect("gateway reply timed out").unwrap().unwrap();
            let msg: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            assert_eq!(msg["type"], expected);
            if expected == "pong" {
                assert_eq!(msg["ts"], probe_ts);
            } else {
                assert_eq!(msg["seq"], 2);
            }
        }
        ws.close(None).await.unwrap();
        pairing.revoke_device(&device.device_id).unwrap();
        let err = tokio_tungstenite::connect_async(url).await.unwrap_err();
        assert!(matches!(err, tokio_tungstenite::tungstenite::Error::Http(r) if r.status() == 401));
        manager.stop().await;
    }

    #[tokio::test]
    async fn test_live_websocket_ready_missed_flag_on_buffer_overflow_and_normal_replay() {
        let (_tmp, core, manager, addr) = spawn_test_gateway().await;
        let http_base = format!("http://127.0.0.1:{}", addr.port());
        let code_info = manager.create_pair_code(Some(&http_base)).unwrap();
        let paired = manager
            .pairing_manager()
            .submit_pair_request(
                &crate::gateway::pairing::PairRequest {
                    code: code_info.code,
                    device_name: Some("WS Missed Test".to_string()),
                },
                "test-mac",
            )
            .unwrap();

        // Publish 265 events (> 256 replay capacity)
        for i in 0..265u64 {
            core.event_bus.publish(GatewayEvent::LedgerChanged(LedgerChangedEvent {
                kind: "quick".to_string(),
                paths: vec![format!("/tmp/quick/{}.json", i)],
            }));
        }

        // Interrupt a replay after its first event; ready advertises the head of the buffer.
        let replay_url = |cursor: u64| {
            format!("ws://{addr}/api/v1/ws?token={}&lastSeq={cursor}", paired.token)
        };
        let (mut first, _) = tokio_tungstenite::connect_async(replay_url(262)).await.unwrap();
        let ready: Value = serde_json::from_str(
            first.next().await.unwrap().unwrap().to_text().unwrap(),
        ).unwrap();
        assert_eq!(ready["type"], "ready");
        assert_eq!(ready["seq"], 265);
        let event: Value = serde_json::from_str(
            first.next().await.unwrap().unwrap().to_text().unwrap(),
        ).unwrap();
        assert_eq!(event["type"], "ledger_changed");
        let delivered = event["seq"].as_u64().unwrap();
        assert_eq!(delivered, 263);
        drop(first);

        // Resuming from the delivered event replays both remaining events.
        let ws_ok_url = replay_url(delivered);
        let (mut ws_ok, _) = tokio_tungstenite::connect_async(ws_ok_url).await.unwrap();
        let ready_ok: Value =
            serde_json::from_str(&ws_ok.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(ready_ok["type"], "ready");
        assert_eq!(ready_ok["seq"], 265);
        assert_eq!(ready_ok["missed"], false);

        let r1: Value =
            serde_json::from_str(&ws_ok.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        let r2: Value =
            serde_json::from_str(&ws_ok.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(r1["seq"], 264);
        assert_eq!(r1["payload"]["kind"], "quick");
        assert_eq!(r2["seq"], 265);
        let _ = ws_ok.close(None).await;

        // Case 2: Reconnect after >256 missed events (lastSeq = 1) -> ready.missed = true
        let ws_missed_url = format!(
            "ws://127.0.0.1:{}/api/v1/ws?token={}&lastSeq=1",
            addr.port(),
            paired.token
        );
        let (mut ws_missed, _) = tokio_tungstenite::connect_async(ws_missed_url).await.unwrap();
        let ready_missed: Value =
            serde_json::from_str(&ws_missed.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(ready_missed["type"], "ready");
        assert_eq!(ready_missed["seq"], 265);
        assert_eq!(ready_missed["missed"], true);
        let _ = ws_missed.close(None).await;

        // Case 3: Client cursor ahead of server (daemon restart, lastSeq = 999) -> ready.missed = true
        let ws_ahead_url = format!(
            "ws://127.0.0.1:{}/api/v1/ws?token={}&lastSeq=999",
            addr.port(),
            paired.token
        );
        let (mut ws_ahead, _) = tokio_tungstenite::connect_async(ws_ahead_url).await.unwrap();
        let ready_ahead: Value =
            serde_json::from_str(&ws_ahead.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(ready_ahead["type"], "ready");
        assert_eq!(ready_ahead["seq"], 265);
        assert_eq!(ready_ahead["missed"], true);
        let _ = ws_ahead.close(None).await;

        manager.stop().await;
    }

    #[tokio::test]
    async fn test_strict_cors_allowlist_and_static_web_spa_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let dist_dir = tmp.path().join("web-dist");
        std::fs::create_dir_all(dist_dir.join("assets")).unwrap();
        std::fs::write(
            dist_dir.join("index.html"),
            "<!doctype html><html><body><div id=\"root\">dudu-mobile-web</div></body></html>",
        )
        .unwrap();
        std::fs::write(
            dist_dir.join("assets/index-test.js"),
            "console.log('dudu-spa');",
        )
        .unwrap();

        let ledger_home = tmp.path().join("ledger");
        std::fs::create_dir_all(&ledger_home).unwrap();
        let env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: std::env::var("PATH").unwrap(),
            pm_home_env: Some(ledger_home.to_string_lossy().into_owned()),
            ledger_home,
            hc_path: None,
            hc_version: None,
            python: None,
        ..Default::default()
        };
        let core = HostCore::new_with_env(env);
        let store = GatewayStore::new(tmp.path().join("gw"));
        let pairing = Arc::new(PairingManager::new(store));
        let cfg = GatewayConfig {
            enabled: true,
            bind_host: "127.0.0.1".to_string(),
            port: 0,
            public_origin: Some("https://remote.example.com".to_string()),
            host_name: "safari-host".to_string(),
        };
        let http_state = GatewayHttpState::new_with_web_dist(
            core,
            pairing,
            cfg,
            Some(dist_dir),
        );
        let router = build_gateway_router(http_state);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        tokio::spawn(async move {
            let svc = router.into_make_service_with_connect_info::<SocketAddr>();
            let _ = axum::serve(listener, svc)
                .with_graceful_shutdown(async move {
                    let _ = stop_rx.await;
                })
                .await;
        });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let base = format!("http://127.0.0.1:{}", addr.port());

        let dirs_url = format!("{base}/api/v1/fs/dirs");
        let denied = client.post(&dirs_url)
            .header("X-Forwarded-For", "203.0.113.42")
            .json(&json!({})).send().await.unwrap();
        assert_eq!(denied.status(), 401);
        let listed: Value = client.post(&dirs_url)
            .json(&json!({ "path": "~/web-dist" })).send().await.unwrap()
            .error_for_status().unwrap().json().await.unwrap();
        assert_eq!(listed["dirs"].as_array().unwrap().len(), 1);
        assert_eq!(listed["dirs"][0]["name"], "assets");
        assert_eq!(listed["dirs"][0]["isGit"], false);

        // 1a) Allowlisted Origins (Tauri WebViews, gateway same-origin, configured public_origin)
        //     succeed on OPTIONS preflight with 204 and full CORS headers.
        for origin in [
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
            base.as_str(),
            "https://remote.example.com",
        ] {
            let opt_resp = client
                .request(reqwest::Method::OPTIONS, format!("{}/api/v1/state", base))
                .header("Origin", origin)
                .header("Access-Control-Request-Method", "GET")
                .send()
                .await
                .unwrap();
            assert_eq!(opt_resp.status(), 204, "origin={origin}");
            assert_eq!(
                opt_resp
                    .headers()
                    .get("access-control-allow-origin")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                origin
            );
            assert_eq!(
                opt_resp
                    .headers()
                    .get("access-control-allow-methods")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                "GET, POST, DELETE, OPTIONS"
            );
            assert_eq!(
                opt_resp
                    .headers()
                    .get("access-control-allow-headers")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                "Authorization, Content-Type, If-None-Match"
            );
            assert_eq!(
                opt_resp
                    .headers()
                    .get("access-control-expose-headers")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                "ETag"
            );
        }

        // 1b) Untrusted / arbitrary Origins MUST NEVER be reflected on OPTIONS preflight!
        for evil_origin in [
            "http://evil.example",
            "http://localhost:5173",
            "capacitor://localhost",
            "http://192.0.2.44:1420",
            "http://198.51.100.20:7341",
            "https://untrusted.example.com",
            "null",
        ] {
            let opt_resp = client
                .request(reqwest::Method::OPTIONS, format!("{}/api/v1/state", base))
                .header("Origin", evil_origin)
                .header("Access-Control-Request-Method", "POST")
                .send()
                .await
                .unwrap();
            assert_eq!(opt_resp.status(), 403, "evil_origin={evil_origin}");
            assert!(
                opt_resp.headers().get("access-control-allow-origin").is_none(),
                "must not reflect ACAO for {evil_origin}"
            );
        }

        // 2) Static root `GET /?mobile=1&pair=12345678` serves `index.html`, reflecting ACAO only for
        //    allowlisted origins (e.g. same-origin) and omitting ACAO for untrusted origins.
        let root_same_origin = client
            .get(format!("{}/?mobile=1&pair=12345678", base))
            .header("Origin", &base)
            .send()
            .await
            .unwrap();
        assert_eq!(root_same_origin.status(), 200);
        assert!(root_same_origin
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("text/html"));
        assert_eq!(
            root_same_origin
                .headers()
                .get("access-control-allow-origin")
                .unwrap()
                .to_str()
                .unwrap(),
            base.as_str()
        );
        assert!(root_same_origin.text().await.unwrap().contains("dudu-mobile-web"));

        let root_untrusted = client
            .get(format!("{}/?mobile=1&pair=12345678", base))
            .header("Origin", "http://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(root_untrusted.status(), 200);
        assert!(root_untrusted
            .headers()
            .get("access-control-allow-origin")
            .is_none());

        // 3) Static asset `GET /assets/index-test.js` serves JS with immutable cache header
        let js_resp = client
            .get(format!("{}/assets/index-test.js", base))
            .send()
            .await
            .unwrap();
        assert_eq!(js_resp.status(), 200);
        assert!(js_resp
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap()
            .contains("javascript"));
        assert_eq!(js_resp.text().await.unwrap(), "console.log('dudu-spa');");

        // 4) SPA route `GET /p/my-project` falls back to `index.html`
        let spa_resp = client
            .get(format!("{}/p/my-project", base))
            .send()
            .await
            .unwrap();
        assert_eq!(spa_resp.status(), 200);
        assert!(spa_resp.text().await.unwrap().contains("dudu-mobile-web"));

        // 5) Missing `/assets/nope.js` returns 404 (not HTML) and `/api/v1/unknown` returns JSON 404!
        let missing_asset = client
            .get(format!("{}/assets/nope.js", base))
            .send()
            .await
            .unwrap();
        assert_eq!(missing_asset.status(), 404);

        let missing_api = client
            .get(format!("{}/api/v1/does-not-exist", base))
            .send()
            .await
            .unwrap();
        assert_eq!(missing_api.status(), 404);
        let api_err: Value = missing_api.json().await.unwrap();
        assert_eq!(api_err["key"], "not_found");

        let _ = stop_tx.send(());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_local_owner_origin_binding_and_cors_hardening() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let home_dir = tmp.path().join("home");
        let ledger_home = home_dir.join(".dudu");
        std::fs::create_dir_all(&ledger_home).unwrap();
        let exec_marker = tmp.path().join("pm-exec.log");

        // Fake `python3` that records invocation and outputs JSON so we can prove whether
        // `/api/v1/pm/exec` actually ran or was blocked at the auth boundary.
        let fake_py = tmp.path().join("python3");
        std::fs::write(
            &fake_py,
            format!(
                "#!/bin/sh\necho \"$*\" >> \"{}\"\necho '{{\"ok\":true}}'\n",
                exec_marker.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_py, std::fs::Permissions::from_mode(0o755)).unwrap();

        let pkg_dir = tmp.path().join("pmlib");
        std::fs::create_dir_all(&pkg_dir).unwrap();
        std::fs::write(pkg_dir.join("__init__.py"), "").unwrap();

        let env = ResolvedEnv {
            home_dir,
            path: "/usr/bin:/bin".to_string(),
            pm_home_env: Some(ledger_home.to_string_lossy().into_owned()),
            ledger_home,
            hc_path: None,
            hc_version: None,
            python: Some(crate::shell_env::PythonRuntime {
                python_path: fake_py,
                pmlib_available: true,
                pmlib_version: Some("0.9.9".to_string()),
                pythonpath: Some(tmp.path().to_path_buf()),
                pmlib_package_dir: Some(pkg_dir),
                has_module_main: true,
                has_rpc_module: false,
                has_installer_module: false,
                has_quick_module: false,
                has_advisor_module: false,
                fallback_pm_py: None,
                fallback_setup_py: None,
            }),
            ..Default::default()
        };

        let core = HostCore::new_with_env(env);
        let store = GatewayStore::new(tmp.path().join("gateway-state"));
        let manager = Arc::new(GatewayManager::new(
            core,
            store.clone(),
            Arc::new(DesktopFocusTracker::new()),
        ));
        let cfg = GatewayConfig {
            enabled: true,
            bind_host: "127.0.0.1".to_string(),
            port: 0,
            public_origin: Some("https://remote.example.com".to_string()),
            host_name: "demo-host".to_string(),
        };
        store.save_config(&cfg).unwrap();
        let addr = manager.start_with_config(&cfg).await.unwrap();
        let base = format!("http://127.0.0.1:{}", addr.port());
        let ws_base = format!("ws://127.0.0.1:{}", addr.port());
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // Pair one remote device for PairedDevice verification
        let code_info = manager.create_pair_code(Some(&base)).unwrap();
        let paired = manager
            .pairing_manager()
            .submit_pair_request(
                &crate::gateway::pairing::PairRequest {
                    code: code_info.code,
                    device_name: Some("remote-device".to_string()),
                },
                "demo-host",
            )
            .unwrap();

        // 1) Malicious / non-allowlisted / scheme-mismatched web Origins on loopback MUST be
        //    rejected on OPTIONS (without authorization), GET, POST (/api/v1/pm/exec), and WS
        //    (/api/v1/ws), with zero ACAO reflection!
        let https_same_port = format!("https://127.0.0.1:{}", addr.port());
        for evil_origin in [
            "http://evil.example",
            "http://localhost:5173",
            https_same_port.as_str(),
            "null",
        ] {
            let opt = client
                .request(reqwest::Method::OPTIONS, format!("{base}/api/v1/pm/exec"))
                .header("Origin", evil_origin)
                .header("Access-Control-Request-Method", "POST")
                .header("Access-Control-Request-Headers", "content-type")
                .send()
                .await
                .unwrap();
            assert_eq!(opt.status(), 403, "OPTIONS must reject {evil_origin}");
            assert!(opt.headers().get("access-control-allow-origin").is_none());

            let get_boot = client
                .get(format!("{base}/api/v1/bootstrap"))
                .header("Origin", evil_origin)
                .send()
                .await
                .unwrap();
            assert_eq!(get_boot.status(), 401, "GET must reject {evil_origin}");
            assert!(get_boot.headers().get("access-control-allow-origin").is_none());

            let post_exec = client
                .post(format!("{base}/api/v1/pm/exec"))
                .header("Origin", evil_origin)
                .json(&json!({ "args": ["status", "--json"] }))
                .send()
                .await
                .unwrap();
            assert_eq!(
                post_exec.status(),
                401,
                "POST /api/v1/pm/exec must reject {evil_origin}"
            );
            assert!(post_exec.headers().get("access-control-allow-origin").is_none());

            let health = client
                .get(format!("{base}/api/v1/health"))
                .header("Origin", evil_origin)
                .send()
                .await
                .unwrap();
            assert_eq!(health.status(), 200);
            assert!(health.headers().get("access-control-allow-origin").is_none());
            let health_json: Value = health.json().await.unwrap();
            assert_eq!(health_json["paired"], false);

            let mut ws_req = format!("{ws_base}/api/v1/ws").into_client_request().unwrap();
            ws_req
                .headers_mut()
                .insert("Origin", evil_origin.parse().unwrap());
            let ws_err = tokio_tungstenite::connect_async(ws_req).await.unwrap_err();
            assert!(
                matches!(ws_err, tokio_tungstenite::tungstenite::Error::Http(ref r) if r.status() == 403),
                "WS /api/v1/ws must reject {evil_origin} with 403, got: {ws_err:?}"
            );
        }

        // Duplicate Origin headers (even when first is tauri://localhost) MUST also be rejected
        let dup_opt = client
            .request(reqwest::Method::OPTIONS, format!("{base}/api/v1/bootstrap"))
            .header("Origin", "tauri://localhost")
            .header("Origin", "http://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(dup_opt.status(), 403);
        assert!(dup_opt.headers().get("access-control-allow-origin").is_none());

        let dup_get = client
            .get(format!("{base}/api/v1/bootstrap"))
            .header("Origin", "tauri://localhost")
            .header("Origin", "http://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(dup_get.status(), 401);
        assert!(dup_get.headers().get("access-control-allow-origin").is_none());

        // Prove none of the rejected malicious POST /api/v1/pm/exec attempts executed anything.
        // The gateway's own prewarm runs this python too (`-m pmlib state`, `-m pmlib tokens ...`),
        // sooner or later depending on the machine, so look for the exec command itself.
        let exec_ran = || {
            std::fs::read_to_string(&exec_marker)
                .unwrap_or_default()
                .lines()
                .any(|line| line.contains("status --json"))
        };
        assert!(
            !exec_ran(),
            "malicious Origin must NEVER execute /api/v1/pm/exec"
        );

        // 2) Allowlisted Tauri desktop Origins & gateway same-origin succeed as LocalOwner
        for trusted_local in [
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
            base.as_str(),
        ] {
            let opt = client
                .request(reqwest::Method::OPTIONS, format!("{base}/api/v1/pm/exec"))
                .header("Origin", trusted_local)
                .header("Access-Control-Request-Method", "POST")
                .send()
                .await
                .unwrap();
            assert_eq!(opt.status(), 204, "trusted={trusted_local}");
            assert_eq!(
                opt.headers()
                    .get("access-control-allow-origin")
                    .and_then(|v| v.to_str().ok()),
                Some(trusted_local)
            );

            let dev_resp = client
                .get(format!("{base}/api/v1/devices"))
                .header("Origin", trusted_local)
                .send()
                .await
                .unwrap();
            assert_eq!(
                dev_resp.status(),
                200,
                "LocalOwner /api/v1/devices must allow {trusted_local}"
            );
            assert_eq!(
                dev_resp
                    .headers()
                    .get("access-control-allow-origin")
                    .and_then(|v| v.to_str().ok()),
                Some(trusted_local)
            );

            let mut ws_req = format!("{ws_base}/api/v1/ws").into_client_request().unwrap();
            ws_req
                .headers_mut()
                .insert("Origin", trusted_local.parse().unwrap());
            let (mut ws_stream, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
            let ready_raw = tokio::time::timeout(std::time::Duration::from_secs(3), ws_stream.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap();
            let ready: Value = serde_json::from_str(&ready_raw).unwrap();
            assert_eq!(ready["type"], "ready", "WS ready for {trusted_local}");
            let _ = ws_stream.close(None).await;
        }

        // 3) No-Origin loopback (local CLI / native client) succeeds as LocalOwner on REST & WS
        let cli_exec = client
            .post(format!("{base}/api/v1/pm/exec"))
            .json(&json!({ "args": ["status", "--json"] }))
            .send()
            .await
            .unwrap();
        assert_eq!(cli_exec.status(), 200);
        assert!(cli_exec.headers().get("access-control-allow-origin").is_none());
        assert!(exec_ran(), "no-Origin loopback CLI must execute");

        let (mut cli_ws, _) = tokio_tungstenite::connect_async(format!("{ws_base}/api/v1/ws"))
            .await
            .unwrap();
        let cli_ready: Value = serde_json::from_str(
            &tokio::time::timeout(std::time::Duration::from_secs(3), cli_ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(cli_ready["type"], "ready");
        let _ = cli_ws.close(None).await;

        // 4) Configured `public_origin` gets CORS headers, is NEVER upgraded to LocalOwner without
        //    Bearer token, and works seamlessly as PairedDevice with Bearer token / WS auth!
        let pub_unauth = client
            .get(format!("{base}/api/v1/bootstrap"))
            .header("Origin", "https://remote.example.com")
            .send()
            .await
            .unwrap();
        assert_eq!(pub_unauth.status(), 401);
        assert_eq!(
            pub_unauth
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("https://remote.example.com")
        );

        let pub_paired = client
            .get(format!("{base}/api/v1/bootstrap"))
            .header("Origin", "https://remote.example.com")
            .header("X-Forwarded-For", "203.0.113.5")
            .header("Authorization", format!("Bearer {}", paired.token))
            .send()
            .await
            .unwrap();
        assert_eq!(pub_paired.status(), 200);
        assert_eq!(
            pub_paired
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("https://remote.example.com")
        );

        // PairedDevice still cannot access LocalOwner-only `/api/v1/devices`
        let paired_devices = client
            .get(format!("{base}/api/v1/devices"))
            .header("Origin", "https://remote.example.com")
            .header("Authorization", format!("Bearer {}", paired.token))
            .send()
            .await
            .unwrap();
        assert_eq!(paired_devices.status(), 403);

        // PairedDevice on /api/v1/ws with configured public_origin MUST NOT be pre-authenticated
        // as LocalOwner: non-auth first frame is rejected with `unauthorized`, whereas valid
        // first-frame `{"type":"auth","token":...}` succeeds.
        let mut pub_ws_unauth_req = format!("{ws_base}/api/v1/ws").into_client_request().unwrap();
        pub_ws_unauth_req
            .headers_mut()
            .insert("Origin", "https://remote.example.com".parse().unwrap());
        let (mut pub_ws_unauth, _) = tokio_tungstenite::connect_async(pub_ws_unauth_req)
            .await
            .unwrap();
        pub_ws_unauth
            .send(TungsteniteMsg::Text(json!({ "type": "ping", "ts": 1 }).to_string()))
            .await
            .unwrap();
        let pub_unauth_reply: Value = serde_json::from_str(
            &tokio::time::timeout(std::time::Duration::from_secs(3), pub_ws_unauth.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(pub_unauth_reply["type"], "error");
        assert_eq!(pub_unauth_reply["key"], "unauthorized");

        let mut pub_ws_req = format!("{ws_base}/api/v1/ws").into_client_request().unwrap();
        pub_ws_req
            .headers_mut()
            .insert("Origin", "https://remote.example.com".parse().unwrap());
        let (mut pub_ws, _) = tokio_tungstenite::connect_async(pub_ws_req).await.unwrap();
        pub_ws
            .send(TungsteniteMsg::Text(
                json!({ "type": "auth", "token": paired.token, "lastSeq": 0 }).to_string(),
            ))
            .await
            .unwrap();
        let pub_ready: Value = serde_json::from_str(
            &tokio::time::timeout(std::time::Duration::from_secs(3), pub_ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(pub_ready["type"], "ready");
        let _ = pub_ws.close(None).await;

        // PairedDevice with Bearer header on /api/v1/ws also succeeds cleanly
        let mut bearer_ws_req = format!("{ws_base}/api/v1/ws").into_client_request().unwrap();
        bearer_ws_req.headers_mut().insert(
            "Authorization",
            format!("Bearer {}", paired.token).parse().unwrap(),
        );
        let (mut bearer_ws, _) = tokio_tungstenite::connect_async(bearer_ws_req)
            .await
            .unwrap();
        let bearer_ready: Value = serde_json::from_str(
            &tokio::time::timeout(std::time::Duration::from_secs(3), bearer_ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(bearer_ready["type"], "ready");
        let _ = bearer_ws.close(None).await;

        // 5) Paired multi-host Web switching (Host A -> paired Host B with `Authorization: Bearer`):
        //    - Non-allowlisted web Origin (`http://host-a.example:7341`) preflight WITH
        //      `Access-Control-Request-Headers: authorization` on Bearer API paths succeeds (204)
        //      with ACAO echoed, Vary: Origin, and NO `Access-Control-Allow-Credentials`.
        //    - Preflight WITHOUT `authorization`, or on non-API / unauth / LocalOwner-only paths,
        //      or with disallowed method (`DELETE`), is still rejected with 403 and NO ACAO.
        //    - Actual request from non-allowlisted Origin echoes ACAO ONLY when a valid
        //      `Authorization: Bearer <token>` authenticates as `PairedDevice` on a Bearer API
        //      path; missing token, fake token, unauth endpoint, or LocalOwner-only endpoint NEVER
        //      echoes ACAO.
        let host_a_origin = "http://host-a.example:7341";

        for api_path in ["/api/v1/state", "/api/v1/bootstrap", "/api/v1/pm/exec"] {
            let opt_ok = client
                .request(reqwest::Method::OPTIONS, format!("{base}{api_path}"))
                .header("Origin", host_a_origin)
                .header("Access-Control-Request-Method", "POST")
                .header(
                    "Access-Control-Request-Headers",
                    "authorization, content-type, if-none-match",
                )
                .send()
                .await
                .unwrap();
            assert_eq!(opt_ok.status(), 204, "Bearer preflight must allow {api_path}");
            assert_eq!(
                opt_ok
                    .headers()
                    .get("access-control-allow-origin")
                    .and_then(|v| v.to_str().ok()),
                Some(host_a_origin)
            );
            assert!(
                opt_ok
                    .headers()
                    .get("access-control-allow-credentials")
                    .is_none(),
                "must NEVER set Access-Control-Allow-Credentials"
            );
            let vary = opt_ok
                .headers()
                .get_all("vary")
                .iter()
                .filter_map(|v| v.to_str().ok())
                .collect::<Vec<_>>()
                .join(", ")
                .to_ascii_lowercase();
            assert!(vary.contains("origin"), "Vary must include Origin: {vary}");
            assert_eq!(
                opt_ok
                    .headers()
                    .get("access-control-allow-methods")
                    .and_then(|v| v.to_str().ok()),
                Some("GET, POST, OPTIONS")
            );
            let allow_hdrs = opt_ok
                .headers()
                .get("access-control-allow-headers")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            assert!(allow_hdrs.contains("authorization"));
            assert!(allow_hdrs.contains("content-type"));
        }

        // Preflight WITHOUT `authorization` MUST be rejected with 403 and no ACAO
        let opt_no_auth = client
            .request(reqwest::Method::OPTIONS, format!("{base}/api/v1/pm/exec"))
            .header("Origin", host_a_origin)
            .header("Access-Control-Request-Method", "POST")
            .header("Access-Control-Request-Headers", "content-type")
            .send()
            .await
            .unwrap();
        assert_eq!(opt_no_auth.status(), 403);
        assert!(opt_no_auth
            .headers()
            .get("access-control-allow-origin")
            .is_none());

        // Preflight WITH `authorization` on non-Bearer / unauth / LocalOwner-only paths MUST be 403
        for blocked_path in ["/", "/api/v1/health", "/api/v1/pair", "/api/v1/devices"] {
            let opt_blocked = client
                .request(reqwest::Method::OPTIONS, format!("{base}{blocked_path}"))
                .header("Origin", host_a_origin)
                .header("Access-Control-Request-Method", "GET")
                .header("Access-Control-Request-Headers", "authorization")
                .send()
                .await
                .unwrap();
            assert_eq!(
                opt_blocked.status(),
                403,
                "Bearer preflight must reject non-Bearer path {blocked_path}"
            );
            assert!(opt_blocked
                .headers()
                .get("access-control-allow-origin")
                .is_none());
        }

        // Preflight WITH `authorization` for disallowed method (`DELETE`) MUST be 403
        let opt_delete = client
            .request(reqwest::Method::OPTIONS, format!("{base}/api/v1/state"))
            .header("Origin", host_a_origin)
            .header("Access-Control-Request-Method", "DELETE")
            .header("Access-Control-Request-Headers", "authorization")
            .send()
            .await
            .unwrap();
        assert_eq!(opt_delete.status(), 403);
        assert!(opt_delete
            .headers()
            .get("access-control-allow-origin")
            .is_none());

        // Actual Bearer-authenticated GET (including gzip) & POST from Host A succeed with ACAO
        let multi_get = client
            .get(format!("{base}/api/v1/bootstrap"))
            .header("Origin", host_a_origin)
            .header("Accept-Encoding", "gzip")
            .header("Authorization", format!("Bearer {}", paired.token))
            .send()
            .await
            .unwrap();
        assert_eq!(multi_get.status(), 200);
        assert_eq!(
            multi_get
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some(host_a_origin)
        );
        assert!(multi_get
            .headers()
            .get("access-control-allow-credentials")
            .is_none());
        let get_vary = multi_get
            .headers()
            .get_all("vary")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .collect::<Vec<_>>()
            .join(", ")
            .to_ascii_lowercase();
        assert!(get_vary.contains("origin"));

        let multi_post = client
            .post(format!("{base}/api/v1/pm/exec"))
            .header("Origin", host_a_origin)
            .header("Authorization", format!("Bearer {}", paired.token))
            .json(&json!({ "args": ["status", "--json"] }))
            .send()
            .await
            .unwrap();
        assert_eq!(multi_post.status(), 200);
        assert_eq!(
            multi_post
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some(host_a_origin)
        );
        assert!(multi_post
            .headers()
            .get("access-control-allow-credentials")
            .is_none());

        // Malicious / external Origin with NO token or FAKE Bearer token -> 401 and NO ACAO!
        for fake_auth in [None, Some("Bearer invalid-fake-token")] {
            let mut req_builder = client
                .post(format!("{base}/api/v1/pm/exec"))
                .header("Origin", "http://evil.example")
                .json(&json!({ "args": ["status", "--json"] }));
            if let Some(auth) = fake_auth {
                req_builder = req_builder.header("Authorization", auth);
            }
            let denied = req_builder.send().await.unwrap();
            assert_eq!(denied.status(), 401, "auth={fake_auth:?}");
            assert!(
                denied.headers().get("access-control-allow-origin").is_none(),
                "must NOT echo ACAO on 401 (auth={fake_auth:?})"
            );
        }

        // Unauthenticated endpoint (`/api/v1/health`) and LocalOwner-only endpoint (`/api/v1/devices`)
        // MUST NOT echo ACAO for non-allowlisted Origin even with a valid Bearer token!
        let unauth_health = client
            .get(format!("{base}/api/v1/health"))
            .header("Origin", host_a_origin)
            .header("Authorization", format!("Bearer {}", paired.token))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_health.status(), 200);
        assert!(unauth_health
            .headers()
            .get("access-control-allow-origin")
            .is_none());

        let ext_devices = client
            .get(format!("{base}/api/v1/devices"))
            .header("Origin", host_a_origin)
            .header("Authorization", format!("Bearer {}", paired.token))
            .send()
            .await
            .unwrap();
        assert_eq!(ext_devices.status(), 403);
        assert!(ext_devices
            .headers()
            .get("access-control-allow-origin")
            .is_none());

        // 5b) Underscore hostname origin (e.g. `http://my_host.local:7341`, aligned with
        //     `remote.ts`): Bearer preflight & authenticated GET succeed (204 / 200 with ACAO),
        //     while unauthenticated request is still rejected as non-LocalOwner (401, no ACAO).
        let underscore_origin = "http://my_host.local:7341";
        let underscore_opt = client
            .request(reqwest::Method::OPTIONS, format!("{base}/api/v1/bootstrap"))
            .header("Origin", underscore_origin)
            .header("Access-Control-Request-Method", "GET")
            .header("Access-Control-Request-Headers", "authorization")
            .send()
            .await
            .unwrap();
        assert_eq!(underscore_opt.status(), 204);
        assert_eq!(
            underscore_opt
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some(underscore_origin)
        );
        assert!(underscore_opt
            .headers()
            .get("access-control-allow-credentials")
            .is_none());

        let underscore_unauth = client
            .get(format!("{base}/api/v1/bootstrap"))
            .header("Origin", underscore_origin)
            .send()
            .await
            .unwrap();
        assert_eq!(underscore_unauth.status(), 401);
        assert!(underscore_unauth
            .headers()
            .get("access-control-allow-origin")
            .is_none());

        let underscore_authed = client
            .get(format!("{base}/api/v1/bootstrap"))
            .header("Origin", underscore_origin)
            .header("Authorization", format!("Bearer {}", paired.token))
            .send()
            .await
            .unwrap();
        assert_eq!(underscore_authed.status(), 200);
        assert_eq!(
            underscore_authed
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some(underscore_origin)
        );
        assert!(underscore_authed
            .headers()
            .get("access-control-allow-credentials")
            .is_none());

        manager.stop().await;
    }

    #[tokio::test]
    async fn test_live_gateway_tokens_route_and_zero_trust_auth() {
        let base_env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = base_env.python else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let ledger_home = tmp.path().join("ledger");
        std::fs::create_dir_all(&ledger_home).unwrap();

        let pkg_dir = tmp.path().join("pmlib");
        std::fs::create_dir_all(&pkg_dir).unwrap();
        std::fs::write(pkg_dir.join("__init__.py"), "__version__ = '0.9.9'\n").unwrap();
        std::fs::write(
            pkg_dir.join("__main__.py"),
            r#"import json, sys
if sys.argv[1:2] == ["state"]:
    print(json.dumps({
        "home": "/tmp/ledger",
        "lang": "zh",
        "advisor": {"profile": "opus", "max_calls": 2},
        "profiles": [
            {"name": "light", "kind": "claude", "model": "sonnet", "effort": "medium"},
            {"name": "deep", "kind": "claude", "model": "fable", "effort": "high"}
        ],
        "pms": [{
            "name": "pm-dudu",
            "slug": "dudu",
            "advisor": {"profile": "deep", "max_calls": 2, "source": "project", "override": {"profile": "deep", "max_calls": 2}}
        }],
        "tasks": [],
        "events": []
    }))
else:
    print(json.dumps({
        "ok": True,
        "argv": sys.argv[1:],
        "scan_ms": 4,
        "projects": {
            "__all__": {"ranges": {}}
        }
    }))
"#,
        )
        .unwrap();

        let env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: base_env.path,
            pm_home_env: Some(ledger_home.to_string_lossy().into_owned()),
            ledger_home,
            hc_path: None,
            hc_version: None,
            python: Some(crate::shell_env::PythonRuntime {
                python_path: base_py.python_path,
                pmlib_available: true,
                pmlib_version: Some("0.9.9".to_string()),
                pythonpath: Some(tmp.path().to_path_buf()),
                pmlib_package_dir: Some(tmp.path().join("pmlib")),
                has_module_main: true,
                has_rpc_module: false,
                has_installer_module: false,
                has_quick_module: false,
                has_advisor_module: false,
                fallback_pm_py: None,
                fallback_setup_py: None,
            }),
            ..Default::default()
        };

        let core = HostCore::new_with_env(env);
        let store = GatewayStore::new(tmp.path().join("gateway-state"));
        let focus = Arc::new(DesktopFocusTracker::new());
        let manager = Arc::new(GatewayManager::new(core, store.clone(), focus));
        let cfg = GatewayConfig {
            enabled: true,
            bind_host: "127.0.0.1".to_string(),
            port: 0,
            public_origin: None,
            host_name: "tokens-host".to_string(),
        };
        store.save_config(&cfg).unwrap();
        let addr = manager.start_with_config(&cfg).await.unwrap();
        let base = format!("http://127.0.0.1:{}", addr.port());
        let client = reqwest::Client::new();

        // Unauthenticated proxied request must be rejected with 401
        let unauth = client
            .get(format!("{}/api/v1/tokens", base))
            .header("X-Forwarded-For", "203.0.113.42")
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), 401);

        // Local loopback owner succeeds with default `--all` and scoped `?scope=pm-dudu&force=true`
        let all_body: Value = client
            .get(format!("{}/api/v1/tokens", base))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(all_body["ok"], true);
        assert_eq!(all_body["argv"], json!(["tokens", "--json", "--all"]));

        let scoped_body: Value = client
            .get(format!("{}/api/v1/tokens?scope=pm-dudu&force=true", base))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(scoped_body["argv"], json!(["tokens", "--json", "pm-dudu"]));

        // `/api/v1/state` must preserve `profiles`, global `advisor`, and per-PM `advisor`
        let state_body: Value = client
            .get(format!("{}/api/v1/state", base))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(state_body["advisor"]["profile"], "opus");
        assert_eq!(state_body["profiles"].as_array().unwrap().len(), 2);
        assert_eq!(state_body["profiles"][1]["name"], "deep");
        assert_eq!(state_body["pms"][0]["advisor"]["profile"], "deep");

        manager.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_live_gateway_gzip_compression_and_etag_304_snapshots() {
        use std::os::unix::fs::PermissionsExt;

        let base_env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = base_env.python else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let ledger_home = tmp.path().join(".dudu");
        std::fs::create_dir_all(&ledger_home).unwrap();
        let state_rev_file = tmp.path().join("state-rev.txt");
        std::fs::write(&state_rev_file, "v1").unwrap();

        let pkg_dir = tmp.path().join("pmlib");
        std::fs::create_dir_all(&pkg_dir).unwrap();
        std::fs::write(pkg_dir.join("__init__.py"), "").unwrap();
        std::fs::write(
            pkg_dir.join("__main__.py"),
            format!(
                r#"import json, sys, time
cmd = sys.argv[1] if len(sys.argv) > 1 else ""
rev = open("{rev}").read().strip()
now_ms = int(time.time() * 1000)
if cmd == "state":
    tasks = [{{"id": f"t-{{i}}", "title": "Traffic diet benchmark task " + ("x" * 120), "status": rev}} for i in range(40)]
    print(json.dumps({{
        "home": "/tmp/mock",
        "lang": "zh",
        "now": f"2026-12-05 07:00:{{now_ms % 60:02d}}",
        "server_now_ms": now_ms,
        "at": now_ms,
        "pms": [{{"name": "pm-demo", "slug": "demo", "turn": {{"phase": "working", "elapsed_ms": now_ms % 10000, "idle_for_ms": now_ms % 5000}}, "turn2": {{"state": "working", "beat_age_ms": now_ms % 997, "server_now_ms": now_ms, "turn": {{"evidence": {{"hc": {{"state": "working", "obs_ms": now_ms}}}}}}}}}}],
        "tasks": tasks,
        "events": [],
    }}))
elif cmd == "tokens":
    print(json.dumps({{
        "ok": True,
        "scope": "all",
        "generated_at": f"2026-12-05 07:00:{{now_ms % 60:02d}}",
        "scan_ms": (now_ms % 50) + 1,
        "projects": {{
            "__all__": {{"ranges": {{"today": {{"kpi": {{"total_tokens": 123456, "note": "padding " * 80}}}}}}}}
        }},
    }}))
else:
    print(json.dumps({{"ok": True, "cmd": cmd, "pad": "abc" * 120}}))
"#,
                rev = state_rev_file.display()
            ),
        )
        .unwrap();

        let mock_hc = tmp.path().join("hc");
        std::fs::write(
            &mock_hc,
            r#"#!/bin/sh
if [ "$1" = "ls" ]; then
  printf '{"terminals":[{"address":"t1","name":"demo","labels":{"b":"2","a":"1","role":"worker"},"argv":["claude"],"cwd":"/tmp/demo","state":"live","created_ms":1000}],"machines":[{"name":"peer-a","state":"connected"}]}\n'
  exit 0
fi
if [ "$1" = "machine" ]; then
  printf '[{"name":"peer-a","state":"connected"}]\n'
  exit 0
fi
if [ "$1" = "exec" ]; then
  now_s=$(date +%s)
  printf '{"home":"/srv/peer-a/.dudu","lang":"zh","now":"2026-12-05 07:00:%s","server_now_ms":%s000,"pms":[{"name":"pm-remote","slug":"remote","turn2":{"state":"idle","beat_age_ms":%s,"server_now_ms":%s000}}],"tasks":[],"events":[]}\n' "$now_s" "$now_s" "$now_s" "$now_s"
  exit 0
fi
printf '{}\n'
"#,
        )
        .unwrap();
        std::fs::set_permissions(&mock_hc, std::fs::Permissions::from_mode(0o755)).unwrap();

        let env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: base_env.path,
            pm_home_env: Some(ledger_home.to_string_lossy().into_owned()),
            ledger_home,
            hc_path: Some(mock_hc),
            hc_version: Some("0.1.0".to_string()),
            python: Some(crate::shell_env::PythonRuntime {
                python_path: base_py.python_path,
                pmlib_available: true,
                pmlib_version: Some("0.9.9".to_string()),
                pythonpath: Some(tmp.path().to_path_buf()),
                pmlib_package_dir: Some(pkg_dir),
                has_module_main: true,
                has_rpc_module: false,
                has_installer_module: false,
                has_quick_module: false,
                has_advisor_module: false,
                fallback_pm_py: None,
                fallback_setup_py: None,
            }),
            ..Default::default()
        };

        let core = HostCore::new_with_env(env);
        let store = GatewayStore::new(tmp.path().join("gateway-state"));
        let focus = Arc::new(DesktopFocusTracker::new());
        let manager = Arc::new(GatewayManager::new(core.clone(), store.clone(), focus));
        let cfg = GatewayConfig {
            enabled: true,
            bind_host: "127.0.0.1".to_string(),
            port: 0,
            public_origin: None,
            host_name: "diet-host".to_string(),
        };
        store.save_config(&cfg).unwrap();
        let addr = manager.start_with_config(&cfg).await.unwrap();
        let base = format!("http://127.0.0.1:{}", addr.port());

        // Raw client with auto-decompression disabled so we inspect exact wire bytes and headers.
        let raw_client = reqwest::Client::builder()
            .no_proxy()
            .no_gzip()
            .build()
            .unwrap();

        // 1) Legacy client without Accept-Encoding receives uncompressed plaintext JSON + ETag.
        let plain_resp = raw_client
            .get(format!("{}/api/v1/state", base))
            .header("Origin", "tauri://localhost")
            .send()
            .await
            .unwrap();
        assert_eq!(plain_resp.status(), 200);
        assert!(plain_resp.headers().get("content-encoding").is_none());
        let etag_v1 = plain_resp
            .headers()
            .get("etag")
            .expect("ETag header missing")
            .to_str()
            .unwrap()
            .to_string();
        assert!(etag_v1.starts_with("W/\""));
        let plain_bytes = plain_resp.bytes().await.unwrap();
        assert!(plain_bytes.len() > 5000);

        // 2) Client with Accept-Encoding: gzip receives gzipped wire payload + Vary(Origin, accept-encoding).
        let gzip_resp = raw_client
            .get(format!("{}/api/v1/state", base))
            .header("Origin", "tauri://localhost")
            .header("Accept-Encoding", "gzip")
            .send()
            .await
            .unwrap();
        assert_eq!(gzip_resp.status(), 200);
        assert_eq!(
            gzip_resp
                .headers()
                .get("content-encoding")
                .and_then(|v| v.to_str().ok()),
            Some("gzip")
        );
        let vary_joined = gzip_resp
            .headers()
            .get_all("vary")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .collect::<Vec<_>>()
            .join(", ")
            .to_ascii_lowercase();
        assert!(vary_joined.contains("origin"), "Vary missing Origin: {vary_joined}");
        assert!(
            vary_joined.contains("accept-encoding"),
            "Vary missing accept-encoding: {vary_joined}"
        );
        assert_eq!(
            gzip_resp.headers().get("etag").and_then(|v| v.to_str().ok()),
            Some(etag_v1.as_str())
        );
        let gzip_bytes = gzip_resp.bytes().await.unwrap();
        assert!(
            gzip_bytes.len() * 4 < plain_bytes.len(),
            "expected >75% gzip savings: gzip={} plain={}",
            gzip_bytes.len(),
            plain_bytes.len()
        );

        // 3) Volatile poll-clock fields (now/server_now_ms/beat_age_ms) change on fresh backend read,
        //    yet If-None-Match STILL returns 304 Not Modified with 0 bytes and no Content-Encoding!
        core.invalidate_state_cache().await;
        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        let not_mod = raw_client
            .get(format!("{}/api/v1/state", base))
            .header("Accept-Encoding", "gzip")
            .header("If-None-Match", &etag_v1)
            .send()
            .await
            .unwrap();
        assert_eq!(not_mod.status(), 304);
        assert!(not_mod.headers().get("content-encoding").is_none());
        assert_eq!(
            not_mod.headers().get("etag").and_then(|v| v.to_str().ok()),
            Some(etag_v1.as_str())
        );
        assert_eq!(not_mod.bytes().await.unwrap().len(), 0);

        // 4) Semantic state mutation busts ETag -> returns 200 OK with new ETag.
        std::fs::write(&state_rev_file, "v2").unwrap();
        core.invalidate_state_cache().await;
        let changed = raw_client
            .get(format!("{}/api/v1/state", base))
            .header("If-None-Match", &etag_v1)
            .send()
            .await
            .unwrap();
        assert_eq!(changed.status(), 200);
        let etag_v2 = changed
            .headers()
            .get("etag")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert_ne!(etag_v1, etag_v2);

        // 5) Tokens, terminals, remote-states, and bootstrap all support ETag 304 + gzip.
        for path in [
            "/api/v1/bootstrap",
            "/api/v1/hc/terminals?all=false",
            "/api/v1/remote-states",
            "/api/v1/tokens?force=true",
        ] {
            let r1 = raw_client
                .get(format!("{}{}", base, path))
                .header("Accept-Encoding", "gzip")
                .send()
                .await
                .unwrap();
            assert_eq!(r1.status(), 200, "path={path}");
            let tag = r1
                .headers()
                .get("etag")
                .unwrap_or_else(|| panic!("missing ETag on {path}"))
                .to_str()
                .unwrap()
                .to_string();
            let _ = r1.bytes().await.unwrap();

            let r2 = raw_client
                .get(format!("{}{}", base, path))
                .header("Accept-Encoding", "gzip")
                .header("If-None-Match", &tag)
                .send()
                .await
                .unwrap();
            assert_eq!(r2.status(), 304, "expected 304 on {path}");
            assert_eq!(r2.bytes().await.unwrap().len(), 0, "expected 0 bytes on {path}");
        }

        // 6) Native Rust `net_client::gateway_http_request` transparently decompresses gzip and handles 304.
        let native_ok = crate::net_client::gateway_http_request(crate::net_client::GatewayHttpReqArgs {
            url: format!("{}/api/v1/state", base),
            method: Some("GET".to_string()),
            headers: None,
            body: None,
            timeout_ms: Some(10_000),
        })
        .await
        .unwrap();
        assert_eq!(native_ok.status, 200);
        assert!(!native_ok.headers.contains_key("content-encoding"));
        let native_etag = native_ok.headers.get("etag").cloned().unwrap();
        let parsed: Value = serde_json::from_str(&native_ok.body).unwrap();
        assert_eq!(parsed["tasks"][0]["status"], "v2");

        let mut conditional_headers = std::collections::HashMap::new();
        conditional_headers.insert("If-None-Match".to_string(), native_etag);
        let native_304 = crate::net_client::gateway_http_request(crate::net_client::GatewayHttpReqArgs {
            url: format!("{}/api/v1/state", base),
            method: Some("GET".to_string()),
            headers: Some(conditional_headers),
            body: None,
            timeout_ms: Some(10_000),
        })
        .await
        .unwrap();
        assert_eq!(native_304.status, 304);
        assert!(native_304.body.is_empty());

        manager.stop().await;
    }

    /// `/state` and `/tokens` through the snapshot caches: warmed at start,
    /// concurrent requests share one pmlib call, a ledger change or `force=true`
    /// gets a new read.
    #[cfg(unix)]
    #[tokio::test]
    async fn test_gateway_snapshot_caches_share_loads_and_follow_ledger_changes() {
        let base_env = crate::shell_env::resolve_environment().await;
        let Some(base_py) = base_env.python else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let ledger_home = tmp.path().join("ledger");
        std::fs::create_dir_all(&ledger_home).unwrap();
        let ledger_dir = ledger_home.clone();
        let rev_file = tmp.path().join("rev.txt");
        std::fs::write(&rev_file, "v1").unwrap();
        let calls_file = tmp.path().join("calls.log");

        let pkg_dir = tmp.path().join("pmlib");
        std::fs::create_dir_all(&pkg_dir).unwrap();
        std::fs::write(pkg_dir.join("__init__.py"), "").unwrap();
        std::fs::write(
            pkg_dir.join("__main__.py"),
            format!(
                r#"import json, sys, time
cmd = sys.argv[1] if len(sys.argv) > 1 else ""
with open("{calls}", "a") as f:
    f.write(cmd + "\n")
time.sleep(0.4)
rev = open("{rev}").read().strip()
if cmd == "state":
    print(json.dumps({{"home": "/tmp/mock", "rev": rev, "pms": [], "tasks": [], "events": []}}))
else:
    print(json.dumps({{"ok": True, "rev": rev, "scan_ms": 1, "projects": {{}}}}))
"#,
                calls = calls_file.display(),
                rev = rev_file.display()
            ),
        )
        .unwrap();

        let env = ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: base_env.path,
            pm_home_env: Some(ledger_home.to_string_lossy().into_owned()),
            ledger_home,
            hc_path: None,
            python: Some(crate::shell_env::PythonRuntime {
                python_path: base_py.python_path,
                pmlib_available: true,
                pmlib_version: Some("0.9.9".to_string()),
                pythonpath: Some(tmp.path().to_path_buf()),
                pmlib_package_dir: Some(pkg_dir),
                has_module_main: true,
                has_rpc_module: false,
                has_installer_module: false,
                has_quick_module: false,
                has_advisor_module: false,
                fallback_pm_py: None,
                fallback_setup_py: None,
            }),
            ..Default::default()
        };
        let count = |cmd: &str| {
            std::fs::read_to_string(&calls_file)
                .unwrap_or_default()
                .lines()
                .filter(|l| *l == cmd)
                .count()
        };
        async fn wait_until(mut ok: impl FnMut() -> bool) {
            for _ in 0..200 {
                if ok() {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            panic!("condition not reached in time");
        }

        let core = HostCore::new_with_env(env);
        let store = GatewayStore::new(tmp.path().join("gw"));
        let manager = Arc::new(GatewayManager::new(
            core.clone(),
            store,
            Arc::new(DesktopFocusTracker::new()),
        ));
        let cfg = GatewayConfig {
            enabled: true,
            bind_host: "127.0.0.1".to_string(),
            port: 0,
            public_origin: None,
            host_name: "cache-host".to_string(),
        };
        let addr = manager.start_with_config(&cfg).await.unwrap();
        let base = format!("http://{}", addr);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 1) Start-up warms state and the all-projects token scan without a request.
        wait_until(|| count("state") >= 1 && count("tokens") >= 1).await;

        // 2) A burst of concurrent /state requests after an invalidation shares one load.
        core.invalidate_state_cache().await;
        let before = count("state");
        let mut set = tokio::task::JoinSet::new();
        for _ in 0..8 {
            let client = client.clone();
            let url = format!("{}/api/v1/state", base);
            set.spawn(async move {
                let resp = client.get(url).send().await.unwrap();
                assert_eq!(resp.status(), 200);
                resp.json::<Value>().await.unwrap()
            });
        }
        while let Some(body) = set.join_next().await {
            assert_eq!(body.unwrap()["rev"], "v1");
        }
        assert_eq!(count("state"), before + 1, "8 concurrent requests, one pmlib call");

        // 3) A cached read is served without calling pmlib.
        let started = std::time::Instant::now();
        let cached: Value = client
            .get(format!("{}/api/v1/state", base))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(cached["rev"], "v1");
        assert!(started.elapsed() < std::time::Duration::from_millis(300));
        assert_eq!(count("state"), before + 1);

        // 4) A ledger change seen by the watcher: a client that refetches as soon
        //    as the event arrives gets the new state, not the cached one.
        std::fs::write(&rev_file, "v2").unwrap();
        let mut events = core.event_bus.subscribe();
        core.watcher.ensure_watching(&ledger_dir);
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        std::fs::create_dir_all(ledger_dir.join("tasks")).unwrap();
        std::fs::write(ledger_dir.join("tasks").join("t-1.json"), "{}").unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                if let Ok((_, GatewayEvent::LedgerChanged(_))) = events.recv().await {
                    break;
                }
            }
        })
        .await
        .expect("ledger watcher published no change");
        let after: Value = client
            .get(format!("{}/api/v1/state", base))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(after["rev"], "v2");

        // 5) Tokens: concurrent reads share the warmed scan; force=true runs a new one.
        let tokens_before = count("tokens");
        let (a, b) = tokio::join!(
            client.get(format!("{}/api/v1/tokens", base)).send(),
            client.get(format!("{}/api/v1/tokens", base)).send()
        );
        assert_eq!(a.unwrap().status(), 200);
        assert_eq!(b.unwrap().status(), 200);
        assert_eq!(count("tokens"), tokens_before);
        let forced: Value = client
            .get(format!("{}/api/v1/tokens?force=true", base))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(forced["rev"], "v2");
        assert_eq!(count("tokens"), tokens_before + 1);

        manager.stop().await;
    }

    #[tokio::test]
    async fn test_etag_does_not_skip_machine_or_business_keys_named_now_or_scan_ms() {
        use crate::gateway::routes::{compute_canonical_etag, VolatileFilter};

        // 1) Live /api/v1/remote-states with a peer literally named "now":
        //    mutating a task title inside machine "now" MUST return 200 (never 304),
        //    while changing volatile clock scalars inside machine "now" STILL returns 304.
        let tmp = tempfile::tempdir().unwrap();
        let cache_dir = tmp.path().join("cache");
        std::fs::create_dir_all(&cache_dir).unwrap();
        let save_remote = |title: &str, now_ms: u64| {
            let peer = json!({
                "now": format!("2026-12-05 07:30:{:02}", now_ms % 60),
                "server_now_ms": now_ms,
                "at": now_ms,
                "pms": [{
                    "name": "pm-alpha",
                    "turn": { "phase": "working", "elapsed_ms": now_ms % 5000, "idle_for_ms": now_ms % 1000 },
                    "turn2": { "beat_age_ms": now_ms % 900, "server_now_ms": now_ms, "turn": { "evidence": { "hc": { "state": "working", "obs_ms": now_ms } } } }
                }],
                "tasks": [{ "id": "t1", "title": title }],
                "events": [{ "at": "2026-12-05 07:00", "text": "hello" }],
            });
            std::fs::write(
                cache_dir.join("remote-states.json"),
                json!({ "now": peer }).to_string(),
            )
            .unwrap();
        };

        save_remote("before", 1_796_473_000_000);
        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            ledger_home: tmp.path().to_path_buf(),
            hc_path: None,
            ..Default::default()
        });
        let store = GatewayStore::new(tmp.path().join("gw"));
        let manager = Arc::new(GatewayManager::new(
            core,
            store,
            Arc::new(DesktopFocusTracker::new()),
        ));
        let cfg = GatewayConfig {
            enabled: true,
            bind_host: "127.0.0.1".to_string(),
            port: 0,
            public_origin: None,
            host_name: "etag-path-host".to_string(),
        };
        let addr = manager.start_with_config(&cfg).await.unwrap();
        let url = format!("http://{}/api/v1/remote-states", addr);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        let first = client.get(&url).send().await.unwrap();
        assert_eq!(first.status(), 200);
        let etag1 = first.headers()["etag"].to_str().unwrap().to_string();
        let body1: Value = first.json().await.unwrap();
        assert_eq!(body1["now"]["tasks"][0]["title"], "before");

        // Clock-only tick inside machine "now" still hits 304. The gateway caches
        // remote states, so drop that copy after each rewrite of the file.
        save_remote("before", 1_796_473_009_123);
        manager.drop_cached_snapshots().await;
        let clock_only = client
            .get(&url)
            .header("If-None-Match", &etag1)
            .send()
            .await
            .unwrap();
        assert_eq!(clock_only.status(), 304);

        // Task title change inside machine "now" MUST bust ETag and return 200.
        save_remote("after", 1_796_473_015_456);
        manager.drop_cached_snapshots().await;
        let mutated = client
            .get(&url)
            .header("If-None-Match", &etag1)
            .send()
            .await
            .unwrap();
        assert_eq!(mutated.status(), 200);
        let etag2 = mutated.headers()["etag"].to_str().unwrap().to_string();
        assert_ne!(etag1, etag2);
        let body2: Value = mutated.json().await.unwrap();
        assert_eq!(body2["now"]["tasks"][0]["title"], "after");

        manager.stop().await;

        // 2) Business maps with keys named `now`, `at`, `scan_ms`, `generated_at` are never skipped.
        let s1 = json!({
            "now": "2026-12-05 07:00:01",
            "server_now_ms": 1000,
            "task_numbers": { "now": 1 },
            "events": [{ "at": "2026-12-05 07:00" }]
        });
        let s2 = json!({
            "now": "2026-12-05 07:00:02",
            "server_now_ms": 2000,
            "task_numbers": { "now": 1 },
            "events": [{ "at": "2026-12-05 07:00" }]
        });
        let s3 = json!({
            "now": "2026-12-05 07:00:02",
            "server_now_ms": 2000,
            "task_numbers": { "now": 2 },
            "events": [{ "at": "2026-12-05 07:00" }]
        });
        let s4 = json!({
            "now": "2026-12-05 07:00:02",
            "server_now_ms": 2000,
            "task_numbers": { "now": 1 },
            "events": [{ "at": "2026-12-05 07:01" }]
        });
        let f_state = VolatileFilter::State { root_depth: 0 };
        assert_eq!(
            compute_canonical_etag(&s1, f_state),
            compute_canonical_etag(&s2, f_state)
        );
        assert_ne!(
            compute_canonical_etag(&s2, f_state),
            compute_canonical_etag(&s3, f_state)
        );
        assert_ne!(
            compute_canonical_etag(&s2, f_state),
            compute_canonical_etag(&s4, f_state)
        );

        let t1 = json!({
            "generated_at": "2026-12-05 07:00:01",
            "scan_ms": 10,
            "projects": { "scan_ms": { "total": 100 }, "generated_at": { "total": 200 } }
        });
        let t2 = json!({
            "generated_at": "2026-12-05 07:00:05",
            "scan_ms": 42,
            "projects": { "scan_ms": { "total": 100 }, "generated_at": { "total": 200 } }
        });
        let t3 = json!({
            "generated_at": "2026-12-05 07:00:05",
            "scan_ms": 42,
            "projects": { "scan_ms": { "total": 999 }, "generated_at": { "total": 200 } }
        });
        let f_tok = VolatileFilter::Tokens {
            wrapped_payload: false,
        };
        assert_eq!(
            compute_canonical_etag(&t1, f_tok),
            compute_canonical_etag(&t2, f_tok)
        );
        assert_ne!(
            compute_canonical_etag(&t2, f_tok),
            compute_canonical_etag(&t3, f_tok)
        );

        let w1 = json!({ "payload": t1, "degraded_machines": [] });
        let w2 = json!({ "payload": t2, "degraded_machines": [] });
        let w3 = json!({ "payload": t3, "degraded_machines": [] });
        let f_tok_wrap = VolatileFilter::Tokens {
            wrapped_payload: true,
        };
        assert_eq!(
            compute_canonical_etag(&w1, f_tok_wrap),
            compute_canonical_etag(&w2, f_tok_wrap)
        );
        assert_ne!(
            compute_canonical_etag(&w2, f_tok_wrap),
            compute_canonical_etag(&w3, f_tok_wrap)
        );
    }

    #[tokio::test]
    async fn test_gateway_status_origin_summary_and_external_key_rotation_safety() {
        use axum::routing::post as axum_post;
        use axum::{Json as AxumJson, Router as AxumRouter};

        let old_hits = Arc::new(std::sync::Mutex::new(0usize));
        let rotated_hits = Arc::new(std::sync::Mutex::new(0usize));
        let old_hits_c = old_hits.clone();
        let rotated_hits_c = rotated_hits.clone();
        let bark_app = AxumRouter::new()
            .route(
                "/OldBarkKey111111",
                axum_post(move |AxumJson(_payload): AxumJson<Value>| {
                    let c = old_hits_c.clone();
                    async move {
                        *c.lock().unwrap() += 1;
                        AxumJson(json!({ "code": 200, "message": "ok" }))
                    }
                }),
            )
            .route(
                "/RotatedBarkKey222222",
                axum_post(move |AxumJson(_payload): AxumJson<Value>| {
                    let c = rotated_hits_c.clone();
                    async move {
                        *c.lock().unwrap() += 1;
                        AxumJson(json!({ "code": 200, "message": "ok" }))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, bark_app).await;
        });

        let (_tmp, _core, gw, _gw_addr) = spawn_test_gateway().await;
        let old_url = format!("http://{}/OldBarkKey111111", addr);
        let rotated_url = format!("http://{}/RotatedBarkKey222222", addr);
        let expected_summary = format!("http://{}/***", addr);

        // 1) Initial save via explicit Replace returns origin-only summary + configured=true
        let saved_masked = gw
            .save_push_config(&PushConfigUpdate {
                enabled: Some(true),
                channel: Some("bark".to_string()),
                bark_url_update: Some(SecretFieldUpdate::Replace {
                    value: old_url.clone(),
                }),
                ..PushConfigUpdate::default()
            })
            .unwrap();
        assert_eq!(saved_masked.bark_configured, Some(true));
        assert_eq!(saved_masked.bark_url.as_deref(), Some(expected_summary.as_str()));
        assert!(!saved_masked
            .bark_url
            .as_deref()
            .unwrap_or("")
            .contains("OldBarkKey111111"));

        // 2) Modal loads status -> gets only safe origin summary
        let status_before_rotation = gw.status().await;
        assert_eq!(status_before_rotation.push_config.bark_configured, Some(true));
        assert_eq!(
            status_before_rotation.push_config.bark_url.as_deref(),
            Some(expected_summary.as_str())
        );

        // 3) Meanwhile, another CLI process rotates the Bark key on disk
        let mut rotated_disk_cfg = gw.push_engine().load_config();
        rotated_disk_cfg.bark_url = Some(rotated_url.clone());
        gw.push_engine().save_config(&rotated_disk_cfg).unwrap();

        // 4) Stale modal toggles only `notify_pm_reply` and sends `Keep`: must NOT overwrite rotated key!
        let resaved_masked = gw
            .save_push_config(&PushConfigUpdate {
                enabled: Some(true),
                notify_pm_reply: Some(true),
                channel: Some("bark".to_string()),
                bark_url_update: Some(SecretFieldUpdate::Keep),
                webhook_url_update: Some(SecretFieldUpdate::Keep),
                ..PushConfigUpdate::default()
            })
            .unwrap();
        assert!(resaved_masked.notify_pm_reply);
        assert_eq!(resaved_masked.bark_configured, Some(true));
        assert_eq!(
            gw.push_engine().load_config().bark_url.as_deref(),
            Some(rotated_url.as_str())
        );

        // 5) test_push hits the rotated key on disk, never the old key
        let test_res = gw.test_push(None).await.unwrap();
        assert!(test_res.ok);
        assert_eq!(test_res.status, 200);
        assert_eq!(*old_hits.lock().unwrap(), 0);
        assert_eq!(*rotated_hits.lock().unwrap(), 1);

        // 6) Explicit Clear removes the stored key
        let cleared = gw
            .save_push_config(&PushConfigUpdate {
                bark_url_update: Some(SecretFieldUpdate::Clear),
                ..PushConfigUpdate::default()
            })
            .unwrap();
        assert_eq!(cleared.bark_configured, Some(false));
        assert_eq!(cleared.bark_url, None);
        assert_eq!(gw.push_engine().load_config().bark_url, None);

        server.abort();
        let _ = server.await;
    }

    #[tokio::test]
    async fn test_helper_session_bearer_cors_preflight_204() {
        let (_tmp, _core, manager, addr) = spawn_test_gateway().await;
        let client = reqwest::Client::new();
        let url = format!("http://127.0.0.1:{}/api/v1/helper/session", addr.port());
        let paired_web_origin = "https://paired-web.example.org";

        // 1) Cross-origin Bearer preflight to /api/v1/helper/session returns 204 with CORS headers
        let ok_preflight = client
            .request(reqwest::Method::OPTIONS, &url)
            .header("Origin", paired_web_origin)
            .header("Access-Control-Request-Method", "POST")
            .header(
                "Access-Control-Request-Headers",
                "authorization, content-type",
            )
            .send()
            .await
            .unwrap();
        assert_eq!(ok_preflight.status(), 204);
        assert_eq!(
            ok_preflight
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some(paired_web_origin)
        );
        let allow_headers = ok_preflight
            .headers()
            .get("access-control-allow-headers")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(
            allow_headers.to_ascii_lowercase().contains("authorization"),
            "expected Authorization in allow-headers, got: {allow_headers}"
        );

        // 2) Cross-origin preflight WITHOUT Authorization header remains rejected (403)
        let denied_preflight = client
            .request(reqwest::Method::OPTIONS, &url)
            .header("Origin", paired_web_origin)
            .header("Access-Control-Request-Method", "POST")
            .header("Access-Control-Request-Headers", "content-type")
            .send()
            .await
            .unwrap();
        assert_eq!(denied_preflight.status(), 403);
        assert!(denied_preflight
            .headers()
            .get("access-control-allow-origin")
            .is_none());

        manager.stop().await;
    }

    #[tokio::test]
    async fn test_gateway_status_detects_external_local_daemon_and_recovers_bind_error() {
        let (tmp, core, external_daemon, addr) = spawn_test_gateway().await;
        let store = GatewayStore::new(tmp.path().join("gateway"));
        let mut cfg = store.load_config();
        cfg.enabled = true;
        cfg.bind_host = "127.0.0.1".to_string();
        cfg.port = addr.port();
        cfg.host_name = "Studio Mac".to_string();
        store.save_config(&cfg).unwrap();

        // Simulate desktop app GatewayManager starting on the same machine while external dudu-daemon
        // already holds the port: auto_start_if_enabled fails to bind, leaving in-process server None.
        let desktop_focus = Arc::new(DesktopFocusTracker::new());
        let desktop_mgr = GatewayManager::new(core.clone(), store.clone(), desktop_focus)
            .with_external_daemon_probe(true);
        desktop_mgr.auto_start_if_enabled().await;

        let ext_self = external_daemon.status().await;
        assert!(ext_self.running);
        assert_eq!(ext_self.daemon_mode, GatewayRuntimeMode::Embedded);

        let st_running = desktop_mgr.status().await;
        assert!(
            st_running.running,
            "desktop status should detect running external local dudu-daemon"
        );
        assert_eq!(st_running.daemon_mode, GatewayRuntimeMode::External);
        assert_eq!(
            st_running.listen_addr.as_deref(),
            Some(format!("127.0.0.1:{}", addr.port()).as_str())
        );
        assert_eq!(st_running.last_error, None);
        assert!(st_running.config.enabled);
        assert_eq!(st_running.config.bind_host, "127.0.0.1");
        assert_eq!(st_running.config.port, addr.port());
        assert_eq!(st_running.config.host_name, "Studio Mac");

        let tray_running = desktop_mgr.status_for_tray().await;
        assert!(tray_running.running);
        assert_eq!(tray_running.daemon_mode, GatewayRuntimeMode::External);
        assert_eq!(
            tray_running.listen_addr.as_deref(),
            Some(format!("127.0.0.1:{}", addr.port()).as_str())
        );

        // Once the external daemon stops, status accurately reports not running
        external_daemon.stop().await;
        tokio::time::sleep(Duration::from_millis(80)).await;

        let st_stopped = desktop_mgr.status().await;
        assert!(!st_stopped.running);
        assert_eq!(st_stopped.daemon_mode, GatewayRuntimeMode::Stopped);
        assert_eq!(st_stopped.listen_addr, None);

        let tray_stopped = desktop_mgr.status_for_tray().await;
        assert!(!tray_stopped.running);
        assert_eq!(tray_stopped.daemon_mode, GatewayRuntimeMode::Stopped);
        assert_eq!(tray_stopped.listen_addr, None);
    }

    #[tokio::test]
    async fn test_create_pair_code_rejects_loopback_without_public_origin_and_allows_tunnel() {
        let (_tmp, _core, manager, _addr) = spawn_test_gateway().await;

        // Loopback 127.0.0.1 with NO public_origin -> rejected
        manager
            .store()
            .save_config(&GatewayConfig {
                enabled: true,
                bind_host: "127.0.0.1".to_string(),
                port: 7341,
                public_origin: None,
                host_name: "test-mac".to_string(),
            })
            .unwrap();
        let err = manager.create_pair_code(None).unwrap_err();
        assert!(err.contains("127.0.0.1"));

        // Configuring a public_origin makes 127.0.0.1 reachable via tunnel
        manager
            .store()
            .save_config(&GatewayConfig {
                enabled: true,
                bind_host: "127.0.0.1".to_string(),
                port: 7341,
                public_origin: Some("https://dudu.example.com".to_string()),
                host_name: "test-mac".to_string(),
            })
            .unwrap();
        let code_info = manager.create_pair_code(None).unwrap();
        assert_eq!(code_info.base_url, "https://dudu.example.com");
        assert!(code_info.uri.contains("https%3A%2F%2Fdudu.example.com"));

        manager.stop().await;
    }

    #[tokio::test]
    async fn test_paired_device_self_unpair_revokes_only_own_token_and_rejects_local_owner() {
        let (_tmp, _core, manager, addr) = spawn_test_gateway().await;
        let base = format!("http://127.0.0.1:{}", addr.port());
        let client = reqwest::Client::new();

        // Pair Device A
        let code_a = manager.create_pair_code(Some(&base)).unwrap();
        let dev_a = manager
            .pairing_manager()
            .submit_pair_request(
                &crate::gateway::pairing::PairRequest {
                    code: code_a.code,
                    device_name: Some("Phone A".to_string()),
                },
                "test-mac",
            )
            .unwrap();

        // Pair Device B
        let code_b = manager.create_pair_code(Some(&base)).unwrap();
        let dev_b = manager
            .pairing_manager()
            .submit_pair_request(
                &crate::gateway::pairing::PairRequest {
                    code: code_b.code,
                    device_name: Some("Phone B".to_string()),
                },
                "test-mac",
            )
            .unwrap();

        // 1) Unauthenticated remote client -> 401
        let unauth = client
            .post(format!("{}/api/v1/unpair", base))
            .header("X-Forwarded-For", "203.0.113.5")
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), 401);

        // 2) Direct loopback LocalOwner without Bearer token -> 403
        let local_owner = client
            .post(format!("{}/api/v1/unpair", base))
            .send()
            .await
            .unwrap();
        assert_eq!(local_owner.status(), 403);

        // 3) Device A calls POST /api/v1/unpair with its Bearer token -> 200 & revokes Device A
        let unpair_a = client
            .post(format!("{}/api/v1/unpair", base))
            .header("X-Forwarded-For", "203.0.113.5")
            .header("Authorization", format!("Bearer {}", dev_a.token))
            .send()
            .await
            .unwrap();
        assert_eq!(unpair_a.status(), 200);
        let unpair_body: Value = unpair_a.json().await.unwrap();
        assert_eq!(unpair_body["ok"], true);
        assert_eq!(unpair_body["revoked"], true);
        assert_eq!(unpair_body["deviceId"], dev_a.device_id);

        // 4) Device A's Bearer token is immediately rejected (401)
        let after_a = client
            .get(format!("{}/api/v1/bootstrap", base))
            .header("X-Forwarded-For", "203.0.113.5")
            .header("Authorization", format!("Bearer {}", dev_a.token))
            .send()
            .await
            .unwrap();
        assert_eq!(after_a.status(), 401);

        // 5) Device B is unaffected and still authorized (200)
        let still_b = client
            .get(format!("{}/api/v1/bootstrap", base))
            .header("X-Forwarded-For", "203.0.113.6")
            .header("Authorization", format!("Bearer {}", dev_b.token))
            .send()
            .await
            .unwrap();
        assert_eq!(still_b.status(), 200);

        let remaining = manager.pairing_manager().list_devices();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, dev_b.device_id);

        manager.stop().await;
    }
}
