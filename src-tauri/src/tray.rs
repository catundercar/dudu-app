use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::Value;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tokio::io::AsyncWriteExt;

use crate::gateway::pairing::now_epoch_ms;
use crate::gateway::push::extract_blocked_quick_sessions;
use crate::gateway::{GatewayRuntimeMode, GatewayStatusPayload};
use crate::hc_client::hc_terminals_core;
use crate::pmlib_bridge::pm_state_core;
use crate::types::{HcTerminal, TrayNavigateEvent, TrayOpenSettingsEvent, TrayWaitingItem};
use crate::AppState;

pub const TRAY_ID: &str = "dudu-tray";
pub const TRAY_DAEMON_POLL_INTERVAL_SECS: u64 = 12;
pub const ONLINE_CLIENT_WINDOW_MS: u64 = 5 * 60 * 1000;

#[cfg(target_os = "macos")]
const TRAY_ICON_BYTES: &[u8] = include_bytes!("../icons/tray-template.png");
#[cfg(target_os = "macos")]
const MACOS_TRAY_ICON_LOGICAL_PT: f64 = 18.0;
#[cfg(not(target_os = "macos"))]
const TRAY_ICON_BYTES: &[u8] = include_bytes!("../icons/32x32.png");

const MENU_ID_DAEMON_STATUS: &str = "tray-daemon-status";
const MENU_ID_DAEMON_CLIENTS: &str = "tray-daemon-clients";
const MENU_ID_OPEN: &str = "tray-open";
const MENU_ID_OPEN_GATEWAY_SETTINGS: &str = "tray-open-gateway-settings";
const MENU_ID_COPY_GATEWAY_URL: &str = "tray-copy-gateway-url";
const MENU_ID_REFRESH_DAEMON: &str = "tray-refresh-daemon";
const MENU_ID_QUIT: &str = "tray-quit";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayDaemonSnapshot {
    pub running: bool,
    pub mode: GatewayRuntimeMode,
    pub display_endpoint: Option<String>,
    pub copy_url: Option<String>,
    pub online_clients: usize,
    pub paired_clients: usize,
}

impl Default for TrayDaemonSnapshot {
    fn default() -> Self {
        Self {
            running: false,
            mode: GatewayRuntimeMode::Stopped,
            display_endpoint: None,
            copy_url: None,
            online_clients: 0,
            paired_clients: 0,
        }
    }
}

fn is_bogus_endpoint_token(token: &str) -> bool {
    matches!(
        token.trim().to_ascii_lowercase().as_str(),
        "undefined" | "null" | "nan"
    )
}

fn split_endpoint_host_port(raw: &str) -> Option<(&str, Option<&str>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let without_scheme = if let Some(idx) = trimmed.find("://") {
        let scheme = &trimmed[..idx];
        if scheme.is_empty() || !scheme.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')) {
            return None;
        }
        &trimmed[idx + 3..]
    } else {
        trimmed
    };

    let authority_with_userinfo = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .trim();
    if authority_with_userinfo.is_empty() {
        return None;
    }

    let authority = authority_with_userinfo
        .rsplit_once('@')
        .map(|(_, host_port)| host_port)
        .unwrap_or(authority_with_userinfo)
        .trim();
    if authority.is_empty() {
        return None;
    }

    if let Some(rest) = authority.strip_prefix('[') {
        let close = rest.find(']')?;
        let host = rest[..close].trim();
        let after = &rest[close + 1..];
        let port = if after.is_empty() {
            None
        } else {
            Some(after.strip_prefix(':')?)
        };
        return Some((host, port));
    }

    if let Some((host, port)) = authority.rsplit_once(':') {
        if !host.contains(':') {
            return Some((host.trim(), Some(port.trim())));
        }
    }

    Some((authority, None))
}

fn is_safe_endpoint_text(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || is_bogus_endpoint_token(trimmed) {
        return false;
    }

    let Some((host, port)) = split_endpoint_host_port(trimmed) else {
        return false;
    };
    if host.is_empty() || is_bogus_endpoint_token(host) {
        return false;
    }
    if let Some(p) = port {
        if p.is_empty() || p == "0" || is_bogus_endpoint_token(p) {
            return false;
        }
    }

    true
}

fn sanitize_endpoint(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| is_safe_endpoint_text(s))
        .map(str::to_string)
}

fn format_safe_host_port(host: &str, port: u16) -> Option<String> {
    if port == 0 {
        return None;
    }
    let clean_host = sanitize_endpoint(Some(host))?;
    let formatted = if clean_host.contains(':') && !clean_host.starts_with('[') {
        format!("[{}]:{}", clean_host, port)
    } else {
        format!("{}:{}", clean_host, port)
    };
    is_safe_endpoint_text(&formatted).then_some(formatted)
}

fn extract_host_port_from_url(url: &str) -> Option<String> {
    let clean = sanitize_endpoint(Some(url))?;
    let without_scheme = clean
        .strip_prefix("https://")
        .or_else(|| clean.strip_prefix("http://"))
        .unwrap_or(&clean);
    let authority = without_scheme.split('/').next().unwrap_or("").trim();
    is_safe_endpoint_text(authority).then(|| authority.to_string())
}

fn sanitize_copy_url(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim().trim_end_matches('/');
    if !is_safe_endpoint_text(trimmed) {
        return None;
    }
    Some(trimmed.to_string())
}

fn fallback_url_from_endpoint(endpoint: &str) -> Option<String> {
    let clean = sanitize_copy_url(Some(endpoint))?;
    if clean.starts_with("http://") || clean.starts_with("https://") {
        return Some(clean);
    }
    if let Some(port) = clean.strip_prefix("0.0.0.0:") {
        if !port.is_empty() && port != "0" {
            return Some(format!("http://127.0.0.1:{}", port));
        }
        return None;
    }
    if let Some(port) = clean.strip_prefix("[::]:") {
        if !port.is_empty() && port != "0" {
            return Some(format!("http://[::1]:{}", port));
        }
        return None;
    }
    Some(format!("http://{}", clean))
}

