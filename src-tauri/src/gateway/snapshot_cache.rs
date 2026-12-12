//! In-memory cache for the gateway's snapshot endpoints (`/state`, `/tokens`,
//! `/remote-states`).
//!
//! - **Fresh**: a value younger than `fresh_for` is returned as is.
//! - **Stale-while-revalidate**: a value younger than `fresh_for + stale_for` is
//!   returned at once while one background load replaces it.
//! - **Single flight**: concurrent requests for the same key share one load, which
//!   runs in its own task, so a client that disconnects does not cancel it.
//! - **Invalidation**: `invalidate()` (or a bump of the external generation, such
//!   as `HostCore::invalidate_state_cache`) makes every cached value and every
//!   load already running count as old. The next request waits for a new load
//!   and never joins one that started before the invalidation.

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::watch;
use tokio::time::Instant;

use crate::event_bus::spawn_bg;

type Outcome<V> = Option<Result<V, String>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Generation {
    own: u64,
    external: u64,
}

struct Cached<V> {
    at: Instant,
    generation: Generation,
    flight: u64,
    value: V,
}

struct Flight<V> {
    id: u64,
    generation: Generation,
    forced: bool,
    rx: watch::Receiver<Outcome<V>>,
}

struct Slot<V> {
    cached: Option<Cached<V>>,
    flight: Option<Flight<V>>,
    last_demand: Option<Instant>,
}

impl<V> Default for Slot<V> {
    fn default() -> Self {
        Self {
            cached: None,
            flight: None,
            last_demand: None,
        }
    }
}

pub struct SnapshotCache<V> {
    fresh_for: Duration,
    stale_for: Duration,
    own_generation: AtomicU64,
    external_generation: Option<Arc<AtomicU64>>,
    next_flight: AtomicU64,
    slots: Mutex<HashMap<String, Slot<V>>>,
}

enum Plan<V> {
    Ready(V),
    Wait(u64, watch::Receiver<Outcome<V>>),
}

