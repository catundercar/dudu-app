use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, DefaultBodyLimit, Path as AxumPath, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tower_http::compression::CompressionLayer;

use crate::event_bus::{spawn_bg, GatewayEvent};
use crate::gateway::config::GatewayConfig;
use crate::gateway::snapshot_cache::SnapshotCache;
use crate::gateway::pairing::{
    authenticate_request, extract_bearer_token, extract_origin_header, extract_single_host_header,
    is_allowed_origin, is_valid_http_origin, CallerIdentity, OriginHeader, PairRequest,
    PairingManager,
};
use crate::gateway::ws::{workbench_shell_ws_handler, ws_upgrade_handler};
use crate::hc_client::{
    hc_attach_remote_space_core, hc_close_workbench_shell_for_scope_core, hc_interrupt_core,
    hc_keys_core, hc_label_core, hc_read_core, hc_send_core,
    hc_spawn_workbench_shell_for_scope_core, hc_terminals_core, hc_verify_workbench_shell_core,
    hc_verify_workbench_shell_for_scope_core, pm_remote_states_core, qualify_hc_terminal,
    hc_machine_add_core, hc_machine_list_core, hc_machine_remove_core, hc_machine_rename_core,
    hc_machine_test_core, hc_machine_update_core, HcMachineAddInput,
};
use crate::host_core::HostCore;
use crate::os_ops::directories::{list_dir_entries_core, list_dirs_core};
use crate::os_ops::{read_local_file_base64_core, repo_files_core, upload_attachment_core};
use crate::pmlib_bridge::{
    app_bootstrap_core, pm_approval_decide_core, pm_approval_get_core, pm_exec_cli_stages,
    pm_exec_core, pm_helper_session_core, pm_project_query_core, pm_quick_query_core,
    pm_setup_run_core, pm_setup_status_core, pm_state_core, pm_tokens_with_status_core,
    resolve_tokens_target, TokenQueryResult, ApprovalChannel, ApprovalDecideRequest, ApprovalGetRequest, HelperSessionQuery,
};
use crate::question_answer::{hc_answer_question_core, HcAnswerQuestionRequest};
use crate::shell_env::{detect_home_dir, expand_tilde};

const MAX_JSON_BODY_BYTES: usize = 40 * 1024 * 1024; // 40 MiB for base64 attachments

pub struct GatewayHttpState {
    pub core: Arc<HostCore>,
    pub pairing: Arc<PairingManager>,
    pub config: RwLock<GatewayConfig>,
    pub web_dist_override: RwLock<Option<PathBuf>>,
    pub(crate) snapshots: GatewaySnapshots,
}

impl GatewayHttpState {
    pub fn new(
        core: Arc<HostCore>,
        pairing: Arc<PairingManager>,
        config: GatewayConfig,
    ) -> Arc<Self> {
        Self::new_with_web_dist(core, pairing, config, None)
    }

    pub fn new_with_web_dist(
        core: Arc<HostCore>,
        pairing: Arc<PairingManager>,
        config: GatewayConfig,
        web_dist: Option<PathBuf>,
    ) -> Arc<Self> {
        let snapshots = GatewaySnapshots::new(&core);
        Arc::new(Self {
            core,
            pairing,
            config: RwLock::new(config),
            web_dist_override: RwLock::new(web_dist),
            snapshots,
        })
    }

    pub fn set_web_dist_override(&self, next: Option<PathBuf>) {
        if let Ok(mut guard) = self.web_dist_override.write() {
            *guard = next;
        }
    }

    pub fn update_config(&self, next: GatewayConfig) {
        if let Ok(mut guard) = self.config.write() {
            *guard = next;
        }
    }

    pub fn current_host_name(&self) -> String {
        self.config
            .read()
            .map(|g| g.host_name.clone())
            .unwrap_or_else(|_| "dudu-host".to_string())
    }

    pub fn current_port(&self) -> u16 {
        self.config
            .read()
            .map(|g| g.port)
            .unwrap_or(crate::gateway::config::DEFAULT_GATEWAY_PORT)
    }

    pub fn current_bind_host(&self) -> String {
        self.config
            .read()
            .map(|g| g.bind_host.clone())
            .unwrap_or_else(|_| crate::gateway::config::DEFAULT_BIND_HOST.to_string())
    }

    pub fn current_public_origin(&self) -> Option<String> {
        self.config
            .read()
            .ok()
            .and_then(|g| g.public_origin.clone())
    }

    pub fn resolve_web_dist(&self) -> Option<PathBuf> {
        let custom = self.web_dist_override.read().ok().and_then(|g| g.clone());
        resolve_web_dist_dir(custom.as_deref())
    }
}

/// Inserted into response extensions by `require_zero_trust_auth` ONLY when the request
/// explicitly authenticated via `Authorization: Bearer <token>` as a `PairedDevice`
/// (NEVER for `LocalOwner`, unauthenticated endpoints, or failed authentication).
#[derive(Debug, Clone, Copy)]
struct BearerAuthenticatedResponse;

/// Strict CORS origin allowlist.
/// Arbitrary request `Origin` headers are NEVER blindly reflected: only built-in Tauri WebView
/// origins (`tauri://localhost`, `http(s)://tauri.localhost`), exact gateway self same-origin
/// (`http://<Host>` matching the HTTP listener), and configured trusted `public_origin` are
/// statically allowlisted.
pub fn is_allowed_cors_origin(
    origin: &str,
    host: Option<&str>,
    public_origin: Option<&str>,
) -> bool {
    is_allowed_origin(origin, host, public_origin)
}

/// Returns `true` strictly for Bearer-authenticated `PairedDevice` REST API paths.
/// Excludes static/SPA routes, unauthenticated endpoints (`/api/v1/health`, `/api/v1/pair`),
/// WebSocket endpoints, and LocalOwner-only device management endpoints (`/api/v1/devices*`).
fn is_bearer_api_path(path: &str) -> bool {
    matches!(
        path,
        "/api/v1/bootstrap"
            | "/api/v1/state"
            | "/api/v1/tokens"
            | "/api/v1/remote-states"
            | "/api/v1/project/query"
            | "/api/v1/quick/query"
            | "/api/v1/transcript/watch"
            | "/api/v1/transcript/unwatch"
            | "/api/v1/helper/session"
            | "/api/v1/pm/approval/get"
            | "/api/v1/pm/approval/decide"
            | "/api/v1/pm/stop-turn"
            | "/api/v1/quick/stop-turn"
            | "/api/v1/thread/stop-turn"
            | "/api/v1/pm/exec"
            | "/api/v1/setup/status"
            | "/api/v1/setup/run"
            | "/api/v1/hc/terminals"
            | "/api/v1/hc/read"
            | "/api/v1/hc/send"
            | "/api/v1/hc/keys"
            | "/api/v1/hc/answer-question"
            | "/api/v1/hc/interrupt"
            | "/api/v1/hc/workbench-shell/spawn"
            | "/api/v1/hc/workbench-shell/verify"
            | "/api/v1/hc/workbench-shell/close"
            | "/api/v1/hc/label"
            | "/api/v1/hc/attach-space"
            | "/api/v1/fs/dirs"
            | "/api/v1/fs/entries"
            | "/api/v1/repo/files"
            | "/api/v1/files/base64"
            | "/api/v1/attachments/upload"
            | "/api/v1/workbench/sessions"
            | "/api/v1/workbench/frame"
            | "/api/v1/workbench/annotations/image"
            | "/api/v1/unpair"
    )
}

fn preflight_requests_authorization(headers: &HeaderMap) -> bool {
    headers
        .get_all(header::ACCESS_CONTROL_REQUEST_HEADERS)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .any(|tok| tok.trim().eq_ignore_ascii_case("authorization"))
}

fn preflight_method_allowed_for_bearer_api(headers: &HeaderMap) -> bool {
    let Some(val) = headers.get(header::ACCESS_CONTROL_REQUEST_METHOD) else {
        return true;
    };
    val.to_str()
        .map(|m| {
            let t = m.trim();
            t.eq_ignore_ascii_case("GET") || t.eq_ignore_ascii_case("POST")
        })
        .unwrap_or(false)
}

fn append_vary_token(headers: &mut HeaderMap, token: &'static str) {
    let already_present = headers.get_all(header::VARY).iter().any(|val| {
        val.to_str()
            .map(|s| s.split(',').any(|part| part.trim().eq_ignore_ascii_case(token)))
            .unwrap_or(false)
    });
    if !already_present {
        headers.append(header::VARY, HeaderValue::from_static(token));
    }
}

fn apply_cors_headers(headers: &mut HeaderMap, origin: &str) {
    if let Ok(val) = HeaderValue::from_str(origin) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
    }
    append_vary_token(headers, "Origin");
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, DELETE, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Authorization, Content-Type, If-None-Match"),
    );
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("ETag"),
    );
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("86400"),
    );
}

fn apply_bearer_preflight_cors_headers(headers: &mut HeaderMap, origin: &str) {
    if let Ok(val) = HeaderValue::from_str(origin) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
    }
    append_vary_token(headers, "Origin");
    append_vary_token(headers, "Access-Control-Request-Headers");
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Authorization, Content-Type, If-None-Match"),
    );
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("ETag"),
    );
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("86400"),
    );
}

fn apply_bearer_response_cors_headers(headers: &mut HeaderMap, origin: &str) {
    if let Ok(val) = HeaderValue::from_str(origin) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
    }
    append_vary_token(headers, "Origin");
    append_vary_token(headers, "Authorization");
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("ETag"),
    );
}

async fn cors_middleware(
    State(state): State<Arc<GatewayHttpState>>,
    req: Request,
    next: Next,
) -> Response {
    enum CorsOriginState {
        Missing,
        Invalid,
        Allowlisted(String),
        ExternalHttp(String),
        ExternalOther,
    }

    let pub_origin = state.current_public_origin();
    let host_hdr = extract_single_host_header(req.headers());
    let bearer_api_path = is_bearer_api_path(req.uri().path());

    let origin_state = match extract_origin_header(req.headers()) {
        OriginHeader::Missing => CorsOriginState::Missing,
        OriginHeader::Invalid => CorsOriginState::Invalid,
        OriginHeader::Single(orig) => {
            if is_allowed_cors_origin(orig, host_hdr, pub_origin.as_deref()) {
                CorsOriginState::Allowlisted(orig.to_string())
            } else if is_valid_http_origin(orig) {
                CorsOriginState::ExternalHttp(orig.to_string())
            } else {
                CorsOriginState::ExternalOther
            }
        }
    };

    if req.method() == Method::OPTIONS {
        return match origin_state {
            CorsOriginState::Missing => StatusCode::NO_CONTENT.into_response(),
            CorsOriginState::Allowlisted(ref orig) => {
                let mut resp = StatusCode::NO_CONTENT.into_response();
                apply_cors_headers(resp.headers_mut(), orig);
                resp
            }
            CorsOriginState::ExternalHttp(ref orig)
                if bearer_api_path
                    && preflight_requests_authorization(req.headers())
                    && preflight_method_allowed_for_bearer_api(req.headers()) =>
            {
                let mut resp = StatusCode::NO_CONTENT.into_response();
                apply_bearer_preflight_cors_headers(resp.headers_mut(), orig);
                resp
            }
            CorsOriginState::ExternalHttp(_)
            | CorsOriginState::ExternalOther
            | CorsOriginState::Invalid => {
                let mut resp = json_err(
                    StatusCode::FORBIDDEN,
                    "cors_origin_forbidden",
                    "Origin not allowed",
                );
                append_vary_token(resp.headers_mut(), "Origin");
                if bearer_api_path {
                    append_vary_token(resp.headers_mut(), "Access-Control-Request-Headers");
                }
                resp
            }
        };
    }

    let has_bearer_header = extract_bearer_token(req.headers()).is_some();
    let mut resp = next.run(req).await;
    match origin_state {
        CorsOriginState::Missing => {}
        CorsOriginState::Allowlisted(ref orig) => {
            apply_cors_headers(resp.headers_mut(), orig);
        }
        CorsOriginState::ExternalHttp(ref orig) => {
            let bearer_authed = has_bearer_header
                && bearer_api_path
                && resp
                    .extensions()
                    .get::<BearerAuthenticatedResponse>()
                    .is_some();
            if bearer_authed {
                apply_bearer_response_cors_headers(resp.headers_mut(), orig);
            } else {
                append_vary_token(resp.headers_mut(), "Origin");
            }
        }
        CorsOriginState::ExternalOther | CorsOriginState::Invalid => {
            append_vary_token(resp.headers_mut(), "Origin");
        }
    }
    resp
}

