//! Desktop native child WKWebView host (D1) for `dudu-app`.
//!
//! On macOS (`cfg(target_os = "macos")`):
//! - Uses Tauri v2 `Window::add_child` (`unstable` feature) to attach an isolated child
//!   `WKWebView` anchored to the desktop `BrowserTabView` viewport rectangle.
//! - Immediately strips Tauri's default injected scripts (`__TAURI_INTERNALS__`, `isTauri`,
//!   `window.ipc`) and removes the `ipc` script message handler BEFORE navigating to any
//!   target URL, so controlled child pages NEVER receive Tauri IPC access.
//! - Injects `dudu-page-runtime.js` into a dedicated isolated `WKContentWorld`
//!   (`dudu.workbench.runtime`) and registers `duduWb` message handler strictly inside that
//!   isolated world for trusted human-input takeover notifications.
//! - Injects a tiny zero-global `page-console-hook.js` at document-start in `pageWorld`
//!   that forwards console logs across worlds via `ErrorEvent(secretChannel, { message })`.
//! - Enforces D3 navigation policy in Rust via `on_navigation` (including redirects).
//! - Captures PNG screenshots natively via `WKWebView.takeSnapshotWithConfiguration:`.
//!
//! On non-macOS desktop targets, provides a clean `host_unsupported` stub so cross-platform
//! builds and `dudu-daemon` stay warning-free and graceful.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Weak};
use std::time::Duration;

use serde_json::Value;
use tauri::AppHandle;

use crate::workbench::host::{HostFuture, NativeCapabilities, PageHost, ScreenshotCapture};
use crate::workbench::protocol::{BoundsRect, PageSession, WppError, WppErrorCode};
use crate::workbench::WorkbenchManager;

pub(crate) const MIN_NATIVE_ZOOM: f64 = 0.35;
pub(crate) const MAX_NATIVE_ZOOM: f64 = 3.0;

pub(crate) fn clamp_native_zoom(zoom: f64) -> f64 {
    if !zoom.is_finite() || zoom <= 0.0 {
        return 1.0;
    }
    let clamped = zoom.clamp(MIN_NATIVE_ZOOM, MAX_NATIVE_ZOOM);
    (clamped * 1000.0).round() / 1000.0
}

/// Desired target state for a per-session native child WKWebView, tracked even BEFORE the
/// view is created so concurrent `show`/`hide`/`resize`/`zoom` calls serialize creation and
/// converge cleanly to the highest-`syncSeq` state without duplicate-label errors or stale hides.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct DesiredViewState {
    pub(crate) seq: u64,
    pub(crate) bounds: Option<BoundsRect>,
    pub(crate) visible: bool,
    pub(crate) target_url: Option<String>,
    pub(crate) zoom: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SyncIntentDecision {
    /// Stale `syncSeq` superseded by a newer per-session or global hide/sync; drop completely.
    Stale,
    /// First creation is already in flight for this session; desired state was updated and the
    /// active creator will converge to it once creation completes (do NOT create a duplicate view).
    CoalescedIntoInFlightCreate,
    /// Caller should proceed to update the existing view or start serialized first creation.
    Proceed,
}

/// Tracks the highest observed frontend `syncSeq` and desired target state per session,
/// global `hide_all` watermark, and in-flight first-creation locks.
#[derive(Debug, Default)]
pub(crate) struct SyncSeqGuard {
    desired: HashMap<String, DesiredViewState>,
    global_hide_seq: u64,
    creating: HashSet<String>,
}

impl SyncSeqGuard {
    pub(crate) fn effective_floor(&self, session_id: &str) -> u64 {
        let sess_seq = self.desired.get(session_id).map(|d| d.seq).unwrap_or(0);
        sess_seq.max(self.global_hide_seq)
    }

    pub(crate) fn desired_state(&self, session_id: &str) -> Option<DesiredViewState> {
        let mut st = self.desired.get(session_id)?.clone();
        if self.global_hide_seq > st.seq {
            st.seq = self.global_hide_seq;
            st.visible = false;
        }
        Some(st)
    }

    pub(crate) fn latest_visible(&self, session_id: &str) -> bool {
        self.desired_state(session_id)
            .map(|d| d.visible)
            .unwrap_or(false)
    }

    /// Records a `sync_view` intent (`seq`, `bounds`, `visible`, `target_url`).
    /// - Drops stale calls (`sync_seq < effective_floor`).
    /// - Merges concurrent calls during an in-flight first creation into `desired` so the creator
    ///   converges directly to the latest width/bounds/visibility without duplicate-label races.
    pub(crate) fn record_sync_intent(
        &mut self,
        session_id: &str,
        sync_seq: u64,
        bounds: BoundsRect,
        visible: bool,
        target_url: String,
    ) -> SyncIntentDecision {
        let floor = self.effective_floor(session_id);
        if sync_seq > 0 && sync_seq < floor {
            return SyncIntentDecision::Stale;
        }
        let next_seq = if sync_seq > 0 {
            sync_seq
        } else {
            floor
        };
        let prev_zoom = self
            .desired
            .get(session_id)
            .map(|d| d.zoom)
            .unwrap_or(1.0);
        self.desired.insert(
            session_id.to_string(),
            DesiredViewState {
                seq: next_seq,
                bounds: Some(bounds),
                visible,
                target_url: Some(target_url),
                zoom: prev_zoom,
            },
        );
        if self.creating.contains(session_id) {
            SyncIntentDecision::CoalescedIntoInFlightCreate
        } else {
            SyncIntentDecision::Proceed
        }
    }

    pub(crate) fn begin_create(&mut self, session_id: &str) -> bool {
        self.creating.insert(session_id.to_string())
    }

    pub(crate) fn abort_create(&mut self, session_id: &str) {
        self.creating.remove(session_id);
    }

    /// Completes an in-flight first creation and returns the latest desired target state to
    /// converge to (or `None` if the session was closed while creation was running).
    pub(crate) fn finish_create(&mut self, session_id: &str) -> Option<DesiredViewState> {
        self.creating.remove(session_id);
        self.desired_state(session_id)
    }

