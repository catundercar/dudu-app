//! Native macOS desktop notifications backed by `UserNotifications.framework`
//! (`UNUserNotificationCenter`) instead of `osascript` / AppleScript.
//!
//! Notifications belong to the `dudu.app` bundle (`dev.dudu.app`), respect macOS
//! Notification Center permissions, and route notification clicks back to the
//! main window and target project/thread via `tray://navigate`.
//!
//! When running outside a `.app` bundle (for example `cargo run`, `tauri dev`, or
//! `cargo test`), `UNUserNotificationCenter::currentNotificationCenter()` raises
//! an Objective-C `NSInternalInconsistencyException`. This module detects
//! unbundled processes up front and degrades cleanly to a logged no-op.

use std::path::Path;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass, MainThreadMarker};
use objc2_app_kit::NSApplication;
use objc2_foundation::{NSBundle, NSDictionary, NSError, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent, UNNotification,
    UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
    UNNotificationSettings, UNNotificationSound, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;

use crate::types::TrayNavigateEvent;
use crate::AppState;

const USER_INFO_PROJECT_KEY: &str = "project";
const USER_INFO_MACHINE_KEY: &str = "machine";
const USER_INFO_THREAD_ID_KEY: &str = "threadId";
const NOTIFICATION_DELIVERY_TIMEOUT: Duration = Duration::from_secs(5);

static NEXT_NOTIFICATION_SEQ: AtomicU64 = AtomicU64::new(1);
static LOGGED_UNBUNDLED_SKIP: AtomicBool = AtomicBool::new(false);

struct NotificationDelegateIvars {
    app_handle: AppHandle,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[ivars = NotificationDelegateIvars]
    struct DuduNotificationDelegate;

    unsafe impl NSObjectProtocol for DuduNotificationDelegate {}

    unsafe impl UNUserNotificationCenterDelegate for DuduNotificationDelegate {
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present_notification(
            &self,
            _center: &UNUserNotificationCenter,
            _notification: &UNNotification,
            completion_handler: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            let options = UNNotificationPresentationOptions::Banner
                | UNNotificationPresentationOptions::List
                | UNNotificationPresentationOptions::Sound;
            completion_handler.call((options,));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive_notification_response(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            completion_handler: &DynBlock<dyn Fn()>,
        ) {
            handle_notification_response(&self.ivars().app_handle, response);
            completion_handler.call(());
        }
    }
);

impl DuduNotificationDelegate {
    fn new(app_handle: AppHandle) -> Retained<Self> {
        let this = Self::alloc().set_ivars(NotificationDelegateIvars { app_handle });
        unsafe { msg_send![super(this), init] }
    }
}

/// Holds the strongly retained `UNUserNotificationCenterDelegate` for the
/// lifetime of the macOS desktop app (`UNUserNotificationCenter.delegate` is
/// weak).
pub struct NotificationManager {
    _delegate: Retained<DuduNotificationDelegate>,
}

impl NotificationManager {
    /// Registers the native `UNUserNotificationCenter` delegate before the app
    /// finishes launching. Returns `None` when not running inside a valid
    /// `.app` bundle.
    pub fn install(app_handle: &AppHandle) -> Option<Self> {
        if !has_valid_app_bundle() {
            log_unbundled_skip_once("install");
            return None;
        }

        let delegate = DuduNotificationDelegate::new(app_handle.clone());
        let center = UNUserNotificationCenter::currentNotificationCenter();
        center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));

        Some(Self {
            _delegate: delegate,
        })
    }

    /// Requests native macOS notification authorization once the app is ready
    /// if the user has not yet been prompted (`UNAuthorizationStatus::NotDetermined`).
    pub fn ensure_authorization_requested(&self) {
        if !has_valid_app_bundle() {
            return;
        }
        let center = UNUserNotificationCenter::currentNotificationCenter();
        request_authorization_if_not_determined(&center);
    }
}

impl Drop for NotificationManager {
    fn drop(&mut self) {
        if has_valid_app_bundle() {
            let center = UNUserNotificationCenter::currentNotificationCenter();
            center.setDelegate(None);
        }
    }
}

