use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, SystemTime};

use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;
use tokio::sync::mpsc;

use crate::event_bus::{spawn_bg, EventBus, GatewayEvent};
use crate::os_ops::is_sensitive_real_path;
use crate::shell_env::{expand_tilde, ResolvedEnv};
use crate::types::LedgerChangedEvent;
use crate::AppState;

/// Classify a changed path relative to `<ledgerHome>` into `"tasks" | "pms" | "projects" | "other"`,
/// returning `None` for ephemeral lock/temp/cache paths so we never cause watcher feedback loops.
pub fn classify_ledger_path(ledger_home: &Path, changed: &Path) -> Option<&'static str> {
    let rel = changed.strip_prefix(ledger_home).ok()?;
    let mut components = rel.components();
    let first = components.next()?.as_os_str().to_str()?;

    // Ignore noise, locks, caches, and atomic temp files
    if matches!(
        first,
        "cache" | "tmp" | "locks" | "reads" | "reattach" | "waits" | "sent" | ".DS_Store"
    ) {
        return None;
    }

    if let Some(file_name) = changed.file_name().and_then(|f| f.to_str()) {
        if file_name == ".DS_Store"
            || file_name.ends_with(".lock")
            || file_name.ends_with(".tmp")
            || file_name.ends_with(".offset")
            || file_name.ends_with(".beat")
            || (file_name.starts_with('.') && file_name != ".history")
        {
            return None;
        }
    }

    for comp in rel.components() {
        if let Some(s) = comp.as_os_str().to_str() {
            if s == "__pycache__" || s == "typists" {
                return None;
            }
        }
    }

    match first {
        "tasks" => Some("tasks"),
        "pms" => Some("pms"),
        "projects" => Some("projects"),
        "quick" => Some("quick"),
        _ => Some("other"),
    }
}

struct ActiveWatch {
    canonical_root: PathBuf,
    _watcher: RecommendedWatcher,
}

pub struct LedgerWatcherManager {
    event_bus: EventBus,
    /// `HostCore::state_generation`: bumped before a ledger change is published,
    /// so a client that refetches on the event never reads a cached old state.
    state_generation: Arc<AtomicU64>,
    active: Mutex<Option<ActiveWatch>>,
}

impl LedgerWatcherManager {
    pub fn new(event_bus: EventBus, state_generation: Arc<AtomicU64>) -> Self {
        Self {
            event_bus,
            state_generation,
            active: Mutex::new(None),
        }
    }

    pub fn stop(&self) {
        if let Ok(mut guard) = self.active.lock() {
            *guard = None;
        }
    }

