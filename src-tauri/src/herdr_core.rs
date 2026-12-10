//! Herdr Core (`hc`): one core per machine.
//!
//! dudu ships the pinned Herdr Core release in its resources (`<runtime>/herdr-core`, staged by
//! `scripts/stage-bundle-runtime.mjs`). At startup the machine's own core wins: an `hc` already
//! installed (by Herdr Desktop, install.sh, a package manager or an earlier dudu) is used as is,
//! never updated behind the user's back. Only when there is none does dudu install its copy, the
//! way Herdr's install.sh does (`--hc-install-bundle` into `~/.local/bin/herdr-core` on macOS), so
//! that a Herdr Desktop installed later shares the same core. Installing never starts a core.

use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;

use crate::shell_env::{find_executable_in_path, hide_console_window, is_executable_file, managed_dudu_data_dir};

const LOCK_JSON: &str = include_str!("../../scripts/herdr-core.lock.json");
pub const HC_DIR: &str = "herdr-core";
pub const HC_APP: &str = "Herdr Core.app";
const EXE: &str = if cfg!(windows) { ".exe" } else { "" };

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct CoreVersion(pub u64, pub u64, pub u64);

impl std::fmt::Display for CoreVersion {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.0, self.1, self.2)
    }
}

/// `0.1.23`, `hc 0.1.23`, `0.1.0-mock`: the first `X.Y.Z` (a pre-release suffix is ignored).
pub fn parse_version(raw: &str) -> Option<CoreVersion> {
    raw.split_whitespace()
        .find_map(|word| {
            let word = word.strip_prefix('v').unwrap_or(word);
            let mut parts = word.split(|c: char| c == '.' || c == '-' || c == '+');
            let major = parts.next()?.parse().ok()?;
            let minor = parts.next()?.parse().ok()?;
            let patch = parts.next()?.parse().ok()?;
            Some(CoreVersion(major, minor, patch))
        })
}

pub fn compare_versions(a: &str, b: &str) -> Option<Ordering> {
    Some(parse_version(a)?.cmp(&parse_version(b)?))
}

/// Parses `hc --version` output; anything not saying `hc X.Y.Z` is some other program named hc.
pub fn parse_hc_version_output(stdout: &str) -> Option<String> {
    let line = stdout.lines().next()?.trim();
    let rest = line.strip_prefix("hc ")?.trim();
    parse_version(rest).map(|_| rest.to_string())
}

/// The oldest release that speaks the protocol generation dudu is built against.
pub fn generation_min_version() -> CoreVersion {
    serde_json::from_str::<serde_json::Value>(LOCK_JSON)
        .ok()
        .and_then(|lock| lock.get("generation_min_version")?.as_str().and_then(parse_version))
        .unwrap_or(CoreVersion(0, 1, 0))
}

pub fn pinned_version() -> Option<CoreVersion> {
    serde_json::from_str::<serde_json::Value>(LOCK_JSON)
        .ok()
        .and_then(|lock| lock.get("version")?.as_str().and_then(parse_version))
}

/// The Herdr Core shipped inside this dudu.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundledCore {
    pub dir: PathBuf,
    /// The `herdr-core` executable (inside `Herdr Core.app` on macOS).
    pub binary: PathBuf,
    pub app: Option<PathBuf>,
    pub version: Option<CoreVersion>,
}

pub fn bundled_core_in(roots: &[PathBuf]) -> Option<BundledCore> {
    for root in roots {
        let dir = root.join(HC_DIR);
        let app = dir.join(HC_APP);
        let in_app = app.join("Contents").join("MacOS").join("herdr-core");
        let (binary, app) = if cfg!(target_os = "macos") && is_executable_file(&in_app) {
            (in_app, Some(app))
        } else {
            (dir.join(format!("herdr-core{EXE}")), None)
        };
        if is_executable_file(&binary) {
            let version = std::fs::read_to_string(dir.join("herdr-core.json"))
                .ok()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                .and_then(|meta| meta.get("version")?.as_str().and_then(parse_version));
            return Some(BundledCore { dir, binary, app, version });
        }
        // Bundles from before the pinned release carried a bare `bin/hc`.
        let legacy = root.join("bin").join(format!("hc{EXE}"));
        if is_executable_file(&legacy) {
            return Some(BundledCore { dir: root.join("bin"), binary: legacy, app: None, version: None });
        }
    }
    None
}