fn log_unbundled_skip_once(context: &str) {
    if !LOGGED_UNBUNDLED_SKIP.swap(true, Ordering::SeqCst) {
        crate::append_startup_log(&format!(
            "macos_notify: skipped ({context}; process is not running inside a macOS .app bundle)"
        ));
    }
}

pub(crate) fn is_valid_app_bundle_parts(
    bundle_id: Option<&str>,
    bundle_path: Option<&Path>,
    has_info_plist: bool,
) -> bool {
    let has_id = bundle_id.map(str::trim).is_some_and(|id| !id.is_empty());
    let is_app_dir = bundle_path
        .and_then(|p| p.extension())
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("app"));
    has_id && is_app_dir && has_info_plist
}

pub fn has_valid_app_bundle() -> bool {
    let bundle = NSBundle::mainBundle();
    let bundle_id = bundle.bundleIdentifier().map(|id| id.to_string());
    let bundle_path = bundle.bundleURL().path().map(|p| p.to_string());
    let path_ref = bundle_path.as_deref().map(Path::new);
    let has_info_plist = path_ref.is_some_and(|p| p.join("Contents").join("Info.plist").is_file());
    is_valid_app_bundle_parts(bundle_id.as_deref(), path_ref, has_info_plist)
}

fn trim_non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

pub(crate) fn format_notification_subtitle(
    project: Option<&str>,
    thread_id: Option<&str>,
) -> Option<String> {
    match (trim_non_empty(project), trim_non_empty(thread_id)) {
        (Some(p), Some(t)) => Some(format!("{} · {}", p, t)),
        (Some(p), None) => Some(p.to_string()),
        (None, Some(t)) => Some(t.to_string()),
        (None, None) => None,
    }
}

pub(crate) fn build_navigate_event(
    project: Option<String>,
    machine: Option<String>,
    thread_id: Option<String>,
) -> Option<TrayNavigateEvent> {
    let project = project
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let machine = machine
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let thread_id = thread_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    Some(TrayNavigateEvent {
        project,
        machine,
        thread_id,
        quick_id: None,
    })
}

pub(crate) fn next_notification_identifier(
    project: Option<&str>,
    thread_id: Option<&str>,
) -> String {
    let seq = NEXT_NOTIFICATION_SEQ.fetch_add(1, Ordering::Relaxed);
    match (trim_non_empty(project), trim_non_empty(thread_id)) {
        (Some(p), Some(t)) => format!("dudu-{}-{}-{}", sanitize_id_part(p), sanitize_id_part(t), seq),
        (Some(p), None) => format!("dudu-{}-{}", sanitize_id_part(p), seq),
        (None, Some(t)) => format!("dudu-{}-{}", sanitize_id_part(t), seq),
        (None, None) => format!("dudu-notify-{}", seq),
    }
}

fn sanitize_id_part(input: &str) -> String {
    let sanitized: String = input
        .chars()
        .take(48)
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() {
        "item".to_string()
    } else {
        sanitized
    }
}

pub(crate) fn should_handle_notification_action(action_id: &str) -> bool {
    let dismiss_id = unsafe {
        objc2_user_notifications::UNNotificationDismissActionIdentifier
    }
    .to_string();
    action_id != dismiss_id
}

fn build_user_info(
    project: Option<&str>,
    machine: Option<&str>,
    thread_id: Option<&str>,
) -> Retained<NSDictionary> {
    let mut keys: Vec<Retained<NSString>> = Vec::new();
    let mut vals: Vec<Retained<NSString>> = Vec::new();

    if let Some(p) = trim_non_empty(project) {
        keys.push(NSString::from_str(USER_INFO_PROJECT_KEY));
        vals.push(NSString::from_str(p));
    }
    if let Some(m) = trim_non_empty(machine) {
        keys.push(NSString::from_str(USER_INFO_MACHINE_KEY));
        vals.push(NSString::from_str(m));
    }
    if let Some(t) = trim_non_empty(thread_id) {
        keys.push(NSString::from_str(USER_INFO_THREAD_ID_KEY));
        vals.push(NSString::from_str(t));
    }

    let key_refs: Vec<&NSString> = keys.iter().map(|k| &**k).collect();
    let val_refs: Vec<&AnyObject> = vals.iter().map(|v| v.as_ref()).collect();
    let dict: Retained<NSDictionary<NSString, AnyObject>> =
        NSDictionary::from_slices(&key_refs, &val_refs);
    // SAFETY: NSDictionary<NSString, AnyObject> and NSDictionary<AnyObject, AnyObject>
    // have identical Objective-C object representation; keys/values are retained NSObjects.
    unsafe { Retained::cast_unchecked(dict) }
}