    /// Start watching `ledger_home` if and only if it already exists on disk as a directory.
    /// Never creates `ledger_home`! Safe and idempotent to call repeatedly.
    pub fn ensure_watching(&self, ledger_home: &Path) {
        if !ledger_home.is_dir() {
            return;
        }
        let canonical = ledger_home
            .canonicalize()
            .unwrap_or_else(|_| ledger_home.to_path_buf());

        let mut active_guard = match self.active.lock() {
            Ok(g) => g,
            Err(_) => return,
        };

        if let Some(ref existing) = *active_guard {
            if existing.canonical_root == canonical {
                return;
            }
        }

        let (tx, mut rx) = mpsc::unbounded_channel::<PathBuf>();

        let watcher_res = RecommendedWatcher::new(
            move |res: Result<Event, notify::Error>| {
                if let Ok(event) = res {
                    if event.kind.is_access() {
                        return;
                    }
                    for p in event.paths {
                        let _ = tx.send(p);
                    }
                }
            },
            Config::default(),
        );

        let mut watcher = match watcher_res {
            Ok(w) => w,
            Err(_) => return,
        };

        if watcher
            .watch(&canonical, RecursiveMode::Recursive)
            .is_err()
        {
            return;
        }

        let watch_root = canonical.clone();
        let raw_root = ledger_home.to_path_buf();
        let bus = self.event_bus.clone();
        let state_generation = self.state_generation.clone();

        // Debounce loop (80ms coalescing window)
        spawn_bg(async move {
            while let Some(first_path) = rx.recv().await {
                let mut batch = vec![first_path];
                let deadline = tokio::time::Instant::now() + Duration::from_millis(80);

                loop {
                    tokio::select! {
                        biased;
                        maybe_next = rx.recv() => {
                            match maybe_next {
                                Some(p) => batch.push(p),
                                None => break,
                            }
                        }
                        _ = tokio::time::sleep_until(deadline) => break,
                    }
                }

                let mut grouped: BTreeMap<&'static str, BTreeSet<String>> = BTreeMap::new();
                for path in batch {
                    let kind_opt = classify_ledger_path(&watch_root, &path)
                        .or_else(|| classify_ledger_path(&raw_root, &path));
                    if let Some(kind) = kind_opt {
                        grouped
                            .entry(kind)
                            .or_default()
                            .insert(path.to_string_lossy().into_owned());
                    }
                }

                if !grouped.is_empty() {
                    state_generation.fetch_add(1, Ordering::SeqCst);
                }
                for kind in ["tasks", "pms", "projects", "quick", "other"] {
                    if let Some(paths_set) = grouped.remove(kind) {
                        let payload = LedgerChangedEvent {
                            kind: kind.to_string(),
                            paths: paths_set.into_iter().collect(),
                        };
                        bus.publish(GatewayEvent::LedgerChanged(payload));
                    }
                }
            }
        });

        *active_guard = Some(ActiveWatch {
            canonical_root: canonical,
            _watcher: watcher,
        });
    }
}

/// Upper bound on concurrently watched active transcript files (frontend typically watches 1~2).
pub const MAX_TRANSCRIPT_WATCHES: usize = 8;
const TRANSCRIPT_DEBOUNCE_MS: u64 = 60;
const TRANSCRIPT_STAT_FALLBACK_MS: u64 = 250;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptWatchInfo {
    pub scope: String,
    pub id: String,
    pub path: String,
    pub offset: u64,
}

fn normalize_transcript_scope(raw: &str) -> Result<String, String> {
    let clean = raw.trim().to_ascii_lowercase();
    match clean.as_str() {
        "quick" | "thread" | "helper" | "side-chat" | "pm" => Ok(clean),
        _ => Err(format!("unsupported transcript watch scope '{raw}'")),
    }
}

fn is_safe_watch_id(id: &str) -> bool {
    let s = id.trim();
    !s.is_empty()
        && s.len() <= 128
        && !s.contains('/')
        && !s.contains('\\')
        && !s.contains("..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

fn allowed_transcript_roots(env: &ResolvedEnv) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut push = |p: PathBuf| {
        if p.as_os_str().is_empty() {
            return;
        }
        let canon = p.canonicalize().unwrap_or(p);
        if !roots.contains(&canon) {
            roots.push(canon);
        }
    };
    push(env.ledger_home.clone());
    if !env.home_dir.as_os_str().is_empty() {
        push(env.home_dir.join(".claude"));
        push(env.home_dir.join(".codex"));
        push(env.home_dir.join(".gemini"));
        push(env.home_dir.join(".pi"));
        push(env.home_dir.join(".local").join("state").join("herdr-core"));
        push(env.home_dir.join(".config").join("herdr-app"));
    }
    roots
}

fn resolve_transcript_path_from_ledger(
    env: &ResolvedEnv,
    scope: &str,
    id: &str,
) -> Option<PathBuf> {
    let extract_path = |val: &Value, keys: &[&[&str]]| -> Option<PathBuf> {
        for path_keys in keys {
            let mut cur = val;
            let mut ok = true;
            for k in *path_keys {
                match cur.get(*k) {
                    Some(next) => cur = next,
                    None => {
                        ok = false;
                        break;
                    }
                }
            }
            if ok {
                if let Some(raw) = cur.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    return Some(expand_tilde(raw, &env.home_dir));
                }
            }
        }
        None
    };

    match scope {
        "quick" | "side-chat" => {
            let qdir = env.ledger_home.join("quick").join(id);
            let sess_file = qdir.join("session.json");
            if let Ok(raw) = std::fs::read_to_string(&sess_file) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    if let Some(p) = extract_path(
                        &val,
                        &[
                            &["agent_session", "path"],
                            &["agent_session", "transcript_path"],
                            &["transcript_path"],
                        ],
                    ) {
                        return Some(p);
                    }
                }
            }
            if qdir.is_dir() {
                return Some(qdir.join("prompts.jsonl"));
            }
            None
        }
        "thread" | "helper" => {
            let task_file = env.ledger_home.join("tasks").join(format!("{id}.json"));
            if let Ok(raw) = std::fs::read_to_string(&task_file) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    if let Some(p) = extract_path(
                        &val,
                        &[
                            &["session", "path"],
                            &["agent_session", "path"],
                            &["worker_session", "path"],
                            &["review_session", "path"],
                            &["transcript_path"],
                        ],
                    ) {
                        return Some(p);
                    }
                }
            }
            None
        }
        "pm" => {
            let conv = env
                .ledger_home
                .join("projects")
                .join(id)
                .join("conversation.jsonl");
            conv.parent().is_some_and(Path::is_dir).then_some(conv)
        }
        _ => None,
    }
}