/// Where Herdr's own installers put the core on Windows.
#[cfg(windows)]
fn windows_install_dir() -> Option<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA")?;
    Some(PathBuf::from(local).join("Programs").join(HC_DIR))
}

/// Places a machine-wide core may live, in the order they are tried.
pub fn system_core_candidates(home: &Path, path_env: &str) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut push = |p: PathBuf| {
        if !out.contains(&p) {
            out.push(p);
        }
    };
    for name in ["hc", "herdr-core"] {
        if let Some(found) = find_executable_in_path(name, path_env) {
            push(found);
        }
    }
    let local_bin = home.join(".local").join("bin");
    push(local_bin.join(format!("hc{EXE}")));
    push(local_bin.join(format!("herdr-core{EXE}")));
    #[cfg(target_os = "macos")]
    push(
        home.join(".local/share/herdr-core/current/Contents/MacOS/herdr-core"),
    );
    #[cfg(windows)]
    if let Some(dir) = windows_install_dir() {
        push(dir.join("hc.exe"));
        push(dir.join("herdr-core.exe"));
    }
    #[cfg(not(windows))]
    {
        push(PathBuf::from("/opt/homebrew/bin/hc"));
        push(PathBuf::from("/usr/local/bin/hc"));
    }
    // Earlier dudu builds copied a bare hc here.
    push(managed_dudu_data_dir(home).join("bin").join(format!("hc{EXE}")));
    out
}

/// `hc --version` of one candidate, or `None` when it does not run or is not Herdr's hc.
pub async fn probe_version(bin: &Path, path_env: &str) -> Option<String> {
    let mut cmd = Command::new(bin);
    cmd.arg("--version")
        .env("PATH", path_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    hide_console_window(&mut cmd);
    match tokio::time::timeout(Duration::from_secs(5), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => parse_hc_version_output(&String::from_utf8_lossy(&out.stdout)),
        _ => None,
    }
}

/// How an installed core relates to the generation dudu speaks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Compat {
    /// Same generation; maybe older than the bundled one, which is fine.
    Ok,
    /// Older than the first release of dudu's protocol generation.
    Incompatible { installed: CoreVersion, min: CoreVersion },
}

pub fn compat(installed: Option<CoreVersion>, min: CoreVersion) -> Compat {
    match installed {
        Some(v) if v < min => Compat::Incompatible { installed: v, min },
        _ => Compat::Ok,
    }
}

/// User-facing text for an incompatible core (bilingual: the backend does not know the UI language).
pub fn incompatible_notice(path: &Path, installed: CoreVersion, min: CoreVersion, bundled: Option<CoreVersion>) -> String {
    let target = bundled.map(|v| v.to_string()).unwrap_or_else(|| format!("{min}+"));
    format!(
        "{path} 的 hc {installed} 协议版本过旧（需要 {min} 及以上），终端功能不可用。可在「运行环境」里一键更新到 {target}。 / \
         hc {installed} at {path} speaks an older protocol (dudu needs {min} or newer), so terminals are unavailable. \
         Update it to {target} from Environment Setup.",
        path = path.display()
    )
}

/// What startup does about hc.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    /// A machine-wide core answered: use it as it is.
    UseSystem(PathBuf),
    /// No core on this machine: install the bundled one.
    InstallBundled,
    /// No core and nothing bundled (development builds without a staged runtime).
    Missing,
}

pub fn plan(system: Option<PathBuf>, bundled: Option<&BundledCore>) -> Plan {
    match (system, bundled) {
        (Some(path), _) => Plan::UseSystem(path),
        (None, Some(_)) => Plan::InstallBundled,
        (None, None) => Plan::Missing,
    }
}

pub fn auto_install_enabled() -> bool {
    !matches!(
        std::env::var("DUDU_HC_AUTO_INSTALL").ok().as_deref().map(str::trim),
        Some("0") | Some("false") | Some("no")
    )
}

