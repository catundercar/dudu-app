#[cfg(target_os = "macos")]
mod macos_edit;
#[cfg(target_os = "macos")]
mod macos_notify;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod env_installer;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod event_bus;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod gateway;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod hc_client;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod herdr_core;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod host_core;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod pm_stop;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod onboarding;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod os_ops;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod pmlib_bridge;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod question_answer;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod rpc_children;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod shell_env;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod tray;
pub mod types;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod watcher;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod workbench;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod workbench_pty;

pub mod net_client {
    #[derive(Debug, serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct GatewayHttpReqArgs {
        pub url: String,
        pub method: Option<String>,
        pub headers: Option<std::collections::HashMap<String, String>>,
        pub body: Option<String>,
        pub timeout_ms: Option<u64>,
    }

    #[derive(Debug, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct GatewayHttpRespPayload {
        pub status: u16,
        pub headers: std::collections::HashMap<String, String>,
        pub body: String,
    }

    fn is_cgnat_v4(ip: std::net::Ipv4Addr) -> bool {
        let [a, b, ..] = ip.octets();
        a == 100 && (64..=127).contains(&b)
    }

    fn direct_gateway(url: &reqwest::Url) -> bool {
        let Some(host) = url.host_str() else {
            return false;
        };
        let host = host.trim_end_matches('.');
        match host
            .trim_matches(&['[', ']'][..])
            .parse::<std::net::IpAddr>()
        {
            Ok(std::net::IpAddr::V4(ip)) => {
                ip.is_private() || ip.is_loopback() || ip.is_link_local() || is_cgnat_v4(ip)
            }
            Ok(std::net::IpAddr::V6(ip)) => {
                ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local()
            }
            Err(_) => !host.contains('.') || host.ends_with(".local"),
        }
    }

    #[cfg(test)]
    #[test]
    fn gateway_proxy_selection() {
        use std::net::{Ipv4Addr, Ipv6Addr};
        for host in [
            "host-a",
            "host-a.local.",
            &Ipv4Addr::LOCALHOST.to_string(),
            &format!("[{}]", Ipv6Addr::LOCALHOST),
            "100.64.0.1",
            "100.100.100.100",
            "100.127.255.254",
        ] {
            assert!(
                direct_gateway(&reqwest::Url::parse(&format!("https://{host}")).unwrap()),
                "expected direct_gateway=true for {host}"
            );
        }
        for host in ["host-a.example", "100.63.255.254", "100.128.0.1"] {
            assert!(
                !direct_gateway(&reqwest::Url::parse(&format!("https://{host}")).unwrap()),
                "expected direct_gateway=false for {host}"
            );
        }
    }

    fn shared_gateway_http_client(url: &reqwest::Url) -> Result<&'static reqwest::Client, String> {
        type ClientSlot = std::sync::OnceLock<Result<reqwest::Client, String>>;
        static DIRECT: ClientSlot = ClientSlot::new();
        static DEFAULT: ClientSlot = ClientSlot::new();
        let direct = direct_gateway(url);
        let slot = if direct { &DIRECT } else { &DEFAULT };
        slot.get_or_init(|| {
            let builder = reqwest::Client::builder().gzip(true);
            let builder = if direct { builder.no_proxy() } else { builder };
            builder
                .connect_timeout(std::time::Duration::from_secs(6))
                .timeout(std::time::Duration::from_secs(30))
                .pool_idle_timeout(std::time::Duration::from_secs(30))
                .build()
                .map_err(|err| err.to_string())
        })
        .as_ref()
        .map_err(Clone::clone)
    }

    /// Native Rust HTTP transport for iOS & Desktop remote gateway requests.
    /// Bypasses WKWebView `tauri://localhost -> http://` mixed-content/CORS blocks and opaque `Load failed` errors.
    #[tauri::command]
    pub async fn gateway_http_request(
        args: GatewayHttpReqArgs,
    ) -> Result<GatewayHttpRespPayload, String> {
        let method_str = args
            .method
            .as_deref()
            .unwrap_or("GET")
            .trim()
            .to_ascii_uppercase();
        let method = reqwest::Method::from_bytes(method_str.as_bytes())
            .map_err(|e| format!("invalid HTTP method '{}': {}", method_str, e))?;

        let url = reqwest::Url::parse(args.url.trim()).map_err(|err| err.to_string())?;
        let mut builder = shared_gateway_http_client(&url)?.request(method, url);
        if let Some(ms) = args.timeout_ms {
            let clamped = ms.clamp(150, 120_000);
            builder = builder.timeout(std::time::Duration::from_millis(clamped));
        }
        if let Some(hdrs) = args.headers {
            for (k, v) in hdrs {
                builder = builder.header(k, v);
            }
        }
        if let Some(body) = args.body {
            builder = builder.body(body);
        }

        let resp = builder
            .send()
            .await
            .map_err(|e| format!("network request failed ({}): {}", args.url, e))?;

        let status = resp.status().as_u16();
        let mut resp_headers = std::collections::HashMap::new();
        for (name, val) in resp.headers().iter() {
            let lower = name.as_str().to_ascii_lowercase();
            // `reqwest` transparently decompresses gzip responses before `.text()`, so never
            // forward stale hop-by-hop / encoding / compressed length headers into WebView `Response`.
            if matches!(
                lower.as_str(),
                "content-encoding" | "transfer-encoding" | "content-length"
            ) {
                continue;
            }
            if let Ok(s) = val.to_str() {
                resp_headers.insert(lower, s.to_string());
            }
        }
        let body = resp
            .text()
            .await
            .map_err(|e| format!("failed reading HTTP response body: {}", e))?;

        Ok(GatewayHttpRespPayload {
            status,
            headers: resp_headers,
            body,
        })
    }

    #[derive(Debug, Clone, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct DiscoveredLanGateway {
        pub url: String,
        pub ip: String,
        pub port: u16,
        pub host_name: String,
        pub mdns_host: String,
        pub paired: bool,
    }

    fn extract_rfc1918_slash24_prefixes(local_ips: &[String]) -> Vec<String> {
        let mut prefixes = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for raw in local_ips {
            let trimmed = raw.trim();
            if let Ok(ip) = trimmed.parse::<std::net::Ipv4Addr>() {
                if !ip.is_private() {
                    continue;
                }
                let octets = ip.octets();
                let prefix = format!("{}.{}.{}", octets[0], octets[1], octets[2]);
                if seen.insert(prefix.clone()) {
                    prefixes.push(prefix);
                }
            }
        }
        prefixes
    }

    /// Concurrent native Rust /24 LAN sweep for `dudu-daemon` health endpoints.
    /// Avoids slow 254-IPC JS fetch loops and bypasses system HTTP/SOCKS proxies via `.no_proxy()`.
    #[tauri::command]
    pub async fn gateway_discover_lan(
        local_ips: Vec<String>,
        port: Option<u16>,
    ) -> Result<Vec<DiscoveredLanGateway>, String> {
        let target_port = port.unwrap_or(7341);
        let prefixes = extract_rfc1918_slash24_prefixes(&local_ips);
        if prefixes.is_empty() {
            return Ok(Vec::new());
        }

        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_millis(550))
            .timeout(std::time::Duration::from_millis(900))
            .no_proxy()
            .build()
            .map_err(|e| format!("failed to build LAN discovery client: {}", e))?;

        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(64));
        let mut handles = Vec::with_capacity(prefixes.len() * 254);

        for prefix in prefixes {
            for octet in 1u8..=254u8 {
                let ip = format!("{}.{}", prefix, octet);
                let client_cloned = client.clone();
                let sem_cloned = sem.clone();
                handles.push(tokio::spawn(async move {
                    let _permit = sem_cloned.acquire_owned().await.ok()?;
                    let base_url = format!("http://{}:{}", ip, target_port);
                    let health_url = format!("{}/api/v1/health", base_url);
                    let resp = client_cloned
                        .get(&health_url)
                        .header("Accept", "application/json")
                        .send()
                        .await
                        .ok()?;
                    if !resp.status().is_success() {
                        return None;
                    }
                    let val = resp.json::<serde_json::Value>().await.ok()?;
                    if val.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                        return None;
                    }
                    let service_ok =
                        val.get("service").and_then(|v| v.as_str()) == Some("dudu-gateway");
                    let host_name_opt = val.get("hostName").and_then(|v| v.as_str());
                    let version_ok = val.get("version").and_then(|v| v.as_str()).is_some();
                    if !(service_ok || (host_name_opt.is_some() && version_ok)) {
                        return None;
                    }
                    let mdns_host = val
                        .get("mdnsHost")
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim().to_string())
                        .unwrap_or_default();
                    let host_name = host_name_opt
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| {
                            if !mdns_host.is_empty() {
                                mdns_host
                                    .strip_suffix(".local")
                                    .unwrap_or(&mdns_host)
                                    .to_string()
                            } else {
                                ip.clone()
                            }
                        });
                    let actual_port = val
                        .get("port")
                        .and_then(|v| v.as_u64())
                        .and_then(|p| u16::try_from(p).ok())
                        .unwrap_or(target_port);
                    let paired = val
                        .get("paired")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);

                    Some(DiscoveredLanGateway {
                        url: format!("http://{}:{}", ip, actual_port),
                        ip,
                        port: actual_port,
                        host_name,
                        mdns_host,
                        paired,
                    })
                }));
            }
        }

        let mut results = Vec::new();
        for handle in handles {
            if let Ok(Some(hit)) = handle.await {
                results.push(hit);
            }
        }
        results.sort_by(|a, b| {
            a.host_name
                .to_lowercase()
                .cmp(&b.host_name.to_lowercase())
                .then_with(|| a.ip.cmp(&b.ip))
        });
        Ok(results)
    }

    #[cfg(test)]
    mod tests {
        use super::extract_rfc1918_slash24_prefixes;

        #[test]
        fn rfc1918_prefix_extraction_filters_and_deduplicates() {
            let input = vec![
                "192.168.1.160".to_string(),
                "192.168.1.252".to_string(),
                "10.0.1.5".to_string(),
                "172.16.4.2".to_string(),
                "127.0.0.1".to_string(),
                "169.254.1.2".to_string(),
                "100.64.20.83".to_string(),
                "172.32.0.1".to_string(),
                "not-an-ip".to_string(),
            ];
            let prefixes = extract_rfc1918_slash24_prefixes(&input);
            assert_eq!(prefixes, vec!["192.168.1", "10.0.1", "172.16.4"]);
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn append_startup_log(line: &str) {
    use std::io::Write;
    let base = std::env::var_os("LOCALAPPDATA")
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::data_local_dir())
        .unwrap_or_else(std::env::temp_dir)
        .join("dev.dudu.app");
    if std::fs::create_dir_all(&base).is_err() {
        return;
    }
    let path = base.join("startup.log");
    const MAX_LOG_BYTES: u64 = 256 * 1024;
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > MAX_LOG_BYTES {
            let _ = std::fs::write(&path, b"--- startup.log truncated ---\n");
        }
    }
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let ts_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let _ = writeln!(f, "[{}] {}", ts_ms, line);
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod windows_recovery {
    use std::collections::VecDeque;
    use std::time::{Duration, Instant};

    pub const PROCESS_FAILED_BROWSER_EXITED: i32 = 0;
    pub const PROCESS_FAILED_RENDER_EXITED: i32 = 1;
    pub const PROCESS_FAILED_RENDER_UNRESPONSIVE: i32 = 2;
    pub const PROCESS_FAILED_FRAME_RENDER_EXITED: i32 = 3;
    pub const PROCESS_FAILED_GPU_EXITED: i32 = 6;
    pub const WEB_ERROR_OPERATION_CANCELED: i32 = 14;

    pub fn is_recoverable_process_failure(kind_code: i32) -> bool {
        matches!(
            kind_code,
            PROCESS_FAILED_RENDER_EXITED
                | PROCESS_FAILED_FRAME_RENDER_EXITED
                | PROCESS_FAILED_GPU_EXITED
        )
    }

    pub fn is_recoverable_navigation_error(status_code: i32) -> bool {
        status_code != WEB_ERROR_OPERATION_CANCELED
    }

    pub fn sanitize_startup_log_message(level: &str, message: &str) -> String {
        let normalized_level = match level.trim().to_ascii_lowercase().as_str() {
            "error" => "error",
            "warn" | "warning" => "warn",
            _ => "info",
        };
        let cleaned: String = message
            .chars()
            .map(|ch| if ch.is_control() { ' ' } else { ch })
            .take(512)
            .collect();
        format!("client[{}]: {}", normalized_level, cleaned.trim())
    }

    /// Rolling-window guard that permits automatic WebView2 recovery reloads while
    /// preventing unbounded reload loops if the host environment is permanently broken.
    pub struct ReloadBudget {
        max_attempts: usize,
        window: Duration,
        attempts: VecDeque<Instant>,
    }

    impl ReloadBudget {
        pub fn new(max_attempts: usize, window: Duration) -> Self {
            Self {
                max_attempts,
                window,
                attempts: VecDeque::with_capacity(max_attempts),
            }
        }

        pub fn try_consume_at(&mut self, now: Instant) -> bool {
            while let Some(&front) = self.attempts.front() {
                if now.saturating_duration_since(front) >= self.window {
                    self.attempts.pop_front();
                } else {
                    break;
                }
            }
            if self.attempts.len() >= self.max_attempts {
                return false;
            }
            self.attempts.push_back(now);
            true
        }
    }

    #[tauri::command]
    pub fn client_startup_log(level: String, message: String) {
        crate::append_startup_log(&sanitize_startup_log_message(&level, &message));
    }

    #[cfg(target_os = "windows")]
    pub fn install_webview2_recovery(window: &tauri::WebviewWindow) {
        use std::sync::{Arc, Mutex};
        use webview2_com::{
            Microsoft::Web::WebView2::Win32::{
                COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_WEB_ERROR_STATUS,
            },
            NavigationCompletedEventHandler, ProcessFailedEventHandler,
        };

        let budget = Arc::new(Mutex::new(ReloadBudget::new(3, Duration::from_secs(30))));
        let label = window.label().to_string();

        if let Err(err) = window.with_webview(move |webview| {
            let controller = webview.controller();
            let core = match unsafe { controller.CoreWebView2() } {
                Ok(c) => c,
                Err(e) => {
                    crate::append_startup_log(&format!(
                        "webview2_hook_err window={} stage=core err={}",
                        label, e
                    ));
                    return;
                }
            };

            let nav_budget = budget.clone();
            let nav_label = label.clone();
            let nav_handler = NavigationCompletedEventHandler::create(Box::new(
                move |sender, args| {
                    let Some(args) = args else {
                        return Ok(());
                    };
                    let mut is_success = Default::default();
                    let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                    unsafe {
                        let _ = args.IsSuccess(&mut is_success);
                        let _ = args.WebErrorStatus(&mut status);
                    }
                    if !is_success.as_bool() {
                        let code = status.0;
                        let should_reload = is_recoverable_navigation_error(code)
                            && nav_budget
                                .lock()
                                .map(|mut b| b.try_consume_at(Instant::now()))
                                .unwrap_or(false);
                        crate::append_startup_log(&format!(
                            "webview2_nav_failed window={} web_error_status={} auto_reload={}",
                            nav_label, code, should_reload
                        ));
                        if should_reload {
                            if let Some(wv) = sender {
                                let _ = unsafe { wv.Reload() };
                            }
                        }
                    }
                    Ok(())
                },
            ));
            let mut nav_token: i64 = 0;
            if let Err(e) = unsafe { core.add_NavigationCompleted(&nav_handler, &mut nav_token) } {
                crate::append_startup_log(&format!(
                    "webview2_hook_err window={} stage=nav_completed err={}",
                    label, e
                ));
            }

            let proc_budget = budget.clone();
            let proc_label = label.clone();
            let proc_handler =
                ProcessFailedEventHandler::create(Box::new(move |sender, args| {
                    let Some(args) = args else {
                        return Ok(());
                    };
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                    unsafe {
                        let _ = args.ProcessFailedKind(&mut kind);
                    }
                    let code = kind.0;
                    let should_reload = is_recoverable_process_failure(code)
                        && proc_budget
                            .lock()
                            .map(|mut b| b.try_consume_at(Instant::now()))
                            .unwrap_or(false);
                    crate::append_startup_log(&format!(
                        "webview2_process_failed window={} kind={} auto_reload={}",
                        proc_label, code, should_reload
                    ));
                    if should_reload {
                        if let Some(wv) = sender {
                            let _ = unsafe { wv.Reload() };
                        }
                    }
                    Ok(())
                }));
            let mut proc_token: i64 = 0;
            if let Err(e) = unsafe { core.add_ProcessFailed(&proc_handler, &mut proc_token) } {
                crate::append_startup_log(&format!(
                    "webview2_hook_err window={} stage=process_failed err={}",
                    label, e
                ));
            }
        }) {
            crate::append_startup_log(&format!("webview2_hook_err stage=with_webview err={}", err));
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn windows_config_bypasses_system_proxy_without_ignored_bypass_list() {
            let raw = include_str!("../tauri.windows.conf.json");
            let parsed: serde_json::Value =
                serde_json::from_str(raw).expect("tauri.windows.conf.json must be valid JSON");
            let win = parsed
                .pointer("/app/windows/0")
                .expect("windows config must define main window");

            assert_eq!(win.get("decorations").and_then(|v| v.as_bool()), Some(true));
            assert_eq!(
                win.get("titleBarStyle").and_then(|v| v.as_str()),
                Some("Visible")
            );
            assert_eq!(win.get("hiddenTitle").and_then(|v| v.as_bool()), Some(false));
            assert_eq!(
                parsed
                    .pointer("/bundle/windows/webviewInstallMode/type")
                    .and_then(|v| v.as_str()),
                Some("embedBootstrapper")
            );

            let args = win
                .get("additionalBrowserArgs")
                .and_then(|v| v.as_str())
                .expect("additionalBrowserArgs must be set");
            assert!(
                args.contains("--no-proxy-server"),
                "WebView2 must disable system proxy so http://tauri.localhost is never intercepted: {args}"
            );
            assert!(
                !(args.contains("--proxy-bypass-list") && !args.contains("--proxy-server")),
                "Chromium/WebView2 ignores --proxy-bypass-list without --proxy-server: {args}"
            );
        }

        #[test]
        fn reload_budget_bounds_rapid_retries_and_resets_after_window() {
            let start = Instant::now();
            let mut budget = ReloadBudget::new(2, Duration::from_secs(10));
            assert!(budget.try_consume_at(start));
            assert!(budget.try_consume_at(start + Duration::from_secs(1)));
            assert!(!budget.try_consume_at(start + Duration::from_secs(2)));
            assert!(budget.try_consume_at(start + Duration::from_secs(10)));
        }

        #[test]
        fn recoverable_failure_classification_matches_webview2_kinds() {
            assert!(is_recoverable_process_failure(PROCESS_FAILED_RENDER_EXITED));
            assert!(is_recoverable_process_failure(
                PROCESS_FAILED_FRAME_RENDER_EXITED
            ));
            assert!(is_recoverable_process_failure(PROCESS_FAILED_GPU_EXITED));
            assert!(!is_recoverable_process_failure(
                PROCESS_FAILED_BROWSER_EXITED
            ));
            assert!(!is_recoverable_process_failure(
                PROCESS_FAILED_RENDER_UNRESPONSIVE
            ));

            assert!(!is_recoverable_navigation_error(
                WEB_ERROR_OPERATION_CANCELED
            ));
            assert!(is_recoverable_navigation_error(5));
        }

        #[test]
        fn startup_log_sanitizer_strips_newlines_and_caps_length() {
            let long = "a\nb\rc\t".repeat(200);
            let out = sanitize_startup_log_message("ERROR", &long);
            assert!(out.starts_with("client[error]: "));
            assert!(!out.contains('\n'));
            assert!(!out.contains('\r'));
            assert!(out.len() <= "client[error]: ".len() + 512);
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop_app {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;
    use tauri::{Emitter, Manager, RunEvent, WindowEvent};
    use tokio::sync::broadcast::error::RecvError;
    use tokio::sync::watch;

    use crate::env_installer;
    use crate::event_bus::GatewayEvent;
    use crate::gateway::pairing::now_epoch_ms;
    use crate::gateway::push::{spawn_push_monitor, DesktopFocusTracker};
    use crate::gateway::GatewayManager;
    use crate::hc_client;
    use crate::host_core::HostCore;
    use crate::os_ops;
    use crate::pm_stop;
    use crate::pmlib_bridge;
    use crate::question_answer;
    use crate::tray::{self, TrayState};
    use crate::types::SessionChangedEvent;
    use crate::watcher;

    pub struct AppState {
        pub core: Arc<HostCore>,
        pub gateway: Arc<GatewayManager>,
        pub focus_tracker: Arc<DesktopFocusTracker>,
        pub tray: TrayState,
        pub shutdown_tx: watch::Sender<bool>,
        pub quitting: AtomicBool,
    }

    impl AppState {
        pub fn new(shutdown_tx: watch::Sender<bool>) -> Self {
            let core = Arc::new(HostCore::with_shutdown(shutdown_tx.clone()));
            let focus_tracker = Arc::new(DesktopFocusTracker::for_desktop_app());
            let gateway = Arc::new(GatewayManager::from_env(
                core.clone(),
                focus_tracker.clone(),
            ));
            Self {
                core,
                gateway,
                focus_tracker,
                tray: TrayState::new(),
                shutdown_tx,
                quitting: AtomicBool::new(false),
            }
        }

        pub fn cleanup_children(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
            let reap = self.core.terminate_rpc_children();
            let core = self.core.clone();
            let gateway = self.gateway.clone();
            async move {
                tokio::join!(reap, gateway.stop());
                core.transcript_watcher.stop();
                core.watcher.stop();
            }
        }
    }

    pub const APP_ZOOM_MIN: f64 = 0.5;
    pub const APP_ZOOM_MAX: f64 = 2.0;
    pub const APP_ZOOM_DEFAULT: f64 = 1.0;
    pub const MENU_ID_VIEW_ZOOM_IN: &str = "view-zoom-in";
    pub const MENU_ID_VIEW_ZOOM_OUT: &str = "view-zoom-out";
    pub const MENU_ID_VIEW_ZOOM_RESET: &str = "view-zoom-reset";

    pub fn clamp_app_zoom(zoom: f64) -> f64 {
        if !zoom.is_finite() || zoom <= 0.0 {
            return APP_ZOOM_DEFAULT;
        }
        let clamped = zoom.clamp(APP_ZOOM_MIN, APP_ZOOM_MAX);
        (clamped * 100.0).round() / 100.0
    }

    pub fn menu_id_to_zoom_action(id: &str) -> Option<&'static str> {
        match id {
            MENU_ID_VIEW_ZOOM_IN => Some("in"),
            MENU_ID_VIEW_ZOOM_OUT => Some("out"),
            MENU_ID_VIEW_ZOOM_RESET => Some("reset"),
            _ => None,
        }
    }

    #[tauri::command]
    pub fn app_set_zoom(webview: tauri::Webview, zoom: f64) -> Result<f64, String> {
        let clamped = clamp_app_zoom(zoom);
        webview
            .set_zoom(clamped)
            .map_err(|e| format!("failed setting app zoom: {e}"))?;
        Ok(clamped)
    }

    #[cfg(target_os = "macos")]
    fn build_macos_app_menu<R: tauri::Runtime>(
        handle: &tauri::AppHandle<R>,
    ) -> tauri::Result<tauri::menu::Menu<R>> {
        use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};

        let menu = Menu::default(handle)?;
        // Attach clickable Zoom items to the View menu without native key equivalents:
        // main WKWebView handles Cmd+=/Cmd+-/Cmd+0 in JS (respecting Lightbox/Terminal/IME),
        // and native child WKWebViews (embedded Browser tab) return NO from performKeyEquivalent:,
        // so binding native accelerators here would hijack embedded browser zoom shortcuts.
        if let Ok(items) = menu.items() {
            for item in items {
                if let MenuItemKind::Submenu(sub) = item {
                    if sub.text().ok().as_deref() == Some("View") {
                        let zoom_reset = MenuItem::with_id(
                            handle,
                            MENU_ID_VIEW_ZOOM_RESET,
                            "Actual Size",
                            true,
                            None::<&str>,
                        )?;
                        let zoom_in = MenuItem::with_id(
                            handle,
                            MENU_ID_VIEW_ZOOM_IN,
                            "Zoom In",
                            true,
                            None::<&str>,
                        )?;
                        let zoom_out = MenuItem::with_id(
                            handle,
                            MENU_ID_VIEW_ZOOM_OUT,
                            "Zoom Out",
                            true,
                            None::<&str>,
                        )?;
                        let sep = PredefinedMenuItem::separator(handle)?;
                        sub.prepend_items(&[&zoom_reset, &zoom_in, &zoom_out, &sep])?;
                        break;
                    }
                }
            }
        }
        Ok(menu)
    }

    // AppKit can deliver Exit directly. Its final notification must return
    // even if an IPC worker or a child process has stopped responding.
    fn wait_for_exit_cleanup(
        budget: Duration,
        cleanup: impl std::future::Future<Output = ()> + Send + 'static,
    ) {
        let (done, finished) = std::sync::mpsc::channel();
        tauri::async_runtime::spawn(async move {
            cleanup.await;
            let _ = done.send(());
        });
        if finished.recv_timeout(budget).is_err() {
            eprintln!("desktop exit cleanup did not finish within its deadline");
        }
    }

    pub fn run_desktop() {
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let app_state = AppState::new(shutdown_tx);

        let builder = tauri::Builder::default().register_uri_scheme_protocol(
            crate::workbench::preview::PREVIEW_SCHEME,
            |ctx, request| {
                let state = ctx.app_handle().state::<AppState>();
                let res = crate::workbench::preview::serve_preview_request(
                    &state.core.workbench,
                    request.uri().path(),
                );
                tauri::http::Response::builder()
                    .status(res.status)
                    .header(tauri::http::header::CONTENT_TYPE, res.content_type)
                    .header(tauri::http::header::CACHE_CONTROL, "no-store")
                    .header("x-content-type-options", "nosniff")
                    .body(res.body)
                    .unwrap_or_else(|_| {
                        tauri::http::Response::builder()
                            .status(500)
                            .body(Vec::new())
                            .unwrap()
                    })
            },
        );
        #[cfg(target_os = "macos")]
        let builder = builder
            .enable_macos_default_menu(false)
            .on_menu_event(|app_handle, event| {
                if let Some(action) = menu_id_to_zoom_action(event.id().as_ref()) {
                    let _ = app_handle.emit("app://zoom-action", action);
                }
            });
        let app = builder.manage(app_state)
            .on_page_load(|window, payload| {
                let event_name = match payload.event() {
                    tauri::webview::PageLoadEvent::Started => "Started",
                    tauri::webview::PageLoadEvent::Finished => "Finished",
                };
                crate::append_startup_log(&format!(
                    "page_load window={} event={} url={}",
                    window.label(),
                    event_name,
                    payload.url()
                ));
            })
            .setup(move |app| {
                let handle = app.handle().clone();
                let state = handle.state::<AppState>();

                let res_dir_str = match app.path().resource_dir() {
                    Ok(res_dir) => {
                        let s = res_dir.to_string_lossy().into_owned();
                        crate::shell_env::set_bundled_resource_dir(res_dir);
                        s
                    }
                    Err(e) => format!("err:{}", e),
                };
                let exe_str = std::env::current_exe()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|_| "<unknown>".to_string());
                crate::append_startup_log(&format!(
                    "setup version={} os={} arch={} exe={} resource_dir={}",
                    app.package_info().version,
                    std::env::consts::OS,
                    std::env::consts::ARCH,
                    exe_str,
                    res_dir_str
                ));

                // Seed initial focus state of the main desktop window
                if let Some(win) = handle.get_webview_window("main") {
                    if let Ok(is_focused) = win.is_focused() {
                        state.focus_tracker.set_focused(is_focused, now_epoch_ms());
                    }
                    #[cfg(target_os = "windows")]
                    {
                        let visible = win.is_visible().unwrap_or(false);
                        let size = win
                            .inner_size()
                            .map(|s| format!("{}x{}", s.width, s.height))
                            .unwrap_or_else(|_| "unknown".to_string());
                        crate::append_startup_log(&format!(
                            "window_init label=main visible={} inner_size={}",
                            visible, size
                        ));
                        crate::windows_recovery::install_webview2_recovery(&win);
                    }
                }

                // Attach desktop native child WebView host (D1) to HostCore::workbench
                let native_host = crate::workbench::host_native::create_native_page_host(
                    handle.clone(),
                    &state.core.workbench,
                );
                state.core.workbench.attach_page_host(native_host);

                // Forward decoupled EventBus notifications to Tauri GUI WebView events
                let mut bus_rx = state.core.event_bus.subscribe();
                let emit_handle = handle.clone();
                let emit_workbench = state.core.workbench.clone();
                let mut emit_shutdown = shutdown_rx.clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        tokio::select! {
                            _ = emit_shutdown.changed() => break,
                            recv = bus_rx.recv() => {
                                match recv {
                                    Ok((_seq, GatewayEvent::HcEvent(val))) => {
                                        let _ = emit_handle.emit("hc://event", val);
                                    }
                                    Ok((_seq, GatewayEvent::LedgerChanged(ev))) => {
                                        let _ = emit_handle.emit("ledger://changed", ev);
                                    }
                                    Ok((_seq, GatewayEvent::SessionChanged { scope, id, offset })) => {
                                        let _ = emit_handle.emit(
                                            "session://changed",
                                            SessionChangedEvent { scope, id, offset },
                                        );
                                    }
                                    Ok((_seq, GatewayEvent::Workbench(val))) => {
                                        let payload = emit_workbench.record_pending_event_if_unready(val);
                                        let _ = emit_handle.emit("workbench://event", payload);
                                    }
                                    Err(RecvError::Lagged(_)) => continue,
                                    Err(RecvError::Closed) => break,
                                }
                            }
                        }
                    }
                });

                if let Err(err) = tray::init_tray(&handle) {
                    eprintln!("warning: failed to initialize tray icon: {}", err);
                } else {
                    tray::spawn_daemon_status_poller(handle.clone(), shutdown_rx.clone());
                }

                // Install the application menu after window/tray setup. Its predefined Edit
                // actions route to the key window's native responder (including WKWebView).
                #[cfg(target_os = "macos")]
                app.set_menu(build_macos_app_menu(&handle)?)?;

                // Warm up environment discovery, ledger watcher, workbench control socket,
                // and optional Remote Gateway auto-start
                let warmup_handle = handle.clone();
                let warmup_core = state.core.clone();
                let warmup_gateway = state.gateway.clone();
                let warmup_shutdown = shutdown_rx.clone();
                tauri::async_runtime::spawn(async move {
                    warmup_gateway.auto_start_if_enabled().await;
                    tray::refresh_daemon_status(&warmup_handle).await;
                    let env = warmup_core.get_env().await;
                    if env.ledger_home.is_dir() {
                        warmup_core.watcher.ensure_watching(&env.ledger_home);
                    }
                    let sock_path = env.ledger_home.join("run").join("workbench.sock");
                    if let Err(err) = warmup_core
                        .workbench
                        .start_control_socket(
                            sock_path,
                            crate::workbench::HostRole::Gui,
                            warmup_shutdown,
                        )
                        .await
                    {
                        eprintln!("warning: failed to start workbench control socket: {err}");
                    }
                });

                // Start resilient `hc connect` event stream and push notification monitor
                hc_client::spawn_hc_event_stream(state.core.clone(), shutdown_rx.clone());
                spawn_push_monitor(
                    state.core.clone(),
                    state.gateway.push_engine().clone(),
                    shutdown_rx,
                );

                Ok(())
            })
            .on_window_event(|window, event| {
                if window.label() == "main" {
                    match event {
                        WindowEvent::Focused(focused) => {
                            let state = window.state::<AppState>();
                            state.focus_tracker.set_focused(*focused, now_epoch_ms());
                        }
                        #[cfg(target_os = "macos")]
                        WindowEvent::CloseRequested { api, .. } => {
                            let state = window.state::<AppState>();
                            if !state.quitting.load(Ordering::SeqCst) {
                                api.prevent_close();
                                let _ = window.hide();
                            }
                        }
                        _ => {}
                    }
                }
            })
            .invoke_handler(tauri::generate_handler![
                pmlib_bridge::app_bootstrap,
                env_installer::install_dependency,
                pmlib_bridge::pm_state,
                pmlib_bridge::pm_tokens,
                pmlib_bridge::pm_tokens_with_status,
                pmlib_bridge::pm_project_query,
                pmlib_bridge::pm_quick_query,
                pmlib_bridge::pm_helper_session,
                pmlib_bridge::pm_approval_get,
                pmlib_bridge::pm_approval_decide,
                pmlib_bridge::pm_exec,
                pmlib_bridge::pm_setup_status,
                pmlib_bridge::pm_setup_run,
                crate::onboarding::discover_agent_projects,
                crate::onboarding::onboarding_prepare_folder,
                hc_client::hc_terminals,
                hc_client::hc_read,
                hc_client::hc_send,
                hc_client::hc_keys,
                question_answer::hc_answer_question,
                hc_client::hc_interrupt,
                hc_client::hc_spawn_workbench_shell,
                hc_client::hc_verify_workbench_shell,
                hc_client::hc_close_workbench_shell,
                crate::workbench_pty::workbench_pty_open,
                crate::workbench_pty::workbench_pty_write,
                crate::workbench_pty::workbench_pty_resize,
                crate::workbench_pty::workbench_pty_close,
                watcher::transcript_watch_subscribe,
                watcher::transcript_watch_unsubscribe,
                pm_stop::pm_stop_turn,
                pm_stop::quick_stop_turn,
                pm_stop::thread_stop_turn,
                hc_client::hc_put,
                hc_client::hc_label,
                hc_client::hc_attach_remote_space,
                hc_client::pm_remote_states,
                hc_client::open_external_terminal,
                hc_client::hc_machine_list,
                hc_client::hc_machine_add,
                hc_client::hc_machine_rename,
                hc_client::hc_machine_remove,
                hc_client::hc_machine_update,
                hc_client::hc_machine_test,
                os_ops::directories::list_dirs,
                os_ops::directories::list_dir_entries,
                os_ops::pick_folder,
                os_ops::pick_files,
                os_ops::save_clipboard_image,
                os_ops::stage_attachment,
                os_ops::stage_browser_file,
                os_ops::read_local_file_base64,
                os_ops::reveal_in_finder,
                os_ops::open_in_system,
                os_ops::repo_files,
                tray::update_tray_summary,
                tray::take_pending_tray_navigate,
                tray::take_pending_tray_open_settings,
                tray::send_notification,
                crate::workbench::take_pending_workbench_events,
                crate::workbench::workbench_native_capabilities,
                crate::workbench::workbench_native_sync,
                crate::workbench::workbench_native_hide,
                crate::workbench::workbench_native_hide_all,
                crate::workbench::workbench_native_navigate,
                crate::workbench::workbench_native_reload,
                crate::workbench::workbench_native_set_zoom,
                crate::workbench::workbench_native_clear_cache,
                crate::workbench::workbench_native_console,
                crate::workbench::workbench_native_close,
                crate::workbench::workbench_native_capture_preview,
                crate::workbench::workbench_list_sessions,
                crate::workbench::workbench_capture_frame,
                crate::workbench::workbench_save_annotation_image,
                crate::workbench::workbench_lease_takeover,
                crate::workbench::workbench_lease_release,
                crate::gateway::gateway_status,
                crate::gateway::gateway_configure,
                crate::gateway::gateway_create_pair_code,
                crate::gateway::gateway_revoke_device,
                crate::gateway::gateway_save_push_config,
                crate::gateway::gateway_test_push,
                crate::net_client::gateway_http_request,
                crate::net_client::gateway_discover_lan,
                crate::windows_recovery::client_startup_log,
                app_set_zoom,
            ])
            .build(tauri::generate_context!())
            .expect("error while building dudu Tauri application");

        #[cfg(target_os = "macos")]
        let mut edit_monitor = None;
        #[cfg(target_os = "macos")]
        let mut notification_manager =
            crate::macos_notify::NotificationManager::install(app.handle());
        app.run(move |app_handle, event| match event {
            #[cfg(target_os = "macos")]
            RunEvent::Ready => {
                if let Some(window) = app_handle.get_webview_window("main") {
                    edit_monitor = crate::macos_edit::EditMonitor::install(&window);
                }
                if let Some(manager) = notification_manager.as_ref() {
                    manager.ensure_authorization_requested();
                }
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => {
                tray::show_and_focus_main_window(app_handle);
            }
            RunEvent::ExitRequested { .. } => {
                let state = app_handle.state::<AppState>();
                state.quitting.store(true, Ordering::SeqCst);
            }
            RunEvent::Exit => {
                #[cfg(target_os = "macos")]
                {
                    edit_monitor.take();
                    notification_manager.take();
                }
                let reap = app_handle.state::<AppState>().cleanup_children();
                wait_for_exit_cleanup(Duration::from_secs(1), reap);
            }
            _ => {}
        });
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn app_set_zoom_accepts_webview_not_webview_window() {
            // Must take `tauri::Webview` rather than `tauri::WebviewWindow`: once the
            // embedded workbench browser attaches a child webview via `add_child`,
            // `window.is_webview_window()` becomes false and `WebviewWindow` command
            // extraction fails with "current webview is not a WebviewWindow".
            let _cmd: fn(tauri::Webview, f64) -> Result<f64, String> = app_set_zoom;
            assert_eq!(clamp_app_zoom(1.2), 1.2);
        }

        #[test]
        fn app_zoom_clamping_bounds_and_rounds_safely() {
            assert_eq!(clamp_app_zoom(1.0), 1.0);
            assert_eq!(clamp_app_zoom(0.5), 0.5);
            assert_eq!(clamp_app_zoom(2.0), 2.0);
            assert_eq!(clamp_app_zoom(0.1), 0.5);
            assert_eq!(clamp_app_zoom(5.0), 2.0);
            assert_eq!(clamp_app_zoom(1.234), 1.23);
            assert_eq!(clamp_app_zoom(0.0), 1.0);
            assert_eq!(clamp_app_zoom(-1.0), 1.0);
            assert_eq!(clamp_app_zoom(f64::NAN), 1.0);
            assert_eq!(clamp_app_zoom(f64::INFINITY), 1.0);
        }

        #[test]
        fn view_menu_zoom_ids_map_to_expected_actions() {
            assert_eq!(menu_id_to_zoom_action(MENU_ID_VIEW_ZOOM_IN), Some("in"));
            assert_eq!(menu_id_to_zoom_action(MENU_ID_VIEW_ZOOM_OUT), Some("out"));
            assert_eq!(
                menu_id_to_zoom_action(MENU_ID_VIEW_ZOOM_RESET),
                Some("reset")
            );
            assert_eq!(menu_id_to_zoom_action("tray-open"), None);
            assert_eq!(menu_id_to_zoom_action("unknown"), None);
        }

        #[test]
        fn final_exit_returns_even_when_cleanup_needs_the_event_loop() {
            let (resume, paused) = tokio::sync::oneshot::channel::<()>();
            let (returned, callback) = std::sync::mpsc::channel();
            let (finished, cleanup) = std::sync::mpsc::channel();
            let thread = std::thread::spawn(move || {
                wait_for_exit_cleanup(Duration::from_millis(50), async move {
                    let _ = paused.await;
                    let _ = finished.send(());
                });
                let _ = returned.send(());
            });

            let result = callback.recv_timeout(Duration::from_secs(2));
            resume.send(()).unwrap();
            thread.join().unwrap();
            result.expect("the final notification must return without the worker");
            cleanup.recv_timeout(Duration::from_secs(2)).unwrap();
        }

        #[test]
        fn ios_ats_config_allows_arbitrary_loads_without_conflicting_override_keys() {
            let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
            let project_yml = manifest_dir.join("gen/apple/project.yml");
            let info_plist = manifest_dir.join("gen/apple/dudu-app_iOS/Info.plist");

            let yml_text = std::fs::read_to_string(&project_yml)
                .expect("iOS project.yml should be readable");
            let plist_text = std::fs::read_to_string(&info_plist)
                .expect("iOS Info.plist should be readable");

            assert!(
                yml_text.contains("NSAllowsArbitraryLoads: true"),
                "project.yml must enable NSAllowsArbitraryLoads"
            );
            assert!(
                plist_text.contains("<key>NSAllowsArbitraryLoads</key>"),
                "Info.plist must enable NSAllowsArbitraryLoads"
            );

            // Setting any iOS 10+ scoped ATS key alongside NSAllowsArbitraryLoads causes iOS
            // to ignore NSAllowsArbitraryLoads and reject plaintext WebSocket connections to
            // non-local subnets (e.g. CGNAT / overlay networks).
            for forbidden in [
                "NSAllowsLocalNetworking",
                "NSAllowsArbitraryLoadsInWebContent",
                "NSAllowsArbitraryLoadsForMedia",
            ] {
                assert!(
                    !yml_text.contains(forbidden),
                    "project.yml must not contain {forbidden} alongside NSAllowsArbitraryLoads"
                );
                assert!(
                    !plist_text.contains(forbidden),
                    "Info.plist must not contain {forbidden} alongside NSAllowsArbitraryLoads"
                );
            }
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub use desktop_app::AppState;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn run() {
    desktop_app::run_desktop();
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            net_client::gateway_http_request,
            net_client::gateway_discover_lan,
        ])
        .run(tauri::generate_context!())
        .expect("error while running dudu mobile application");
}