fn canonicalize_watch_target(
    env: &ResolvedEnv,
    raw_path: &Path,
    allowed_override: Option<&[PathBuf]>,
) -> Result<(PathBuf, PathBuf, OsString), String> {
    let file_name = raw_path
        .file_name()
        .ok_or_else(|| "transcript path must refer to a file".to_string())?
        .to_os_string();
    let parent = raw_path
        .parent()
        .ok_or_else(|| "transcript path must have a parent directory".to_string())?;
    let canonical_parent = parent
        .canonicalize()
        .map_err(|e| format!("transcript parent directory unavailable: {e}"))?;
    if !canonical_parent.is_dir() {
        return Err("transcript parent path is not a directory".to_string());
    }
    let candidate = if raw_path.exists() {
        raw_path
            .canonicalize()
            .map_err(|e| format!("failed to resolve transcript path: {e}"))?
    } else {
        canonical_parent.join(&file_name)
    };
    if is_sensitive_real_path(&candidate) || is_sensitive_real_path(&canonical_parent) {
        return Err("access denied: refusing to watch sensitive path".to_string());
    }
    let roots: Vec<PathBuf> = match allowed_override {
        Some(list) => list
            .iter()
            .map(|r| r.canonicalize().unwrap_or_else(|_| r.clone()))
            .collect(),
        None => allowed_transcript_roots(env),
    };
    if !roots.iter().any(|root| candidate.starts_with(root)) {
        return Err(
            "access denied: transcript path is outside allowed transcript directories".to_string(),
        );
    }
    let final_parent = candidate
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or(canonical_parent);
    let final_name = candidate
        .file_name()
        .map(OsString::from)
        .unwrap_or(file_name);
    Ok((candidate, final_parent, final_name))
}

struct WatchedTranscript {
    scope: String,
    id: String,
    path: PathBuf,
    parent_dir: PathBuf,
    file_name: OsString,
    owners: BTreeSet<String>,
    last_offset: u64,
    last_modified: Option<SystemTime>,
    touched_seq: u64,
}

struct TranscriptWatcherState {
    entries: HashMap<(String, String), WatchedTranscript>,
    dir_refcounts: HashMap<PathBuf, usize>,
    watcher: Option<RecommendedWatcher>,
    touch_counter: u64,
    allowed_roots_override: Option<Vec<PathBuf>>,
}

impl TranscriptWatcherState {
    fn new(allowed_roots_override: Option<Vec<PathBuf>>) -> Self {
        Self {
            entries: HashMap::new(),
            dir_refcounts: HashMap::new(),
            watcher: None,
            touch_counter: 0,
            allowed_roots_override,
        }
    }