impl TrayDaemonSnapshot {
    pub fn from_gateway_status(status: &GatewayStatusPayload, now_ms: u64) -> Self {
        let paired_clients = status.devices.len();
        if !status.running {
            return Self {
                running: false,
                mode: GatewayRuntimeMode::Stopped,
                display_endpoint: None,
                copy_url: None,
                online_clients: 0,
                paired_clients,
            };
        }

        let mode = match status.daemon_mode {
            GatewayRuntimeMode::External => GatewayRuntimeMode::External,
            GatewayRuntimeMode::Embedded | GatewayRuntimeMode::Stopped => {
                GatewayRuntimeMode::Embedded
            }
        };

        let display_endpoint = sanitize_endpoint(status.listen_addr.as_deref())
            .or_else(|| format_safe_host_port(&status.config.bind_host, status.config.port))
            .or_else(|| extract_host_port_from_url(&status.recommended_url));

        let copy_url = sanitize_copy_url(Some(&status.recommended_url)).or_else(|| {
            display_endpoint
                .as_deref()
                .and_then(fallback_url_from_endpoint)
        });

        let online_clients = status
            .devices
            .iter()
            .filter(|dev| {
                let ts = if dev.last_seen_at > 0 {
                    dev.last_seen_at
                } else {
                    dev.paired_at
                };
                ts > 0 && now_ms.saturating_sub(ts) <= ONLINE_CLIENT_WINDOW_MS
            })
            .count();

        Self {
            running: true,
            mode,
            display_endpoint,
            copy_url,
            online_clients,
            paired_clients,
        }
    }
}

pub fn format_daemon_status_label(snapshot: &TrayDaemonSnapshot) -> String {
    if !snapshot.running {
        return "○ Daemon 未运行".to_string();
    }
    let mode_label = match snapshot.mode {
        GatewayRuntimeMode::External => "独立守护进程",
        GatewayRuntimeMode::Embedded | GatewayRuntimeMode::Stopped => "内置网关",
    };
    match snapshot.display_endpoint.as_deref() {
        Some(endpoint) if is_safe_endpoint_text(endpoint) => {
            format!("● Daemon 运行中 · {}（{}）", endpoint, mode_label)
        }
        _ => format!("● Daemon 运行中（{}）", mode_label),
    }
}

pub fn format_clients_summary_label(snapshot: &TrayDaemonSnapshot) -> String {
    format!(
        "客户端：{} 在线 / {} 已配对",
        snapshot.online_clients, snapshot.paired_clients
    )
}

pub fn format_tray_tooltip(snapshot: &TrayDaemonSnapshot, waiting_count: u32) -> String {
    let base = if snapshot.running {
        let mode_label = match snapshot.mode {
            GatewayRuntimeMode::External => "独立守护进程",
            GatewayRuntimeMode::Embedded | GatewayRuntimeMode::Stopped => "内置网关",
        };
        match snapshot.display_endpoint.as_deref() {
            Some(endpoint) if is_safe_endpoint_text(endpoint) => format!(
                "dudu · Daemon 运行中 · {}（{}）· 客户端 {}/{}",
                endpoint, mode_label, snapshot.online_clients, snapshot.paired_clients
            ),
            _ => format!(
                "dudu · Daemon 运行中（{}）· 客户端 {}/{}",
                mode_label, snapshot.online_clients, snapshot.paired_clients
            ),
        }
    } else {
        "dudu · Daemon 未运行".to_string()
    };

    if waiting_count > 0 {
        format!("{} · {} 等待处理", base, waiting_count)
    } else {
        base
    }
}

struct PendingNavigateState {
    listener_ready: bool,
    pending: Option<TrayNavigateEvent>,
}

