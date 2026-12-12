//! First-run setup helpers.
//!
//! * `discover_agent_projects`: read-only list of the folders the user recently worked in with
//!   Claude Code, Codex or Antigravity, taken from each agent's own records (never a disk scan).
//!   Only paths and times are read; conversation text is never returned or kept.
//! * `probe_agent_cli`: a non-interactive "is the CLI installed and signed in" check per agent,
//!   merged into `pm_setup_status`.
//! * `onboarding_prepare_folder`: inspect a folder the user picked, `git init` it when empty.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;

use crate::host_core::HostCore;
use crate::shell_env::{expand_tilde, find_executable_in_path, ResolvedEnv};
use crate::AppState;

/// Agents whose records can be read, in display order.
pub const DISCOVERY_SOURCES: [&str; 3] = ["claude", "codex", "agy"];
/// A source that takes longer than this is skipped with a warning.
const SOURCE_TIMEOUT: Duration = Duration::from_millis(1500);
/// Most candidates returned (the UI shows 20 and folds the rest).
const MAX_PROJECTS: usize = 200;
/// Codex keeps one folder per day; only the most recent ones are read.
const CODEX_RECENT_DAYS: usize = 30;
const CODEX_MAX_FILES: usize = 400;
const CLAUDE_MAX_PROJECT_DIRS: usize = 300;
/// The first JSONL line of a Codex rollout carries its base instructions (tens of KB).
const FIRST_LINE_LIMIT: u64 = 1024 * 1024;
const CLAUDE_HEAD_LINES: usize = 40;
const CLAUDE_HEAD_BYTES: u64 = 512 * 1024;
/// Antigravity's history grows forever: read only its tail.
const AGY_HISTORY_TAIL: u64 = 512 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredProject {
    pub path: String,
    pub name: String,
    pub sources: Vec<String>,
    /// Milliseconds since the epoch; `None` when a source only lists the folder (trusted folders).
    pub last_active_at: Option<i64>,
    pub branch: Option<String>,
    pub git: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SourceWarning {
    pub source: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverResult {
    pub projects: Vec<DiscoveredProject>,
    pub warnings: Vec<SourceWarning>,
}

/// One folder seen in one agent's records.
#[derive(Debug, Clone, PartialEq)]
pub struct Hit {
    pub path: PathBuf,
    pub at_ms: Option<i64>,
}

/// Where each agent keeps its records. Overridable for tests.
#[derive(Debug, Clone)]
pub struct AgentHomes {
    pub home: PathBuf,
    pub claude: PathBuf,
    pub codex: PathBuf,
    pub gemini: PathBuf,
    /// Antigravity desktop (VS Code family) user data, macOS only.
    pub antigravity_app: Option<PathBuf>,
}

impl AgentHomes {
    pub fn from_env(env: &ResolvedEnv) -> Self {
        let home = env.home_dir.clone();
        let from_var = |var: &str, default: &str| {
            std::env::var(var)
                .ok()
                .filter(|v| !v.trim().is_empty())
                .map(|v| expand_tilde(v.trim(), &home))
                .unwrap_or_else(|| home.join(default))
        };
        let antigravity_app = if cfg!(target_os = "macos") {
            Some(home.join("Library/Application Support/Antigravity"))
        } else if cfg!(target_os = "linux") {
            Some(home.join(".config/Antigravity"))
        } else {
            std::env::var("APPDATA")
                .ok()
                .map(|d| PathBuf::from(d).join("Antigravity"))
        };
        Self {
            claude: from_var("CLAUDE_CONFIG_DIR", ".claude"),
            codex: from_var("CODEX_HOME", ".codex"),
            gemini: home.join(".gemini"),
            antigravity_app,
            home,
        }
    }
}

fn mtime_ms(meta: &fs::Metadata) -> Option<i64> {
    meta.modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

fn path_mtime_ms(path: &Path) -> Option<i64> {
    fs::metadata(path).ok().as_ref().and_then(mtime_ms)
}

/// Read one line, at most `limit` bytes; a longer line comes back cut (and will not parse).
fn read_bounded_line(reader: &mut impl BufRead, limit: u64) -> Option<String> {
    let mut buf = Vec::new();
    let n = reader.take(limit).read_until(b'\n', &mut buf).ok()?;
    if n == 0 {
        return None;
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn sorted_dir_entries_desc(dir: &Path) -> Vec<PathBuf> {
    let mut items: Vec<PathBuf> = fs::read_dir(dir)
        .map(|rd| rd.filter_map(|e| e.ok().map(|e| e.path())).collect())
        .unwrap_or_default();
    items.sort();
    items.reverse();
    items
}

// ---------------------------------------------------------------------------
// Claude Code: <claude>/projects/<lossy-encoded cwd>/*.jsonl, each line may carry "cwd".
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct ClaudeLine {
    cwd: Option<String>,
}

fn claude_cwd_from_file(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file.take(CLAUDE_HEAD_BYTES));
    for _ in 0..CLAUDE_HEAD_LINES {
        let line = read_bounded_line(&mut reader, CLAUDE_HEAD_BYTES)?;
        if !line.contains("\"cwd\"") {
            continue;
        }
        if let Ok(parsed) = serde_json::from_str::<ClaudeLine>(line.trim()) {
            if let Some(cwd) = parsed.cwd.filter(|c| !c.trim().is_empty()) {
                return Some(cwd);
            }
        }
    }
    None
}

pub fn read_claude(claude_home: &Path) -> Result<Vec<Hit>, String> {
    let root = claude_home.join("projects");
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    let mut dirs: Vec<(PathBuf, i64)> = fs::read_dir(&root)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| {
            let at = e.metadata().ok().as_ref().and_then(mtime_ms).unwrap_or(0);
            (e.path(), at)
        })
        .collect();
    dirs.sort_by(|a, b| b.1.cmp(&a.1));
    dirs.truncate(CLAUDE_MAX_PROJECT_DIRS);

    let mut hits = Vec::new();
    for (dir, _) in dirs {
        // The directory name is a lossy encoding of the path: take the real one from the newest log.
        let mut logs: Vec<(PathBuf, i64)> = fs::read_dir(&dir)
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .filter(|e| e.path().extension().map(|x| x == "jsonl").unwrap_or(false))
                    .map(|e| {
                        let at = e.metadata().ok().as_ref().and_then(mtime_ms).unwrap_or(0);
                        (e.path(), at)
                    })
                    .collect()
            })
            .unwrap_or_default();
        if logs.is_empty() {
            continue;
        }
        logs.sort_by(|a, b| b.1.cmp(&a.1));
        let newest = logs[0].1;
        if let Some(cwd) = logs
            .iter()
            .take(3)
            .find_map(|(p, _)| claude_cwd_from_file(p))
        {
            hits.push(Hit {
                path: PathBuf::from(cwd),
                at_ms: Some(newest),
            });
        }
    }
    Ok(hits)
}

// ---------------------------------------------------------------------------
// Codex: <codex>/sessions/YYYY/MM/DD/rollout-*.jsonl, first line `session_meta` with payload.cwd.
// Older days are compressed (.jsonl.zst) and skipped. config.toml [projects."<path>"] adds
// folders the user trusted, without a time.
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct CodexMetaPayload {
    cwd: Option<String>,
}

#[derive(Deserialize)]
struct CodexFirstLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    payload: Option<CodexMetaPayload>,
}