async fn run_quiet(cmd: &mut Command, what: &str, secs: u64) -> Result<(), String> {
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    hide_console_window(cmd);
    let out = tokio::time::timeout(Duration::from_secs(secs), cmd.output())
        .await
        .map_err(|_| format!("{what} timed out"))?
        .map_err(|e| format!("{what}: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let mut detail = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if detail.is_empty() {
        detail = String::from_utf8_lossy(&out.stdout).trim().to_string();
    }
    Err(format!("{what} failed: {detail}"))
}

/// True when something (even a dangling symlink) already sits at `path`.
fn occupied(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

/// Installs the bundled core as the machine's core and returns the path to run it by.
/// Refuses to replace anything already there: an existing core is used, not overwritten.
pub async fn install_bundled(home: &Path, path_env: &str, bundled: &BundledCore) -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        let _ = home;
        let dir = windows_install_dir().ok_or("LOCALAPPDATA is not set")?;
        let exe = dir.join("herdr-core.exe");
        if occupied(&exe) {
            return Err(format!("{} already exists and does not answer as hc", exe.display()));
        }
        std::fs::create_dir_all(&dir).map_err(|e| format!("creating {}: {e}", dir.display()))?;
        for name in ["conpty", "THIRD-PARTY-NOTICES", "LICENSE"] {
            let src = bundled.dir.join(name);
            if src.exists() {
                copy_tree(&src, &dir.join(name))?;
            }
        }
        let staged = dir.join("herdr-core.exe.new");
        std::fs::copy(&bundled.binary, &staged).map_err(|e| format!("copying herdr-core.exe: {e}"))?;
        std::fs::rename(&staged, &exe).map_err(|e| format!("installing {}: {e}", exe.display()))?;
        let hc = dir.join("hc.exe");
        if find_executable_in_path("hc", path_env).is_none() && !occupied(&hc) {
            let _ = std::fs::hard_link(&exe, &hc);
        }
        return Ok(if hc.is_file() { hc } else { exe });
    }

    #[cfg(not(windows))]
    {
        let bin = home.join(".local").join("bin");
        let core = bin.join("herdr-core");
        if occupied(&core) {
            return Err(format!("{} already exists and does not answer as hc", core.display()));
        }
        if cfg!(target_os = "macos") && occupied(&home.join(".local/share/herdr-core/current")) {
            return Err("~/.local/share/herdr-core already holds a core".to_string());
        }
        std::fs::create_dir_all(&bin).map_err(|e| format!("creating {}: {e}", bin.display()))?;
        match &bundled.app {
            // Herdr's own bundle install: lands in ~/.local/share/herdr-core and links
            // ~/.local/bin/herdr-core to it, exactly like install.sh. It starts no core.
            Some(_) => {
                let mut cmd = Command::new(&bundled.binary);
                cmd.arg("--hc-install-bundle").arg(&bundled.binary).arg(&core).env("HOME", home);
                run_quiet(&mut cmd, "herdr-core --hc-install-bundle", 120).await?;
            }
            None => {
                let staged = bin.join("herdr-core.new");
                std::fs::copy(&bundled.binary, &staged).map_err(|e| format!("copying herdr-core: {e}"))?;
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))
                    .map_err(|e| format!("chmod {}: {e}", staged.display()))?;
                std::fs::rename(&staged, &core).map_err(|e| format!("installing {}: {e}", core.display()))?;
            }
        }
        let hc = bin.join("hc");
        if find_executable_in_path("hc", path_env).is_none() && !occupied(&hc) {
            std::os::unix::fs::symlink("herdr-core", &hc).map_err(|e| format!("linking {}: {e}", hc.display()))?;
        }
        let hc_is_ours = std::fs::read_link(&hc).is_ok_and(|t| t == Path::new("herdr-core"));
        Ok(if hc_is_ours { hc } else { core })
    }
}

