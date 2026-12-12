use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use serde_json::Value;
use tokio::sync::{watch, Mutex, RwLock};

use crate::event_bus::EventBus;
use crate::hc_client::HcRpcManager;
use crate::pmlib_bridge::{PmlibRpcManager, TokenQueryResult};
use crate::question_answer::QuestionAnswerCoordinator;
use crate::rpc_children::RpcChildren;
use crate::shell_env::{self, ResolvedEnv};
use crate::watcher::{LedgerWatcherManager, TranscriptWatcher};
use crate::workbench::WorkbenchManager;
use crate::workbench_pty::WorkbenchPtyManager;

/// Headless host services shared 100% identically between the `dudu-app` Tauri GUI,
/// the `dudu-daemon` headless CLI, and the Zero-Trust Axum Remote Gateway.
pub struct HostCore {
    pub event_bus: EventBus,
    shutdown: watch::Sender<bool>,
    pub(crate) rpc_children: Arc<RpcChildren>,
    pub env_cache: RwLock<Option<ResolvedEnv>>,
    pub env_init_lock: Mutex<()>,
    /// Fast interactive project queries (`events`, `tasks`, `log`, `session`, `change`, `library`, `memory`, `file`).
    pub pmlib_rpc: PmlibRpcManager,
    /// Separate heavy lane for global scans (`state`, `tokens`) so they never head-of-line block interactive queries.
    pub pmlib_heavy_rpc: PmlibRpcManager,
    pub(crate) remote_identity_warnings: Mutex<HashMap<String, String>>,
    pub(crate) state_identity_warning: Mutex<Option<String>>,
    /// Last local state read: (when, `state_generation` at the start of the read, value).
    pub state_cache: RwLock<Option<(Instant, u64, Value)>>,
    /// Bumped by `invalidate_state_cache` and by the ledger watcher before it
    /// publishes a change. A cached state read under an older generation is not
    /// served, here or in the gateway's cache.
    pub state_generation: Arc<AtomicU64>,
    pub(crate) remote_poll_backoff: std::sync::Mutex<crate::hc_client::RemotePollBackoff>,
    pub tokens_cache: RwLock<HashMap<String, (Instant, TokenQueryResult)>>,
    pub hc_rpc: HcRpcManager,
    pub question_answers: QuestionAnswerCoordinator,
    pub watcher: LedgerWatcherManager,
    pub transcript_watcher: TranscriptWatcher,
    pub workbench: Arc<WorkbenchManager>,
    pub workbench_pty: Arc<WorkbenchPtyManager>,
}

impl Default for HostCore {
    fn default() -> Self {
        Self::new()
    }
}

impl HostCore {
    pub fn new() -> Self {
        Self::with_shutdown(watch::channel(false).0)
    }

    pub(crate) fn with_shutdown(shutdown: watch::Sender<bool>) -> Self {
        let event_bus = EventBus::new();
        let children = Arc::new(RpcChildren::default());
        let state_generation = Arc::new(AtomicU64::new(0));
        Self {
            watcher: LedgerWatcherManager::new(event_bus.clone(), state_generation.clone()),
            transcript_watcher: TranscriptWatcher::new(event_bus.clone()),
            workbench: Arc::new(WorkbenchManager::new(event_bus.clone())),
            event_bus,
            shutdown,
            env_cache: RwLock::new(None),
            env_init_lock: Mutex::new(()),
            pmlib_rpc: PmlibRpcManager::with_children(children.clone()),
            pmlib_heavy_rpc: PmlibRpcManager::with_children(children.clone()),
            state_identity_warning: Mutex::new(None),
            remote_identity_warnings: Mutex::new(HashMap::new()),
            state_cache: RwLock::new(None),
            state_generation,
            remote_poll_backoff: std::sync::Mutex::new(Default::default()),
            tokens_cache: RwLock::new(HashMap::new()),
            hc_rpc: HcRpcManager::with_children(children.clone()),
            question_answers: QuestionAnswerCoordinator::default(),
            rpc_children: children,
            workbench_pty: Arc::new(WorkbenchPtyManager::new()),
        }
    }

    pub fn new_arc() -> Arc<Self> {
        Arc::new(Self::new())
    }

    pub fn new_with_env(env: ResolvedEnv) -> Arc<Self> {
        let mut core = Self::new();
        core.workbench.set_resolved_env(env.clone());
        *core.env_cache.get_mut() = Some(env);
        Arc::new(core)
    }

    pub async fn get_env(&self) -> ResolvedEnv {
        if let Some(cached) = self.env_cache.read().await.clone() {
            return cached;
        }
        let _guard = self.env_init_lock.lock().await;
        if let Some(cached) = self.env_cache.read().await.clone() {
            return cached;
        }
        let resolved = shell_env::resolve_environment().await;
        if resolved.ledger_home.is_dir() {
            self.watcher.ensure_watching(&resolved.ledger_home);
        }
        self.workbench.set_resolved_env(resolved.clone());
        *self.env_cache.write().await = Some(resolved.clone());
        resolved
    }

    pub async fn refresh_env(&self) -> ResolvedEnv {
        let _guard = self.env_init_lock.lock().await;
        let resolved = shell_env::resolve_environment().await;
        if resolved.ledger_home.is_dir() {
            self.watcher.ensure_watching(&resolved.ledger_home);
        }
        self.workbench.set_resolved_env(resolved.clone());
        *self.env_cache.write().await = Some(resolved.clone());
        resolved
    }

    /// Returns cached env if both `hc` and `pmlib` were found, otherwise re-probes
    /// so installing tools while running works seamlessly.
    pub async fn get_or_refresh_bootstrap_env(&self) -> ResolvedEnv {
        if let Some(cached) = self.env_cache.read().await.clone() {
            let pmlib_ok = cached
                .python
                .as_ref()
                .map(|p| p.pmlib_available)
                .unwrap_or(false);
            if cached.hc_path.is_some() && pmlib_ok {
                return cached;
            }
        }
        self.refresh_env().await
    }

    pub fn state_generation(&self) -> u64 {
        self.state_generation.load(Ordering::SeqCst)
    }

    pub async fn invalidate_state_cache(&self) {
        self.state_generation.fetch_add(1, Ordering::SeqCst);
        *self.state_cache.write().await = None;
    }

    pub(crate) async fn until_shutdown<T>(
        &self,
        read: impl Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        let mut shutdown = self.shutdown.subscribe();
        tokio::select! {
            biased;
            _ = shutdown.wait_for(|stopping| *stopping) => Err("host is shutting down".into()),
            result = read => result,
        }
    }

    pub(crate) fn terminate_rpc_children(&self) -> impl Future<Output = ()> + Send + 'static {
        self.shutdown.send_replace(true);
        let children = self.rpc_children.terminate();
        async move {
            for child in children {
                if let Err(error) = child.wait().await {
                    eprintln!("failed to reap RPC child: {error}");
                }
            }
        }
    }

    pub async fn cleanup_children(&self) {
        self.workbench.close_all_native_views().await;
        self.workbench_pty.close_all();
        self.terminate_rpc_children().await;
        self.transcript_watcher.stop();
        self.watcher.stop();
    }
}
