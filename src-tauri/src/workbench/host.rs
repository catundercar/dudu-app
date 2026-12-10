//! Platform-agnostic `PageHost` abstraction decoupling `WorkbenchManager` (shared with
//! `dudu-daemon` and unit tests) from the desktop native child WebView host.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::workbench::protocol::{BoundsRect, PageSession, WppError};

pub type HostFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeCapabilities {
    pub supported: bool,
    pub platform: String,
    pub engine: String,
    pub isolated_world: bool,
}

impl Default for NativeCapabilities {
    fn default() -> Self {
        Self {
            supported: false,
            platform: std::env::consts::OS.to_string(),
            engine: "none".to_string(),
            isolated_world: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ScreenshotCapture {
    pub png_bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// Host-side execution backend for Layer 2 WPP operations and native child WebView lifecycle.
pub trait PageHost: Send + Sync {
    fn capabilities(&self) -> NativeCapabilities;

    /// Ensures the native child WebView exists for `session`, updates its viewport bounds and
    /// visibility, and navigates to the session's target URL if newly created or changed.
    ///
    /// `sync_seq` is a monotonic generation number from the frontend; stale out-of-order calls
    /// with `sync_seq > 0` older than the last applied sequence MUST be ignored.
    fn sync_view<'a>(
        &'a self,
        session: &'a PageSession,
        bounds: BoundsRect,
        visible: bool,
        sync_seq: u64,
    ) -> HostFuture<'a, Result<(), WppError>>;

    /// Hides the native child WebView for `session_id` without destroying its page state.
    /// Stale `sync_seq` older than the last applied sequence MUST be dropped.
    fn hide_view<'a>(
        &'a self,
        session_id: &'a str,
        sync_seq: u64,
    ) -> HostFuture<'a, Result<(), WppError>>;

    /// Hides all active native child WebViews (e.g. panel collapsed or global modal open).
    fn hide_all<'a>(&'a self, sync_seq: u64) -> HostFuture<'a, Result<(), WppError>>;

    /// Navigates an existing native child WebView to the session's current URL/previewUrl.
    fn navigate_view<'a>(&'a self, session: &'a PageSession) -> HostFuture<'a, Result<(), WppError>>;

    /// Reloads an existing native child WebView.
    fn reload_view<'a>(
        &'a self,
        session_id: &'a str,
        hard: bool,
    ) -> HostFuture<'a, Result<(), WppError>>;

    /// Sets independent page zoom scale factor (e.g. `0.5..=2.0`) on the child WebView
    /// without affecting the host application window.
    fn set_zoom<'a>(
        &'a self,
        _session_id: &'a str,
        _zoom: f64,
    ) -> HostFuture<'a, Result<(), WppError>> {
        Box::pin(async { Ok(()) })
    }

    /// Clears cached browsing data for a native child WebView session.
    fn clear_cache<'a>(
        &'a self,
        _session_id: &'a str,
    ) -> HostFuture<'a, Result<(), WppError>> {
        Box::pin(async { Ok(()) })
    }

    /// Destroys the native child WebView for `session_id`.
    fn close_view<'a>(&'a self, session_id: &'a str) -> HostFuture<'a, Result<(), WppError>>;

    /// Destroys all native child WebViews on app shutdown.
    fn close_all<'a>(&'a self) -> HostFuture<'a, Result<(), WppError>>;

    /// Returns the real live URL currently loaded in the child WebView (including redirects and
    /// SPA `history.pushState`/`replaceState`), or `None` if unavailable.
    fn current_url<'a>(
        &'a self,
        session_id: &'a str,
    ) -> HostFuture<'a, Result<Option<String>, WppError>>;

    /// Executes a `dudu-page-runtime.js` operation inside the isolated content world.
    fn eval_runtime<'a>(
        &'a self,
        session_id: &'a str,
        op: &'a str,
        args: Value,
        timeout: Duration,
    ) -> HostFuture<'a, Result<Value, WppError>>;

    /// Captures a PNG screenshot of the viewport (or an optional clipped element rect).
    fn take_screenshot<'a>(
        &'a self,
        session_id: &'a str,
        clip: Option<BoundsRect>,
        timeout: Duration,
    ) -> HostFuture<'a, Result<ScreenshotCapture, WppError>>;

    /// Returns whether a live native child WebView currently exists for `session_id`.
    fn has_view(&self, session_id: &str) -> bool;
}
