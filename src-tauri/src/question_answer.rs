use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::State;
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

use crate::hc_client::{
    hc_keys_core, hc_read_core, hc_send_core, hc_terminals_core, qualify_hc_terminal,
    strip_hc_prefix,
};
use crate::host_core::HostCore;
use crate::types::{CommandResult, HcListPayload, HcReadResult, HcTerminal};
use crate::AppState;

const NAV_SETTLE_MS: u64 = 75;
const TOGGLE_SETTLE_MS: u64 = 65;
const WRITE_IN_OPEN_POLLS: usize = 4;
const WRITE_IN_POLL_MS: u64 = 120;
const STEP_TRANSITION_POLLS: usize = 12;
const STEP_POLL_MS: u64 = 150;
const SUBMIT_POLLS: usize = 8;
const RECENT_ANSWER_COOLDOWN: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
struct RecentQuestionReceipt {
    answered_at: Instant,
    menu_still_open: bool,
}

/// Per-terminal in-process serializer and short-lived answer receipt store shared across
/// Desktop Tauri commands and HTTP Gateway routes via `HostCore`.
#[derive(Default)]
pub struct QuestionAnswerCoordinator {
    locks: StdMutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    recent_answers: StdMutex<HashMap<String, RecentQuestionReceipt>>,
}

impl QuestionAnswerCoordinator {
    pub async fn lock_terminal(&self, target: &str) -> OwnedMutexGuard<()> {
        let mutex = {
            let mut map = self.locks.lock().unwrap_or_else(|e| e.into_inner());
            map.entry(target.to_string())
                .or_insert_with(|| Arc::new(AsyncMutex::new(())))
                .clone()
        };
        mutex.lock_owned().await
    }

    fn record_answered(&self, target: &str, menu_still_open: bool) {
        let mut map = self
            .recent_answers
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(
            target.to_string(),
            RecentQuestionReceipt {
                answered_at: Instant::now(),
                menu_still_open,
            },
        );
    }

    fn was_recently_closed_by_answer(&self, target: &str) -> bool {
        let map = self
            .recent_answers
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.get(target).is_some_and(|r| {
            !r.menu_still_open && r.answered_at.elapsed() < RECENT_ANSWER_COOLDOWN
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuestionAnswerItem {
    #[serde(default)]
    pub question_index: Option<usize>,
    #[serde(default)]
    pub question_text: Option<String>,
    #[serde(default)]
    pub option_indices: Vec<usize>,
    #[serde(default)]
    pub option_labels: Vec<String>,
    #[serde(default)]
    pub custom_text: Option<String>,
    #[serde(default)]
    pub multi_select: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HcAnswerQuestionRequest {
    pub terminal: String,
    #[serde(default)]
    pub machine: Option<String>,
    pub answers: Vec<QuestionAnswerItem>,
    #[serde(default)]
    pub fallback_text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HcAnswerQuestionResult {
    pub ok: bool,
    pub mode: String,
    pub answered_steps: usize,
    pub menu_still_open: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_step: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_steps: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedMenuOption {
    pub index: usize,
    pub number: usize,
    pub label: String,
    pub description: String,
    pub selected: bool,
    pub checked: Option<bool>,
    pub is_custom: bool,
    pub is_inline_custom: bool,
    pub is_submit_action: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedQuestionScreen {
    pub step: Option<(usize, usize)>,
    pub question_header: String,
    pub question_text: String,
    pub options: Vec<ParsedMenuOption>,
    pub cursor_index: Option<usize>,
    pub is_multi_select: bool,
    pub is_submit_screen: bool,
    pub is_write_in_prompt: bool,
    pub has_nav_hint: bool,
    pub has_next_hint: bool,
    pub is_hard_forbidden: bool,
    pub is_forbidden_dialog: bool,
}

impl ParsedQuestionScreen {
    pub fn looks_like_question_menu(&self) -> bool {
        if self.is_submit_screen || self.is_write_in_prompt {
            return true;
        }
        if self.options.is_empty() {
            return false;
        }
        self.step.is_some()
            || self.has_nav_hint
            || self.is_multi_select
            || self.options.iter().any(|o| o.is_custom)
            || (self.cursor_index.is_some() && self.options.len() >= 2)
    }

    pub fn custom_option_index(&self) -> Option<usize> {
        self.options.iter().position(|o| o.is_custom)
    }

    pub fn submit_option_index(&self) -> Option<usize> {
        self.options.iter().position(|o| o.is_submit_action)
    }

    pub fn selectable_options(&self) -> Vec<&ParsedMenuOption> {
        self.options
            .iter()
            .filter(|o| !o.is_custom && !o.is_submit_action)
            .collect()
    }

    pub fn selectable_labels(&self) -> Vec<String> {
        self.selectable_options()
            .into_iter()
            .map(|o| normalize_option_label(&o.label))
            .collect()
    }
}

pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
        } else {
            out.push(ch);
        }
    }
    out
}

fn is_box_border_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return true;
    }
    trimmed.chars().all(|c| {
        c.is_whitespace()
            || matches!(
                c,
                '─' | '━' | '═' | '│' | '┃' | '║' | '╭' | '╮' | '╰' | '╯' | '┌' | '┐' | '└' | '┘'
                    | '├' | '┤' | '┬' | '┴' | '┼' | '-' | '_' | '='
            )
    })
}

fn strip_box_sides(line: &str) -> String {
    if is_box_border_line(line) {
        return String::new();
    }
    let mut s = line.trim_end();
    if let Some(rest) = s
        .trim_start()
        .strip_prefix('│')
        .or_else(|| s.trim_start().strip_prefix('┃'))
        .or_else(|| s.trim_start().strip_prefix('║'))
    {
        s = rest.trim_start_matches(' ');
    }
    if let Some(rest) = s
        .strip_suffix('│')
        .or_else(|| s.strip_suffix('┃'))
        .or_else(|| s.strip_suffix('║'))
    {
        s = rest.trim_end();
    }
    s.to_string()
}

fn is_cursor_char(ch: char) -> bool {
    matches!(ch, '>' | '❯' | '▸' | '›' | '▶' | '●')
}

fn is_custom_option_label(label: &str) -> (bool, bool) {
    let low = label.trim().to_lowercase();
    let inline = low.starts_with("type something")
        || low.starts_with("type your own")
        || low.starts_with("type your answer");
    let custom = inline
        || low.starts_with("write-in")
        || low.starts_with("write in")
        || low.starts_with("enter custom")
        || low.starts_with("custom answer")
        || low.starts_with("custom input")
        || low == "other"
        || low == "other..."
        || low == "other:"
        || low.starts_with("other (")
        || low.starts_with("other -")
        || low.starts_with("other —")
        || low == "custom"
        || low == "custom..."
        || low.starts_with("自定义")
        || low.starts_with("自由输入")
        || low.starts_with("其他")
        || low.starts_with("输入自定义");
    (custom, inline)
}

fn is_submit_option_label(label: &str) -> bool {
    let low = label.trim().to_lowercase();
    low == "submit"
        || low == "submit answers"
        || low == "submit all"
        || low == "confirm"
        || low == "confirm answers"
        || low == "done"
        || low == "next"
        || low == "提交"
        || low == "提交回答"
        || low == "确认提交"
}

fn parse_step_indicator(line: &str) -> Option<(usize, usize)> {
    let low = line.to_lowercase();
    if !(low.contains("question") || low.contains("问题") || low.starts_with('[')) {
        return None;
    }
    let bytes = low.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start_a = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            let a_str = &low[start_a..i];
            let sep_start = i;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            let valid_sep = if i < bytes.len() && bytes[i] == b'/' {
                i += 1;
                true
            } else if low[i..].starts_with("of ") {
                i += 3;
                true
            } else {
                i = sep_start;
                false
            };
            if valid_sep {
                while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                let start_b = i;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                if start_b < i {
                    if let (Ok(cur), Ok(tot)) =
                        (a_str.parse::<usize>(), low[start_b..i].parse::<usize>())
                    {
                        if cur >= 1 && tot >= 1 && cur <= tot && tot <= 50 {
                            return Some((cur, tot));
                        }
                    }
                }
            }
        } else {
            i += 1;
        }
    }
    None
}

fn parse_numbered_option_line(raw: &str) -> Option<(bool, usize, Option<bool>, String)> {
    let trimmed = raw.trim_start();
    if trimmed.is_empty() {
        return None;
    }
    let mut rest = trimmed;
    let mut selected = false;
    if let Some(first) = rest.chars().next() {
        if is_cursor_char(first) {
            selected = true;
            rest = rest[first.len_utf8()..].trim_start();
        }
    }
    let digit_len = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digit_len == 0 || digit_len > 2 {
        return None;
    }
    let num: usize = rest[..digit_len].parse().ok()?;
    if num == 0 {
        return None;
    }
    let after_digits = &rest[digit_len..];
    let after_delim = after_digits
        .strip_prefix('.')
        .or_else(|| after_digits.strip_prefix(')'))?;
    if !after_delim.starts_with(char::is_whitespace) {
        return None;
    }
    let mut body = after_delim.trim_start();
    if body.is_empty() {
        return None;
    }

    let mut checked: Option<bool> = None;
    if let Some(r) = body.strip_prefix("[ ]") {
        checked = Some(false);
        body = r.trim_start();
    } else if let Some(r) = body
        .strip_prefix("[x]")
        .or_else(|| body.strip_prefix("[X]"))
        .or_else(|| body.strip_prefix("[✓]"))
        .or_else(|| body.strip_prefix("[✔]"))
    {
        checked = Some(true);
        body = r.trim_start();
    } else if let Some(r) = body.strip_prefix('☐').or_else(|| body.strip_prefix('◯')) {
        checked = Some(false);
        body = r.trim_start();
    } else if let Some(r) = body
        .strip_prefix('☑')
        .or_else(|| body.strip_prefix('◉'))
        .or_else(|| body.strip_prefix('✓'))
    {
        checked = Some(true);
        body = r.trim_start();
    }

    if body.is_empty() {
        return None;
    }
    Some((selected, num, checked, body.trim().to_string()))
}

fn contains_any(haystack_lower: &str, needles: &[&str]) -> bool {
    needles.iter().any(|n| haystack_lower.contains(n))
}

fn detect_forbidden_dialogs(viewport_lower: &str) -> (bool, bool) {
    let hard_forbidden = contains_any(
        viewport_lower,
        &[
            "trust this folder",
            "trust the files in this folder",
            "trust the contents of this directory",
            "trust the contents of this project",
            "trust this directory",
            "trust this workspace",
            "workspace trust",
            "allow codex to work in this folder",
            "quick safety check",
            "permission required",
            "requires your approval",
            "requires your permission",
            "allow this command",
            "approve this command",
            "allow this tool",
            "allow this bash",
            "run this command",
            "execute this command",
            "new mcp server",
            "use this mcp server",
            "approve mcp",
            "hook needs review",
            "hooks need review",
            "review hook",
            "do you want to run",
            "do you want to execute",
            "do you want to allow",
            "do you want to make this edit",
        ],
    );

    let soft_forbidden = hard_forbidden
        || contains_any(
            viewport_lower,
            &[
                "authentication failed",
                "not logged in",
                "login required",
                "sign in to continue",
                "rate limit",
                "quota exceeded",
                "insufficient_quota",
                "credits exhausted",
                "update available",
                "new version available",
            ],
        );

    (hard_forbidden, soft_forbidden)
}

fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{3000}'..='\u{303f}'
            | '\u{3400}'..='\u{4dbf}'
            | '\u{4e00}'..='\u{9fff}'
            | '\u{f900}'..='\u{faff}'
            | '\u{ff00}'..='\u{ffef}'
    )
}