    /// Convenience helper retained for direct unit tests of sequence ordering.
    #[cfg(test)]
    pub(crate) fn accept_sync(&mut self, session_id: &str, sync_seq: u64) -> bool {
        let floor = self.effective_floor(session_id);
        if sync_seq > 0 && sync_seq < floor {
            return false;
        }
        let entry = self
            .desired
            .entry(session_id.to_string())
            .or_insert_with(|| DesiredViewState {
                seq: 0,
                bounds: None,
                visible: true,
                target_url: None,
                zoom: 1.0,
            });
        if sync_seq > 0 {
            entry.seq = sync_seq;
        }
        entry.visible = true;
        true
    }

    /// Records a per-session `hide(sync_seq)` EVEN IF no child WebView exists yet for `session_id`.
    /// Returns `true` if this hide is current (not older than an already-applied seq).
    pub(crate) fn accept_hide(&mut self, session_id: &str, sync_seq: u64) -> bool {
        let cur = self.desired.get(session_id).map(|d| d.seq).unwrap_or(0);
        if sync_seq > 0 && sync_seq < cur {
            return false;
        }
        let entry = self
            .desired
            .entry(session_id.to_string())
            .or_insert_with(|| DesiredViewState {
                seq: 0,
                bounds: None,
                visible: false,
                target_url: None,
                zoom: 1.0,
            });
        if sync_seq > 0 {
            entry.seq = sync_seq;
        }
        entry.visible = false;
        true
    }

    /// Advances the global `hide_all` watermark and marks all non-newer desired states hidden.
    pub(crate) fn advance_global_hide(&mut self, sync_seq: u64) {
        if sync_seq > self.global_hide_seq {
            self.global_hide_seq = sync_seq;
        }
        for state in self.desired.values_mut() {
            if sync_seq == 0 || state.seq <= sync_seq {
                if sync_seq > state.seq {
                    state.seq = sync_seq;
                }
                state.visible = false;
            }
        }
    }

    pub(crate) fn accept_global_hide_for(&mut self, session_id: &str, sync_seq: u64) -> bool {
        if sync_seq == 0 {
            if let Some(st) = self.desired.get_mut(session_id) {
                st.visible = false;
            }
            return true;
        }
        let cur = self.desired.get(session_id).map(|d| d.seq).unwrap_or(0);
        if sync_seq < cur {
            return false;
        }
        let entry = self
            .desired
            .entry(session_id.to_string())
            .or_insert_with(|| DesiredViewState {
                seq: 0,
                bounds: None,
                visible: false,
                target_url: None,
                zoom: 1.0,
            });
        entry.seq = sync_seq;
        entry.visible = false;
        true
    }

    /// Updates desired independent zoom for `session_id` (even before first creation)
    /// and returns the normalized clamped zoom factor.
    pub(crate) fn set_zoom(&mut self, session_id: &str, zoom: f64) -> f64 {
        let clamped = clamp_native_zoom(zoom);
        let entry = self
            .desired
            .entry(session_id.to_string())
            .or_insert_with(|| DesiredViewState {
                seq: 0,
                bounds: None,
                visible: false,
                target_url: None,
                zoom: 1.0,
            });
        entry.zoom = clamped;
        clamped
    }

    #[cfg(test)]
    pub(crate) fn desired_zoom(&self, session_id: &str) -> f64 {
        self.desired
            .get(session_id)
            .map(|d| d.zoom)
            .unwrap_or(1.0)
    }

    /// Re-checks whether a newer hide/sync superseded `sync_seq`.
    #[cfg(test)]
    pub(crate) fn is_superseded(&self, session_id: &str, sync_seq: u64) -> bool {
        sync_seq > 0 && sync_seq < self.effective_floor(session_id)
    }

    pub(crate) fn remove_session(&mut self, session_id: &str) {
        self.desired.remove(session_id);
        self.creating.remove(session_id);
    }

    pub(crate) fn clear(&mut self) {
        self.desired.clear();
        self.creating.clear();
    }
}

#[cfg(target_os = "macos")]
mod macos_impl {
    use super::*;

    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::time::Instant;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{define_class, msg_send, DefinedClass, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_foundation::{NSDictionary, NSError, NSString};
    use objc2_web_kit::{
        WKContentWorld, WKScriptMessage, WKScriptMessageHandler, WKSnapshotConfiguration,
        WKUserScript, WKUserScriptInjectionTime, WKWebView,
    };
    use rand::RngCore;
    use tauri::{LogicalPosition, LogicalSize, Manager, Rect, Url, Webview, WebviewBuilder, WebviewUrl};
    use tokio::sync::oneshot;

    use crate::workbench::policy::is_native_navigation_allowed;

    const ISOLATED_WORLD_NAME: &str = "dudu.workbench.runtime";
    const ISOLATED_MSG_HANDLER_NAME: &str = "duduWb";
    const MAX_LIVE_CHILD_WEBVIEWS: usize = 4;

    const PAGE_CONSOLE_HOOK_TEMPLATE: &str =
        include_str!("../../../src/workbench-runtime/page-console-hook.js");
    const PAGE_RUNTIME_TEMPLATE: &str =
        include_str!("../../../src/workbench-runtime/dudu-page-runtime.js");

    fn child_label_for(session_id: &str) -> String {
        let safe: String = session_id
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        format!("wb-{safe}")
    }

    fn generate_channel_token() -> String {
        let mut bytes = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut bytes);
        let mut out = String::with_capacity(42);
        out.push_str("dudu_wb_c_");
        for b in bytes {
            out.push_str(&format!("{:02x}", b));
        }
        out
    }

    fn effective_navigation_url(session: &PageSession) -> Result<Url, WppError> {
        let target = session
            .preview_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(session.url.trim());
        Url::parse(target).map_err(|e| {
            WppError::new(
                WppErrorCode::InvalidRequest,
                format!("invalid navigation URL '{target}': {e}"),
            )
        })
    }

    fn sanitize_bounds(bounds: &BoundsRect) -> Option<Rect> {
        if !bounds.x.is_finite()
            || !bounds.y.is_finite()
            || !bounds.width.is_finite()
            || !bounds.height.is_finite()
        {
            return None;
        }
        let w = bounds.width.round().max(0.0);
        let h = bounds.height.round().max(0.0);
        if w < 1.0 || h < 1.0 {
            return None;
        }
        Some(Rect {
            position: LogicalPosition::new(bounds.x.round(), bounds.y.round()).into(),
            size: LogicalSize::new(w, h).into(),
        })
    }

