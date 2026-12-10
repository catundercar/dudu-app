use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::broadcast::error::RecvError;

use crate::event_bus::GatewayEvent;
use crate::gateway::pairing::{
    extract_bearer_token, extract_origin_header, extract_single_host_header, is_allowed_origin,
    is_local_owner, is_trusted_local_origin, now_epoch_ms, OriginHeader,
};
use crate::gateway::routes::GatewayHttpState;
use crate::workbench_pty::PtyOutputEvent;

const AUTH_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const PING_INTERVAL: Duration = Duration::from_secs(20);
static NEXT_WS_OWNER_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Default, Deserialize)]
pub struct WsQuery {
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default, alias = "lastSeq")]
    pub last_seq: Option<u64>,
}

pub async fn ws_upgrade_handler(
    ws: WebSocketUpgrade,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    connect_info: Option<ConnectInfo<SocketAddr>>,
    State(state): State<Arc<GatewayHttpState>>,
) -> Response {
    let peer_ip = connect_info
        .map(|ci| ci.0.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));

    // 1) Explicit Authorization: Bearer <token> header
    if let Some(bearer) = extract_bearer_token(&headers) {
        if state.pairing.verify_token(bearer).is_none() {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Invalid or revoked token", "key": "unauthorized" })),
            )
                .into_response();
        }
        let last_seq = query.last_seq;
        return ws
            .on_upgrade(move |socket| handle_ws_session(socket, state, true, last_seq))
            .into_response();
    }

    // 2) Explicit ?token=<token> query parameter
    if let Some(qtok) = query.token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if state.pairing.verify_token(qtok).is_none() {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Invalid or revoked token", "key": "unauthorized" })),
            )
                .into_response();
        }
        let last_seq = query.last_seq;
        return ws
            .on_upgrade(move |socket| handle_ws_session(socket, state, true, last_seq))
            .into_response();
    }

    // 3) Reject cross-site WebSocket upgrades from disallowed Origins when no valid
    //    Bearer header or `?token=` query parameter was supplied.
    let host_hdr = extract_single_host_header(&headers);
    let pub_origin = state.current_public_origin();
    match extract_origin_header(&headers) {
        OriginHeader::Invalid => {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "Origin not allowed", "key": "forbidden" })),
            )
                .into_response();
        }
        OriginHeader::Single(orig)
            if !is_allowed_origin(orig, host_hdr, pub_origin.as_deref()) =>
        {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "Origin not allowed", "key": "forbidden" })),
            )
                .into_response();
        }
        OriginHeader::Missing | OriginHeader::Single(_) => {}
    }

    // 4) Zero-trust LocalOwner (loopback without proxy headers, loopback Host, and either
    //    no Origin header or an allowlisted local Tauri / same-origin Origin)
    let local_ok = is_local_owner(peer_ip, &headers);
    let last_seq = query.last_seq;

    // 5) Otherwise allow WS upgrade ONLY for first-message `{"type":"auth","token":"...","lastSeq":0}`
    ws.on_upgrade(move |socket| handle_ws_session(socket, state, local_ok, last_seq))
        .into_response()
}

fn format_gateway_event_frame(seq: u64, ev: GatewayEvent) -> String {
    match ev {
        GatewayEvent::HcEvent(payload) => json!({
            "type": "hc_event",
            "seq": seq,
            "payload": payload,
        })
        .to_string(),
        GatewayEvent::LedgerChanged(payload) => json!({
            "type": "ledger_changed",
            "seq": seq,
            "payload": payload,
        })
        .to_string(),
        GatewayEvent::SessionChanged { scope, id, offset } => json!({
            "type": "session_changed",
            "seq": seq,
            "payload": {
                "scope": scope,
                "id": id,
                "offset": offset,
            },
        })
        .to_string(),
        GatewayEvent::Workbench(payload) => json!({
            "type": "workbench_event",
            "seq": seq,
            "payload": payload,
        })
        .to_string(),
    }
}