struct PendingOpenSettingsState {
    listener_ready: bool,
    pending: Option<TrayOpenSettingsEvent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
struct TrayRenderState {
    waiting_count: u32,
    items: Vec<TrayWaitingItem>,
    daemon: TrayDaemonSnapshot,
}

#[derive(Debug, Clone, Default)]
struct TrayWaitingSources {
    frontend_count: u32,
    frontend_items: Vec<TrayWaitingItem>,
    backend_quick_items: Vec<TrayWaitingItem>,
}

pub fn extract_blocked_quick_tray_items(
    pm_state: Option<&Value>,
    terminals: &[HcTerminal],
) -> Vec<TrayWaitingItem> {
    extract_blocked_quick_sessions(pm_state, terminals)
        .into_iter()
        .map(|q| TrayWaitingItem {
            project: q.project,
            machine: q.machine,
            thread_id: None,
            quick_id: Some(q.quick_id),
            title: q.body,
        })
        .collect()
}

pub fn merge_waiting_summary(
    frontend_count: u32,
    frontend_items: &[TrayWaitingItem],
    backend_quick_items: &[TrayWaitingItem],
) -> (u32, Vec<TrayWaitingItem>) {
    let mut merged = frontend_items.to_vec();
    let seen_quick_ids: HashSet<&str> = frontend_items
        .iter()
        .filter_map(|item| {
            item.quick_id
                .as_deref()
                .or(item.thread_id.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .collect();

    let mut added_quick = 0u32;
    for q in backend_quick_items {
        let Some(qid) = q.quick_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        if seen_quick_ids.contains(qid) {
            continue;
        }
        merged.push(q.clone());
        added_quick = added_quick.saturating_add(1);
    }

    let total_count = frontend_count
        .saturating_add(added_quick)
        .max(merged.len() as u32);
    (total_count, merged)
}

pub struct TrayState {
    nav_targets: Mutex<HashMap<String, TrayNavigateEvent>>,
    pending_navigate: Mutex<PendingNavigateState>,
    pending_open_settings: Mutex<PendingOpenSettingsState>,
    waiting_sources: Mutex<TrayWaitingSources>,
    render_state: Mutex<TrayRenderState>,
    last_applied: Mutex<Option<TrayRenderState>>,
}

impl TrayState {
    pub fn new() -> Self {
        Self {
            nav_targets: Mutex::new(HashMap::new()),
            pending_navigate: Mutex::new(PendingNavigateState {
                listener_ready: false,
                pending: None,
            }),
            pending_open_settings: Mutex::new(PendingOpenSettingsState {
                listener_ready: false,
                pending: None,
            }),
            waiting_sources: Mutex::new(TrayWaitingSources::default()),
            render_state: Mutex::new(TrayRenderState::default()),
            last_applied: Mutex::new(None),
        }
    }

    pub fn set_targets(&self, map: HashMap<String, TrayNavigateEvent>) {
        if let Ok(mut guard) = self.nav_targets.lock() {
            *guard = map;
        }
    }

    pub fn get_target(&self, id: &str) -> Option<TrayNavigateEvent> {
        self.nav_targets
            .lock()
            .ok()
            .and_then(|g| g.get(id).cloned())
    }

    pub fn current_copy_url(&self) -> Option<String> {
        self.render_state
            .lock()
            .ok()
            .and_then(|g| g.daemon.copy_url.clone())
    }

    fn rebuild_waiting_render(&self, sources: &TrayWaitingSources) -> TrayRenderState {
        let (waiting_count, items) = merge_waiting_summary(
            sources.frontend_count,
            &sources.frontend_items,
            &sources.backend_quick_items,
        );
        if let Ok(mut guard) = self.render_state.lock() {
            guard.waiting_count = waiting_count;
            guard.items = items;
            guard.clone()
        } else {
            TrayRenderState {
                waiting_count,
                items,
                daemon: TrayDaemonSnapshot::default(),
            }
        }
    }

    fn update_waiting(&self, waiting_count: u32, items: Vec<TrayWaitingItem>) -> TrayRenderState {
        let snapshot = if let Ok(mut src) = self.waiting_sources.lock() {
            src.frontend_count = waiting_count;
            src.frontend_items = items;
            src.clone()
        } else {
            TrayWaitingSources {
                frontend_count: waiting_count,
                frontend_items: items,
                backend_quick_items: Vec::new(),
            }
        };
        self.rebuild_waiting_render(&snapshot)
    }

    fn update_backend_quick_waiting(
        &self,
        backend_quick_items: Vec<TrayWaitingItem>,
    ) -> TrayRenderState {
        let snapshot = if let Ok(mut src) = self.waiting_sources.lock() {
            src.backend_quick_items = backend_quick_items;
            src.clone()
        } else {
            TrayWaitingSources {
                backend_quick_items,
                ..TrayWaitingSources::default()
            }
        };
        self.rebuild_waiting_render(&snapshot)
    }

    fn update_daemon(&self, daemon: TrayDaemonSnapshot) -> TrayRenderState {
        if let Ok(mut guard) = self.render_state.lock() {
            guard.daemon = daemon;
            guard.clone()
        } else {
            TrayRenderState {
                daemon,
                ..TrayRenderState::default()
            }
        }
    }

    fn should_apply_render(&self, next: &TrayRenderState) -> bool {
        if let Ok(guard) = self.last_applied.lock() {
            guard.as_ref() != Some(next)
        } else {
            true
        }
    }

    fn mark_applied(&self, applied: TrayRenderState) {
        if let Ok(mut guard) = self.last_applied.lock() {
            *guard = Some(applied);
        }
    }

    /// Stashes a navigation target if the frontend has not yet attached its
    /// `tray://navigate` listener and drained pending cold-launch navigations.
    /// Once the listener is ready, returns the payload without retaining stale
    /// pending state across future WebView reloads.
    pub fn record_pending_navigate_if_unready(
        &self,
        payload: TrayNavigateEvent,
    ) -> TrayNavigateEvent {
        if let Ok(mut guard) = self.pending_navigate.lock() {
            if !guard.listener_ready {
                guard.pending = Some(payload.clone());
            }
        }
        payload
    }

    /// Marks the frontend `tray://navigate` listener as ready and drains any
    /// navigation target queued during cold launch.
    pub fn take_pending_navigate(&self) -> Option<TrayNavigateEvent> {
        if let Ok(mut guard) = self.pending_navigate.lock() {
            guard.listener_ready = true;
            guard.pending.take()
        } else {
            None
        }
    }

    /// Stashes an open-settings request if the frontend has not yet attached its
    /// `tray://open-gateway-settings` listener and drained pending cold-launch actions.
    pub fn record_pending_open_settings_if_unready(
        &self,
        payload: TrayOpenSettingsEvent,
    ) -> TrayOpenSettingsEvent {
        if let Ok(mut guard) = self.pending_open_settings.lock() {
            if !guard.listener_ready {
                guard.pending = Some(payload.clone());
            }
        }
        payload
    }

    /// Marks the frontend `tray://open-gateway-settings` listener as ready and drains
    /// any settings open request queued during cold launch.
    pub fn take_pending_open_settings(&self) -> Option<TrayOpenSettingsEvent> {
        if let Ok(mut guard) = self.pending_open_settings.lock() {
            guard.listener_ready = true;
            guard.pending.take()
        } else {
            None
        }
    }
}

pub fn emit_or_queue_navigate<R: Runtime>(app: &AppHandle<R>, payload: TrayNavigateEvent) {
    let payload = app
        .state::<AppState>()
        .tray
        .record_pending_navigate_if_unready(payload);
    let _ = app.emit("tray://navigate", payload);
}

pub fn emit_or_queue_open_settings<R: Runtime>(app: &AppHandle<R>, tab: &str) {
    let payload = TrayOpenSettingsEvent {
        tab: tab.to_string(),
    };
    let payload = app
        .state::<AppState>()
        .tray
        .record_pending_open_settings_if_unready(payload);
    let _ = app.emit("tray://open-gateway-settings", payload);
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let prefix: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{}…", prefix)
}

pub fn show_and_focus_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

async fn write_to_clipboard_command(
    program: &str,
    args: &[&str],
    text: &str,
) -> Result<(), String> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    crate::shell_env::hide_console_window(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed spawning {}: {}", program, e))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(text.as_bytes())
            .await
            .map_err(|e| format!("failed writing clipboard payload to {}: {}", program, e))?;
        let _ = stdin.shutdown().await;
    }

    match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
        Ok(Ok(status)) if status.success() => Ok(()),
        Ok(Ok(status)) => Err(format!("{} exited with status {}", program, status)),
        Ok(Err(e)) => Err(format!("failed waiting for {}: {}", program, e)),
        Err(_) => {
            let _ = child.kill().await;
            Err(format!("{} timed out", program))
        }
    }
}

pub async fn copy_text_to_clipboard(text: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        write_to_clipboard_command("/usr/bin/pbcopy", &[], text).await
    }

    #[cfg(target_os = "windows")]
    {
        write_to_clipboard_command("clip", &[], text).await
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if write_to_clipboard_command("wl-copy", &[], text).await.is_ok() {
            return Ok(());
        }
        write_to_clipboard_command("xclip", &["-selection", "clipboard"], text).await
    }
}

fn build_tray_menu<R: Runtime>(
    app: &AppHandle<R>,
    render: &TrayRenderState,
) -> Result<(Menu<R>, HashMap<String, TrayNavigateEvent>), String> {
    let menu = Menu::new(app).map_err(|e| format!("failed creating tray menu: {}", e))?;
    let mut nav_map = HashMap::new();

    // 1) Daemon live status & clients summary (read-only)
    let status_label = format_daemon_status_label(&render.daemon);
    let status_item = MenuItem::with_id(
        app,
        MENU_ID_DAEMON_STATUS,
        status_label,
        false,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    menu.append(&status_item).map_err(|e| e.to_string())?;

    let clients_label = format_clients_summary_label(&render.daemon);
    let clients_item = MenuItem::with_id(
        app,
        MENU_ID_DAEMON_CLIENTS,
        clients_label,
        false,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    menu.append(&clients_item).map_err(|e| e.to_string())?;

    let sep_daemon = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    menu.append(&sep_daemon).map_err(|e| e.to_string())?;

    // 2) Waiting threads summary (existing tray behavior preserved)
    if render.items.is_empty() && render.waiting_count == 0 {
        let empty_item = MenuItem::with_id(
            app,
            "tray-empty",
            "暂无等待处理的线程",
            false,
            None::<&str>,
        )
        .map_err(|e| e.to_string())?;
        menu.append(&empty_item).map_err(|e| e.to_string())?;
    } else {
        let header_label = format!(
            "等待处理 ({})",
            render.waiting_count.max(render.items.len() as u32)
        );
        let header_item =
            MenuItem::with_id(app, "tray-header", header_label, false, None::<&str>)
                .map_err(|e| e.to_string())?;
        menu.append(&header_item).map_err(|e| e.to_string())?;

        for (idx, item) in render.items.iter().take(20).enumerate() {
            let menu_id = format!("wait-{}", idx);
            let title_part = truncate_chars(&item.title, 48);
            let machine_opt = item
                .machine
                .as_deref()
                .map(str::trim)
                .filter(|m| !m.is_empty());
            let label = if item.quick_id.is_some() {
                let prefix = if item.project.trim().is_empty() || item.project == "quick" {
                    "Quick".to_string()
                } else {
                    format!("Quick [{}]", item.project)
                };
                match machine_opt {
                    Some(m) => format!("{} ({}) · {}", prefix, m, title_part),
                    None => format!("{} · {}", prefix, title_part),
                }
            } else {
                match machine_opt {
                    Some(m) => format!("{} ({}) · {}", item.project, m, title_part),
                    None => format!("{} · {}", item.project, title_part),
                }
            };
            let entry = MenuItem::with_id(app, &menu_id, label, true, None::<&str>)
                .map_err(|e| e.to_string())?;
            menu.append(&entry).map_err(|e| e.to_string())?;
            nav_map.insert(
                menu_id,
                TrayNavigateEvent {
                    project: item.project.clone(),
                    machine: item.machine.clone(),
                    thread_id: item.thread_id.clone(),
                    quick_id: item.quick_id.clone(),
                },
            );
        }
    }

    let sep_actions = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    menu.append(&sep_actions).map_err(|e| e.to_string())?;

    // 3) Quick actions
    let open_item = MenuItem::with_id(app, MENU_ID_OPEN, "打开 dudu 窗口", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    menu.append(&open_item).map_err(|e| e.to_string())?;

    let gateway_settings_item = MenuItem::with_id(
        app,
        MENU_ID_OPEN_GATEWAY_SETTINGS,
        "远程网关与手机连接…",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    menu.append(&gateway_settings_item)
        .map_err(|e| e.to_string())?;

    let can_copy = render.daemon.running && render.daemon.copy_url.is_some();
    let copy_url_item = MenuItem::with_id(
        app,
        MENU_ID_COPY_GATEWAY_URL,
        "复制网关地址",
        can_copy,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    menu.append(&copy_url_item).map_err(|e| e.to_string())?;

    let refresh_item = MenuItem::with_id(
        app,
        MENU_ID_REFRESH_DAEMON,
        "刷新状态",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    menu.append(&refresh_item).map_err(|e| e.to_string())?;

    let sep_quit = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    menu.append(&sep_quit).map_err(|e| e.to_string())?;

    let quit_item = MenuItem::with_id(
        app,
        MENU_ID_QUIT,
        "退出 dudu",
        true,
        Some("CmdOrCtrl+Q"),
    )
    .map_err(|e| e.to_string())?;
    menu.append(&quit_item).map_err(|e| e.to_string())?;

    Ok((menu, nav_map))
}

fn apply_render_state<R: Runtime>(
    app: &AppHandle<R>,
    render: TrayRenderState,
    force: bool,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    if !force && !state.tray.should_apply_render(&render) {
        return Ok(());
    }

    let (menu, nav_map) = build_tray_menu(app, &render)?;
    state.tray.set_targets(nav_map);

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tooltip = format_tray_tooltip(&render.daemon, render.waiting_count);
        let _ = tray.set_tooltip(Some(&tooltip));

        #[cfg(target_os = "macos")]
        {
            let title = if render.waiting_count > 0 {
                format!(" {}", render.waiting_count)
            } else {
                String::new()
            };
            let _ = tray.set_title(Some(&title));
        }

        let _ = tray.set_menu(Some(menu));
    }

    state.tray.mark_applied(render);
    Ok(())
}

pub fn apply_gateway_status<R: Runtime>(app: &AppHandle<R>, status: &GatewayStatusPayload) {
    let snapshot = TrayDaemonSnapshot::from_gateway_status(status, now_epoch_ms());
    let render = app.state::<AppState>().tray.update_daemon(snapshot);
    let _ = apply_render_state(app, render, false);
}

pub async fn refresh_daemon_status<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<AppState>();
    let gateway = state.gateway.clone();
    let core = state.core.clone();
    let status = gateway.status_for_tray().await;
    apply_gateway_status(app, &status);

    // Also keep blocked Quick sessions with unanswered questions reflected in tray waiting summary
    if let Ok(pm_state) = pm_state_core(&core).await {
        let terms = hc_terminals_core(&core, Some(false))
            .await
            .map(|p| p.terminals)
            .unwrap_or_default();
        let quick_items = extract_blocked_quick_tray_items(Some(&pm_state), &terms);
        let render = state.tray.update_backend_quick_waiting(quick_items);
        let badge_count = render.waiting_count;
        if apply_render_state(app, render, false).is_ok() {
            if let Some(win) = app.get_webview_window("main") {
                let badge = if badge_count > 0 {
                    Some(badge_count as i64)
                } else {
                    None
                };
                let _ = win.set_badge_count(badge);
            }
        }
    }
}

pub fn spawn_daemon_status_poller(
    app: AppHandle,
    mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(
            TRAY_DAEMON_POLL_INTERVAL_SECS,
        ));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => break,
                _ = interval.tick() => {
                    refresh_daemon_status(&app).await;
                }
            }
        }
    });
}