    struct WbMessageHandlerIvars {
        session_id: String,
        manager: Weak<WorkbenchManager>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = WbMessageHandlerIvars]
        struct DuduWbMessageHandler;

        unsafe impl NSObjectProtocol for DuduWbMessageHandler {}

        unsafe impl WKScriptMessageHandler for DuduWbMessageHandler {
            #[unsafe(method(userContentController:didReceiveScriptMessage:))]
            fn did_receive_script_message(
                &self,
                _user_content_controller: &objc2_web_kit::WKUserContentController,
                message: &WKScriptMessage,
            ) {
                let ivars = self.ivars();
                let Some(mgr) = ivars.manager.upgrade() else {
                    return;
                };
                let body = unsafe { message.body() };
                let Some(ns_str) = body.downcast_ref::<NSString>() else {
                    return;
                };
                let raw = ns_str.to_string();
                let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                    return;
                };
                match val.get("type").and_then(|v| v.as_str()) {
                    Some("human_input") => {
                        let kind = val
                            .get("kind")
                            .and_then(|v| v.as_str())
                            .unwrap_or("user_input");
                        mgr.notify_human_takeover(&ivars.session_id, kind);
                    }
                    Some("shortcut") => {
                        if let Some(action) = val.get("action").and_then(|v| v.as_str()) {
                            mgr.notify_browser_shortcut(&ivars.session_id, action);
                        }
                    }
                    _ => {}
                }
            }
        }
    );

    impl DuduWbMessageHandler {
        fn new(
            mtm: MainThreadMarker,
            session_id: String,
            manager: Weak<WorkbenchManager>,
        ) -> Retained<Self> {
            let this = mtm
                .alloc::<Self>()
                .set_ivars(WbMessageHandlerIvars { session_id, manager });
            unsafe { msg_send![super(this), init] }
        }
    }

    struct ChildViewEntry {
        label: String,
        webview: Webview,
        loaded_url: String,
        last_bounds: Option<BoundsRect>,
        visible: bool,
        applied_zoom: f64,
        last_used: Instant,
    }

    struct NativeViewsState {
        views: HashMap<String, ChildViewEntry>,
        seq: SyncSeqGuard,
    }

    pub struct NativeWebviewHost {
        app_handle: AppHandle,
        manager: Weak<WorkbenchManager>,
        state: Mutex<NativeViewsState>,
    }

    impl NativeWebviewHost {
        pub fn new(app_handle: AppHandle, manager: Weak<WorkbenchManager>) -> Self {
            Self {
                app_handle,
                manager,
                state: Mutex::new(NativeViewsState {
                    views: HashMap::new(),
                    seq: SyncSeqGuard::default(),
                }),
            }
        }

        fn build_and_harden_child_webview(
            &self,
            session: &PageSession,
            bounds: &BoundsRect,
            _visible: bool,
        ) -> Result<ChildViewEntry, WppError> {
            let main_window = self.app_handle.get_window("main").ok_or_else(|| {
                WppError::new(WppErrorCode::NoViewer, "desktop main window is not available")
            })?;

            let target_url = effective_navigation_url(session)?;
            let label = child_label_for(&session.id);

            // Clean up any orphaned webview with the same label before re-creating.
            if let Some(existing) = self.app_handle.get_webview(&label) {
                let _ = existing.hide();
                let _ = existing.close();
            }

            let about_blank: Url = "about:blank".parse().expect("valid about:blank URL");
            let nav_session_id = session.id.clone();
            let nav_manager = self.manager.clone();
            let load_session_id = session.id.clone();
            let load_manager = self.manager.clone();

            let rect = sanitize_bounds(bounds).unwrap_or_else(|| Rect {
                position: LogicalPosition::new(0.0, 0.0).into(),
                size: LogicalSize::new(320.0, 240.0).into(),
            });

            let builder = WebviewBuilder::new(&label, WebviewUrl::External(about_blank))
                .incognito(true)
                .focused(false)
                .disable_drag_drop_handler()
                .on_navigation(move |url| {
                    let Some(mgr) = nav_manager.upgrade() else {
                        return false;
                    };
                    let ctx = mgr.policy_context_for_session(&nav_session_id);
                    is_native_navigation_allowed(url.as_str(), &nav_session_id, &ctx)
                })
                .on_page_load(move |_wv, payload| {
                    let Some(mgr) = load_manager.upgrade() else {
                        return;
                    };
                    let is_started = matches!(
                        payload.event(),
                        tauri::webview::PageLoadEvent::Started
                    );
                    mgr.on_native_page_load(&load_session_id, payload.url().as_str(), is_started);
                });

            let webview = main_window
                .add_child(builder, rect.position, rect.size)
                .map_err(|e| {
                    WppError::new(
                        WppErrorCode::HostUnsupported,
                        format!("failed creating native child webview: {e}"),
                    )
                })?;

            // Keep hidden during hardening & creation so a concurrent hide(k) or resize(k)
            // never flashes over a modal or at stale bounds; the convergence loop shows it
            // immediately once the latest desired_state is confirmed.
            let _ = webview.hide();

            // Harden WKWebView on the main thread BEFORE navigating to the real URL:
            // 1. Strip ALL Tauri user scripts (`__TAURI_INTERNALS__`, `isTauri`, `window.ipc`).
            // 2. Remove Tauri's `ipc` WKScriptMessageHandler from pageWorld.
            // 3. Install isolated `WKContentWorld` message handler `duduWb`.
            // 4. Inject zero-global pageWorld console hook + isolated-world `dudu-page-runtime.js`.
            let channel_token = generate_channel_token();
            let page_hook_src =
                PAGE_CONSOLE_HOOK_TEMPLATE.replace("__DUDU_CONSOLE_CHANNEL__", &channel_token);
            let runtime_src =
                PAGE_RUNTIME_TEMPLATE.replace("__DUDU_CONSOLE_CHANNEL__", &channel_token);
            let sid_for_handler = session.id.clone();
            let mgr_for_handler = self.manager.clone();

            let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
            let with_res = webview.with_webview(move |platform_wv| {
                let res = (|| -> Result<(), String> {
                    let Some(mtm) = MainThreadMarker::new() else {
                        return Err("with_webview callback did not run on macOS main thread".into());
                    };
                    let wk: &WKWebView = unsafe { &*(platform_wv.inner().cast::<WKWebView>()) };
                    let ucc = unsafe { wk.configuration().userContentController() };

                    // 1 & 2: Strip Tauri's scripts & IPC message handler completely.
                    unsafe {
                        ucc.removeAllUserScripts();
                        ucc.removeScriptMessageHandlerForName(&NSString::from_str("ipc"));
                    }

                    // 3: Isolated WKContentWorld + `duduWb` handler (invisible to pageWorld).
                    let isolated_world = unsafe {
                        WKContentWorld::worldWithName(&NSString::from_str(ISOLATED_WORLD_NAME), mtm)
                    };
                    let handler = DuduWbMessageHandler::new(mtm, sid_for_handler, mgr_for_handler);
                    let handler_proto = ProtocolObject::from_ref(&*handler);
                    unsafe {
                        ucc.removeScriptMessageHandlerForName_contentWorld(
                            &NSString::from_str(ISOLATED_MSG_HANDLER_NAME),
                            &isolated_world,
                        );
                        ucc.addScriptMessageHandler_contentWorld_name(
                            handler_proto,
                            &isolated_world,
                            &NSString::from_str(ISOLATED_MSG_HANDLER_NAME),
                        );
                    }

                    // 4a: Tiny zero-global pageWorld console hook.
                    let page_world = unsafe { WKContentWorld::pageWorld(mtm) };
                    let page_script = unsafe {
                        WKUserScript::initWithSource_injectionTime_forMainFrameOnly_inContentWorld(
                            mtm.alloc::<WKUserScript>(),
                            &NSString::from_str(&page_hook_src),
                            WKUserScriptInjectionTime::AtDocumentStart,
                            true,
                            &page_world,
                        )
                    };
                    unsafe { ucc.addUserScript(&page_script) };

                    // 4b: Isolated-world `dudu-page-runtime.js`.
                    let runtime_script = unsafe {
                        WKUserScript::initWithSource_injectionTime_forMainFrameOnly_inContentWorld(
                            mtm.alloc::<WKUserScript>(),
                            &NSString::from_str(&runtime_src),
                            WKUserScriptInjectionTime::AtDocumentStart,
                            true,
                            &isolated_world,
                        )
                    };
                    unsafe { ucc.addUserScript(&runtime_script) };

                    Ok(())
                })();
                let _ = tx.send(res);
            });

            if let Err(e) = with_res {
                let _ = webview.close();
                return Err(WppError::new(
                    WppErrorCode::HostUnsupported,
                    format!("failed dispatching WKWebView isolation setup: {e}"),
                ));
            }

            match rx.recv_timeout(Duration::from_secs(5)) {
                Ok(Ok(())) => {}
                Ok(Err(msg)) => {
                    let _ = webview.close();
                    return Err(WppError::new(WppErrorCode::HostUnsupported, msg));
                }
                Err(_) => {
                    let _ = webview.close();
                    return Err(WppError::new(
                        WppErrorCode::Timeout,
                        "timed out initializing isolated WKContentWorld",
                    ));
                }
            }

            // Now navigate from clean `about:blank` to the real target URL so the new document
            // loads exclusively with our hardened WKUserContentController (zero Tauri IPC).
            webview.navigate(target_url.clone()).map_err(|e| {
                let _ = webview.close();
                WppError::new(
                    WppErrorCode::InvalidRequest,
                    format!("failed navigating native child webview: {e}"),
                )
            })?;

            let _ = webview.hide();

            Ok(ChildViewEntry {
                label,
                webview,
                loaded_url: target_url.to_string(),
                last_bounds: Some(bounds.clone()),
                visible: false,
                applied_zoom: 1.0,
                last_used: Instant::now(),
            })
        }

        fn evict_lru_if_needed(&self, views: &mut HashMap<String, ChildViewEntry>, keep_id: &str) {
            while views.len() >= MAX_LIVE_CHILD_WEBVIEWS {
                // Prefer evicting the oldest hidden view; fall back to oldest non-target view.
                let victim = views
                    .iter()
                    .filter(|(id, _)| id.as_str() != keep_id)
                    .min_by_key(|(_, entry)| (entry.visible, entry.last_used))
                    .map(|(id, _)| id.clone());
                let Some(victim_id) = victim else {
                    break;
                };
                if let Some(entry) = views.remove(&victim_id) {
                    let _ = entry.webview.hide();
                    let _ = entry.webview.close();
                }
            }
        }

        fn lookup_webview(&self, session_id: &str) -> Result<Webview, WppError> {
            let mut guard = self.state.lock().map_err(|_| {
                WppError::new(WppErrorCode::StorageError, "native webview lock poisoned")
            })?;
            let Some(entry) = guard.views.get_mut(session_id) else {
                return Err(WppError::new(
                    WppErrorCode::NoViewer,
                    format!(
                        "native desktop view for session '{session_id}' is not mounted yet; ensure the browser tab is open in dudu-app"
                    ),
                ));
            };
            entry.last_used = Instant::now();
            Ok(entry.webview.clone())
        }
    }

    impl PageHost for NativeWebviewHost {
        fn capabilities(&self) -> NativeCapabilities {
            NativeCapabilities {
                supported: true,
                platform: "macos".to_string(),
                engine: "wkwebview".to_string(),
                isolated_world: true,
            }
        }

        fn has_view(&self, session_id: &str) -> bool {
            self.state
                .lock()
                .map(|g| g.views.contains_key(session_id))
                .unwrap_or(false)
        }

        fn sync_view<'a>(
            &'a self,
            session: &'a PageSession,
            bounds: BoundsRect,
            visible: bool,
            sync_seq: u64,
        ) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async move {
                let target_url = effective_navigation_url(session)?;
                let target_str = target_url.to_string();

                let existing = {
                    let mut guard = self.state.lock().map_err(|_| {
                        WppError::new(WppErrorCode::StorageError, "native webview lock poisoned")
                    })?;
                    // Record desired state(seq, bounds, visible, url) atomically BEFORE view lookup/creation:
                    // - Stale calls (e.g. show(1) after pre-create hide(2)) are dropped immediately.
                    // - Concurrent calls during first creation (e.g. show(6, width=250) while show(5) is creating)
                    //   coalesce into `desired` so the creator converges to width=250 without duplicate labels!
                    match guard.seq.record_sync_intent(
                        &session.id,
                        sync_seq,
                        bounds.clone(),
                        visible,
                        target_str.clone(),
                    ) {
                        SyncIntentDecision::Stale
                        | SyncIntentDecision::CoalescedIntoInFlightCreate => {
                            return Ok(());
                        }
                        SyncIntentDecision::Proceed => {}
                    }
                    if let Some(entry) = guard.views.get_mut(&session.id) {
                        entry.last_used = Instant::now();
                        Some(entry.webview.clone())
                    } else {
                        self.evict_lru_if_needed(&mut guard.views, &session.id);
                        if !guard.seq.begin_create(&session.id) {
                            // Another task just started creation; our desired state is already recorded.
                            return Ok(());
                        }
                        None
                    }
                };

                let wv = if let Some(wv) = existing {
                    wv
                } else {
                    // Create a new hardened child WKWebView (serialized per session_id).
                    let built = self.build_and_harden_child_webview(session, &bounds, visible);
                    let entry = match built {
                        Ok(e) => e,
                        Err(err) => {
                            if let Ok(mut guard) = self.state.lock() {
                                guard.seq.abort_create(&session.id);
                            }
                            return Err(err);
                        }
                    };
                    let mut guard = self.state.lock().map_err(|_| {
                        WppError::new(WppErrorCode::StorageError, "native webview lock poisoned")
                    })?;
                    let latest_desired = guard.seq.finish_create(&session.id);
                    let Some(_desired) = latest_desired else {
                        // Session was closed while creation was running; discard the newly created view.
                        let _ = entry.webview.hide();
                        let _ = entry.webview.close();
                        return Ok(());
                    };
                    let wv = entry.webview.clone();
                    if let Some(old) = guard.views.insert(session.id.clone(), entry) {
                        let _ = old.webview.hide();
                        let _ = old.webview.close();
                    }
                    wv
                };

                // Converge the child WKWebView to the latest `desired_state` (bounds, URL, visibility).
                // Bounded loop handles concurrent resize/hide/show updates that arrived during creation
                // or between releasing `self.state` and calling Tauri's `set_bounds`/`show`/`hide`.
                for _ in 0..8 {
                    let action = {
                        let mut guard = self.state.lock().map_err(|_| {
                            WppError::new(WppErrorCode::StorageError, "native webview lock poisoned")
                        })?;
                        let Some(desired) = guard.seq.desired_state(&session.id) else {
                            let _ = wv.hide();
                            return Ok(());
                        };
                        let Some(entry) = guard.views.get_mut(&session.id) else {
                            return Ok(());
                        };
                        entry.last_used = Instant::now();
                        let mut next_bounds_to_apply: Option<Rect> = None;
                        if let Some(ref desired_bounds) = desired.bounds {
                            if entry.last_bounds.as_ref() != Some(desired_bounds) {
                                entry.last_bounds = Some(desired_bounds.clone());
                                next_bounds_to_apply = sanitize_bounds(desired_bounds);
                            }
                        }
                        let mut next_url_to_apply: Option<Url> = None;
                        if let Some(ref desired_url) = desired.target_url {
                            if entry.loaded_url != *desired_url {
                                if let Ok(parsed) = Url::parse(desired_url) {
                                    entry.loaded_url = desired_url.clone();
                                    next_url_to_apply = Some(parsed);
                                }
                            }
                        }
                        let mut next_zoom_to_apply: Option<f64> = None;
                        if (entry.applied_zoom - desired.zoom).abs() > 0.0005 {
                            entry.applied_zoom = desired.zoom;
                            next_zoom_to_apply = Some(desired.zoom);
                        }
                        let valid_bounds = entry
                            .last_bounds
                            .as_ref()
                            .and_then(sanitize_bounds)
                            .is_some();
                        let should_show = desired.visible && valid_bounds;
                        let vis_changed = entry.visible != should_show;
                        entry.visible = should_show;
                        (
                            desired.seq,
                            next_bounds_to_apply,
                            next_url_to_apply,
                            next_zoom_to_apply,
                            should_show,
                            vis_changed,
                        )
                    };

                    let (applied_seq, next_bounds, next_url, next_zoom, should_show, vis_changed) = action;
                    if let Some(rect) = next_bounds {
                        let _ = wv.set_bounds(rect);
                    }
                    if let Some(zoom) = next_zoom {
                        let _ = wv.set_zoom(zoom);
                    }
                    if let Some(url) = next_url {
                        let _ = wv.navigate(url);
                    }
                    if should_show {
                        if vis_changed || next_bounds.is_some() {
                            let _ = wv.show();
                        }
                    } else if vis_changed {
                        let _ = wv.hide();
                    }

                    // Re-check whether a newer desired state (e.g. hide or another resize) arrived!
                    let need_another_pass = self
                        .state
                        .lock()
                        .map(|g| {
                            if let Some(d) = g.seq.desired_state(&session.id) {
                                let cur_vis = g.views.get(&session.id).map(|e| e.visible);
                                d.seq > applied_seq
                                    || cur_vis != Some(d.visible && d.bounds.as_ref().and_then(sanitize_bounds).is_some())
                            } else {
                                true
                            }
                        })
                        .unwrap_or(false);
                    if !need_another_pass {
                        break;
                    }
                }

                // Final safety guard: if desired state is hidden, guarantee the view is hidden.
                let still_visible_desired = self
                    .state
                    .lock()
                    .map(|g| g.seq.latest_visible(&session.id))
                    .unwrap_or(false);
                if !still_visible_desired {
                    let _ = wv.hide();
                }

                Ok(())
            })
        }

        fn hide_view<'a>(
            &'a self,
            session_id: &'a str,
            sync_seq: u64,
        ) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async move {
                let wv = {
                    let mut guard = self.state.lock().map_err(|_| {
                        WppError::new(WppErrorCode::StorageError, "native webview lock poisoned")
                    })?;
                    // Record per-session hide syncSeq even when no ChildViewEntry exists yet!
                    if !guard.seq.accept_hide(session_id, sync_seq) {
                        return Ok(());
                    }
                    if let Some(entry) = guard.views.get_mut(session_id) {
                        entry.visible = false;
                        Some(entry.webview.clone())
                    } else {
                        None
                    }
                };
                if let Some(wv) = wv {
                    let _ = wv.hide();
                }
                Ok(())
            })
        }

        fn hide_all<'a>(&'a self, sync_seq: u64) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async move {
                let list: Vec<Webview> = {
                    let mut guard = self.state.lock().map_err(|_| {
                        WppError::new(WppErrorCode::StorageError, "native webview lock poisoned")
                    })?;
                    guard.seq.advance_global_hide(sync_seq);
                    let NativeViewsState { views, seq } = &mut *guard;
                    views
                        .iter_mut()
                        .filter_map(|(sid, entry)| {
                            if !seq.accept_global_hide_for(sid, sync_seq) {
                                return None;
                            }
                            entry.visible = false;
                            Some(entry.webview.clone())
                        })
                        .collect()
                };
                for wv in list {
                    let _ = wv.hide();
                }
                Ok(())
            })
        }

        fn current_url<'a>(
            &'a self,
            session_id: &'a str,
        ) -> HostFuture<'a, Result<Option<String>, WppError>> {
            Box::pin(async move {
                let wv = self.lookup_webview(session_id)?;
                wv.url()
                    .map(|u| Some(u.to_string()))
                    .map_err(|e| {
                        WppError::new(
                            WppErrorCode::NoViewer,
                            format!("failed reading live URL from native webview '{session_id}': {e}"),
                        )
                    })
            })
        }

        fn navigate_view<'a>(&'a self, session: &'a PageSession) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async move {
                let target_url = effective_navigation_url(session)?;
                let target_str = target_url.to_string();
                let wv = {
                    let mut guard = self.state.lock().map_err(|_| {
                        WppError::new(WppErrorCode::StorageError, "native webview lock poisoned")
                    })?;
                    if let Some(entry) = guard.views.get_mut(&session.id) {
                        entry.loaded_url = target_str;
                        entry.last_used = Instant::now();
                        Some(entry.webview.clone())
                    } else {
                        None
                    }
                };
                if let Some(wv) = wv {
                    wv.navigate(target_url).map_err(|e| {
                        WppError::new(
                            WppErrorCode::InvalidRequest,
                            format!("failed navigating child webview: {e}"),
                        )
                    })?;
                }
                Ok(())
            })
        }

        fn reload_view<'a>(
            &'a self,
            session_id: &'a str,
            hard: bool,
        ) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async move {
                let wv = {
                    let mut guard = self.state.lock().map_err(|_| {
                        WppError::new(WppErrorCode::StorageError, "native webview lock poisoned")
                    })?;
                    guard.views.get_mut(session_id).map(|entry| {
                        entry.last_used = Instant::now();
                        entry.webview.clone()
                    })
                };
                if let Some(wv) = wv {
                    if hard {
                        let _ = wv.with_webview(|platform_wv| {
                            let wk: &WKWebView =
                                unsafe { &*(platform_wv.inner().cast::<WKWebView>()) };
                            unsafe {
                                let _ = wk.reloadFromOrigin();
                            }
                        });
                    } else {
                        wv.reload().map_err(|e| {
                            WppError::new(
                                WppErrorCode::InvalidRequest,
                                format!("failed reloading child webview: {e}"),
                            )
                        })?;
                    }
                }
                Ok(())
            })
        }

        fn set_zoom<'a>(
            &'a self,
            session_id: &'a str,
            zoom: f64,
        ) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async move {
                let (clamped, wv) = {
                    let mut guard = self.state.lock().map_err(|_| {
                        WppError::new(WppErrorCode::StorageError, "native webview lock poisoned")
                    })?;
                    let clamped = guard.seq.set_zoom(session_id, zoom);
                    let wv = guard.views.get_mut(session_id).map(|entry| {
                        entry.applied_zoom = clamped;
                        entry.last_used = Instant::now();
                        entry.webview.clone()
                    });
                    (clamped, wv)
                };
                if let Some(wv) = wv {
                    wv.set_zoom(clamped).map_err(|e| {
                        WppError::new(
                            WppErrorCode::InvalidRequest,
                            format!("failed setting child webview zoom: {e}"),
                        )
                    })?;
                }
                Ok(())
            })
        }

        fn clear_cache<'a>(
            &'a self,
            session_id: &'a str,
        ) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async move {
                let wv = {
                    let mut guard = self.state.lock().map_err(|_| {
                        WppError::new(WppErrorCode::StorageError, "native webview lock poisoned")
                    })?;
                    guard.views.get_mut(session_id).map(|entry| {
                        entry.last_used = Instant::now();
                        entry.webview.clone()
                    })
                };
                if let Some(wv) = wv {
                    let _ = wv.clear_all_browsing_data();
                    let _ = wv.with_webview(|platform_wv| {
                        let wk: &WKWebView =
                            unsafe { &*(platform_wv.inner().cast::<WKWebView>()) };
                        unsafe {
                            let _ = wk.reloadFromOrigin();
                        }
                    });
                }
                Ok(())
            })
        }

        fn close_view<'a>(&'a self, session_id: &'a str) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async move {
                let removed = {
                    let mut guard = self.state.lock().map_err(|_| {
                        WppError::new(WppErrorCode::StorageError, "native webview lock poisoned")
                    })?;
                    guard.seq.remove_session(session_id);
                    guard.views.remove(session_id)
                };
                if let Some(entry) = removed {
                    let _ = entry.webview.hide();
                    let _ = entry.webview.close();
                    let _ = entry.label;
                }
                Ok(())
            })
        }

        fn close_all<'a>(&'a self) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async move {
                let drained: Vec<ChildViewEntry> = {
                    let mut guard = self.state.lock().map_err(|_| {
                        WppError::new(WppErrorCode::StorageError, "native webview lock poisoned")
                    })?;
                    guard.seq.clear();
                    guard.views.drain().map(|(_, v)| v).collect()
                };
                for entry in drained {
                    let _ = entry.webview.hide();
                    let _ = entry.webview.close();
                }
                Ok(())
            })
        }

        fn eval_runtime<'a>(
            &'a self,
            session_id: &'a str,
            op: &'a str,
            args: Value,
            timeout: Duration,
        ) -> HostFuture<'a, Result<Value, WppError>> {
            Box::pin(async move {
                let wv = self.lookup_webview(session_id)?;
                let op_owned = op.to_string();
                let args_json = serde_json::to_string(&args).map_err(|e| {
                    WppError::new(
                        WppErrorCode::InvalidRequest,
                        format!("failed serializing runtime args: {e}"),
                    )
                })?;

                let (tx, rx) = oneshot::channel::<Result<Value, WppError>>();
                let tx_slot = Arc::new(Mutex::new(Some(tx)));
                let tx_for_err = tx_slot.clone();

                let dispatch_res = wv.with_webview(move |platform_wv| {
                    let Some(mtm) = MainThreadMarker::new() else {
                        if let Some(s) = tx_slot.lock().ok().and_then(|mut g| g.take()) {
                            let _ = s.send(Err(WppError::new(
                                WppErrorCode::HostUnsupported,
                                "WKWebView eval did not run on main thread",
                            )));
                        }
                        return;
                    };

                    let wk: &WKWebView = unsafe { &*(platform_wv.inner().cast::<WKWebView>()) };
                    let world = unsafe {
                        WKContentWorld::worldWithName(&NSString::from_str(ISOLATED_WORLD_NAME), mtm)
                    };

                    let fn_body = NSString::from_str(
                        r#"
                        const rt = globalThis.__duduPageRuntime;
                        if (!rt || typeof rt.dispatch !== 'function') {
                          return JSON.stringify({
                            ok: false,
                            error: { code: 'no_viewer', message: 'dudu page runtime is not initialized in this view yet' }
                          });
                        }
                        const parsed = argsJson ? JSON.parse(argsJson) : {};
                        const res = await rt.dispatch(op, parsed);
                        return JSON.stringify(res);
                        "#,
                    );

                    let k_op = NSString::from_str("op");
                    let k_args = NSString::from_str("argsJson");
                    let v_op = NSString::from_str(&op_owned);
                    let v_args = NSString::from_str(&args_json);
                    let keys: [&NSString; 2] = [&*k_op, &*k_args];
                    let vals: [&AnyObject; 2] = [v_op.as_ref(), v_args.as_ref()];
                    let dict = NSDictionary::<NSString, AnyObject>::from_slices(&keys, &vals);

                    let block_tx = tx_slot.clone();
                    let completion = RcBlock::new(
                        move |result_ptr: *mut AnyObject, err_ptr: *mut NSError| {
                            let outcome = if !err_ptr.is_null() {
                                let err = unsafe { &*err_ptr };
                                Err(WppError::new(
                                    WppErrorCode::InvalidRequest,
                                    format!("WKWebView script error: {}", err.localizedDescription()),
                                ))
                            } else if result_ptr.is_null() {
                                Err(WppError::new(
                                    WppErrorCode::NoViewer,
                                    "WKWebView returned empty runtime response",
                                ))
                            } else {
                                let obj = unsafe { &*result_ptr };
                                if let Some(ns_str) = obj.downcast_ref::<NSString>() {
                                    serde_json::from_str::<Value>(&ns_str.to_string()).map_err(|e| {
                                        WppError::new(
                                            WppErrorCode::InvalidRequest,
                                            format!("invalid JSON returned by page runtime: {e}"),
                                        )
                                    })
                                } else {
                                    Err(WppError::new(
                                        WppErrorCode::InvalidRequest,
                                        "unexpected non-string result from page runtime",
                                    ))
                                }
                            };
                            if let Some(s) = block_tx.lock().ok().and_then(|mut g| g.take()) {
                                let _ = s.send(outcome);
                            }
                        },
                    );

                    unsafe {
                        wk.callAsyncJavaScript_arguments_inFrame_inContentWorld_completionHandler(
                            &fn_body,
                            Some(&dict),
                            None,
                            &world,
                            Some(&completion),
                        );
                    }
                });

                if let Err(e) = dispatch_res {
                    if let Some(s) = tx_for_err.lock().ok().and_then(|mut g| g.take()) {
                        let _ = s.send(Err(WppError::new(
                            WppErrorCode::NoViewer,
                            format!("failed invoking native webview: {e}"),
                        )));
                    }
                }

                match tokio::time::timeout(timeout, rx).await {
                    Ok(Ok(res)) => res,
                    Ok(Err(_)) => Err(WppError::new(
                        WppErrorCode::NoViewer,
                        "native webview eval channel closed unexpectedly",
                    )),
                    Err(_) => Err(WppError::new(
                        WppErrorCode::Timeout,
                        format!("page runtime op '{op}' timed out after {}ms", timeout.as_millis()),
                    )),
                }
            })
        }

        fn take_screenshot<'a>(
            &'a self,
            session_id: &'a str,
            clip: Option<BoundsRect>,
            timeout: Duration,
        ) -> HostFuture<'a, Result<ScreenshotCapture, WppError>> {
            Box::pin(async move {
                let wv = self.lookup_webview(session_id)?;
                let (tx, rx) = oneshot::channel::<Result<ScreenshotCapture, WppError>>();
                let tx_slot = Arc::new(Mutex::new(Some(tx)));
                let tx_for_err = tx_slot.clone();

                let dispatch_res = wv.with_webview(move |platform_wv| {
                    let Some(mtm) = MainThreadMarker::new() else {
                        if let Some(s) = tx_slot.lock().ok().and_then(|mut g| g.take()) {
                            let _ = s.send(Err(WppError::new(
                                WppErrorCode::HostUnsupported,
                                "WKWebView screenshot did not run on main thread",
                            )));
                        }
                        return;
                    };

                    let wk: &WKWebView = unsafe { &*(platform_wv.inner().cast::<WKWebView>()) };
                    let cfg = unsafe { WKSnapshotConfiguration::new(mtm) };
                    unsafe { cfg.setAfterScreenUpdates(true) };
                    if let Some(ref r) = clip {
                        if r.width > 0.0 && r.height > 0.0 {
                            unsafe {
                                cfg.setRect(CGRect::new(
                                    CGPoint::new(r.x.max(0.0), r.y.max(0.0)),
                                    CGSize::new(r.width, r.height),
                                ));
                            }
                        }
                    }

                    let block_tx = tx_slot.clone();
                    let completion = RcBlock::new(
                        move |img_ptr: *mut NSImage, err_ptr: *mut NSError| {
                            let outcome = if !err_ptr.is_null() {
                                let err = unsafe { &*err_ptr };
                                Err(WppError::new(
                                    WppErrorCode::InvalidRequest,
                                    format!("WKWebView snapshot failed: {}", err.localizedDescription()),
                                ))
                            } else if img_ptr.is_null() {
                                Err(WppError::new(
                                    WppErrorCode::NoViewer,
                                    "WKWebView snapshot returned nil image",
                                ))
                            } else {
                                let img = unsafe { &*img_ptr };
                                let tiff = img.TIFFRepresentation();
                                match tiff {
                                    Some(tiff_data) => {
                                        match NSBitmapImageRep::imageRepWithData(&tiff_data) {
                                            Some(rep) => {
                                                let props = NSDictionary::new();
                                                let png_opt = unsafe {
                                                    rep.representationUsingType_properties(
                                                        NSBitmapImageFileType::PNG,
                                                        &props,
                                                    )
                                                };
                                                match png_opt {
                                                    Some(png_data) => {
                                                        let bytes = png_data.to_vec();
                                                        let width = rep.pixelsWide().max(0) as u32;
                                                        let height = rep.pixelsHigh().max(0) as u32;
                                                        Ok(ScreenshotCapture {
                                                            png_bytes: bytes,
                                                            width,
                                                            height,
                                                        })
                                                    }
                                                    None => Err(WppError::new(
                                                        WppErrorCode::StorageError,
                                                        "failed encoding NSBitmapImageRep to PNG",
                                                    )),
                                                }
                                            }
                                            None => Err(WppError::new(
                                                WppErrorCode::StorageError,
                                                "failed decoding TIFF snapshot representation",
                                            )),
                                        }
                                    }
                                    None => Err(WppError::new(
                                        WppErrorCode::StorageError,
                                        "failed extracting TIFF representation from NSImage",
                                    )),
                                }
                            };
                            if let Some(s) = block_tx.lock().ok().and_then(|mut g| g.take()) {
                                let _ = s.send(outcome);
                            }
                        },
                    );

                    unsafe {
                        wk.takeSnapshotWithConfiguration_completionHandler(
                            Some(&cfg),
                            &completion,
                        );
                    }
                });

                if let Err(e) = dispatch_res {
                    if let Some(s) = tx_for_err.lock().ok().and_then(|mut g| g.take()) {
                        let _ = s.send(Err(WppError::new(
                            WppErrorCode::NoViewer,
                            format!("failed invoking native screenshot: {e}"),
                        )));
                    }
                }

                match tokio::time::timeout(timeout, rx).await {
                    Ok(Ok(res)) => res,
                    Ok(Err(_)) => Err(WppError::new(
                        WppErrorCode::NoViewer,
                        "native screenshot channel closed unexpectedly",
                    )),
                    Err(_) => Err(WppError::new(
                        WppErrorCode::Timeout,
                        format!("screenshot timed out after {}ms", timeout.as_millis()),
                    )),
                }
            })
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod fallback_impl {
    use super::*;

    pub struct NativeWebviewHost;

    impl NativeWebviewHost {
        pub fn new(_app_handle: AppHandle, _manager: Weak<WorkbenchManager>) -> Self {
            Self
        }
    }

    impl PageHost for NativeWebviewHost {
        fn capabilities(&self) -> NativeCapabilities {
            NativeCapabilities::default()
        }

        fn has_view(&self, _session_id: &str) -> bool {
            false
        }

        fn sync_view<'a>(
            &'a self,
            _session: &'a PageSession,
            _bounds: BoundsRect,
            _visible: bool,
            _sync_seq: u64,
        ) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async {
                Err(WppError::new(
                    WppErrorCode::HostUnsupported,
                    "native child WKWebView is only supported on macOS desktop",
                ))
            })
        }

        fn hide_view<'a>(
            &'a self,
            _session_id: &'a str,
            _sync_seq: u64,
        ) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }

        fn hide_all<'a>(&'a self, _sync_seq: u64) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }

        fn current_url<'a>(
            &'a self,
            _session_id: &'a str,
        ) -> HostFuture<'a, Result<Option<String>, WppError>> {
            Box::pin(async { Ok(None) })
        }

        fn navigate_view<'a>(
            &'a self,
            _session: &'a PageSession,
        ) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }

        fn reload_view<'a>(
            &'a self,
            _session_id: &'a str,
            _hard: bool,
        ) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }

        fn close_view<'a>(&'a self, _session_id: &'a str) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }

        fn close_all<'a>(&'a self) -> HostFuture<'a, Result<(), WppError>> {
            Box::pin(async { Ok(()) })
        }

        fn eval_runtime<'a>(
            &'a self,
            _session_id: &'a str,
            _op: &'a str,
            _args: Value,
            _timeout: Duration,
        ) -> HostFuture<'a, Result<Value, WppError>> {
            Box::pin(async {
                Err(WppError::new(
                    WppErrorCode::HostUnsupported,
                    "native child WKWebView is only supported on macOS desktop",
                ))
            })
        }

        fn take_screenshot<'a>(
            &'a self,
            _session_id: &'a str,
            _clip: Option<BoundsRect>,
            _timeout: Duration,
        ) -> HostFuture<'a, Result<ScreenshotCapture, WppError>> {
            Box::pin(async {
                Err(WppError::new(
                    WppErrorCode::HostUnsupported,
                    "native child WKWebView is only supported on macOS desktop",
                ))
            })
        }
    }
}

#[cfg(target_os = "macos")]
pub use macos_impl::NativeWebviewHost;
#[cfg(not(target_os = "macos"))]
pub use fallback_impl::NativeWebviewHost;

/// Creates a shared `NativeWebviewHost` bound to `app_handle` and `manager`.
pub fn create_native_page_host(
    app_handle: AppHandle,
    manager: &Arc<WorkbenchManager>,
) -> Arc<dyn PageHost> {
    Arc::new(NativeWebviewHost::new(app_handle, Arc::downgrade(manager)))
}
