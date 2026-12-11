use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::watch;

use crate::event_bus::{spawn_bg, GatewayEvent};
pub use crate::gateway::activity::DesktopFocusTracker;
use crate::gateway::config::GatewayStore;
use crate::gateway::pairing::{now_epoch_ms, sha256_hex, url_encode};
use crate::hc_client::{hc_terminals_core, pm_remote_states_recent_core};
use crate::host_core::HostCore;
use crate::pmlib_bridge::pm_state_core;
use crate::types::HcTerminal;

pub const DEFAULT_QUIET_WHEN_FOCUSED_SECS: u64 = 60;
const MAX_SEEN_KEYS: usize = 2000;

fn default_quiet_secs() -> u64 {
    DEFAULT_QUIET_WHEN_FOCUSED_SECS
}

fn default_true() -> bool {
    true
}

fn default_channel() -> String {
    "bark".to_string()
}

fn clean_opt_str(opt: Option<String>) -> Option<String> {
    opt.and_then(|s| {
        let t = s.trim();
        if t.is_empty() {
            None
        } else {
            Some(t.to_string())
        }
    })
}

/// Normalize either a full Bark endpoint URL (`https://api.day.app/AbCdEf`), a host/path
/// (`api.day.app/AbCdEf`), or a bare Bark device key (`AbCdEf`) into a clean Bark URL.
pub fn normalize_bark_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/').trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Some(trimmed.to_string());
    }
    if let Some((host_part, rest)) = trimmed.split_once('/') {
        let rest_clean = rest.trim_matches('/');
        if !rest_clean.is_empty() && (host_part.contains('.') || host_part.contains(':')) {
            let is_local_ip = host_part.starts_with("localhost")
                || host_part.starts_with("127.")
                || host_part.starts_with("10.")
                || host_part.starts_with("192.168.")
                || host_part.starts_with("100.");
            let scheme = if is_local_ip { "http" } else { "https" };
            return Some(format!("{}://{}/{}", scheme, host_part, rest_clean));
        }
    }
    let key = trimmed.trim_matches('/');
    if key.is_empty() {
        None
    } else {
        Some(format!("https://api.day.app/{}", key))
    }
}

/// Produce a strict origin-only masked summary (`scheme://host[:port]/***`, `host/***`, or `***`)
/// for a secret-bearing URL. Never echoes userinfo, path segments, query parameters, fragments,
/// or any substring of a bare credential — even if the raw secret contains `*` characters.
pub fn mask_url_origin_summary(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let without_frag = trimmed.split_once('#').map(|(b, _)| b).unwrap_or(trimmed);
    let base = without_frag
        .split_once('?')
        .map(|(b, _)| b)
        .unwrap_or(without_frag);

    if let Some(scheme_pos) = base.find("://") {
        let scheme = base[..scheme_pos].trim().to_ascii_lowercase();
        let rest = &base[scheme_pos + 3..];
        let authority = rest.split('/').next().unwrap_or("");
        let host = authority
            .rsplit_once('@')
            .map(|(_, h)| h)
            .unwrap_or(authority)
            .trim();
        let valid_scheme = !scheme.is_empty()
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'));
        if valid_scheme && !host.is_empty() && !host.contains('*') {
            return format!("{}://{}/***", scheme, host);
        }
        return "***".to_string();
    }

    if let Some((raw_host, _path)) = base.split_once('/') {
        let host = raw_host
            .rsplit_once('@')
            .map(|(_, h)| h)
            .unwrap_or(raw_host)
            .trim();
        if !host.is_empty()
            && (host.contains('.') || host.contains(':'))
            && !host.contains('*')
            && !host.chars().any(char::is_whitespace)
        {
            return format!("{}/***", host);
        }
    }

    "***".to_string()
}

/// Mask Bark endpoint URLs (`https://api.day.app/<device_key>`), host/path shorthand,
/// or bare Bark device keys to an origin-only safe summary.
pub fn mask_bark_url(raw: &str) -> String {
    mask_url_origin_summary(raw)
}

/// Mask Webhook URLs to an origin-only safe summary so credentials in any path segment,
/// query parameter, fragment, or userinfo are never returned.
pub fn mask_webhook_url(raw: &str) -> String {
    mask_url_origin_summary(raw)
}

fn is_masked_summary_placeholder(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed == "***" || trimmed.ends_with("/***")
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum SecretFieldUpdate {
    /// Keep the secret currently persisted on disk (even if rotated externally).
    Keep,
    /// Explicitly clear the persisted secret to `None`.
    Clear,
    /// Replace the persisted secret with a new plaintext value.
    Replace { value: String },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PushConfigUpdate {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default, alias = "quiet_when_focused_secs")]
    pub quiet_when_focused_secs: Option<u64>,
    #[serde(default, alias = "notify_blocked")]
    pub notify_blocked: Option<bool>,
    #[serde(default, alias = "notify_pm_dialog")]
    pub notify_pm_dialog: Option<bool>,
    #[serde(default, alias = "notify_pm_reply")]
    pub notify_pm_reply: Option<bool>,
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default, alias = "bark_url_update")]
    pub bark_url_update: Option<SecretFieldUpdate>,
    #[serde(default, alias = "webhook_url_update")]
    pub webhook_url_update: Option<SecretFieldUpdate>,
    #[serde(default, alias = "ntfy_url", deserialize_with = "deserialize_double_option")]
    pub ntfy_url: Option<Option<String>>,
    #[serde(default, alias = "ntfy_topic", deserialize_with = "deserialize_double_option")]
    pub ntfy_topic: Option<Option<String>>,
    /// Legacy compatibility only: ignored when `bark_url_update` is set or when it carries
    /// a masked origin summary (`***` / `.../***`).
    #[serde(default, alias = "bark_url")]
    pub bark_url: Option<String>,
    /// Legacy compatibility only: ignored when `webhook_url_update` is set or when it carries
    /// a masked origin summary (`***` / `.../***`).
    #[serde(default, alias = "webhook_url")]
    pub webhook_url: Option<String>,
}

fn resolve_secret_update(
    explicit: Option<&SecretFieldUpdate>,
    legacy: Option<&str>,
    existing: Option<&String>,
) -> Option<String> {
    if let Some(action) = explicit {
        return match action {
            SecretFieldUpdate::Keep => existing.cloned(),
            SecretFieldUpdate::Clear => None,
            SecretFieldUpdate::Replace { value } => {
                let t = value.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t.to_string())
                }
            }
        };
    }

    match legacy {
        None => existing.cloned(),
        Some(raw) => {
            let t = raw.trim();
            if t.is_empty() {
                None
            } else if is_masked_summary_placeholder(t) {
                existing.cloned()
            } else {
                Some(t.to_string())
            }
        }
    }
}

impl PushConfigUpdate {
    pub fn apply_to(&self, existing: &PushConfig) -> PushConfig {
        let mut next = existing.clone();
        if let Some(v) = self.enabled {
            next.enabled = v;
        }
        if let Some(v) = self.quiet_when_focused_secs {
            next.quiet_when_focused_secs = v;
        }
        if let Some(v) = self.notify_blocked {
            next.notify_blocked = v;
        }
        if let Some(v) = self.notify_pm_dialog {
            next.notify_pm_dialog = v;
        }
        if let Some(v) = self.notify_pm_reply {
            next.notify_pm_reply = v;
        }
        if let Some(ref ch) = self.channel {
            next.channel = ch.clone();
        }
        if let Some(ref v) = self.ntfy_url {
            next.ntfy_url = v.clone();
        }
        if let Some(ref v) = self.ntfy_topic {
            next.ntfy_topic = v.clone();
        }
        next.bark_url = resolve_secret_update(
            self.bark_url_update.as_ref(),
            self.bark_url.as_deref(),
            existing.bark_url.as_ref(),
        );
        next.webhook_url = resolve_secret_update(
            self.webhook_url_update.as_ref(),
            self.webhook_url.as_deref(),
            existing.webhook_url.as_ref(),
        );
        next.sanitized()
    }
}

