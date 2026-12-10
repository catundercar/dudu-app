#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

const LOOPBACK_NO_PROXY_HOSTS: &[&str] = &[
    "localhost",
    "127.0.0.1",
    "::1",
    "tauri.localhost",
    ".localhost",
];

fn merge_no_proxy_value(existing: Option<&str>) -> String {
    let mut entries: Vec<String> = existing
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect();

    for host in LOOPBACK_NO_PROXY_HOSTS {
        if !entries.iter().any(|item| item.eq_ignore_ascii_case(host)) {
            entries.push((*host).to_string());
        }
    }

    entries.join(",")
}

#[cfg(windows)]
fn ensure_loopback_no_proxy() {
    let current = std::env::var("NO_PROXY")
        .ok()
        .or_else(|| std::env::var("no_proxy").ok());
    let merged = merge_no_proxy_value(current.as_deref());
    std::env::set_var("NO_PROXY", &merged);
    std::env::set_var("no_proxy", &merged);
}

#[cfg(windows)]
fn install_windows_panic_hook() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let loc = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "<unknown>".to_string());
        let msg = if let Some(s) = info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "<non-string panic payload>".to_string()
        };
        let bt = std::backtrace::Backtrace::force_capture();
        dudu_app_lib::append_startup_log(&format!(
            "PANIC at {}: {}\n{}",
            loc, msg, bt
        ));
        prev(info);
    }));
}

fn main() {
    #[cfg(windows)]
    {
        install_windows_panic_hook();
        ensure_loopback_no_proxy();
    }
    dudu_app_lib::run()
}

#[cfg(test)]
mod tests {
    use super::merge_no_proxy_value;

    #[test]
    fn merge_no_proxy_preserves_existing_and_deduplicates_loopback() {
        assert_eq!(
            merge_no_proxy_value(None),
            "localhost,127.0.0.1,::1,tauri.localhost,.localhost"
        );
        assert_eq!(
            merge_no_proxy_value(Some("corp.internal, LOCALHOST, 10.0.0.0/8 , tauri.localhost")),
            "corp.internal,LOCALHOST,10.0.0.0/8,tauri.localhost,127.0.0.1,::1,.localhost"
        );
    }
}