/// Resolve the built frontend `dist/` directory containing `index.html`:
/// 1) Explicit `override_dir` (for tests or embedded hosts)
/// 2) `$DUDU_WEB_DIST`
/// 3) `<exe_dir>/../../../dist` (and sibling bundle layouts)
/// 4) `<cwd>/dist`
pub fn resolve_web_dist_dir(override_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(custom) = override_dir {
        if custom.join("index.html").is_file() {
            return Some(custom.to_path_buf());
        }
        // If an explicit override was provided (e.g. testing missing dist), do not fall through.
        return None;
    }

    if let Ok(env_dist) = std::env::var("DUDU_WEB_DIST") {
        let trimmed = env_dist.trim();
        if !trimmed.is_empty() {
            let expanded = expand_tilde(trimmed, &detect_home_dir());
            if expanded.join("index.html").is_file() {
                return Some(expanded);
            }
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let rel_candidates = [
                exe_dir.join("../../../dist"),
                exe_dir.join("../../dist"),
                exe_dir.join("../Resources/dist"),
                exe_dir.join("dist"),
            ];
            for cand in rel_candidates {
                if cand.join("index.html").is_file() {
                    return Some(cand);
                }
            }
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        let cwd_dist = cwd.join("dist");
        if cwd_dist.join("index.html").is_file() {
            return Some(cwd_dist);
        }
    }

    None
}

/// Safely resolve a URL sub-path inside `dist_dir`, rejecting any `..` or root traversal.
pub fn resolve_safe_dist_file(dist_dir: &Path, raw_rel_path: &str) -> Option<PathBuf> {
    let trimmed = raw_rel_path.trim_start_matches('/');
    if trimmed.is_empty() || trimmed.contains('\\') || trimmed.contains('\0') {
        return None;
    }
    let mut target = dist_dir.to_path_buf();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) => target.push(seg),
            _ => return None,
        }
    }
    if target.is_file() {
        Some(target)
    } else {
        None
    }
}

fn static_content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map" | "webmanifest") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("wasm") => "application/wasm",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

async fn serve_file_response(path: &Path, immutable_cache: bool, head_only: bool) -> Response {
    let bytes = match tokio::fs::read(path).await {
        Ok(b) => b,
        Err(_) => return json_err(StatusCode::NOT_FOUND, "not_found", "Static file not found"),
    };
    let ctype = static_content_type(path);
    let cache_ctrl = if immutable_cache {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };

    let body = if head_only { Vec::new() } else { bytes };
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, ctype),
            (header::CACHE_CONTROL, cache_ctrl),
        ],
        body,
    )
        .into_response()
}

async fn get_web_index(
    method: Method,
    State(state): State<Arc<GatewayHttpState>>,
) -> Response {
    let Some(dist) = state.resolve_web_dist() else {
        return json_err(
            StatusCode::NOT_FOUND,
            "web_dist_missing",
            "Frontend dist/ directory not found",
        );
    };
    serve_file_response(&dist.join("index.html"), false, method == Method::HEAD).await
}

async fn get_web_asset(
    method: Method,
    AxumPath(asset_path): AxumPath<String>,
    State(state): State<Arc<GatewayHttpState>>,
) -> Response {
    let Some(dist) = state.resolve_web_dist() else {
        return json_err(
            StatusCode::NOT_FOUND,
            "web_dist_missing",
            "Frontend dist/ directory not found",
        );
    };
    let rel = format!("assets/{}", asset_path.trim_start_matches('/'));
    let Some(file_path) = resolve_safe_dist_file(&dist, &rel) else {
        return json_err(StatusCode::NOT_FOUND, "not_found", "Asset not found");
    };
    serve_file_response(&file_path, true, method == Method::HEAD).await
}

async fn spa_fallback_handler(
    State(state): State<Arc<GatewayHttpState>>,
    req: Request,
) -> Response {
    let path = req.uri().path();
    let method = req.method().clone();

    if path == "/api" || path.starts_with("/api/") {
        return json_err(StatusCode::NOT_FOUND, "not_found", "API route not found");
    }
    if method != Method::GET && method != Method::HEAD {
        return json_err(StatusCode::NOT_FOUND, "not_found", "Not found");
    }
    // Reject any path containing `..` traversal attempts rather than masking with SPA index.html
    if path.split('/').any(|seg| seg == "..") || path.contains('\\') {
        return json_err(StatusCode::BAD_REQUEST, "bad_request", "Invalid path");
    }

    let Some(dist) = state.resolve_web_dist() else {
        return json_err(
            StatusCode::NOT_FOUND,
            "web_dist_missing",
            "Frontend dist/ directory not found",
        );
    };

    if let Some(exact_file) = resolve_safe_dist_file(&dist, path) {
        return serve_file_response(&exact_file, false, method == Method::HEAD).await;
    }

    if path.starts_with("/assets/") {
        return json_err(StatusCode::NOT_FOUND, "not_found", "Asset not found");
    }

    serve_file_response(&dist.join("index.html"), false, method == Method::HEAD).await
}

async fn require_zero_trust_auth(
    State(state): State<Arc<GatewayHttpState>>,
    mut req: Request,
    next: Next,
) -> Response {
    let peer_ip = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));

    let Some(identity) = authenticate_request(peer_ip, req.headers(), &state.pairing) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "error": "Unauthorized",
                "key": "unauthorized"
            })),
        )
            .into_response();
    };

    let is_paired_device = matches!(identity, CallerIdentity::PairedDevice { .. });
    req.extensions_mut().insert(identity);
    let mut resp = next.run(req).await;
    if is_paired_device {
        resp.extensions_mut().insert(BearerAuthenticatedResponse);
    }
    resp
}

fn json_err(status: StatusCode, key: &str, msg: impl Into<String>) -> Response {
    (
        status,
        Json(json!({
            "error": msg.into(),
            "key": key,
        })),
    )
        .into_response()
}

