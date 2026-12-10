#[cfg(any(target_os = "android", target_os = "ios"))]
fn main() {}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod cli {
    use std::path::Path;
    use std::sync::Arc;
    use std::time::Duration;

    use serde::{Deserialize, Serialize};
    use serde_json::{json, Value};
    use tokio::sync::watch;

    use dudu_app_lib::gateway::activity::{macos_hid_idle_seconds, macos_screen_is_locked, DesktopFocusTracker};
    use dudu_app_lib::gateway::config::{
        discover_network_addresses, preferred_pair_base_url, GatewayConfig, GatewayStore,
        DEFAULT_GATEWAY_PORT,
    };
    use dudu_app_lib::gateway::pairing::{
        build_web_pair_url, format_pair_code_display, PairCodeInfo, PairingManager,
    };
    use dudu_app_lib::gateway::push::{
        normalize_bark_url, normalize_ntfy_input, spawn_push_monitor, PushConfig, PushEngine,
    };
    use dudu_app_lib::gateway::qr::render_unicode_qr;
    use dudu_app_lib::gateway::GatewayManager;
    use dudu_app_lib::hc_client::{hc_terminals_core, spawn_hc_event_stream};
    use dudu_app_lib::host_core::HostCore;
    use dudu_app_lib::pmlib_bridge::pm_state_core;
    use dudu_app_lib::shell_env::detect_home_dir;

    #[derive(Debug, Default)]
    struct CommonServeFlags {
        host: Option<String>,
        port: Option<u16>,
        public_origin: Option<String>,
        name: Option<String>,
    }

    fn parse_serve_flags(args: &[String]) -> Result<CommonServeFlags, String> {
        let mut flags = CommonServeFlags::default();
        let mut i = 0;
        while i < args.len() {
            let arg = args[i].as_str();
            let next_val = |flag_name: &str, idx: &mut usize| -> Result<String, String> {
                *idx += 1;
                args.get(*idx)
                    .cloned()
                    .ok_or_else(|| format!("missing value for {}", flag_name))
            };

            if arg == "--host" {
                flags.host = Some(next_val("--host", &mut i)?);
            } else if let Some(v) = arg.strip_prefix("--host=") {
                flags.host = Some(v.to_string());
            } else if arg == "--port" {
                let raw = next_val("--port", &mut i)?;
                let p = raw
                    .parse::<u16>()
                    .map_err(|_| format!("invalid port '{}'", raw))?;
                if p == 0 {
                    return Err("port must be between 1 and 65535".to_string());
                }
                flags.port = Some(p);
            } else if let Some(v) = arg.strip_prefix("--port=") {
                let p = v
                    .parse::<u16>()
                    .map_err(|_| format!("invalid port '{}'", v))?;
                if p == 0 {
                    return Err("port must be between 1 and 65535".to_string());
                }
                flags.port = Some(p);
            } else if arg == "--public-origin" {
                flags.public_origin = Some(next_val("--public-origin", &mut i)?);
            } else if let Some(v) = arg.strip_prefix("--public-origin=") {
                flags.public_origin = Some(v.to_string());
            } else if arg == "--name" {
                flags.name = Some(next_val("--name", &mut i)?);
            } else if let Some(v) = arg.strip_prefix("--name=") {
                flags.name = Some(v.to_string());
            } else if arg == "-h" || arg == "--help" {
                print_usage();
                std::process::exit(0);
            } else {
                return Err(format!("unknown argument '{}'", arg));
            }
            i += 1;
        }
        Ok(flags)
    }

    fn apply_flags_to_config(base: GatewayConfig, flags: &CommonServeFlags) -> GatewayConfig {
        let mut cfg = base;
        cfg.enabled = true;
        if let Some(ref h) = flags.host {
            cfg.bind_host = h.clone();
        }
        if let Some(p) = flags.port {
            cfg.port = p;
        }
        if let Some(ref po) = flags.public_origin {
            cfg.public_origin = Some(po.clone());
        }
        if let Some(ref n) = flags.name {
            cfg.host_name = n.clone();
        }
        cfg.sanitized()
    }

    fn parse_on_off(flag_name: &str, raw: &str) -> Result<bool, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "on" | "true" | "1" | "yes" | "enable" | "enabled" => Ok(true),
            "off" | "false" | "0" | "no" | "disable" | "disabled" => Ok(false),
            other => Err(format!(
                "invalid value '{}' for {} (expected `on` or `off`)",
                other, flag_name
            )),
        }
    }

    pub fn apply_push_set_args(base: PushConfig, args: &[String]) -> Result<(PushConfig, bool), String> {
        let mut cfg = base;
        let mut as_json = false;
        let mut explicit_channel: Option<String> = None;
        let mut inferred_channel: Option<String> = None;
        let mut pending_ntfy_val: Option<String> = None;
        let mut pending_ntfy_server: Option<String> = None;

        let mut i = 0;
        while i < args.len() {
            let arg = args[i].as_str();
            let next_val = |flag_name: &str, idx: &mut usize| -> Result<String, String> {
                *idx += 1;
                args.get(*idx)
                    .cloned()
                    .ok_or_else(|| format!("missing value for {}", flag_name))
            };

            if arg == "--enable" {
                cfg.enabled = true;
            } else if arg == "--disable" {
                cfg.enabled = false;
            } else if arg == "--json" {
                as_json = true;
            } else if arg == "--channel" {
                explicit_channel = Some(next_val("--channel", &mut i)?);
            } else if let Some(v) = arg.strip_prefix("--channel=") {
                explicit_channel = Some(v.to_string());
            } else if arg == "--bark" {
                let v = next_val("--bark", &mut i)?;
                cfg.bark_url = normalize_bark_url(&v);
                inferred_channel = Some("bark".to_string());
            } else if let Some(v) = arg.strip_prefix("--bark=") {
                cfg.bark_url = normalize_bark_url(v);
                inferred_channel = Some("bark".to_string());
            } else if arg == "--ntfy" {
                pending_ntfy_val = Some(next_val("--ntfy", &mut i)?);
                inferred_channel = Some("ntfy".to_string());
            } else if let Some(v) = arg.strip_prefix("--ntfy=") {
                pending_ntfy_val = Some(v.to_string());
                inferred_channel = Some("ntfy".to_string());
            } else if arg == "--ntfy-server" {
                pending_ntfy_server = Some(next_val("--ntfy-server", &mut i)?);
            } else if let Some(v) = arg.strip_prefix("--ntfy-server=") {
                pending_ntfy_server = Some(v.to_string());
            } else if arg == "--webhook" {
                let v = next_val("--webhook", &mut i)?;
                cfg.webhook_url = if v.trim().is_empty() {
                    None
                } else {
                    Some(v.trim().to_string())
                };
                inferred_channel = Some("webhook".to_string());
            } else if let Some(v) = arg.strip_prefix("--webhook=") {
                cfg.webhook_url = if v.trim().is_empty() {
                    None
                } else {
                    Some(v.trim().to_string())
                };
                inferred_channel = Some("webhook".to_string());
            } else if arg == "--quiet-secs" {
                let raw = next_val("--quiet-secs", &mut i)?;
                cfg.quiet_when_focused_secs = raw
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --quiet-secs value '{}'", raw))?;
            } else if let Some(v) = arg.strip_prefix("--quiet-secs=") {
                cfg.quiet_when_focused_secs = v
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --quiet-secs value '{}'", v))?;
            } else if arg == "--blocked" {
                let raw = next_val("--blocked", &mut i)?;
                cfg.notify_blocked = parse_on_off("--blocked", &raw)?;
            } else if let Some(v) = arg.strip_prefix("--blocked=") {
                cfg.notify_blocked = parse_on_off("--blocked", v)?;
            } else if arg == "--dialog" {
                let raw = next_val("--dialog", &mut i)?;
                cfg.notify_pm_dialog = parse_on_off("--dialog", &raw)?;
            } else if let Some(v) = arg.strip_prefix("--dialog=") {
                cfg.notify_pm_dialog = parse_on_off("--dialog", v)?;
            } else if arg == "--reply" {
                let raw = next_val("--reply", &mut i)?;
                cfg.notify_pm_reply = parse_on_off("--reply", &raw)?;
            } else if let Some(v) = arg.strip_prefix("--reply=") {
                cfg.notify_pm_reply = parse_on_off("--reply", v)?;
            } else {
                return Err(format!("unknown argument '{}' for `push set`", arg));
            }
            i += 1;
        }

        if let Some(ref ntfy_raw) = pending_ntfy_val {
            let (srv, topic) = normalize_ntfy_input(
                ntfy_raw,
                pending_ntfy_server.as_deref().or(cfg.ntfy_url.as_deref()),
            );
            cfg.ntfy_url = srv;
            cfg.ntfy_topic = topic;
        } else if let Some(ref srv_raw) = pending_ntfy_server {
            let trimmed = srv_raw.trim().trim_end_matches('/');
            cfg.ntfy_url = if trimmed.is_empty() {
                None
            } else if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
                Some(trimmed.to_string())
            } else {
                Some(format!("https://{}", trimmed))
            };
        }

        if let Some(ch) = explicit_channel {
            let lower = ch.trim().to_ascii_lowercase();
            if !matches!(lower.as_str(), "bark" | "ntfy" | "webhook") {
                return Err(format!(
                    "invalid push channel '{}' (expected `bark`, `ntfy`, or `webhook`)",
                    ch
                ));
            }
            cfg.channel = lower;
        } else if let Some(ch) = inferred_channel {
            cfg.channel = ch;
        }

        Ok((cfg.sanitized(), as_json))
    }

    pub fn format_pair_terminal_banner(info: &PairCodeInfo) -> Result<String, String> {
        let qr_block = render_unicode_qr(&info.uri)?;
        let formatted_code = format_pair_code_display(&info.code);
        let web_url = if info.web_url.trim().is_empty() {
            build_web_pair_url(&info.base_url, &info.code)
        } else {
            info.web_url.clone()
        };

        let mut out = String::new();
        out.push_str("\nScan with iPhone Camera to pair with dudu:\n\n");
        for line in qr_block.lines() {
            out.push_str("  ");
            out.push_str(line);
            out.push('\n');
        }
        out.push('\n');
        out.push_str(&format!(
            "  Pairing Code (5m):  {}\n",
            formatted_code
        ));
        out.push_str(&format!("  Host Name:          {}\n", info.host_name));
        out.push_str(&format!("  Gateway URL:        {}\n", info.base_url));
        out.push_str(&format!("  Deep Link:          {}\n", info.uri));
        out.push_str(&format!("  Web Fallback URL:   {}\n", web_url));
        Ok(out)
    }

    fn xml_escape(input: &str) -> String {
        input
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&apos;")
    }

    pub fn render_launchd_plist(exe_path: &Path, home_dir: &Path, argv: &[String]) -> String {
        let mut args_xml = String::new();
        args_xml.push_str(&format!(
            "        <string>{}</string>\n",
            xml_escape(&exe_path.to_string_lossy())
        ));
        for a in argv {
            args_xml.push_str(&format!("        <string>{}</string>\n", xml_escape(a)));
        }

        let home_str = home_dir.to_string_lossy();
        let path_val = format!(
            "{}/.cargo/bin:/opt/homebrew/bin:{}/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            home_str, home_str
        );
        let stdout_log = home_dir.join("Library/Logs/dudu-daemon.log");
        let stderr_log = home_dir.join("Library/Logs/dudu-daemon.err.log");

        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>dev.dudu.daemon</string>
    <key>ProgramArguments</key>
    <array>
{args_xml}    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>WorkingDirectory</key>
    <string>{home}</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>HOME</key>
        <string>{home}</string>
        <key>PATH</key>
        <string>{path}</string>
    </dict>
    <key>StandardOutPath</key>
    <string>{stdout}</string>
    <key>StandardErrorPath</key>
    <string>{stderr}</string>
</dict>
</plist>
"#,
            args_xml = args_xml,
            home = xml_escape(&home_str),
            path = xml_escape(&path_val),
            stdout = xml_escape(&stdout_log.to_string_lossy()),
            stderr = xml_escape(&stderr_log.to_string_lossy()),
        )
    }

    pub fn render_systemd_unit(exe_path: &Path, home_dir: &Path, argv: &[String]) -> String {
        let quote_systemd = |s: &str| -> String {
            if s.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':' | '='))
            {
                s.to_string()
            } else {
                format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
            }
        };

        let mut parts = Vec::with_capacity(1 + argv.len());
        parts.push(quote_systemd(&exe_path.to_string_lossy()));
        for a in argv {
            parts.push(quote_systemd(a));
        }
        let exec_start = parts.join(" ");
        let home_str = home_dir.to_string_lossy();
        let path_val = format!(
            "{}/.cargo/bin:{}/.local/bin:/usr/local/bin:/usr/bin:/bin",
            home_str, home_str
        );

        format!(
            r#"[Unit]
Description=dudu Headless Remote Gateway Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory={home}
Environment="HOME={home}"
Environment="PATH={path}"
ExecStart={exec_start}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
"#,
            home = home_str,
            path = path_val,
            exec_start = exec_start,
        )
    }

    fn print_usage() {
        eprintln!(
            "dudu-daemon {} — Headless Remote Gateway & Push Daemon\n\n\
USAGE:\n  \
  dudu-daemon serve [--host 127.0.0.1] [--port 7341] [--public-origin <url>] [--name <hostName>]\n  \
  dudu-daemon pair [--url <base_url>] [--json]\n  \
  dudu-daemon status [--json]\n  \
  dudu-daemon doctor [--json]\n  \
  dudu-daemon push status [--json]\n  \
  dudu-daemon push set [--enable|--disable] [--bark <bark_url_or_key>] [--ntfy <topic_or_url>] [--ntfy-server <url>] [--webhook <url>] [--quiet-secs <N>] [--blocked on|off] [--dialog on|off] [--reply on|off]\n  \
  dudu-daemon push test [--json]\n  \
  dudu-daemon devices ls [--json]\n  \
  dudu-daemon devices revoke <id>\n  \
  dudu-daemon service print [--host ...] [--port 7341] [--public-origin ...] [--name ...]",
            env!("CARGO_PKG_VERSION")
        );
    }

    async fn cmd_serve(args: &[String]) -> Result<(), String> {
        let flags = parse_serve_flags(args)?;
        let store = GatewayStore::from_env();
        let cfg = apply_flags_to_config(store.load_config(), &flags);
        let _ = store.save_config(&cfg);

        let core = HostCore::new_arc();
        // Use OS HID idle + screen lock tracking so typing in Herdr Desktop suppresses redundant mobile pushes!
        let focus = Arc::new(DesktopFocusTracker::for_headless_daemon());
        let gateway = Arc::new(GatewayManager::new(core.clone(), store, focus));

        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let env = core.get_env().await;
        if env.ledger_home.is_dir() {
            core.watcher.ensure_watching(&env.ledger_home);
        }
        let wb_sock_path = env.ledger_home.join("run").join("workbench.sock");
        if let Err(err) = core
            .workbench
            .start_control_socket(
                wb_sock_path,
                dudu_app_lib::workbench::HostRole::Daemon,
                shutdown_rx.clone(),
            )
            .await
        {
            eprintln!("warning: failed to start workbench control socket: {err}");
        }

        spawn_hc_event_stream(core.clone(), shutdown_rx.clone());
        spawn_push_monitor(core.clone(), gateway.push_engine().clone(), shutdown_rx);

        let bound_addr = gateway.start_with_config(&cfg).await?;
        let addrs = discover_network_addresses(bound_addr.port());
        let rec_url = preferred_pair_base_url(&cfg, &addrs);
        let paired_count = gateway.pairing_manager().list_devices().len();

        println!(
            "dudu-daemon v{} listening on http://{} (hostName: {}, pairedDevices: {})",
            env!("CARGO_PKG_VERSION"),
            bound_addr,
            cfg.host_name,
            paired_count
        );
        println!("recommended endpoint: {}", rec_url);
        for a in &addrs {
            if a.kind == "tailscale" || a.kind == "lan" {
                println!("  [{}] {} -> {}", a.kind, a.name, a.url);
            }
        }

        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};
            let mut sigterm =
                signal(SignalKind::terminate()).map_err(|e| format!("sigterm setup failed: {}", e))?;
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = sigterm.recv() => {}
            }
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
        }

        println!("\nshutting down dudu-daemon...");
        let _ = shutdown_tx.send(true);
        gateway.stop().await;
        core.cleanup_children().await;
        Ok(())
    }

    fn cmd_pair(args: &[String]) -> Result<(), String> {
        let mut custom_url: Option<String> = None;
        let mut custom_name: Option<String> = None;
        let mut as_json = false;
        let mut i = 0;
        while i < args.len() {
            let a = args[i].as_str();
            if a == "--url" {
                i += 1;
                custom_url = Some(
                    args.get(i)
                        .cloned()
                        .ok_or_else(|| "missing value for --url".to_string())?,
                );
            } else if let Some(v) = a.strip_prefix("--url=") {
                custom_url = Some(v.to_string());
            } else if a == "--name" {
                i += 1;
                custom_name = Some(
                    args.get(i)
                        .cloned()
                        .ok_or_else(|| "missing value for --name".to_string())?,
                );
            } else if let Some(v) = a.strip_prefix("--name=") {
                custom_name = Some(v.to_string());
            } else if a == "--json" {
                as_json = true;
            } else if a == "-h" || a == "--help" {
                print_usage();
                return Ok(());
            } else {
                return Err(format!("unknown argument '{}' for `pair`", a));
            }
            i += 1;
        }

        let store = GatewayStore::from_env();
        let cfg = store.load_config();
        let addrs = discover_network_addresses(cfg.port);
        let has_custom_url = custom_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some();
        let base_url = custom_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| preferred_pair_base_url(&cfg, &addrs));
        let alt_url = if has_custom_url {
            None
        } else {
            dudu_app_lib::gateway::config::fallback_pair_base_url(&cfg, &addrs, &base_url)
        };
        let host_name = custom_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cfg.host_name);

        let pairing = PairingManager::new(store);
        let info = pairing.create_pair_code_with_alt(&base_url, alt_url.as_deref(), host_name)?;

        if as_json {
            let payload = json!({
                "code": info.code,
                "formattedCode": format_pair_code_display(&info.code),
                "expiresAtMs": info.expires_at_ms,
                "baseUrl": info.base_url,
                "hostName": info.host_name,
                "uri": info.uri,
                "webUrl": info.web_url,
            });
            println!(
                "{}",
                serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?
            );
        } else {
            print!("{}", format_pair_terminal_banner(&info)?);
        }
        Ok(())
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct DaemonDiagnosticReport {
        pub version: String,
        pub ledger_home: String,
        pub ledger_exists: bool,
        pub ledger_source: String,
        pub hc_available: bool,
        pub hc_path: Option<String>,
        pub hc_version: Option<String>,
        #[serde(default)]
        pub hc_notice: Option<String>,
        pub live_terminals: usize,
        pub connected_machines: usize,
        pub python_path: Option<String>,
        pub pmlib_available: bool,
        pub pmlib_version: Option<String>,
        pub pmlib_rpc_available: bool,
        pub active_projects: usize,
        pub open_tasks: usize,
        pub blocked_tasks: usize,
        pub gateway_probe_url: String,
        pub gateway_reachable: bool,
        pub gateway_host_name: String,
        pub recommended_url: String,
        pub paired_devices: usize,
        pub push_enabled: bool,
        pub push_channel: String,
        pub push_configured: bool,
        pub quiet_when_focused_secs: u64,
        pub notify_blocked: bool,
        pub notify_pm_dialog: bool,
        pub notify_pm_reply: bool,
        pub macos_hid_idle_secs: Option<u64>,
        pub macos_screen_locked: bool,
    }

    fn build_local_health_probe_url(cfg: &GatewayConfig) -> String {
        let port = if cfg.port == 0 {
            DEFAULT_GATEWAY_PORT
        } else {
            cfg.port
        };
        let bh = cfg.bind_host.trim();
        let host = if bh.is_empty() || bh == "0.0.0.0" {
            "127.0.0.1".to_string()
        } else if bh == "::" || bh == "[::]" {
            "[::1]".to_string()
        } else if bh.contains(':') && !bh.starts_with('[') {
            format!("[{}]", bh)
        } else {
            bh.to_string()
        };
        format!("http://{}:{}/api/v1/health", host, port)
    }

    pub async fn collect_daemon_status(
        core: &HostCore,
        store: &GatewayStore,
    ) -> DaemonDiagnosticReport {
        let env = core.get_env().await;
        let cfg = store.load_config();
        let pairing = PairingManager::new(store.clone());
        let push_engine = PushEngine::new(store.clone(), Arc::new(DesktopFocusTracker::new()));
        let push_cfg = push_engine.load_config();

        let ledger_source = if env.pm_home_env.is_some() {
            "$PM_HOME"
        } else if env.ledger_home.ends_with(".claude/pm") {
            "~/.claude/pm"
        } else {
            "~/.dudu"
        }
        .to_string();

        let (live_terminals, connected_machines) = if env.hc_path.is_some() {
            match hc_terminals_core(core, Some(false)).await {
                Ok(payload) => {
                    let live = payload
                        .terminals
                        .iter()
                        .filter(|t| t.state == "live")
                        .count();
                    let conn = payload
                        .machines
                        .iter()
                        .filter(|m| m.state == "connected")
                        .count();
                    (live, conn)
                }
                Err(_) => (0, 0),
            }
        } else {
            (0, 0)
        };

        let mut active_projects = 0usize;
        let mut open_tasks = 0usize;
        let mut blocked_tasks = 0usize;

        if env.python.as_ref().map(|p| p.pmlib_available).unwrap_or(false) {
            if let Ok(state_val) = pm_state_core(core).await {
                if let Some(pms) = state_val.get("pms").and_then(|v| v.as_array()) {
                    active_projects = pms
                        .iter()
                        .filter(|pm| {
                            let archived = match pm.get("archived") {
                                Some(Value::Bool(b)) => *b,
                                Some(Value::String(s)) => !s.trim().is_empty(),
                                _ => false,
                            };
                            !archived
                        })
                        .count();
                }
                if let Some(tasks) = state_val.get("tasks").and_then(|v| v.as_array()) {
                    for task in tasks {
                        let closed = task
                            .get("closed")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        if closed {
                            continue;
                        }
                        open_tasks += 1;
                        let answered = task
                            .get("answered")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let status = task.get("status").and_then(|v| v.as_str()).unwrap_or("");
                        let folded = task
                            .get("folded_status")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let has_opts = task
                            .get("options")
                            .and_then(|v| v.as_array())
                            .map(|a| !a.is_empty())
                            .unwrap_or(false);
                        if !answered && (status == "blocked" || folded == "blocked" || has_opts) {
                            blocked_tasks += 1;
                        }
                    }
                }
            }
        }

        let probe_url = build_local_health_probe_url(&cfg);
        let mut gateway_reachable = false;
        let mut gateway_host_name = cfg.host_name.clone();
        if let Ok(client) = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
        {
            if let Ok(resp) = client.get(&probe_url).send().await {
                if resp.status().is_success() {
                    if let Ok(val) = resp.json::<Value>().await {
                        if val.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                            gateway_reachable = true;
                            if let Some(hn) = val.get("hostName").and_then(|v| v.as_str()) {
                                if !hn.trim().is_empty() {
                                    gateway_host_name = hn.to_string();
                                }
                            }
                        }
                    }
                }
            }
        }

        let addrs = discover_network_addresses(cfg.port);
        let recommended_url = preferred_pair_base_url(&cfg, &addrs);
        let paired_devices = pairing.list_devices().len();

        DaemonDiagnosticReport {
            version: env!("CARGO_PKG_VERSION").to_string(),
            ledger_home: env.ledger_home.to_string_lossy().into_owned(),
            ledger_exists: env.ledger_home.is_dir(),
            ledger_source,
            hc_available: env.hc_path.is_some(),
            hc_path: env.hc_path.map(|p| p.to_string_lossy().into_owned()),
            hc_version: env.hc_version,
            hc_notice: env.hc_notice,
            live_terminals,
            connected_machines,
            python_path: env
                .python
                .as_ref()
                .map(|p| p.python_path.to_string_lossy().into_owned()),
            pmlib_available: env
                .python
                .as_ref()
                .map(|p| p.pmlib_available)
                .unwrap_or(false),
            pmlib_version: env.python.as_ref().and_then(|p| p.pmlib_version.clone()),
            pmlib_rpc_available: env
                .python
                .as_ref()
                .map(|p| p.has_rpc_module)
                .unwrap_or(false),
            active_projects,
            open_tasks,
            blocked_tasks,
            gateway_probe_url: probe_url,
            gateway_reachable,
            gateway_host_name,
            recommended_url,
            paired_devices,
            push_enabled: push_cfg.enabled,
            push_channel: push_cfg.channel.clone(),
            push_configured: push_cfg.is_channel_configured(),
            quiet_when_focused_secs: push_cfg.quiet_when_focused_secs,
            notify_blocked: push_cfg.notify_blocked,
            notify_pm_dialog: push_cfg.notify_pm_dialog,
            notify_pm_reply: push_cfg.notify_pm_reply,
            macos_hid_idle_secs: macos_hid_idle_seconds(),
            macos_screen_locked: macos_screen_is_locked(),
        }
    }

    async fn cmd_status_or_doctor(is_doctor: bool, args: &[String]) -> Result<(), String> {
        let mut as_json = false;
        for a in args {
            match a.as_str() {
                "--json" => as_json = true,
                "-h" | "--help" => {
                    print_usage();
                    return Ok(());
                }
                other => {
                    return Err(format!(
                        "unknown argument '{}' for `{}`",
                        other,
                        if is_doctor { "doctor" } else { "status" }
                    ));
                }
            }
        }

        let core = HostCore::new_arc();
        let store = GatewayStore::from_env();
        let rep = collect_daemon_status(&core, &store).await;
        core.cleanup_children().await;

        if as_json {
            println!(
                "{}",
                serde_json::to_string_pretty(&rep).map_err(|e| e.to_string())?
            );
            return Ok(());
        }

        let title = if is_doctor {
            format!("dudu-daemon doctor (v{})", rep.version)
        } else {
            format!("dudu-daemon status (v{})", rep.version)
        };
        println!("{}", title);
        println!(
            "  Ledger Home:      {} ({}, exists: {})",
            rep.ledger_home, rep.ledger_source, rep.ledger_exists
        );
        if rep.hc_available {
            println!(
                "  herdr-core (hc):  {} (v{}, live terminals: {}, remote machines: {})",
                rep.hc_path.as_deref().unwrap_or("hc"),
                rep.hc_version.as_deref().unwrap_or("unknown"),
                rep.live_terminals,
                rep.connected_machines
            );
        } else {
            println!("  herdr-core (hc):  MISSING (not found on PATH)");
        }
        if let Some(notice) = rep.hc_notice.as_deref() {
            println!("  herdr-core note:  {}", notice);
        }

        if rep.pmlib_available {
            println!(
                "  pmlib Runtime:    {} (pmlib v{}, rpc: {})",
                rep.python_path.as_deref().unwrap_or("python3"),
                rep.pmlib_version.as_deref().unwrap_or("unknown"),
                rep.pmlib_rpc_available
            );
        } else {
            println!(
                "  pmlib Runtime:    UNAVAILABLE (python: {})",
                rep.python_path.as_deref().unwrap_or("not found")
            );
        }

        println!(
            "  Ledger Summary:   {} active projects · {} open tasks ({} blocked)",
            rep.active_projects, rep.open_tasks, rep.blocked_tasks
        );
        println!(
            "  Gateway Listener: {} ({}) [hostName: {}, recommended: {}]",
            if rep.gateway_reachable {
                "ONLINE"
            } else {
                "OFFLINE"
            },
            rep.gateway_probe_url,
            rep.gateway_host_name,
            rep.recommended_url
        );
        println!("  Paired Devices:   {}", rep.paired_devices);
        println!(
            "  Push Channel:     {} (channel: {}, configured: {}, quietSecs: {}, blocked: {}, dialog: {}, reply: {})",
            if rep.push_enabled { "ENABLED" } else { "DISABLED" },
            rep.push_channel,
            rep.push_configured,
            rep.quiet_when_focused_secs,
            rep.notify_blocked,
            rep.notify_pm_dialog,
            rep.notify_pm_reply
        );
        if let Some(idle_s) = rep.macos_hid_idle_secs {
            println!(
                "  macOS Activity:   idle {}s (screenLocked: {})",
                idle_s, rep.macos_screen_locked
            );
        }

        if is_doctor {
            println!();
            if !rep.hc_available {
                println!("  [WARN] Install `hc` (Herdr CLI) so terminals can be inspected and controlled.");
            }
            if !rep.pmlib_available {
                println!("  [WARN] `pmlib` was not found; install dudu skills or check Python 3.9+.");
            }
            if !rep.gateway_reachable {
                println!("  [INFO] Gateway listener is not running yet. Start with: `dudu-daemon serve --host 0.0.0.0`");
            }
            if rep.push_enabled && !rep.push_configured {
                println!(
                    "  [WARN] Push is enabled on channel '{}' but endpoint/topic is missing (`dudu-daemon push set ...`).",
                    rep.push_channel
                );
            }
        }

        Ok(())
    }

    fn print_push_status(cfg: &PushConfig, as_json: bool) -> Result<(), String> {
        let safe = cfg.masked();
        if as_json {
            println!(
                "{}",
                serde_json::to_string_pretty(&safe).map_err(|e| e.to_string())?
            );
            return Ok(());
        }
        println!(
            "Push Notifications: {}",
            if safe.enabled { "ENABLED" } else { "DISABLED" }
        );
        println!("  Channel:          {} (configured: {})", safe.channel, safe.is_channel_configured());
        println!(
            "  Bark URL:         {}",
            safe.bark_url.as_deref().unwrap_or("-")
        );
        println!(
            "  ntfy Server/Topic: {} / {}",
            safe.ntfy_url.as_deref().unwrap_or("https://ntfy.sh"),
            safe.ntfy_topic.as_deref().unwrap_or("-")
        );
        println!(
            "  Webhook URL:      {}",
            safe.webhook_url.as_deref().unwrap_or("-")
        );
        println!(
            "  Quiet When Active: {}s{}",
            safe.quiet_when_focused_secs,
            if safe.quiet_when_focused_secs == 0 {
                " (idle suppression disabled)"
            } else {
                ""
            }
        );
        println!(
            "  Events:           blocked={} · dialog={} · reply={}",
            if safe.notify_blocked { "on" } else { "off" },
            if safe.notify_pm_dialog { "on" } else { "off" },
            if safe.notify_pm_reply { "on" } else { "off" },
        );
        Ok(())
    }

    async fn cmd_push(args: &[String]) -> Result<(), String> {
        let sub = args.first().map(String::as_str).unwrap_or("status");
        let store = GatewayStore::from_env();
        let engine = PushEngine::new(store.clone(), Arc::new(DesktopFocusTracker::new()));

        match sub {
            "-h" | "--help" | "help" => {
                print_usage();
                Ok(())
            }
            "status" => {
                let mut as_json = false;
                for a in args.iter().skip(1) {
                    if a == "--json" {
                        as_json = true;
                    } else {
                        return Err(format!("unknown argument '{}' for `push status`", a));
                    }
                }
                let cfg = engine.load_config();
                print_push_status(&cfg, as_json)
            }
            "--json" if args.len() == 1 => {
                let cfg = engine.load_config();
                print_push_status(&cfg, true)
            }
            "set" => {
                if args.len() <= 1 {
                    return Err("usage: dudu-daemon push set [--enable|--disable] [--bark <url_or_key>] [--ntfy <topic_or_url>] [--ntfy-server <url>] [--webhook <url>] [--quiet-secs <N>] [--blocked on|off] [--dialog on|off] [--reply on|off]".to_string());
                }
                if args.iter().skip(1).any(|a| a == "-h" || a == "--help") {
                    print_usage();
                    return Ok(());
                }
                let current = engine.load_config();
                let (updated, as_json) = apply_push_set_args(current, &args[1..])?;
                let saved = engine.save_config(&updated)?;
                if !as_json {
                    println!(
                        "Saved push config to {}",
                        store.push_config_path().display()
                    );
                }
                print_push_status(&saved, as_json)
            }
            "test" => {
                let mut as_json = false;
                for a in args.iter().skip(1) {
                    if a == "--json" {
                        as_json = true;
                    } else if a == "-h" || a == "--help" {
                        print_usage();
                        return Ok(());
                    } else {
                        return Err(format!("unknown argument '{}' for `push test`", a));
                    }
                }
                let cfg = engine.load_config();
                let host_name = store.load_config().host_name;
                let res = engine.test_push(&cfg, &host_name).await?;
                if as_json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?
                    );
                } else {
                    println!(
                        "Push test delivered via '{}' (HTTP {}, host: {})",
                        res.channel, res.status, host_name
                    );
                }
                Ok(())
            }
            other => Err(format!(
                "unknown `push` subcommand '{}' (expected `status`, `set`, or `test`)",
                other
            )),
        }
    }

    fn cmd_devices(args: &[String]) -> Result<(), String> {
        let sub = args.first().map(String::as_str).unwrap_or("ls");
        let store = GatewayStore::from_env();
        let pairing = PairingManager::new(store);

        match sub {
            "ls" | "list" => {
                let as_json = args.iter().skip(1).any(|a| a == "--json");
                let devices = pairing.list_devices();
                if as_json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&devices).map_err(|e| e.to_string())?
                    );
                } else if devices.is_empty() {
                    println!("No paired devices.");
                } else {
                    println!(
                        "{:<22} {:<24} {:<16} {:<16}",
                        "ID", "NAME", "PAIRED_MS", "LAST_SEEN_MS"
                    );
                    for d in devices {
                        println!(
                            "{:<22} {:<24} {:<16} {:<16}",
                            d.id, d.name, d.paired_at, d.last_seen_at
                        );
                    }
                }
                Ok(())
            }
            "revoke" | "rm" => {
                let id = args
                    .get(1)
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "usage: dudu-daemon devices revoke <id>".to_string())?;
                if pairing.revoke_device(id)? {
                    println!("Revoked device {}", id);
                    Ok(())
                } else {
                    Err(format!("device '{}' not found", id))
                }
            }
            other => Err(format!(
                "unknown `devices` subcommand '{}' (expected `ls` or `revoke <id>`)",
                other
            )),
        }
    }

    fn cmd_service(args: &[String]) -> Result<(), String> {
        let sub = args.first().map(String::as_str).unwrap_or("");
        if sub != "print" {
            return Err("usage: dudu-daemon service print [--host ...] [--port 7341] [--public-origin ...]".to_string());
        }
        let flags = parse_serve_flags(&args[1..])?;
        let store = GatewayStore::from_env();
        let cfg = store.load_config();

        let host = flags.host.unwrap_or(cfg.bind_host);
        let port = flags.port.unwrap_or_else(|| {
            if cfg.port == 0 {
                DEFAULT_GATEWAY_PORT
            } else {
                cfg.port
            }
        });
        let public_origin = flags.public_origin.or(cfg.public_origin);

        let mut serve_argv = vec![
            "serve".to_string(),
            "--host".to_string(),
            host,
            "--port".to_string(),
            port.to_string(),
        ];
        if let Some(po) = public_origin.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            serve_argv.push("--public-origin".to_string());
            serve_argv.push(po.to_string());
        }
        if let Some(name) = flags.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            serve_argv.push("--name".to_string());
            serve_argv.push(name.to_string());
        }

        let exe = std::env::current_exe().unwrap_or_else(|_| "dudu-daemon".into());
        let home = detect_home_dir();

        #[cfg(target_os = "macos")]
        {
            print!("{}", render_launchd_plist(&exe, &home, &serve_argv));
        }

        #[cfg(not(target_os = "macos"))]
        {
            print!("{}", render_systemd_unit(&exe, &home, &serve_argv));
        }

        let _ = (&render_launchd_plist, &render_systemd_unit);
        Ok(())
    }

    pub async fn run_cli() -> Result<(), String> {
        let argv: Vec<String> = std::env::args().skip(1).collect();
        let Some(cmd) = argv.first().map(String::as_str) else {
            print_usage();
            return Ok(());
        };

        match cmd {
            "-h" | "--help" | "help" => {
                print_usage();
                Ok(())
            }
            "-V" | "--version" | "version" => {
                println!("dudu-daemon {}", env!("CARGO_PKG_VERSION"));
                Ok(())
            }
            "serve" => cmd_serve(&argv[1..]).await,
            "pair" => cmd_pair(&argv[1..]),
            "status" => cmd_status_or_doctor(false, &argv[1..]).await,
            "doctor" => cmd_status_or_doctor(true, &argv[1..]).await,
            "push" => cmd_push(&argv[1..]).await,
            "devices" => cmd_devices(&argv[1..]),
            "service" => cmd_service(&argv[1..]),
            other => Err(format!(
                "unknown command '{}' (run `dudu-daemon --help` for usage)",
                other
            )),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use dudu_app_lib::shell_env::ResolvedEnv;

        #[test]
        fn test_push_set_bark_key_vs_url_and_ntfy_flags() {
            let base = PushConfig::default();
            let args: Vec<String> = vec![
                "--enable",
                "--bark",
                "MyDeviceKey99",
                "--quiet-secs",
                "0",
                "--blocked",
                "on",
                "--dialog",
                "off",
                "--reply",
                "on",
            ]
            .into_iter()
            .map(String::from)
            .collect();

            let (cfg, as_json) = apply_push_set_args(base, &args).unwrap();
            assert!(!as_json);
            assert!(cfg.enabled);
            assert_eq!(cfg.channel, "bark");
            assert_eq!(
                cfg.bark_url.as_deref(),
                Some("https://api.day.app/MyDeviceKey99")
            );
            assert_eq!(cfg.quiet_when_focused_secs, 0);
            assert!(cfg.notify_blocked);
            assert!(!cfg.notify_pm_dialog);
            assert!(cfg.notify_pm_reply);

            // Switch to ntfy with custom server
            let ntfy_args: Vec<String> = vec![
                "--ntfy",
                "dudu-alerts",
                "--ntfy-server",
                "https://ntfy.internal.dev/",
                "--json",
            ]
            .into_iter()
            .map(String::from)
            .collect();
            let (cfg2, as_json2) = apply_push_set_args(cfg, &ntfy_args).unwrap();
            assert!(as_json2);
            assert_eq!(cfg2.channel, "ntfy");
            assert_eq!(cfg2.ntfy_url.as_deref(), Some("https://ntfy.internal.dev"));
            assert_eq!(cfg2.ntfy_topic.as_deref(), Some("dudu-alerts"));
        }

        #[test]
        fn test_pair_banner_includes_qr_formatted_code_deep_link_and_web_fallback() {
            let tmp = tempfile::tempdir().unwrap();
            let store = GatewayStore::new(tmp.path().join("gw"));
            let pairing = PairingManager::new(store);
            let info = pairing
                .create_pair_code_at("http://100.64.12.9:7341", "Studio Mac", 1_700_000_000_000)
                .unwrap();

            let banner = format_pair_terminal_banner(&info).unwrap();
            assert!(banner.contains('█'));
            assert!(banner.contains(&format!("{} {}", &info.code[..4], &info.code[4..])));
            assert!(banner.contains(&info.uri));
            assert!(banner.contains(&format!(
                "http://100.64.12.9:7341/?mobile=1&pair={}",
                info.code
            )));
        }

        #[tokio::test]
        async fn test_collect_daemon_status_against_live_gateway() {
            let tmp = tempfile::tempdir().unwrap();
            let home_dir = tmp.path().join("home");
            let ledger_home = home_dir.join(".dudu");
            std::fs::create_dir_all(&ledger_home).unwrap();

            // Mock `hc` reporting 2 live terminals and 1 connected remote machine
            let mock_hc = tmp.path().join("hc");
            std::fs::write(
                &mock_hc,
                "#!/bin/sh\n\
                 if [ \"$1\" = \"ls\" ]; then\n\
                   printf '{\"machines\":[{\"name\":\"vps\",\"state\":\"connected\"}],\"terminals\":[{\"address\":\"t1\",\"cwd\":\"/tmp\",\"state\":\"live\"},{\"address\":\"t2\",\"cwd\":\"/tmp\",\"state\":\"live\"}]}\\n'\n\
                   exit 0\n\
                 fi\n\
                 exit 1\n",
            )
            .unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&mock_hc, std::fs::Permissions::from_mode(0o755)).unwrap();
            }

            let env = ResolvedEnv {
                home_dir,
                path: "/usr/bin:/bin".to_string(),
                pm_home_env: Some(ledger_home.to_string_lossy().into_owned()),
                ledger_home: ledger_home.clone(),
                hc_path: Some(mock_hc),
                hc_version: Some("0.2.0-test".to_string()),
                python: None,
            ..Default::default()
            };

            let core = HostCore::new_with_env(env);
            let store = GatewayStore::new(tmp.path().join("gw"));
            let focus = Arc::new(DesktopFocusTracker::new());
            let gw = GatewayManager::new(core.clone(), store.clone(), focus);

            let initial_cfg = GatewayConfig {
                enabled: true,
                bind_host: "127.0.0.1".to_string(),
                port: 0,
                public_origin: None,
                host_name: "doctor-mac".to_string(),
            };
            let bound = gw.start_with_config(&initial_cfg).await.unwrap();
            let saved_cfg = GatewayConfig {
                port: bound.port(),
                ..initial_cfg
            };
            store.save_config(&saved_cfg).unwrap();

            let _ = gw.create_pair_code(Some(&format!("http://{}", bound))).unwrap();

            let report = collect_daemon_status(&core, &store).await;
            assert!(report.gateway_reachable);
            assert_eq!(report.gateway_host_name, "doctor-mac");
            assert!(report.ledger_exists);
            assert_eq!(report.ledger_source, "$PM_HOME");
            assert_eq!(report.live_terminals, 2);
            assert_eq!(report.connected_machines, 1);

            gw.stop().await;
            core.cleanup_children().await;
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tokio::main]
async fn main() {
    if let Err(err) = cli::run_cli().await {
        eprintln!("error: {}", err);
        std::process::exit(1);
    }
}
