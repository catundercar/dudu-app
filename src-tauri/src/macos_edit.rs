//! Give the standard Edit menu first refusal before WKWebView handles key equivalents.
use block2::RcBlock;
use objc2::{rc::Retained, runtime::AnyObject, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSEvent, NSEventMask, NSEventModifierFlags as Flags, NSWindow};
use std::ptr::NonNull;

pub struct EditMonitor(Retained<AnyObject>);

fn is_edit_shortcut(flags: Flags, key: &str) -> bool {
    let modifiers = flags & (Flags::Command | Flags::Option | Flags::Control | Flags::Shift);
    (modifiers == Flags::Command && matches!(key, "a" | "c" | "v" | "x" | "z"))
        || (modifiers == (Flags::Command | Flags::Shift) && key.eq_ignore_ascii_case("z"))
}

impl EditMonitor {
    pub fn install(window: &tauri::WebviewWindow) -> Option<Self> {
        let mtm = MainThreadMarker::new()?;
        // The Tauri window lives through RunEvent::Exit. Only retain its number.
        let native = unsafe { &*window.ns_window().ok()?.cast::<NSWindow>() };
        let number = native.windowNumber();
        let handler = RcBlock::new(move |event: NonNull<NSEvent>| {
            // AppKit supplies a live NSEvent on the main thread for this callback.
            let key_down = unsafe { event.as_ref() };
            if key_down.windowNumber() == number
                && key_down.modifierFlags().contains(Flags::Command)
            {
                let key = key_down
                    .charactersIgnoringModifiers()
                    .map(|s| s.to_string().to_lowercase());
                if key.is_some_and(|k| is_edit_shortcut(key_down.modifierFlags(), &k)) {
                    let app = NSApplication::sharedApplication(mtm);
                    if app.keyWindow().is_some_and(|w| w.windowNumber() == number)
                        && app
                            .mainMenu()
                            .is_some_and(|menu| menu.performKeyEquivalent(key_down))
                    {
                        return std::ptr::null_mut(); // AppKit already delivered the editing action.
                    }
                }
            }
            event.as_ptr()
        });
        unsafe {
            NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &handler)
        }
        .map(Self)
    }
}

impl Drop for EditMonitor {
    fn drop(&mut self) {
        // This object is owned by Tauri's main-thread run callback.
        unsafe { NSEvent::removeMonitor(&self.0) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_standard_edit_shortcuts_are_routed_to_the_menu() {
        for key in ["a", "c", "v", "x", "z"] {
            assert!(is_edit_shortcut(Flags::Command, key));
            assert!(!is_edit_shortcut(Flags::Command | Flags::Option, key));
            assert!(!is_edit_shortcut(Flags::Control, key));
        }
        assert!(is_edit_shortcut(Flags::Command | Flags::Shift, "Z"));
        assert!(!is_edit_shortcut(Flags::Command | Flags::Shift, "v"));
        assert!(!is_edit_shortcut(Flags::Command, "k"));
    }
}