fn core_result_to_response<T: serde::Serialize>(res: Result<T, String>) -> Response {
    match res {
        Ok(val) => (StatusCode::OK, Json(val)).into_response(),
        Err(err) => {
            let status = if err.starts_with("access denied:") {
                StatusCode::FORBIDDEN
            } else if err.contains("refusing to answer") {
                StatusCode::CONFLICT
            } else if err.starts_with("invalid base64")
                || err.starts_with("invalid file path")
                || err.starts_with("invalid project slug")
                || err.starts_with("invalid approval id")
                || err.starts_with("invalid decision")
                || err.contains("requires at least one")
                || err.contains("requires a non-empty")
                || err.contains("exceeds maximum size")
            {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            let key = if status == StatusCode::FORBIDDEN {
                "forbidden"
            } else if status == StatusCode::CONFLICT {
                "conflict"
            } else if status == StatusCode::BAD_REQUEST {
                "bad_request"
            } else {
                "execution_error"
            };
            json_err(status, key, err)
        }
    }
}

async fn get_health(
    headers: HeaderMap,
    connect_info: Option<ConnectInfo<SocketAddr>>,
    State(state): State<Arc<GatewayHttpState>>,
) -> Response {
    let peer_ip = connect_info
        .map(|ci| ci.0.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    let paired = authenticate_request(peer_ip, &headers, &state.pairing).is_some();

    let mut body = json!({
        "ok": true,
        "service": "dudu-gateway",
        "version": env!("CARGO_PKG_VERSION"),
        "hostName": state.current_host_name(),
        "mdnsHost": crate::gateway::config::detect_mdns_hostname(),
        "port": state.current_port(),
        "paired": paired,
    });
    if paired {
        if let Some(obj) = body.as_object_mut() {
            obj.insert("bindHost".to_string(), json!(state.current_bind_host()));
        }
    }

    (StatusCode::OK, Json(body)).into_response()
}

async fn post_pair(
    State(state): State<Arc<GatewayHttpState>>,
    Json(req): Json<PairRequest>,
) -> Response {
    let host_name = state.current_host_name();
    match state.pairing.submit_pair_request(&req, &host_name) {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(err) => {
            let status =
                StatusCode::from_u16(err.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            json_err(status, &err.key, err.error)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JsonPathSeg<'a> {
    Key(&'a str),
    ArrayItem,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VolatileFilter {
    None,
    /// State snapshot (`root_depth = 0` for `/api/v1/state`, `1` for `/api/v1/remote-states`
    /// so top-level machine names like `"now"` are never skipped).
    State { root_depth: usize },
    /// Token analytics snapshot (`wrapped_payload = true` when `?include_status=true`).
    Tokens { wrapped_payload: bool },
}

impl VolatileFilter {
    fn should_skip_scalar(self, path: &[JsonPathSeg<'_>]) -> bool {
        match self {
            VolatileFilter::None => false,
            VolatileFilter::State { root_depth } => {
                if path.len() <= root_depth {
                    return false;
                }
                let rel = &path[root_depth..];
                matches!(
                    rel,
                    [JsonPathSeg::Key("now")]
                        | [JsonPathSeg::Key("server_now_ms")]
                        | [JsonPathSeg::Key("at")]
                        | [JsonPathSeg::Key("pms"), JsonPathSeg::ArrayItem, JsonPathSeg::Key("turn"), JsonPathSeg::Key("elapsed_ms")]
                        | [JsonPathSeg::Key("pms"), JsonPathSeg::ArrayItem, JsonPathSeg::Key("turn"), JsonPathSeg::Key("idle_for_ms")]
                        | [JsonPathSeg::Key("pms"), JsonPathSeg::ArrayItem, JsonPathSeg::Key("turn2"), JsonPathSeg::Key("beat_age_ms")]
                        | [JsonPathSeg::Key("pms"), JsonPathSeg::ArrayItem, JsonPathSeg::Key("turn2"), JsonPathSeg::Key("server_now_ms")]
                        | [JsonPathSeg::Key("pms"), JsonPathSeg::ArrayItem, JsonPathSeg::Key("turn2"), JsonPathSeg::Key("turn"), JsonPathSeg::Key("evidence"), JsonPathSeg::Key("hc"), JsonPathSeg::Key("obs_ms")]
                )
            }
            VolatileFilter::Tokens { wrapped_payload } => {
                if wrapped_payload {
                    matches!(
                        path,
                        [JsonPathSeg::Key("payload"), JsonPathSeg::Key("generated_at")]
                            | [JsonPathSeg::Key("payload"), JsonPathSeg::Key("scan_ms")]
                    )
                } else {
                    matches!(
                        path,
                        [JsonPathSeg::Key("generated_at")] | [JsonPathSeg::Key("scan_ms")]
                    )
                }
            }
        }
    }
}

fn hash_canonical_json<'a>(
    hasher: &mut Sha256,
    value: &'a Value,
    filter: VolatileFilter,
    path: &mut Vec<JsonPathSeg<'a>>,
) {
    match value {
        Value::Null => hasher.update(b"N;"),
        Value::Bool(b) => hasher.update(if *b { b"T;" } else { b"F;" }),
        Value::Number(n) => {
            hasher.update(b"D:");
            let s = n.to_string();
            hasher.update(&(s.len() as u64).to_le_bytes());
            hasher.update(s.as_bytes());
            hasher.update(b";");
        }
        Value::String(s) => {
            hasher.update(b"S:");
            hasher.update(&(s.len() as u64).to_le_bytes());
            hasher.update(s.as_bytes());
            hasher.update(b";");
        }
        Value::Array(items) => {
            hasher.update(b"[");
            hasher.update(&(items.len() as u64).to_le_bytes());
            path.push(JsonPathSeg::ArrayItem);
            for item in items {
                hash_canonical_json(hasher, item, filter, path);
                hasher.update(b",");
            }
            path.pop();
            hasher.update(b"]");
        }
        Value::Object(map) => {
            hasher.update(b"{");
            let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
            keys.sort_unstable();
            for key in keys {
                let Some(child) = map.get(key) else {
                    continue;
                };
                path.push(JsonPathSeg::Key(key));
                let is_scalar = !matches!(child, Value::Object(_) | Value::Array(_));
                if is_scalar && filter.should_skip_scalar(path) {
                    path.pop();
                    continue;
                }
                hasher.update(b"K:");
                hasher.update(&(key.len() as u64).to_le_bytes());
                hasher.update(key.as_bytes());
                hasher.update(b":");
                hash_canonical_json(hasher, child, filter, path);
                path.pop();
                hasher.update(b",");
            }
            hasher.update(b"}");
        }
    }
}

pub(crate) fn compute_canonical_etag(value: &Value, filter: VolatileFilter) -> String {
    let mut hasher = Sha256::new();
    let mut path = Vec::with_capacity(8);
    hash_canonical_json(&mut hasher, value, filter, &mut path);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{:02x}", byte);
    }
    format!("W/\"{}\"", hex)
}

fn strip_weak_etag_prefix(tag: &str) -> &str {
    let trimmed = tag.trim();
    trimmed
        .strip_prefix("W/")
        .or_else(|| trimmed.strip_prefix("w/"))
        .map(str::trim)
        .unwrap_or(trimmed)
}

pub(crate) fn if_none_match_matches(headers: &HeaderMap, current_etag: &str) -> bool {
    let current_opaque = strip_weak_etag_prefix(current_etag);
    if current_opaque.is_empty() {
        return false;
    }
    for raw in headers.get_all(header::IF_NONE_MATCH).iter() {
        let Ok(s) = raw.to_str() else {
            continue;
        };
        for candidate in s.split(',') {
            let trimmed = candidate.trim();
            if trimmed == "*" {
                return true;
            }
            if strip_weak_etag_prefix(trimmed) == current_opaque {
                return true;
            }
        }
    }
    false
}

fn snapshot_value_etag_response(
    req_headers: &HeaderMap,
    res: Result<Value, String>,
    filter: VolatileFilter,
) -> Response {
    let val = match res {
        Ok(v) => v,
        Err(err) => return core_result_to_response::<Value>(Err(err)),
    };
    let etag = compute_canonical_etag(&val, filter);
    let etag_hv = HeaderValue::from_str(&etag)
        .unwrap_or_else(|_| HeaderValue::from_static("W/\"0\""));
    let cache_ctrl = HeaderValue::from_static("no-cache");
    if if_none_match_matches(req_headers, &etag) {
        return (
            StatusCode::NOT_MODIFIED,
            [(header::ETAG, etag_hv), (header::CACHE_CONTROL, cache_ctrl)],
        )
            .into_response();
    }
    (
        StatusCode::OK,
        [(header::ETAG, etag_hv), (header::CACHE_CONTROL, cache_ctrl)],
        Json(val),
    )
        .into_response()
}

fn snapshot_etag_response<T: serde::Serialize>(
    req_headers: &HeaderMap,
    res: Result<T, String>,
    filter: VolatileFilter,
) -> Response {
    match res {
        Ok(val) => match serde_json::to_value(val) {
            Ok(json_val) => snapshot_value_etag_response(req_headers, Ok(json_val), filter),
            Err(err) => json_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "serialization_error",
                err.to_string(),
            ),
        },
        Err(err) => core_result_to_response::<Value>(Err(err)),
    }
}

async fn get_bootstrap(
    headers: HeaderMap,
    State(state): State<Arc<GatewayHttpState>>,
) -> Response {
    snapshot_etag_response(&headers, app_bootstrap_core(&state.core).await, VolatileFilter::None)
}

async fn get_state(
    headers: HeaderMap,
    State(state): State<Arc<GatewayHttpState>>,
) -> Response {
    etagged_snapshot_response(&headers, state.snapshots.state(&state.core).await)
}

#[derive(Debug, Default, Deserialize)]
struct TokensQuery {
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    force: Option<bool>,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    include_status: bool,
}

async fn get_pm_tokens(
    headers: HeaderMap,
    Query(query): Query<TokensQuery>,
    State(state): State<Arc<GatewayHttpState>>,
) -> Response {
    let result = state
        .snapshots
        .tokens(&state.core, query.scope, query.force.unwrap_or(false), query.machine)
        .await;
    if query.include_status {
        snapshot_etag_response(
            &headers,
            result.map(|r| r.as_ref().clone()),
            VolatileFilter::Tokens {
                wrapped_payload: true,
            },
        )
    } else {
        snapshot_value_etag_response(
            &headers,
            result.map(|r| r.payload.clone()),
            VolatileFilter::Tokens {
                wrapped_payload: false,
            },
        )
    }
}

async fn get_remote_states(
    headers: HeaderMap,
    State(state): State<Arc<GatewayHttpState>>,
) -> Response {
    etagged_snapshot_response(&headers, state.snapshots.remote_states(&state.core).await)
}

// ---- Snapshot caches for /state, /tokens and /remote-states ------------------
//
// These reads cost from half a second (warm local state) to many seconds (cold
// pmlib, token scans, a poll of every remote machine). The gateway keeps the last
// result in memory (see `snapshot_cache`): fresh values are served as is, older
// ones at once while one shared background load replaces them, and concurrent
// requests share a single load.
//
// They stay current because:
// - a ledger change (the watcher bumps `HostCore::state_generation` before it
//   publishes the event), `HostCore::invalidate_state_cache`, or a successful
//   mutating request (`SNAPSHOT_MUTATING_PATHS`) makes the cached state old, so
//   the next `/state` waits for a new read (a client refetching after a WebSocket
//   `ledger` event never gets the previous state);
// - remote states are also dropped after a mutating request, and refreshed every
//   `REMOTE_KEEPWARM_EVERY` while a client has asked for them recently;
// - `force=true` on `/tokens` still waits for a new scan.

const STATE_FRESH: Duration = Duration::from_millis(1500);
const STATE_STALE: Duration = Duration::from_secs(10);
const TOKENS_FRESH: Duration = Duration::from_secs(20);
const TOKENS_STALE: Duration = Duration::from_secs(600);
const REMOTE_FRESH: Duration = Duration::from_secs(10);
const REMOTE_STALE: Duration = Duration::from_secs(600);
const REMOTE_KEEPWARM_EVERY: Duration = Duration::from_secs(15);
/// Background refreshes run only while a client asked within this window.
const SNAPSHOT_DEMAND_WINDOW: Duration = Duration::from_secs(120);

const STATE_KEY: &str = "state";
const REMOTE_KEY: &str = "remote";

/// Requests that can change PM state, here or on a remote machine.
const SNAPSHOT_MUTATING_PATHS: &[&str] = &[
    "/api/v1/pm/exec",
    "/api/v1/pm/approval/decide",
    "/api/v1/pm/stop-turn",
    "/api/v1/quick/stop-turn",
    "/api/v1/thread/stop-turn",
    "/api/v1/hc/answer-question",
    "/api/v1/hc/attach-space",
    "/api/v1/hc/label",
    "/api/v1/setup/run",
];

/// A snapshot with its ETag, computed once per load instead of per request.
pub(crate) struct EtaggedSnapshot {
    value: Value,
    etag: String,
}

impl EtaggedSnapshot {
    fn new(value: Value, filter: VolatileFilter) -> Self {
        let etag = compute_canonical_etag(&value, filter);
        Self { value, etag }
    }
}

type SnapshotArc = Arc<EtaggedSnapshot>;

pub(crate) struct GatewaySnapshots {
    state: Arc<SnapshotCache<SnapshotArc>>,
    remote: Arc<SnapshotCache<SnapshotArc>>,
    tokens: Arc<SnapshotCache<Arc<TokenQueryResult>>>,
}

fn load_state(core: Arc<HostCore>) -> impl std::future::Future<Output = Result<SnapshotArc, String>> + Send + 'static {
    async move {
        let value = pm_state_core(&core).await?;
        Ok(Arc::new(EtaggedSnapshot::new(value, VolatileFilter::State { root_depth: 0 })))
    }
}

fn load_remote_states(core: Arc<HostCore>) -> impl std::future::Future<Output = Result<SnapshotArc, String>> + Send + 'static {
    async move {
        let states = pm_remote_states_core(&core).await?;
        let value = serde_json::to_value(states).map_err(|e| e.to_string())?;
        Ok(Arc::new(EtaggedSnapshot::new(value, VolatileFilter::State { root_depth: 1 })))
    }
}

fn load_tokens(
    core: Arc<HostCore>,
    scope: Option<String>,
    force: bool,
    machine: Option<String>,
) -> impl std::future::Future<Output = Result<Arc<TokenQueryResult>, String>> + Send + 'static {
    async move {
        pm_tokens_with_status_core(&core, scope, force.then_some(true), machine)
            .await
            .map(Arc::new)
    }
}

fn tokens_cache_key(scope: Option<&str>, machine: Option<&str>) -> String {
    let (machine, scope) = resolve_tokens_target(scope, machine);
    format!(
        "{}::{}",
        machine.as_deref().unwrap_or(""),
        scope.as_deref().unwrap_or("__all__")
    )
}

impl GatewaySnapshots {
    fn new(core: &HostCore) -> Self {
        Self {
            state: Arc::new(
                SnapshotCache::new(STATE_FRESH, STATE_STALE)
                    .with_external_generation(core.state_generation.clone()),
            ),
            remote: Arc::new(SnapshotCache::new(REMOTE_FRESH, REMOTE_STALE)),
            tokens: Arc::new(SnapshotCache::new(TOKENS_FRESH, TOKENS_STALE)),
        }
    }

    async fn state(&self, core: &Arc<HostCore>) -> Result<SnapshotArc, String> {
        let core = core.clone();
        self.state.get(STATE_KEY, move || load_state(core)).await
    }

    async fn remote_states(&self, core: &Arc<HostCore>) -> Result<SnapshotArc, String> {
        let core = core.clone();
        self.remote.get(REMOTE_KEY, move || load_remote_states(core)).await
    }

    async fn tokens(
        &self,
        core: &Arc<HostCore>,
        scope: Option<String>,
        force: bool,
        machine: Option<String>,
    ) -> Result<Arc<TokenQueryResult>, String> {
        let key = tokens_cache_key(scope.as_deref(), machine.as_deref());
        let core = core.clone();
        let loader = move || load_tokens(core, scope, force, machine);
        if force {
            self.tokens.get_forced(&key, loader).await
        } else {
            self.tokens.get(&key, loader).await
        }
    }

    /// Start loading what a client opening the app asks for first.
    fn prewarm(&self, core: &Arc<HostCore>) {
        let c = core.clone();
        self.state.refresh_in_background(STATE_KEY, move || load_state(c));
        let c = core.clone();
        self.tokens.refresh_in_background(&tokens_cache_key(None, None), move || {
            load_tokens(c, None, false, None)
        });
        let c = core.clone();
        self.remote.refresh_in_background(REMOTE_KEY, move || load_remote_states(c));
    }

    /// The watcher already bumped the state generation before publishing, so the
    /// cached state is old by now; start the reload a client is about to ask for.
    fn on_ledger_changed(&self, core: &Arc<HostCore>) {
        if self.state.demanded_within(STATE_KEY, SNAPSHOT_DEMAND_WINDOW) {
            let c = core.clone();
            self.state.refresh_in_background(STATE_KEY, move || load_state(c));
        }
    }

    fn keep_remote_warm(&self, core: &Arc<HostCore>) {
        if self.remote.demanded_within(REMOTE_KEY, SNAPSHOT_DEMAND_WINDOW) {
            let c = core.clone();
            self.remote.refresh_in_background(REMOTE_KEY, move || load_remote_states(c));
        }
    }

    pub(crate) fn after_write(&self) {
        self.state.invalidate();
        self.remote.invalidate();
    }
}

/// Warm the snapshot caches now, then keep them current: reload state after
/// ledger changes and remote states on a timer, while clients use them. Stops
/// once the server holding `state` is gone.
pub fn spawn_snapshot_warmer(state: &Arc<GatewayHttpState>) {
    state.snapshots.prewarm(&state.core);
    let weak = Arc::downgrade(state);
    let mut events = state.core.event_bus.subscribe();
    spawn_bg(async move {
        let mut tick = tokio::time::interval(REMOTE_KEEPWARM_EVERY);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tick.tick().await;
        loop {
            tokio::select! {
                ev = events.recv() => {
                    let ledger_changed = match ev {
                        Ok((_, GatewayEvent::LedgerChanged(_))) => true,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => true,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        Ok(_) => false,
                    };
                    if !ledger_changed {
                        continue;
                    }
                    // One reload for a burst of ledger events.
                    while let Ok(_) | Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) =
                        events.try_recv()
                    {}
                    let Some(state) = weak.upgrade() else { break };
                    state.snapshots.on_ledger_changed(&state.core);
                }
                _ = tick.tick() => {
                    let Some(state) = weak.upgrade() else { break };
                    state.snapshots.keep_remote_warm(&state.core);
                }
            }
        }
    });
}

/// After a successful mutating request, drop the cached state so the client's
/// next read reflects its own write.
async fn invalidate_snapshots_after_write(
    State(state): State<Arc<GatewayHttpState>>,
    req: Request,
    next: Next,
) -> Response {
    let mutating =
        req.method() == Method::POST && SNAPSHOT_MUTATING_PATHS.contains(&req.uri().path());
    let resp = next.run(req).await;
    if mutating && resp.status().is_success() {
        state.snapshots.after_write();
    }
    resp
}

fn etagged_snapshot_response(req_headers: &HeaderMap, res: Result<SnapshotArc, String>) -> Response {
    let snap = match res {
        Ok(s) => s,
        Err(err) => return core_result_to_response::<Value>(Err(err)),
    };
    let etag_hv = HeaderValue::from_str(&snap.etag)
        .unwrap_or_else(|_| HeaderValue::from_static("W/\"0\""));
    let cache_ctrl = HeaderValue::from_static("no-cache");
    if if_none_match_matches(req_headers, &snap.etag) {
        return (
            StatusCode::NOT_MODIFIED,
            [(header::ETAG, etag_hv), (header::CACHE_CONTROL, cache_ctrl)],
        )
            .into_response();
    }
    (
        StatusCode::OK,
        [(header::ETAG, etag_hv), (header::CACHE_CONTROL, cache_ctrl)],
        Json(&snap.value),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectQueryBody {
    subcommand: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    machine: Option<String>,
}

async fn post_project_query(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<ProjectQueryBody>,
) -> Response {
    let change = body.subcommand == "change";
    let result = pm_project_query_core(&state.core, body.subcommand, body.args, body.machine).await;
    if change {
        if let Err(ref code) = result {
            let status = match code.as_str() {
                "stale_snapshot" => StatusCode::CONFLICT,
                "expired" => StatusCode::GONE,
                "not_found" => StatusCode::NOT_FOUND,
                "forbidden" => StatusCode::FORBIDDEN,
                "invalid_cursor" | "invalid_request" | "unsupported_diff_format" => StatusCode::BAD_REQUEST,
                "invalid_diff_response" => StatusCode::BAD_GATEWAY,
                _ => return core_result_to_response(result),
            };
            return json_err(status, code, code.as_str());
        }
    }
    core_result_to_response(result)
}

async fn post_helper_session(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HelperSessionQuery>,
) -> Response {
    core_result_to_response(pm_helper_session_core(&state.core, body).await)
}

async fn post_pm_approval_get(
    State(state): State<Arc<GatewayHttpState>>,
    req: Request,
) -> Response {
    let can_decide = matches!(
        req.extensions().get::<CallerIdentity>(),
        Some(CallerIdentity::PairedDevice { .. })
    );
    let body = match axum::body::to_bytes(req.into_body(), MAX_JSON_BODY_BYTES).await {
        Ok(b) => b,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, "bad_request", format!("invalid body: {e}")),
    };
    let parsed: ApprovalGetRequest = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, "bad_request", format!("invalid JSON: {e}")),
    };
    core_result_to_response(pm_approval_get_core(&state.core, parsed, can_decide).await)
}