    fn decrement_dir_ref(&mut self, dir: &Path) {
        if let Some(count) = self.dir_refcounts.get_mut(dir) {
            if *count > 1 {
                *count -= 1;
                return;
            }
        }
        self.dir_refcounts.remove(dir);
        if let Some(ref mut watcher) = self.watcher {
            let _ = watcher.unwatch(dir);
        }
    }

    fn increment_dir_ref(&mut self, dir: &Path) -> Result<(), String> {
        if let Some(count) = self.dir_refcounts.get_mut(dir) {
            *count += 1;
            return Ok(());
        }
        if let Some(ref mut watcher) = self.watcher {
            watcher
                .watch(dir, RecursiveMode::NonRecursive)
                .map_err(|e| format!("failed watching transcript directory: {e}"))?;
        }
        self.dir_refcounts.insert(dir.to_path_buf(), 1);
        Ok(())
    }

    fn drop_watcher_if_empty(&mut self) {
        if self.entries.is_empty() {
            self.dir_refcounts.clear();
            self.watcher = None;
        }
    }

    fn evict_oldest_if_over_cap(&mut self) {
        while self.entries.len() > MAX_TRANSCRIPT_WATCHES {
            let oldest_key = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.touched_seq)
                .map(|(k, _)| k.clone());
            let Some(key) = oldest_key else {
                break;
            };
            if let Some(removed) = self.entries.remove(&key) {
                self.decrement_dir_ref(&removed.parent_dir);
            }
        }
    }
}

/// Scoped, bounded watcher for actively viewed Quick/Thread transcript files (1~2 files at a time).
/// Watches only the specific parent directories non-recursively, coalesces bursts, and publishes
/// `GatewayEvent::SessionChanged { scope, id, offset }` onto `EventBus`. Automatically releases
/// OS watchers as soon as all subscribers unwatch or disconnect.
pub struct TranscriptWatcher {
    event_bus: EventBus,
    state: Arc<Mutex<TranscriptWatcherState>>,
}

impl TranscriptWatcher {
    pub fn new(event_bus: EventBus) -> Self {
        Self {
            event_bus,
            state: Arc::new(Mutex::new(TranscriptWatcherState::new(None))),
        }
    }