fn append_wrapped_terminal_segment(acc: &mut String, next: &str) {
    let part = next.trim();
    if part.is_empty() {
        return;
    }
    if acc.is_empty() {
        acc.push_str(part);
        return;
    }
    let last_ch = acc.chars().last();
    let prev_ch = acc.chars().rev().nth(1);
    let next_first = part.chars().next();
    let join_without_space = match (last_ch, prev_ch, next_first) {
        (Some('-'), Some(p), Some(_)) if p.is_ascii_alphanumeric() => true,
        (Some('/'), _, Some(_)) => true,
        (Some(a), _, Some(b)) if is_cjk_char(a) && is_cjk_char(b) => true,
        _ => false,
    };
    if !join_without_space {
        acc.push(' ');
    }
    acc.push_str(part);
}

fn is_menu_footer_or_chrome_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    let low = trimmed.to_lowercase();
    contains_any(
        &low,
        &[
            "↑/↓",
            "navigate",
            "enter to select",
            "enter select",
            "enter to submit",
            "enter submit",
            "enter confirm",
            "enter to confirm",
            "esc to cancel",
            "esc skip",
            "esc back",
            "space to toggle",
            "space toggle",
            "→ next",
            "-> next",
            "choose 1-",
            "press enter",
            "type to filter",
            "bypass permissions",
            "shift+tab",
        ],
    ) || low.starts_with("auto ·")
        || low.starts_with("plan ·")
        || low.starts_with("ask ·")
}

fn is_widget_header_line(line: &str) -> bool {
    let t = line.trim();
    let low = t.to_lowercase();
    t.eq_ignore_ascii_case("question")
        || t.eq_ignore_ascii_case("questions")
        || low.starts_with("question ")
        || low.starts_with("问题 ")
        || low.starts_with("review your answers")
}

fn split_question_prefix(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    let low = trimmed.to_lowercase();
    if !(low.starts_with("question ") || low.starts_with("问题")) {
        return None;
    }
    let colon_pos = trimmed.find(':').or_else(|| trimmed.find('：'))?;
    let header = trimmed[..colon_pos].trim().to_string();
    let colon_len = if trimmed[colon_pos..].starts_with('：') {
        '：'.len_utf8()
    } else {
        1
    };
    let rest = trimmed[colon_pos + colon_len..].trim().to_string();
    if header.len() <= 40 {
        Some((header, rest))
    } else {
        None
    }
}

fn strip_recommended_marker(raw: &str) -> (String, bool) {
    let trimmed = raw.trim();
    let low = trimmed.to_lowercase();
    let prefixes: &[(&str, usize)] = &[
        ("(recommended)", "(recommended)".len()),
        ("[recommended]", "[recommended]".len()),
        ("recommended:", "recommended:".len()),
        ("（推荐）", "（推荐）".len()),
        ("(推荐)", "(推荐)".len()),
        ("推荐：", "推荐：".len()),
    ];
    for (pat, byte_len) in prefixes {
        if low.starts_with(pat) && trimmed.is_char_boundary(*byte_len) {
            let rest = trimmed[*byte_len..]
                .trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '-' | '–' | '—' | ':' | '：'))
                .trim();
            if !rest.is_empty() {
                return (rest.to_string(), true);
            }
        }
    }
    let suffixes: &[&str] = &["(recommended)", "（推荐）", "(推荐)"];
    for pat in suffixes {
        if low.ends_with(pat) {
            let cut = trimmed.len().saturating_sub(pat.len());
            if trimmed.is_char_boundary(cut) {
                let rest = trimmed[..cut].trim();
                if !rest.is_empty() {
                    return (rest.to_string(), true);
                }
            }
        }
    }
    let has_marker = low.contains("(recommended)") || low.contains("（推荐）") || low.contains("(推荐)");
    (trimmed.to_string(), has_marker)
}

pub fn parse_question_screen(raw_screen: &str) -> ParsedQuestionScreen {
    let clean = strip_ansi(raw_screen);
    let mut lines: Vec<String> = clean.lines().map(strip_box_sides).collect();
    while lines.last().is_some_and(|l| l.trim().is_empty()) {
        lines.pop();
    }

    let start = lines.len().saturating_sub(36);
    let viewport = &lines[start..];

    let mut widget_start = 0usize;
    for (idx, line) in viewport.iter().enumerate() {
        if is_widget_header_line(line) {
            widget_start = idx;
        }
    }
    let active_lines = &viewport[widget_start..];
    let active_joined_lower = active_lines.join("\n").to_lowercase();
    let full_viewport_lower = viewport.join("\n").to_lowercase();

    let mut step = None;
    for line in active_lines {
        if let Some(s) = parse_step_indicator(line) {
            step = Some(s);
            break;
        }
    }

    let footer_lower = active_lines
        .iter()
        .rev()
        .filter(|l| !l.trim().is_empty())
        .take(5)
        .cloned()
        .collect::<Vec<_>>()
        .join("\n")
        .to_lowercase();

    let has_nav_hint = contains_any(
        &footer_lower,
        &[
            "↑/↓",
            "navigate",
            "enter to select",
            "enter select",
            "enter to submit",
            "enter submit",
            "enter confirm",
            "enter to confirm",
            "esc to cancel",
            "esc skip",
            "choose 1-",
        ],
    );
    let has_space_toggle = footer_lower.contains("space")
        && contains_any(&footer_lower, &["toggle", "select", "check", "切换"]);
    let has_next_hint = footer_lower.contains("→ next")
        || footer_lower.contains("-> next")
        || (footer_lower.contains("tab") && footer_lower.contains("next"));

    type RawOpt = (bool, usize, Option<bool>, String, String);
    let mut blocks: Vec<(usize, Vec<RawOpt>)> = Vec::new();
    let mut cur_block_start: usize = 0;
    let mut cur_block: Vec<RawOpt> = Vec::new();
    let mut accepting_continuation = false;

    for (line_idx, line) in active_lines.iter().enumerate() {
        if let Some((selected, num, checked, label)) = parse_numbered_option_line(line) {
            let (is_custom, _) = is_custom_option_label(&label);
            let is_submit = !is_custom && is_submit_option_label(&label);
            if num == 1 {
                if !cur_block.is_empty() {
                    blocks.push((cur_block_start, std::mem::take(&mut cur_block)));
                }
                cur_block_start = line_idx;
                cur_block.push((selected, num, checked, label, String::new()));
                accepting_continuation = !is_custom && !is_submit;
            } else if let Some(last) = cur_block.last() {
                if num == last.1 + 1 {
                    cur_block.push((selected, num, checked, label, String::new()));
                    accepting_continuation = !is_custom && !is_submit;
                } else {
                    accepting_continuation = false;
                }
            }
            continue;
        }

        if line.trim().is_empty() || is_menu_footer_or_chrome_line(line) || is_widget_header_line(line) {
            accepting_continuation = false;
            continue;
        }

        if accepting_continuation {
            if let Some(last) = cur_block.last_mut() {
                let leading_spaces = line.chars().take_while(|c| *c == ' ').count();
                if leading_spaces >= 4 {
                    append_wrapped_terminal_segment(&mut last.4, line);
                } else {
                    append_wrapped_terminal_segment(&mut last.3, line);
                }
            }
        }
    }
    if !cur_block.is_empty() {
        blocks.push((cur_block_start, cur_block));
    }

    let (block_start_idx, raw_opts) = blocks.pop().unwrap_or((active_lines.len(), Vec::new()));
    let mut question_header = String::new();
    let mut question_text = String::new();
    for line in active_lines.iter().take(block_start_idx) {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.eq_ignore_ascii_case("question")
            || trimmed.eq_ignore_ascii_case("questions")
            || is_menu_footer_or_chrome_line(trimmed)
        {
            continue;
        }
        if question_header.is_empty() && question_text.is_empty() {
            if let Some((hdr, rest)) = split_question_prefix(trimmed) {
                question_header = hdr;
                append_wrapped_terminal_segment(&mut question_text, &rest);
                continue;
            }
        }
        append_wrapped_terminal_segment(&mut question_text, trimmed);
    }

    let mut options: Vec<ParsedMenuOption> = Vec::with_capacity(raw_opts.len());
    let mut cursor_index: Option<usize> = None;
    let mut has_checkbox = false;

    for (idx, (selected, number, checked, label, description)) in raw_opts.into_iter().enumerate() {
        if selected && cursor_index.is_none() {
            cursor_index = Some(idx);
        }
        if checked.is_some() {
            has_checkbox = true;
        }
        let (is_custom, is_inline_custom) = is_custom_option_label(&label);
        let is_submit_action = !is_custom && is_submit_option_label(&label);
        options.push(ParsedMenuOption {
            index: idx,
            number,
            label,
            description,
            selected,
            checked,
            is_custom,
            is_inline_custom,
            is_submit_action,
        });
    }

    let is_submit_screen = contains_any(
        &active_joined_lower,
        &[
            "review your answers",
            "ready to submit your answers",
            "submit your answers",
        ],
    ) || (!options.is_empty() && options[0].is_submit_action);

    let is_write_in_prompt = options.is_empty()
        && contains_any(
            &active_joined_lower,
            &[
                "write-in",
                "write in",
                "type your answer",
                "enter your answer",
                "custom answer",
                "自定义回答",
            ],
        );

    let is_multi_select = has_checkbox || has_space_toggle;
    let (hard_a, soft_a) = detect_forbidden_dialogs(&active_joined_lower);
    let (hard_v, soft_v) = detect_forbidden_dialogs(&full_viewport_lower);

    ParsedQuestionScreen {
        step,
        question_header,
        question_text,
        options,
        cursor_index,
        is_multi_select,
        is_submit_screen,
        is_write_in_prompt,
        has_nav_hint,
        has_next_hint,
        is_hard_forbidden: hard_a || hard_v,
        is_forbidden_dialog: soft_a || soft_v,
    }
}

/// Extracts a structured `pending_question` JSON payload from a live terminal screen ONLY when
/// the screen is a verified interactive question menu (and NEVER a permission/trust/auth dialog).
pub fn extract_screen_pending_question(
    raw_screen: &str,
    app_hint: Option<&str>,
) -> Option<serde_json::Value> {
    let parsed = parse_question_screen(raw_screen);
    if parsed.is_forbidden_dialog
        || parsed.is_hard_forbidden
        || parsed.is_submit_screen
        || parsed.is_write_in_prompt
        || !parsed.looks_like_question_menu()
    {
        return None;
    }
    let selectable = parsed.selectable_options();
    if selectable.is_empty() {
        return None;
    }

    let app_norm = crate::pmlib_bridge::normalize_session_kind(app_hint.unwrap_or(""));
    let tool = match app_norm.as_str() {
        "claude" => "AskUserQuestion",
        "codex" => "request_user_input",
        "agy" | "pi" => "ask_question",
        other if other.contains("claude") => "AskUserQuestion",
        other if other.contains("codex") => "request_user_input",
        _ => "ask_question",
    };

    let options: Vec<serde_json::Value> = selectable
        .into_iter()
        .map(|opt| {
            let (clean_label, recommended) = strip_recommended_marker(&opt.label);
            let mut obj = serde_json::Map::new();
            obj.insert("label".to_string(), serde_json::Value::String(clean_label));
            if !opt.description.trim().is_empty() {
                obj.insert(
                    "description".to_string(),
                    serde_json::Value::String(opt.description.trim().to_string()),
                );
            }
            if recommended {
                obj.insert("recommended".to_string(), serde_json::Value::Bool(true));
            }
            serde_json::Value::Object(obj)
        })
        .collect();

    let header = if !parsed.question_header.trim().is_empty() {
        parsed.question_header.trim().to_string()
    } else if let Some((cur, tot)) = parsed.step {
        format!("Question {cur}/{tot}")
    } else {
        String::new()
    };

    let question_body = if !parsed.question_text.trim().is_empty() {
        parsed.question_text.trim().to_string()
    } else {
        header.clone()
    };
    if question_body.is_empty() && options.is_empty() {
        return None;
    }

    let mut q_obj = serde_json::Map::new();
    q_obj.insert("header".to_string(), serde_json::Value::String(header));
    q_obj.insert("question".to_string(), serde_json::Value::String(question_body));
    q_obj.insert(
        "multiSelect".to_string(),
        serde_json::Value::Bool(parsed.is_multi_select),
    );
    if let Some((cur, tot)) = parsed.step {
        q_obj.insert(
            "questionIndex".to_string(),
            serde_json::json!(cur.saturating_sub(1)),
        );
        q_obj.insert("step".to_string(), serde_json::json!(cur));
        q_obj.insert("totalSteps".to_string(), serde_json::json!(tot));
    }
    q_obj.insert("options".to_string(), serde_json::Value::Array(options));

    Some(serde_json::json!({
        "tool": tool,
        "source": "screen",
        "input": {
            "questions": [serde_json::Value::Object(q_obj)]
        }
    }))
}