async fn post_pm_approval_decide(
    State(state): State<Arc<GatewayHttpState>>,
    req: Request,
) -> Response {
    let device_id = match req.extensions().get::<CallerIdentity>() {
        Some(CallerIdentity::PairedDevice { device_id }) => device_id.clone(),
        _ => {
            return json_err(
                StatusCode::FORBIDDEN,
                "local_owner_forbidden",
                "Approval decisions via Gateway require a paired device token; use the desktop app or your terminal.",
            );
        }
    };
    let body = match axum::body::to_bytes(req.into_body(), MAX_JSON_BODY_BYTES).await {
        Ok(b) => b,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, "bad_request", format!("invalid body: {e}")),
    };
    let parsed: ApprovalDecideRequest = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, "bad_request", format!("invalid JSON: {e}")),
    };
    core_result_to_response(
        pm_approval_decide_core(&state.core, parsed, ApprovalChannel::Gateway { device_id }).await,
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuickQueryBody {
    subcommand: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    machine: Option<String>,
}

async fn post_quick_query(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<QuickQueryBody>,
) -> Response {
    core_result_to_response(
        pm_quick_query_core(&state.core, body.subcommand, body.args, body.machine).await,
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PmExecBody {
    args: Vec<String>,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptWatchBody {
    scope: String,
    id: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    owner: Option<String>,
}

async fn post_transcript_watch(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<TranscriptWatchBody>,
) -> Response {
    let env = state.core.get_env().await;
    let owner = body.owner.as_deref().unwrap_or("http");
    core_result_to_response(state.core.transcript_watcher.subscribe(
        &env,
        &body.scope,
        &body.id,
        body.path.as_deref(),
        owner,
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptUnwatchBody {
    scope: String,
    id: String,
    #[serde(default)]
    owner: Option<String>,
}

async fn post_transcript_unwatch(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<TranscriptUnwatchBody>,
) -> Response {
    let owner = body.owner.as_deref().unwrap_or("http");
    let removed = state
        .core
        .transcript_watcher
        .unsubscribe(&body.scope, &body.id, owner);
    (StatusCode::OK, Json(json!({ "ok": true, "removed": removed }))).into_response()
}

async fn post_pm_stop(
    State(state): State<Arc<GatewayHttpState>>,
    Json(request): Json<crate::pm_stop::StopRequest>,
) -> Response {
    core_result_to_response(crate::pm_stop::stop(&state.core, request).await)
}

async fn post_quick_stop(
    State(state): State<Arc<GatewayHttpState>>,
    Json(mut request): Json<crate::pm_stop::StopRequest>,
) -> Response {
    request.scope = crate::pm_stop::StopScope::Quick;
    core_result_to_response(crate::pm_stop::stop(&state.core, request).await)
}

async fn post_thread_stop(
    State(state): State<Arc<GatewayHttpState>>,
    Json(mut request): Json<crate::pm_stop::StopRequest>,
) -> Response {
    request.scope = crate::pm_stop::StopScope::Thread;
    core_result_to_response(crate::pm_stop::stop(&state.core, request).await)
}

// Both UI command forms put the message ID immediately after the project slug.
// Never search arbitrary argv: option-like text after "--" may be the message.
fn project_send_msg_id(args: &[String]) -> Option<&str> {
    let [project, send, _, flag, id, ..] = args else { return None };
    if project != "project" || send != "send" || !matches!(flag.as_str(), "--msg-id" | "--client-msg-id") {
        return None;
    }
    let bytes = id.as_bytes();
    (bytes.len() <= 128 && bytes.first()?.is_ascii_alphanumeric()
        && bytes.iter().all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(b)))
        .then_some(id)
}

fn write_send_stage(mut out: impl Write, id: &str, stage: &str, elapsed: Duration) {
    let _ = writeln!(out, "msg_id={id} stage={stage} elapsed_ms={}", elapsed.as_millis());
}

fn is_known_pm_global_value_flag(flag: &str) -> bool {
    matches!(
        flag,
        "--home"
            | "--pm-home"
            | "--ledger"
            | "--project"
            | "-p"
            | "--dir"
            | "--cwd"
            | "--repo"
            | "--machine"
            | "-m"
            | "--on"
            | "--config"
            | "-c"
            | "--profile"
            | "--format"
    )
}

fn is_known_pm_global_bool_flag(flag: &str) -> bool {
    matches!(
        flag,
        "-h" | "--help"
            | "-V"
            | "--version"
            | "-v"
            | "--verbose"
            | "-q"
            | "--quiet"
            | "--json"
            | "--debug"
            | "--no-color"
            | "--color"
    )
}

fn match_blocked_pm_subcommand(token: &str) -> Option<&'static str> {
    let trimmed = token.trim();
    if trimmed.eq_ignore_ascii_case("secret") {
        Some("secret")
    } else if trimmed.eq_ignore_ascii_case("secrets") {
        Some("secrets")
    } else {
        None
    }
}

/// Detect whether a Gateway `/api/v1/pm/exec` argv invokes a forbidden subcommand
/// (`secret` / `secrets`), whether passed directly as `args[0]` or after leading global
/// flags such as `--home <dir>`, `--project <slug>`, `--project=<slug>`, boolean flags,
/// unknown leading flags, or `--`.
pub(crate) fn blocked_pm_exec_subcommand(args: &[String]) -> Option<&'static str> {
    if args.is_empty() {
        return None;
    }

    let mut visited = vec![false; args.len()];
    let mut stack = Vec::with_capacity(8);
    stack.push(0usize);

    while let Some(idx) = stack.pop() {
        if idx >= args.len() || visited[idx] {
            continue;
        }
        visited[idx] = true;

        let tok = args[idx].trim();
        if tok.is_empty() {
            stack.push(idx + 1);
            continue;
        }

        if tok == "--" {
            if let Some(sub) = args.get(idx + 1).and_then(|s| match_blocked_pm_subcommand(s)) {
                return Some(sub);
            }
            continue;
        }

        if !tok.starts_with('-') || tok == "-" {
            if let Some(sub) = match_blocked_pm_subcommand(tok) {
                return Some(sub);
            }
            continue;
        }

        if tok.contains('=') {
            stack.push(idx + 1);
        } else if is_known_pm_global_value_flag(tok) {
            stack.push(idx + 2);
        } else if is_known_pm_global_bool_flag(tok) {
            stack.push(idx + 1);
        } else {
            // Unknown leading flag: check both boolean-flag (next token is next flag/subcommand)
            // and value-taking-flag (next token is flag value, following token is flag/subcommand).
            stack.push(idx + 1);
            stack.push(idx + 2);
        }
    }

    None
}

async fn post_pm_exec(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<PmExecBody>,
) -> Response {
    if let Some(subcmd) = blocked_pm_exec_subcommand(&body.args) {
        return json_err(
            StatusCode::FORBIDDEN,
            "secret_exec_forbidden",
            format!(
                "Subcommand '{}' is forbidden on Gateway /api/v1/pm/exec",
                subcmd
            ),
        );
    }
    let start = Instant::now();
    let Some(id) = project_send_msg_id(&body.args).map(str::to_owned) else {
        return core_result_to_response(pm_exec_core(&state.core, body.args, body.machine, body.cwd).await);
    };
    let mut previous = start;
    let mut finished = |stage| {
        let now = Instant::now();
        write_send_stage(std::io::stderr().lock(), &id, stage, now - previous);
        previous = now;
    };
    let result = pm_exec_cli_stages(&state.core, body.args, body.machine, body.cwd, &mut finished).await;
    let response = core_result_to_response(result);
    finished("response");
    write_send_stage(std::io::stderr().lock(), &id, "handler", start.elapsed());
    response
}

async fn get_setup_status(
    headers: HeaderMap,
    State(state): State<Arc<GatewayHttpState>>,
) -> Response {
    snapshot_etag_response(&headers, pm_setup_status_core(&state.core).await, VolatileFilter::None)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetupRunBody {
    #[serde(default)]
    agents: Option<Vec<String>>,
    #[serde(default)]
    uninstall: Option<bool>,
}

async fn post_setup_run(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<SetupRunBody>,
) -> Response {
    core_result_to_response(pm_setup_run_core(&state.core, body.agents, body.uninstall).await)
}

#[derive(Debug, Default, Deserialize)]
struct HcTerminalsQuery {
    #[serde(default)]
    all: Option<bool>,
}

async fn get_hc_terminals(
    headers: HeaderMap,
    Query(query): Query<HcTerminalsQuery>,
    State(state): State<Arc<GatewayHttpState>>,
) -> Response {
    snapshot_etag_response(
        &headers,
        hc_terminals_core(&state.core, query.all).await,
        VolatileFilter::None,
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HcReadBody {
    terminal: String,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    lines: Option<u32>,
    #[serde(default)]
    require_workbench_shell: bool,
    #[serde(default)]
    workbench_project: Option<String>,
}

async fn post_hc_read(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcReadBody>,
) -> Response {
    let target = qualify_hc_terminal(body.machine.as_deref(), &body.terminal);
    if body.require_workbench_shell {
        if let Err(err) = hc_verify_workbench_shell_core(
            &state.core,
            target.clone(),
            body.workbench_project,
        )
        .await
        {
            return core_result_to_response::<serde_json::Value>(Err(err));
        }
    }
    core_result_to_response(hc_read_core(&state.core, target, body.lines).await)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HcSendBody {
    terminal: String,
    #[serde(default)]
    machine: Option<String>,
    text: String,
    #[serde(default)]
    force: Option<bool>,
    #[serde(default)]
    wait: Option<bool>,
    #[serde(default)]
    require_workbench_shell: bool,
    #[serde(default)]
    workbench_project: Option<String>,
}

async fn post_hc_send(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcSendBody>,
) -> Response {
    let target = qualify_hc_terminal(body.machine.as_deref(), &body.terminal);
    if body.require_workbench_shell {
        if let Err(err) = hc_verify_workbench_shell_core(
            &state.core,
            target.clone(),
            body.workbench_project,
        )
        .await
        {
            return core_result_to_response::<serde_json::Value>(Err(err));
        }
    }
    core_result_to_response(
        hc_send_core(&state.core, target, body.text, body.force, body.wait).await,
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HcKeysBody {
    terminal: String,
    #[serde(default)]
    machine: Option<String>,
    keys: Vec<String>,
    #[serde(default)]
    require_workbench_shell: bool,
    #[serde(default)]
    workbench_project: Option<String>,
}

async fn post_hc_keys(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcKeysBody>,
) -> Response {
    let target = qualify_hc_terminal(body.machine.as_deref(), &body.terminal);
    if body.require_workbench_shell {
        if let Err(err) = hc_verify_workbench_shell_core(
            &state.core,
            target.clone(),
            body.workbench_project,
        )
        .await
        {
            return core_result_to_response::<serde_json::Value>(Err(err));
        }
    }
    core_result_to_response(hc_keys_core(&state.core, target, body.keys).await)
}

async fn post_hc_answer_question(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcAnswerQuestionRequest>,
) -> Response {
    core_result_to_response(hc_answer_question_core(&state.core, body).await)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HcInterruptBody {
    terminal: String,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    require_workbench_shell: bool,
    #[serde(default)]
    workbench_project: Option<String>,
}

async fn post_hc_interrupt(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcInterruptBody>,
) -> Response {
    let target = qualify_hc_terminal(body.machine.as_deref(), &body.terminal);
    if body.require_workbench_shell {
        if let Err(err) = hc_verify_workbench_shell_core(
            &state.core,
            target.clone(),
            body.workbench_project,
        )
        .await
        {
            return core_result_to_response::<serde_json::Value>(Err(err));
        }
    }
    core_result_to_response(hc_interrupt_core(&state.core, target).await)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HcSpawnWorkbenchShellBody {
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    quick_id: Option<String>,
}

async fn post_hc_spawn_workbench_shell(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcSpawnWorkbenchShellBody>,
) -> Response {
    core_result_to_response(
        hc_spawn_workbench_shell_for_scope_core(
            &state.core,
            body.cwd,
            body.machine,
            body.project,
            body.quick_id,
        )
        .await,
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HcVerifyWorkbenchShellBody {
    terminal: String,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    quick_id: Option<String>,
}

async fn post_hc_verify_workbench_shell(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcVerifyWorkbenchShellBody>,
) -> Response {
    let target = qualify_hc_terminal(body.machine.as_deref(), &body.terminal);
    core_result_to_response(
        hc_verify_workbench_shell_for_scope_core(&state.core, target, body.project, body.quick_id)
            .await,
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HcCloseWorkbenchShellBody {
    terminal: String,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    quick_id: Option<String>,
}

async fn post_hc_close_workbench_shell(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcCloseWorkbenchShellBody>,
) -> Response {
    let target = qualify_hc_terminal(body.machine.as_deref(), &body.terminal);
    core_result_to_response(
        hc_close_workbench_shell_for_scope_core(&state.core, target, body.project, body.quick_id)
            .await,
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HcLabelBody {
    terminal: String,
    #[serde(default)]
    machine: Option<String>,
    labels: Vec<String>,
}

async fn post_hc_label(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcLabelBody>,
) -> Response {
    let target = qualify_hc_terminal(body.machine.as_deref(), &body.terminal);
    core_result_to_response(hc_label_core(&state.core, target, body.labels).await)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HcAttachRemoteSpaceBody {
    machine: String,
    terminal: String,
    #[serde(default, alias = "display_name")]
    display_name: String,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default, alias = "reuse_space_id")]
    reuse_space_id: Option<String>,
}

async fn post_hc_attach_space(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcAttachRemoteSpaceBody>,
) -> Response {
    core_result_to_response(
        hc_attach_remote_space_core(
            &state.core,
            body.machine,
            body.terminal,
            body.display_name,
            body.slug,
            body.reuse_space_id,
        )
        .await,
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RepoFilesBody {
    repo: String,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

async fn post_repo_files(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<RepoFilesBody>,
) -> Response {
    core_result_to_response(repo_files_core(&state.core, body.repo, body.machine, body.limit).await)
}

#[derive(Deserialize)]
struct ListDirsBody {
    path: Option<String>,
    machine: Option<String>,
}

async fn post_dirs(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<ListDirsBody>,
) -> Response {
    core_result_to_response(list_dirs_core(&state.core, body.path, body.machine).await)
}

#[derive(Deserialize)]
struct ListDirEntriesBody {
    path: String,
    #[serde(default)]
    machine: Option<String>,
}

async fn post_dir_entries(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<ListDirEntriesBody>,
) -> Response {
    core_result_to_response(list_dir_entries_core(&state.core, body.path, body.machine).await)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileBase64Body {
    path: String,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default, alias = "max_bytes")]
    max_bytes: Option<u64>,
}

async fn post_files_base64(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<FileBase64Body>,
) -> Response {
    core_result_to_response(
        read_local_file_base64_core(&state.core, body.path, body.machine, body.max_bytes).await,
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentUploadBody {
    #[serde(default, alias = "project_slug")]
    project_slug: Option<String>,
    #[serde(default, alias = "dest_dir")]
    dest_dir: Option<String>,
    #[serde(alias = "file_name")]
    file_name: String,
    #[serde(alias = "data_base64")]
    data_base64: String,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    terminal: Option<String>,
}

async fn post_attachments_upload(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<AttachmentUploadBody>,
) -> Response {
    core_result_to_response(
        upload_attachment_core(
            &state.core,
            body.project_slug,
            body.dest_dir,
            body.file_name,
            body.data_base64,
            body.machine,
            body.terminal,
        )
        .await,
    )
}

#[derive(Deserialize)]
struct WorkbenchSessionsQuery {
    project: Option<String>,
}

async fn get_workbench_sessions(
    State(state): State<Arc<GatewayHttpState>>,
    Query(query): Query<WorkbenchSessionsQuery>,
) -> Response {
    let sessions = state
        .core
        .workbench
        .list_mirror_sessions(query.project.as_deref());
    (
        StatusCode::OK,
        Json(json!({
            "sessions": sessions,
            "hostRole": state.core.workbench.native_capabilities().supported,
        })),
    )
        .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkbenchFrameBody {
    session_id: String,
    #[serde(default = "default_true")]
    refresh: bool,
    #[serde(default = "default_true")]
    include_snapshot: bool,
}

fn default_true() -> bool {
    true
}

async fn post_workbench_frame(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<WorkbenchFrameBody>,
) -> Response {
    match state
        .core
        .workbench
        .capture_session_frame(&body.session_id, body.refresh, body.include_snapshot)
        .await
    {
        Ok(frame) => (StatusCode::OK, Json(frame)).into_response(),
        Err(err) => {
            let status = match err.code {
                crate::workbench::WppErrorCode::NoSession => StatusCode::NOT_FOUND,
                crate::workbench::WppErrorCode::NoViewer => StatusCode::SERVICE_UNAVAILABLE,
                crate::workbench::WppErrorCode::PolicyDenied => StatusCode::FORBIDDEN,
                crate::workbench::WppErrorCode::StaleRef => StatusCode::CONFLICT,
                _ => StatusCode::BAD_REQUEST,
            };
            json_err(status, "workbench_error", err.message)
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkbenchAnnotationImageBody {
    project_slug: Option<String>,
    session_id: Option<String>,
    png_base64: String,
    machine: Option<String>,
    terminal: Option<String>,
}

async fn post_workbench_annotation_image(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<WorkbenchAnnotationImageBody>,
) -> Response {
    core_result_to_response(
        crate::workbench::save_annotated_png_core(
            &state.core,
            body.project_slug,
            body.session_id,
            body.png_base64,
            body.machine,
            body.terminal,
        )
        .await,
    )
}

async fn get_devices(
    State(state): State<Arc<GatewayHttpState>>,
    req: Request,
) -> Response {
    if req.extensions().get::<CallerIdentity>() != Some(&CallerIdentity::LocalOwner) {
        return json_err(StatusCode::FORBIDDEN, "forbidden", "Local owner required");
    }
    let devices = state.pairing.list_devices();
    (StatusCode::OK, Json::<Value>(json!({ "devices": devices }))).into_response()
}

async fn post_unpair(
    State(state): State<Arc<GatewayHttpState>>,
    req: Request,
) -> Response {
    match req.extensions().get::<CallerIdentity>() {
        Some(CallerIdentity::PairedDevice { device_id }) => {
            match state.pairing.revoke_device(device_id) {
                Ok(removed) => (
                    StatusCode::OK,
                    Json(json!({ "ok": true, "revoked": removed, "deviceId": device_id })),
                )
                    .into_response(),
                Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, "storage_error", e),
            }
        }
        _ => json_err(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Paired device token required",
        ),
    }
}

async fn delete_device(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<GatewayHttpState>>,
    req: Request,
) -> Response {
    if req.extensions().get::<CallerIdentity>() != Some(&CallerIdentity::LocalOwner) {
        return json_err(StatusCode::FORBIDDEN, "forbidden", "Local owner required");
    }
    match state.pairing.revoke_device(&id) {
        Ok(removed) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "revoked": removed })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, "storage_error", e),
    }
}

// Remote machines. Listing and testing are reads, open to any signed-in caller like
// `/hc/terminals`; adding (`--via` runs a command on this computer), renaming, removing and
// updating change this computer's hc setup, so only its owner may, like `/devices`.

fn local_owner_only(identity: &Option<Extension<CallerIdentity>>) -> Option<Response> {
    match identity {
        Some(Extension(CallerIdentity::LocalOwner)) => None,
        _ => Some(json_err(StatusCode::FORBIDDEN, "forbidden", "Local owner required")),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HcMachineBody {
    machine: String,
    #[serde(default)]
    new_name: Option<String>,
}

async fn get_hc_machines(State(state): State<Arc<GatewayHttpState>>) -> Response {
    (StatusCode::OK, Json(hc_machine_list_core(&state.core).await)).into_response()
}

async fn post_hc_machine_test(
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcMachineBody>,
) -> Response {
    (StatusCode::OK, Json(hc_machine_test_core(&state.core, body.machine).await)).into_response()
}

async fn post_hc_machine_add(
    identity: Option<Extension<CallerIdentity>>,
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcMachineAddInput>,
) -> Response {
    if let Some(denied) = local_owner_only(&identity) {
        return denied;
    }
    (StatusCode::OK, Json(hc_machine_add_core(&state.core, body).await)).into_response()
}

async fn post_hc_machine_rename(
    identity: Option<Extension<CallerIdentity>>,
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcMachineBody>,
) -> Response {
    if let Some(denied) = local_owner_only(&identity) {
        return denied;
    }
    let new_name = body.new_name.unwrap_or_default();
    (StatusCode::OK, Json(hc_machine_rename_core(&state.core, body.machine, new_name).await)).into_response()
}

async fn post_hc_machine_remove(
    identity: Option<Extension<CallerIdentity>>,
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcMachineBody>,
) -> Response {
    if let Some(denied) = local_owner_only(&identity) {
        return denied;
    }
    (StatusCode::OK, Json(hc_machine_remove_core(&state.core, body.machine).await)).into_response()
}

async fn post_hc_machine_update(
    identity: Option<Extension<CallerIdentity>>,
    State(state): State<Arc<GatewayHttpState>>,
    Json(body): Json<HcMachineBody>,
) -> Response {
    if let Some(denied) = local_owner_only(&identity) {
        return denied;
    }
    (StatusCode::OK, Json(hc_machine_update_core(&state.core, body.machine).await)).into_response()
}

pub fn build_gateway_router(state: Arc<GatewayHttpState>) -> Router {
    let protected = Router::new()
        .route("/api/v1/bootstrap", get(get_bootstrap))
        .route("/api/v1/state", get(get_state))
        .route("/api/v1/tokens", get(get_pm_tokens))
        .route("/api/v1/remote-states", get(get_remote_states))
        .route("/api/v1/project/query", post(post_project_query))
        .route("/api/v1/quick/query", post(post_quick_query))
        .route("/api/v1/transcript/watch", post(post_transcript_watch))
        .route("/api/v1/transcript/unwatch", post(post_transcript_unwatch))
        .route("/api/v1/helper/session", post(post_helper_session))
        .route("/api/v1/pm/approval/get", post(post_pm_approval_get))
        .route("/api/v1/pm/approval/decide", post(post_pm_approval_decide))
        .route("/api/v1/pm/stop-turn", post(post_pm_stop))
        .route("/api/v1/quick/stop-turn", post(post_quick_stop))
        .route("/api/v1/thread/stop-turn", post(post_thread_stop))
        .route("/api/v1/pm/exec", post(post_pm_exec))
        .route("/api/v1/setup/status", get(get_setup_status))
        .route("/api/v1/setup/run", post(post_setup_run))
        .route("/api/v1/hc/terminals", get(get_hc_terminals))
        .route("/api/v1/hc/read", post(post_hc_read))
        .route("/api/v1/hc/send", post(post_hc_send))
        .route("/api/v1/hc/keys", post(post_hc_keys))
        .route("/api/v1/hc/answer-question", post(post_hc_answer_question))
        .route("/api/v1/hc/interrupt", post(post_hc_interrupt))
        .route("/api/v1/hc/workbench-shell/spawn", post(post_hc_spawn_workbench_shell))
        .route("/api/v1/hc/workbench-shell/verify", post(post_hc_verify_workbench_shell))
        .route("/api/v1/hc/workbench-shell/close", post(post_hc_close_workbench_shell))
        .route("/api/v1/hc/label", post(post_hc_label))
        .route("/api/v1/hc/attach-space", post(post_hc_attach_space))
        .route("/api/v1/fs/dirs", post(post_dirs))
        .route("/api/v1/fs/entries", post(post_dir_entries))
        .route("/api/v1/repo/files", post(post_repo_files))
        .route("/api/v1/files/base64", post(post_files_base64))
        .route("/api/v1/attachments/upload", post(post_attachments_upload))
        .route("/api/v1/workbench/sessions", get(get_workbench_sessions))
        .route("/api/v1/workbench/frame", post(post_workbench_frame))
        .route(
            "/api/v1/workbench/annotations/image",
            post(post_workbench_annotation_image),
        )
        .route("/api/v1/hc/machines", get(get_hc_machines))
        .route("/api/v1/hc/machines/test", post(post_hc_machine_test))
        .route("/api/v1/hc/machines/add", post(post_hc_machine_add))
        .route("/api/v1/hc/machines/rename", post(post_hc_machine_rename))
        .route("/api/v1/hc/machines/remove", post(post_hc_machine_remove))
        .route("/api/v1/hc/machines/update", post(post_hc_machine_update))
        .route("/api/v1/devices", get(get_devices))
        .route("/api/v1/devices/:id", delete(delete_device))
        .route("/api/v1/unpair", post(post_unpair))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            invalidate_snapshots_after_write,
        ))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            require_zero_trust_auth,
        ));

    Router::new()
        .route("/", get(get_web_index))
        .route("/assets/*path", get(get_web_asset))
        .route("/api/v1/health", get(get_health))
        .route("/api/v1/pair", post(post_pair))
        .route("/api/v1/ws", get(ws_upgrade_handler))
        .route("/api/v1/workbench/shell/ws", get(workbench_shell_ws_handler))
        .merge(protected)
        .fallback(spa_fallback_handler)
        .layer(CompressionLayer::new().gzip(true))
        .layer(DefaultBodyLimit::max(MAX_JSON_BODY_BYTES))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            cors_middleware,
        ))
        .with_state(state)
}

#[cfg(test)]
mod send_timing_tests {
    use super::*;

    #[test]
    fn logs_only_the_send_id_stage_and_milliseconds() {
        for flag in ["--msg-id", "--client-msg-id"] {
            let args = ["project", "send", "project-a", flag, "u-example", "--", "private body"]
                .map(String::from);
            let id = project_send_msg_id(&args).unwrap();
            let mut log = Vec::new();
            write_send_stage(&mut log, id, "handler", std::time::Duration::from_millis(17));
            assert_eq!(log, b"msg_id=u-example stage=handler elapsed_ms=17\n");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn timed_handler_returns_the_transport_ack() {
        use std::os::unix::fs::PermissionsExt;
        use crate::gateway::config::GatewayStore;
        use crate::shell_env::ResolvedEnv;

        let tmp = tempfile::tempdir().unwrap();
        let command = tmp.path().join("transport");
        std::fs::write(&command, r#"#!/bin/sh
echo '{"status":"accepted","seq":7,"offset":128}'
"#).unwrap();
        std::fs::set_permissions(&command, std::fs::Permissions::from_mode(0o755)).unwrap();
        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().into(),
            ledger_home: tmp.path().into(),
            hc_path: Some(command),
            ..Default::default()
        });
        let pairing = PairingManager::new(GatewayStore::new(tmp.path().join("gateway")));
        let state = GatewayHttpState::new(core, Arc::new(pairing), GatewayConfig::default());
        let body = PmExecBody {
            args: ["project", "send", "project-a", "--msg-id", "u-probe", "--text=private-body"]
                .map(String::from).to_vec(),
            machine: Some("remote-a".into()),
            cwd: None,
        };
        let response = post_pm_exec(State(state), Json(body)).await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
        let result: crate::types::CommandResult = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(result.code, 0);
        let ack: Value = serde_json::from_str(&result.stdout).unwrap();
        assert_eq!(ack, json!({"status": "accepted", "seq": 7, "offset": 128}));
    }

    #[test]
    fn ignores_other_commands_positional_text_and_malformed_ids() {
        for args in [
            vec!["project", "tasks", "project-a", "--msg-id", "private"],
            vec!["project", "send", "project-a", "--", "--msg-id", "private"],
            vec!["project", "send", "project-a", "--text=--msg-id", "private"],
            vec!["project", "send", "project-a", "--msg-id", "u-id\nprivate"],
            vec!["project", "send", "project-a", "--msg-id", "--text=private"],
        ] {
            let args = args.into_iter().map(String::from).collect::<Vec<_>>();
            assert!(project_send_msg_id(&args).is_none());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn post_hc_read_normalizes_remote_helper_terminal_and_rejects_empty() {
        use std::os::unix::fs::PermissionsExt;
        use crate::gateway::config::GatewayStore;
        use crate::shell_env::ResolvedEnv;

        let tmp = tempfile::tempdir().unwrap();
        let log_file = tmp.path().join("route-hc-read.log");
        let hc_bin = tmp.path().join("hc");
        std::fs::write(
            &hc_bin,
            format!(
                r#"#!/bin/sh
echo "$*" >> "{log}"
echo '{{"text":"remote helper output","complete":true,"how":"screen","why":null}}'
"#,
                log = log_file.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&hc_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().into(),
            ledger_home: tmp.path().into(),
            hc_path: Some(hc_bin),
            ..Default::default()
        });
        let pairing = PairingManager::new(GatewayStore::new(tmp.path().join("gateway")));
        let state = GatewayHttpState::new(core, Arc::new(pairing), GatewayConfig::default());

        let resp = post_hc_read(
            State(state.clone()),
            Json(HcReadBody {
                terminal: "hc:t274".into(),
                machine: Some("host-a".into()),
                lines: Some(120),
                require_workbench_shell: false,
                workbench_project: None,
            }),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(payload["text"], "remote helper output");

        let logged = std::fs::read_to_string(&log_file).unwrap();
        assert_eq!(logged.trim(), "read --json --lines 120 host-a/t274");

        let bad_resp = post_hc_read(
            State(state),
            Json(HcReadBody {
                terminal: "hc: ".into(),
                machine: Some("host-a".into()),
                lines: Some(120),
                require_workbench_shell: false,
                workbench_project: None,
            }),
        )
        .await;
        assert_eq!(bad_resp.status(), StatusCode::BAD_REQUEST);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn post_helper_session_returns_structured_transcript_and_handles_not_found() {
        use std::os::unix::fs::PermissionsExt;
        use crate::gateway::config::GatewayStore;
        use crate::shell_env::{PythonRuntime, ResolvedEnv};

        let tmp = tempfile::tempdir().unwrap();
        let py_bin = tmp.path().join("python3");
        std::fs::write(
            &py_bin,
            r#"#!/bin/sh
[ "$1" = "-c" ] || exit 1
shift 2
exec /usr/bin/python3 -c '
import json, sys
req = json.loads(sys.argv[1])
if req.get("kind") == "shell":
    print(json.dumps({"found": False, "reason": "unsupported_kind", "items": [], "from": 0, "earlier": False}))
else:
    print(json.dumps({
        "found": True,
        "kind": req.get("kind") or "agy",
        "id": "conv-gw-1",
        "items": [
            {"type": "user", "text": "Run " + req["name"]},
            {"type": "tool", "name": "run_command", "input": "echo ok", "output": "ok"},
            {"type": "text", "text": "Finished cleanly."},
        ],
        "from": 0,
        "earlier": False,
    }))
' "$@"
"#,
        )
        .unwrap();
        std::fs::set_permissions(&py_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().into(),
            ledger_home: tmp.path().into(),
            python: Some(PythonRuntime {
                python_path: py_bin,
                pmlib_available: true,
                pmlib_version: None,
                pythonpath: None,
                pmlib_package_dir: None,
                has_module_main: true,
                has_rpc_module: false,
                has_installer_module: false,
                has_quick_module: false,
                has_advisor_module: false,
                fallback_pm_py: None,
                fallback_setup_py: None,
            }),
            ..Default::default()
        });
        let pairing = PairingManager::new(GatewayStore::new(tmp.path().join("gateway")));
        let state = GatewayHttpState::new(core, Arc::new(pairing), GatewayConfig::default());

        let ok_resp = post_helper_session(
            State(state.clone()),
            Json(HelperSessionQuery {
                name: "sample-helper".into(),
                owner: Some("pm-alpha".into()),
                kind: Some("agy".into()),
                limit: Some(80),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(ok_resp.status(), StatusCode::OK);
        let ok_bytes = axum::body::to_bytes(ok_resp.into_body(), 8192).await.unwrap();
        let ok_payload: Value = serde_json::from_slice(&ok_bytes).unwrap();
        assert_eq!(ok_payload["found"], json!(true));
        assert_eq!(ok_payload["id"], json!("conv-gw-1"));
        assert_eq!(ok_payload["items"].as_array().unwrap().len(), 3);

        let shell_resp = post_helper_session(
            State(state),
            Json(HelperSessionQuery {
                name: "shell-job".into(),
                kind: Some("shell".into()),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(shell_resp.status(), StatusCode::OK);
        let shell_bytes = axum::body::to_bytes(shell_resp.into_body(), 8192).await.unwrap();
        let shell_payload: Value = serde_json::from_slice(&shell_bytes).unwrap();
        assert_eq!(shell_payload["found"], json!(false));
        assert_eq!(shell_payload["reason"], json!("unsupported_kind"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn post_hc_answer_question_drives_menu_via_keys_and_refuses_permission() {
        use std::os::unix::fs::PermissionsExt;
        use crate::gateway::config::GatewayStore;
        use crate::shell_env::ResolvedEnv;

        let tmp = tempfile::tempdir().unwrap();
        let log_file = tmp.path().join("route-hc-answer.log");
        let state_file = tmp.path().join("menu.state");
        std::fs::write(&state_file, "blocked_question").unwrap();
        let hc_bin = tmp.path().join("hc");
        std::fs::write(
            &hc_bin,
            format!(
                r#"#!/bin/sh
echo "$*" >> "{log}"
case "$1" in
  ls)
    read -r st < "{st}"
    status=blocked
    if [ "$st" = "submitted_b" ]; then status=working; fi
    printf '{{"terminals":[{{"address":"peer-a/t88","state":"live","status":"%s"}}],"machines":[]}}\n' "$status"
    ;;
  read)
    [ "$5" = "peer-a/t88" ] || exit 2
    read -r st < "{st}"
    if [ "$st" = "blocked_question" ] || [ "$st" = "focused_b" ]; then
      first='>'
      second=' '
      if [ "$st" = "focused_b" ]; then first=' '; second='>'; fi
      printf '{{"text":"Question\\n────────\\nQuestion 1/1: Choose mode\\n%s 1. (Recommended) Fast\\n%s 2. Safe\\n  3. Write-in...\\n  ↑/↓ Navigate · enter Select · esc Skip","complete":true,"how":"screen","why":null}}\n' "$first" "$second"
    elif [ "$st" = "blocked_permission" ]; then
      printf '{{"text":"Permission required\\nDo you want to run this command?\\n> 1. Allow once\\n  2. Deny","complete":true,"how":"screen","why":null}}\n'
    else
      printf '{{"text":"Worker resumed","complete":true,"how":"screen","why":null}}\n'
    fi
    ;;
  keys)
    [ "$4" = "peer-a/t88" ] || exit 2
    shift 4
    read -r st < "{st}"
    for key in "$@"; do
      case "$st/$key" in
        blocked_question/down) st=focused_b ;;
        focused_b/enter) st=submitted_b ;;
        *) exit 2 ;;
      esac
    done
    echo "$st" > "{st}"
    echo '{{}}'
    ;;
  send)
    echo '{{}}'
    ;;
  *)
    exit 1
    ;;
esac
"#,
                log = log_file.display(),
                st = state_file.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&hc_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().into(),
            ledger_home: tmp.path().into(),
            hc_path: Some(hc_bin),
            ..Default::default()
        });
        let pairing = PairingManager::new(GatewayStore::new(tmp.path().join("gateway")));
        let state = GatewayHttpState::new(core, Arc::new(pairing), GatewayConfig::default());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/v1/hc/answer-question", listener.local_addr().unwrap());
        let router = build_gateway_router(state)
            .into_make_service_with_connect_info::<std::net::SocketAddr>();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let body = json!({
            "terminal": "hc:t88", "machine": "peer-a",
            "answers": [{
                "questionIndex": 0, "questionText": "Choose mode",
                "optionIndices": [1], "optionLabels": ["Safe"]
            }],
            "fallbackText": "Safe"
        });

        let ok_resp = client.post(&url).json(&body).send().await.unwrap();
        assert_eq!(ok_resp.status(), StatusCode::OK);
        let payload: Value = ok_resp.json().await.unwrap();
        assert_eq!(payload["ok"], true);
        assert_eq!(payload["mode"], "question_menu");
        let logged = std::fs::read_to_string(&log_file).unwrap();
        assert_eq!(std::fs::read_to_string(&state_file).unwrap().trim(), "submitted_b");
        assert_eq!(payload["menuStillOpen"], false);
        assert!(!logged.contains("send "));

        // 2) Non-question blocked(permission) dialog is strictly rejected with zero keys sent
        std::fs::write(&state_file, "blocked_permission").unwrap();
        std::fs::write(&log_file, "").unwrap();
        let perm_resp = client.post(&url).json(&body).send().await.unwrap();
        assert_eq!(perm_resp.status(), StatusCode::CONFLICT);
        let perm_log = std::fs::read_to_string(&log_file).unwrap();
        assert!(!perm_log.contains("keys "));
        assert!(!perm_log.contains("send "));
        server.abort();
        let _ = server.await;
    }

    #[test]
    fn blocked_pm_exec_subcommand_blocks_direct_and_global_flagged_secret() {
        let blocked_cases: &[&[&str]] = &[
            &["secret"],
            &["secret", "ls"],
            &["secret", "run", "--", "sh", "-c", "env"],
            &["secret", "export", "TOKEN"],
            &["SECRET", "ls"],
            &["  secret  ", "check"],
            &["secrets", "ls"],
            &["--home", "/tmp/demo", "secret", "run", "--", "env"],
            &["--home=/tmp/demo", "secret", "export", "KEY"],
            &["--project", "demo", "secret", "ls"],
            &["--project=demo", "secret", "run"],
            &["-p", "demo", "--home", "/tmp/demo", "secret", "run"],
            &["--verbose", "secret", "ls"],
            &["--unknown-bool", "secret", "ls"],
            &["--unknown-opt", "val", "secret", "run"],
            &["--", "secret", "ls"],
            &["--home", "/tmp/demo", "--", "secret", "export", "KEY"],
        ];
        for case in blocked_cases {
            let args: Vec<String> = case.iter().map(|s| (*s).to_string()).collect();
            assert!(
                blocked_pm_exec_subcommand(&args).is_some(),
                "expected {:?} to be blocked",
                args
            );
        }

        let allowed_cases: &[&[&str]] = &[
            &[],
            &["status", "--json"],
            &["project", "send", "demo", "--text=secret"],
            &["project", "send", "demo", "--", "secret", "run"],
            &["recall", "secret"],
            &["--home", "secret", "status"],
            &["--project", "secret", "status"],
            &["--home=/tmp/demo", "project", "send", "demo", "--", "secret"],
        ];
        for case in allowed_cases {
            let args: Vec<String> = case.iter().map(|s| (*s).to_string()).collect();
            assert!(
                blocked_pm_exec_subcommand(&args).is_none(),
                "expected {:?} to be allowed",
                args
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn post_pm_exec_rejects_secret_subcommand_with_403_without_spawning() {
        use std::os::unix::fs::PermissionsExt;
        use crate::gateway::config::GatewayStore;
        use crate::shell_env::ResolvedEnv;

        let tmp = tempfile::tempdir().unwrap();
        let marker = tmp.path().join("should-not-run.marker");
        let hc_bin = tmp.path().join("hc");
        std::fs::write(
            &hc_bin,
            format!(
                "#!/bin/sh\necho invoked >> \"{}\"\nexit 0\n",
                marker.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&hc_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().into(),
            ledger_home: tmp.path().into(),
            hc_path: Some(hc_bin),
            ..Default::default()
        });
        let pairing = Arc::new(PairingManager::new(GatewayStore::new(
            tmp.path().join("gateway"),
        )));
        let pair_code = pairing
            .create_pair_code("http://127.0.0.1:0", "demo-host")
            .unwrap();
        let paired = pairing
            .submit_pair_request(
                &PairRequest {
                    code: pair_code.code,
                    device_name: Some("mobile-test".into()),
                },
                "demo-host",
            )
            .unwrap();

        let state = GatewayHttpState::new(core, pairing, GatewayConfig::default());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/v1/pm/exec", listener.local_addr().unwrap());
        let router = build_gateway_router(state)
            .into_make_service_with_connect_info::<std::net::SocketAddr>();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        let payloads = [
            json!({ "args": ["secret", "run", "--", "sh", "-c", "env"] }),
            json!({ "args": ["--home", "/tmp/demo", "secret", "export", "DEMO_TOKEN"] }),
            json!({ "args": ["--project=demo", "secret", "ls"], "machine": "remote-a" }),
        ];

        for payload in payloads {
            let resp = client
                .post(&url)
                .bearer_auth(&paired.token)
                .json(&payload)
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            let body: Value = resp.json().await.unwrap();
            assert_eq!(body["key"], "secret_exec_forbidden");
            assert!(
                body["error"]
                    .as_str()
                    .unwrap_or("")
                    .contains("forbidden"),
                "unexpected error body: {}",
                body
            );
        }

        assert!(
            !marker.exists(),
            "blocked secret exec must never spawn subprocess or remote transport"
        );
        server.abort();
        let _ = server.await;
    }

    #[tokio::test]
    async fn p0d_gateway_workbench_mirror_routes_serve_sessions_frame_and_annotations() {
        use base64::Engine as _;
        use crate::gateway::config::GatewayStore;
        use crate::shell_env::ResolvedEnv;
        use crate::workbench::{WorkbenchFrameElement, WorkbenchFramePayload};

        assert!(is_bearer_api_path("/api/v1/workbench/sessions"));
        assert!(is_bearer_api_path("/api/v1/workbench/frame"));
        assert!(is_bearer_api_path("/api/v1/workbench/annotations/image"));

        let tmp = tempfile::tempdir().unwrap();
        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().into(),
            ledger_home: tmp.path().into(),
            ..Default::default()
        });

        let sess = core
            .workbench
            .ensure_ui_session(
                Some("wb_mirror1"),
                "http://localhost:5173/app",
                None,
                Some("demo"),
                Some("Demo App"),
                true,
            )
            .unwrap();

        let png_bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00];
        let png_b64 = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
        core.workbench.store_mirror_frame(WorkbenchFramePayload {
            session_id: sess.id.clone(),
            project_slug: Some("demo".into()),
            url: "http://localhost:5173/app".into(),
            title: Some("Demo App".into()),
            epoch: sess.epoch,
            width: 1280,
            height: 720,
            viewport_width: 1280,
            viewport_height: 720,
            captured_at_ms: 1796119000000,
            masked: true,
            stale: false,
            mime_type: "image/png".into(),
            image_data_url: format!("data:image/png;base64,{png_b64}"),
            elements: vec![WorkbenchFrameElement {
                element_ref: "@e1".into(),
                role: "button".into(),
                name: "Submit".into(),
                x: 40.0,
                y: 80.0,
                w: 100.0,
                h: 36.0,
            }],
        });

        let pairing = Arc::new(PairingManager::new(GatewayStore::new(
            tmp.path().join("gateway"),
        )));
        let pair_code = pairing
            .create_pair_code("http://127.0.0.1:0", "demo-host")
            .unwrap();
        let paired = pairing
            .submit_pair_request(
                &PairRequest {
                    code: pair_code.code,
                    device_name: Some("ios-mirror".into()),
                },
                "demo-host",
            )
            .unwrap();

        let state = GatewayHttpState::new(core, pairing, GatewayConfig::default());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = build_gateway_router(state)
            .into_make_service_with_connect_info::<std::net::SocketAddr>();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 1. GET /api/v1/workbench/sessions
        let sess_resp = client
            .get(format!("http://{addr}/api/v1/workbench/sessions?project=demo"))
            .bearer_auth(&paired.token)
            .send()
            .await
            .unwrap();
        assert_eq!(sess_resp.status(), StatusCode::OK);
        let sess_body: Value = sess_resp.json().await.unwrap();
        let arr = sess_body["sessions"].as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["sessionId"], "wb_mirror1");
        assert_eq!(arr[0]["hasCachedFrame"], true);

        // 2. POST /api/v1/workbench/frame returns cached masked frame
        let frame_resp = client
            .post(format!("http://{addr}/api/v1/workbench/frame"))
            .bearer_auth(&paired.token)
            .json(&json!({ "sessionId": "wb_mirror1", "refresh": true, "includeSnapshot": true }))
            .send()
            .await
            .unwrap();
        assert_eq!(frame_resp.status(), StatusCode::OK);
        let frame_body: Value = frame_resp.json().await.unwrap();
        assert_eq!(frame_body["masked"], true);
        assert_eq!(frame_body["stale"], true);
        assert_eq!(frame_body["elements"][0]["ref"], "@e1");

        // 3. POST /api/v1/workbench/annotations/image persists valid PNG and rejects non-PNG
        let save_resp = client
            .post(format!("http://{addr}/api/v1/workbench/annotations/image"))
            .bearer_auth(&paired.token)
            .json(&json!({
                "projectSlug": "demo",
                "sessionId": "wb_mirror1",
                "pngBase64": format!("data:image/png;base64,{png_b64}")
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(save_resp.status(), StatusCode::OK);
        let save_body: Value = save_resp.json().await.unwrap();
        assert_eq!(save_body["isImage"], true);
        assert!(std::path::Path::new(save_body["path"].as_str().unwrap()).exists());

        let bad_resp = client
            .post(format!("http://{addr}/api/v1/workbench/annotations/image"))
            .bearer_auth(&paired.token)
            .json(&json!({
                "projectSlug": "../escape",
                "sessionId": "wb_mirror1",
                "pngBase64": format!("data:image/png;base64,{png_b64}")
            }))
            .send()
            .await
            .unwrap();
        assert_ne!(bad_resp.status(), StatusCode::OK);

        server.abort();
        let _ = server.await;
    }

    #[test]
    fn is_bearer_api_path_includes_approval_routes() {
        assert!(is_bearer_api_path("/api/v1/pm/approval/get"));
        assert!(is_bearer_api_path("/api/v1/pm/approval/decide"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn gateway_approval_routes_reject_local_owner_decide_and_enforce_paired_device_identity() {
        use std::os::unix::fs::PermissionsExt;
        use crate::gateway::config::GatewayStore;
        use crate::shell_env::{PythonRuntime, ResolvedEnv};

        let tmp = tempfile::tempdir().unwrap();
        let audit_log = tmp.path().join("adapter-calls.log");
        let fake_py = tmp.path().join("fake_py.sh");
        // Echoes mode + payload JSON back cleanly so we can verify server-derived `by` and `channel`.
        std::fs::write(
            &fake_py,
            format!(
                r#"#!/bin/sh
mode="$3"
payload="$4"
printf '%s %s\n' "$mode" "$payload" >> "{}"
if [ "$mode" = "get" ]; then
  printf '%s\n' '{{"ok":true,"found":true,"approval":{{"id":"ap-0123456789","project":"demo","requester":"task:t-1","tool":"shell","args":"git push --force","args_canonical":"\"git push --force\"","args_display":"git push --force","risk":"high","reason":"gated","fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","state":"pending","expires_ms":9999999999999}}}}'
else
  printf '%s' '{{"ok":true,"changed":true,"echo_payload":'
  printf '%s' "$payload"
  printf '%s\n' ',"approval":{{"id":"ap-0123456789","project":"demo","requester":"task:t-1","tool":"shell","args":"git push --force","args_canonical":"\"git push --force\"","args_display":"git push --force","risk":"high","reason":"gated","fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","state":"approved","expires_ms":9999999999999}}}}'
fi
"#,
                audit_log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_py, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core = HostCore::new_with_env(ResolvedEnv {
            path: "/usr/bin:/bin".into(),
            home_dir: tmp.path().into(),
            ledger_home: tmp.path().into(),
            python: Some(PythonRuntime {
                python_path: fake_py,
                pmlib_available: true,
                pmlib_version: None,
                pythonpath: None,
                pmlib_package_dir: None,
                has_module_main: true,
                has_rpc_module: true,
                has_installer_module: false,
                has_quick_module: true,
                has_advisor_module: true,
                fallback_pm_py: None,
                fallback_setup_py: None,
            }),
            ..Default::default()
        });
        let pairing = Arc::new(PairingManager::new(GatewayStore::new(
            tmp.path().join("gateway"),
        )));
        let pair_code = pairing
            .create_pair_code("http://127.0.0.1:0", "demo-host")
            .unwrap();
        let paired = pairing
            .submit_pair_request(
                &PairRequest {
                    code: pair_code.code,
                    device_name: Some("mobile-test".into()),
                },
                "demo-host",
            )
            .unwrap();

        let state = GatewayHttpState::new(core, pairing, GatewayConfig::default());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let router = build_gateway_router(state)
            .into_make_service_with_connect_info::<std::net::SocketAddr>();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        let fp = "a".repeat(64);
        let decide_body = json!({
            "project": "demo",
            "approvalId": "ap-0123456789",
            "decision": "approved",
            "expectFingerprint": fp,
            "note": "looks safe\nsecond line",
        });

        // 1. LocalOwner (loopback without Bearer) MUST be rejected with 403 on decide, without running adapter.
        let local_decide = client
            .post(format!("{base}/api/v1/pm/approval/decide"))
            .json(&decide_body)
            .send()
            .await
            .unwrap();
        assert_eq!(local_decide.status(), StatusCode::FORBIDDEN);
        let local_decide_json: Value = local_decide.json().await.unwrap();
        assert_eq!(local_decide_json["key"], "local_owner_forbidden");
        assert!(
            !audit_log.exists(),
            "LocalOwner decide must never spawn the approval adapter"
        );

        // 2. LocalOwner GET succeeds read-only with can_decide=false.
        let local_get = client
            .post(format!("{base}/api/v1/pm/approval/get"))
            .json(&json!({ "project": "demo", "approvalId": "ap-0123456789" }))
            .send()
            .await
            .unwrap();
        assert_eq!(local_get.status(), StatusCode::OK);
        let local_get_json: Value = local_get.json().await.unwrap();
        assert_eq!(local_get_json["can_decide"], false);

        // 3. PairedDevice GET succeeds with can_decide=true.
        let paired_get = client
            .post(format!("{base}/api/v1/pm/approval/get"))
            .bearer_auth(&paired.token)
            .json(&json!({ "project": "demo", "approvalId": "ap-0123456789" }))
            .send()
            .await
            .unwrap();
        assert_eq!(paired_get.status(), StatusCode::OK);
        let paired_get_json: Value = paired_get.json().await.unwrap();
        assert_eq!(paired_get_json["can_decide"], true);

        // 4. PairedDevice DECIDE succeeds with server-derived `by` and `channel`, and sanitized note.
        let paired_decide = client
            .post(format!("{base}/api/v1/pm/approval/decide"))
            .bearer_auth(&paired.token)
            .json(&decide_body)
            .send()
            .await
            .unwrap();
        assert_eq!(paired_decide.status(), StatusCode::OK);
        let paired_decide_json: Value = paired_decide.json().await.unwrap();
        assert_eq!(paired_decide_json["ok"], true);
        assert_eq!(paired_decide_json["changed"], true);
        assert_eq!(paired_decide_json["echo_payload"]["channel"], "gateway");
        assert_eq!(
            paired_decide_json["echo_payload"]["by"],
            format!("dudu-app:device:{}", paired.device_id)
        );
        assert_eq!(
            paired_decide_json["echo_payload"]["note"],
            "looks safe second line"
        );

        // 5. Missing/malformed fingerprint returns 400 BAD_REQUEST.
        let bad_fp = client
            .post(format!("{base}/api/v1/pm/approval/decide"))
            .bearer_auth(&paired.token)
            .json(&json!({
                "project": "demo",
                "approvalId": "ap-0123456789",
                "decision": "approved",
                "expectFingerprint": "short",
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_fp.status(), StatusCode::BAD_REQUEST);

        server.abort();
        let _ = server.await;
    }
}

#[cfg(test)]
mod snapshot_route_tests {
    use super::*;
    use crate::gateway::config::GatewayStore;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn counting_snapshot(
        calls: &Arc<AtomicUsize>,
    ) -> impl FnOnce() -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<SnapshotArc, String>> + Send>>
    {
        let calls = calls.clone();
        move || {
            Box::pin(async move {
                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                Ok(Arc::new(EtaggedSnapshot::new(json!({ "n": n }), VolatileFilter::None)))
            })
        }
    }

    #[tokio::test]
    async fn only_successful_mutating_requests_drop_cached_snapshots() {
        let tmp = tempfile::tempdir().unwrap();
        let pairing = PairingManager::new(GatewayStore::new(tmp.path().join("gateway")));
        let state = GatewayHttpState::new(HostCore::new_arc(), Arc::new(pairing), GatewayConfig::default());

        let app = Router::new()
            .route("/api/v1/pm/exec", post(|| async { StatusCode::OK }))
            .route("/api/v1/pm/stop-turn", post(|| async { StatusCode::BAD_GATEWAY }))
            .route("/api/v1/project/query", post(|| async { StatusCode::OK }))
            .route_layer(middleware::from_fn_with_state(
                state.clone(),
                invalidate_snapshots_after_write,
            ))
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        let state_calls = Arc::new(AtomicUsize::new(0));
        let remote_calls = Arc::new(AtomicUsize::new(0));
        let read = |path: &'static str| {
            let snapshots = &state.snapshots;
            let state_calls = state_calls.clone();
            let remote_calls = remote_calls.clone();
            let client = client.clone();
            async move {
                client
                    .post(format!("http://{addr}{path}"))
                    .send()
                    .await
                    .unwrap();
                let s = snapshots.state.get(STATE_KEY, counting_snapshot(&state_calls)).await.unwrap();
                let r = snapshots.remote.get(REMOTE_KEY, counting_snapshot(&remote_calls)).await.unwrap();
                (s.value["n"].as_u64().unwrap(), r.value["n"].as_u64().unwrap())
            }
        };

        // Fill both caches.
        state.snapshots.state.get(STATE_KEY, counting_snapshot(&state_calls)).await.unwrap();
        state.snapshots.remote.get(REMOTE_KEY, counting_snapshot(&remote_calls)).await.unwrap();

        // A read-only POST and a failed write keep the cached values.
        assert_eq!(read("/api/v1/project/query").await, (1, 1));
        assert_eq!(read("/api/v1/pm/stop-turn").await, (1, 1));
        // A successful write drops both, so the next read loads again.
        assert_eq!(read("/api/v1/pm/exec").await, (2, 2));
    }
}

#[cfg(test)]
mod hc_machine_route_tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn machine_writes_are_for_the_local_owner_reads_for_paired_devices() {
        use crate::gateway::config::GatewayStore;
        use crate::shell_env::ResolvedEnv;
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let log = tmp.path().join("hc.log");
        let hc = tmp.path().join("hc");
        std::fs::write(
            &hc,
            format!(
                "#!/bin/sh\necho \"$@\" >> \"{}\"\nif [ \"$2\" = ls ]; then printf '{{\"machines\":[]}}\\n'; else printf '{{\"removed\":\"dev\"}}\\n'; fi\n",
                log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&hc, std::fs::Permissions::from_mode(0o755)).unwrap();
        let core = HostCore::new_with_env(ResolvedEnv {
            path: "/usr/bin:/bin".into(),
            home_dir: tmp.path().into(),
            ledger_home: tmp.path().into(),
            hc_path: Some(hc),
            ..Default::default()
        });
        let pairing = Arc::new(PairingManager::new(GatewayStore::new(tmp.path().join("gateway"))));
        let code = pairing.create_pair_code("http://127.0.0.1:0", "demo-host").unwrap();
        let paired = pairing
            .submit_pair_request(&PairRequest { code: code.code, device_name: Some("phone".into()) }, "demo-host")
            .unwrap();
        let state = GatewayHttpState::new(core, pairing, GatewayConfig::default());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let router = build_gateway_router(state).into_make_service_with_connect_info::<std::net::SocketAddr>();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // A paired phone may list machines but not add, rename, remove or update one.
        let list = client.get(format!("{base}/api/v1/hc/machines")).bearer_auth(&paired.token).send().await.unwrap();
        assert_eq!(list.status(), StatusCode::OK);
        assert_eq!(list.json::<Value>().await.unwrap()["ok"], true);
        for (path, body) in [
            ("add", json!({"target": "vps", "via": "sh -c 'touch /tmp/x'", "name": "x"})),
            ("rename", json!({"machine": "dev", "newName": "dev2"})),
            ("remove", json!({"machine": "dev"})),
            ("update", json!({"machine": "dev"})),
        ] {
            let res = client
                .post(format!("{base}/api/v1/hc/machines/{path}"))
                .bearer_auth(&paired.token)
                .json(&body)
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "{path}");
        }
        let calls = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(!calls.contains("add") && !calls.contains("rm"), "{calls}");

        // The owner, on this computer, may.
        let removed = client
            .post(format!("{base}/api/v1/hc/machines/remove"))
            .json(&json!({"machine": "dev"}))
            .send()
            .await
            .unwrap();
        assert_eq!(removed.status(), StatusCode::OK);
        assert_eq!(removed.json::<Value>().await.unwrap()["result"]["removed"], "dev");
        assert!(std::fs::read_to_string(&log).unwrap().contains("machine rm --json -- dev"));
        server.abort();
    }
}