fn dictionary_string(dict: &NSDictionary, key: &str) -> Option<String> {
    let ns_key = NSString::from_str(key);
    let key_obj: &AnyObject = ns_key.as_ref();
    let val = dict.objectForKey(key_obj)?;
    let ns_str = val.downcast::<NSString>().ok()?;
    let text = ns_str.to_string();
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

pub(crate) fn extract_navigate_event_from_user_info(
    user_info: &NSDictionary,
) -> Option<TrayNavigateEvent> {
    let project = dictionary_string(user_info, USER_INFO_PROJECT_KEY);
    let machine = dictionary_string(user_info, USER_INFO_MACHINE_KEY);
    let thread_id = dictionary_string(user_info, USER_INFO_THREAD_ID_KEY);
    build_navigate_event(project, machine, thread_id)
}

pub(crate) fn build_notification_content(
    title: &str,
    body: &str,
    project: Option<&str>,
    thread_id: Option<&str>,
) -> Retained<UNMutableNotificationContent> {
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(title));
    content.setBody(&NSString::from_str(body));

    if let Some(subtitle) = format_notification_subtitle(project, thread_id) {
        content.setSubtitle(&NSString::from_str(&subtitle));
    }
    if let Some(proj) = trim_non_empty(project) {
        content.setThreadIdentifier(&NSString::from_str(proj));
    }

    let sound = UNNotificationSound::defaultSound();
    content.setSound(Some(&sound));

    let user_info = build_user_info(project, None, thread_id);
    unsafe {
        content.setUserInfo(&user_info);
    }

    content
}

pub(crate) fn build_notification_request(
    title: &str,
    body: &str,
    project: Option<&str>,
    thread_id: Option<&str>,
) -> Retained<UNNotificationRequest> {
    let identifier = next_notification_identifier(project, thread_id);
    let content = build_notification_content(title, body, project, thread_id);
    UNNotificationRequest::requestWithIdentifier_content_trigger(
        &NSString::from_str(&identifier),
        &content,
        None,
    )
}

fn activate_macos_app_on_main_thread() {
    if let Some(mtm) = MainThreadMarker::new() {
        let ns_app = NSApplication::sharedApplication(mtm);
        #[allow(deprecated)]
        ns_app.activateIgnoringOtherApps(true);
    }
}

fn handle_notification_response(app_handle: &AppHandle, response: &UNNotificationResponse) {
    let action_id = response.actionIdentifier().to_string();
    if !should_handle_notification_action(&action_id) {
        return;
    }

    let user_info = response.notification().request().content().userInfo();
    // Stash immediately before scheduling onto the main thread so a cold-launch
    // click cannot race ahead of frontend `take_pending_tray_navigate()`.
    let nav_event = extract_navigate_event_from_user_info(&user_info).map(|payload| {
        app_handle
            .state::<AppState>()
            .tray
            .record_pending_navigate_if_unready(payload)
    });

    let app = app_handle.clone();
    let _ = app_handle.run_on_main_thread(move || {
        activate_macos_app_on_main_thread();
        crate::tray::show_and_focus_main_window(&app);
        if let Some(payload) = nav_event {
            let _ = app.emit("tray://navigate", payload);
        }
    });
}