fn codex_recent_day_dirs(sessions: &Path) -> Vec<PathBuf> {
    let mut days = Vec::new();
    for year in sorted_dir_entries_desc(sessions) {
        for month in sorted_dir_entries_desc(&year) {
            for day in sorted_dir_entries_desc(&month) {
                if day.is_dir() {
                    days.push(day);
                    if days.len() >= CODEX_RECENT_DAYS {
                        return days;
                    }
                }
            }
        }
    }
    days
}

pub fn codex_trusted_projects(config_toml: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for line in config_toml.lines() {
        let line = line.trim();
        let Some(rest) = line.strip_prefix("[projects.") else {
            continue;
        };
        let Some(inner) = rest.strip_suffix(']') else {
            continue;
        };
        let inner = inner.trim();
        let unquoted = inner
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .map(|s| s.replace("\\\\", "\\").replace("\\\"", "\""))
            .or_else(|| {
                inner
                    .strip_prefix('\'')
                    .and_then(|s| s.strip_suffix('\''))
                    .map(String::from)
            });
        if let Some(path) = unquoted.filter(|p| !p.is_empty()) {
            out.push(PathBuf::from(path));
        }
    }
    out
}

pub fn read_codex(codex_home: &Path) -> Result<Vec<Hit>, String> {
    let mut hits = Vec::new();
    let mut files_read = 0usize;
    'days: for day in codex_recent_day_dirs(&codex_home.join("sessions")) {
        for file in sorted_dir_entries_desc(&day) {
            let name = file.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if !(name.starts_with("rollout-") && name.ends_with(".jsonl")) {
                continue;
            }
            files_read += 1;
            if files_read > CODEX_MAX_FILES {
                break 'days;
            }
            let Ok(handle) = File::open(&file) else {
                continue;
            };
            let mut reader = BufReader::new(handle);
            let Some(line) = read_bounded_line(&mut reader, FIRST_LINE_LIMIT) else {
                continue;
            };
            let Ok(first) = serde_json::from_str::<CodexFirstLine>(line.trim()) else {
                continue;
            };
            if first.kind.as_deref() != Some("session_meta") {
                continue;
            }
            if let Some(cwd) = first
                .payload
                .and_then(|p| p.cwd)
                .filter(|c| !c.trim().is_empty())
            {
                hits.push(Hit {
                    path: PathBuf::from(cwd),
                    at_ms: path_mtime_ms(&file),
                });
            }
        }
    }
    if let Ok(text) = fs::read_to_string(codex_home.join("config.toml")) {
        hits.extend(
            codex_trusted_projects(&text)
                .into_iter()
                .map(|path| Hit { path, at_ms: None }),
        );
    }
    Ok(hits)
}

// ---------------------------------------------------------------------------
// Antigravity:
//  * CLI: ~/.gemini/antigravity-cli/history.jsonl lines {workspace, timestamp(ms), ...}
//  * ~/.gemini/projects.json {"projects": {"<path>": "<id>"}}; time from ~/.gemini/{history,tmp}/<id>
//  * ~/.gemini/trustedFolders.json {"<path>": "TRUST_FOLDER", ...}
//  * desktop app: <user data>/User/workspaceStorage/*/workspace.json {"folder": "file:///..."}
// These formats are not a public contract; each part fails soft.
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct AgyHistoryLine {
    workspace: Option<String>,
    timestamp: Option<f64>,
}

fn read_tail(path: &Path, max: u64) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(max);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    file.take(max).read_to_end(&mut buf).ok()?;
    let mut text = String::from_utf8_lossy(&buf).into_owned();
    if start > 0 {
        // Drop the partial first line.
        text = text
            .split_once('\n')
            .map(|(_, rest)| rest.to_string())
            .unwrap_or_default();
    }
    Some(text)
}