    fn ensure_watcher_started(
        state_arc: &Arc<Mutex<TranscriptWatcherState>>,
        guard: &mut TranscriptWatcherState,
        bus: &EventBus,
    ) -> Result<(), String> {
        if guard.watcher.is_some() {
            return Ok(());
        }
        let (tx, mut rx) = mpsc::unbounded_channel::<PathBuf>();
        let watcher = RecommendedWatcher::new(
            move |res: Result<Event, notify::Error>| {
                if let Ok(event) = res {
                    if event.kind.is_access() {
                        return;
                    }
                    for p in event.paths {
                        let _ = tx.send(p);
                    }
                }
            },
            Config::default(),
        )
        .map_err(|e| format!("failed creating transcript watcher: {e}"))?;

        guard.watcher = Some(watcher);

        let weak_state: Weak<Mutex<TranscriptWatcherState>> = Arc::downgrade(state_arc);
        let bus_clone = bus.clone();

        spawn_bg(async move {
            let mut fallback_tick =
                tokio::time::interval(Duration::from_millis(TRANSCRIPT_STAT_FALLBACK_MS));
            fallback_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            fallback_tick.tick().await;

            let probe_and_publish = |state_strong: &Arc<Mutex<TranscriptWatcherState>>,
                                     batch_opt: Option<Vec<PathBuf>>,
                                     bus: &EventBus| {
                let mut to_publish: Vec<(String, String, u64)> = Vec::new();
                if let Ok(mut st) = state_strong.lock() {
                    let batch_norm: Option<Vec<PathBuf>> = batch_opt.map(|batch| {
                        batch
                            .into_iter()
                            .map(|p| {
                                if let Ok(c) = p.canonicalize() {
                                    c
                                } else if let (Some(parent), Some(name)) =
                                    (p.parent(), p.file_name())
                                {
                                    parent
                                        .canonicalize()
                                        .map(|cp| cp.join(name))
                                        .unwrap_or(p)
                                } else {
                                    p
                                }
                            })
                            .collect()
                    });

                    for entry in st.entries.values_mut() {
                        if let Some(ref paths) = batch_norm {
                            let affected = paths.iter().any(|changed| {
                                changed == &entry.path
                                    || changed == &entry.parent_dir
                                    || (changed.parent() == Some(entry.parent_dir.as_path())
                                        && changed.file_name()
                                            == Some(entry.file_name.as_os_str()))
                            });
                            if !affected {
                                continue;
                            }
                        }
                        if let Ok(meta) = std::fs::metadata(&entry.path) {
                            if !meta.is_file() {
                                continue;
                            }
                            let offset = meta.len();
                            let modified = meta.modified().ok();
                            if offset != entry.last_offset || modified != entry.last_modified {
                                entry.last_offset = offset;
                                entry.last_modified = modified;
                                to_publish.push((entry.scope.clone(), entry.id.clone(), offset));
                            }
                        }
                    }
                }

                for (scope, id, offset) in to_publish {
                    bus.publish(GatewayEvent::SessionChanged { scope, id, offset });
                }
            };

            loop {
                tokio::select! {
                    biased;
                    maybe_first = rx.recv() => {
                        let Some(first_path) = maybe_first else {
                            break;
                        };
                        let mut batch = vec![first_path];
                        let deadline = tokio::time::Instant::now()
                            + Duration::from_millis(TRANSCRIPT_DEBOUNCE_MS);
                        loop {
                            tokio::select! {
                                biased;
                                maybe_next = rx.recv() => {
                                    match maybe_next {
                                        Some(p) => batch.push(p),
                                        None => break,
                                    }
                                }
                                _ = tokio::time::sleep_until(deadline) => break,
                            }
                        }

                        let Some(state_strong) = weak_state.upgrade() else {
                            break;
                        };
                        probe_and_publish(&state_strong, Some(batch), &bus_clone);
                    }
                    _ = fallback_tick.tick() => {
                        let Some(state_strong) = weak_state.upgrade() else {
                            break;
                        };
                        probe_and_publish(&state_strong, None, &bus_clone);
                    }
                }
            }
        });

        Ok(())
    }

    pub fn subscribe(
        &self,
        env: &ResolvedEnv,
        scope: &str,
        id: &str,
        explicit_path: Option<&str>,
        owner: &str,
    ) -> Result<TranscriptWatchInfo, String> {
        let clean_scope = normalize_transcript_scope(scope)?;
        let clean_id = id.trim();
        if !is_safe_watch_id(clean_id) {
            return Err("invalid session id for transcript watch".to_string());
        }
        let clean_owner = if owner.trim().is_empty() {
            "default".to_string()
        } else {
            owner.trim().to_string()
        };

        let raw_target = match explicit_path.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => {
                if raw.contains('\0') {
                    return Err("invalid transcript path".to_string());
                }
                expand_tilde(raw, &env.home_dir)
            }
            None => resolve_transcript_path_from_ledger(env, &clean_scope, clean_id)
                .ok_or_else(|| {
                    format!(
                        "could not resolve transcript path for {clean_scope}:{clean_id}"
                    )
                })?,
        };

        let mut guard = self
            .state
            .lock()
            .map_err(|_| "transcript watcher mutex poisoned".to_string())?;

        let (canonical_path, parent_dir, file_name) = canonicalize_watch_target(
            env,
            &raw_target,
            guard.allowed_roots_override.as_deref(),
        )?;

        Self::ensure_watcher_started(&self.state, &mut guard, &self.event_bus)?;

        let (offset, modified) = std::fs::metadata(&canonical_path)
            .ok()
            .filter(|m| m.is_file())
            .map(|m| (m.len(), m.modified().ok()))
            .unwrap_or((0, None));