impl<V: Clone + Send + Sync + 'static> SnapshotCache<V> {
    pub fn new(fresh_for: Duration, stale_for: Duration) -> Self {
        Self {
            fresh_for,
            stale_for,
            own_generation: AtomicU64::new(0),
            external_generation: None,
            next_flight: AtomicU64::new(0),
            slots: Mutex::new(HashMap::new()),
        }
    }

    /// Also treat everything as old whenever `generation` changes.
    pub fn with_external_generation(mut self, generation: Arc<AtomicU64>) -> Self {
        self.external_generation = Some(generation);
        self
    }

    fn generation(&self) -> Generation {
        Generation {
            own: self.own_generation.load(Ordering::SeqCst),
            external: self
                .external_generation
                .as_ref()
                .map_or(0, |g| g.load(Ordering::SeqCst)),
        }
    }

    pub fn invalidate(&self) {
        self.own_generation.fetch_add(1, Ordering::SeqCst);
    }

    /// Value for `key`: fresh or stale from memory, otherwise from a shared load.
    /// Records the request as demand for `demanded_within`.
    pub async fn get<F, Fut>(self: &Arc<Self>, key: &str, loader: F) -> Result<V, String>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, String>> + Send + 'static,
    {
        self.lookup(key, loader, false).await
    }

    /// Skip the cached value and wait for a new load (a client's `force=true`).
    /// Concurrent forced requests share one load.
    pub async fn get_forced<F, Fut>(self: &Arc<Self>, key: &str, loader: F) -> Result<V, String>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, String>> + Send + 'static,
    {
        self.lookup(key, loader, true).await
    }

    /// Start a load for `key` unless one for the current generation is running.
    /// Used for warm-up and background refresh; does not count as demand.
    pub fn refresh_in_background<F, Fut>(self: &Arc<Self>, key: &str, loader: F)
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, String>> + Send + 'static,
    {
        let generation = self.generation();
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        let slot = slots.entry(key.to_string()).or_default();
        if !Self::has_live_flight(slot, generation) {
            self.start_flight(slot, key, generation, false, loader);
        }
    }

    /// Whether a client asked for `key` within `window`.
    pub fn demanded_within(&self, key: &str, window: Duration) -> bool {
        let slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        slots
            .get(key)
            .and_then(|s| s.last_demand)
            .is_some_and(|at| at.elapsed() <= window)
    }

    fn has_live_flight(slot: &Slot<V>, generation: Generation) -> bool {
        slot.flight.as_ref().is_some_and(|f| {
            // A sender dropped without a result (the load task panicked) is dead.
            f.generation == generation && f.rx.has_changed().is_ok()
        })
    }

    async fn lookup<F, Fut>(self: &Arc<Self>, key: &str, loader: F, forced: bool) -> Result<V, String>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, String>> + Send + 'static,
    {
        let plan = {
            let now = Instant::now();
            let generation = self.generation();
            let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
            let slot = slots.entry(key.to_string()).or_default();
            slot.last_demand = Some(now);

            let cached = if forced {
                None
            } else {
                slot.cached
                    .as_ref()
                    .filter(|c| c.generation == generation)
                    .map(|c| (now.saturating_duration_since(c.at), c.value.clone()))
            };

            match cached {
                Some((age, value)) if age < self.fresh_for => Plan::Ready(value),
                Some((age, value)) if age < self.fresh_for + self.stale_for => {
                    if !Self::has_live_flight(slot, generation) {
                        self.start_flight(slot, key, generation, false, loader);
                    }
                    Plan::Ready(value)
                }
                _ => {
                    let joinable = slot.flight.as_ref().filter(|f| {
                        f.generation == generation
                            && f.rx.has_changed().is_ok()
                            && (!forced || f.forced)
                    });
                    match joinable {
                        Some(f) => Plan::Wait(f.id, f.rx.clone()),
                        None => {
                            let (id, rx) = self.start_flight(slot, key, generation, forced, loader);
                            Plan::Wait(id, rx)
                        }
                    }
                }
            }
        };

        match plan {
            Plan::Ready(value) => Ok(value),
            Plan::Wait(id, mut rx) => {
                let outcome = rx.wait_for(Option::is_some).await.map(|o| o.clone());
                match outcome {
                    Ok(Some(result)) => result,
                    _ => {
                        self.clear_flight(key, id);
                        Err("snapshot load stopped before it finished".to_string())
                    }
                }
            }
        }
    }

    fn start_flight<F, Fut>(
        self: &Arc<Self>,
        slot: &mut Slot<V>,
        key: &str,
        generation: Generation,
        forced: bool,
        loader: F,
    ) -> (u64, watch::Receiver<Outcome<V>>)
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, String>> + Send + 'static,
    {
        let id = self.next_flight.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = watch::channel(None);
        slot.flight = Some(Flight {
            id,
            generation,
            forced,
            rx: rx.clone(),
        });
        let load = loader();
        let cache = Arc::clone(self);
        let key = key.to_string();
        spawn_bg(async move {
            let result = load.await;
            cache.finish_flight(&key, id, generation, &result);
            let _ = tx.send(Some(result));
        });
        (id, rx)
    }

    fn finish_flight(&self, key: &str, id: u64, generation: Generation, result: &Result<V, String>) {
        let current = self.generation();
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        let Some(slot) = slots.get_mut(key) else {
            return;
        };
        if slot.flight.as_ref().is_some_and(|f| f.id == id) {
            slot.flight = None;
        }
        // A failed load keeps the previous value; a load from before an
        // invalidation, or older than the stored value, is not stored.
        let Ok(value) = result else {
            return;
        };
        if generation != current {
            return;
        }
        let newer = slot
            .cached
            .as_ref()
            .is_none_or(|c| c.generation != generation || c.flight < id);
        if newer {
            slot.cached = Some(Cached {
                at: Instant::now(),
                generation,
                flight: id,
                value: value.clone(),
            });
        }
    }

    fn clear_flight(&self, key: &str, id: u64) {
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = slots.get_mut(key) {
            if slot.flight.as_ref().is_some_and(|f| f.id == id) {
                slot.flight = None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    const FRESH: Duration = Duration::from_secs(1);
    const STALE: Duration = Duration::from_secs(10);
    const LOAD: Duration = Duration::from_millis(200);

    /// A loader that counts calls, takes `LOAD`, and returns `prefix-<call>`.
    fn counting(
        calls: &Arc<AtomicUsize>,
        prefix: &'static str,
    ) -> impl FnOnce() -> std::pin::Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        let calls = calls.clone();
        move || {
            Box::pin(async move {
                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                tokio::time::sleep(LOAD).await;
                Ok(format!("{prefix}-{n}"))
            })
        }
    }

    fn failing() -> impl FnOnce() -> std::pin::Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        || Box::pin(async { Err("peer unreachable".to_string()) })
    }

    async fn settle() {
        // Let background loads (which sleep `LOAD`) finish.
        tokio::time::sleep(LOAD * 2).await;
    }

    #[tokio::test(start_paused = true)]
    async fn fresh_hit_does_not_reload() {
        let cache = Arc::new(SnapshotCache::<String>::new(FRESH, STALE));
        let calls = Arc::new(AtomicUsize::new(0));
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-1");
        tokio::time::advance(Duration::from_millis(500)).await;
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-1");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        // Keys are independent.
        assert_eq!(cache.get("other", counting(&calls, "o")).await.unwrap(), "o-2");
    }

    #[tokio::test(start_paused = true)]
    async fn stale_value_is_served_at_once_while_one_refresh_runs() {
        let cache = Arc::new(SnapshotCache::<String>::new(FRESH, STALE));
        let calls = Arc::new(AtomicUsize::new(0));
        cache.get("k", counting(&calls, "v")).await.unwrap();
        tokio::time::advance(Duration::from_secs(3)).await;

        let started = Instant::now();
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-1");
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-1");
        assert_eq!(started.elapsed(), Duration::ZERO, "stale hit must not wait for the load");
        settle().await;
        assert_eq!(calls.load(Ordering::SeqCst), 2, "one background refresh for both requests");
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-2");
    }

    #[tokio::test(start_paused = true)]
    async fn value_past_the_stale_window_waits_for_a_new_load() {
        let cache = Arc::new(SnapshotCache::<String>::new(FRESH, STALE));
        let calls = Arc::new(AtomicUsize::new(0));
        cache.get("k", counting(&calls, "v")).await.unwrap();
        tokio::time::advance(FRESH + STALE + Duration::from_secs(1)).await;
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-2");
    }

    #[tokio::test(start_paused = true)]
    async fn concurrent_misses_share_one_load() {
        let cache = Arc::new(SnapshotCache::<String>::new(FRESH, STALE));
        let calls = Arc::new(AtomicUsize::new(0));
        let mut set = tokio::task::JoinSet::new();
        for _ in 0..16 {
            let cache = cache.clone();
            let calls = calls.clone();
            set.spawn(async move { cache.get("k", counting(&calls, "v")).await });
        }
        while let Some(res) = set.join_next().await {
            assert_eq!(res.unwrap().unwrap(), "v-1");
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_cancelled_request_does_not_cancel_the_shared_load() {
        let cache = Arc::new(SnapshotCache::<String>::new(FRESH, STALE));
        let calls = Arc::new(AtomicUsize::new(0));
        let first = {
            let cache = cache.clone();
            let calls = calls.clone();
            tokio::spawn(async move { cache.get("k", counting(&calls, "v")).await })
        };
        tokio::time::sleep(Duration::from_millis(10)).await;
        first.abort();
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-1");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn invalidation_forces_a_new_load_and_drops_loads_already_running() {
        let ext = Arc::new(AtomicU64::new(0));
        let cache = Arc::new(SnapshotCache::<String>::new(FRESH, STALE).with_external_generation(ext.clone()));
        let calls = Arc::new(AtomicUsize::new(0));
        cache.get("k", counting(&calls, "v")).await.unwrap();

        // Own invalidation: a fresh value is no longer served.
        cache.invalidate();
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-2");

        // External bump (e.g. a write) while a load is running: the next request
        // must not join that load, and its result must not be stored.
        tokio::time::advance(FRESH + STALE + Duration::from_secs(1)).await;
        let early = {
            let cache = cache.clone();
            let calls = calls.clone();
            tokio::spawn(async move { cache.get("k", counting(&calls, "v")).await })
        };
        tokio::time::sleep(Duration::from_millis(10)).await;
        ext.fetch_add(1, Ordering::SeqCst);
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-4");
        assert_eq!(early.await.unwrap().unwrap(), "v-3");
        settle().await;
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-4");
        assert_eq!(calls.load(Ordering::SeqCst), 4);
    }

    #[tokio::test(start_paused = true)]
    async fn forced_requests_skip_the_cache_and_share_one_load() {
        let cache = Arc::new(SnapshotCache::<String>::new(FRESH, STALE));
        let calls = Arc::new(AtomicUsize::new(0));
        cache.get("k", counting(&calls, "v")).await.unwrap();
        let (a, b) = tokio::join!(
            cache.get_forced("k", counting(&calls, "v")),
            cache.get_forced("k", counting(&calls, "v"))
        );
        assert_eq!(a.unwrap(), "v-2");
        assert_eq!(b.unwrap(), "v-2");
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-2");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn errors_reach_waiters_but_a_failed_refresh_keeps_the_stale_value() {
        let cache = Arc::new(SnapshotCache::<String>::new(FRESH, STALE));
        assert_eq!(cache.get("k", failing()).await.unwrap_err(), "peer unreachable");

        let calls = Arc::new(AtomicUsize::new(0));
        cache.get("k", counting(&calls, "v")).await.unwrap();
        tokio::time::advance(Duration::from_secs(3)).await;
        assert_eq!(cache.get("k", failing()).await.unwrap(), "v-1");
        settle().await;
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-1");
    }

    #[tokio::test(start_paused = true)]
    async fn background_refresh_warms_without_counting_as_demand() {
        let cache = Arc::new(SnapshotCache::<String>::new(FRESH, STALE));
        let calls = Arc::new(AtomicUsize::new(0));
        cache.refresh_in_background("k", counting(&calls, "v"));
        cache.refresh_in_background("k", counting(&calls, "v"));
        assert!(!cache.demanded_within("k", Duration::from_secs(60)));
        settle().await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let started = Instant::now();
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-1");
        assert_eq!(started.elapsed(), Duration::ZERO);
        assert!(cache.demanded_within("k", Duration::from_secs(60)));
        tokio::time::advance(Duration::from_secs(61)).await;
        assert!(!cache.demanded_within("k", Duration::from_secs(60)));
    }

    #[tokio::test(start_paused = true)]
    async fn a_load_that_panics_does_not_wedge_the_key() {
        let cache = Arc::new(SnapshotCache::<String>::new(FRESH, STALE));
        let panicking = || -> std::pin::Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
            Box::pin(async { panic!("loader bug") })
        };
        assert!(cache.get("k", panicking).await.is_err());
        let calls = Arc::new(AtomicUsize::new(0));
        assert_eq!(cache.get("k", counting(&calls, "v")).await.unwrap(), "v-1");
    }
}