pub fn percent_decode_file_uri(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let bytes = rest.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    let mut decoded = String::from_utf8(out).ok()?;
    // file:///C:/x on Windows
    if cfg!(windows)
        && decoded.len() > 2
        && decoded.as_bytes()[0] == b'/'
        && decoded.as_bytes()[2] == b':'
    {
        decoded.remove(0);
    }
    Some(PathBuf::from(decoded))
}

pub fn read_agy(gemini: &Path, antigravity_app: Option<&Path>) -> Result<Vec<Hit>, String> {
    let mut hits = Vec::new();
    for history in ["antigravity-cli/history.jsonl", "antigravity/history.jsonl"] {
        if let Some(text) = read_tail(&gemini.join(history), AGY_HISTORY_TAIL) {
            for line in text.lines() {
                let Ok(parsed) = serde_json::from_str::<AgyHistoryLine>(line.trim()) else {
                    continue;
                };
                if let Some(ws) = parsed.workspace.filter(|w| !w.trim().is_empty()) {
                    hits.push(Hit {
                        path: PathBuf::from(ws),
                        at_ms: parsed.timestamp.map(|t| t as i64),
                    });
                }
            }
        }
    }
    if let Ok(text) = fs::read_to_string(gemini.join("projects.json")) {
        if let Ok(Value::Object(root)) = serde_json::from_str::<Value>(&text) {
            if let Some(Value::Object(projects)) = root.get("projects") {
                for (path, id) in projects {
                    let at = id.as_str().and_then(|id| {
                        ["history", "tmp"]
                            .iter()
                            .filter_map(|d| path_mtime_ms(&gemini.join(d).join(id)))
                            .max()
                    });
                    hits.push(Hit {
                        path: PathBuf::from(path),
                        at_ms: at,
                    });
                }
            }
        }
    }
    if let Ok(text) = fs::read_to_string(gemini.join("trustedFolders.json")) {
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&text) {
            for (path, trust) in map {
                if trust
                    .as_str()
                    .map(|t| t.starts_with("TRUST"))
                    .unwrap_or(false)
                {
                    hits.push(Hit {
                        path: PathBuf::from(path),
                        at_ms: None,
                    });
                }
            }
        }
    }
    if let Some(app) = antigravity_app {
        let storage = app.join("User/workspaceStorage");
        if let Ok(rd) = fs::read_dir(&storage) {
            for entry in rd.filter_map(|e| e.ok()).take(500) {
                let ws = entry.path().join("workspace.json");
                let Ok(text) = fs::read_to_string(&ws) else {
                    continue;
                };
                let Ok(value) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                if let Some(path) = value
                    .get("folder")
                    .and_then(|f| f.as_str())
                    .and_then(percent_decode_file_uri)
                {
                    hits.push(Hit {
                        path,
                        at_ms: path_mtime_ms(&entry.path()),
                    });
                }
            }
        }
    }
    Ok(hits)
}

// ---------------------------------------------------------------------------
// Validation, de-duplication and ordering.
// ---------------------------------------------------------------------------

pub struct Filter {
    home: PathBuf,
    /// Canonical prefixes never offered: temp dirs, agent homes, dudu's own folders.
    blocked_prefixes: Vec<PathBuf>,
    /// Canonical roots of projects already in dudu.
    existing: Vec<PathBuf>,
}

fn canonical(path: &Path) -> Option<PathBuf> {
    dunce_canonicalize(path)
}

/// `fs::canonicalize`, without Windows' `\\?\` prefix.
fn dunce_canonicalize(path: &Path) -> Option<PathBuf> {
    let canon = fs::canonicalize(path).ok()?;
    #[cfg(windows)]
    {
        let s = canon.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if !rest.starts_with("UNC\\") {
                return Some(PathBuf::from(rest.to_string()));
            }
        }
    }
    Some(canon)
}

/// Key for de-duplication: macOS and Windows volumes are case-insensitive by default.
fn dedupe_key(path: &Path) -> String {
    let s = path.to_string_lossy().into_owned();
    if cfg!(any(target_os = "macos", windows)) {
        s.to_lowercase()
    } else {
        s
    }
}

fn starts_with_ci(path: &Path, prefix: &Path) -> bool {
    dedupe_key(path) == dedupe_key(prefix)
        || dedupe_key(path).starts_with(&format!(
            "{}{}",
            dedupe_key(prefix),
            std::path::MAIN_SEPARATOR
        ))
}

impl Filter {
    pub fn new(homes: &AgentHomes, ledger_home: Option<&Path>, existing: &[String]) -> Self {
        Self::build(homes, default_temp_dirs(), ledger_home, existing)
    }

    pub fn build(
        homes: &AgentHomes,
        temp_dirs: Vec<PathBuf>,
        ledger_home: Option<&Path>,
        existing: &[String],
    ) -> Self {
        let mut blocked: Vec<PathBuf> = temp_dirs;
        blocked.extend([
            homes.claude.clone(),
            homes.codex.clone(),
            homes.gemini.clone(),
            homes.home.join(".dudu"),
            homes.home.join(".herdr"),
            homes.home.join(".config/herdr-app"),
        ]);
        if let Some(l) = ledger_home {
            blocked.push(l.to_path_buf());
        }
        let blocked_prefixes = blocked
            .into_iter()
            .flat_map(|p| {
                let c = canonical(&p);
                std::iter::once(p).chain(c)
            })
            .collect();
        let existing = existing
            .iter()
            .filter(|s| !s.trim().is_empty())
            .map(|s| expand_tilde(s.trim(), &homes.home))
            .filter_map(|p| canonical(&p).map(|c| repo_root(&c).map(|(r, _)| r).unwrap_or(c)))
            .collect();
        Self {
            home: canonical(&homes.home).unwrap_or_else(|| homes.home.clone()),
            blocked_prefixes,
            existing,
        }
    }