        guard.touch_counter = guard.touch_counter.wrapping_add(1);
        let touched_seq = guard.touch_counter;
        let key = (clean_scope.clone(), clean_id.to_string());

        if let Some(existing) = guard.entries.get(&key) {
            if existing.path == canonical_path {
                if let Some(entry) = guard.entries.get_mut(&key) {
                    entry.owners.insert(clean_owner);
                    entry.touched_seq = touched_seq;
                    entry.last_offset = offset;
                    entry.last_modified = modified;
                }
                return Ok(TranscriptWatchInfo {
                    scope: clean_scope,
                    id: clean_id.to_string(),
                    path: canonical_path.to_string_lossy().into_owned(),
                    offset,
                });
            }
        }

        // Switching target path for an existing (scope, id) or inserting a new watch:
        guard.increment_dir_ref(&parent_dir)?;
        let mut owners = BTreeSet::new();
        if let Some(old) = guard.entries.remove(&key) {
            owners = old.owners;
            guard.decrement_dir_ref(&old.parent_dir);
        }
        owners.insert(clean_owner);

        guard.entries.insert(
            key,
            WatchedTranscript {
                scope: clean_scope.clone(),
                id: clean_id.to_string(),
                path: canonical_path.clone(),
                parent_dir,
                file_name,
                owners,
                last_offset: offset,
                last_modified: modified,
                touched_seq,
            },
        );
        guard.evict_oldest_if_over_cap();

        Ok(TranscriptWatchInfo {
            scope: clean_scope,
            id: clean_id.to_string(),
            path: canonical_path.to_string_lossy().into_owned(),
            offset,
        })
    }

    pub fn unsubscribe(&self, scope: &str, id: &str, owner: &str) -> bool {
        let Ok(clean_scope) = normalize_transcript_scope(scope) else {
            return false;
        };
        let clean_id = id.trim();
        let clean_owner = if owner.trim().is_empty() {
            "default"
        } else {
            owner.trim()
        };
        let Ok(mut guard) = self.state.lock() else {
            return false;
        };
        let key = (clean_scope, clean_id.to_string());
        let should_remove = if let Some(entry) = guard.entries.get_mut(&key) {
            let removed_owner = entry.owners.remove(clean_owner);
            if !removed_owner && clean_owner == "*" {
                entry.owners.clear();
            }
            entry.owners.is_empty()
        } else {
            return false;
        };
        if should_remove {
            if let Some(removed) = guard.entries.remove(&key) {
                guard.decrement_dir_ref(&removed.parent_dir);
            }
            guard.drop_watcher_if_empty();
            return true;
        }
        false
    }

    pub fn unsubscribe_owner(&self, owner: &str) -> usize {
        let clean_owner = owner.trim();
        if clean_owner.is_empty() {
            return 0;
        }
        let Ok(mut guard) = self.state.lock() else {
            return 0;
        };
        let mut to_remove = Vec::new();
        for (key, entry) in guard.entries.iter_mut() {
            if entry.owners.remove(clean_owner) && entry.owners.is_empty() {
                to_remove.push(key.clone());
            }
        }
        let removed_count = to_remove.len();
        for key in to_remove {
            if let Some(removed) = guard.entries.remove(&key) {
                guard.decrement_dir_ref(&removed.parent_dir);
            }
        }
        guard.drop_watcher_if_empty();
        removed_count
    }

    pub fn active_watches(&self) -> Vec<TranscriptWatchInfo> {
        let Ok(guard) = self.state.lock() else {
            return Vec::new();
        };
        guard
            .entries
            .values()
            .map(|e| TranscriptWatchInfo {
                scope: e.scope.clone(),
                id: e.id.clone(),
                path: e.path.to_string_lossy().into_owned(),
                offset: e.last_offset,
            })
            .collect()
    }

    pub fn stop(&self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.entries.clear();
            guard.dir_refcounts.clear();
            guard.watcher = None;
        }
    }
}