/// Normalize `--ntfy <topic_or_url>` + optional `--ntfy-server <url>` into `(ntfy_url, ntfy_topic)`.
pub fn normalize_ntfy_input(
    topic_or_url: &str,
    explicit_server: Option<&str>,
) -> (Option<String>, Option<String>) {
    let clean_srv = explicit_server
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            let t = s.trim_end_matches('/');
            if t.starts_with("http://") || t.starts_with("https://") {
                t.to_string()
            } else {
                format!("https://{}", t)
            }
        });

    let raw = topic_or_url.trim().trim_end_matches('/').trim();
    if raw.is_empty() {
        return (clean_srv, None);
    }

    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        let after_scheme = raw.split_once("://").map(|(_, r)| r).unwrap_or(raw);
        if let Some(slash_idx) = after_scheme.rfind('/') {
            let topic = after_scheme[slash_idx + 1..].trim();
            let prefix_len = raw.len() - after_scheme.len() + slash_idx;
            let parsed_srv = raw[..prefix_len].trim_end_matches('/').to_string();
            return (
                clean_srv.or(Some(parsed_srv)),
                if topic.is_empty() {
                    None
                } else {
                    Some(topic.to_string())
                },
            );
        }
        return (Some(raw.to_string()), None);
    }

    let topic = raw.trim_matches('/');
    if topic.is_empty() {
        (clean_srv, None)
    } else {
        (
            Some(clean_srv.unwrap_or_else(|| "https://ntfy.sh".to_string())),
            Some(topic.to_string()),
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PushConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_quiet_secs", alias = "quiet_when_focused_secs")]
    pub quiet_when_focused_secs: u64,
    #[serde(default = "default_true", alias = "notify_blocked")]
    pub notify_blocked: bool,
    #[serde(default = "default_true", alias = "notify_pm_dialog")]
    pub notify_pm_dialog: bool,
    #[serde(default, alias = "notify_pm_reply")]
    pub notify_pm_reply: bool,
    #[serde(default = "default_channel")]
    pub channel: String, // "bark" | "ntfy" | "webhook"
    #[serde(default, alias = "bark_url")]
    pub bark_url: Option<String>,
    #[serde(default, alias = "ntfy_url")]
    pub ntfy_url: Option<String>,
    #[serde(default, alias = "ntfy_topic")]
    pub ntfy_topic: Option<String>,
    #[serde(default, alias = "webhook_url")]
    pub webhook_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "bark_configured")]
    pub bark_configured: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "webhook_configured")]
    pub webhook_configured: Option<bool>,
}

impl Default for PushConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            quiet_when_focused_secs: DEFAULT_QUIET_WHEN_FOCUSED_SECS,
            notify_blocked: true,
            notify_pm_dialog: true,
            notify_pm_reply: false,
            channel: default_channel(),
            bark_url: None,
            ntfy_url: None,
            ntfy_topic: None,
            webhook_url: None,
            bark_configured: None,
            webhook_configured: None,
        }
    }
}

impl PushConfig {
    pub fn sanitized(mut self) -> Self {
        let ch = self.channel.trim().to_ascii_lowercase();
        self.channel = match ch.as_str() {
            "bark" | "ntfy" | "webhook" => ch,
            _ => "bark".to_string(),
        };
        self.bark_url = self.bark_url.as_deref().and_then(normalize_bark_url);
        self.ntfy_url = clean_opt_str(self.ntfy_url);
        self.ntfy_topic = clean_opt_str(self.ntfy_topic);
        self.webhook_url = clean_opt_str(self.webhook_url);
        self.bark_configured = None;
        self.webhook_configured = None;
        self
    }

    pub fn is_channel_configured(&self) -> bool {
        match self.channel.as_str() {
            "bark" => {
                self.bark_configured.unwrap_or(false)
                    || self.bark_url.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
            }
            "ntfy" => {
                self.ntfy_topic.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
                    || self
                        .ntfy_url
                        .as_deref()
                        .and_then(|u| u.split_once("://").map(|(_, r)| r))
                        .map(|r| r.contains('/'))
                        .unwrap_or(false)
            }
            "webhook" => {
                self.webhook_configured.unwrap_or(false)
                    || self.webhook_url.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
            }
            _ => false,
        }
    }

    /// Return a status/display-safe summary containing only scheme+host placeholders
    /// (`https://host/***`) and configured booleans, never returning paths, queries, or secrets.
    pub fn masked(&self) -> Self {
        let mut out = self.clone();
        let has_bark = out
            .bark_url
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let has_webhook = out
            .webhook_url
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        out.bark_configured = Some(has_bark);
        out.webhook_configured = Some(has_webhook);
        out.bark_url = out
            .bark_url
            .as_deref()
            .map(mask_bark_url)
            .filter(|s| !s.is_empty());
        out.webhook_url = out
            .webhook_url
            .as_deref()
            .map(mask_webhook_url)
            .filter(|s| !s.is_empty());
        out
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PushNotification {
    pub dedup_key: String,
    pub kind: String, // "task_blocked" | "pm_blocked" | "pm_reply" | "test"
    pub title: String,
    pub body: String,
    pub project: String,
    pub thread_id: Option<String>,
    pub deep_link: String,
}

pub fn build_deep_link(project_slug: &str, thread_id: Option<&str>) -> String {
    let clean_slug = url_encode(project_slug.trim());
    match thread_id.map(str::trim).filter(|t| !t.is_empty()) {
        Some(tid) => format!("dudu://p/{}?thread={}", clean_slug, url_encode(tid)),
        None => format!("dudu://p/{}", clean_slug),
    }
}

pub fn build_quick_deep_link(quick_id: &str, machine: Option<&str>) -> String {
    let clean_qid = url_encode(quick_id.trim());
    match machine.map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) => format!("dudu://quick/{}?machine={}", clean_qid, url_encode(m)),
        None => format!("dudu://quick/{}", clean_qid),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockedQuickSummary {
    pub quick_id: String,
    pub project: String,
    pub machine: Option<String>,
    pub title: String,
    pub body: String,
    pub dedup_key: String,
    pub deep_link: String,
}

fn extract_question_preview(qs: &Value, live_term: Option<&HcTerminal>) -> Option<String> {
    let pick_from_q = |q: &Value| -> Option<String> {
        if let Some(s) = q.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(s.to_string());
        }
        let obj = q.as_object()?;
        if let Some(first_q) = obj
            .get("input")
            .and_then(|v| v.get("questions"))
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(|item| {
                item.get("question")
                    .or_else(|| item.get("header"))
                    .and_then(Value::as_str)
            })
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(first_q.to_string());
        }
        for key in ["question", "prompt", "title", "header", "text"] {
            if let Some(s) = obj
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(s.to_string());
            }
        }
        None
    };

    if let Some(q) = qs.get("question") {
        if let Some(p) = pick_from_q(q) {
            return Some(p);
        }
    }
    if let Some(pq) = qs.get("pending_question") {
        if let Some(p) = pick_from_q(pq) {
            return Some(p);
        }
    }
    live_term
        .and_then(|t| t.status.as_ref())
        .and_then(|st| st.msg.as_deref().or(st.title.as_deref()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn match_live_quick_terminal<'a>(
    terminals: &'a [HcTerminal],
    qid: &str,
    machine: Option<&str>,
    recorded_terminal: Option<&str>,
) -> Option<&'a HcTerminal> {
    let clean_machine = machine.map(str::trim).filter(|s| !s.is_empty());
    let expected_addr = recorded_terminal
        .map(|s| s.trim().trim_start_matches("hc:"))
        .filter(|s| !s.is_empty())
        .map(|raw| match clean_machine {
            Some(m) if !raw.contains('/') => format!("{m}/{raw}"),
            _ => raw.to_string(),
        });

    if let Some(ref addr) = expected_addr {
        if let Some(hit) = terminals
            .iter()
            .find(|t| t.state == "live" && t.address == *addr)
        {
            return Some(hit);
        }
    }

    let expected_name = format!("quick-{qid}");
    terminals.iter().find(|t| {
        if t.state != "live" {
            return false;
        }
        let owner_matches = match clean_machine {
            Some(m) => t.address.starts_with(&format!("{m}/")),
            None => !t.address.contains('/'),
        };
        owner_matches
            && (t.labels.get("quick").map(String::as_str) == Some(qid)
                || t.name.as_deref() == Some(expected_name.as_str()))
    })
}