fn request_authorization_if_not_determined(center: &UNUserNotificationCenter) {
    let handler = RcBlock::new(|settings_ptr: NonNull<UNNotificationSettings>| {
        let status = unsafe { settings_ptr.as_ref() }.authorizationStatus();
        if status == UNAuthorizationStatus::NotDetermined {
            let auth_center = UNUserNotificationCenter::currentNotificationCenter();
            let options = UNAuthorizationOptions::Alert
                | UNAuthorizationOptions::Sound
                | UNAuthorizationOptions::Badge;
            let auth_handler = RcBlock::new(|_granted: Bool, err_ptr: *mut NSError| {
                if !err_ptr.is_null() {
                    let err = unsafe { &*err_ptr };
                    eprintln!(
                        "warning: macOS notification authorization request failed: {}",
                        err.localizedDescription()
                    );
                }
            });
            auth_center.requestAuthorizationWithOptions_completionHandler(options, &auth_handler);
        }
    });
    center.getNotificationSettingsWithCompletionHandler(&handler);
}

fn start_get_authorization_status() -> oneshot::Receiver<UNAuthorizationStatus> {
    let (tx, rx) = oneshot::channel::<UNAuthorizationStatus>();
    let tx_slot = Mutex::new(Some(tx));
    let center = UNUserNotificationCenter::currentNotificationCenter();
    let handler = RcBlock::new(move |settings_ptr: NonNull<UNNotificationSettings>| {
        let status = unsafe { settings_ptr.as_ref() }.authorizationStatus();
        if let Ok(mut guard) = tx_slot.lock() {
            if let Some(sender) = guard.take() {
                let _ = sender.send(status);
            }
        }
    });
    center.getNotificationSettingsWithCompletionHandler(&handler);
    rx
}

fn start_add_notification_request(
    title: &str,
    body: &str,
    project: Option<&str>,
    thread_id: Option<&str>,
) -> oneshot::Receiver<Result<(), String>> {
    let (tx, rx) = oneshot::channel::<Result<(), String>>();
    let tx_slot = Mutex::new(Some(tx));
    let center = UNUserNotificationCenter::currentNotificationCenter();
    let request = build_notification_request(title, body, project, thread_id);
    let handler = RcBlock::new(move |err_ptr: *mut NSError| {
        let result = if err_ptr.is_null() {
            Ok(())
        } else {
            let err = unsafe { &*err_ptr };
            Err(err.localizedDescription().to_string())
        };
        if let Ok(mut guard) = tx_slot.lock() {
            if let Some(sender) = guard.take() {
                let _ = sender.send(result);
            }
        }
    });
    center.addNotificationRequest_withCompletionHandler(&request, Some(&handler));
    rx
}

fn request_authorization_and_deliver(
    title: &str,
    body: &str,
    project: Option<&str>,
    thread_id: Option<&str>,
) {
    // Request permission asynchronously so IPC does not block while the user
    // responds to the macOS system permission banner; deliver the pending
    // notification immediately once granted.
    let title_owned = title.to_string();
    let body_owned = body.to_string();
    let project_owned = project.map(str::to_string);
    let thread_owned = thread_id.map(str::to_string);
    let options = UNAuthorizationOptions::Alert
        | UNAuthorizationOptions::Sound
        | UNAuthorizationOptions::Badge;

    let center = UNUserNotificationCenter::currentNotificationCenter();
    let auth_handler = RcBlock::new(move |granted: Bool, err_ptr: *mut NSError| {
        if !err_ptr.is_null() {
            let err = unsafe { &*err_ptr };
            eprintln!(
                "warning: macOS notification authorization error: {}",
                err.localizedDescription()
            );
            return;
        }
        if granted.as_bool() {
            let deliver_center = UNUserNotificationCenter::currentNotificationCenter();
            let req = build_notification_request(
                &title_owned,
                &body_owned,
                project_owned.as_deref(),
                thread_owned.as_deref(),
            );
            let deliver_handler = RcBlock::new(|add_err: *mut NSError| {
                if !add_err.is_null() {
                    let err = unsafe { &*add_err };
                    eprintln!(
                        "warning: failed delivering macOS notification after grant: {}",
                        err.localizedDescription()
                    );
                }
            });
            deliver_center.addNotificationRequest_withCompletionHandler(&req, Some(&deliver_handler));
        }
    });
    center.requestAuthorizationWithOptions_completionHandler(options, &auth_handler);
}