#[cfg(target_os = "macos")]
fn build_macos_tray_nsimage(
    png_bytes: &[u8],
) -> Result<objc2::rc::Retained<objc2_app_kit::NSImage>, String> {
    use objc2::AnyThread;
    use objc2_app_kit::NSImage;
    use objc2_foundation::{NSData, NSSize};

    let data = NSData::with_bytes(png_bytes);
    let image = NSImage::initWithData(NSImage::alloc(), &data)
        .ok_or_else(|| "failed decoding macOS tray NSImage from PNG bytes".to_string())?;
    let logical_size = NSSize::new(MACOS_TRAY_ICON_LOGICAL_PT, MACOS_TRAY_ICON_LOGICAL_PT);
    for rep in image.representations() {
        rep.setSize(logical_size);
    }
    image.setSize(logical_size);
    image.setTemplate(true);
    Ok(image)
}

#[cfg(target_os = "macos")]
fn apply_macos_tray_nsimage<R: Runtime>(tray: &tauri::tray::TrayIcon<R>) -> Result<(), String> {
    use objc2_app_kit::NSCellImagePosition;
    use objc2_foundation::MainThreadMarker;

    tray.with_inner_tray_icon(|inner| -> Result<(), String> {
        let Some(mtm) = MainThreadMarker::new() else {
            return Err("macOS tray NSImage update must run on the main thread".to_string());
        };
        let Some(status_item) = inner.ns_status_item() else {
            return Ok(());
        };
        let Some(button) = status_item.button(mtm) else {
            return Ok(());
        };
        let nsimage = build_macos_tray_nsimage(TRAY_ICON_BYTES)?;
        // Configure logical 18x18pt size, rep size, and template flag BEFORE attaching
        // to NSStatusBarButton so AppKit computes the status item width at 18pt instead
        // of raw 36px backing dimensions (tray-icon 0.25 calls setImage before setSize).
        button.setImagePosition(NSCellImagePosition::ImageLeft);
        button.setImage(Some(&nsimage));
        Ok(())
    })
    .map_err(|e| format!("failed dispatching macOS tray image setup: {}", e))??;

    // Trigger tray-icon's internal TrayTarget frame sync to the updated 18pt button frame.
    let _ = tray.set_title(Some(""));
    Ok(())
}