pub fn sanitize_custom_answer_text(raw: &str) -> String {
    let stripped = strip_ansi(raw);
    let mut out = String::with_capacity(stripped.len());
    let mut prev_space = false;
    for ch in stripped.chars() {
        if matches!(ch, '\r' | '\n' | '\t') {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
            continue;
        }
        if ch.is_control() {
            continue;
        }
        if ch == ' ' {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out.trim().to_string()
}

fn normalize_option_label(raw: &str) -> String {
    let mut s = raw.trim().to_lowercase();
    for marker in [
        "(recommended)",
        "（推荐）",
        "(推荐)",
        "recommended:",
        "推荐：",
    ] {
        s = s.replace(marker, "");
    }
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn normalize_question_match_text(raw: &str) -> String {
    raw.trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn answer_matches_live_question_text(
    answer: &QuestionAnswerItem,
    parsed: &ParsedQuestionScreen,
) -> bool {
    let Some(want) = answer
        .question_text
        .as_deref()
        .map(normalize_question_match_text)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    let live_q = normalize_question_match_text(&parsed.question_text);
    if !live_q.is_empty()
        && (live_q == want
            || (live_q.chars().count() >= 4
                && want.chars().count() >= 4
                && (live_q.starts_with(&want) || want.starts_with(&live_q))))
    {
        return true;
    }
    let live_h = normalize_question_match_text(&parsed.question_header);
    !live_h.is_empty() && live_h == want
}

/// Resolves an option against the live menu.
/// Security / stale-card invariant: when a non-empty `wanted_label` is provided, it MUST match
/// an on-screen selectable option (exact or prefix-truncation match); we NEVER fall back to
/// raw `wanted_index` on a label mismatch so a stale card can never answer a newer question.
fn resolve_single_option_index(
    parsed: &ParsedQuestionScreen,
    wanted_index: Option<usize>,
    wanted_label: Option<&str>,
) -> Option<usize> {
    let selectable = parsed.selectable_options();
    if selectable.is_empty() {
        return None;
    }

    if let Some(label) = wanted_label
        .map(normalize_option_label)
        .filter(|l| !l.is_empty())
    {
        let exact: Vec<usize> = selectable
            .iter()
            .filter(|o| normalize_option_label(&o.label) == label)
            .map(|o| o.index)
            .collect();
        if exact.len() == 1 {
            return Some(exact[0]);
        }
        if exact.len() > 1 {
            if let Some(idx) = wanted_index.and_then(|i| selectable.get(i)).map(|o| o.index) {
                if exact.contains(&idx) {
                    return Some(idx);
                }
            }
            return None;
        }

        // Prefix / truncation match when terminal width truncates long option labels
        let prefix: Vec<usize> = selectable
            .iter()
            .filter(|o| {
                let norm = normalize_option_label(&o.label);
                norm.len() >= 4
                    && label.len() >= 4
                    && (norm.starts_with(&label) || label.starts_with(&norm))
            })
            .map(|o| o.index)
            .collect();
        if prefix.len() == 1 {
            return Some(prefix[0]);
        }
        if prefix.len() > 1 {
            if let Some(idx) = wanted_index.and_then(|i| selectable.get(i)).map(|o| o.index) {
                if prefix.contains(&idx) {
                    return Some(idx);
                }
            }
        }
        // Non-empty label did NOT match live screen -> stale/changed question: refuse!
        return None;
    }

    if let Some(idx) = wanted_index {
        if let Some(opt) = selectable.get(idx) {
            return Some(opt.index);
        }
    }

    None
}

fn format_fallback_text(req: &HcAnswerQuestionRequest) -> String {
    if let Some(explicit) = req
        .fallback_text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return explicit.to_string();
    }
    let mut lines = Vec::new();
    for (idx, ans) in req.answers.iter().enumerate() {
        let mut chosen_parts: Vec<String> = ans
            .option_labels
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect();
        if let Some(custom) = ans
            .custom_text
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            chosen_parts.push(custom.to_string());
        }
        if chosen_parts.is_empty() && !ans.option_indices.is_empty() {
            chosen_parts.extend(ans.option_indices.iter().map(|i| format!("{}", i + 1)));
        }
        if chosen_parts.is_empty() {
            continue;
        }
        let body = chosen_parts.join(", ");
        if req.answers.len() > 1 {
            if let Some(q) = ans
                .question_text
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                lines.push(format!("{}. {}: {}", idx + 1, q, body));
            } else {
                lines.push(format!("{}. {}", idx + 1, body));
            }
        } else {
            lines.push(body);
        }
    }
    lines.join("\n")
}

fn find_live_terminal<'a>(list: &'a HcListPayload, target: &str) -> Option<&'a HcTerminal> {
    list.terminals.iter().find(|t| {
        t.state == "live"
            && (t.address == target
                || (!target.contains('/') && strip_hc_prefix(&t.address) == target))
    })
}

fn build_nav_keys(from: usize, to: usize) -> Vec<String> {
    if to > from {
        vec!["down".to_string(); to - from]
    } else if from > to {
        vec!["up".to_string(); from - to]
    } else {
        Vec::new()
    }
}

trait QuestionTransport {
    fn coordinator(&self) -> &QuestionAnswerCoordinator;
    fn list_terminals(&self) -> impl Future<Output = Result<HcListPayload, String>> + Send;
    fn read_screen(&self, terminal: &str)
        -> impl Future<Output = Result<HcReadResult, String>> + Send;
    fn send_keys(
        &self,
        terminal: &str,
        keys: Vec<String>,
    ) -> impl Future<Output = Result<CommandResult, String>> + Send;
    fn send_text(
        &self,
        terminal: &str,
        text: String,
        force: bool,
    ) -> impl Future<Output = Result<CommandResult, String>> + Send;
    fn sleep_ms(&self, ms: u64) -> impl Future<Output = ()> + Send;
}

struct HcCoreTransport<'a> {
    core: &'a HostCore,
}

impl<'a> QuestionTransport for HcCoreTransport<'a> {
    fn coordinator(&self) -> &QuestionAnswerCoordinator {
        &self.core.question_answers
    }

    async fn list_terminals(&self) -> Result<HcListPayload, String> {
        hc_terminals_core(self.core, Some(false)).await
    }

    async fn read_screen(&self, terminal: &str) -> Result<HcReadResult, String> {
        hc_read_core(self.core, terminal.to_string(), Some(0)).await
    }

    async fn send_keys(&self, terminal: &str, keys: Vec<String>) -> Result<CommandResult, String> {
        hc_keys_core(self.core, terminal.to_string(), keys).await
    }

    async fn send_text(
        &self,
        terminal: &str,
        text: String,
        force: bool,
    ) -> Result<CommandResult, String> {
        hc_send_core(
            self.core,
            terminal.to_string(),
            text,
            Some(force),
            Some(false),
        )
        .await
    }

    async fn sleep_ms(&self, ms: u64) {
        if ms > 0 {
            tokio::time::sleep(Duration::from_millis(ms)).await;
        }
    }
}

fn check_cmd_ok(res: CommandResult, op: &str) -> Result<(), String> {
    if res.code == 0 {
        return Ok(());
    }
    let detail = if !res.stderr.trim().is_empty() {
        res.stderr.trim().to_string()
    } else if !res.stdout.trim().is_empty() {
        res.stdout.trim().to_string()
    } else {
        format!("{op} exited with code {}", res.code)
    };
    Err(detail)
}

struct LiveGuardSnapshot {
    status_state: String,
    status_kind: String,
    screen: String,
    parsed: ParsedQuestionScreen,
}

/// Re-reads both terminal status (`hc ls`) and live screen (`hc read`) and enforces the hard
/// security boundary before ANY critical keystroke (`enter`, `space`, `right`) or `--force` text.
async fn verify_live_question_guard<T: QuestionTransport>(
    transport: &T,
    target: &str,
) -> Result<LiveGuardSnapshot, String> {
    let list = transport.list_terminals().await?;
    let term = find_live_terminal(&list, target)
        .ok_or_else(|| format!("Terminal {target} is offline or finished; refusing to answer"))?;
    let status_state = term
        .status
        .as_ref()
        .map(|s| s.state.clone())
        .unwrap_or_default();
    let status_kind = term
        .status
        .as_ref()
        .and_then(|s| s.kind.clone())
        .unwrap_or_default();
    let read = transport.read_screen(target).await?;
    let screen = read.text;
    let parsed = parse_question_screen(&screen);

    if status_state == "blocked" {
        if !status_kind.is_empty() && status_kind != "question" {
            return Err(format!(
                "Terminal {target} is blocked by a non-question dialog ({status_kind}); refusing to answer automatically"
            ));
        }
        if parsed.is_hard_forbidden || (status_kind.is_empty() && parsed.is_forbidden_dialog) {
            return Err(format!(
                "Terminal {target} shows a permission/trust dialog instead of a question menu; refusing to answer"
            ));
        }
    } else if parsed.is_forbidden_dialog {
        return Err(format!(
            "Terminal {target} shows a non-question dialog; refusing to answer"
        ));
    }

    Ok(LiveGuardSnapshot {
        status_state,
        status_kind,
        screen,
        parsed,
    })
}

async fn verify_menu_before_commit<T: QuestionTransport>(
    transport: &T,
    target: &str,
    expected_labels: &[String],
    expected_step: Option<(usize, usize)>,
    expected_cursor: Option<usize>,
) -> Result<LiveGuardSnapshot, String> {
    let snap = verify_live_question_guard(transport, target).await?;
    if snap.parsed.is_forbidden_dialog || !snap.parsed.looks_like_question_menu() {
        return Err(format!(
            "Terminal {target} left the interactive question menu before confirmation; refusing to answer"
        ));
    }
    if snap.parsed.step != expected_step {
        return Err(format!(
            "Question step changed on terminal {target} before confirmation; refusing to answer"
        ));
    }
    if !expected_labels.is_empty() && snap.parsed.selectable_labels() != expected_labels {
        return Err(format!(
            "Question options changed on terminal {target} before confirmation; refusing to answer"
        ));
    }
    if let (Some(want_cur), Some(live_cur)) = (expected_cursor, snap.parsed.cursor_index) {
        if live_cur != want_cur {
            return Err(format!(
                "Cursor position changed on terminal {target} (expected {}, observed {}); refusing to answer",
                want_cur + 1,
                live_cur + 1
            ));
        }
    }
    Ok(snap)
}