/// Delivers a native macOS notification via `UNUserNotificationCenter`.
///
/// Degrades safely to a no-op when not running inside a `.app` bundle or when
/// notifications have been denied in macOS System Settings.
pub async fn send_notification(
    title: &str,
    body: &str,
    project: Option<&str>,
    thread_id: Option<&str>,
) -> Result<(), String> {
    if title.trim().is_empty() && body.trim().is_empty() {
        return Ok(());
    }

    if !has_valid_app_bundle() {
        log_unbundled_skip_once("send_notification");
        return Ok(());
    }

    let status_rx = start_get_authorization_status();
    let status = tokio::time::timeout(NOTIFICATION_DELIVERY_TIMEOUT, status_rx)
        .await
        .ok()
        .and_then(Result::ok);

    match status {
        Some(UNAuthorizationStatus::Authorized)
        | Some(UNAuthorizationStatus::Provisional)
        | Some(UNAuthorizationStatus::Ephemeral) => {
            let add_rx = start_add_notification_request(title, body, project, thread_id);
            match tokio::time::timeout(NOTIFICATION_DELIVERY_TIMEOUT, add_rx).await {
                Ok(Ok(Ok(()))) | Ok(Err(_)) => {}
                Ok(Ok(Err(err))) => {
                    eprintln!("warning: failed delivering macOS notification: {}", err);
                }
                Err(_) => {
                    eprintln!(
                        "warning: timed out waiting for macOS notification delivery callback"
                    );
                }
            }
        }
        Some(UNAuthorizationStatus::NotDetermined) => {
            request_authorization_and_deliver(title, body, project, thread_id);
        }
        Some(UNAuthorizationStatus::Denied) | None => {
            // Respect macOS System Settings denial (or timeout) silently without
            // falling back to osascript / AppleScript.
        }
        Some(_) => {}
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2_user_notifications::{
        UNNotificationDefaultActionIdentifier, UNNotificationDismissActionIdentifier,
    };

    #[test]
    fn valid_app_bundle_check_requires_id_dot_app_and_info_plist() {
        assert!(is_valid_app_bundle_parts(
            Some("dev.dudu.app"),
            Some(Path::new("/Applications/dudu.app")),
            true
        ));
        assert!(is_valid_app_bundle_parts(
            Some("dev.dudu.app"),
            Some(Path::new("/Users/tester/dudu.APP")),
            true
        ));
        // Dev mode (`cargo run` / `cargo test` binary outside .app)
        assert!(!is_valid_app_bundle_parts(
            None,
            Some(Path::new("/repo/src-tauri/target/debug")),
            false
        ));
        assert!(!is_valid_app_bundle_parts(
            Some("dev.dudu.app"),
            Some(Path::new("/repo/src-tauri/target/debug")),
            true
        ));
        // Empty bundle identifier
        assert!(!is_valid_app_bundle_parts(
            Some("   "),
            Some(Path::new("/Applications/dudu.app")),
            true
        ));
        // Missing Info.plist
        assert!(!is_valid_app_bundle_parts(
            Some("dev.dudu.app"),
            Some(Path::new("/Applications/dudu.app")),
            false
        ));
    }

    #[test]
    fn cargo_test_process_is_not_treated_as_bundled_app() {
        assert!(!has_valid_app_bundle());
    }

    #[tokio::test]
    async fn send_notification_degrades_safely_outside_app_bundle() {
        // The fallback writes (and may rotate) startup.log. Isolate its data
        // directory in a child process so parallel tests keep their environment.
        const CHILD_DIR: &str = "DUDU_TEST_UNBUNDLED_NOTIFY_DIR";
        if let Some(dir) = std::env::var_os(CHILD_DIR) {
            assert_eq!(std::env::var_os("LOCALAPPDATA"), Some(dir));
        } else {
            let dir = tempfile::tempdir().unwrap();
            let thread = std::thread::current();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", thread.name().unwrap(), "--nocapture"])
                .env(CHILD_DIR, dir.path())
                .env("LOCALAPPDATA", dir.path())
                .output()
                .unwrap();
            assert!(output.status.success(), "{output:?}");
            let log = std::fs::read_to_string(dir.path().join("dev.dudu.app/startup.log")).unwrap();
            assert!(log.contains("macos_notify: skipped (send_notification;"));
            return;
        }

        let res = send_notification(
            "dudu · Waiting for you",
            "Approve task",
            Some("pm-dudu"),
            Some("task-123"),
        )
        .await;
        assert!(res.is_ok());
    }

    #[test]
    fn subtitle_and_navigation_event_formatting() {
        assert_eq!(
            format_notification_subtitle(Some("pm-dudu"), Some("task-1")),
            Some("pm-dudu · task-1".to_string())
        );
        assert_eq!(
            format_notification_subtitle(Some("pm-dudu"), Some("  ")),
            Some("pm-dudu".to_string())
        );
        assert_eq!(
            format_notification_subtitle(None, Some("task-1")),
            Some("task-1".to_string())
        );
        assert_eq!(format_notification_subtitle(None, None), None);

        assert_eq!(
            build_navigate_event(
                Some(" pm-dudu ".to_string()),
                None,
                Some(" task-1 ".to_string())
            ),
            Some(TrayNavigateEvent {
                project: "pm-dudu".to_string(),
                machine: None,
                thread_id: Some("task-1".to_string()),
                quick_id: None,
            })
        );
        assert_eq!(
            build_navigate_event(Some("   ".to_string()), None, Some("task-1".to_string())),
            None
        );
    }

    #[test]
    fn notification_content_and_user_info_round_trip_native_objc() {
        let req = build_notification_request(
            "dudu · 等你确认",
            "需要确认发布方案",
            Some("mac-studio/pm-dudu"),
            Some("task-42"),
        );

        assert!(req.identifier().to_string().starts_with("dudu-"));
        assert!(req.trigger().is_none());

        let content = req.content();
        assert_eq!(content.title().to_string(), "dudu · 等你确认");
        assert_eq!(content.body().to_string(), "需要确认发布方案");
        assert_eq!(content.subtitle().to_string(), "mac-studio/pm-dudu · task-42");
        assert_eq!(content.threadIdentifier().to_string(), "mac-studio/pm-dudu");
        assert!(content.sound().is_some());

        let user_info = content.userInfo();
        let nav = extract_navigate_event_from_user_info(&user_info);
        assert_eq!(
            nav,
            Some(TrayNavigateEvent {
                project: "mac-studio/pm-dudu".to_string(),
                machine: None,
                thread_id: Some("task-42".to_string()),
                quick_id: None,
            })
        );
    }

    #[test]
    fn notification_identifiers_are_unique_across_calls() {
        let a = next_notification_identifier(Some("pm-dudu"), Some("task-1"));
        let b = next_notification_identifier(Some("pm-dudu"), Some("task-1"));
        assert_ne!(a, b);
    }

    #[test]
    fn action_filter_ignores_dismiss_and_accepts_default_click() {
        let default_id = unsafe { UNNotificationDefaultActionIdentifier }.to_string();
        let dismiss_id = unsafe { UNNotificationDismissActionIdentifier }.to_string();
        assert!(should_handle_notification_action(&default_id));
        assert!(!should_handle_notification_action(&dismiss_id));
    }

    #[test]
    fn delegate_class_registers_and_responds_to_un_delegate_selectors() {
        use objc2::{sel, ClassType};

        let cls = DuduNotificationDelegate::class();
        assert!(cls.responds_to(sel!(
            userNotificationCenter:willPresentNotification:withCompletionHandler:
        )));
        assert!(cls.responds_to(sel!(
            userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:
        )));
    }

    #[test]
    fn notification_sources_never_invoke_osascript() {
        let notify_src = include_str!("macos_notify.rs");
        let tray_src = include_str!("tray.rs");
        // Strip test modules when checking production code so comments/assertions here don't self-match.
        let notify_prod = notify_src.split("#[cfg(test)]").next().unwrap_or(notify_src);
        let tray_prod = tray_src.split("#[cfg(test)]").next().unwrap_or(tray_src);

        for (name, src) in [("macos_notify.rs", notify_prod), ("tray.rs", tray_prod)] {
            assert!(
                !src.contains("Command::new(\"osascript\")"),
                "{name} must never invoke osascript"
            );
            assert!(
                !src.contains("display notification"),
                "{name} must never use AppleScript display notification"
            );
        }
    }
}
