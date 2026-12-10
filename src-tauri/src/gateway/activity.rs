//! Host activity & macOS HID idle / screen-lock detection for anti-spam push suppression.
//!
//! Suppresses Bark/ntfy/Webhook pushes when the user is actively typing or mousing at their Mac
//! (e.g. inside Herdr Desktop or `dudu-app`), and resumes immediately once the Mac screen is
//! locked or `HIDIdleTime >= quiet_when_focused_secs`.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
#[cfg(target_os = "macos")]
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct HostActivitySnapshot {
    /// Seconds since last keyboard/mouse/trackpad input on the host OS, if known.
    pub hid_idle_secs: Option<u64>,
    /// True if the host console / screen session is currently locked.
    pub screen_locked: bool,
}

/// Parse `"HIDIdleTime" = <nanoseconds>` from `ioreg -c IOHIDSystem -d 4` output,
/// returning whole idle seconds (`ns / 1_000_000_000`).
pub fn parse_hid_idle_seconds_from_ioreg(raw: &str) -> Option<u64> {
    let mut min_ns: Option<u64> = None;
    for line in raw.lines() {
        let Some(key_pos) = line.find("\"HIDIdleTime\"") else {
            continue;
        };
        let after_key = &line[key_pos + "\"HIDIdleTime\"".len()..];
        let Some(eq_pos) = after_key.find('=') else {
            continue;
        };
        let rhs = after_key[eq_pos + 1..].trim();
        let digits: String = rhs.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(ns) = digits.parse::<u64>() {
            min_ns = Some(match min_ns {
                Some(prev) => prev.min(ns),
                None => ns,
            });
        }
    }
    min_ns.map(|ns| ns / 1_000_000_000)
}

/// Parse macOS screen/console lock state from `ioreg -n Root -d1 -a` XML plist output
/// (or plain `ioreg` text fallback), checking both `CGSSessionScreenIsLocked` and `IOConsoleLocked`.
pub fn parse_screen_locked_from_ioreg(raw: &str) -> bool {
    for key_name in ["CGSSessionScreenIsLocked", "IOConsoleLocked"] {
        let xml_key = format!("<key>{}</key>", key_name);
        let mut search_slice = raw;
        while let Some(pos) = search_slice.find(&xml_key) {
            let after = search_slice[pos + xml_key.len()..].trim_start();
            if after.starts_with("<true/>") {
                return true;
            }
            search_slice = after;
        }

        // Plain-text ioreg fallback: `"CGSSessionScreenIsLocked" = Yes` / `true`
        let text_key = format!("\"{}\"", key_name);
        for line in raw.lines() {
            if let Some(pos) = line.find(&text_key) {
                let after = &line[pos + text_key.len()..];
                if let Some(eq) = after.find('=') {
                    let val = after[eq + 1..].trim();
                    if val.starts_with("Yes") || val.starts_with("true") || val == "1" {
                        return true;
                    }
                }
            }
        }
    }
    false
}

#[cfg(target_os = "macos")]
fn run_ioreg_with_timeout(args: &[&str], timeout: Duration) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};

    let mut child = Command::new("/usr/sbin/ioreg")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let mut stdout_pipe = child.stdout.take()?;
    let reader_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout_pipe.read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let bytes = reader_handle.join().ok()?;
                if !status.success() {
                    return None;
                }
                return Some(String::from_utf8_lossy(&bytes).into_owned());
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// Query macOS IOKit `IOHIDSystem` for seconds since the user last touched keyboard/mouse/trackpad
/// (bounded by a strict 1.5s timeout).
#[cfg(target_os = "macos")]
pub fn macos_hid_idle_seconds() -> Option<u64> {
    let out = run_ioreg_with_timeout(&["-c", "IOHIDSystem", "-d", "4"], Duration::from_millis(1500))?;
    parse_hid_idle_seconds_from_ioreg(&out)
}

#[cfg(not(target_os = "macos"))]
pub fn macos_hid_idle_seconds() -> Option<u64> {
    None
}

/// Query macOS IOKit Root console properties to detect whether the screen is locked
/// (bounded by a strict 1.5s timeout).
#[cfg(target_os = "macos")]
pub fn macos_screen_is_locked() -> bool {
    run_ioreg_with_timeout(&["-n", "Root", "-d1", "-a"], Duration::from_millis(1500))
        .map(|out| parse_screen_locked_from_ioreg(&out))
        .unwrap_or(false)
}