/// Extract non-archived Quick sessions that are currently `blocked` AND have an unanswered question
/// (either persisted in `question` / `pending_question` or live terminal `status.kind == "question"`).
pub fn extract_blocked_quick_sessions(
    pm_state: Option<&Value>,
    terminals: &[HcTerminal],
) -> Vec<BlockedQuickSummary> {
    let mut out = Vec::new();
    let Some(state) = pm_state else {
        return out;
    };
    let Some(sessions) = state.get("quick_sessions").and_then(Value::as_array) else {
        return out;
    };

    for qs in sessions {
        let Some(qid) = qs
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };

        let status = qs
            .get("status")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let archived = status == "archived"
            || qs
                .get("archived_at")
                .is_some_and(|v| !v.is_null() && v.as_str().map_or(true, |s| !s.trim().is_empty()));
        if archived {
            continue;
        }
        if qs.get("answered").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }

        let machine = qs
            .get("machine")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let recorded_term = qs
            .get("terminal")
            .or_else(|| qs.get("pane"))
            .and_then(Value::as_str);
        let live_term = match_live_quick_terminal(terminals, qid, machine.as_deref(), recorded_term);

        let term_status_state = live_term
            .and_then(|t| t.status.as_ref())
            .map(|st| st.state.as_str())
            .unwrap_or("");
        let term_status_kind = live_term
            .and_then(|t| t.status.as_ref())
            .and_then(|st| st.kind.as_deref())
            .unwrap_or("");

        let has_recorded_question = qs.get("question").is_some_and(|v| {
            v.is_object() || v.as_str().is_some_and(|s| !s.trim().is_empty())
        }) || qs.get("pending_question").is_some_and(Value::is_object);
        let has_live_question = term_status_state == "blocked" && term_status_kind == "question";
        let has_question = has_recorded_question || has_live_question;

        let is_blocked = status == "blocked" || term_status_state == "blocked";
        if !is_blocked || !has_question {
            continue;
        }

        let project = qs
            .get("project_slug")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("quick")
            .to_string();
        let title = qs
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(qid)
            .to_string();
        let body = extract_question_preview(qs, live_term).unwrap_or_else(|| title.clone());
        let question_sig = qs
            .get("question")
            .or_else(|| qs.get("pending_question"))
            .map(|v| v.to_string())
            .unwrap_or_default();
        let turn_or_ms = live_term
            .and_then(|t| t.turn.or(t.status_ms))
            .unwrap_or(0);
        let fp = &sha256_hex(
            format!("{}:{}:{}:{}", status, term_status_state, turn_or_ms, question_sig).as_bytes(),
        )[..12];

        out.push(BlockedQuickSummary {
            quick_id: qid.to_string(),
            project,
            machine: machine.clone(),
            title,
            body,
            dedup_key: format!("quick:{}:{}", qid, fp),
            deep_link: build_quick_deep_link(qid, machine.as_deref()),
        });
    }

    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedPushRequest {
    pub url: String,
    pub body: Value,
}

pub fn build_push_http_request(
    config: &PushConfig,
    notif: &PushNotification,
    now_ms: u64,
) -> Result<PreparedPushRequest, String> {
    let channel = config.channel.trim().to_ascii_lowercase();
    match channel.as_str() {
        "bark" => {
            let raw_url = config
                .bark_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Bark URL is not configured".to_string())?;
            let url = raw_url.trim_end_matches('/').to_string();
            let body = json!({
                "title": notif.title,
                "body": notif.body,
                "group": format!("dudu:{}", notif.project),
                "url": notif.deep_link,
            });
            Ok(PreparedPushRequest { url, body })
        }
        "ntfy" => {
            let raw_server = config
                .ntfy_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("https://ntfy.sh");
            let trimmed_server = raw_server.trim_end_matches('/');

            let (server_url, topic) = match config
                .ntfy_topic
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(explicit_topic) => (trimmed_server.to_string(), explicit_topic.to_string()),
                None => {
                    // Support ntfyUrl containing topic in path: `https://ntfy.sh/my-topic`
                    let after_scheme = trimmed_server
                        .split_once("://")
                        .map(|(_, rest)| rest)
                        .unwrap_or(trimmed_server);
                    if let Some(slash_idx) = after_scheme.rfind('/') {
                        let candidate_topic = &after_scheme[slash_idx + 1..];
                        if !candidate_topic.is_empty() {
                            let prefix_len = trimmed_server.len() - candidate_topic.len() - 1;
                            (
                                trimmed_server[..prefix_len].to_string(),
                                candidate_topic.to_string(),
                            )
                        } else {
                            return Err("ntfy topic is required".to_string());
                        }
                    } else {
                        return Err("ntfy topic is required".to_string());
                    }
                }
            };

            let body = json!({
                "topic": topic,
                "title": notif.title,
                "message": notif.body,
                "click": notif.deep_link,
                "tags": ["dudu"],
            });
            Ok(PreparedPushRequest {
                url: server_url,
                body,
            })
        }
        "webhook" => {
            let raw_url = config
                .webhook_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Webhook URL is not configured".to_string())?;
            let body = json!({
                "event": notif.kind,
                "title": notif.title,
                "body": notif.body,
                "project": notif.project,
                "threadId": notif.thread_id,
                "url": notif.deep_link,
                "deepLink": notif.deep_link,
                "ts": now_ms,
            });
            Ok(PreparedPushRequest {
                url: raw_url.to_string(),
                body,
            })
        }
        other => Err(format!("unsupported push channel '{}'", other)),
    }
}