async fn send_nav_and_settle<T: QuestionTransport>(
    transport: &T,
    target: &str,
    from: usize,
    to: usize,
) -> Result<(), String> {
    let nav = build_nav_keys(from, to);
    if !nav.is_empty() {
        check_cmd_ok(transport.send_keys(target, nav).await?, "hc keys")?;
        transport.sleep_ms(NAV_SETTLE_MS).await;
    }
    Ok(())
}

async fn send_custom_write_in<T: QuestionTransport>(
    transport: &T,
    target: &str,
    parsed: &ParsedQuestionScreen,
    cur_cursor: usize,
    raw_custom: &str,
) -> Result<(), String> {
    let sanitized = sanitize_custom_answer_text(raw_custom);
    if sanitized.is_empty() {
        return Err("Custom answer text is empty".to_string());
    }
    if parsed.is_write_in_prompt {
        let snap = verify_live_question_guard(transport, target).await?;
        if snap.parsed.is_forbidden_dialog || !snap.parsed.is_write_in_prompt {
            return Err(format!(
                "Terminal {target} is no longer in a verified Write-in prompt; refusing to answer"
            ));
        }
        check_cmd_ok(
            transport.send_text(target, sanitized, true).await?,
            "hc send --force",
        )?;
        return Ok(());
    }

    let expected_labels = parsed.selectable_labels();
    let expected_step = parsed.step;
    let custom_idx = parsed
        .custom_option_index()
        .ok_or_else(|| "Live question menu does not expose a Write-in / Other option".to_string())?;
    let custom_opt = &parsed.options[custom_idx];

    send_nav_and_settle(transport, target, cur_cursor, custom_idx).await?;

    if custom_opt.is_inline_custom {
        // Inline text input (e.g. Claude Code `Type something.`): re-verify still focused on
        // the inline custom row and NOT a permission/trust dialog before sending text.
        let snap = verify_menu_before_commit(
            transport,
            target,
            &expected_labels,
            expected_step,
            Some(custom_idx),
        )
        .await?;
        if !snap
            .parsed
            .options
            .get(custom_idx)
            .is_some_and(|o| o.is_inline_custom)
        {
            return Err(format!(
                "Inline custom input option disappeared on terminal {target}; refusing to answer"
            ));
        }
        check_cmd_ok(
            transport.send_text(target, sanitized, true).await?,
            "hc send --force",
        )?;
        return Ok(());
    }

    // Modal/sub-prompt custom option (e.g. Agy `Write-in...` / Codex `Other`):
    // Re-verify cursor & menu BEFORE pressing Enter to open the write-in box!
    let before_snap = verify_menu_before_commit(
        transport,
        target,
        &expected_labels,
        expected_step,
        Some(custom_idx),
    )
    .await?;
    check_cmd_ok(
        transport.send_keys(target, vec!["enter".to_string()]).await?,
        "hc keys",
    )?;

    let mut opened_write_in = false;
    for _ in 0..WRITE_IN_OPEN_POLLS {
        transport.sleep_ms(WRITE_IN_POLL_MS).await;
        let snap = verify_live_question_guard(transport, target).await?;
        if snap.parsed.is_forbidden_dialog {
            return Err(format!(
                "Terminal {target} transitioned into a non-question dialog while opening Write-in; refusing to answer"
            ));
        }
        if snap.parsed.is_write_in_prompt {
            opened_write_in = true;
            break;
        }
        if snap.screen != before_snap.screen
            && snap.status_state == "blocked"
            && (snap.status_kind.is_empty() || snap.status_kind == "question")
            && snap.parsed.options.is_empty()
        {
            opened_write_in = true;
            break;
        }
    }

    // Mandatory final live re-check immediately before `hc send --force`!
    let final_snap = verify_live_question_guard(transport, target).await?;
    let still_focused_custom = final_snap.parsed.custom_option_index() == Some(custom_idx)
        && final_snap.parsed.cursor_index == Some(custom_idx)
        && final_snap.parsed.selectable_labels() == expected_labels;
    let verified_write_in = final_snap.parsed.is_write_in_prompt
        || (opened_write_in
            && final_snap.status_state == "blocked"
            && (final_snap.status_kind.is_empty() || final_snap.status_kind == "question")
            && final_snap.parsed.options.is_empty())
        || still_focused_custom;

    if final_snap.parsed.is_forbidden_dialog || !verified_write_in {
        return Err(format!(
            "Terminal {target} did not stay in a verified Write-in prompt; refusing to answer"
        ));
    }

    check_cmd_ok(
        transport.send_text(target, sanitized, true).await?,
        "hc send --force",
    )?;
    Ok(())
}

enum StepTransition {
    MenuClosed {
        screen: String,
        parsed: ParsedQuestionScreen,
    },
    SubmitScreen {
        still_blocked: bool,
        screen: String,
        parsed: ParsedQuestionScreen,
    },
    Advanced {
        still_blocked: bool,
        screen: String,
        parsed: ParsedQuestionScreen,
    },
    Stalled,
}

async fn wait_for_step_transition<T: QuestionTransport>(
    transport: &T,
    target: &str,
    before_screen: &str,
    before_step: Option<(usize, usize)>,
    before_labels: &[String],
    has_next_hint: bool,
) -> Result<StepTransition, String> {
    let mut sent_right_fallback = false;

    for poll in 0..STEP_TRANSITION_POLLS {
        transport.sleep_ms(STEP_POLL_MS).await;
        let list = transport.list_terminals().await?;
        let term = find_live_terminal(&list, target);
        let status_state = term
            .and_then(|t| t.status.as_ref())
            .map(|s| s.state.as_str())
            .unwrap_or("");
        let status_kind = term
            .and_then(|t| t.status.as_ref())
            .and_then(|s| s.kind.as_deref())
            .unwrap_or("");
        let still_blocked = status_state == "blocked";

        let read = transport.read_screen(target).await?;
        let latest_screen = read.text;
        let latest_parsed = parse_question_screen(&latest_screen);

        if still_blocked && !status_kind.is_empty() && status_kind != "question" {
            return Err(format!(
                "Terminal {target} transitioned into a non-question dialog ({status_kind}); refusing to answer"
            ));
        }
        if latest_parsed.is_hard_forbidden {
            return Err(format!(
                "Terminal {target} transitioned into a permission/trust dialog; refusing to answer"
            ));
        }

        if !still_blocked && !latest_parsed.looks_like_question_menu() {
            return Ok(StepTransition::MenuClosed {
                screen: latest_screen,
                parsed: latest_parsed,
            });
        }
        if latest_parsed.is_submit_screen {
            return Ok(StepTransition::SubmitScreen {
                still_blocked,
                screen: latest_screen,
                parsed: latest_parsed,
            });
        }
        if let (Some((b_cur, _)), Some((a_cur, _))) = (before_step, latest_parsed.step) {
            if a_cur > b_cur {
                return Ok(StepTransition::Advanced {
                    still_blocked,
                    screen: latest_screen,
                    parsed: latest_parsed,
                });
            }
        } else if latest_parsed.step != before_step && latest_parsed.step.is_some() {
            return Ok(StepTransition::Advanced {
                still_blocked,
                screen: latest_screen,
                parsed: latest_parsed,
            });
        }

        if latest_screen != before_screen && !latest_parsed.options.is_empty() {
            let after_labels = latest_parsed.selectable_labels();
            if !after_labels.is_empty() && after_labels != before_labels {
                return Ok(StepTransition::Advanced {
                    still_blocked,
                    screen: latest_screen,
                    parsed: latest_parsed,
                });
            }
        }

        if !still_blocked {
            return Ok(StepTransition::MenuClosed {
                screen: latest_screen,
                parsed: latest_parsed,
            });
        }

        if !sent_right_fallback
            && has_next_hint
            && poll == 2
            && !latest_parsed.is_forbidden_dialog
            && latest_parsed.looks_like_question_menu()
        {
            sent_right_fallback = true;
            let _ = transport
                .send_keys(target, vec!["right".to_string()])
                .await;
        }
    }

    Ok(StepTransition::Stalled)
}