    /// The folder to offer for `raw`, and whether it is a Git repository; `None` to drop it.
    pub fn resolve(&self, raw: &Path) -> Option<(PathBuf, bool)> {
        if !raw.is_absolute() {
            return None;
        }
        let path = canonical(raw)?;
        if !path.is_dir() {
            return None;
        }
        if self
            .blocked_prefixes
            .iter()
            .any(|b| starts_with_ci(&path, b) || starts_with_ci(raw, b))
        {
            return None;
        }
        let (root, git) = match repo_root_below_home(&path, &self.home) {
            Some((root, GitKind::Worktree)) => {
                let _ = root;
                return None; // a linked worktree: an agent's or dudu's isolated copy
            }
            Some((root, GitKind::Repo)) => (root, true),
            None => (path, false),
        };
        if dedupe_key(&root) == dedupe_key(&self.home) || root.parent().is_none() {
            return None;
        }
        if self
            .existing
            .iter()
            .any(|e| starts_with_ci(&root, e) || starts_with_ci(e, &root))
        {
            return None;
        }
        Some((root, git))
    }
}

/// Temporary folders: an agent started there is not a project.
pub fn default_temp_dirs() -> Vec<PathBuf> {
    vec![
        PathBuf::from("/tmp"),
        PathBuf::from("/private/tmp"),
        PathBuf::from("/var/folders"),
        PathBuf::from("/private/var/folders"),
        std::env::temp_dir(),
    ]
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum GitKind {
    Repo,
    Worktree,
}

fn git_kind(dir: &Path) -> Option<GitKind> {
    let dot = dir.join(".git");
    let meta = fs::symlink_metadata(&dot).ok()?;
    if meta.is_dir() {
        Some(GitKind::Repo)
    } else if meta.is_file() {
        Some(GitKind::Worktree)
    } else {
        None
    }
}

/// Walk up to the repository root, not past the home folder (a repo at ~ is not a project).
fn repo_root_below_home(path: &Path, home: &Path) -> Option<(PathBuf, GitKind)> {
    let mut cur = Some(path);
    while let Some(dir) = cur {
        if dedupe_key(dir) == dedupe_key(home) {
            return None;
        }
        if let Some(kind) = git_kind(dir) {
            return Some((dir.to_path_buf(), kind));
        }
        cur = dir.parent();
    }
    None
}

fn repo_root(path: &Path) -> Option<(PathBuf, GitKind)> {
    let mut cur = Some(path);
    while let Some(dir) = cur {
        if let Some(kind) = git_kind(dir) {
            return Some((dir.to_path_buf(), kind));
        }
        cur = dir.parent();
    }
    None
}

/// Current branch from .git/HEAD, or a short commit when detached.
pub fn git_branch(root: &Path) -> Option<String> {
    let head = fs::read_to_string(root.join(".git/HEAD")).ok()?;
    let head = head.trim();
    if let Some(r) = head.strip_prefix("ref: ") {
        return Some(r.trim().trim_start_matches("refs/heads/").to_string());
    }
    (head.len() >= 7 && head.chars().all(|c| c.is_ascii_hexdigit())).then(|| head[..7].to_string())
}

/// Merge every source's hits: one entry per repository root, sources merged, newest time kept,
/// most recent first (entries without a time last), at most `MAX_PROJECTS`.
pub fn merge_hits(per_source: &[(&str, Vec<Hit>)], filter: &Filter) -> Vec<DiscoveredProject> {
    let mut by_key: HashMap<String, DiscoveredProject> = HashMap::new();
    let mut resolved: HashMap<PathBuf, Option<(PathBuf, bool)>> = HashMap::new();
    for (source, hits) in per_source {
        for hit in hits {
            let entry = resolved
                .entry(hit.path.clone())
                .or_insert_with(|| filter.resolve(&hit.path));
            let Some((root, git)) = entry.clone() else {
                continue;
            };
            let key = dedupe_key(&root);
            let project = by_key.entry(key).or_insert_with(|| DiscoveredProject {
                name: root
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| root.to_string_lossy().into_owned()),
                path: root.to_string_lossy().into_owned(),
                sources: Vec::new(),
                last_active_at: None,
                branch: if git { git_branch(&root) } else { None },
                git,
            });
            if !project.sources.iter().any(|s| s == source) {
                project.sources.push((*source).to_string());
            }
            project.last_active_at = match (project.last_active_at, hit.at_ms) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, b) => a.or(b),
            };
        }
    }
    let order = |s: &String| {
        DISCOVERY_SOURCES
            .iter()
            .position(|x| x == s)
            .unwrap_or(usize::MAX)
    };
    let mut projects: Vec<DiscoveredProject> = by_key.into_values().collect();
    for p in &mut projects {
        p.sources.sort_by_key(order);
    }
    projects.sort_by(|a, b| {
        b.last_active_at
            .unwrap_or(i64::MIN)
            .cmp(&a.last_active_at.unwrap_or(i64::MIN))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.path.cmp(&b.path))
    });
    projects.truncate(MAX_PROJECTS);
    projects
}

fn read_source(source: &str, homes: &AgentHomes) -> Result<Vec<Hit>, String> {
    match source {
        "claude" => read_claude(&homes.claude),
        "codex" => read_codex(&homes.codex),
        "agy" => read_agy(&homes.gemini, homes.antigravity_app.as_deref()),
        other => Err(format!("unknown source {other}")),
    }
}