#[tauri::command]
pub async fn transcript_watch_subscribe(
    scope: String,
    id: String,
    path: Option<String>,
    state: State<'_, AppState>,
) -> Result<TranscriptWatchInfo, String> {
    let env = state.core.get_env().await;
    state
        .core
        .transcript_watcher
        .subscribe(&env, &scope, &id, path.as_deref(), "tauri")
}

#[tauri::command]
pub async fn transcript_watch_unsubscribe(
    scope: String,
    id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .core
        .transcript_watcher
        .unsubscribe(&scope, &id, "tauri");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_classify_ledger_path_and_ignore_noise() {
        let root = Path::new("/tmp/synthetic-ledger");

        assert_eq!(
            classify_ledger_path(root, Path::new("/tmp/synthetic-ledger/tasks/t-1.json")),
            Some("tasks")
        );
        assert_eq!(
            classify_ledger_path(root, Path::new("/tmp/synthetic-ledger/pms/dudu.json")),
            Some("pms")
        );
        assert_eq!(
            classify_ledger_path(
                root,
                Path::new("/tmp/synthetic-ledger/projects/dudu/conversation.jsonl")
            ),
            Some("projects")
        );
        assert_eq!(
            classify_ledger_path(
                root,
                Path::new("/tmp/synthetic-ledger/quick/q-20261129-8f3k/session.json")
            ),
            Some("quick")
        );
        assert_eq!(
            classify_ledger_path(
                root,
                Path::new("/tmp/synthetic-ledger/quick/q-20261129-8f3k/.pending-1.txt")
            ),
            None
        );
        assert_eq!(
            classify_ledger_path(
                root,
                Path::new("/tmp/synthetic-ledger/quick/q-20261129-8f3k/send.lock")
            ),
            None
        );
        assert_eq!(
            classify_ledger_path(root, Path::new("/tmp/synthetic-ledger/config.json")),
            Some("other")
        );

        // Ignored paths (locks, temp atomic writes, caches)
        assert_eq!(
            classify_ledger_path(
                root,
                Path::new("/tmp/synthetic-ledger/cache/remote-states.json")
            ),
            None
        );
        assert_eq!(
            classify_ledger_path(
                root,
                Path::new("/tmp/synthetic-ledger/projects/dudu/deliver.lock")
            ),
            None
        );
        assert_eq!(
            classify_ledger_path(
                root,
                Path::new("/tmp/synthetic-ledger/tasks/.t-1.json.9912")
            ),
            None
        );
        assert_eq!(
            classify_ledger_path(root, Path::new("/tmp/synthetic-ledger/tmp/paste-1.png")),
            None
        );
    }

    #[tokio::test]
    async fn transcript_watcher_emits_session_changed_and_stops_after_unsubscribe() {
        use std::io::Write;

        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().to_path_buf();
        let ledger = home.join(".dudu");
        let claude_dir = home.join(".claude").join("projects").join("demo");
        std::fs::create_dir_all(&ledger).unwrap();
        std::fs::create_dir_all(&claude_dir).unwrap();

        let transcript = claude_dir.join("sess-alpha.jsonl");
        std::fs::write(&transcript, "{\"type\":\"user\",\"text\":\"hi\"}\n").unwrap();
        let initial_len = std::fs::metadata(&transcript).unwrap().len();

        let env = ResolvedEnv {
            home_dir: home.clone(),
            ledger_home: ledger.clone(),
            ..Default::default()
        };

        let bus = EventBus::new();
        let mut rx = bus.subscribe();
        let watcher = TranscriptWatcher::new(bus.clone());

        let info = watcher
            .subscribe(
                &env,
                "quick",
                "q-20260101-w1",
                Some(&transcript.to_string_lossy()),
                "ws-1",
            )
            .expect("subscribe should succeed for allowed ~/.claude transcript");
        assert_eq!(info.scope, "quick");
        assert_eq!(info.id, "q-20260101-w1");
        assert_eq!(info.offset, initial_len);
        assert_eq!(watcher.active_watches().len(), 1);

        // Give OS watcher a brief moment to settle before writing.
        tokio::time::sleep(Duration::from_millis(80)).await;

        // Append new turn to transcript
        let appended = "{\"type\":\"text\",\"text\":\"hello back\"}\n";
        {
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&transcript)
                .unwrap();
            f.write_all(appended.as_bytes()).unwrap();
            f.flush().unwrap();
        }
        let expected_len = initial_len + appended.len() as u64;

        let received = tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                if let Ok((_, GatewayEvent::SessionChanged { scope, id, offset })) = rx.recv().await
                {
                    if scope == "quick" && id == "q-20260101-w1" && offset == expected_len {
                        return (scope, id, offset);
                    }
                }
            }
        })
        .await
        .expect("TranscriptWatcher must publish SessionChanged with updated byte offset");
        assert_eq!(received.2, expected_len);

        // Unsubscribe owner -> active watches drop to 0 and subsequent writes emit nothing
        assert_eq!(watcher.unsubscribe_owner("ws-1"), 1);
        assert!(watcher.active_watches().is_empty());

        {
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&transcript)
                .unwrap();
            f.write_all(b"{\"type\":\"text\",\"text\":\"after unwatch\"}\n")
                .unwrap();
            f.flush().unwrap();
        }

        let no_event = tokio::time::timeout(Duration::from_millis(350), rx.recv()).await;
        assert!(
            no_event.is_err(),
            "no SessionChanged should be published after unsubscribe"
        );
    }

    #[tokio::test]
    async fn transcript_watcher_resolves_from_session_json_enforces_cap_and_rejects_outside_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().to_path_buf();
        let ledger = home.join(".dudu");
        let codex_dir = home.join(".codex").join("sessions");
        let outside_dir = home.join("outside-secrets");
        std::fs::create_dir_all(&codex_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let outside_file = outside_dir.join("private.txt");
        std::fs::write(&outside_file, "secret").unwrap();

        let qid = "q-20260101-auto1";
        let qdir = ledger.join("quick").join(qid);
        std::fs::create_dir_all(&qdir).unwrap();
        let auto_transcript = codex_dir.join("auto-1.jsonl");
        std::fs::write(&auto_transcript, "{\"type\":\"user\"}\n").unwrap();
        std::fs::write(
            qdir.join("session.json"),
            serde_json::json!({
                "id": qid,
                "agent_session": {
                    "kind": "codex",
                    "id": "sess-auto-1",
                    "path": auto_transcript.to_string_lossy()
                }
            })
            .to_string(),
        )
        .unwrap();

        let env = ResolvedEnv {
            home_dir: home.clone(),
            ledger_home: ledger.clone(),
            ..Default::default()
        };

        let watcher = TranscriptWatcher::new(EventBus::new());

        // 1. Outside path is rejected
        let err = watcher
            .subscribe(
                &env,
                "quick",
                qid,
                Some(&outside_file.to_string_lossy()),
                "tauri",
            )
            .unwrap_err();
        assert!(err.starts_with("access denied:"), "got: {err}");

        // 2. Omitting path auto-resolves from quick/<id>/session.json
        let info = watcher
            .subscribe(&env, "quick", qid, None, "tauri")
            .expect("should resolve transcript path from session.json");
        assert!(info.path.ends_with("auto-1.jsonl"));

        // 3. Eviction enforces MAX_TRANSCRIPT_WATCHES cap
        for i in 0..(MAX_TRANSCRIPT_WATCHES + 3) {
            let p = codex_dir.join(format!("cap-{i}.jsonl"));
            std::fs::write(&p, "{}\n").unwrap();
            watcher
                .subscribe(
                    &env,
                    "thread",
                    &format!("task-{i}"),
                    Some(&p.to_string_lossy()),
                    "tauri",
                )
                .unwrap();
        }
        assert_eq!(watcher.active_watches().len(), MAX_TRANSCRIPT_WATCHES);

        watcher.stop();
        assert!(watcher.active_watches().is_empty());
    }
}