#[cfg(not(target_os = "macos"))]
pub fn macos_screen_is_locked() -> bool {
    false
}

/// Probe current host HID idle seconds and screen lock state.
pub fn sample_host_activity() -> HostActivitySnapshot {
    let hid_idle_secs = macos_hid_idle_seconds();
    let screen_locked = macos_screen_is_locked();
    HostActivitySnapshot {
        hid_idle_secs,
        screen_locked,
    }
}

pub type HostActivityProbeFn = Arc<dyn Fn() -> HostActivitySnapshot + Send + Sync>;

/// Tracks both Tauri desktop window focus (in `dudu-app`) and OS-level HID idle + screen lock
/// (so typing in **Herdr Desktop** on the same Mac suppresses redundant mobile pushes too!).
pub struct DesktopFocusTracker {
    pub desktop_focused: AtomicBool,
    pub last_focused_ms: AtomicU64,
    host_probe: Option<HostActivityProbeFn>,
}

impl std::fmt::Debug for DesktopFocusTracker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DesktopFocusTracker")
            .field("desktop_focused", &self.desktop_focused.load(Ordering::Relaxed))
            .field("last_focused_ms", &self.last_focused_ms.load(Ordering::Relaxed))
            .field("has_host_probe", &self.host_probe.is_some())
            .finish()
    }
}

impl Default for DesktopFocusTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl DesktopFocusTracker {
    /// Pure window-focus tracker without live OS subprocess probing (ideal for isolated unit tests).
    pub fn new() -> Self {
        Self {
            desktop_focused: AtomicBool::new(false),
            last_focused_ms: AtomicU64::new(0),
            host_probe: None,
        }
    }

    /// Production tracker for `dudu-app` (combines window focus + macOS HID idle + screen lock).
    pub fn for_desktop_app() -> Self {
        Self::with_probe(Arc::new(sample_host_activity))
    }

    /// Production tracker for headless `dudu-daemon` (macOS HID idle + screen lock).
    pub fn for_headless_daemon() -> Self {
        Self::with_probe(Arc::new(sample_host_activity))
    }

    /// Construct with a custom host activity probe (for deterministic testing).
    pub fn with_probe(probe: HostActivityProbeFn) -> Self {
        Self {
            desktop_focused: AtomicBool::new(false),
            last_focused_ms: AtomicU64::new(0),
            host_probe: Some(probe),
        }
    }

    pub fn set_focused(&self, focused: bool, now_ms: u64) {
        if focused {
            self.desktop_focused.store(true, Ordering::SeqCst);
            self.last_focused_ms.store(now_ms, Ordering::SeqCst);
        } else {
            let was_focused = self.desktop_focused.swap(false, Ordering::SeqCst);
            if was_focused || self.last_focused_ms.load(Ordering::SeqCst) > 0 {
                self.last_focused_ms.store(now_ms, Ordering::SeqCst);
            }
        }
    }

    pub fn sample_host(&self) -> Option<HostActivitySnapshot> {
        self.host_probe.as_ref().map(|p| p())
    }