pub async fn discover_with(
    homes: AgentHomes,
    ledger_home: Option<PathBuf>,
    agents: Option<Vec<String>>,
    exclude: Vec<String>,
    temp_dirs: Vec<PathBuf>,
    timeout: Duration,
    reader: fn(&str, &AgentHomes) -> Result<Vec<Hit>, String>,
) -> DiscoverResult {
    let wanted: Vec<&'static str> = DISCOVERY_SOURCES
        .iter()
        .copied()
        .filter(|s| {
            agents
                .as_ref()
                .map(|list| list.iter().any(|a| a == s))
                .unwrap_or(true)
        })
        .collect();
    let mut tasks = Vec::new();
    for source in &wanted {
        let homes = homes.clone();
        let source = *source;
        tasks.push(async move {
            let job = tokio::task::spawn_blocking(move || reader(source, &homes));
            let res = match tokio::time::timeout(timeout, job).await {
                Err(_) => Err("timeout".to_string()),
                Ok(Err(e)) => Err(e.to_string()),
                Ok(Ok(r)) => r,
            };
            (source, res)
        });
    }
    let results = futures_util::future::join_all(tasks).await;
    let mut warnings = Vec::new();
    let mut per_source = Vec::new();
    for (source, res) in results {
        match res {
            Ok(hits) => per_source.push((source, hits)),
            Err(reason) => warnings.push(SourceWarning {
                source: source.to_string(),
                reason,
            }),
        }
    }
    let projects = tokio::task::spawn_blocking(move || {
        let filter = Filter::build(&homes, temp_dirs, ledger_home.as_deref(), &exclude);
        merge_hits(&per_source, &filter)
    })
    .await
    .unwrap_or_default();
    DiscoverResult { projects, warnings }
}

pub async fn discover_agent_projects_core(
    core: &HostCore,
    agents: Option<Vec<String>>,
    exclude: Option<Vec<String>>,
) -> Result<DiscoverResult, String> {
    let env = core.get_env().await;
    let homes = AgentHomes::from_env(&env);
    Ok(discover_with(
        homes,
        Some(env.ledger_home.clone()),
        agents,
        exclude.unwrap_or_default(),
        default_temp_dirs(),
        SOURCE_TIMEOUT,
        read_source,
    )
    .await)
}

#[tauri::command]
pub async fn discover_agent_projects(
    agents: Option<Vec<String>>,
    exclude: Option<Vec<String>>,
    state: State<'_, AppState>,
) -> Result<DiscoverResult, String> {
    discover_agent_projects_core(&state.core, agents, exclude).await
}

// ---------------------------------------------------------------------------
// Non-interactive CLI + sign-in probe, merged into pm_setup_status.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CliFacts {
    pub cli_path: Option<String>,
    /// `None`: dudu cannot tell (no known credential location for this agent).
    pub signed_in: Option<bool>,
}

fn json_file(path: &Path) -> Option<Value> {
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

fn non_empty(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(Value::Object(m)) => !m.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(_) => true,
    }
}

/// Only the presence of credential fields is checked; no secret is read into memory beyond parsing,
/// nor returned.
pub fn claude_signed_in(homes: &AgentHomes, keychain: impl Fn() -> bool) -> bool {
    if json_file(&homes.claude.join(".credentials.json"))
        .map(|v| non_empty(v.get("claudeAiOauth")))
        .unwrap_or(false)
    {
        return true;
    }
    for cfg in [
        homes.home.join(".claude.json"),
        homes.claude.join(".claude.json"),
    ] {
        if let Some(v) = json_file(&cfg) {
            if non_empty(v.get("oauthAccount")) || non_empty(v.get("primaryApiKey")) {
                return true;
            }
        }
    }
    keychain()
}

pub fn codex_signed_in(homes: &AgentHomes) -> bool {
    json_file(&homes.codex.join("auth.json"))
        .map(|v| non_empty(v.get("tokens")) || non_empty(v.get("OPENAI_API_KEY")))
        .unwrap_or(false)
}

pub fn agy_signed_in(homes: &AgentHomes) -> bool {
    homes.gemini.join("oauth_creds.json").is_file()
        || json_file(&homes.gemini.join("google_accounts.json"))
            .map(|v| non_empty(v.get("active")))
            .unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn claude_keychain_item_exists() -> bool {
    // Looks up the item's attributes only (no -w / -g), so macOS never asks for the secret.
    let mut child = match std::process::Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", "Claude Code-credentials"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => return false,
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20))
            }
            _ => {
                let _ = child.kill();
                return false;
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn claude_keychain_item_exists() -> bool {
    false
}

fn find_cli(names: &[&str], env: &ResolvedEnv) -> Option<String> {
    let extra = [
        env.home_dir.join(".local/bin"),
        env.home_dir.join(".claude/local"),
    ];
    let mut path = env.path.clone();
    for dir in extra {
        path.push(crate::shell_env::PATH_ENV_SEP);
        path.push_str(&dir.to_string_lossy());
    }
    names
        .iter()
        .find_map(|n| find_executable_in_path(n, &path))
        .map(|p| p.to_string_lossy().into_owned())
}

pub fn probe_agent_cli(env: &ResolvedEnv) -> HashMap<&'static str, CliFacts> {
    let homes = AgentHomes::from_env(env);
    let mut out = HashMap::new();
    out.insert(
        "claude",
        CliFacts {
            cli_path: find_cli(&["claude"], env),
            signed_in: Some(claude_signed_in(&homes, claude_keychain_item_exists)),
        },
    );
    out.insert(
        "codex",
        CliFacts {
            cli_path: find_cli(&["codex"], env),
            signed_in: Some(codex_signed_in(&homes)),
        },
    );
    out.insert(
        "agy",
        CliFacts {
            cli_path: find_cli(&["agy", "antigravity"], env),
            signed_in: Some(agy_signed_in(&homes)),
        },
    );
    out.insert(
        "pi",
        CliFacts {
            cli_path: find_cli(&["pi"], env),
            signed_in: None,
        },
    );
    out
}