pub fn extract_push_candidates(
    pm_state: Option<&Value>,
    terminals: &[HcTerminal],
    config: &PushConfig,
    include_replies: bool,
) -> Vec<PushNotification> {
    let mut out = Vec::new();
    let Some(state) = pm_state else {
        return out;
    };

    // 1) Newly blocked unanswered tasks
    if config.notify_blocked {
        if let Some(tasks) = state.get("tasks").and_then(|t| t.as_array()) {
            for task in tasks {
                let closed = task.get("closed").and_then(|v| v.as_bool()).unwrap_or(false);
                if closed {
                    continue;
                }
                let answered = task
                    .get("answered")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if answered {
                    continue;
                }

                let status = task.get("status").and_then(|v| v.as_str()).unwrap_or("");
                let folded = task
                    .get("folded_status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let has_options = task
                    .get("options")
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false);

                let is_blocked = status == "blocked" || folded == "blocked" || has_options;
                if !is_blocked {
                    continue;
                }

                let Some(task_id) = task.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let slug = task
                    .get("pm")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("default");
                let title_text = task
                    .get("title")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(task_id);

                let options_sig = task
                    .get("options")
                    .map(|v| v.to_string())
                    .unwrap_or_default();
                let log_len = task
                    .get("log")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                let fp = &sha256_hex(format!("{}:{}:{}", status, log_len, options_sig).as_bytes())[..12];

                let dedup_key = format!("task:{}:{}:{}", slug, task_id, fp);
                out.push(PushNotification {
                    dedup_key,
                    kind: "task_blocked".to_string(),
                    title: format!("{} · task waiting", slug),
                    body: title_text.to_string(),
                    project: slug.to_string(),
                    thread_id: Some(task_id.to_string()),
                    deep_link: build_deep_link(slug, Some(task_id)),
                });
            }
        }

        // 1b) Blocked Quick sessions with unanswered questions
        for q in extract_blocked_quick_sessions(Some(state), terminals) {
            out.push(PushNotification {
                dedup_key: q.dedup_key,
                kind: "quick_blocked".to_string(),
                title: format!("{} · quick waiting", q.project),
                body: q.body,
                project: q.project,
                thread_id: Some(q.quick_id),
                deep_link: q.deep_link,
            });
        }
    }

    // 2) Newly blocked PM terminals
    if config.notify_pm_dialog {
        if let Some(pms) = state.get("pms").and_then(|p| p.as_array()) {
            for pm in pms {
                let slug = pm
                    .get("slug")
                    .or_else(|| pm.get("project"))
                    .or_else(|| pm.get("name"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("default");

                let Some(term_addr) = pm
                    .get("terminal")
                    .or_else(|| pm.get("pane"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };

                if let Some(term) = terminals
                    .iter()
                    .find(|t| t.address == term_addr && t.state == "live")
                {
                    let is_term_blocked = term
                        .status
                        .as_ref()
                        .map(|st| st.state == "blocked")
                        .unwrap_or(false);
                    if is_term_blocked {
                        let msg = term
                            .status
                            .as_ref()
                            .and_then(|st| st.msg.as_deref().or(st.title.as_deref()))
                            .filter(|s| !s.is_empty())
                            .unwrap_or("PM terminal requires input");
                        let turn_or_ms = term.turn.or(term.status_ms).unwrap_or(0);
                        let dedup_key = format!("pm:{}:{}:{}", slug, term.address, turn_or_ms);
                        out.push(PushNotification {
                            dedup_key,
                            kind: "pm_blocked".to_string(),
                            title: format!("{} · PM waiting", slug),
                            body: msg.to_string(),
                            project: slug.to_string(),
                            thread_id: None,
                            deep_link: build_deep_link(slug, None),
                        });
                    }
                }
            }
        }
    }

    // 3) Optional PM replies (`type == "pm"` / `kind == "pm"` in pmlib ledger, or `by == "pm"`)
    if config.notify_pm_reply && include_replies {
        if let Some(events) = state.get("events").and_then(|e| e.as_array()) {
            for ev in events {
                let ev_type = ev
                    .get("type")
                    .or_else(|| ev.get("kind"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let is_pm_reply = if ev_type == "pm" || ev_type == "pm_reply" {
                    true
                } else if !ev_type.is_empty() {
                    false
                } else {
                    ev.get("by").and_then(|v| v.as_str()) == Some("pm")
                };
                if !is_pm_reply {
                    continue;
                }
                let Some(text) = ev
                    .get("text")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let slug = ev
                    .get("pm")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("default");
                let task_id = ev
                    .get("task")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty());
                let at_owned;
                let at = match ev.get("at").or_else(|| ev.get("ts")).and_then(|v| v.as_str()) {
                    Some(s) => s,
                    None => {
                        at_owned = ev
                            .get("at_ms")
                            .and_then(|v| v.as_u64())
                            .map(|n| n.to_string())
                            .unwrap_or_default();
                        at_owned.as_str()
                    }
                };
                let fp = &sha256_hex(format!("{}:{}", at, text).as_bytes())[..12];
                let preview: String = text.chars().take(140).collect();

                out.push(PushNotification {
                    dedup_key: format!("reply:{}:{}", slug, fp),
                    kind: "pm_reply".to_string(),
                    title: format!("{} · PM", slug),
                    body: preview,
                    project: slug.to_string(),
                    thread_id: task_id.map(str::to_string),
                    deep_link: build_deep_link(slug, task_id),
                });
            }
        }
    }

    out
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PushSeenFile {
    #[serde(default)]
    seen_keys: Vec<String>,
}

struct SeenSet {
    order: VecDeque<String>,
    set: HashSet<String>,
}

impl SeenSet {
    fn from_vec(items: Vec<String>) -> Self {
        let mut order = VecDeque::new();
        let mut set = HashSet::new();
        for k in items {
            if set.insert(k.clone()) {
                order.push_back(k);
            }
        }
        while order.len() > MAX_SEEN_KEYS {
            if let Some(old) = order.pop_front() {
                set.remove(&old);
            }
        }
        Self { order, set }
    }

    fn contains(&self, key: &str) -> bool {
        self.set.contains(key)
    }

    fn insert(&mut self, key: String) -> bool {
        if !self.set.insert(key.clone()) {
            return false;
        }
        self.order.push_back(key);
        while self.order.len() > MAX_SEEN_KEYS {
            if let Some(old) = self.order.pop_front() {
                self.set.remove(&old);
            }
        }
        true
    }

    fn to_vec(&self) -> Vec<String> {
        self.order.iter().cloned().collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushDispatchOutcome {
    Sent,
    Disabled,
    SuppressedByFocus,
    Deduplicated,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TestPushResult {
    pub ok: bool,
    pub channel: String,
    pub status: u16,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PushConfigStamp {
    path: PathBuf,
    exists: bool,
    len: u64,
    modified: Option<SystemTime>,
    ino: u64,
}

impl PushConfigStamp {
    fn probe(path: &Path) -> Self {
        match std::fs::metadata(path) {
            Ok(meta) => {
                #[cfg(unix)]
                let ino = {
                    use std::os::unix::fs::MetadataExt;
                    meta.ino()
                };
                #[cfg(not(unix))]
                let ino = 0u64;
                Self {
                    path: path.to_path_buf(),
                    exists: true,
                    len: meta.len(),
                    modified: meta.modified().ok(),
                    ino,
                }
            }
            Err(_) => Self {
                path: path.to_path_buf(),
                exists: false,
                len: 0,
                modified: None,
                ino: 0,
            },
        }
    }
}

pub struct PushEngine {
    store: GatewayStore,
    focus: Arc<DesktopFocusTracker>,
    client: reqwest::Client,
    seen: Mutex<SeenSet>,
    cached_config: Mutex<Option<(PushConfigStamp, PushConfig)>>,
}

impl PushEngine {
    pub fn new(store: GatewayStore, focus: Arc<DesktopFocusTracker>) -> Self {
        let initial_seen = store
            .read_json_opt::<PushSeenFile>(&store.push_seen_path())
            .map(|f| f.seen_keys)
            .unwrap_or_default();
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            store,
            focus,
            client,
            seen: Mutex::new(SeenSet::from_vec(initial_seen)),
            cached_config: Mutex::new(None),
        }
    }

    pub fn focus_tracker(&self) -> &Arc<DesktopFocusTracker> {
        &self.focus
    }

    /// Hot-reload `push-config.json` (or legacy `push.json`) from `GatewayStore`
    /// whenever its path, inode, byte length, or mtime changes.
    pub fn load_config(&self) -> PushConfig {
        let target = self.store.effective_push_config_path();
        let stamp = PushConfigStamp::probe(&target);

        if let Ok(guard) = self.cached_config.lock() {
            if let Some((ref prev_stamp, ref cfg)) = *guard {
                if *prev_stamp == stamp {
                    return cfg.clone();
                }
            }
        }

        let loaded = if stamp.exists {
            self.store
                .read_json_opt::<PushConfig>(&target)
                .unwrap_or_default()
                .sanitized()
        } else {
            PushConfig::default().sanitized()
        };

        if let Ok(mut guard) = self.cached_config.lock() {
            *guard = Some((stamp, loaded.clone()));
        }
        loaded
    }

    pub fn save_config(&self, config: &PushConfig) -> Result<PushConfig, String> {
        let clean = config.clone().sanitized();
        let path = self.store.push_config_path();
        self.store.write_json_0600(&path, &clean)?;
        let stamp = PushConfigStamp::probe(&path);
        if let Ok(mut guard) = self.cached_config.lock() {
            *guard = Some((stamp, clean.clone()));
        }
        Ok(clean)
    }

    /// Reload `push-config.json` if modified and evaluate/dispatch all eligible candidates.
    pub async fn evaluate_and_dispatch(
        &self,
        pm_state: Option<&Value>,
        terminals: &[HcTerminal],
        now_ms: u64,
    ) -> Vec<Result<PushDispatchOutcome, String>> {
        let cfg = self.load_config();
        if !cfg.enabled {
            return Vec::new();
        }
        let candidates = extract_push_candidates(
            pm_state,
            terminals,
            &cfg,
            cfg.notify_pm_reply,
        );
        let mut results = Vec::with_capacity(candidates.len());
        for cand in &candidates {
            results.push(self.dispatch_candidate_at(&cfg, cand, now_ms).await);
        }
        results
    }

    pub fn mark_baseline_seen(&self, candidates: &[PushNotification]) {
        let Ok(mut guard) = self.seen.lock() else {
            return;
        };
        let mut changed = false;
        for c in candidates {
            if guard.insert(c.dedup_key.clone()) {
                changed = true;
            }
        }
        if changed {
            let _ = self.store.write_json_0600(
                &self.store.push_seen_path(),
                &PushSeenFile {
                    seen_keys: guard.to_vec(),
                },
            );
        }
    }

    pub async fn dispatch_candidate_at(
        &self,
        config: &PushConfig,
        notif: &PushNotification,
        now_ms: u64,
    ) -> Result<PushDispatchOutcome, String> {
        if !config.enabled {
            return Ok(PushDispatchOutcome::Disabled);
        }

        {
            let guard = self.seen.lock().map_err(|_| "push mutex poisoned")?;
            if guard.contains(&notif.dedup_key) {
                return Ok(PushDispatchOutcome::Deduplicated);
            }
        }

        if self
            .focus
            .should_suppress(config.quiet_when_focused_secs, now_ms)
        {
            // A reply that arrived while the user was at the desktop has been
            // seen there; pushing it to the phone once they walk away is noise.
            // A blocked task still waits for an answer, so it stays pending.
            if notif.kind == "pm_reply" {
                self.mark_baseline_seen(std::slice::from_ref(notif));
            }
            return Ok(PushDispatchOutcome::SuppressedByFocus);
        }

        self.send_http_push(config, notif, now_ms).await?;

        if let Ok(mut guard) = self.seen.lock() {
            guard.insert(notif.dedup_key.clone());
            let _ = self.store.write_json_0600(
                &self.store.push_seen_path(),
                &PushSeenFile {
                    seen_keys: guard.to_vec(),
                },
            );
        }

        Ok(PushDispatchOutcome::Sent)
    }

    async fn send_http_push(
        &self,
        config: &PushConfig,
        notif: &PushNotification,
        now_ms: u64,
    ) -> Result<u16, String> {
        let prepared = build_push_http_request(config, notif, now_ms)?;
        let resp = self
            .client
            .post(&prepared.url)
            .json(&prepared.body)
            .send()
            .await
            .map_err(|e| format!("push request failed: {}", e.without_url()))?;

        let status = resp.status();
        if !status.is_success() {
            return Err(format!(
                "push endpoint returned HTTP {} (response body omitted for security)",
                status.as_u16()
            ));
        }
        Ok(status.as_u16())
    }

    pub async fn test_push(
        &self,
        config: &PushConfig,
        host_name: &str,
    ) -> Result<TestPushResult, String> {
        let clean = config.clone().sanitized();
        let notif = PushNotification {
            dedup_key: format!("test:{}", now_epoch_ms()),
            kind: "test".to_string(),
            title: format!("dudu · {}", host_name),
            body: "Remote push notification test succeeded.".to_string(),
            project: "dudu".to_string(),
            thread_id: None,
            deep_link: "dudu://p/dudu".to_string(),
        };
        let code = self.send_http_push(&clean, &notif, now_epoch_ms()).await?;
        Ok(TestPushResult {
            ok: true,
            channel: clean.channel,
            status: code,
        })
    }
}

/// How often the monitor samples PM state on remote machines. Remote ledgers
/// raise no local events, so they are polled.
const REMOTE_PUSH_POLL_SECS: u64 = 30;
/// A remote-state cache younger than this is reused instead of running `hc`
/// remote exec again. While the app is open it refreshes the cache every 15s
/// (a slow peer can take up to 25s), so the poller adds no SSH load then.
const REMOTE_PUSH_CACHE_MAX_AGE_MS: u64 = 45_000;

pub fn build_remote_deep_link(project_slug: &str, machine: &str, thread_id: Option<&str>) -> String {
    let mut link = format!(
        "dudu://p/{}?machine={}",
        url_encode(project_slug.trim()),
        url_encode(machine.trim())
    );
    if let Some(tid) = thread_id.map(str::trim).filter(|t| !t.is_empty()) {
        link.push_str("&thread=");
        link.push_str(&url_encode(tid));
    }
    link
}

/// Push candidates from one remote machine's PM state: blocked tasks and PM
/// replies. Dedup key, project and thread are qualified by machine, so a remote
/// project never shares a key with a local project of the same name.
/// PM-terminal dialogs and Quick sessions are left to the local candidates,
/// which see the live terminals of every connected machine.
pub fn extract_remote_push_candidates(
    machine: &str,
    pm_state: &Value,
    config: &PushConfig,
    include_replies: bool,
) -> Vec<PushNotification> {
    let machine = machine.trim();
    if machine.is_empty() {
        return Vec::new();
    }
    extract_push_candidates(Some(pm_state), &[], config, include_replies)
        .into_iter()
        .filter(|c| c.kind == "task_blocked" || c.kind == "pm_reply")
        .map(|c| {
            let deep_link = build_remote_deep_link(&c.project, machine, c.thread_id.as_deref());
            PushNotification {
                dedup_key: format!("remote:{}:{}", machine, c.dedup_key),
                title: format!("{} · {}", machine, c.title),
                project: format!("{}/{}", machine, c.project),
                thread_id: c.thread_id.map(|t| format!("{}/{}", machine, t)),
                deep_link,
                ..c
            }
        })
        .collect()
}

/// Remembers which remote machines have had their existing items recorded as
/// seen. The first sample from a machine is a baseline: what is already in its
/// ledger was never news to this monitor, and must not flood the phone.
#[derive(Default)]
pub struct RemotePushTracker {
    baselined: HashSet<String>,
}

pub struct RemotePushPlan {
    pub baseline: Vec<PushNotification>,
    pub dispatch: Vec<PushNotification>,
}

impl RemotePushTracker {
    pub fn plan(
        &mut self,
        states: &std::collections::HashMap<String, Value>,
        config: &PushConfig,
    ) -> RemotePushPlan {
        let mut plan = RemotePushPlan {
            baseline: Vec::new(),
            dispatch: Vec::new(),
        };
        let mut machines: Vec<&String> = states.keys().collect();
        machines.sort();
        for machine in machines {
            let state = &states[machine];
            if self.baselined.insert(machine.clone()) {
                // Seed with every kind, so enabling a kind later does not replay history.
                let seed_cfg = PushConfig {
                    enabled: true,
                    notify_blocked: true,
                    notify_pm_reply: true,
                    ..config.clone()
                };
                plan.baseline
                    .extend(extract_remote_push_candidates(machine, state, &seed_cfg, true));
            } else {
                plan.dispatch.extend(extract_remote_push_candidates(
                    machine,
                    state,
                    config,
                    config.notify_pm_reply,
                ));
            }
        }
        plan
    }
}

fn spawn_remote_push_poller(
    core: Arc<HostCore>,
    push_engine: Arc<PushEngine>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    spawn_bg(async move {
        let mut tracker = RemotePushTracker::default();
        let mut tick = tokio::time::interval(Duration::from_secs(REMOTE_PUSH_POLL_SECS));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => break,
                _ = tick.tick() => {}
            }
            let cfg = push_engine.load_config();
            if !cfg.enabled || !(cfg.notify_blocked || cfg.notify_pm_reply) {
                continue;
            }
            let Ok(states) = pm_remote_states_recent_core(&core, REMOTE_PUSH_CACHE_MAX_AGE_MS).await else {
                continue;
            };
            let plan = tracker.plan(&states, &cfg);
            push_engine.mark_baseline_seen(&plan.baseline);
            let now_ms = now_epoch_ms();
            for cand in &plan.dispatch {
                let _ = push_engine.dispatch_candidate_at(&cfg, cand, now_ms).await;
            }
        }
    });
}

/// Spawn the background push monitor watching `EventBus` for ledger & terminal updates,
/// plus a poller for PM state on remote machines.
pub fn spawn_push_monitor(
    core: Arc<HostCore>,
    push_engine: Arc<PushEngine>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    spawn_remote_push_poller(core.clone(), push_engine.clone(), shutdown_rx.clone());
    spawn_bg(async move {
        let mut rx = core.event_bus.subscribe();
        let mut baseline_seeded = push_engine.store.push_seen_path().is_file();

        // Seed baseline on startup so historical blocked tasks/replies don't flood on launch
        if !baseline_seeded {
            let cfg_seed = PushConfig {
                enabled: true,
                notify_blocked: true,
                notify_pm_dialog: true,
                notify_pm_reply: true,
                ..PushConfig::default()
            };
            let state_opt = pm_state_core(&core).await.ok();
            let terms = hc_terminals_core(&core, Some(false))
                .await
                .map(|p| p.terminals)
                .unwrap_or_default();
            let existing = extract_push_candidates(state_opt.as_ref(), &terms, &cfg_seed, true);
            push_engine.mark_baseline_seen(&existing);
            baseline_seeded = true;
        }
        let _ = baseline_seeded;

        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => break,
                ev_res = rx.recv() => {
                    match ev_res {
                        Ok((_seq, first_ev)) => {
                            let mut saw_relevant = matches!(
                                &first_ev,
                                GatewayEvent::LedgerChanged(_) | GatewayEvent::HcEvent(_)
                            );
                            // Coalesce burst of events over 300ms
                            let deadline = tokio::time::Instant::now() + Duration::from_millis(300);
                            loop {
                                tokio::select! {
                                    biased;
                                    _ = shutdown_rx.changed() => return,
                                    more = rx.recv() => {
                                        match more {
                                            Ok((_s, ev)) => {
                                                if matches!(&ev, GatewayEvent::LedgerChanged(_) | GatewayEvent::HcEvent(_)) {
                                                    saw_relevant = true;
                                                }
                                            }
                                            Err( tokio::sync::broadcast::error::RecvError::Lagged(_) ) => {
                                                saw_relevant = true;
                                            }
                                            Err( tokio::sync::broadcast::error::RecvError::Closed ) => return,
                                        }
                                    }
                                    _ = tokio::time::sleep_until(deadline) => break,
                                }
                            }

                            if !saw_relevant {
                                continue;
                            }

                            let cfg = push_engine.load_config();
                            if !cfg.enabled {
                                continue;
                            }

                            let state_opt = pm_state_core(&core).await.ok();
                            let terms = if cfg.notify_pm_dialog || cfg.notify_blocked {
                                hc_terminals_core(&core, Some(false))
                                    .await
                                    .map(|p| p.terminals)
                                    .unwrap_or_default()
                            } else {
                                Vec::new()
                            };

        let candidates = extract_push_candidates(
            state_opt.as_ref(),
            &terms,
            &cfg,
            cfg.notify_pm_reply,
        );
        let now_ms = now_epoch_ms();
        for cand in &candidates {
            let _ = push_engine.dispatch_candidate_at(&cfg, cand, now_ms).await;
        }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::post;
    use axum::{Json, Router};

    #[test]
    fn test_bark_ntfy_webhook_payload_formatting_and_deep_link() {
        let deep = build_deep_link("dudu-app", Some("t-42"));
        assert_eq!(deep, "dudu://p/dudu-app?thread=t-42");

        let notif = PushNotification {
            dedup_key: "task:dudu-app:t-42:abc".to_string(),
            kind: "task_blocked".to_string(),
            title: "dudu-app · task waiting".to_string(),
            body: "Approve database migration?".to_string(),
            project: "dudu-app".to_string(),
            thread_id: Some("t-42".to_string()),
            deep_link: deep.clone(),
        };

        // 1) Bark
        let bark_cfg = PushConfig {
            enabled: true,
            channel: "bark".to_string(),
            bark_url: Some("https://api.day.app/MyBarkKey/".to_string()),
            ..PushConfig::default()
        };
        let bark_req = build_push_http_request(&bark_cfg, &notif, 12345).unwrap();
        assert_eq!(bark_req.url, "https://api.day.app/MyBarkKey");
        assert_eq!(bark_req.body["title"], "dudu-app · task waiting");
        assert_eq!(bark_req.body["body"], "Approve database migration?");
        assert_eq!(bark_req.body["url"], "dudu://p/dudu-app?thread=t-42");

        // 2) ntfy
        let ntfy_cfg = PushConfig {
            enabled: true,
            channel: "ntfy".to_string(),
            ntfy_url: Some("https://ntfy.sh".to_string()),
            ntfy_topic: Some("dudu-alerts".to_string()),
            ..PushConfig::default()
        };
        let ntfy_req = build_push_http_request(&ntfy_cfg, &notif, 12345).unwrap();
        assert_eq!(ntfy_req.url, "https://ntfy.sh");
        assert_eq!(ntfy_req.body["topic"], "dudu-alerts");
        assert_eq!(ntfy_req.body["message"], "Approve database migration?");
        assert_eq!(ntfy_req.body["click"], "dudu://p/dudu-app?thread=t-42");

        // 3) Webhook
        let wh_cfg = PushConfig {
            enabled: true,
            channel: "webhook".to_string(),
            webhook_url: Some("https://hooks.example.com/dudu".to_string()),
            ..PushConfig::default()
        };
        let wh_req = build_push_http_request(&wh_cfg, &notif, 99999).unwrap();
        assert_eq!(wh_req.url, "https://hooks.example.com/dudu");
        assert_eq!(wh_req.body["event"], "task_blocked");
        assert_eq!(wh_req.body["threadId"], "t-42");
        assert_eq!(wh_req.body["deepLink"], "dudu://p/dudu-app?thread=t-42");
        assert_eq!(wh_req.body["ts"], 99999);
    }

    #[tokio::test]
    async fn test_30s_desktop_focus_suppression_and_deduplication() {
        let received = Arc::new(Mutex::new(Vec::<Value>::new()));
        let received_clone = received.clone();

        let app = Router::new().route(
            "/hook",
            post(move |Json(payload): Json<Value>| {
                let store = received_clone.clone();
                async move {
                    store.lock().unwrap().push(payload);
                    Json(json!({ "ok": true }))
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let store = GatewayStore::new(tmp.path().join("gw"));
        let focus = Arc::new(DesktopFocusTracker::new());
        let engine = PushEngine::new(store, focus.clone());

        let cfg = PushConfig {
            enabled: true,
            quiet_when_focused_secs: 30,
            channel: "webhook".to_string(),
            webhook_url: Some(format!("http://{}/hook", addr)),
            ..PushConfig::default()
        };

        let pm_state = json!({
            "tasks": [{
                "id": "t-9",
                "pm": "alpha",
                "title": "Pick deployment region",
                "status": "blocked",
                "answered": false
            }],
            "pms": [],
            "events": []
        });
        let cands = extract_push_candidates(Some(&pm_state), &[], &cfg, false);
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0].deep_link, "dudu://p/alpha?thread=t-9");

        let t0 = 1_700_000_000_000u64;

        // 1) Focused -> suppressed!
        focus.set_focused(true, t0);
        assert_eq!(
            engine
                .dispatch_candidate_at(&cfg, &cands[0], t0 + 1_000)
                .await
                .unwrap(),
            PushDispatchOutcome::SuppressedByFocus
        );
        assert_eq!(received.lock().unwrap().len(), 0);

        // 2) Unfocused 15s ago (< 30s quiet window) -> still suppressed!
        focus.set_focused(false, t0 + 2_000);
        assert_eq!(
            engine
                .dispatch_candidate_at(&cfg, &cands[0], t0 + 17_000)
                .await
                .unwrap(),
            PushDispatchOutcome::SuppressedByFocus
        );
        assert_eq!(received.lock().unwrap().len(), 0);

        // 3) Unfocused 30s+ ago -> dispatched!
        assert_eq!(
            engine
                .dispatch_candidate_at(&cfg, &cands[0], t0 + 32_500)
                .await
                .unwrap(),
            PushDispatchOutcome::Sent
        );
        assert_eq!(received.lock().unwrap().len(), 1);

        // 4) Subsequent check of same blocked task -> deduplicated!
        assert_eq!(
            engine
                .dispatch_candidate_at(&cfg, &cands[0], t0 + 40_000)
                .await
                .unwrap(),
            PushDispatchOutcome::Deduplicated
        );
        assert_eq!(received.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn test_hot_reload_push_config_bark_normalization_and_pm_reply_events() {
        let received = Arc::new(Mutex::new(Vec::<Value>::new()));
        let received_clone = received.clone();

        let app = Router::new().route(
            "/hook",
            post(move |Json(payload): Json<Value>| {
                let store = received_clone.clone();
                async move {
                    store.lock().unwrap().push(payload);
                    Json(json!({ "ok": true }))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // Verify Bark bare key vs full URL normalization
        assert_eq!(
            normalize_bark_url("AbCdEf123"),
            Some("https://api.day.app/AbCdEf123".to_string())
        );
        assert_eq!(
            normalize_bark_url("https://api.day.app/AbCdEf123/"),
            Some("https://api.day.app/AbCdEf123".to_string())
        );
        assert_eq!(
            normalize_ntfy_input("my-alerts", None),
            (
                Some("https://ntfy.sh".to_string()),
                Some("my-alerts".to_string())
            )
        );
        assert_eq!(
            normalize_ntfy_input("https://ntfy.example.com/ops-topic", None),
            (
                Some("https://ntfy.example.com".to_string()),
                Some("ops-topic".to_string())
            )
        );

        let tmp = tempfile::tempdir().unwrap();
        let store = GatewayStore::new(tmp.path().join("gw"));
        let focus = Arc::new(DesktopFocusTracker::new());
        let engine = PushEngine::new(store.clone(), focus);

        // Start with push disabled
        assert!(!engine.load_config().enabled);

        let pm_state_with_reply = json!({
            "tasks": [],
            "pms": [],
            "events": [
                {
                    "type": "user",
                    "pm": "dudu-app",
                    "at": "2026-11-28T09:00:00Z",
                    "text": "Please run the test suite"
                },
                {
                    "type": "pm",
                    "by": "t1",
                    "pm": "dudu-app",
                    "at": "2026-11-28T09:01:00Z",
                    "text": "All 42 backend tests passed cleanly!"
                }
            ]
        });

        // Disabled -> sends nothing
        let out_disabled = engine
            .evaluate_and_dispatch(Some(&pm_state_with_reply), &[], 1_700_000_000_000)
            .await;
        assert!(out_disabled.is_empty());
        assert_eq!(received.lock().unwrap().len(), 0);

        // Simulate external `dudu-daemon push set --enable --webhook ... --reply on` writing push-config.json!
        let external_store = GatewayStore::new(store.dir().to_path_buf());
        let external_engine = PushEngine::new(external_store, Arc::new(DesktopFocusTracker::new()));
        external_engine
            .save_config(&PushConfig {
                enabled: true,
                quiet_when_focused_secs: 0,
                notify_blocked: true,
                notify_pm_dialog: true,
                notify_pm_reply: true,
                channel: "webhook".to_string(),
                webhook_url: Some(format!("http://{}/hook", addr)),
                ..PushConfig::default()
            })
            .unwrap();
        assert!(store.push_config_path().ends_with("push-config.json"));
        assert!(store.push_config_path().is_file());

        // Running `engine` hot-reloads `push-config.json` immediately and dispatches the `pm` reply!
        let out_enabled = engine
            .evaluate_and_dispatch(Some(&pm_state_with_reply), &[], 1_700_000_005_000)
            .await;
        assert_eq!(out_enabled.len(), 1);
        assert_eq!(out_enabled[0].as_ref().unwrap(), &PushDispatchOutcome::Sent);

        let payloads = received.lock().unwrap();
        assert_eq!(payloads.len(), 1);
        assert_eq!(payloads[0]["event"], "pm_reply");
        assert_eq!(payloads[0]["project"], "dudu-app");
        assert_eq!(payloads[0]["body"], "All 42 backend tests passed cleanly!");
    }

    #[test]
    fn test_mask_bark_and_webhook_origin_summary_and_three_state_updates() {
        // 1) Bark URLs return origin-only summary (`scheme://host/***`), never leaking path/query/key
        let bark_full = "https://api.day.app/TestBarkDeviceKey12345";
        let masked_bark = mask_bark_url(bark_full);
        assert_eq!(masked_bark, "https://api.day.app/***");
        assert!(!masked_bark.contains("TestBarkDeviceKey12345"));
        assert_eq!(mask_bark_url(&masked_bark), masked_bark);

        // Keys containing `****` must NEVER be echoed back raw
        let bark_with_stars = "https://api.day.app/my****RealSecretKey999";
        let masked_stars = mask_bark_url(bark_with_stars);
        assert_eq!(masked_stars, "https://api.day.app/***");
        assert!(!masked_stars.contains("RealSecretKey999"));
        assert!(!masked_stars.contains("my****"));

        assert_eq!(mask_bark_url("my****RealSecretKey999"), "***");
        assert_eq!(mask_bark_url("TestBarkDeviceKey12345"), "***");
        assert_eq!(mask_bark_url("api.day.app/TestBarkDeviceKey12345"), "api.day.app/***");

        let bark_with_auth_query =
            "https://user:pass@bark.example.com:8443/prefix/TestBarkDeviceKey12345?token=QuerySecret999#frag";
        let masked_complex = mask_bark_url(bark_with_auth_query);
        assert_eq!(masked_complex, "https://bark.example.com:8443/***");
        assert!(!masked_complex.contains("user"));
        assert!(!masked_complex.contains("pass"));
        assert!(!masked_complex.contains("prefix"));
        assert!(!masked_complex.contains("TestBarkDeviceKey12345"));
        assert!(!masked_complex.contains("QuerySecret999"));
        assert!(!masked_complex.contains("frag"));

        // 2) Webhook URLs with secrets in middle path segments, final segment, or query string
        let webhook_mid_path =
            "https://hooks.example.com/services/MidSecretSeg123/BotSecret456/FinalToken789";
        let masked_wh_mid = mask_webhook_url(webhook_mid_path);
        assert_eq!(masked_wh_mid, "https://hooks.example.com/***");
        assert!(!masked_wh_mid.contains("services"));
        assert!(!masked_wh_mid.contains("MidSecretSeg123"));
        assert!(!masked_wh_mid.contains("BotSecret456"));
        assert!(!masked_wh_mid.contains("FinalToken789"));

        let webhook_query_stars =
            "https://hooks.example.com/mid****Secret/send?key=Query****Secret999";
        let masked_wh_q = mask_webhook_url(webhook_query_stars);
        assert_eq!(masked_wh_q, "https://hooks.example.com/***");
        assert!(!masked_wh_q.contains("mid****"));
        assert!(!masked_wh_q.contains("Query****"));
        assert!(!masked_wh_q.contains("Secret"));

        // 3) PushConfig::masked() returns origin-only summary + configured booleans
        let existing = PushConfig {
            enabled: true,
            channel: "bark".to_string(),
            bark_url: Some(bark_full.to_string()),
            webhook_url: Some(webhook_mid_path.to_string()),
            ..PushConfig::default()
        };
        let masked = existing.masked();
        assert_eq!(masked.bark_configured, Some(true));
        assert_eq!(masked.webhook_configured, Some(true));
        assert_eq!(masked.bark_url.as_deref(), Some("https://api.day.app/***"));
        assert_eq!(
            masked.webhook_url.as_deref(),
            Some("https://hooks.example.com/***")
        );

        let empty_masked = PushConfig::default().masked();
        assert_eq!(empty_masked.bark_configured, Some(false));
        assert_eq!(empty_masked.webhook_configured, Some(false));
        assert_eq!(empty_masked.bark_url, None);
        assert_eq!(empty_masked.webhook_url, None);

        // 4) Explicit 3-state updates: Keep / Replace / Clear
        let kept = PushConfigUpdate {
            notify_pm_reply: Some(true),
            bark_url_update: Some(SecretFieldUpdate::Keep),
            webhook_url_update: Some(SecretFieldUpdate::Keep),
            ..PushConfigUpdate::default()
        }
        .apply_to(&existing);
        assert_eq!(kept.bark_url.as_deref(), Some(bark_full));
        assert_eq!(kept.webhook_url.as_deref(), Some(webhook_mid_path));
        assert!(kept.notify_pm_reply);

        // Replace supports raw keys even if they contain `****`, and Clear wipes stored value
        let replaced_and_cleared = PushConfigUpdate {
            bark_url_update: Some(SecretFieldUpdate::Replace {
                value: bark_with_stars.to_string(),
            }),
            webhook_url_update: Some(SecretFieldUpdate::Clear),
            ..PushConfigUpdate::default()
        }
        .apply_to(&existing);
        assert_eq!(
            replaced_and_cleared.bark_url.as_deref(),
            Some(bark_with_stars)
        );
        assert_eq!(replaced_and_cleared.webhook_url, None);
        assert_eq!(replaced_and_cleared.bark_configured, None);
        assert_eq!(replaced_and_cleared.webhook_configured, None);
    }

    #[tokio::test]
    async fn test_push_http_error_omits_remote_response_body_to_prevent_secret_echo() {
        use axum::http::StatusCode;

        let app = Router::new().route(
            "/EchoSecretKey12345",
            post(|| async {
                (
                    StatusCode::FORBIDDEN,
                    "invalid device key: EchoSecretKey12345 (rejected by upstream)",
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let store = GatewayStore::new(tmp.path().join("gw"));
        let engine = PushEngine::new(store, Arc::new(DesktopFocusTracker::new()));
        let cfg = PushConfig {
            enabled: true,
            channel: "bark".to_string(),
            bark_url: Some(format!("http://{}/EchoSecretKey12345", addr)),
            ..PushConfig::default()
        };

        let err = engine.test_push(&cfg, "demo-host").await.unwrap_err();
        assert!(err.contains("HTTP 403"), "expected HTTP status in error: {}", err);
        assert!(
            !err.contains("EchoSecretKey12345"),
            "error must never leak echoed server body secret: {}",
            err
        );
        assert!(
            !err.contains("invalid device key"),
            "error must omit remote response body: {}",
            err
        );

        server.abort();
        let _ = server.await;
    }

    #[test]
    fn test_extract_push_candidates_includes_blocked_quick_sessions_with_unanswered_questions() {
        use crate::types::HcStatus;
        use std::collections::HashMap;

        let cfg = PushConfig {
            enabled: true,
            notify_blocked: true,
            notify_pm_dialog: false,
            notify_pm_reply: false,
            ..PushConfig::default()
        };

        let mut labels_live = HashMap::new();
        labels_live.insert("quick".to_string(), "q-20260101-live".to_string());
        let live_q_term = HcTerminal {
            address: "t51".to_string(),
            name: Some("quick-q-20260101-live".to_string()),
            title: None,
            labels: labels_live,
            argv: vec![],
            cwd: "/tmp/synth".to_string(),
            state: "live".to_string(),
            status: Some(HcStatus {
                state: "blocked".to_string(),
                app: Some("claude".to_string()),
                kind: Some("question".to_string()),
                msg: Some("Choose target environment".to_string()),
                title: None,
                progress: None,
            }),
            status_ms: Some(1000),
            turn: Some(2),
            parent: None,
            keep: None,
            reported: None,
            created_ms: 1,
            finished_ms: None,
            exit_code: None,
            reason: None,
            foreground: None,
            cols: None,
            rows: None,
        };

        let pm_state = json!({
            "tasks": [],
            "pms": [],
            "events": [],
            "quick_sessions": [
                {
                    "id": "q-20260101-ask1",
                    "title": "Deploy checklist",
                    "status": "blocked",
                    "project_slug": "alpha",
                    "question": {
                        "tool": "AskUserQuestion",
                        "input": {
                            "questions": [{ "question": "Deploy to staging first?" }]
                        }
                    }
                },
                {
                    "id": "q-20260101-live",
                    "title": "Live blocked terminal question",
                    "status": "working",
                    "terminal": "t51"
                },
                {
                    "id": "q-20260101-noq",
                    "title": "Blocked without question",
                    "status": "blocked"
                },
                {
                    "id": "q-20260101-arch",
                    "title": "Archived question",
                    "status": "archived",
                    "archived_at": "2026-01-01T00:00:00Z",
                    "question": { "question": "Old?" }
                }
            ]
        });

        let cands = extract_push_candidates(Some(&pm_state), &[live_q_term], &cfg, false);
        assert_eq!(cands.len(), 2, "expected 2 blocked quick candidates, got: {cands:?}");

        assert_eq!(cands[0].kind, "quick_blocked");
        assert_eq!(cands[0].project, "alpha");
        assert_eq!(cands[0].thread_id.as_deref(), Some("q-20260101-ask1"));
        assert_eq!(cands[0].body, "Deploy to staging first?");
        assert_eq!(cands[0].deep_link, "dudu://quick/q-20260101-ask1");

        assert_eq!(cands[1].kind, "quick_blocked");
        assert_eq!(cands[1].project, "quick");
        assert_eq!(cands[1].thread_id.as_deref(), Some("q-20260101-live"));
        assert_eq!(cands[1].body, "Choose target environment");
        assert_eq!(cands[1].deep_link, "dudu://quick/q-20260101-live");
    }

    fn remote_pm_state(replies: &[(&str, &str)], blocked: bool) -> Value {
        let events: Vec<Value> = replies
            .iter()
            .map(|(at, text)| json!({"type": "pm", "pm": "pm-alpha", "at": at, "text": text}))
            .collect();
        let tasks = if blocked {
            json!([{"id": "t-1", "pm": "pm-alpha", "title": "Pick a region", "status": "blocked", "answered": false}])
        } else {
            json!([])
        };
        json!({"pms": [{"name": "pm-alpha"}], "tasks": tasks, "events": events})
    }

    #[test]
    fn test_remote_candidates_are_qualified_by_machine_and_never_collide_with_local() {
        let cfg = PushConfig {
            enabled: true,
            notify_pm_reply: true,
            ..PushConfig::default()
        };
        let state = remote_pm_state(&[("2026-12-01T08:00:00Z", "remote build done")], true);

        let local = extract_push_candidates(Some(&state), &[], &cfg, true);
        let remote = extract_remote_push_candidates("devbox", &state, &cfg, true);
        let other = extract_remote_push_candidates("buildbox", &state, &cfg, true);
        assert_eq!(remote.len(), 2);

        let local_keys: HashSet<&str> = local.iter().map(|c| c.dedup_key.as_str()).collect();
        for c in &remote {
            assert!(c.dedup_key.starts_with("remote:devbox:"), "{}", c.dedup_key);
            assert!(!local_keys.contains(c.dedup_key.as_str()));
            assert!(!other.iter().any(|o| o.dedup_key == c.dedup_key));
            assert_eq!(c.project, "devbox/pm-alpha");
            assert!(c.title.starts_with("devbox · "));
        }

        let task = remote.iter().find(|c| c.kind == "task_blocked").unwrap();
        assert_eq!(task.thread_id.as_deref(), Some("devbox/t-1"));
        assert_eq!(task.deep_link, "dudu://p/pm-alpha?machine=devbox&thread=t-1");

        let reply = remote.iter().find(|c| c.kind == "pm_reply").unwrap();
        assert_eq!(reply.body, "remote build done");
        assert_eq!(reply.deep_link, "dudu://p/pm-alpha?machine=devbox");

        // Replies stay off unless notify_pm_reply is on.
        let no_reply_cfg = PushConfig {
            enabled: true,
            ..PushConfig::default()
        };
        let only_tasks = extract_remote_push_candidates("devbox", &state, &no_reply_cfg, false);
        assert!(only_tasks.iter().all(|c| c.kind == "task_blocked"));
        assert!(extract_remote_push_candidates("  ", &state, &cfg, true).is_empty());
    }

    #[test]
    fn test_remote_tracker_baselines_first_sample_then_dispatches_only_new_items() {
        let cfg = PushConfig {
            enabled: true,
            notify_pm_reply: true,
            ..PushConfig::default()
        };
        let mut tracker = RemotePushTracker::default();

        let mut states = std::collections::HashMap::new();
        states.insert(
            "devbox".to_string(),
            remote_pm_state(&[("2026-12-01T08:00:00Z", "old reply")], true),
        );
        let first = tracker.plan(&states, &cfg);
        assert_eq!(first.baseline.len(), 2);
        assert!(first.dispatch.is_empty());

        states.insert(
            "devbox".to_string(),
            remote_pm_state(
                &[
                    ("2026-12-01T08:00:00Z", "old reply"),
                    ("2026-12-01T08:05:00Z", "new reply"),
                ],
                true,
            ),
        );
        // A machine first seen now is baselined, not dispatched.
        states.insert(
            "buildbox".to_string(),
            remote_pm_state(&[("2026-12-01T07:00:00Z", "history")], false),
        );
        let second = tracker.plan(&states, &cfg);
        assert_eq!(second.baseline.len(), 1);
        assert_eq!(second.baseline[0].project, "buildbox/pm-alpha");

        let baseline_keys: HashSet<&str> =
            first.baseline.iter().map(|c| c.dedup_key.as_str()).collect();
        let fresh: Vec<&PushNotification> = second
            .dispatch
            .iter()
            .filter(|c| !baseline_keys.contains(c.dedup_key.as_str()))
            .collect();
        assert_eq!(fresh.len(), 1);
        assert_eq!(fresh[0].kind, "pm_reply");
        assert_eq!(fresh[0].body, "new reply");
    }

    #[tokio::test]
    async fn test_remote_reply_dispatch_dedups_against_baseline_and_previous_sends() {
        let received = Arc::new(Mutex::new(Vec::<Value>::new()));
        let received_clone = received.clone();
        let app = Router::new().route(
            "/hook",
            post(move |Json(payload): Json<Value>| {
                let store = received_clone.clone();
                async move {
                    store.lock().unwrap().push(payload);
                    Json(json!({ "ok": true }))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let engine = PushEngine::new(
            GatewayStore::new(tmp.path().join("gw")),
            Arc::new(DesktopFocusTracker::new()),
        );
        let cfg = PushConfig {
            enabled: true,
            notify_pm_reply: true,
            channel: "webhook".to_string(),
            webhook_url: Some(format!("http://{}/hook", addr)),
            ..PushConfig::default()
        };
        let mut tracker = RemotePushTracker::default();
        let mut states = std::collections::HashMap::new();
        states.insert(
            "devbox".to_string(),
            remote_pm_state(&[("2026-12-01T08:00:00Z", "old reply")], false),
        );
        let plan = tracker.plan(&states, &cfg);
        engine.mark_baseline_seen(&plan.baseline);

        states.insert(
            "devbox".to_string(),
            remote_pm_state(
                &[
                    ("2026-12-01T08:00:00Z", "old reply"),
                    ("2026-12-01T08:05:00Z", "new reply"),
                ],
                false,
            ),
        );
        let now = 1_700_000_000_000u64;
        for _ in 0..2 {
            let plan = tracker.plan(&states, &cfg);
            for cand in &plan.dispatch {
                engine.dispatch_candidate_at(&cfg, cand, now).await.unwrap();
            }
        }
        let got = received.lock().unwrap().clone();
        assert_eq!(got.len(), 1, "{got:?}");
        assert_eq!(got[0]["body"], "new reply");
        assert_eq!(got[0]["project"], "devbox/pm-alpha");
    }

    #[tokio::test]
    async fn test_reply_suppressed_by_focus_is_seen_but_blocked_task_stays_pending() {
        let received = Arc::new(Mutex::new(Vec::<Value>::new()));
        let received_clone = received.clone();
        let app = Router::new().route(
            "/hook",
            post(move |Json(payload): Json<Value>| {
                let store = received_clone.clone();
                async move {
                    store.lock().unwrap().push(payload);
                    Json(json!({ "ok": true }))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let focus = Arc::new(DesktopFocusTracker::new());
        let engine = PushEngine::new(GatewayStore::new(tmp.path().join("gw")), focus.clone());
        let cfg = PushConfig {
            enabled: true,
            notify_pm_reply: true,
            quiet_when_focused_secs: 30,
            channel: "webhook".to_string(),
            webhook_url: Some(format!("http://{}/hook", addr)),
            ..PushConfig::default()
        };
        let state = remote_pm_state(&[("2026-12-01T08:05:00Z", "seen at the desk")], true);
        let cands = extract_remote_push_candidates("devbox", &state, &cfg, true);
        let reply = cands.iter().find(|c| c.kind == "pm_reply").unwrap();
        let task = cands.iter().find(|c| c.kind == "task_blocked").unwrap();

        // The user is at the desktop when both arrive.
        let t0 = 1_700_000_000_000u64;
        focus.set_focused(true, t0);
        for c in [reply, task] {
            assert_eq!(
                engine.dispatch_candidate_at(&cfg, c, t0 + 1_000).await.unwrap(),
                PushDispatchOutcome::SuppressedByFocus
            );
        }

        // They walk away; the next poll after the quiet period re-offers both.
        focus.set_focused(false, t0 + 2_000);
        let later = t0 + 2_000 + 31_000;
        assert_eq!(
            engine.dispatch_candidate_at(&cfg, reply, later).await.unwrap(),
            PushDispatchOutcome::Deduplicated
        );
        assert_eq!(
            engine.dispatch_candidate_at(&cfg, task, later).await.unwrap(),
            PushDispatchOutcome::Sent
        );
        let got = received.lock().unwrap().clone();
        assert_eq!(got.len(), 1, "{got:?}");
        assert_eq!(got[0]["event"], "task_blocked");

        // The seen reply survives a restart of the engine.
        let reopened = PushEngine::new(
            GatewayStore::new(tmp.path().join("gw")),
            Arc::new(DesktopFocusTracker::new()),
        );
        assert_eq!(
            reopened.dispatch_candidate_at(&cfg, reply, later).await.unwrap(),
            PushDispatchOutcome::Deduplicated
        );
    }
}