    /// Determine whether outgoing mobile push notifications should be suppressed right now.
    ///
    /// Rules when `quiet_when_focused_secs > 0`:
    /// - If `quiet_when_focused_secs == 0`, suppression is disabled -> NEVER suppress (`false`).
    /// - If host screen is locked (`screen_locked == true`), user is away -> NEVER suppress (`false`).
    /// - Suppress if `dudu-app` window is focused OR unfocused `< quiet_when_focused_secs` ago.
    /// - Suppress if host OS HID idle time `idle < quiet_when_focused_secs` (e.g. user is actively
    ///   typing in Herdr Desktop!). Once `idle >= quiet_when_focused_secs`, pushes fire immediately.
    pub fn should_suppress(&self, quiet_when_focused_secs: u64, now_ms: u64) -> bool {
        if quiet_when_focused_secs == 0 {
            return false;
        }

        let quiet_ms = quiet_when_focused_secs.saturating_mul(1000);
        let win_focused = self.desktop_focused.load(Ordering::SeqCst);
        let last_ms = self.last_focused_ms.load(Ordering::SeqCst);
        let win_recent = last_ms > 0 && now_ms.saturating_sub(last_ms) < quiet_ms;

        if let Some(ref probe) = self.host_probe {
            let snap = probe();
            if snap.screen_locked {
                return false;
            }
            if win_focused || win_recent {
                return true;
            }
            if let Some(idle_secs) = snap.hid_idle_secs {
                if idle_secs < quiet_when_focused_secs {
                    return true;
                }
            }
            return false;
        }

        win_focused || win_recent
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    #[test]
    fn test_parse_hid_idle_seconds_from_ioreg_samples() {
        let sample = r#"
+-o Root  <class IORegistryEntry, id 0x100000100, retain 22>
  +-o AppleARMPE  <class AppleARMPE, id 0x100000115>
    +-o IOHIDSystem  <class IOHIDSystem, id 0x1000002b8, registered, matched, active, busy 0>
        {
          "IOClass" = "IOHIDSystem"
          "HIDIdleTime" = 42850123999
        }
"#;
        assert_eq!(parse_hid_idle_seconds_from_ioreg(sample), Some(42));

        let sub_second = r#"    | |     "HIDIdleTime" = 186393041"#;
        assert_eq!(parse_hid_idle_seconds_from_ioreg(sub_second), Some(0));

        assert_eq!(parse_hid_idle_seconds_from_ioreg("no idle field here"), None);
    }

    #[test]
    fn test_parse_screen_locked_plist_and_text() {
        let unlocked_plist = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
    <key>IOConsoleLocked</key>
    <false/>
    <key>IOConsoleUsers</key>
    <array>
        <dict>
            <key>CGSSessionScreenIsLocked</key>
            <false/>
        </dict>
    </array>
</dict>
</plist>"#;
        assert!(!parse_screen_locked_from_ioreg(unlocked_plist));

        let locked_cgs_plist = r#"<plist version="1.0"><dict>
    <key>IOConsoleLocked</key>
    <false/>
    <key>IOConsoleUsers</key>
    <array><dict>
        <key>CGSSessionScreenIsLocked</key>
        <true/>
    </dict></array>
</dict></plist>"#;
        assert!(parse_screen_locked_from_ioreg(locked_cgs_plist));

        let locked_console_plist = r#"<plist version="1.0"><dict>
    <key>IOConsoleLocked</key>
    <true/>
</dict></plist>"#;
        assert!(parse_screen_locked_from_ioreg(locked_console_plist));
    }

    #[test]
    fn test_daemon_and_desktop_idle_suppression_matrix() {
        let idle_val = Arc::new(AtomicU64::new(5));
        let locked_val = Arc::new(AtomicBool::new(false));

        let idle_c = idle_val.clone();
        let locked_c = locked_val.clone();
        let tracker = DesktopFocusTracker::with_probe(Arc::new(move || HostActivitySnapshot {
            hid_idle_secs: Some(idle_c.load(Ordering::SeqCst)),
            screen_locked: locked_c.load(Ordering::SeqCst),
        }));

        let now = 1_700_000_000_000u64;

        // 1) Daemon mode (window never focused), user typing in Herdr Desktop (idle = 5s < 60s) -> SUPPRESS!
        assert!(tracker.should_suppress(60, now));

        // 2) `--quiet-secs 0` disables idle suppression even while actively typing (idle = 5s) -> SEND!
        assert!(!tracker.should_suppress(0, now));

        // 3) User steps away from Mac (idle = 60s >= 60s) -> SEND immediately!
        idle_val.store(60, Ordering::SeqCst);
        assert!(!tracker.should_suppress(60, now));

        // 4) User locks Mac screen right after pressing Ctrl+Cmd+Q (idle = 1s AND window was focused) -> SEND!
        idle_val.store(1, Ordering::SeqCst);
        tracker.set_focused(true, now);
        assert!(tracker.should_suppress(60, now + 500)); // Unlocked -> suppressed
        locked_val.store(true, Ordering::SeqCst);
        assert!(!tracker.should_suppress(60, now + 500)); // Screen locked -> sends!
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_live_macos_ioreg_hid_idle_probe_returns_some() {
        assert!(macos_hid_idle_seconds().is_some());
    }
}