/// Add `cli_path` / `signed_in` to each agent of an installer `--status` payload; agents the
/// installer did not report (it failed) get a minimal entry so the setup cards still render.
pub fn merge_cli_facts(
    status: &mut Value,
    facts: &HashMap<&'static str, CliFacts>,
    homes: &AgentHomes,
) {
    let Some(root) = status.as_object_mut() else {
        return;
    };
    let agents = root.entry("agents").or_insert_with(|| json!({}));
    let Some(agents) = agents.as_object_mut() else {
        return;
    };
    for (name, f) in facts {
        let entry = agents.entry((*name).to_string()).or_insert_with(|| {
            let (label, home) = match *name {
                "claude" => ("Claude Code", homes.claude.clone()),
                "codex" => ("Codex", homes.codex.clone()),
                "agy" => ("Agy", homes.gemini.join("config")),
                _ => ("pi", homes.home.join(".pi/agent")),
            };
            json!({
                "label": label,
                "home": home.to_string_lossy(),
                "detected": home.is_dir(),
                "skill_present": false,
                "script_matches": false,
            })
        });
        if let Some(obj) = entry.as_object_mut() {
            obj.insert("cli_path".into(), json!(f.cli_path));
            obj.insert("signed_in".into(), json!(f.signed_in));
        }
    }
}

pub async fn probe_agent_cli_async(
    env: ResolvedEnv,
) -> (HashMap<&'static str, CliFacts>, AgentHomes) {
    let homes = AgentHomes::from_env(&env);
    let job = tokio::task::spawn_blocking(move || probe_agent_cli(&env));
    let facts = match tokio::time::timeout(Duration::from_secs(4), job).await {
        Ok(Ok(f)) => f,
        _ => HashMap::new(),
    };
    (facts, homes)
}

// ---------------------------------------------------------------------------
// A folder picked in setup: report it, `git init` it when it is empty.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PreparedFolder {
    pub path: String,
    pub name: String,
    pub git: bool,
    pub branch: Option<String>,
    pub empty: bool,
    pub initialized: bool,
}

fn dir_is_empty(path: &Path) -> bool {
    fs::read_dir(path)
        .map(|mut rd| rd.all(|e| e.map(|e| e.file_name() == ".DS_Store").unwrap_or(false)))
        .unwrap_or(false)
}