async fn answer_question_with_transport<T: QuestionTransport>(
    transport: &T,
    req: HcAnswerQuestionRequest,
) -> Result<HcAnswerQuestionResult, String> {
    let clean_term = strip_hc_prefix(&req.terminal);
    let target = qualify_hc_terminal(req.machine.as_deref(), clean_term);
    if target.is_empty() {
        return Err("hc_answer_question requires a non-empty terminal address".to_string());
    }
    if req.answers.is_empty() {
        return Err("hc_answer_question requires at least one answer".to_string());
    }

    // Serialize all interactive question answers targeting the same terminal within this process.
    let _terminal_guard = transport.coordinator().lock_terminal(&target).await;

    let initial_snap = verify_live_question_guard(transport, &target).await?;
    let is_blocked = initial_snap.status_state == "blocked";
    let status_kind = initial_snap.status_kind.as_str();
    let mut current_screen = initial_snap.screen;
    let mut parsed = initial_snap.parsed;

    // ---- Hard Security Gate ----
    if is_blocked {
        if status_kind == "question" {
            if !parsed.looks_like_question_menu() {
                return Err(format!(
                    "Terminal {target} is blocked (question), but no interactive question menu was recognized on screen"
                ));
            }
        } else if parsed.is_forbidden_dialog || !parsed.looks_like_question_menu() {
            return Err(format!(
                "Terminal {target} is blocked by an unrecognized dialog; refusing to answer automatically"
            ));
        }
    } else if !(parsed.looks_like_question_menu() && !parsed.is_forbidden_dialog) {
        // If another concurrent caller just closed this question menu, or the terminal is already
        // actively working, refuse instead of injecting duplicate plain text into the running agent.
        if initial_snap.status_state == "working"
            || transport.coordinator().was_recently_closed_by_answer(&target)
        {
            return Err(format!(
                "Question on terminal {target} was already answered or terminal is busy; refusing to answer"
            ));
        }

        // Terminal is genuinely idle/done with no question menu on screen:
        // fall back to safe plain `hc send` WITHOUT `--force`.
        let fallback = format_fallback_text(&req);
        if fallback.is_empty() {
            return Err("No fallback answer text to send".to_string());
        }
        check_cmd_ok(
            transport.send_text(&target, fallback, false).await?,
            "hc send",
        )?;
        return Ok(HcAnswerQuestionResult {
            ok: true,
            mode: "plain_send".to_string(),
            answered_steps: req.answers.len(),
            menu_still_open: false,
            next_step: None,
            total_steps: None,
            error: None,
        });
    }

    // ---- Interactive Question Menu Path ----
    let mut answered_steps = 0usize;
    let mut still_blocked = is_blocked;

    for (pos, answer) in req.answers.iter().enumerate() {
        if pos > 0 {
            if !still_blocked && !parsed.looks_like_question_menu() {
                break;
            }
            if parsed.is_submit_screen {
                break;
            }
        }

        // Skip earlier answers when the live wizard is already past this question index.
        // Exception: a single-item request with `question_index == Some(0)` from an older client
        // answering a screen-extracted step 2+/N card whose `question_text` matches the live
        // screen is targeting the current step rather than a stale step 1.
        if let (Some((live_cur, _live_total)), Some(q_idx)) = (parsed.step, answer.question_index) {
            if live_cur > q_idx + 1 {
                let legacy_single_step_match = req.answers.len() == 1
                    && q_idx == 0
                    && answer_matches_live_question_text(answer, &parsed);
                if !legacy_single_step_match {
                    continue;
                }
            }
        }

        if parsed.is_hard_forbidden {
            return Err(format!(
                "Terminal {target} transitioned into a permission/trust dialog; refusing to answer"
            ));
        }

        let before_screen = current_screen.clone();
        let before_step = parsed.step;
        let before_labels = parsed.selectable_labels();
        let has_next_hint = parsed.has_next_hint;
        let cur_cursor = parsed.cursor_index.unwrap_or(0);

        let custom_trimmed = answer
            .custom_text
            .as_deref()
            .map(sanitize_custom_answer_text)
            .filter(|s| !s.is_empty());

        let is_multi = parsed.is_multi_select
            || answer.multi_select
            || answer.option_indices.len() > 1
            || (!answer.option_indices.is_empty() && custom_trimmed.is_some());

        if let Some(ref custom_str) = custom_trimmed {
            if answer.option_indices.is_empty() && answer.option_labels.is_empty() {
                send_custom_write_in(transport, &target, &parsed, cur_cursor, custom_str).await?;
                answered_steps += 1;
                match wait_for_step_transition(
                    transport,
                    &target,
                    &before_screen,
                    before_step,
                    &before_labels,
                    has_next_hint,
                )
                .await?
                {
                    StepTransition::MenuClosed { screen, parsed: p } => {
                        still_blocked = false;
                        current_screen = screen;
                        parsed = p;
                    }
                    StepTransition::SubmitScreen {
                        still_blocked: blk,
                        screen,
                        parsed: p,
                    }
                    | StepTransition::Advanced {
                        still_blocked: blk,
                        screen,
                        parsed: p,
                    } => {
                        still_blocked = blk;
                        current_screen = screen;
                        parsed = p;
                    }
                    StepTransition::Stalled => {
                        return Err(format!(
                            "Question menu on terminal {target} did not advance after step {}; refusing to answer further",
                            pos + 1
                        ));
                    }
                }
                continue;
            }
        }

        if is_multi {
            let mut desired: HashSet<usize> = HashSet::new();
            let count = answer.option_indices.len().max(answer.option_labels.len());
            for k in 0..count {
                let wanted_idx = answer.option_indices.get(k).copied();
                let wanted_lbl = answer.option_labels.get(k).map(String::as_str);
                let resolved = resolve_single_option_index(&parsed, wanted_idx, wanted_lbl)
                    .ok_or_else(|| {
                        format!(
                            "Requested multi-select option does not match live question menu (step {}); refusing to answer",
                            pos + 1
                        )
                    })?;
                desired.insert(resolved);
            }
            if desired.is_empty() && custom_trimmed.is_none() {
                return Err(format!(
                    "Could not resolve multi-select options on live menu for question step {}",
                    pos + 1
                ));
            }

            // Reconcile EVERY selectable option against `desired`:
            // uncheck unwanted pre-checked items AND check desired unchecked items.
            let mut to_toggle: Vec<usize> = Vec::new();
            for opt in parsed.selectable_options() {
                let want_on = desired.contains(&opt.index);
                let is_on = opt.checked == Some(true);
                if want_on != is_on {
                    to_toggle.push(opt.index);
                }
            }
            to_toggle.sort_unstable();

            let mut cursor = cur_cursor;
            for target_idx in to_toggle {
                send_nav_and_settle(transport, &target, cursor, target_idx).await?;
                cursor = target_idx;
                verify_menu_before_commit(
                    transport,
                    &target,
                    &before_labels,
                    before_step,
                    Some(cursor),
                )
                .await?;
                check_cmd_ok(
                    transport
                        .send_keys(&target, vec!["space".to_string()])
                        .await?,
                    "hc keys",
                )?;
                transport.sleep_ms(TOGGLE_SETTLE_MS).await;
            }

            if let Some(ref custom_str) = custom_trimmed {
                let latest_snap = verify_live_question_guard(transport, &target).await?;
                let latest_cur = latest_snap.parsed.cursor_index.unwrap_or(cursor);
                send_custom_write_in(transport, &target, &latest_snap.parsed, latest_cur, custom_str)
                    .await?;
            } else {
                // Re-read & verify live checkboxes + menu integrity immediately before Enter!
                let pre_enter = verify_menu_before_commit(
                    transport,
                    &target,
                    &before_labels,
                    before_step,
                    None,
                )
                .await?;
                for opt in pre_enter.parsed.selectable_options() {
                    if let Some(live_checked) = opt.checked {
                        let want_on = desired.contains(&opt.index);
                        if live_checked != want_on {
                            return Err(format!(
                                "Multi-select checkbox state on terminal {target} did not match requested selection before submit; refusing to answer"
                            ));
                        }
                    }
                }
                let latest_cursor = pre_enter.parsed.cursor_index.unwrap_or(cursor);
                if let Some(submit_idx) = pre_enter.parsed.submit_option_index() {
                    send_nav_and_settle(transport, &target, latest_cursor, submit_idx).await?;
                    verify_menu_before_commit(
                        transport,
                        &target,
                        &before_labels,
                        before_step,
                        Some(submit_idx),
                    )
                    .await?;
                }
                check_cmd_ok(
                    transport
                        .send_keys(&target, vec!["enter".to_string()])
                        .await?,
                    "hc keys",
                )?;
            }
        } else {
            let wanted_idx = answer.option_indices.first().copied();
            let wanted_lbl = answer.option_labels.first().map(String::as_str);
            let target_idx = resolve_single_option_index(&parsed, wanted_idx, wanted_lbl)
                .ok_or_else(|| {
                    format!(
                        "Requested option does not match live question menu (step {}); refusing to answer",
                        pos + 1
                    )
                })?;
            send_nav_and_settle(transport, &target, cur_cursor, target_idx).await?;
            // Mandatory live guard check right before pressing Enter!
            verify_menu_before_commit(
                transport,
                &target,
                &before_labels,
                before_step,
                Some(target_idx),
            )
            .await?;
            check_cmd_ok(
                transport
                    .send_keys(&target, vec!["enter".to_string()])
                    .await?,
                "hc keys",
            )?;
        }

        answered_steps += 1;
        match wait_for_step_transition(
            transport,
            &target,
            &before_screen,
            before_step,
            &before_labels,
            has_next_hint,
        )
        .await?
        {
            StepTransition::MenuClosed { screen, parsed: p } => {
                still_blocked = false;
                current_screen = screen;
                parsed = p;
            }
            StepTransition::SubmitScreen {
                still_blocked: blk,
                screen,
                parsed: p,
            }
            | StepTransition::Advanced {
                still_blocked: blk,
                screen,
                parsed: p,
            } => {
                still_blocked = blk;
                current_screen = screen;
                parsed = p;
            }
            StepTransition::Stalled { .. } => {
                return Err(format!(
                    "Question menu on terminal {target} did not advance after step {}; refusing to send subsequent answers",
                    pos + 1
                ));
            }
        }
    }

    // If the CLI transitioned onto a final "Submit answers" confirmation tab (e.g. Claude Code),
    // re-verify it is still the Submit confirmation screen (and not a permission dialog) before Enter.
    let mut submitted_review_screen = false;
    if parsed.is_submit_screen && !parsed.is_hard_forbidden {
        let cur = parsed.cursor_index.unwrap_or(0);
        let submit_idx = parsed.submit_option_index();
        if let Some(idx) = submit_idx {
            send_nav_and_settle(transport, &target, cur, idx).await?;
        }
        let pre_submit = verify_live_question_guard(transport, &target).await?;
        if pre_submit.parsed.is_forbidden_dialog || !pre_submit.parsed.is_submit_screen {
            return Err(format!(
                "Terminal {target} left the Submit confirmation screen before Enter; refusing to answer"
            ));
        }
        if let (Some(want_idx), Some(live_cur)) = (submit_idx, pre_submit.parsed.cursor_index) {
            if live_cur != want_idx {
                return Err(format!(
                    "Submit cursor drifted on terminal {target}; refusing to answer"
                ));
            }
        }
        check_cmd_ok(
            transport
                .send_keys(&target, vec!["enter".to_string()])
                .await?,
            "hc keys",
        )?;
        submitted_review_screen = true;
        for _ in 0..SUBMIT_POLLS {
            transport.sleep_ms(STEP_POLL_MS).await;
            let list = transport.list_terminals().await?;
            still_blocked = find_live_terminal(&list, &target)
                .and_then(|t| t.status.as_ref())
                .is_some_and(|s| s.state == "blocked");
            if let Ok(r) = transport.read_screen(&target).await {
                current_screen = r.text;
                parsed = parse_question_screen(&current_screen);
            }
            if !still_blocked && !parsed.looks_like_question_menu() {
                break;
            }
        }
    }

    if answered_steps == 0 && !submitted_review_screen {
        return Err(match parsed.step {
            Some((cur, tot)) => format!(
                "Question step on terminal {target} did not match requested answer (live step {cur}/{tot}); refusing to ignore silently"
            ),
            None => format!(
                "No matching question step was answered on terminal {target}; refusing to ignore silently"
            ),
        });
    }

    let menu_still_open = still_blocked && parsed.looks_like_question_menu();
    transport
        .coordinator()
        .record_answered(&target, menu_still_open);

    Ok(HcAnswerQuestionResult {
        ok: true,
        mode: "question_menu".to_string(),
        answered_steps,
        menu_still_open,
        next_step: if menu_still_open {
            parsed.step.map(|(cur, _)| cur)
        } else {
            None
        },
        total_steps: if menu_still_open {
            parsed.step.map(|(_, tot)| tot)
        } else {
            None
        },
        error: None,
    })
}

pub async fn hc_answer_question_core(
    core: &HostCore,
    request: HcAnswerQuestionRequest,
) -> Result<HcAnswerQuestionResult, String> {
    let transport = HcCoreTransport { core };
    answer_question_with_transport(&transport, request).await
}

