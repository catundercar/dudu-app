use super::*;

const ADAPTER: &str = include_str!("switch_pm.py");

// Remote nodes may have only the skill install (no importable site package).
// Use that install's launcher modules, just as the regular pm_exec fallback does.
const REMOTE_PYTHON: &str = r#"unset HC_TERMINAL_ID HERDR_PANE_ID
export PYTHONDONTWRITEBYTECODE=1
for py in "$HOME/.local/share/dudu/venv/bin/python3" python3; do
    if "$py" -c "from pmlib.manager.service import ManagerSessions" >/dev/null 2>&1; then
        exec "$py" "$@"
    fi
done
for root in "$HOME/.claude/skills/pm" "$HOME/.codex/skills/pm" "$HOME/.config/herdr-app/mods/pm-dash/skill" "$HOME/.pi/agent/skills/pm"; do
    if [ -f "$root/scripts/pmlib/manager/service.py" ]; then
        PYTHONPATH="$root/scripts" exec python3 "$@"
    fi
done
echo 'PM runtime unavailable on this host' >&2
exit 127"#;

pub(super) async fn run(
    core: &HostCore,
    args: &[String],
    machine: Option<&str>,
) -> Result<CommandResult, String> {
    let [slug, kind, model, mode] = args else {
        return Err("Expected project, agent, model and switch mode".into());
    };
    let env = core.get_env().await;
    let machine = machine.map(str::trim).filter(|m| !m.is_empty());
    let location = if machine.is_some() { "remote" } else { "local" };
    let argv = ["-c", ADAPTER, slug, kind, model, mode, location];
    if let Some(m) = machine {
        let script_args = argv
            .iter()
            .map(|arg| crate::hc_client::posix_single_quote(arg))
            .collect::<Vec<_>>()
            .join(" ");
        let script = format!("set -- {script_args}\n{REMOTE_PYTHON}");
        let result =
            run_hc_remote_exec(&env, m, None, &["sh".into(), "-c".into(), script], 120).await?;
        if result.code == 0 {
            #[derive(Deserialize)]
            struct RemoteSwitch {
                binding: Option<SpaceBinding>,
                display_name: String,
            }
            #[derive(Deserialize)]
            struct SpaceBinding {
                space_id: String,
                tab_id: String,
                new_space: bool,
            }
            let switched: RemoteSwitch = serde_json::from_str(result.stdout.trim())
                .map_err(|e| format!("Invalid PM switch response: {e}"))?;
            if let Some(bound) = switched.binding {
                crate::hc_client::rename_remote_space_tab(
                    &env,
                    &format!("{m}/{}", bound.space_id),
                    &format!("{m}/{}", bound.tab_id),
                    &switched.display_name,
                    !bound.new_space,
                )
                .await;
            }
        }
        return Ok(result);
    }

    let py = env.python.as_ref().ok_or("Python runtime unavailable")?;
    let mut cmd = Command::new(&py.python_path);
    let skill = py
        .fallback_pm_py
        .as_deref()
        .and_then(Path::parent)
        .filter(|dir| dir.join("pmlib/manager/service.py").is_file());
    let package = py
        .pmlib_package_dir
        .as_deref()
        .filter(|dir| dir.join("manager/service.py").is_file())
        .and_then(Path::parent);
    configure_python_env_with_override(&mut cmd, &env, py, package.or(skill));
    cmd.args(argv).stdin(Stdio::null()).kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(120), cmd.output())
        .await
        .map_err(|_| "PM switch timed out")?
        .map_err(|e| e.to_string())?;
    Ok(CommandResult {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::PermissionsExt};

    #[test]
    fn pinned_pmlib_switch_contract() {
        let home = tempfile::tempdir().unwrap();
        let output = std::process::Command::new("python3")
            .env("HOME", home.path())
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/pm_switch_contract.py"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[tokio::test]
    async fn switch_runs_on_selected_host_and_preserves_model_argument() {
        let tmp = tempfile::tempdir().unwrap();
        let script = |name: &str, body: &str| {
            let file = tmp.path().join(name);
            fs::write(&file, body).unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
            file
        };
        let python = script(
            "python3",
            r#"#!/bin/sh
[ "$1" = "-c" ] || exit 1
case "$2" in "from pmlib.manager.service import ManagerSessions") exit 0;; esac
case "$2" in *'ManagerSessions('*) :;; *) exit 2;; esac
shift 2
exec /usr/bin/python3 -c 'import json,sys; print(json.dumps(dict(attach=False,display_name="Orion",argv=sys.argv[1:])))' "$@"
"#,
        );
        let hc = script(
            "hc",
            r#"#!/bin/sh
[ "$1 $2 $3 $4 $5 $6" = "exec --on dev --timeout 120 --" ] || exit 3
shift 6
HOME="$(dirname "$0")" exec "$@"
"#,
        );
        let core = HostCore::new_with_env(ResolvedEnv {
            hc_path: Some(hc),
            path: format!("{}:/usr/bin:/bin", tmp.path().display()),
            python: Some(PythonRuntime {
                python_path: python,
                pmlib_available: true,
                pmlib_version: None,
                pythonpath: None,
                pmlib_package_dir: None,
                has_module_main: true,
                has_rpc_module: false,
                has_installer_module: false,
                has_quick_module: false,
                has_advisor_module: false,
                fallback_pm_py: None,
                fallback_setup_py: None,
            }),
            ..Default::default()
        });
        let model = "custom/'model with spaces'";
        let args = ["switch-session", "orion", "codex", model, "recover"].map(String::from);
        for (machine, expected) in [(None, "local"), (Some("dev".into()), "remote")] {
            let res = pm_exec_core(&core, args.to_vec(), machine, None)
                .await
                .unwrap();
            assert_eq!(res.code, 0, "{}", res.stderr);
            let payload: Value = serde_json::from_str(&res.stdout).unwrap();
            assert_eq!(
                payload["argv"],
                json!(["orion", "codex", model, "recover", expected])
            );
        }
        assert!(pm_exec_core(&core, args[..2].to_vec(), None, None)
            .await
            .is_err());
    }
}