pub fn init_tray(app: &AppHandle) -> Result<(), String> {
    let icon = Image::from_bytes(TRAY_ICON_BYTES)
        .map_err(|e| format!("failed decoding tray-template.png: {}", e))?;
    let initial = TrayRenderState::default();
    let (menu, nav_map) = build_tray_menu(app, &initial)?;
    let initial_tooltip = format_tray_tooltip(&initial.daemon, initial.waiting_count);

    let tray_state = &app.state::<AppState>().tray;
    tray_state.set_targets(nav_map);
    tray_state.mark_applied(initial);

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip(&initial_tooltip)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app_handle, event| {
            let id = event.id().as_ref();
            match id {
                MENU_ID_OPEN => {
                    show_and_focus_main_window(app_handle);
                }
                MENU_ID_OPEN_GATEWAY_SETTINGS => {
                    show_and_focus_main_window(app_handle);
                    emit_or_queue_open_settings(app_handle, "pairing");
                }
                MENU_ID_COPY_GATEWAY_URL => {
                    if let Some(url) = app_handle.state::<AppState>().tray.current_copy_url() {
                        tauri::async_runtime::spawn(async move {
                            let _ = copy_text_to_clipboard(&url).await;
                        });
                    }
                }
                MENU_ID_REFRESH_DAEMON => {
                    let handle = app_handle.clone();
                    tauri::async_runtime::spawn(async move {
                        refresh_daemon_status(&handle).await;
                    });
                }
                MENU_ID_QUIT => {
                    let state = app_handle.state::<AppState>();
                    state.quitting.store(true, Ordering::SeqCst);
                    app_handle.exit(0);
                }
                other if other.starts_with("wait-") => {
                    show_and_focus_main_window(app_handle);
                    let nav = app_handle.state::<AppState>().tray.get_target(other);
                    if let Some(payload) = nav {
                        emit_or_queue_navigate(app_handle, payload);
                    }
                }
                _ => {}
            }
        });

    #[cfg(target_os = "macos")]
    {
        builder = builder.icon_as_template(true);
    }

    let tray = builder
        .build(app)
        .map_err(|e| format!("failed building tray icon: {}", e))?;

    #[cfg(target_os = "macos")]
    apply_macos_tray_nsimage(&tray)?;
    #[cfg(not(target_os = "macos"))]
    let _ = tray;

    Ok(())
}

#[tauri::command]
pub async fn update_tray_summary(
    waiting_count: u32,
    items: Vec<TrayWaitingItem>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let render = state.tray.update_waiting(waiting_count, items);
    let effective_count = render.waiting_count;
    apply_render_state(&app, render, false)?;

    if let Some(win) = app.get_webview_window("main") {
        let badge = if effective_count > 0 {
            Some(effective_count as i64)
        } else {
            None
        };
        let _ = win.set_badge_count(badge);
    }

    Ok(())
}

#[tauri::command]
pub fn take_pending_tray_navigate(state: State<'_, AppState>) -> Option<TrayNavigateEvent> {
    state.tray.take_pending_navigate()
}

#[tauri::command]
pub fn take_pending_tray_open_settings(
    state: State<'_, AppState>,
) -> Option<TrayOpenSettingsEvent> {
    state.tray.take_pending_open_settings()
}

