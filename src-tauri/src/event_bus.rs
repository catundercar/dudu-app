use std::collections::VecDeque;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::types::LedgerChangedEvent;

const DEFAULT_BROADCAST_CAPACITY: usize = 512;
const DEFAULT_REPLAY_CAPACITY: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum GatewayEvent {
    HcEvent(serde_json::Value),
    LedgerChanged(LedgerChangedEvent),
    SessionChanged {
        scope: String,
        id: String,
        offset: u64,
    },
    Workbench(serde_json::Value),
}

#[derive(Clone)]
pub struct EventBus {
    tx: broadcast::Sender<(u64, GatewayEvent)>,
    seq: Arc<AtomicU64>,
    replay: Arc<Mutex<VecDeque<(u64, GatewayEvent)>>>,
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new()
    }
}

impl EventBus {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(DEFAULT_BROADCAST_CAPACITY);
        Self {
            tx,
            seq: Arc::new(AtomicU64::new(0)),
            replay: Arc::new(Mutex::new(VecDeque::with_capacity(DEFAULT_REPLAY_CAPACITY))),
        }
    }

    pub fn current_seq(&self) -> u64 {
        self.seq.load(Ordering::SeqCst)
    }

    pub fn publish(&self, event: GatewayEvent) -> u64 {
        let next = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut buf) = self.replay.lock() {
            if buf.len() >= DEFAULT_REPLAY_CAPACITY {
                buf.pop_front();
            }
            buf.push_back((next, event.clone()));
        }
        let _ = self.tx.send((next, event));
        next
    }

    pub fn subscribe(&self) -> broadcast::Receiver<(u64, GatewayEvent)> {
        self.tx.subscribe()
    }

    /// Return buffered events strictly after `after_seq` and up to `max_seq` (inclusive),
    /// along with `missed = true` if any event in `(after_seq, max_seq]` was evicted from
    /// the replay buffer or if `after_seq > max_seq` (e.g. daemon restarted and seq reset).
    pub fn replay_since(&self, after_seq: u64, max_seq: u64) -> (Vec<(u64, GatewayEvent)>, bool) {
        if after_seq == 0 {
            return (Vec::new(), false);
        }
        if after_seq > max_seq {
            return (Vec::new(), true);
        }
        if after_seq == max_seq {
            return (Vec::new(), false);
        }
        let Ok(buf) = self.replay.lock() else {
            return (Vec::new(), true);
        };
        let events: Vec<(u64, GatewayEvent)> = buf
            .iter()
            .filter(|(s, _)| *s > after_seq && *s <= max_seq)
            .cloned()
            .collect();
        let expected_first = after_seq.saturating_add(1);
        let missed = match events.first() {
            Some((first_seq, _)) => *first_seq > expected_first,
            None => true,
        };
        (events, missed)
    }

    /// Return buffered events strictly after `after_seq` and up to `max_seq` (inclusive).
    pub fn events_since(&self, after_seq: u64, max_seq: u64) -> Vec<(u64, GatewayEvent)> {
        let Ok(buf) = self.replay.lock() else {
            return Vec::new();
        };
        buf.iter()
            .filter(|(s, _)| *s > after_seq && *s <= max_seq)
            .cloned()
            .collect()
    }
}

/// Spawn a background task onto the active Tokio runtime if inside one (e.g. `dudu-daemon`
/// or `#[tokio::test]`), falling back to Tauri's global async runtime (e.g. synchronous `setup`).
pub fn spawn_bg<F>(fut: F)
where
    F: Future<Output = ()> + Send + 'static,
{
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(fut);
    } else {
        tauri::async_runtime::spawn(fut);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn test_event_bus_monotonic_sequence_and_replay() {
        let bus = EventBus::new();
        assert_eq!(bus.current_seq(), 0);

        let mut rx = bus.subscribe();
        let s1 = bus.publish(GatewayEvent::HcEvent(json!({"method": "snapshot"})));
        let s2 = bus.publish(GatewayEvent::LedgerChanged(LedgerChangedEvent {
            kind: "tasks".to_string(),
            paths: vec!["/tmp/t1.json".to_string()],
        }));
        let s3 = bus.publish(GatewayEvent::SessionChanged {
            scope: "quick".to_string(),
            id: "q-20260101-test".to_string(),
            offset: 4096,
        });
        let s4 = bus.publish(GatewayEvent::Workbench(json!({
            "wpp": 1,
            "op": "open",
            "sessionId": "wb_test01",
            "url": "http://localhost:5173"
        })));

        assert_eq!(s1, 1);
        assert_eq!(s2, 2);
        assert_eq!(s3, 3);
        assert_eq!(s4, 4);
        assert_eq!(bus.current_seq(), 4);

        let (r1, ev1) = rx.recv().await.unwrap();
        assert_eq!(r1, 1);
        assert!(matches!(ev1, GatewayEvent::HcEvent(_)));

        let (r2, ev2) = rx.recv().await.unwrap();
        assert_eq!(r2, 2);
        assert!(matches!(ev2, GatewayEvent::LedgerChanged(_)));

        let (r3, ev3) = rx.recv().await.unwrap();
        assert_eq!(r3, 3);
        assert_eq!(
            ev3,
            GatewayEvent::SessionChanged {
                scope: "quick".to_string(),
                id: "q-20260101-test".to_string(),
                offset: 4096,
            }
        );

        let (r4, ev4) = rx.recv().await.unwrap();
        assert_eq!(r4, 4);
        assert!(matches!(ev4, GatewayEvent::Workbench(_)));

        let replay = bus.events_since(1, 4);
        assert_eq!(replay.len(), 3);
        assert_eq!(replay[0].0, 2);
        assert_eq!(replay[1].0, 3);
        assert_eq!(replay[2].0, 4);
    }

    #[test]
    fn test_replay_since_reports_missed_when_truncated_or_ahead() {
        let bus = EventBus::new();
        for idx in 0..260u64 {
            bus.publish(GatewayEvent::LedgerChanged(LedgerChangedEvent {
                kind: "quick".to_string(),
                paths: vec![format!("/tmp/q-{}.json", idx)],
            }));
        }
        assert_eq!(bus.current_seq(), 260);

        // Fresh client (after_seq = 0) never sets missed
        let (ev0, missed0) = bus.replay_since(0, 260);
        assert!(ev0.is_empty());
        assert!(!missed0);

        // Caught up
        let (ev_eq, missed_eq) = bus.replay_since(260, 260);
        assert!(ev_eq.is_empty());
        assert!(!missed_eq);

        // Within 256-event ring buffer (exact boundary: 5..=260 => 256 events)
        let (ev_exact, missed_exact) = bus.replay_since(4, 260);
        assert_eq!(ev_exact.len(), 256);
        assert_eq!(ev_exact.first().unwrap().0, 5);
        assert!(!missed_exact);

        // Truncated (seq 4 was evicted -> missed = true)
        let (ev_trunc, missed_trunc) = bus.replay_since(3, 260);
        assert!(missed_trunc);
        assert_eq!(ev_trunc.first().unwrap().0, 5);

        // Server restarted (client cursor ahead of current_seq -> missed = true)
        let (ev_ahead, missed_ahead) = bus.replay_since(300, 260);
        assert!(ev_ahead.is_empty());
        assert!(missed_ahead);
    }
}