#[cfg(windows)]
fn copy_tree(src: &Path, dest: &Path) -> Result<(), String> {
    if src.is_dir() {
        std::fs::create_dir_all(dest).map_err(|e| format!("creating {}: {e}", dest.display()))?;
        for entry in std::fs::read_dir(src).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            copy_tree(&entry.path(), &dest.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        std::fs::copy(src, dest).map(|_| ()).map_err(|e| format!("copying {}: {e}", src.display()))
    }
}

/// Paths a package manager owns: dudu leaves updating those to it.
pub fn package_managed(real: &Path) -> bool {
    ["/opt/homebrew/", "/usr/local/Cellar/", "/nix/", "/usr/bin/", "/usr/lib/", "/home/linuxbrew/"]
        .iter()
        .any(|prefix| real.starts_with(prefix))
}

/// Updates an installed core to the bundled release, only when the user asks for it.
/// Herdr's bundle layout is refreshed the way install.sh does it; any other install is
/// swapped by the core itself (`update --from`), which keeps running terminals.
pub async fn update_from_bundled(home: &Path, system: &Path, bundled: &BundledCore) -> Result<String, String> {
    let real = std::fs::canonicalize(system).unwrap_or_else(|_| system.to_path_buf());
    if package_managed(&real) {
        return Err(format!(
            "{} 由包管理器安装，请用包管理器更新。 / {} was installed by a package manager; update it there.",
            real.display(),
            real.display()
        ));
    }
    let local_core = home.join(".local").join("bin").join("herdr-core");
    let bundle_home = home.join(".local").join("share").join("herdr-core");
    let bundle_layout = bundled.app.is_some()
        && std::fs::canonicalize(&bundle_home).is_ok_and(|dir| real.starts_with(dir))
        && occupied(&local_core);
    if bundle_layout {
        let mut install = Command::new(&bundled.binary);
        install.arg("--hc-install-bundle").arg(&bundled.binary).arg(&local_core).env("HOME", home);
        run_quiet(&mut install, "herdr-core --hc-install-bundle", 120).await?;
        let mut restart = Command::new(&local_core);
        restart.args(["server", "restart"]);
        run_quiet(&mut restart, "herdr-core server restart", 60).await?;
    } else {
        let mut update = Command::new(system);
        update.arg("update").arg("--from").arg(&bundled.binary);
        run_quiet(&mut update, "hc update --from", 120).await?;
    }
    Ok(format!(
        "已更新 {} 到内置的 Herdr Core{}，运行中的终端保持不变。 / Updated {} to the bundled Herdr Core{}; running terminals were kept.",
        system.display(),
        bundled.version.map(|v| format!(" {v}")).unwrap_or_default(),
        system.display(),
        bundled.version.map(|v| format!(" {v}")).unwrap_or_default(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_compares_versions() {
        assert_eq!(parse_version("0.1.23"), Some(CoreVersion(0, 1, 23)));
        assert_eq!(parse_version("hc 0.1.22"), Some(CoreVersion(0, 1, 22)));
        assert_eq!(parse_version("0.1.0-mock"), Some(CoreVersion(0, 1, 0)));
        assert_eq!(parse_version("v1.2.3"), Some(CoreVersion(1, 2, 3)));
        assert_eq!(parse_version("0.1"), None);
        assert_eq!(parse_version("garbage"), None);
        assert_eq!(compare_versions("0.1.9", "0.1.23"), Some(Ordering::Less));
        assert_eq!(compare_versions("0.2.0", "0.1.23"), Some(Ordering::Greater));
        assert_eq!(compare_versions("hc 0.1.23", "0.1.23"), Some(Ordering::Equal));
        assert_eq!(compare_versions("x", "0.1.23"), None);
    }

    #[test]
    fn only_herdr_hc_counts_as_a_core() {
        assert_eq!(parse_hc_version_output("hc 0.1.23\n").as_deref(), Some("0.1.23"));
        // herbstluftwm ships an unrelated `hc`.
        assert_eq!(parse_hc_version_output("herbstclient 0.9.5\n"), None);
        assert_eq!(parse_hc_version_output(""), None);
    }

    #[test]
    fn lock_is_embedded() {
        assert!(pinned_version().is_some());
        assert!(generation_min_version() <= pinned_version().unwrap());
    }

    #[test]
    fn older_cores_are_used_unless_their_generation_is_too_old() {
        let min = CoreVersion(0, 1, 0);
        assert_eq!(compat(Some(CoreVersion(0, 1, 22)), min), Compat::Ok);
        assert_eq!(compat(Some(CoreVersion(0, 2, 0)), min), Compat::Ok);
        assert_eq!(compat(None, min), Compat::Ok);
        let old = compat(Some(CoreVersion(0, 0, 9)), min);
        assert_eq!(old, Compat::Incompatible { installed: CoreVersion(0, 0, 9), min });
        let text = incompatible_notice(Path::new("/x/hc"), CoreVersion(0, 0, 9), min, Some(CoreVersion(0, 1, 23)));
        assert!(text.contains("0.1.23") && text.contains("Update") && text.contains("更新"));
    }

    #[test]
    fn a_machine_core_always_wins_over_the_bundled_one() {
        let bundled = BundledCore {
            dir: "/b".into(),
            binary: "/b/herdr-core".into(),
            app: None,
            version: Some(CoreVersion(0, 1, 23)),
        };
        assert_eq!(plan(Some("/u/hc".into()), Some(&bundled)), Plan::UseSystem("/u/hc".into()));
        assert_eq!(plan(None, Some(&bundled)), Plan::InstallBundled);
        assert_eq!(plan(None, None), Plan::Missing);
    }

    #[cfg(unix)]
    fn exe(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "#!/bin/sh\necho hc 0.1.23\n").unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn candidates_follow_path_then_herdr_layouts() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let on_path = tmp.path().join("p");
        exe(&on_path.join("hc"));
        let got = system_core_candidates(&home, &on_path.to_string_lossy());
        assert_eq!(got[0], on_path.join("hc"));
        assert_eq!(got[1], home.join(".local/bin/hc"));
        assert_eq!(got[2], home.join(".local/bin/herdr-core"));
        #[cfg(target_os = "macos")]
        assert_eq!(got[3], home.join(".local/share/herdr-core/current/Contents/MacOS/herdr-core"));
        assert_eq!(got.last().unwrap(), &managed_dudu_data_dir(&home).join("bin/hc"));
        let no_path = system_core_candidates(&home, "");
        assert_eq!(no_path[0], home.join(".local/bin/hc"));
    }

    #[cfg(unix)]
    #[test]
    fn finds_the_staged_core_and_old_bin_hc() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("runtime");
        assert!(bundled_core_in(&[root.clone()]).is_none());
        exe(&root.join("bin/hc"));
        let legacy = bundled_core_in(&[root.clone()]).unwrap();
        assert_eq!(legacy.binary, root.join("bin/hc"));
        assert_eq!(legacy.version, None);

        let staged = if cfg!(target_os = "macos") {
            root.join("herdr-core/Herdr Core.app/Contents/MacOS/herdr-core")
        } else {
            root.join("herdr-core/herdr-core")
        };
        exe(&staged);
        std::fs::write(root.join("herdr-core/herdr-core.json"), r#"{"version":"0.1.23"}"#).unwrap();
        let core = bundled_core_in(&[root.clone()]).unwrap();
        assert_eq!(core.binary, staged);
        assert_eq!(core.version, Some(CoreVersion(0, 1, 23)));
        assert_eq!(core.app.is_some(), cfg!(target_os = "macos"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn install_never_replaces_an_existing_core_or_link() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let bundled_bin = tmp.path().join("bundle/herdr-core");
        exe(&bundled_bin);
        let bundled = BundledCore { dir: tmp.path().join("bundle"), binary: bundled_bin, app: None, version: None };

        // Someone else's core behind a symlink (e.g. into Herdr Core.app) is left alone.
        let elsewhere = tmp.path().join("other/herdr-core");
        exe(&elsewhere);
        std::fs::create_dir_all(home.join(".local/bin")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, home.join(".local/bin/herdr-core")).unwrap();
        assert!(install_bundled(&home, "", &bundled).await.is_err());
        assert_eq!(std::fs::read(&elsewhere).unwrap(), b"#!/bin/sh\necho hc 0.1.23\n");

        // A clean home gets herdr-core plus an hc link to it.
        let fresh = tmp.path().join("fresh");
        let hc = install_bundled(&fresh, "", &bundled).await.unwrap();
        assert_eq!(hc, fresh.join(".local/bin/hc"));
        assert_eq!(std::fs::read_link(&hc).unwrap(), Path::new("herdr-core"));
        assert_eq!(probe_version(&hc, "/usr/bin:/bin").await.as_deref(), Some("0.1.23"));

        // An unrelated `hc` already on PATH keeps its name; dudu runs herdr-core directly.
        let third = tmp.path().join("third");
        let path_dir = tmp.path().join("wm");
        exe(&path_dir.join("hc"));
        let got = install_bundled(&third, &path_dir.to_string_lossy(), &bundled).await.unwrap();
        assert_eq!(got, third.join(".local/bin/herdr-core"));
        assert!(!occupied(&third.join(".local/bin/hc")));
    }

    #[test]
    fn package_manager_installs_are_not_updated_by_dudu() {
        assert!(package_managed(Path::new("/opt/homebrew/Cellar/hc/0.1.0/bin/hc")));
        assert!(!package_managed(Path::new("/Users/u/.local/share/herdr-core/active/Herdr Core.app/Contents/MacOS/herdr-core")));
    }
}
