use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const WPP_PROTOCOL_VERSION: u32 = 1;
pub const MAX_NDJSON_LINE_BYTES: usize = 256 * 1024;
/// Upper bound for authenticated GUI-follower `l2_response` lines over `workbench.sock`
/// (carries base64 PNG frames for D2 daemon->GUI mirror forwarding).
pub const MAX_SUBSCRIBER_NDJSON_LINE_BYTES: usize = 24 * 1024 * 1024;

fn default_wpp_version() -> u32 {
    WPP_PROTOCOL_VERSION
}

fn default_args() -> Value {
    Value::Object(serde_json::Map::new())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WppErrorCode {
    NoSession,
    NoViewer,
    StaleRef,
    NotVisible,
    NotEnabled,
    Obscured,
    Timeout,
    Navigated,
    HumanTookOver,
    PolicyDenied,
    NeedsConfirmation,
    UntrustedEventBlocked,
    HostUnsupported,
    InvalidRequest,
    StorageError,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WppError {
    pub code: WppErrorCode,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl WppError {
    pub fn new(code: WppErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(
        code: WppErrorCode,
        message: impl Into<String>,
        details: Value,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            details: Some(details),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WppActor {
    #[serde(default = "default_actor_kind")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    #[serde(
        default,
        alias = "projectSlug",
        alias = "project_slug",
        skip_serializing_if = "Option::is_none"
    )]
    pub project: Option<String>,
}

fn default_actor_kind() -> String {
    "agent".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WppRequest {
    #[serde(default = "default_wpp_version")]
    pub wpp: u32,
    #[serde(default)]
    pub id: String,
    pub op: String,
    #[serde(default, alias = "sessionId", alias = "session_id")]
    pub session: Option<String>,
    #[serde(default = "default_args")]
    pub args: Value,
    #[serde(default)]
    pub actor: Option<WppActor>,
    #[serde(default, alias = "deadline_ms")]
    pub deadline_ms: Option<u64>,
}

impl WppRequest {
    /// Resolves the target session ID from either the top-level `session` field
    /// or `args.session` / `args.sessionId` / `args.tab`.
    pub fn resolved_session_id(&self) -> Option<String> {
        if let Some(s) = self
            .session
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
        for key in ["session", "sessionId", "session_id", "tab"] {
            if let Some(s) = self
                .args
                .get(key)
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(s.to_string());
            }
        }
        None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WppResponse {
    pub wpp: u32,
    pub id: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<WppError>,
}

impl WppResponse {
    pub fn ok(id: impl Into<String>, result: Value) -> Self {
        Self {
            wpp: WPP_PROTOCOL_VERSION,
            id: id.into(),
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: impl Into<String>, error: WppError) -> Self {
        Self {
            wpp: WPP_PROTOCOL_VERSION,
            id: id.into(),
            ok: false,
            result: None,
            error: Some(error),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenArgs {
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default, alias = "project", alias = "project_slug")]
    pub project_slug: Option<String>,
    #[serde(default)]
    pub focus: Option<bool>,
    #[serde(default)]
    pub reuse: Option<bool>,
    #[serde(default, alias = "tab", alias = "tab_id")]
    pub tab_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NavigateArgs {
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub focus: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReloadArgs {
    #[serde(default)]
    pub hard: Option<bool>,
    #[serde(default)]
    pub focus: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShowArgs {
    #[serde(default)]
    pub focus: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LsArgs {
    #[serde(default, alias = "project", alias = "project_slug")]
    pub project_slug: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BoundsRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotArgs {
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub depth: Option<u32>,
    #[serde(default, alias = "interactive_only")]
    pub interactive_only: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClickArgs {
    #[serde(default, alias = "ref", alias = "target")]
    pub target_ref: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub button: Option<String>,
    #[serde(default)]
    pub double: Option<bool>,
    #[serde(default)]
    pub modifiers: Option<Vec<String>>,
    #[serde(default)]
    pub confirmed: Option<bool>,
    #[serde(default, alias = "expectedEpoch", alias = "expected_epoch")]
    pub epoch: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TypeArgs {
    #[serde(default, alias = "ref", alias = "target")]
    pub target_ref: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub clear: Option<bool>,
    #[serde(default)]
    pub submit: Option<bool>,
    #[serde(default)]
    pub confirmed: Option<bool>,
    #[serde(default, alias = "expectedEpoch", alias = "expected_epoch")]
    pub epoch: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PressArgs {
    #[serde(default, alias = "ref", alias = "target")]
    pub target_ref: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default, alias = "expectedEpoch", alias = "expected_epoch")]
    pub epoch: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SelectArgs {
    #[serde(default, alias = "ref", alias = "target")]
    pub target_ref: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub values: Option<Vec<String>>,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default, alias = "expectedEpoch", alias = "expected_epoch")]
    pub epoch: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HoverArgs {
    #[serde(default, alias = "ref", alias = "target")]
    pub target_ref: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default, alias = "expectedEpoch", alias = "expected_epoch")]
    pub epoch: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScrollArgs {
    #[serde(default, alias = "ref", alias = "target")]
    pub target_ref: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub dx: Option<f64>,
    #[serde(default)]
    pub dy: Option<f64>,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default, alias = "expectedEpoch", alias = "expected_epoch")]
    pub epoch: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WaitArgs {
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub gone: Option<String>,
    #[serde(default, alias = "ref", alias = "target")]
    pub target_ref: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default, alias = "url_match")]
    pub url_match: Option<String>,
    #[serde(default)]
    pub idle: Option<bool>,
    #[serde(default, alias = "timeout_ms")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotArgs {
    #[serde(default, alias = "ref", alias = "target")]
    pub target_ref: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub full: Option<bool>,
    #[serde(default)]
    pub out: Option<String>,
    #[serde(default, alias = "expectedEpoch", alias = "expected_epoch")]
    pub epoch: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleArgs {
    #[serde(default)]
    pub since: Option<u64>,
    #[serde(default)]
    pub level: Option<Vec<String>>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DomainClass {
    Loopback,
    LocalFile,
    AboutBlank,
    External,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionPolicyState {
    pub domain_class: DomainClass,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    pub needs_confirmation: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LeaseHolder {
    None,
    Agent,
    Human,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LeaseState {
    pub holder: LeaseHolder,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor_task: Option<String>,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PageSession {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_slug: Option<String>,
    pub tab_id: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub epoch: u64,
    pub reload_nonce: u64,
    pub owner: String,
    pub lease: LeaseState,
    pub policy: SessionPolicyState,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HostRole {
    Gui,
    Daemon,
}

impl HostRole {
    pub fn as_str(&self) -> &'static str {
        match self {
            HostRole::Gui => "gui",
            HostRole::Daemon => "daemon",
        }
    }
}

/// Decodes a single NDJSON request line into a validated `WppRequest`.
pub fn decode_request_line(line: &str) -> Result<WppRequest, WppError> {
    if line.len() > MAX_NDJSON_LINE_BYTES {
        return Err(WppError::new(
            WppErrorCode::InvalidRequest,
            format!("request line exceeds {} bytes", MAX_NDJSON_LINE_BYTES),
        ));
    }
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Err(WppError::new(
            WppErrorCode::InvalidRequest,
            "empty request line",
        ));
    }
    let req: WppRequest = serde_json::from_str(trimmed).map_err(|err| {
        WppError::new(
            WppErrorCode::InvalidRequest,
            format!("invalid WPP JSON request: {err}"),
        )
    })?;
    if req.wpp != WPP_PROTOCOL_VERSION {
        return Err(WppError::new(
            WppErrorCode::InvalidRequest,
            format!(
                "unsupported WPP version {}; expected {}",
                req.wpp, WPP_PROTOCOL_VERSION
            ),
        ));
    }
    if req.op.trim().is_empty() {
        return Err(WppError::new(
            WppErrorCode::InvalidRequest,
            "missing WPP op",
        ));
    }
    Ok(req)
}

/// Encodes a `WppResponse` as a single NDJSON line terminated with `\n`.
pub fn encode_response_line(resp: &WppResponse) -> Result<String, String> {
    let mut s = serde_json::to_string(resp).map_err(|e| format!("failed encoding WPP response: {e}"))?;
    s.push('\n');
    Ok(s)
}

/// Encodes any JSON value as a single NDJSON line terminated with `\n`.
pub fn encode_json_line(value: &Value) -> Result<String, String> {
    let mut s = serde_json::to_string(value).map_err(|e| format!("failed encoding JSON line: {e}"))?;
    s.push('\n');
    Ok(s)
}