async fn await_first_frame_auth(
    socket: &mut WebSocket,
    state: &GatewayHttpState,
) -> Result<u64, ()> {
    let deadline = tokio::time::Instant::now() + AUTH_HANDSHAKE_TIMEOUT;

    loop {
        let recv_res = tokio::time::timeout_at(deadline, socket.recv()).await;
        let Ok(Some(Ok(msg))) = recv_res else {
            return Err(());
        };

        match msg {
            Message::Text(text) => {
                let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
                    return Err(());
                };
                if parsed.get("type").and_then(|v| v.as_str()) != Some("auth") {
                    return Err(());
                }
                let Some(tok) = parsed.get("token").and_then(|v| v.as_str()) else {
                    return Err(());
                };
                if state.pairing.verify_token(tok).is_none() {
                    return Err(());
                }
                let last_seq = parsed
                    .get("lastSeq")
                    .or_else(|| parsed.get("last_seq"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                return Ok(last_seq);
            }
            Message::Ping(payload) => {
                let _ = socket.send(Message::Pong(payload)).await;
            }
            Message::Pong(_) => continue,
            Message::Close(_) | Message::Binary(_) => return Err(()),
        }
    }
}

async fn handle_ws_session(
    mut socket: WebSocket,
    state: Arc<GatewayHttpState>,
    pre_authenticated: bool,
    initial_last_seq: Option<u64>,
) {
    let last_seq = if pre_authenticated {
        initial_last_seq.unwrap_or(0)
    } else {
        match await_first_frame_auth(&mut socket, &state).await {
            Ok(seq) => seq,
            Err(()) => {
                let err_msg = json!({
                    "type": "error",
                    "error": "Unauthorized",
                    "key": "unauthorized",
                })
                .to_string();
                let _ = socket.send(Message::Text(err_msg)).await;
                let _ = socket
                    .send(Message::Close(Some(CloseFrame {
                        code: 4401,
                        reason: "Unauthorized".into(),
                    })))
                    .await;
                return;
            }
        }
    };

    // Subscribe BEFORE reading current_seq so no event is missed between `ready` and live stream.
    let mut event_rx = state.core.event_bus.subscribe();
    let current_seq = state.core.event_bus.current_seq();
    let host_name = state.current_host_name();
    let (replay_events, missed) = state.core.event_bus.replay_since(last_seq, current_seq);

    let ready_frame = json!({
        "type": "ready",
        "seq": current_seq,
        "hostName": host_name,
        "version": env!("CARGO_PKG_VERSION"),
        "missed": missed,
    })
    .to_string();

    if socket.send(Message::Text(ready_frame)).await.is_err() {
        return;
    }

    let mut highest_sent_seq = current_seq;

    if !missed && !replay_events.is_empty() {
        for (seq, ev) in replay_events {
            let frame = format_gateway_event_frame(seq, ev);
            if socket.send(Message::Text(frame)).await.is_err() {
                return;
            }
        }
    }

    let ws_owner = format!("ws-{}", NEXT_WS_OWNER_ID.fetch_add(1, Ordering::Relaxed));
    let start = tokio::time::Instant::now() + PING_INTERVAL;
    let mut ping_timer = tokio::time::interval_at(start, PING_INTERVAL);

    loop {
        tokio::select! {
            ev_res = event_rx.recv() => {
                match ev_res {
                    Ok((seq, ev)) => {
                        if seq <= highest_sent_seq {
                            continue;
                        }
                        highest_sent_seq = seq;
                        let frame = format_gateway_event_frame(seq, ev);
                        if socket.send(Message::Text(frame)).await.is_err() {
                            break;
                        }
                    }
                    Err(RecvError::Lagged(_)) => {
                        let latest_seq = state.core.event_bus.current_seq();
                        highest_sent_seq = highest_sent_seq.max(latest_seq);
                        let missed_frame = json!({
                            "type": "missed",
                            "seq": latest_seq,
                        })
                        .to_string();
                        if socket.send(Message::Text(missed_frame)).await.is_err() {
                            break;
                        }
                        continue;
                    }
                    Err(RecvError::Closed) => break,
                }
            }
            _ = ping_timer.tick() => {
                let ping_frame = json!({
                    "type": "ping",
                    "ts": now_epoch_ms(),
                }).to_string();
                if socket.send(Message::Text(ping_frame)).await.is_err() {
                    break;
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(txt))) => {
                        if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                            match val.get("type").and_then(|t| t.as_str()) {
                                Some("ping") => {
                                    let ts = val.get("ts").and_then(|v| v.as_u64()).unwrap_or_else(now_epoch_ms);
                                    let pong = json!({ "type": "pong", "ts": ts }).to_string();
                                    if socket.send(Message::Text(pong)).await.is_err() {
                                        break;
                                    }
                                }
                                Some("transcript_watch") => {
                                    let scope = val.get("scope").and_then(|v| v.as_str()).unwrap_or("");
                                    let id = val.get("id").and_then(|v| v.as_str()).unwrap_or("");
                                    let path = val.get("path").and_then(|v| v.as_str());
                                    let env = state.core.get_env().await;
                                    let ack = match state.core.transcript_watcher.subscribe(&env, scope, id, path, &ws_owner) {
                                        Ok(info) => json!({
                                            "type": "transcript_watch_ack",
                                            "ok": true,
                                            "scope": info.scope,
                                            "id": info.id,
                                            "offset": info.offset,
                                        }),
                                        Err(err) => json!({
                                            "type": "transcript_watch_ack",
                                            "ok": false,
                                            "scope": scope,
                                            "id": id,
                                            "error": err,
                                        }),
                                    };
                                    if socket.send(Message::Text(ack.to_string())).await.is_err() {
                                        break;
                                    }
                                }
                                Some("transcript_unwatch") => {
                                    let scope = val.get("scope").and_then(|v| v.as_str()).unwrap_or("");
                                    let id = val.get("id").and_then(|v| v.as_str()).unwrap_or("");
                                    state.core.transcript_watcher.unsubscribe(scope, id, &ws_owner);
                                }
                                _ => {}
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if socket.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }

    state.core.transcript_watcher.unsubscribe_owner(&ws_owner);
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchShellWsQuery {
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub terminal: Option<String>,
    #[serde(default)]
    pub machine: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub quick_id: Option<String>,
    #[serde(default)]
    pub cols: Option<u16>,
    #[serde(default)]
    pub rows: Option<u16>,
    #[serde(default)]
    pub history: Option<u32>,
}

#[derive(Debug, Clone)]
struct WorkbenchShellOpenParams {
    terminal: String,
    machine: Option<String>,
    project: Option<String>,
    quick_id: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    history: Option<u32>,
}

/// Validates that a browser `Origin` header on a loopback `/api/v1/workbench/shell/ws`
/// upgrade comes strictly from a controlled Tauri WebView or exact same-origin loopback
/// matching the request's validated `Host` header. Missing, malformed, `"null"`, or
/// third-party origins are ALWAYS rejected for unauthenticated loopback access (preventing CSWSH).
fn is_trusted_local_workbench_origin(headers: &HeaderMap) -> bool {
    let OriginHeader::Single(origin) = extract_origin_header(headers) else {
        return false;
    };
    let Some(host) = extract_single_host_header(headers) else {
        return false;
    };
    is_trusted_local_origin(origin, host)
}

pub async fn workbench_shell_ws_handler(
    ws: WebSocketUpgrade,
    Query(query): Query<WorkbenchShellWsQuery>,
    headers: HeaderMap,
    connect_info: Option<ConnectInfo<SocketAddr>>,
    State(state): State<Arc<GatewayHttpState>>,
) -> Response {
    let peer_ip = connect_info
        .map(|ci| ci.0.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));

    let initial_terminal = query
        .terminal
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let initial_quick = query
        .quick_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let initial_open = if initial_terminal.is_some() || initial_quick.is_some() {
        Some(WorkbenchShellOpenParams {
            terminal: initial_terminal.unwrap_or("").to_string(),
            machine: query.machine.clone(),
            project: query.project.clone(),
            quick_id: initial_quick.map(str::to_string),
            cols: query.cols,
            rows: query.rows,
            history: query.history,
        })
    } else {
        None
    };

    if let Some(bearer) = extract_bearer_token(&headers) {
        if state.pairing.verify_token(bearer).is_none() {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Invalid or revoked token", "key": "unauthorized" })),
            )
                .into_response();
        }
        return ws
            .on_upgrade(move |socket| {
                handle_workbench_shell_ws(socket, state, true, initial_open)
            })
            .into_response();
    }

    if let Some(qtok) = query.token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if state.pairing.verify_token(qtok).is_none() {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Invalid or revoked token", "key": "unauthorized" })),
            )
                .into_response();
        }
        return ws
            .on_upgrade(move |socket| {
                handle_workbench_shell_ws(socket, state, true, initial_open)
            })
            .into_response();
    }

    // Never treat arbitrary loopback browser connections as pre-authenticated:
    // require BOTH zero-trust loopback ownership AND a controlled Tauri/same-origin Origin,
    // otherwise enforce mandatory pairing-token authentication on the first WS frame.
    let local_ok = is_local_owner(peer_ip, &headers) && is_trusted_local_workbench_origin(&headers);
    ws.on_upgrade(move |socket| {
        handle_workbench_shell_ws(socket, state, local_ok, initial_open)
    })
    .into_response()
}

async fn await_workbench_open_frame(
    socket: &mut WebSocket,
) -> Result<WorkbenchShellOpenParams, String> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let recv_res = tokio::time::timeout_at(deadline, socket.recv()).await;
        let Ok(Some(Ok(msg))) = recv_res else {
            return Err("Timed out waiting for workbench shell open frame".to_string());
        };
        match msg {
            Message::Text(text) => {
                let parsed: Value = serde_json::from_str(&text)
                    .map_err(|_| "Invalid JSON open frame".to_string())?;
                if parsed.get("type").and_then(|v| v.as_str()) != Some("open") {
                    continue;
                }
                let terminal = parsed
                    .get("terminal")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("")
                    .to_string();
                let machine = parsed
                    .get("machine")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                let project = parsed
                    .get("project")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                let quick_id = parsed
                    .get("quickId")
                    .or_else(|| parsed.get("quick_id"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                if terminal.is_empty() && quick_id.is_none() {
                    return Err("Missing terminal address or quickId in open frame".to_string());
                }
                let cols = parsed
                    .get("cols")
                    .and_then(|v| v.as_u64())
                    .and_then(|n| u16::try_from(n).ok());
                let rows = parsed
                    .get("rows")
                    .and_then(|v| v.as_u64())
                    .and_then(|n| u16::try_from(n).ok());
                let history = parsed
                    .get("history")
                    .and_then(|v| v.as_u64())
                    .and_then(|n| u32::try_from(n).ok());
                return Ok(WorkbenchShellOpenParams {
                    terminal,
                    machine,
                    project,
                    quick_id,
                    cols,
                    rows,
                    history,
                });
            }
            Message::Ping(payload) => {
                let _ = socket.send(Message::Pong(payload)).await;
            }
            Message::Pong(_) => continue,
            Message::Close(_) | Message::Binary(_) => {
                return Err("Connection closed before open frame".to_string());
            }
        }
    }
}

async fn handle_workbench_shell_ws(
    mut socket: WebSocket,
    state: Arc<GatewayHttpState>,
    pre_authenticated: bool,
    initial_open: Option<WorkbenchShellOpenParams>,
) {
    if !pre_authenticated {
        if await_first_frame_auth(&mut socket, &state).await.is_err() {
            let err_msg = json!({
                "type": "error",
                "key": "unauthorized",
                "error": "WebSocket authentication required",
            })
            .to_string();
            let _ = socket.send(Message::Text(err_msg)).await;
            let _ = socket
                .send(Message::Close(Some(CloseFrame {
                    code: 4001,
                    reason: "unauthorized".into(),
                })))
                .await;
            return;
        }
    }

    let open_params = match initial_open {
        Some(p) => p,
        None => match await_workbench_open_frame(&mut socket).await {
            Ok(p) => p,
            Err(err) => {
                let _ = socket
                    .send(Message::Text(
                        json!({ "type": "error", "key": "bad_request", "error": err }).to_string(),
                    ))
                    .await;
                let _ = socket.close().await;
                return;
            }
        },
    };

    let (opened, mut rx) = match state
        .core
        .workbench_pty
        .open_session_for_scope(
            &state.core,
            open_params.terminal,
            open_params.machine,
            open_params.project,
            open_params.quick_id,
            open_params.cols,
            open_params.rows,
            open_params.history,
        )
        .await
    {
        Ok(pair) => pair,
        Err(err) => {
            let key = if err.to_ascii_lowercase().starts_with("access denied") {
                "forbidden"
            } else {
                "execution_error"
            };
            let _ = socket
                .send(Message::Text(
                    json!({ "type": "error", "key": key, "error": err }).to_string(),
                ))
                .await;
            let _ = socket.close().await;
            return;
        }
    };

    let session_id = opened.session_id.clone();
    let ready_frame = json!({
        "type": "ready",
        "sessionId": opened.session_id,
        "terminal": opened.terminal,
        "cols": opened.cols,
        "rows": opened.rows,
    })
    .to_string();
    if socket.send(Message::Text(ready_frame)).await.is_err() {
        state.core.workbench_pty.close_session(&session_id);
        return;
    }

    let mut ping_timer = tokio::time::interval(PING_INTERVAL);
    ping_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            ev = rx.recv() => {
                match ev {
                    Some(PtyOutputEvent::Data(bytes)) => {
                        if socket.send(Message::Binary(bytes)).await.is_err() {
                            break;
                        }
                    }
                    Some(PtyOutputEvent::Exit(code)) => {
                        let _ = socket
                            .send(Message::Text(
                                json!({ "type": "exit", "code": code }).to_string(),
                            ))
                            .await;
                        break;
                    }
                    None => break,
                }
            }
            _ = ping_timer.tick() => {
                let ping_frame = json!({
                    "type": "ping",
                    "ts": now_epoch_ms(),
                })
                .to_string();
                if socket.send(Message::Text(ping_frame)).await.is_err() {
                    break;
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Binary(bytes))) => {
                        let mgr = Arc::clone(&state.core.workbench_pty);
                        let sid = session_id.clone();
                        let res = tokio::task::spawn_blocking(move || mgr.write(&sid, &bytes)).await;
                        if matches!(res, Err(_) | Ok(Err(_))) {
                            break;
                        }
                    }
                    Some(Ok(Message::Text(txt))) => {
                        if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                            match val.get("type").and_then(|v| v.as_str()) {
                                Some("input") => {
                                    if let Some(data) = val.get("data").and_then(|v| v.as_str()) {
                                        let bytes = data.as_bytes().to_vec();
                                        let mgr = Arc::clone(&state.core.workbench_pty);
                                        let sid = session_id.clone();
                                        let res = tokio::task::spawn_blocking(move || mgr.write(&sid, &bytes)).await;
                                        if matches!(res, Err(_) | Ok(Err(_))) {
                                            break;
                                        }
                                    }
                                }
                                Some("resize") => {
                                    if let (Some(cols), Some(rows)) = (
                                        val.get("cols").and_then(|v| v.as_u64()).and_then(|n| u16::try_from(n).ok()),
                                        val.get("rows").and_then(|v| v.as_u64()).and_then(|n| u16::try_from(n).ok()),
                                    ) {
                                        let mgr = Arc::clone(&state.core.workbench_pty);
                                        let sid = session_id.clone();
                                        let _ = tokio::task::spawn_blocking(move || mgr.resize(&sid, cols, rows)).await;
                                    }
                                }
                                Some("ping") => {
                                    let ts = val.get("ts").and_then(|v| v.as_u64()).unwrap_or_else(now_epoch_ms);
                                    let pong = json!({ "type": "pong", "ts": ts }).to_string();
                                    if socket.send(Message::Text(pong)).await.is_err() {
                                        break;
                                    }
                                }
                                Some("close") => break,
                                _ => {}
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if socket.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }

    // Always clean up ONLY the attach viewer process when the WebSocket disconnects;
    // the underlying `hc` workbench shell stays alive until explicitly closed.
    let mgr = Arc::clone(&state.core.workbench_pty);
    let sid = session_id.clone();
    let _ = tokio::task::spawn_blocking(move || mgr.close_session(&sid)).await;
}

#[cfg(all(test, unix))]
mod workbench_ws_tests {
    use std::net::SocketAddr;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;
    use std::time::Duration;

    use futures_util::{SinkExt, StreamExt};
    use serde_json::{json, Value};
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::http::HeaderValue;
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    use crate::gateway::config::{GatewayConfig, GatewayStore};
    use crate::gateway::pairing::{PairRequest, PairingManager};
    use crate::gateway::routes::{build_gateway_router, GatewayHttpState};
    use crate::host_core::HostCore;
    use crate::shell_env::ResolvedEnv;

    #[tokio::test]
    async fn test_live_workbench_shell_ws_auth_isolation_ansi_and_resize() {
        let tmp = tempfile::tempdir().unwrap();
        let mock_hc = tmp.path().join("hc");
        std::fs::write(
            &mock_hc,
            r#"#!/bin/sh
cmd="$1"
shift
case "$cmd" in
  get)
    target="$2"
    if [ "$target" = "t91" ]; then
      printf '{"address":"t91","argv":["sh"],"cwd":"/workspace/project-a","state":"live","created_ms":1000,"labels":{"dudu_workbench_shell":"1","dudu_project":"project-a"}}\n'
    elif [ "$target" = "t10" ]; then
      printf '{"address":"t10","argv":["claude"],"cwd":"/workspace/project-a","state":"live","created_ms":1000,"labels":{"pm":"project-a"}}\n'
    else
      printf '{"error":{"kind":"not_found"}}\n' >&2
      exit 1
    fi
    ;;
  attach)
    exec /bin/sh -i
    ;;
  *)
    exit 2
    ;;
esac
"#,
        )
        .unwrap();
        std::fs::set_permissions(&mock_hc, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: "/usr/bin:/bin".to_string(),
            hc_path: Some(mock_hc),
            ..Default::default()
        });
        let pairing = Arc::new(PairingManager::new(GatewayStore::new(tmp.path().join("gw"))));
        let pair_code = pairing
            .create_pair_code("http://127.0.0.1:0", "host-a")
            .unwrap();
        let paired = pairing
            .submit_pair_request(
                &PairRequest {
                    code: pair_code.code,
                    device_name: Some("client-a".into()),
                },
                "host-a",
            )
            .unwrap();

        let state = GatewayHttpState::new(core, pairing, GatewayConfig::default());
        let app = build_gateway_router(state);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });

        let ws_url = format!("ws://{addr}/api/v1/workbench/shell/ws");

        // 0a. Loopback connection from an untrusted third-party web Origin WITHOUT a pairing token
        // MUST be rejected (prevents Cross-Site WebSocket Hijacking on 127.0.0.1).
        let mut evil_req = ws_url.clone().into_client_request().unwrap();
        evil_req
            .headers_mut()
            .insert("Origin", HeaderValue::from_static("https://evil.example"));
        let (mut ws_evil, _) = tokio_tungstenite::connect_async(evil_req).await.unwrap();
        ws_evil
            .send(WsMsg::Text(
                json!({
                    "type": "open",
                    "terminal": "t91",
                    "project": "project-a",
                    "cols": 80,
                    "rows": 24
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let evil_reply = tokio::time::timeout(Duration::from_secs(3), ws_evil.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let evil_json: Value = serde_json::from_str(&evil_reply.into_text().unwrap()).unwrap();
        assert_eq!(evil_json["type"], "error");
        assert_eq!(evil_json["key"], "unauthorized");

        // 0b. Loopback connection with NO Origin header and NO token MUST also require auth.
        let (mut ws_no_origin, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        ws_no_origin
            .send(WsMsg::Text(
                json!({
                    "type": "open",
                    "terminal": "t91",
                    "project": "project-a",
                    "cols": 80,
                    "rows": 24
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let no_origin_reply = tokio::time::timeout(Duration::from_secs(3), ws_no_origin.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let no_origin_json: Value =
            serde_json::from_str(&no_origin_reply.into_text().unwrap()).unwrap();
        assert_eq!(no_origin_json["type"], "error");
        assert_eq!(no_origin_json["key"], "unauthorized");

        // 0c. Loopback connection from a different localhost port Origin WITHOUT token MUST be rejected.
        let mut wrong_port_req = ws_url.clone().into_client_request().unwrap();
        wrong_port_req
            .headers_mut()
            .insert("Origin", HeaderValue::from_static("http://127.0.0.1:65530"));
        let (mut ws_wrong_port, _) = tokio_tungstenite::connect_async(wrong_port_req)
            .await
            .unwrap();
        ws_wrong_port
            .send(WsMsg::Text(
                json!({
                    "type": "open",
                    "terminal": "t91",
                    "project": "project-a",
                    "cols": 80,
                    "rows": 24
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let wrong_port_reply = tokio::time::timeout(Duration::from_secs(3), ws_wrong_port.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let wrong_port_json: Value =
            serde_json::from_str(&wrong_port_reply.into_text().unwrap()).unwrap();
        assert_eq!(wrong_port_json["type"], "error");
        assert_eq!(wrong_port_json["key"], "unauthorized");

        // 0d. Loopback connection from exact same-origin (or Tauri WebView) IS permitted.
        let mut same_origin_req = ws_url.clone().into_client_request().unwrap();
        same_origin_req.headers_mut().insert(
            "Origin",
            HeaderValue::from_str(&format!("http://{addr}")).unwrap(),
        );
        let (mut ws_same_origin, _) = tokio_tungstenite::connect_async(same_origin_req)
            .await
            .unwrap();
        ws_same_origin
            .send(WsMsg::Text(
                json!({
                    "type": "open",
                    "terminal": "t91",
                    "project": "project-a",
                    "cols": 80,
                    "rows": 24
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let same_origin_reply =
            tokio::time::timeout(Duration::from_secs(3), ws_same_origin.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
        let same_origin_json: Value =
            serde_json::from_str(&same_origin_reply.into_text().unwrap()).unwrap();
        assert_eq!(same_origin_json["type"], "ready");
        let _ = ws_same_origin.close(None).await;

        // 1. Attempt to open PM terminal `t10` via WS -> MUST be rejected with forbidden
        let (mut ws_bad, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        ws_bad
            .send(WsMsg::Text(
                json!({ "type": "auth", "token": paired.token }).to_string(),
            ))
            .await
            .unwrap();
        ws_bad
            .send(WsMsg::Text(
                json!({
                    "type": "open",
                    "terminal": "t10",
                    "project": "project-a",
                    "cols": 80,
                    "rows": 24
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let bad_reply = tokio::time::timeout(Duration::from_secs(3), ws_bad.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let bad_json: Value = serde_json::from_str(&bad_reply.into_text().unwrap()).unwrap();
        assert_eq!(bad_json["type"], "error");
        assert_eq!(bad_json["key"], "forbidden");

        // 2. Open verified workbench shell `t91` over WS -> ready, binary ANSI stream, live resize!
        let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        ws.send(WsMsg::Text(
            json!({ "type": "auth", "token": paired.token }).to_string(),
        ))
        .await
        .unwrap();
        ws.send(WsMsg::Text(
            json!({
                "type": "open",
                "terminal": "t91",
                "project": "project-a",
                "cols": 88,
                "rows": 25,
                "history": 200
            })
            .to_string(),
        ))
        .await
        .unwrap();

        let ready_msg = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let ready_json: Value = serde_json::from_str(&ready_msg.into_text().unwrap()).unwrap();
        assert_eq!(ready_json["type"], "ready");
        assert_eq!(ready_json["terminal"], "t91");
        assert_eq!(ready_json["cols"], 88);
        assert_eq!(ready_json["rows"], 25);

        // Send binary input and verify ANSI output + initial size
        ws.send(WsMsg::Binary(
            b"printf '\\033[36mWS1=%s\\033[0m\\n' \"$(stty size)\"\n".to_vec(),
        ))
        .await
        .unwrap();

        let mut collected = String::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        while tokio::time::Instant::now() < deadline && !collected.contains("WS1=25 88") {
            if let Ok(Some(Ok(WsMsg::Binary(bytes)))) =
                tokio::time::timeout(Duration::from_millis(200), ws.next()).await
            {
                collected.push_str(&String::from_utf8_lossy(&bytes));
            }
        }
        assert!(
            collected.contains("\x1b[36mWS1=25 88\x1b[0m"),
            "expected ANSI WS binary output with 25x88, got: {:?}",
            collected
        );

        // Send resize JSON frame -> verify shell sees 34x124
        ws.send(WsMsg::Text(
            json!({ "type": "resize", "cols": 124, "rows": 34 }).to_string(),
        ))
        .await
        .unwrap();
        ws.send(WsMsg::Text(
            json!({ "type": "input", "data": "printf 'WS2=%s\\n' \"$(stty size)\"\n" }).to_string(),
        ))
        .await
        .unwrap();

        let deadline2 = tokio::time::Instant::now() + Duration::from_secs(4);
        while tokio::time::Instant::now() < deadline2 && !collected.contains("WS2=34 124") {
            if let Ok(Some(Ok(WsMsg::Binary(bytes)))) =
                tokio::time::timeout(Duration::from_millis(200), ws.next()).await
            {
                collected.push_str(&String::from_utf8_lossy(&bytes));
            }
        }
        assert!(
            collected.contains("WS2=34 124"),
            "expected resized 34x124 output over WS, got: {:?}",
            collected
        );

        let _ = ws.close(None).await;
        server.abort();
    }

    #[test]
    fn format_gateway_event_frame_encodes_workbench_event() {
        let frame = super::format_gateway_event_frame(
            42,
            crate::event_bus::GatewayEvent::Workbench(json!({
                "wpp": 1,
                "op": "open",
                "sessionId": "wb_1234",
                "url": "http://localhost:5173"
            })),
        );
        let parsed: Value = serde_json::from_str(&frame).unwrap();
        assert_eq!(parsed["type"], "workbench_event");
        assert_eq!(parsed["seq"], 42);
        assert_eq!(parsed["payload"]["op"], "open");
        assert_eq!(parsed["payload"]["sessionId"], "wb_1234");
    }

    #[test]
    fn format_gateway_event_frame_encodes_session_changed() {
        let frame = super::format_gateway_event_frame(
            77,
            crate::event_bus::GatewayEvent::SessionChanged {
                scope: "quick".to_string(),
                id: "q-20260101-ws1".to_string(),
                offset: 8192,
            },
        );
        let parsed: Value = serde_json::from_str(&frame).unwrap();
        assert_eq!(parsed["type"], "session_changed");
        assert_eq!(parsed["seq"], 77);
        assert_eq!(parsed["payload"]["scope"], "quick");
        assert_eq!(parsed["payload"]["id"], "q-20260101-ws1");
        assert_eq!(parsed["payload"]["offset"], 8192);
    }

    #[tokio::test]
    async fn test_ws_transcript_watch_pushes_session_changed_and_cleans_up_on_disconnect() {
        use std::io::Write;
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message as WsMsg;
        use crate::gateway::config::{GatewayConfig, GatewayStore};
        use crate::gateway::pairing::{PairRequest, PairingManager};
        use crate::gateway::routes::{build_gateway_router, GatewayHttpState};
        use crate::host_core::HostCore;
        use crate::shell_env::ResolvedEnv;

        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().to_path_buf();
        let ledger = home.join(".dudu");
        let claude_dir = home.join(".claude").join("projects").join("ws-demo");
        std::fs::create_dir_all(&ledger).unwrap();
        std::fs::create_dir_all(&claude_dir).unwrap();
        let transcript = claude_dir.join("sess-ws.jsonl");
        std::fs::write(&transcript, "{\"type\":\"user\",\"text\":\"ping\"}\n").unwrap();
        let initial_len = std::fs::metadata(&transcript).unwrap().len();

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: home,
            ledger_home: ledger.clone(),
            ..Default::default()
        });
        let store = GatewayStore::new(ledger.join("gateway"));
        let pairing = Arc::new(PairingManager::new(store));
        let pair_info = pairing
            .create_pair_code("http://127.0.0.1:0", "ws-test")
            .unwrap();
        let paired = pairing
            .submit_pair_request(
                &PairRequest {
                    code: pair_info.code,
                    device_name: Some("test-client".to_string()),
                },
                "ws-test",
            )
            .unwrap();
        let token = paired.token;

        let http_state = GatewayHttpState::new(core.clone(), pairing, GatewayConfig::default());
        let app = build_gateway_router(http_state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });

        let ws_url = format!("ws://{}/api/v1/ws?token={}", addr, token);
        let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();

        // Expect ready frame
        let ready_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
        let ready_val: Value = serde_json::from_str(&ready_txt).unwrap();
        assert_eq!(ready_val["type"], "ready");

        // Subscribe to transcript over WS
        ws.send(WsMsg::Text(
            json!({
                "type": "transcript_watch",
                "scope": "quick",
                "id": "q-20260101-ws1",
                "path": transcript.to_string_lossy(),
            })
            .to_string(),
        ))
        .await
        .unwrap();

        let ack_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
        let ack_val: Value = serde_json::from_str(&ack_txt).unwrap();
        assert_eq!(ack_val["type"], "transcript_watch_ack");
        assert_eq!(ack_val["ok"], true);
        assert_eq!(core.transcript_watcher.active_watches().len(), 1);

        tokio::time::sleep(Duration::from_millis(80)).await;

        let extra = "{\"type\":\"text\",\"text\":\"ws-pong\"}\n";
        {
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&transcript)
                .unwrap();
            f.write_all(extra.as_bytes()).unwrap();
            f.flush().unwrap();
        }
        let expected_len = initial_len + extra.len() as u64;

        let got_event = tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(Ok(WsMsg::Text(txt))) = ws.next().await {
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "session_changed"
                    && v["payload"]["scope"] == "quick"
                    && v["payload"]["id"] == "q-20260101-ws1"
                    && v["payload"]["offset"] == expected_len
                {
                    return v;
                }
            }
            panic!("WS closed before receiving session_changed");
        })
        .await
        .expect("should receive session_changed frame over /api/v1/ws");
        assert_eq!(got_event["payload"]["offset"], expected_len);

        // Disconnecting WS MUST automatically unsubscribe the watched transcript
        let _ = ws.close(None).await;
        drop(ws);
        let cleanup_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < cleanup_deadline
            && !core.transcript_watcher.active_watches().is_empty()
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            core.transcript_watcher.active_watches().is_empty(),
            "transcript watch must be cleaned up automatically on WS disconnect"
        );

        server.abort();
    }
}