#[tauri::command]
pub async fn send_notification(
    title: String,
    body: String,
    project: Option<String>,
    thread_id: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        crate::macos_notify::send_notification(
            &title,
            &body,
            project.as_deref(),
            thread_id.as_deref(),
        )
        .await
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (title, body, project, thread_id);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::config::GatewayConfig;
    use crate::gateway::pairing::PairedDeviceInfo;
    use crate::gateway::push::PushConfig;

    fn sample_payload(
        running: bool,
        daemon_mode: GatewayRuntimeMode,
        listen_addr: Option<&str>,
        recommended_url: &str,
        devices: Vec<PairedDeviceInfo>,
    ) -> GatewayStatusPayload {
        GatewayStatusPayload {
            running,
            daemon_mode,
            listen_addr: listen_addr.map(str::to_string),
            last_error: None,
            config: GatewayConfig {
                enabled: running,
                bind_host: "0.0.0.0".to_string(),
                port: 7341,
                public_origin: None,
                host_name: "Studio Mac".to_string(),
            },
            push_config: PushConfig::default(),
            devices,
            addresses: Vec::new(),
            recommended_url: recommended_url.to_string(),
        }
    }

    #[test]
    fn tray_notification_path_never_invokes_osascript() {
        let src = include_str!("tray.rs");
        let prod = src.split("#[cfg(test)]").next().unwrap_or(src);
        assert!(
            !prod.contains("osascript"),
            "tray.rs must not invoke osascript for notifications"
        );
        assert!(
            !prod.contains("display notification"),
            "tray.rs must not use AppleScript display notification"
        );
    }

    #[test]
    fn pending_navigate_queues_before_frontend_ready_and_does_not_replay_after() {
        let state = TrayState::new();
        let first = TrayNavigateEvent {
            project: "pm-alpha".to_string(),
            machine: None,
            thread_id: Some("task-1".to_string()),
            quick_id: None,
        };
        let second = TrayNavigateEvent {
            project: "mac-studio/pm-beta".to_string(),
            machine: None,
            thread_id: Some("mac-studio/task-2".to_string()),
            quick_id: None,
        };

        // Cold launch: clicks before frontend is ready are queued (latest wins).
        assert_eq!(
            state.record_pending_navigate_if_unready(first.clone()),
            first
        );
        assert_eq!(
            state.record_pending_navigate_if_unready(second.clone()),
            second
        );

        // Frontend mounts, subscribes to tray://navigate, and consumes pending target once.
        assert_eq!(state.take_pending_navigate(), Some(second));
        assert_eq!(state.take_pending_navigate(), None);

        // Warm clicks after listener_ready do not stash stale pending entries.
        let third = TrayNavigateEvent {
            project: "pm-gamma".to_string(),
            machine: None,
            thread_id: Some("task-3".to_string()),
            quick_id: None,
        };
        assert_eq!(
            state.record_pending_navigate_if_unready(third.clone()),
            third
        );
        assert_eq!(state.take_pending_navigate(), None);
    }

    #[test]
    fn pending_open_settings_queues_before_frontend_ready_and_drains_once() {
        let state = TrayState::new();
        let req = TrayOpenSettingsEvent {
            tab: "pairing".to_string(),
        };
        assert_eq!(
            state.record_pending_open_settings_if_unready(req.clone()),
            req
        );
        assert_eq!(state.take_pending_open_settings(), Some(req.clone()));
        assert_eq!(state.take_pending_open_settings(), None);

        // Once ready, subsequent clicks do not stay queued for future reloads.
        let next = TrayOpenSettingsEvent {
            tab: "push".to_string(),
        };
        assert_eq!(
            state.record_pending_open_settings_if_unready(next.clone()),
            next
        );
        assert_eq!(state.take_pending_open_settings(), None);
    }

    #[test]
    fn formats_external_and_embedded_daemon_status_and_clients() {
        let now_ms = 1_750_000_000_000u64;
        let devices = vec![
            PairedDeviceInfo {
                id: "dev-1".to_string(),
                name: "iPhone".to_string(),
                paired_at: now_ms - 600_000,
                last_seen_at: now_ms - 60_000, // online (1 min ago)
            },
            PairedDeviceInfo {
                id: "dev-2".to_string(),
                name: "iPad".to_string(),
                paired_at: now_ms - 10_000,
                last_seen_at: 0, // fallback to paired_at -> online
            },
            PairedDeviceInfo {
                id: "dev-3".to_string(),
                name: "Old Phone".to_string(),
                paired_at: now_ms - 3_600_000,
                last_seen_at: now_ms - 600_000, // offline (10 min ago)
            },
        ];

        let external = sample_payload(
            true,
            GatewayRuntimeMode::External,
            Some("0.0.0.0:7341"),
            "http://192.168.1.20:7341",
            devices.clone(),
        );
        let ext_snap = TrayDaemonSnapshot::from_gateway_status(&external, now_ms);
        assert!(ext_snap.running);
        assert_eq!(ext_snap.mode, GatewayRuntimeMode::External);
        assert_eq!(ext_snap.display_endpoint.as_deref(), Some("0.0.0.0:7341"));
        assert_eq!(
            ext_snap.copy_url.as_deref(),
            Some("http://192.168.1.20:7341")
        );
        assert_eq!(ext_snap.online_clients, 2);
        assert_eq!(ext_snap.paired_clients, 3);
        assert_eq!(
            format_daemon_status_label(&ext_snap),
            "● Daemon 运行中 · 0.0.0.0:7341（独立守护进程）"
        );
        assert_eq!(
            format_clients_summary_label(&ext_snap),
            "客户端：2 在线 / 3 已配对"
        );
        assert_eq!(
            format_tray_tooltip(&ext_snap, 0),
            "dudu · Daemon 运行中 · 0.0.0.0:7341（独立守护进程）· 客户端 2/3"
        );
        assert_eq!(
            format_tray_tooltip(&ext_snap, 2),
            "dudu · Daemon 运行中 · 0.0.0.0:7341（独立守护进程）· 客户端 2/3 · 2 等待处理"
        );

        let embedded = sample_payload(
            true,
            GatewayRuntimeMode::Embedded,
            Some("127.0.0.1:7341"),
            "http://127.0.0.1:7341",
            vec![devices[0].clone()],
        );
        let emb_snap = TrayDaemonSnapshot::from_gateway_status(&embedded, now_ms);
        assert_eq!(emb_snap.mode, GatewayRuntimeMode::Embedded);
        assert_eq!(
            format_daemon_status_label(&emb_snap),
            "● Daemon 运行中 · 127.0.0.1:7341（内置网关）"
        );
        assert_eq!(
            format_clients_summary_label(&emb_snap),
            "客户端：1 在线 / 1 已配对"
        );
    }

    #[test]
    fn stopped_daemon_reports_clean_offline_state_and_disables_copy_url() {
        let now_ms = 1_750_000_000_000u64;
        let devices = vec![PairedDeviceInfo {
            id: "dev-1".to_string(),
            name: "iPhone".to_string(),
            paired_at: now_ms - 30_000,
            last_seen_at: now_ms - 5_000,
        }];
        let stopped = sample_payload(
            false,
            GatewayRuntimeMode::Stopped,
            None,
            "http://127.0.0.1:7341",
            devices,
        );
        let snap = TrayDaemonSnapshot::from_gateway_status(&stopped, now_ms);
        assert!(!snap.running);
        assert_eq!(snap.mode, GatewayRuntimeMode::Stopped);
        assert_eq!(snap.display_endpoint, None);
        assert_eq!(snap.copy_url, None);
        assert_eq!(snap.online_clients, 0);
        assert_eq!(snap.paired_clients, 1);
        assert_eq!(format_daemon_status_label(&snap), "○ Daemon 未运行");
        assert_eq!(
            format_clients_summary_label(&snap),
            "客户端：0 在线 / 1 已配对"
        );
        assert_eq!(format_tray_tooltip(&snap, 0), "dudu · Daemon 未运行");
        assert_eq!(
            format_tray_tooltip(&snap, 3),
            "dudu · Daemon 未运行 · 3 等待处理"
        );
    }

    #[test]
    fn rejects_undefined_null_and_port_zero_endpoints_and_rewrites_wildcard_copy_fallback() {
        let now_ms = 1_750_000_000_000u64;

        // Corrupted listen_addr & recommended_url must never leak "undefined" or ":0"
        let mut malformed = sample_payload(
            true,
            GatewayRuntimeMode::External,
            Some("undefined:undefined"),
            "http://undefined:undefined",
            Vec::new(),
        );
        malformed.config.bind_host = "undefined".to_string();
        malformed.config.port = 0;

        let bad_snap = TrayDaemonSnapshot::from_gateway_status(&malformed, now_ms);
        assert_eq!(bad_snap.display_endpoint, None);
        assert_eq!(bad_snap.copy_url, None);
        let label = format_daemon_status_label(&bad_snap);
        let tip = format_tray_tooltip(&bad_snap, 0);
        assert_eq!(label, "● Daemon 运行中（独立守护进程）");
        assert!(!label.to_ascii_lowercase().contains("undefined"));
        assert!(!tip.to_ascii_lowercase().contains("undefined"));

        // Wildcard 0.0.0.0:7341 with empty recommended_url falls back to loopback http://127.0.0.1:7341
        let wildcard = sample_payload(
            true,
            GatewayRuntimeMode::Embedded,
            Some("0.0.0.0:7341"),
            "",
            Vec::new(),
        );
        let wild_snap = TrayDaemonSnapshot::from_gateway_status(&wildcard, now_ms);
        assert_eq!(wild_snap.display_endpoint.as_deref(), Some("0.0.0.0:7341"));
        assert_eq!(
            wild_snap.copy_url.as_deref(),
            Some("http://127.0.0.1:7341")
        );

        // Bogus single tokens ("nan", "null", "undefined", ":0") must still be rejected
        for bad in [
            "nan",
            "NaN:7341",
            "http://nan:7341",
            "127.0.0.1:NaN",
            "http://127.0.0.1:nan",
            "null:7341",
            "http://null",
            "127.0.0.1:null",
            "http://undefined:7341",
            "127.0.0.1:0",
            "[::1]:0",
        ] {
            assert!(
                !is_safe_endpoint_text(bad),
                "expected bogus endpoint '{}' to be rejected",
                bad
            );
        }
    }

    #[test]
    fn allows_legitimate_domains_containing_nan_or_null_substrings() {
        let now_ms = 1_750_000_000_000u64;

        for url in [
            "https://nano.example.com",
            "https://finance.example.com",
            "https://tenant.example.com:7341",
        ] {
            assert!(
                is_safe_endpoint_text(url),
                "legitimate domain '{}' must pass endpoint safety check",
                url
            );

            let payload = sample_payload(
                true,
                GatewayRuntimeMode::External,
                Some("0.0.0.0:7341"),
                url,
                Vec::new(),
            );
            let snap = TrayDaemonSnapshot::from_gateway_status(&payload, now_ms);
            assert_eq!(snap.copy_url.as_deref(), Some(url));
        }

        // Also verify fallback display_endpoint extraction from https://nano.example.com and https://finance.example.com
        let mut nano_only = sample_payload(
            true,
            GatewayRuntimeMode::External,
            None,
            "https://nano.example.com",
            Vec::new(),
        );
        nano_only.config.bind_host = "".to_string();
        nano_only.config.port = 0;
        let nano_snap = TrayDaemonSnapshot::from_gateway_status(&nano_only, now_ms);
        assert_eq!(
            nano_snap.display_endpoint.as_deref(),
            Some("nano.example.com")
        );
        assert_eq!(
            nano_snap.copy_url.as_deref(),
            Some("https://nano.example.com")
        );
    }

    #[test]
    fn render_state_dedupes_identical_daemon_updates_while_preserving_waiting_items() {
        let state = TrayState::new();
        let waiting = vec![TrayWaitingItem {
            project: "pm-alpha".to_string(),
            machine: None,
            thread_id: Some("t-1".to_string()),
            quick_id: None,
            title: "Review PR".to_string(),
        }];
        let r1 = state.update_waiting(1, waiting.clone());
        assert!(state.should_apply_render(&r1));
        state.mark_applied(r1.clone());
        assert!(!state.should_apply_render(&r1));

        let snap = TrayDaemonSnapshot {
            running: true,
            mode: GatewayRuntimeMode::External,
            display_endpoint: Some("127.0.0.1:7341".to_string()),
            copy_url: Some("http://127.0.0.1:7341".to_string()),
            online_clients: 1,
            paired_clients: 2,
        };
        let r2 = state.update_daemon(snap.clone());
        assert_eq!(r2.waiting_count, 1);
        assert_eq!(r2.items, waiting);
        assert!(state.should_apply_render(&r2));
        state.mark_applied(r2.clone());

        // Identical daemon snapshot on next poll tick is skipped
        let r3 = state.update_daemon(snap);
        assert!(!state.should_apply_render(&r3));
        assert_eq!(
            state.current_copy_url().as_deref(),
            Some("http://127.0.0.1:7341")
        );
    }

    #[test]
    fn tray_merges_blocked_quick_sessions_and_deduplicates_frontend_items() {
        let pm_state = serde_json::json!({
            "quick_sessions": [
                {
                    "id": "q-20260101-tr1",
                    "title": "Blocked quick 1",
                    "status": "blocked",
                    "project_slug": "alpha",
                    "question": { "question": "Approve rollout?" }
                },
                {
                    "id": "q-20260101-tr2",
                    "title": "Blocked quick 2",
                    "status": "blocked",
                    "question": { "question": "Choose port?" }
                }
            ]
        });
        let backend_quick = extract_blocked_quick_tray_items(Some(&pm_state), &[]);
        assert_eq!(backend_quick.len(), 2);

        let state = TrayState::new();
        let frontend_items = vec![
            TrayWaitingItem {
                project: "alpha".to_string(),
                machine: None,
                thread_id: Some("t-10".to_string()),
                quick_id: None,
                title: "Blocked task".to_string(),
            },
            // Frontend already included q-20260101-tr1 -> must not double count
            TrayWaitingItem {
                project: "alpha".to_string(),
                machine: None,
                thread_id: None,
                quick_id: Some("q-20260101-tr1".to_string()),
                title: "Approve rollout?".to_string(),
            },
        ];

        let _ = state.update_waiting(2, frontend_items);
        let merged = state.update_backend_quick_waiting(backend_quick);
        assert_eq!(merged.waiting_count, 3);
        assert_eq!(merged.items.len(), 3);
        assert_eq!(merged.items[2].quick_id.as_deref(), Some("q-20260101-tr2"));
        assert_eq!(merged.items[2].title, "Choose port?");
    }

    #[test]
    fn tray_icon_asset_decodes_as_crisp_dudu_template_icon() {
        let icon = Image::from_bytes(TRAY_ICON_BYTES)
            .expect("embedded tray icon PNG must decode cleanly");
        let w = icon.width();
        let h = icon.height();
        assert!(w >= 32 && h >= 32, "tray icon must be at least 32x32, got {}x{}", w, h);
        assert_eq!(w, h, "tray icon must be square");

        #[cfg(target_os = "macos")]
        {
            // tray-icon renders macOS status bar icons at 18pt height -> 36x36 is exact 2x Retina.
            assert_eq!((w, h), (36, 36), "macOS tray template icon should be 36x36 (18pt @2x)");

            let rgba = icon.rgba();
            assert_eq!(rgba.len(), (w * h * 4) as usize);

            let alpha_at = |x: u32, y: u32| rgba[((y * w + x) * 4 + 3) as usize];

            // Pure black + alpha monochrome silhouette for NSImage.setTemplate(true)
            let mut opaque_count = 0usize;
            for chunk in rgba.chunks_exact(4) {
                assert_eq!(
                    (chunk[0], chunk[1], chunk[2]),
                    (0, 0, 0),
                    "macOS template icon pixels must be pure black with alpha mask only"
                );
                if chunk[3] > 200 {
                    opaque_count += 1;
                }
            }
            assert!(
                opaque_count > 100 && opaque_count < ((w * h) as usize) / 2,
                "template silhouette should have balanced coverage, got {} opaque px",
                opaque_count
            );

            // Outer 2px border must stay fully transparent (1pt breathing room, no clipping)
            let mut min_x = w;
            let mut max_x = 0u32;
            let mut min_y = h;
            let mut max_y = 0u32;
            for y in 0..h {
                for x in 0..w {
                    if alpha_at(x, y) > 0 {
                        min_x = min_x.min(x);
                        max_x = max_x.max(x);
                        min_y = min_y.min(y);
                        max_y = max_y.max(y);
                    }
                }
            }
            assert!(
                min_x >= 2 && max_x <= w - 3,
                "horizontal breathing room must be >=2px (1pt) per side, got x=[{}, {}]",
                min_x,
                max_x
            );
            let glyph_w_px = max_x - min_x + 1;
            let glyph_h_px = max_y - min_y + 1;
            // At 2x Retina (36px = 18pt): glyph is 32x28px = 16x14pt, with 4px (2pt)
            // transparent padding above and below.
            assert_eq!(
                (glyph_w_px, glyph_h_px),
                (32, 28),
                "visual glyph should be 16x14pt (32x28px @2x)"
            );
            assert_eq!(
                (min_y, (h - 1) - max_y),
                (4, 4),
                "glyph must keep 2pt (4px @2x) vertical padding top and bottom"
            );
            // Centered horizontally inside the 36x36 canvas
            assert_eq!(
                min_x,
                (w - 1) - max_x,
                "glyph must be horizontally centered inside 36x36 canvas"
            );

            // dudu emblem geometry: two separated upper eye dots with transparent gap at center,
            // plus lower double-U stroke across center stem
            assert_eq!(
                alpha_at(w / 2, 7),
                0,
                "center between the two upper eye dots must be transparent"
            );
            assert!(
                alpha_at(11, 7) > 200 && alpha_at(w - 1 - 11, 7) > 200,
                "left and right upper eye dots must be opaque"
            );
            assert!(
                alpha_at(w / 2, 22) > 200,
                "center vertical stem of lower double-U must be opaque"
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_tray_icon_png_phys_and_nsimage_render_as_18pt_retina_template() {
        use objc2::AnyThread;
        use objc2_app_kit::NSImage;
        use objc2_foundation::NSData;

        // 1) PNG pHYs chunk must declare 144 DPI (~5669 px/m, meter unit=1) so any native
        //    macOS NSImage/ImageIO loader decodes the 36x36px PNG as 18x18pt @2x automatically.
        let phys_pos = TRAY_ICON_BYTES
            .windows(4)
            .position(|w| w == b"pHYs")
            .expect("tray-template.png must include a pHYs DPI chunk for @2x Retina sizing");
        let x_ppu = u32::from_be_bytes(
            TRAY_ICON_BYTES[phys_pos + 4..phys_pos + 8]
                .try_into()
                .unwrap(),
        );
        let y_ppu = u32::from_be_bytes(
            TRAY_ICON_BYTES[phys_pos + 8..phys_pos + 12]
                .try_into()
                .unwrap(),
        );
        let unit = TRAY_ICON_BYTES[phys_pos + 12];
        assert_eq!(unit, 1, "PNG pHYs unit must be meters (1)");
        assert!(
            (5668..=5670).contains(&x_ppu) && (5668..=5670).contains(&y_ppu),
            "PNG pHYs must declare 144 DPI (~5669 px/m), got {}x{}",
            x_ppu,
            y_ppu
        );

        // 2) Raw NSImage::initWithData (without manual setSize) must already report 18x18pt
        //    with a 36x36px backing representation.
        let raw_data = NSData::with_bytes(TRAY_ICON_BYTES);
        let raw_image = NSImage::initWithData(NSImage::alloc(), &raw_data)
            .expect("NSImage::initWithData must decode tray-template.png");
        let raw_size = raw_image.size();
        assert!(
            (raw_size.width - MACOS_TRAY_ICON_LOGICAL_PT).abs() < 0.01
                && (raw_size.height - MACOS_TRAY_ICON_LOGICAL_PT).abs() < 0.01,
            "raw NSImage logical size must be 18x18pt, got {}x{}",
            raw_size.width,
            raw_size.height
        );

        // 3) build_macos_tray_nsimage must return an 18x18pt template NSImage backed by 36x36px.
        let image = build_macos_tray_nsimage(TRAY_ICON_BYTES)
            .expect("build_macos_tray_nsimage must succeed");
        assert!(image.isTemplate(), "macOS tray NSImage must be a template image");
        let size = image.size();
        assert_eq!(size.width, MACOS_TRAY_ICON_LOGICAL_PT);
        assert_eq!(size.height, MACOS_TRAY_ICON_LOGICAL_PT);

        let reps = image.representations();
        assert!(
            !reps.is_empty(),
            "macOS tray NSImage must contain at least one NSImageRep"
        );
        let rep = reps.objectAtIndex(0);
        assert_eq!(rep.pixelsWide(), 36, "Retina @2x backing width must be 36px");
        assert_eq!(rep.pixelsHigh(), 36, "Retina @2x backing height must be 36px");
        let rep_size = rep.size();
        assert_eq!(rep_size.width, MACOS_TRAY_ICON_LOGICAL_PT);
        assert_eq!(rep_size.height, MACOS_TRAY_ICON_LOGICAL_PT);
    }
}