#[tauri::command]
pub async fn hc_answer_question(
    request: HcAnswerQuestionRequest,
    state: State<'_, AppState>,
) -> Result<HcAnswerQuestionResult, String> {
    hc_answer_question_core(&state.core, request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use crate::types::HcStatus;

    #[derive(Debug, Clone)]
    struct MockScreenState {
        status_state: String,
        status_kind: Option<String>,
        screen: String,
        cursor: usize,
        step: usize,
        total_steps: usize,
        in_write_in: bool,
        in_submit: bool,
        checked: Vec<bool>,
        kind: &'static str, // "agy" | "claude" | "claude_inline" | "static"
        selected_answers: Vec<String>,
        /// Optional fault injection hooks for race / dialog-swap / stall security tests
        switch_to_permission_after_nav: bool,
        switch_to_permission_on_write_in_enter: bool,
        stall_on_enter: bool,
        nav_delay_ms: u64,
    }

    struct MockTransport {
        coordinator: QuestionAnswerCoordinator,
        state: Mutex<MockScreenState>,
        keys_log: Mutex<Vec<Vec<String>>>,
        text_log: Mutex<Vec<(String, bool)>>,
    }

    impl MockTransport {
        fn base_state(kind: &'static str) -> MockScreenState {
            MockScreenState {
                status_state: "blocked".to_string(),
                status_kind: Some("question".to_string()),
                screen: String::new(),
                cursor: 0,
                step: 1,
                total_steps: 1,
                in_write_in: false,
                in_submit: false,
                checked: Vec::new(),
                kind,
                selected_answers: Vec::new(),
                switch_to_permission_after_nav: false,
                switch_to_permission_on_write_in_enter: false,
                stall_on_enter: false,
                nav_delay_ms: 0,
            }
        }

        fn agy_multi_question() -> Self {
            let mut st = Self::base_state("agy");
            st.total_steps = 3;
            st.checked = vec![false; 4];
            let t = Self {
                coordinator: QuestionAnswerCoordinator::default(),
                state: Mutex::new(st),
                keys_log: Mutex::new(Vec::new()),
                text_log: Mutex::new(Vec::new()),
            };
            t.render();
            t
        }

        fn claude_multiselect_with_submit(initial_checked: Vec<bool>) -> Self {
            let mut st = Self::base_state("claude");
            st.checked = initial_checked;
            let t = Self {
                coordinator: QuestionAnswerCoordinator::default(),
                state: Mutex::new(st),
                keys_log: Mutex::new(Vec::new()),
                text_log: Mutex::new(Vec::new()),
            };
            t.render();
            t
        }

        fn claude_inline_custom() -> Self {
            let st = Self::base_state("claude_inline");
            let t = Self {
                coordinator: QuestionAnswerCoordinator::default(),
                state: Mutex::new(st),
                keys_log: Mutex::new(Vec::new()),
                text_log: Mutex::new(Vec::new()),
            };
            t.render();
            t
        }

        fn static_screen(status_state: &str, status_kind: Option<&str>, screen: &str) -> Self {
            let mut st = Self::base_state("static");
            st.status_state = status_state.to_string();
            st.status_kind = status_kind.map(String::from);
            st.screen = screen.to_string();
            Self {
                coordinator: QuestionAnswerCoordinator::default(),
                state: Mutex::new(st),
                keys_log: Mutex::new(Vec::new()),
                text_log: Mutex::new(Vec::new()),
            }
        }

        fn render(&self) {
            let mut st = self.state.lock().unwrap();
            if st.kind == "static" {
                return;
            }
            if st.status_state == "blocked" && st.status_kind.as_deref() == Some("permission") {
                st.screen = "Permission required\nDo you want to run this command?\n> 1. Allow once\n  2. Deny".to_string();
                return;
            }
            if st.status_state != "blocked" {
                st.screen = "Worker resumed and is executing...".to_string();
                return;
            }
            if st.in_write_in {
                st.screen = format!(
                    "Question\n────────────────────────────────\n\nQuestion {}/{}: Custom input\n\nWrite-in: _\n\n  enter Submit · esc Back",
                    st.step, st.total_steps
                );
                return;
            }
            if st.in_submit {
                let p0 = if st.cursor == 0 { "❯ " } else { "  " };
                let p1 = if st.cursor == 1 { "❯ " } else { "  " };
                st.screen = format!(
                    "Review your answers\n\nReady to submit your answers?\n\n{p0}1. Submit answers\n{p1}2. Cancel\n\nEnter to select · ↑/↓ to navigate · Esc to cancel"
                );
                return;
            }
            if st.kind == "agy" {
                let opts = match st.step {
                    1 => vec![
                        "(Recommended) Option Alpha",
                        "Option Beta",
                        "Option Gamma",
                        "Option Delta",
                        "Write-in...",
                    ],
                    2 => vec!["(Recommended) Approach One", "Approach Two", "Write-in..."],
                    _ => vec!["Layout X", "Layout Y", "Write-in..."],
                };
                let mut lines = vec![
                    "Question".to_string(),
                    "────────────────────────────────────────".to_string(),
                    String::new(),
                    format!(
                        "Question {}/{}: Choose setting for step {}",
                        st.step, st.total_steps, st.step
                    ),
                    String::new(),
                ];
                for (i, label) in opts.iter().enumerate() {
                    let prefix = if i == st.cursor { "> " } else { "  " };
                    lines.push(format!("{prefix}{}. {label}", i + 1));
                }
                lines.push(String::new());
                lines.push("  ↑/↓ Navigate · → Next · enter Select · esc Skip".to_string());
                lines.push("esc to cancel".to_string());
                st.screen = lines.join("\n");
            } else if st.kind == "claude" {
                let labels = ["Module A", "Module B", "Module C", "Type something."];
                let mut lines = vec![
                    "Which modules should be enabled?".to_string(),
                    String::new(),
                ];
                for (i, label) in labels.iter().enumerate() {
                    let prefix = if i == st.cursor { "❯ " } else { "  " };
                    if i < st.checked.len() {
                        let box_str = if st.checked[i] { "[x]" } else { "[ ]" };
                        lines.push(format!("{prefix}{}. {box_str} {label}", i + 1));
                    } else {
                        lines.push(format!("{prefix}{}. {label}", i + 1));
                    }
                }
                lines.push(String::new());
                lines.push("Space to toggle · Enter to confirm · ↑/↓ to navigate".to_string());
                st.screen = lines.join("\n");
            } else if st.kind == "claude_inline" {
                let labels = ["Option A", "Option B", "Type something."];
                let mut lines = vec!["Which approach?".to_string(), String::new()];
                for (i, label) in labels.iter().enumerate() {
                    let prefix = if i == st.cursor { "❯ " } else { "  " };
                    lines.push(format!("{prefix}{}. {label}", i + 1));
                }
                lines.push(String::new());
                lines.push("Enter to select · ↑/↓ to navigate · Esc to cancel".to_string());
                st.screen = lines.join("\n");
            }
        }
    }

    impl QuestionTransport for MockTransport {
        fn coordinator(&self) -> &QuestionAnswerCoordinator {
            &self.coordinator
        }

        async fn list_terminals(&self) -> Result<HcListPayload, String> {
            let st = self.state.lock().unwrap();
            Ok(HcListPayload {
                terminals: vec![HcTerminal {
                    address: "t99".to_string(),
                    name: Some("worker-test".to_string()),
                    title: None,
                    labels: Default::default(),
                    argv: vec!["agy".to_string()],
                    cwd: "/tmp/test".to_string(),
                    state: "live".to_string(),
                    status: Some(HcStatus {
                        state: st.status_state.clone(),
                        app: Some("antigravity".to_string()),
                        kind: st.status_kind.clone(),
                        msg: Some("Question".to_string()),
                        title: None,
                        progress: None,
                    }),
                    status_ms: None,
                    turn: Some(1),
                    parent: None,
                    keep: None,
                    reported: None,
                    created_ms: 1,
                    finished_ms: None,
                    exit_code: None,
                    reason: None,
                    foreground: None,
                    cols: Some(120),
                    rows: Some(40),
                }],
                machines: Vec::new(),
                hidden_finished: Some(0),
            })
        }

        async fn read_screen(&self, _terminal: &str) -> Result<HcReadResult, String> {
            let st = self.state.lock().unwrap();
            Ok(HcReadResult {
                text: st.screen.clone(),
                complete: true,
                how: "screen".to_string(),
                why: None,
            })
        }

        async fn send_keys(
            &self,
            _terminal: &str,
            keys: Vec<String>,
        ) -> Result<CommandResult, String> {
            self.keys_log.lock().unwrap().push(keys.clone());
            let delay = self.state.lock().unwrap().nav_delay_ms;
            if delay > 0 && keys.iter().any(|k| k == "down" || k == "up") {
                tokio::time::sleep(Duration::from_millis(delay)).await;
            }
            {
                let mut st = self.state.lock().unwrap();
                if st.kind == "agy" {
                    let opt_count = match st.step {
                        1 => 5,
                        _ => 3,
                    };
                    for k in keys {
                        match k.as_str() {
                            "down" => {
                                st.cursor = (st.cursor + 1).min(opt_count - 1);
                                if st.switch_to_permission_after_nav {
                                    st.status_state = "blocked".to_string();
                                    st.status_kind = Some("permission".to_string());
                                }
                            }
                            "up" => st.cursor = st.cursor.saturating_sub(1),
                            "enter" => {
                                if st.stall_on_enter {
                                    continue;
                                }
                                if st.cursor == opt_count - 1 {
                                    if st.switch_to_permission_on_write_in_enter {
                                        st.status_state = "blocked".to_string();
                                        st.status_kind = Some("permission".to_string());
                                    } else {
                                        st.in_write_in = true;
                                    }
                                } else {
                                    let entry = format!("q{}:opt{}", st.step, st.cursor + 1);
                                    st.selected_answers.push(entry);
                                    if st.step < st.total_steps {
                                        st.step += 1;
                                        st.cursor = 0;
                                    } else {
                                        st.status_state = "working".to_string();
                                        st.status_kind = None;
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                } else if st.kind == "claude" {
                    for k in keys {
                        match k.as_str() {
                            "down" => st.cursor = (st.cursor + 1).min(3),
                            "up" => st.cursor = st.cursor.saturating_sub(1),
                            "space" => {
                                let idx = st.cursor;
                                if idx < st.checked.len() {
                                    st.checked[idx] = !st.checked[idx];
                                }
                            }
                            "enter" => {
                                if st.in_submit {
                                    if st.cursor == 0 {
                                        st.in_submit = false;
                                        st.status_state = "working".to_string();
                                        st.status_kind = None;
                                    }
                                } else {
                                    let picked: Vec<String> = st
                                        .checked
                                        .iter()
                                        .enumerate()
                                        .filter(|(_, &on)| on)
                                        .map(|(i, _)| format!("m{}", i + 1))
                                        .collect();
                                    st.selected_answers.push(picked.join("+"));
                                    st.in_submit = true;
                                    st.cursor = 0;
                                }
                            }
                            _ => {}
                        }
                    }
                } else if st.kind == "claude_inline" {
                    for k in keys {
                        match k.as_str() {
                            "down" => st.cursor = (st.cursor + 1).min(2),
                            "up" => st.cursor = st.cursor.saturating_sub(1),
                            _ => {}
                        }
                    }
                }
            }
            self.render();
            Ok(CommandResult {
                code: 0,
                stdout: "{}".to_string(),
                stderr: String::new(),
            })
        }

        async fn send_text(
            &self,
            _terminal: &str,
            text: String,
            force: bool,
        ) -> Result<CommandResult, String> {
            self.text_log.lock().unwrap().push((text.clone(), force));
            {
                let mut st = self.state.lock().unwrap();
                if st.in_write_in {
                    st.in_write_in = false;
                    let entry = format!("q{}:custom:{text}", st.step);
                    st.selected_answers.push(entry);
                    if st.step < st.total_steps {
                        st.step += 1;
                        st.cursor = 0;
                    } else {
                        st.status_state = "working".to_string();
                        st.status_kind = None;
                    }
                } else if st.kind == "claude_inline" && st.cursor == 2 {
                    st.selected_answers.push(format!("inline:{text}"));
                    st.status_state = "working".to_string();
                    st.status_kind = None;
                }
            }
            self.render();
            Ok(CommandResult {
                code: 0,
                stdout: "{}".to_string(),
                stderr: String::new(),
            })
        }

        async fn sleep_ms(&self, _ms: u64) {}
    }

    #[test]
    fn parses_agy_question_screen_accurately() {
        let sample = "\
Question
──────────────────────────────────────────────────────────────────────

Question 1/3: Which architecture should the demo use?

> 1. (Recommended) Full staged pipeline with task ledger
  2. Ledger only
  3. Decoupled collector and platform
  4. Docs only
  5. Write-in...

  ↑/↓ Navigate · → Next · enter Select · esc Skip
esc to cancel
";
        let parsed = parse_question_screen(sample);
        assert_eq!(parsed.step, Some((1, 3)));
        assert_eq!(parsed.options.len(), 5);
        assert_eq!(parsed.cursor_index, Some(0));
        assert!(!parsed.is_multi_select);
        assert!(parsed.has_nav_hint);
        assert!(parsed.has_next_hint);
        assert!(parsed.looks_like_question_menu());
        assert_eq!(parsed.custom_option_index(), Some(4));
        assert!(!parsed.options[4].is_inline_custom);
        assert!(!parsed.is_forbidden_dialog);
    }

    #[tokio::test]
    async fn answers_agy_three_question_wizard_including_write_in_custom_answer() {
        let transport = MockTransport::agy_multi_question();
        let res = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![
                    QuestionAnswerItem {
                        question_index: Some(0),
                        question_text: Some("Step 1".to_string()),
                        option_indices: vec![0],
                        option_labels: vec!["(Recommended) Option Alpha".to_string()],
                        custom_text: None,
                        multi_select: false,
                    },
                    QuestionAnswerItem {
                        question_index: Some(1),
                        question_text: Some("Step 2".to_string()),
                        option_indices: vec![],
                        option_labels: vec![],
                        custom_text: Some("Custom plan\nwith newline".to_string()),
                        multi_select: false,
                    },
                    QuestionAnswerItem {
                        question_index: Some(2),
                        question_text: Some("Step 3".to_string()),
                        option_indices: vec![1],
                        option_labels: vec!["Layout Y".to_string()],
                        custom_text: None,
                        multi_select: false,
                    },
                ],
                fallback_text: None,
            },
        )
        .await
        .expect("should answer all 3 steps");

        assert!(res.ok);
        assert_eq!(res.mode, "question_menu");
        assert_eq!(res.answered_steps, 3);
        assert!(!res.menu_still_open);

        let st = transport.state.lock().unwrap();
        assert_eq!(st.status_state, "working");
        assert_eq!(
            st.selected_answers,
            vec![
                "q1:opt1".to_string(),
                "q2:custom:Custom plan with newline".to_string(),
                "q3:opt2".to_string(),
            ]
        );
        let texts = transport.text_log.lock().unwrap();
        assert_eq!(
            texts.as_slice(),
            &[("Custom plan with newline".to_string(), true)]
        );
    }

    #[tokio::test]
    async fn answers_claude_multiselect_and_unchecks_prechecked_unwanted_options() {
        // Module A (index 0) is PRE-CHECKED on screen; user wants ONLY Module B (index 1).
        let transport = MockTransport::claude_multiselect_with_submit(vec![true, false, false]);
        let res = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(0),
                    question_text: None,
                    option_indices: vec![1],
                    option_labels: vec!["Module B".to_string()],
                    custom_text: None,
                    multi_select: true,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect("should uncheck A, check B, and confirm submit");

        assert!(res.ok);
        assert_eq!(res.mode, "question_menu");
        assert!(!res.menu_still_open);
        let st = transport.state.lock().unwrap();
        assert_eq!(st.status_state, "working");
        assert_eq!(st.selected_answers, vec!["m2".to_string()]);
        assert!(transport.text_log.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn refuses_permission_or_trust_dialogs_without_sending_any_input() {
        let perm = MockTransport::static_screen(
            "blocked",
            Some("permission"),
            "Permission required\nDo you want to run this command?\n> 1. Allow once\n  2. Deny",
        );
        let err = answer_question_with_transport(
            &perm,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(0),
                    question_text: None,
                    option_indices: vec![0],
                    option_labels: vec!["Option A".to_string()],
                    custom_text: None,
                    multi_select: false,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect_err("must refuse permission dialog");
        assert!(err.contains("non-question dialog"));
        assert!(perm.keys_log.lock().unwrap().is_empty());
        assert!(perm.text_log.lock().unwrap().is_empty());

        let unknown_trust = MockTransport::static_screen(
            "blocked",
            None,
            "Workspace Trust Required\nDo you trust this workspace?\n> 1. Trust this workspace\n  2. Cancel",
        );
        let trust_err = answer_question_with_transport(
            &unknown_trust,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(0),
                    question_text: None,
                    option_indices: vec![0],
                    option_labels: vec!["Option A".to_string()],
                    custom_text: None,
                    multi_select: false,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect_err("must refuse workspace trust dialog");
        assert!(trust_err.contains("refusing to answer"));
        assert!(unknown_trust.keys_log.lock().unwrap().is_empty());
        assert!(unknown_trust.text_log.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn aborts_before_enter_when_permission_dialog_appears_after_navigation() {
        let transport = MockTransport::agy_multi_question();
        transport.state.lock().unwrap().switch_to_permission_after_nav = true;

        let err = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(0),
                    question_text: None,
                    option_indices: vec![1],
                    option_labels: vec!["Option Beta".to_string()],
                    custom_text: None,
                    multi_select: false,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect_err("must abort before pressing Enter into permission dialog");

        assert!(err.contains("non-question dialog"));
        // Only `down` was sent before the swap; `enter` was NEVER sent!
        let keys = transport.keys_log.lock().unwrap();
        assert_eq!(*keys, vec![vec!["down".to_string()]]);
        assert!(transport.text_log.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn aborts_before_write_in_force_send_when_permission_dialog_replaces_write_in() {
        let transport = MockTransport::agy_multi_question();
        transport
            .state
            .lock()
            .unwrap()
            .switch_to_permission_on_write_in_enter = true;

        let err = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(0),
                    question_text: None,
                    option_indices: vec![],
                    option_labels: vec![],
                    custom_text: Some("My custom answer".to_string()),
                    multi_select: false,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect_err("must abort before force-sending text into permission dialog");

        assert!(err.contains("non-question dialog") || err.contains("refusing to answer"));
        assert!(
            transport.text_log.lock().unwrap().is_empty(),
            "must never call send_text(--force) into a permission dialog"
        );
    }

    #[tokio::test]
    async fn refuses_stale_question_card_when_option_label_does_not_match_live_menu() {
        let transport = MockTransport::static_screen(
            "blocked",
            Some("question"),
            "Question\n────────\nQuestion 1/1: New question\n> 1. Different A\n  2. Different B\n  3. Write-in...\n  ↑/↓ Navigate · enter Select · esc Skip",
        );

        let err = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(0),
                    question_text: Some("Old question".to_string()),
                    option_indices: vec![1],
                    option_labels: vec!["Old Safe Option".to_string()],
                    custom_text: None,
                    multi_select: false,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect_err("stale option label must be rejected instead of falling back to index");

        assert!(err.contains("does not match live question menu"));
        assert!(transport.keys_log.lock().unwrap().is_empty());
        assert!(transport.text_log.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn aborts_multi_question_batch_when_step_one_stalls_without_advancing() {
        let transport = MockTransport::agy_multi_question();
        transport.state.lock().unwrap().stall_on_enter = true;

        let err = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![
                    QuestionAnswerItem {
                        question_index: Some(0),
                        question_text: None,
                        option_indices: vec![0],
                        option_labels: vec!["(Recommended) Option Alpha".to_string()],
                        custom_text: None,
                        multi_select: false,
                    },
                    QuestionAnswerItem {
                        question_index: Some(1),
                        question_text: None,
                        option_indices: vec![1],
                        option_labels: vec!["Approach Two".to_string()],
                        custom_text: None,
                        multi_select: false,
                    },
                ],
                fallback_text: None,
            },
        )
        .await
        .expect_err("stalled step 1 must abort instead of sending step 2 to step 1");

        assert!(err.contains("did not advance"));
        // Step 2's `down` + `enter` was never sent!
        let keys = transport.keys_log.lock().unwrap();
        assert!(!keys.iter().any(|k| k.contains(&"down".to_string())));
    }

    #[tokio::test]
    async fn serializes_concurrent_answers_to_same_terminal_so_only_option_b_is_submitted_once() {
        let transport = Arc::new(MockTransport::agy_multi_question());
        {
            let mut st = transport.state.lock().unwrap();
            st.total_steps = 1;
            st.nav_delay_ms = 35;
        }
        transport.render();

        let make_req = || HcAnswerQuestionRequest {
            terminal: "t99".to_string(),
            machine: None,
            answers: vec![QuestionAnswerItem {
                question_index: Some(0),
                question_text: None,
                option_indices: vec![1],
                option_labels: vec!["Option Beta".to_string()],
                custom_text: None,
                multi_select: false,
            }],
            fallback_text: Some("Option Beta".to_string()),
        };

        let t1 = transport.clone();
        let t2 = transport.clone();
        let (r1, r2) = tokio::join!(
            answer_question_with_transport(t1.as_ref(), make_req()),
            answer_question_with_transport(t2.as_ref(), make_req()),
        );

        let ok_count = [r1.is_ok(), r2.is_ok()].into_iter().filter(|&b| b).count();
        let err_count = [r1.is_err(), r2.is_err()].into_iter().filter(|&b| b).count();
        assert_eq!(ok_count, 1, "exactly one concurrent caller should succeed");
        assert_eq!(err_count, 1, "second concurrent caller must be refused");

        // Must have submitted Option Beta (opt2), NEVER Option Gamma (opt3), and zero plain sends!
        let st = transport.state.lock().unwrap();
        assert_eq!(st.selected_answers, vec!["q1:opt2".to_string()]);
        assert!(transport.text_log.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn falls_back_to_plain_send_without_force_when_terminal_is_idle() {
        let idle = MockTransport::static_screen("idle", None, "> Ready for input");
        let res = answer_question_with_transport(
            &idle,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(0),
                    question_text: None,
                    option_indices: vec![0],
                    option_labels: vec!["Option Alpha".to_string()],
                    custom_text: None,
                    multi_select: false,
                }],
                fallback_text: Some("Option Alpha".to_string()),
            },
        )
        .await
        .expect("idle terminal should use plain send");

        assert!(res.ok);
        assert_eq!(res.mode, "plain_send");
        assert!(idle.keys_log.lock().unwrap().is_empty());
        assert_eq!(
            idle.text_log.lock().unwrap().as_slice(),
            &[("Option Alpha".to_string(), false)]
        );
    }

    #[test]
    fn sanitizes_control_chars_and_newlines_from_custom_text() {
        assert_eq!(
            sanitize_custom_answer_text("  line 1\r\nline 2\x1b[A\x03\tline 3  "),
            "line 1 line 2 line 3"
        );
    }

    #[tokio::test]
    async fn reports_next_step_on_incremental_single_answer_and_skips_already_answered_steps() {
        let transport = MockTransport::agy_multi_question();
        let first = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(0),
                    question_text: None,
                    option_indices: vec![2],
                    option_labels: vec!["Option Gamma".to_string()],
                    custom_text: None,
                    multi_select: false,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect("should answer step 1");

        assert!(first.ok);
        assert_eq!(first.answered_steps, 1);
        assert!(first.menu_still_open);
        assert_eq!(first.next_step, Some(2));
        assert_eq!(first.total_steps, Some(3));

        let rest = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![
                    QuestionAnswerItem {
                        question_index: Some(0),
                        question_text: None,
                        option_indices: vec![0],
                        option_labels: vec!["(Recommended) Option Alpha".to_string()],
                        custom_text: None,
                        multi_select: false,
                    },
                    QuestionAnswerItem {
                        question_index: Some(1),
                        question_text: None,
                        option_indices: vec![1],
                        option_labels: vec!["Approach Two".to_string()],
                        custom_text: None,
                        multi_select: false,
                    },
                    QuestionAnswerItem {
                        question_index: Some(2),
                        question_text: None,
                        option_indices: vec![0],
                        option_labels: vec!["Layout X".to_string()],
                        custom_text: None,
                        multi_select: false,
                    },
                ],
                fallback_text: None,
            },
        )
        .await
        .expect("should finish Q2 and Q3");

        assert!(rest.ok);
        assert_eq!(rest.answered_steps, 2);
        assert!(!rest.menu_still_open);
        let st = transport.state.lock().unwrap();
        assert_eq!(
            st.selected_answers,
            vec![
                "q1:opt3".to_string(),
                "q2:opt2".to_string(),
                "q3:opt1".to_string()
            ]
        );
    }

    #[tokio::test]
    async fn answers_claude_inline_type_something_directly_without_extra_enter() {
        let transport = MockTransport::claude_inline_custom();
        let res = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(0),
                    question_text: None,
                    option_indices: vec![],
                    option_labels: vec![],
                    custom_text: Some("Use hybrid mode".to_string()),
                    multi_select: false,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect("should answer inline custom option");

        assert!(res.ok);
        assert!(!res.menu_still_open);
        assert_eq!(
            *transport.keys_log.lock().unwrap(),
            vec![vec!["down".to_string(), "down".to_string()]]
        );
        assert_eq!(
            *transport.text_log.lock().unwrap(),
            vec![("Use hybrid mode".to_string(), true)]
        );
    }

    #[test]
    fn parses_wrapped_multiline_agy_question_screen_and_extracts_pending_question() {
        let wrapped_screen = "\
Question 1/1: Synthetic package profile check. Local runtime v2.1 is ready
with 64GB memory and 200GB free disk. Choose which synthetic build variant
to install via the local tool:

> 1. (Recommended) acme/synth-
alpha (approx 12 GB, full toolkit)
  2. acme/synth-beta (approx
14 GB, extra diagnostics)
  3. acme/synth-gamma
(approx 9 GB, compact quantized)
  4. acme/synth-delta (approx 11 GB,
minimal runtime)
  5. Write-in...

  ↑/↓ Navigate · enter Select · esc Skip
esc to cancel
auto · SynthModel · medium
";
        let parsed = parse_question_screen(wrapped_screen);
        assert_eq!(parsed.step, Some((1, 1)));
        assert_eq!(parsed.question_header, "Question 1/1");
        assert!(parsed
            .question_text
            .contains("Synthetic package profile check."));
        assert!(parsed
            .question_text
            .contains("Choose which synthetic build variant to install via the local tool:"));
        assert_eq!(parsed.options.len(), 5);
        assert_eq!(
            parsed.options[0].label,
            "(Recommended) acme/synth-alpha (approx 12 GB, full toolkit)"
        );
        assert_eq!(
            parsed.options[1].label,
            "acme/synth-beta (approx 14 GB, extra diagnostics)"
        );
        assert_eq!(
            parsed.options[2].label,
            "acme/synth-gamma (approx 9 GB, compact quantized)"
        );
        assert_eq!(
            parsed.options[3].label,
            "acme/synth-delta (approx 11 GB, minimal runtime)"
        );
        assert!(parsed.options[4].is_custom);
        assert!(!parsed.is_forbidden_dialog);
        assert!(parsed.looks_like_question_menu());

        // Matching cleaned card label against wrapped live screen must succeed cleanly.
        let resolved = resolve_single_option_index(
            &parsed,
            Some(0),
            Some("acme/synth-alpha (approx 12 GB, full toolkit)"),
        );
        assert_eq!(resolved, Some(0));

        let pq = extract_screen_pending_question(wrapped_screen, Some("antigravity"))
            .expect("should extract structured screen pending_question");
        assert_eq!(pq["tool"], "ask_question");
        assert_eq!(pq["source"], "screen");
        let q0 = &pq["input"]["questions"][0];
        assert_eq!(q0["header"], "Question 1/1");
        assert!(q0["question"]
            .as_str()
            .unwrap()
            .contains("Synthetic package profile check."));
        assert_eq!(q0["multiSelect"], false);
        let opts = q0["options"].as_array().unwrap();
        assert_eq!(opts.len(), 4, "Write-in must not appear as a regular option");
        assert_eq!(opts[0]["label"], "acme/synth-alpha (approx 12 GB, full toolkit)");
        assert_eq!(opts[0]["recommended"], true);
        assert_eq!(opts[1]["label"], "acme/synth-beta (approx 14 GB, extra diagnostics)");
        assert!(opts[1].get("recommended").is_none());
    }

    #[test]
    fn extract_screen_pending_question_rejects_permission_trust_and_write_in_screens() {
        let perm = "Permission required\nDo you want to run this command?\n> 1. Allow once\n  2. Deny\n  ↑/↓ Navigate · enter Select";
        assert!(extract_screen_pending_question(perm, Some("claude")).is_none());

        let trust = "Workspace Trust\nDo you trust this folder?\n> 1. Yes, trust this folder\n  2. No\n  Enter to select";
        assert!(extract_screen_pending_question(trust, Some("codex")).is_none());

        let write_in = "Question 1/1: Custom input\n\nWrite-in: _\n\n  enter Submit · esc Back";
        assert!(extract_screen_pending_question(write_in, Some("agy")).is_none());
    }

    #[test]
    fn extract_screen_pending_question_preserves_claude_multiselect_and_descriptions() {
        let claude_screen = "\
Select synthetic features to enable:

❯ 1. [ ] Telemetry
     Collect local latency metrics
  2. [x] Caching
     Store compiled results on disk
  3. Type something.

Space to toggle · Enter to confirm · ↑/↓ to navigate
";
        let pq = extract_screen_pending_question(claude_screen, Some("claude"))
            .expect("should extract claude multi-select question");
        assert_eq!(pq["tool"], "AskUserQuestion");
        let q0 = &pq["input"]["questions"][0];
        assert_eq!(q0["multiSelect"], true);
        let opts = q0["options"].as_array().unwrap();
        assert_eq!(opts.len(), 2);
        assert_eq!(opts[0]["label"], "Telemetry");
        assert_eq!(opts[0]["description"], "Collect local latency metrics");
        assert_eq!(opts[1]["label"], "Caching");
        assert_eq!(opts[1]["description"], "Store compiled results on disk");
    }

    #[test]
    fn extract_screen_pending_question_normalizes_app_hint_with_command_flags() {
        let screen = "\
Question 1/1:
Choose target?
❯ 1. target-a (Recommended)
  2. target-b
Enter to confirm";
        let agy_pq = extract_screen_pending_question(
            screen,
            Some("agy --flag --model claude-synthetic"),
        )
        .expect("agy command with flags should still extract question");
        assert_eq!(agy_pq["tool"], "ask_question");

        let claude_pq = extract_screen_pending_question(
            screen,
            Some("/usr/local/bin/claude --flag --model synthetic-a"),
        )
        .expect("claude path with flags should extract question");
        assert_eq!(claude_pq["tool"], "AskUserQuestion");

        let codex_pq = extract_screen_pending_question(
            screen,
            Some("codex --flag --model synthetic-b"),
        )
        .expect("codex command with flags should extract question");
        assert_eq!(codex_pq["tool"], "request_user_input");
    }

    #[tokio::test]
    async fn sequential_screen_extracted_multi_question_steps_1_to_3_answer_cleanly() {
        let transport = MockTransport::agy_multi_question();

        // Step 1/3: extract from live screen -> questionIndex 0, step 1, totalSteps 3
        let s1 = transport.read_screen("t99").await.unwrap().text;
        let pq1 = extract_screen_pending_question(&s1, Some("agy"))
            .expect("should extract Question 1/3");
        let q1 = &pq1["input"]["questions"][0];
        assert_eq!(q1["header"], "Question 1/3");
        assert_eq!(q1["questionIndex"], 0);
        assert_eq!(q1["step"], 1);
        assert_eq!(q1["totalSteps"], 3);

        let r1 = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(0),
                    question_text: q1["question"].as_str().map(str::to_string),
                    option_indices: vec![0],
                    option_labels: vec![q1["options"][0]["label"].as_str().unwrap().to_string()],
                    custom_text: None,
                    multi_select: false,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect("step 1/3 should succeed");
        assert!(r1.ok);
        assert_eq!(r1.answered_steps, 1);
        assert!(r1.menu_still_open);
        assert_eq!(r1.next_step, Some(2));
        assert_eq!(r1.total_steps, Some(3));

        // Step 2/3: extract from updated live screen -> questionIndex 1, step 2, totalSteps 3
        let s2 = transport.read_screen("t99").await.unwrap().text;
        let pq2 = extract_screen_pending_question(&s2, Some("agy"))
            .expect("should extract Question 2/3");
        let q2 = &pq2["input"]["questions"][0];
        assert_eq!(q2["header"], "Question 2/3");
        assert_eq!(q2["questionIndex"], 1);
        assert_eq!(q2["step"], 2);
        assert_eq!(q2["totalSteps"], 3);

        let r2 = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(1),
                    question_text: q2["question"].as_str().map(str::to_string),
                    option_indices: vec![1],
                    option_labels: vec![q2["options"][1]["label"].as_str().unwrap().to_string()],
                    custom_text: None,
                    multi_select: false,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect("step 2/3 should succeed");
        assert!(r2.ok);
        assert_eq!(r2.answered_steps, 1);
        assert!(r2.menu_still_open);
        assert_eq!(r2.next_step, Some(3));
        assert_eq!(r2.total_steps, Some(3));

        // Step 3/3: answer with custom write-in text using questionIndex 2 -> menu closes
        let s3 = transport.read_screen("t99").await.unwrap().text;
        let pq3 = extract_screen_pending_question(&s3, Some("agy"))
            .expect("should extract Question 3/3");
        let q3 = &pq3["input"]["questions"][0];
        assert_eq!(q3["header"], "Question 3/3");
        assert_eq!(q3["questionIndex"], 2);
        assert_eq!(q3["step"], 3);
        assert_eq!(q3["totalSteps"], 3);

        let r3 = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(2),
                    question_text: q3["question"].as_str().map(str::to_string),
                    option_indices: vec![],
                    option_labels: vec![],
                    custom_text: Some("Custom layout Z".to_string()),
                    multi_select: false,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect("step 3/3 custom write-in should succeed");
        assert!(r3.ok);
        assert_eq!(r3.answered_steps, 1);
        assert!(!r3.menu_still_open);
        assert_eq!(r3.next_step, None);

        let st = transport.state.lock().unwrap();
        assert_eq!(
            st.selected_answers,
            vec![
                "q1:opt1".to_string(),
                "q2:opt2".to_string(),
                "q3:custom:Custom layout Z".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn refuses_stale_step_1_silently_and_accepts_legacy_step_2_with_matching_text() {
        let transport = MockTransport::agy_multi_question();

        // Advance to Question 2/3
        let r1 = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(0),
                    question_text: Some("Choose setting for step 1".to_string()),
                    option_indices: vec![0],
                    option_labels: vec!["Option Alpha".to_string()],
                    custom_text: None,
                    multi_select: false,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect("step 1 should succeed");
        assert!(r1.menu_still_open);
        assert_eq!(r1.next_step, Some(2));

        // Stale step 1 click while terminal is on Question 2/3 MUST return Err (never silent ok with 0 steps)
        let stale_err = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(0),
                    question_text: Some("Choose setting for step 1".to_string()),
                    option_indices: vec![0],
                    option_labels: vec!["Option Alpha".to_string()],
                    custom_text: None,
                    multi_select: false,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect_err("stale step 1 click must error instead of silently returning ok=true");
        assert!(stale_err.contains("2/3"));

        // Legacy client sending question_index: Some(0) with matching step 2 question_text MUST still work
        let legacy_ok = answer_question_with_transport(
            &transport,
            HcAnswerQuestionRequest {
                terminal: "t99".to_string(),
                machine: None,
                answers: vec![QuestionAnswerItem {
                    question_index: Some(0),
                    question_text: Some("Choose setting for step 2".to_string()),
                    option_indices: vec![1],
                    option_labels: vec!["Approach Two".to_string()],
                    custom_text: None,
                    multi_select: false,
                }],
                fallback_text: None,
            },
        )
        .await
        .expect("legacy client with matching live question text should advance step 2/3");
        assert!(legacy_ok.ok);
        assert_eq!(legacy_ok.answered_steps, 1);
        assert!(legacy_ok.menu_still_open);
        assert_eq!(legacy_ok.next_step, Some(3));
    }
}