pub async fn prepare_folder_with(
    path: &str,
    home: &Path,
    init_if_empty: bool,
    git_bin: Option<PathBuf>,
) -> Result<PreparedFolder, String> {
    let raw = expand_tilde(path.trim(), home);
    let dir = canonical(&raw).ok_or_else(|| "folder not found / 找不到这个文件夹".to_string())?;
    if !dir.is_dir() {
        return Err("not a folder / 这不是文件夹".into());
    }
    let empty = dir_is_empty(&dir);
    let mut initialized = false;
    if empty && init_if_empty && repo_root(&dir).is_none() {
        let git = git_bin.unwrap_or_else(|| PathBuf::from("git"));
        let out = tokio::process::Command::new(git)
            .arg("init")
            .arg("--quiet")
            .current_dir(&dir)
            .stdin(std::process::Stdio::null())
            .output()
            .await
            .map_err(|e| format!("git init: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "git init: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        initialized = true;
    }
    let (root, git) = match repo_root(&dir) {
        Some((root, _)) => (root, true),
        None => (dir.clone(), false),
    };
    Ok(PreparedFolder {
        name: dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        path: dir.to_string_lossy().into_owned(),
        git,
        branch: if git { git_branch(&root) } else { None },
        empty,
        initialized,
    })
}

#[tauri::command]
pub async fn onboarding_prepare_folder(
    path: String,
    init_if_empty: Option<bool>,
    state: State<'_, AppState>,
) -> Result<PreparedFolder, String> {
    let env = state.core.get_env().await;
    prepare_folder_with(
        &path,
        &env.home_dir,
        init_if_empty.unwrap_or(false),
        env.git_path.clone(),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn homes(root: &Path) -> AgentHomes {
        AgentHomes {
            home: root.to_path_buf(),
            claude: root.join(".claude"),
            codex: root.join(".codex"),
            gemini: root.join(".gemini"),
            antigravity_app: Some(root.join("AppData/Antigravity")),
        }
    }

    fn mkrepo(path: &Path, branch: &str) {
        fs::create_dir_all(path.join(".git")).unwrap();
        fs::write(
            path.join(".git/HEAD"),
            format!("ref: refs/heads/{branch}\n"),
        )
        .unwrap();
    }

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut f = File::create(path).unwrap();
        f.write_all(text.as_bytes()).unwrap();
    }

    fn set_mtime(path: &Path, secs: u64) {
        let f = File::options().write(true).open(path).unwrap();
        f.set_modified(UNIX_EPOCH + Duration::from_secs(secs))
            .unwrap();
    }

    #[test]
    fn claude_reads_cwd_from_the_log_not_the_lossy_dir_name() {
        let tmp = tempfile::tempdir().unwrap();
        let h = homes(tmp.path());
        let log = h.claude.join("projects/-x-demo-web/s1.jsonl");
        write(
            &log,
            "{\"type\":\"summary\",\"summary\":\"private words\"}\n{\"type\":\"user\",\"cwd\":\"/work/demo-web/sub\",\"message\":\"hi\"}\n",
        );
        set_mtime(&log, 1_700_000_000);
        let hits = read_claude(&h.claude).unwrap();
        assert_eq!(
            hits,
            vec![Hit {
                path: PathBuf::from("/work/demo-web/sub"),
                at_ms: Some(1_700_000_000_000)
            }]
        );
    }

    #[test]
    fn codex_reads_session_meta_skips_compressed_and_adds_trusted_projects() {
        let tmp = tempfile::tempdir().unwrap();
        let h = homes(tmp.path());
        let day = h.codex.join("sessions/2026/12/09");
        let big = "x".repeat(40_000);
        write(
            &day.join("rollout-2026-12-09T01-a.jsonl"),
            &format!("{{\"type\":\"session_meta\",\"payload\":{{\"cwd\":\"/work/api\",\"base_instructions\":\"{big}\"}}}}\n{{\"type\":\"x\"}}\n"),
        );
        write(&day.join("rollout-2026-12-09T02-b.jsonl.zst"), "binary");
        write(
            &day.join("rollout-2026-12-09T03-c.jsonl"),
            "{\"type\":\"other\",\"payload\":{\"cwd\":\"/nope\"}}\n",
        );
        write(&h.codex.join("config.toml"), "model = \"x\"\n[projects.\"/work/trusted\"]\ntrust_level = \"trusted\"\n[projects.'/work/single']\n");
        let hits = read_codex(&h.codex).unwrap();
        let paths: Vec<_> = hits
            .iter()
            .map(|h| h.path.to_string_lossy().into_owned())
            .collect();
        assert_eq!(paths, vec!["/work/api", "/work/trusted", "/work/single"]);
        assert!(hits[0].at_ms.is_some());
        assert!(hits[1].at_ms.is_none());
    }

    #[test]
    fn agy_reads_cli_history_tail_projects_trusted_and_desktop_workspaces() {
        let tmp = tempfile::tempdir().unwrap();
        let h = homes(tmp.path());
        write(
            &h.gemini.join("antigravity-cli/history.jsonl"),
            "{\"conversationId\":\"c1\",\"display\":\"private prompt\",\"timestamp\":1797000000000,\"workspace\":\"/work/docs\"}\nnot json\n",
        );
        write(
            &h.gemini.join("projects.json"),
            "{\"projects\":{\"/work/docs\":\"docs\"}}",
        );
        fs::create_dir_all(h.gemini.join("history/docs")).unwrap();
        write(
            &h.gemini.join("trustedFolders.json"),
            "{\"/work/t\":\"TRUST_FOLDER\",\"/work/no\":\"DO_NOT_TRUST\"}",
        );
        write(
            &tmp.path()
                .join("AppData/Antigravity/User/workspaceStorage/abc/workspace.json"),
            "{\"folder\":\"file:///work/my%20app\"}",
        );
        let hits = read_agy(&h.gemini, h.antigravity_app.as_deref()).unwrap();
        let paths: Vec<_> = hits
            .iter()
            .map(|h| h.path.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            paths,
            vec!["/work/docs", "/work/docs", "/work/t", "/work/my app"]
        );
        assert_eq!(hits[0].at_ms, Some(1_797_000_000_000));
        assert!(hits[1].at_ms.is_some(), "time from ~/.gemini/history/<id>");
    }

    #[test]
    fn merge_collapses_to_repo_root_dedupes_sorts_and_excludes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        let h = homes(&root);
        let web = root.join("work/demo-web");
        mkrepo(&web, "main");
        fs::create_dir_all(web.join("src/app")).unwrap();
        let api = root.join("work/api-gateway");
        mkrepo(&api, "feat/auth");
        let plain = root.join("work/notes");
        fs::create_dir_all(&plain).unwrap();
        let wt = root.join("work/wt");
        fs::create_dir_all(&wt).unwrap();
        write(&wt.join(".git"), "gitdir: /elsewhere\n");
        let existing = root.join("work/already");
        mkrepo(&existing, "main");
        let agent_home_dir = h.claude.join("inner");
        fs::create_dir_all(&agent_home_dir).unwrap();
        let link = root.join("link-to-web");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&web, &link).unwrap();

        let scratch = root.join("scratch");
        fs::create_dir_all(scratch.join("job")).unwrap();
        let filter = Filter::build(
            &h,
            vec![scratch.clone()],
            None,
            &[existing.to_string_lossy().into_owned()],
        );
        let per_source = vec![
            (
                "claude",
                vec![
                    Hit {
                        path: web.join("src/app"),
                        at_ms: Some(100),
                    },
                    Hit {
                        path: root.clone(),
                        at_ms: Some(999),
                    },
                    Hit {
                        path: PathBuf::from("relative/path"),
                        at_ms: Some(999),
                    },
                    Hit {
                        path: root.join("missing"),
                        at_ms: Some(999),
                    },
                    Hit {
                        path: wt.clone(),
                        at_ms: Some(999),
                    },
                    Hit {
                        path: existing.clone(),
                        at_ms: Some(999),
                    },
                    Hit {
                        path: agent_home_dir.clone(),
                        at_ms: Some(999),
                    },
                    Hit {
                        path: scratch.join("job"),
                        at_ms: Some(999),
                    },
                ],
            ),
            (
                "codex",
                vec![
                    Hit {
                        path: link.clone(),
                        at_ms: Some(300),
                    },
                    Hit {
                        path: api.clone(),
                        at_ms: Some(200),
                    },
                    Hit {
                        path: plain.clone(),
                        at_ms: None,
                    },
                ],
            ),
        ];
        let out = merge_hits(&per_source, &filter);
        let names: Vec<_> = out.iter().map(|p| p.name.as_str()).collect();
        if cfg!(unix) {
            assert_eq!(names, vec!["demo-web", "api-gateway", "notes"]);
            assert_eq!(out[0].sources, vec!["claude", "codex"]);
            assert_eq!(out[0].last_active_at, Some(300));
        }
        let web_entry = out.iter().find(|p| p.name == "demo-web").unwrap();
        assert_eq!(web_entry.branch.as_deref(), Some("main"));
        assert!(web_entry.git);
        let api_entry = out.iter().find(|p| p.name == "api-gateway").unwrap();
        assert_eq!(api_entry.branch.as_deref(), Some("feat/auth"));
        let notes = out.iter().find(|p| p.name == "notes").unwrap();
        assert!(!notes.git && notes.branch.is_none() && notes.last_active_at.is_none());
    }

    #[tokio::test]
    async fn a_slow_source_is_skipped_with_a_warning_others_still_return() {
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        let h = homes(&root);
        let web = root.join("work/demo-web");
        mkrepo(&web, "main");
        let log = h.claude.join("projects/-w/s.jsonl");
        write(
            &log,
            &format!(
                "{{\"cwd\":\"{}\"}}\n",
                web.to_string_lossy().replace('\\', "\\\\")
            ),
        );
        fn slow_codex(source: &str, homes: &AgentHomes) -> Result<Vec<Hit>, String> {
            if source == "codex" {
                std::thread::sleep(Duration::from_millis(400));
            }
            read_source(source, homes)
        }
        let res = discover_with(
            h.clone(),
            None,
            Some(vec!["claude".into(), "codex".into()]),
            vec![],
            vec![],
            Duration::from_millis(150),
            slow_codex,
        )
        .await;
        assert_eq!(
            res.warnings,
            vec![SourceWarning {
                source: "codex".into(),
                reason: "timeout".into()
            }]
        );
        assert_eq!(res.projects.len(), 1);
        // Only the requested agents are read.
        let res = discover_with(
            h,
            None,
            Some(vec!["codex".into()]),
            vec![],
            vec![],
            Duration::from_secs(5),
            read_source,
        )
        .await;
        assert!(res.warnings.is_empty());
        assert!(res.projects.is_empty());
        let _ = &web;
    }

    #[test]
    fn sign_in_probe_checks_presence_of_credentials_only() {
        let tmp = tempfile::tempdir().unwrap();
        let h = homes(tmp.path());
        assert!(!claude_signed_in(&h, || false));
        assert!(claude_signed_in(&h, || true), "macOS keychain item counts");
        write(
            &h.home.join(".claude.json"),
            "{\"oauthAccount\":{\"accountUuid\":\"fake\"}}",
        );
        assert!(claude_signed_in(&h, || false));

        assert!(!codex_signed_in(&h));
        write(
            &h.codex.join("auth.json"),
            "{\"OPENAI_API_KEY\":null,\"tokens\":null}",
        );
        assert!(!codex_signed_in(&h));
        write(
            &h.codex.join("auth.json"),
            "{\"OPENAI_API_KEY\":null,\"tokens\":{\"id_token\":\"fake\"}}",
        );
        assert!(codex_signed_in(&h));

        assert!(!agy_signed_in(&h));
        write(
            &h.gemini.join("google_accounts.json"),
            "{\"active\":null,\"old\":[]}",
        );
        assert!(!agy_signed_in(&h));
        write(
            &h.gemini.join("google_accounts.json"),
            "{\"active\":\"user@example.com\",\"old\":[]}",
        );
        assert!(agy_signed_in(&h));
    }

    #[test]
    fn merge_cli_facts_fills_missing_agents() {
        let tmp = tempfile::tempdir().unwrap();
        let h = homes(tmp.path());
        let mut status = json!({"agents": {"claude": {"label": "Claude Code", "detected": true, "skill_present": true}}});
        let mut facts = HashMap::new();
        facts.insert(
            "claude",
            CliFacts {
                cli_path: Some("/bin/claude".into()),
                signed_in: Some(true),
            },
        );
        facts.insert(
            "codex",
            CliFacts {
                cli_path: None,
                signed_in: Some(false),
            },
        );
        merge_cli_facts(&mut status, &facts, &h);
        assert_eq!(status["agents"]["claude"]["cli_path"], "/bin/claude");
        assert_eq!(status["agents"]["claude"]["skill_present"], true);
        assert_eq!(status["agents"]["codex"]["signed_in"], false);
        assert_eq!(status["agents"]["codex"]["skill_present"], false);
        assert_eq!(status["agents"]["codex"]["label"], "Codex");
    }

    #[test]
    fn file_uri_decoding() {
        assert_eq!(
            percent_decode_file_uri("file:///a/b%20c"),
            Some(PathBuf::from("/a/b c"))
        );
        assert_eq!(percent_decode_file_uri("vscode-remote://x"), None);
    }

    #[tokio::test]
    async fn prepare_folder_inits_only_empty_folders() {
        if std::process::Command::new("git")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let empty = tmp.path().join("new-app");
        fs::create_dir_all(&empty).unwrap();
        let res = prepare_folder_with(&empty.to_string_lossy(), tmp.path(), true, None)
            .await
            .unwrap();
        assert!(res.empty && res.initialized && res.git);
        assert_eq!(res.name, "new-app");

        let full = tmp.path().join("notes");
        write(&full.join("a.txt"), "x");
        let res = prepare_folder_with(&full.to_string_lossy(), tmp.path(), true, None)
            .await
            .unwrap();
        assert!(!res.empty && !res.initialized && !res.git);

        assert!(prepare_folder_with(
            &tmp.path().join("missing").to_string_lossy(),
            tmp.path(),
            true,
            None
        )
        .await
        .is_err());
    }
}
