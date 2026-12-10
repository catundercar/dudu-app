use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::process::Command;

use crate::types::BootstrapInfo;

pub const ENV_START_MARKER: &str = "__DUDU_ENV_START__";
pub const ENV_END_MARKER: &str = "__DUDU_ENV_END__";
pub const PATH_ENV_SEP: char = if cfg!(windows) { ';' } else { ':' };

static BUNDLED_RESOURCE_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn set_bundled_resource_dir(dir: PathBuf) {
    let _ = BUNDLED_RESOURCE_DIR.set(dir);
}

fn selected_runtime_root(root: PathBuf) -> PathBuf {
    let Ok(name) = std::fs::read_to_string(root.join("active-runtime.txt")) else {
        return root; // Older bundles have resources/{python,pmlib,bin} directly.
    };
    let name = name.trim();
    if name.strip_prefix("runtime-").is_some_and(|id|
        id.len() == 36 && id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
    ) {
        return root.join(name);
    }
    root
}

/// Candidate directories containing the active bundled Python, pmlib and hc.
pub fn bundled_resource_roots() -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut push_unique = |root: PathBuf| {
        let selected = selected_runtime_root(root);
        if !out.contains(&selected) {
            out.push(selected);
        }
    };

    if let Some(dir) = BUNDLED_RESOURCE_DIR.get() {
        push_unique(dir.join("resources"));
        push_unique(dir.clone());
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            push_unique(exe_dir.join("resources"));
            if let Some(contents_dir) = exe_dir.parent() {
                push_unique(contents_dir.join("Resources").join("resources"));
                push_unique(contents_dir.join("Resources"));
            }
        }
    }
    out
}

pub fn is_under_bundled_resources(path: &Path) -> bool {
    let cand = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    bundled_resource_roots().into_iter().any(|root| {
        let r = root.canonicalize().unwrap_or(root);
        cand.starts_with(r)
    })
}

pub fn managed_dudu_data_dir(home_dir: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let trimmed = local.to_string_lossy().trim().to_string();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("dudu");
            }
        }
        home_dir.join(".local").join("share").join("dudu")
    }
    #[cfg(not(windows))]
    {
        home_dir.join(".local").join("share").join("dudu")
    }
}

/// Suppress console window popup when spawning background CLI tools on Windows.
pub fn hide_console_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// Suppress console window popup on `std::process::Command` on Windows.
pub fn hide_std_console_window(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

#[derive(Debug, Clone)]
pub struct PythonRuntime {
    pub python_path: PathBuf,
    pub pmlib_available: bool,
    pub pmlib_version: Option<String>,
    /// Optional PYTHONPATH entry if pmlib was resolved from a skill/source tree rather than site-packages.
    pub pythonpath: Option<PathBuf>,
    /// Resolved on-disk directory of the imported `pmlib` package (follows editable `.pth` / symlinks).
    pub pmlib_package_dir: Option<PathBuf>,
    /// Whether `python3 -m pmlib` (`pmlib.__main__`) is available.
    pub has_module_main: bool,
    /// Whether `pmlib.rpc` module is available for the warm persistent JSON-RPC sidecar.
    pub has_rpc_module: bool,
    /// Whether `pmlib.installer` module is available.
    pub has_installer_module: bool,
    /// Whether `pmlib.quick` module is available for No Workspace / Quick Agents.
    pub has_quick_module: bool,
    /// Whether `pmlib.helpers.advisor` module is available (`advise` command + `state.profiles`/`advisor`).
    pub has_advisor_module: bool,
    /// Fallback `pm.py` script path if `pmlib.__main__` is absent.
    pub fallback_pm_py: Option<PathBuf>,
    /// Fallback `setup.py` script path if `pmlib.installer` is absent.
    pub fallback_setup_py: Option<PathBuf>,
}

#[derive(Debug, Clone, Default)]
pub struct ResolvedEnv {
    pub home_dir: PathBuf,
    pub path: String,
    pub pm_home_env: Option<String>,
    pub ledger_home: PathBuf,
    pub hc_path: Option<PathBuf>,
    pub hc_version: Option<String>,
    pub python: Option<PythonRuntime>,
    pub git_path: Option<PathBuf>,
    pub git_version: Option<String>,
    pub bundled_python: bool,
    pub bundled_pmlib: bool,
    pub bundled_hc: bool,
    /// Something the user should know about hc (bilingual), e.g. an incompatible core.
    pub hc_notice: Option<String>,
    /// The machine's hc speaks an older protocol generation; offer the bundled update.
    pub hc_incompatible: bool,
}

impl ResolvedEnv {
    pub fn to_bootstrap_info(&self) -> BootstrapInfo {
        let platform = match std::env::consts::OS {
            "macos" => "macos",
            "windows" => "windows",
            "linux" => "linux",
            other => other,
        }
        .to_string();

        BootstrapInfo {
            platform,
            home_dir: self.home_dir.to_string_lossy().into_owned(),
            ledger_home: self.ledger_home.to_string_lossy().into_owned(),
            hc_available: self.hc_path.is_some(),
            hc_path: self
                .hc_path
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
            hc_version: self.hc_version.clone(),
            python_path: self
                .python
                .as_ref()
                .map(|py| py.python_path.to_string_lossy().into_owned()),
            pmlib_available: self
                .python
                .as_ref()
                .map(|py| py.pmlib_available)
                .unwrap_or(false),
            pmlib_version: self
                .python
                .as_ref()
                .and_then(|py| py.pmlib_version.clone()),
            git_available: self.git_path.is_some(),
            git_path: self
                .git_path
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
            git_version: self.git_version.clone(),
            bundled_python: self.bundled_python,
            bundled_pmlib: self.bundled_pmlib,
            bundled_hc: self.bundled_hc,
            hc_notice: self.hc_notice.clone(),
            hc_incompatible: self.hc_incompatible,
        }
    }
}

pub fn detect_home_dir() -> PathBuf {
    if let Ok(h) = std::env::var("HOME") {
        if !h.trim().is_empty() {
            return PathBuf::from(h);
        }
    }
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/Users/Shared"))
}

pub fn expand_tilde(raw: &str, home_dir: &Path) -> PathBuf {
    if raw == "~" {
        return home_dir.to_path_buf();
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        return home_dir.join(rest);
    }
    PathBuf::from(raw)
}

/// Parse marker-delimited output from login shell probe:
/// `__DUDU_ENV_START__\nPATH=...\nPM_HOME=...\n__DUDU_ENV_END__`
pub fn parse_shell_probe_output(raw: &str) -> Option<(Option<String>, Option<String>)> {
    let start_idx = raw.find(ENV_START_MARKER)?;
    let after_start = &raw[start_idx + ENV_START_MARKER.len()..];
    let end_idx = after_start.find(ENV_END_MARKER)?;
    let block = &after_start[..end_idx];

    let mut parsed_path: Option<String> = None;
    let mut parsed_pm_home: Option<String> = None;

    for line in block.lines() {
        let trimmed = line.trim_end_matches('\r');
        if let Some(val) = trimmed.strip_prefix("PATH=") {
            if !val.trim().is_empty() {
                parsed_path = Some(val.to_string());
            }
        } else if let Some(val) = trimmed.strip_prefix("PM_HOME=") {
            if !val.trim().is_empty() {
                parsed_pm_home = Some(val.to_string());
            }
        }
    }

    Some((parsed_path, parsed_pm_home))
}

/// Augment a PATH string with standard developer bin folders without duplicates.
pub fn augment_path(base_path: Option<&str>, home_dir: &Path) -> String {
    let mut seen = HashSet::new();
    let mut entries = Vec::new();

    let mut push_entry = |entry: String| {
        let trimmed = entry.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            entries.push(trimmed.to_string());
        }
    };

    if let Some(raw) = base_path {
        for part in raw.split(PATH_ENV_SEP) {
            push_entry(part.to_string());
        }
    }

    #[cfg(windows)]
    let fallbacks = [
        home_dir.join(".local").join("bin").to_string_lossy().into_owned(),
        home_dir.join(".cargo").join("bin").to_string_lossy().into_owned(),
    ];

    #[cfg(not(windows))]
    let fallbacks = [
        home_dir.join(".local/bin").to_string_lossy().into_owned(),
        "/opt/homebrew/bin".to_string(),
        "/opt/homebrew/sbin".to_string(),
        "/usr/local/bin".to_string(),
        home_dir.join(".cargo/bin").to_string_lossy().into_owned(),
        "/usr/bin".to_string(),
        "/bin".to_string(),
        "/usr/sbin".to_string(),
        "/sbin".to_string(),
    ];

    for fb in fallbacks {
        push_entry(fb);
    }

    let sep = PATH_ENV_SEP.to_string();
    entries.join(&sep)
}

/// Exact `dudu` ledger home resolution rule:
/// 1) `$PM_HOME` if non-empty
/// 2) `~/.claude/pm` if it exists as a directory and does NOT canonicalize to the same path as `~/.dudu`
/// 3) `~/.dudu`
pub fn resolve_ledger_home(pm_home_env: Option<&str>, home_dir: &Path) -> PathBuf {
    if let Some(raw) = pm_home_env {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return expand_tilde(trimmed, home_dir);
        }
    }

    let canonical = home_dir.join(".dudu");
    let earlier = home_dir.join(".claude").join("pm");

    if earlier.is_dir() {
        let same_as_canonical = match (earlier.canonicalize(), canonical.canonicalize()) {
            (Ok(a), Ok(b)) => a == b,
            _ => false,
        };
        if !same_as_canonical {
            return earlier;
        }
    }

    canonical
}

pub fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = path.metadata() {
            return meta.permissions().mode() & 0o111 != 0;
        }
        false
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn find_executable_in_path(binary_name: &str, path_env: &str) -> Option<PathBuf> {
    for dir in path_env.split(PATH_ENV_SEP) {
        let dir_trimmed = dir.trim();
        if dir_trimmed.is_empty() {
            continue;
        }
        let base_dir = Path::new(dir_trimmed);
        #[cfg(windows)]
        {
            let exts = ["", ".exe", ".cmd", ".bat"];
            for ext in exts {
                let name = if ext.is_empty() || binary_name.to_ascii_lowercase().ends_with(ext) {
                    binary_name.to_string()
                } else {
                    format!("{}{}", binary_name, ext)
                };
                let candidate = base_dir.join(name);
                if is_executable_file(&candidate) {
                    return Some(candidate);
                }
            }
        }
        #[cfg(not(windows))]
        {
            let candidate = base_dir.join(binary_name);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

async fn probe_login_shell(home_dir: &Path) -> (Option<String>, Option<String>) {
    #[cfg(windows)]
    {
        let _ = home_dir;
        return (None, None);
    }

    #[cfg(not(windows))]
    {
        let shell = std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty() && Path::new(s).exists())
            .unwrap_or_else(|| "/bin/zsh".to_string());

        let probe_cmd = format!(
            "printf \"{}\\nPATH=%s\\nPM_HOME=%s\\n{}\\n\" \"$PATH\" \"$PM_HOME\"",
            ENV_START_MARKER, ENV_END_MARKER
        );

        let mut cmd = Command::new(&shell);
        cmd.args(["-l", "-i", "-c", &probe_cmd])
            .current_dir(home_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env_remove("HC_TERMINAL_ID")
            .env_remove("HERDR_PANE_ID");

        #[cfg(unix)]
        {
            cmd.process_group(0);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(_) => return (None, None),
        };

        let pid = child.id();

        let read_fut = async {
            let mut stdout_bytes = Vec::new();
            if let Some(mut out) = child.stdout.take() {
                use tokio::io::AsyncReadExt;
                let _ = out.read_to_end(&mut stdout_bytes).await;
            }
            let _ = child.wait().await;
            stdout_bytes
        };

        match tokio::time::timeout(Duration::from_secs(4), read_fut).await {
            Ok(bytes) => {
                let text = String::from_utf8_lossy(&bytes);
                parse_shell_probe_output(&text).unwrap_or((None, None))
            }
            Err(_) => {
                #[cfg(unix)]
                if let Some(p) = pid {
                    unsafe {
                        let _ = libc::killpg(p as i32, libc::SIGKILL);
                    }
                }
                let _ = child.kill().await;
                (None, None)
            }
        }
    }
}

/// The hc dudu runs, and what the user should know about it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HcResolution {
    pub path: Option<PathBuf>,
    pub version: Option<String>,
    /// Running the copy inside dudu's own resources (installing it failed or was turned off).
    pub bundled: bool,
    pub notice: Option<String>,
    pub incompatible: bool,
}

/// One core per machine: the machine's own hc if it has one (used as is, never updated
/// silently), otherwise the bundled Herdr Core installed the official way. See `herdr_core`.
pub async fn resolve_hc(path_env: &str, home_dir: &Path) -> HcResolution {
    use crate::herdr_core as core;

    let bundled = core::bundled_core_in(&bundled_resource_roots());
    let mut system = None;
    for cand in core::system_core_candidates(home_dir, path_env) {
        if !is_executable_file(&cand) || is_under_bundled_resources(&cand) {
            continue;
        }
        if let Some(version) = core::probe_version(&cand, path_env).await {
            system = Some((cand, version));
            break;
        }
    }

    let bundled_version = bundled.as_ref().and_then(|b| b.version).or_else(core::pinned_version);
    match core::plan(system.as_ref().map(|(p, _)| p.clone()), bundled.as_ref()) {
        core::Plan::UseSystem(path) => {
            let version = system.map(|(_, v)| v);
            let min = core::generation_min_version();
            let installed = version.as_deref().and_then(core::parse_version);
            let (notice, incompatible) = match core::compat(installed, min) {
                core::Compat::Ok => (None, false),
                core::Compat::Incompatible { installed, min } => {
                    (Some(core::incompatible_notice(&path, installed, min, bundled_version)), true)
                }
            };
            HcResolution { path: Some(path), version, bundled: false, notice, incompatible }
        }
        core::Plan::InstallBundled => {
            let bundled = bundled.expect("plan checked it");
            let mut notice = None;
            if core::auto_install_enabled() {
                match core::install_bundled(home_dir, path_env, &bundled).await {
                    Ok(installed) => {
                        let version = core::probe_version(&installed, path_env).await;
                        if version.is_some() {
                            return HcResolution { path: Some(installed), version, ..Default::default() };
                        }
                        notice = Some(format!(
                            "已安装的 {} 无法运行，暂用 dudu 内置的 hc。 / The installed {} does not run; using the hc inside dudu for now.",
                            installed.display(),
                            installed.display()
                        ));
                    }
                    Err(err) => {
                        notice = Some(format!(
                            "无法安装内置的 Herdr Core（{err}），暂用 dudu 内置的 hc。 / Could not install the bundled Herdr Core ({err}); using the hc inside dudu for now."
                        ));
                    }
                }
            }
            let version = core::probe_version(&bundled.binary, path_env).await;
            HcResolution { path: Some(bundled.binary), version, bundled: true, notice, incompatible: false }
        }
        core::Plan::Missing => HcResolution::default(),
    }
}

/// Makes sure programs dudu starts (pmlib, terminals) find the same hc on PATH.
fn path_with_hc_dir(path_env: &str, hc: Option<&Path>) -> String {
    let Some(dir) = hc.and_then(Path::parent) else {
        return path_env.to_string();
    };
    let dir = dir.to_string_lossy();
    if path_env.split(PATH_ENV_SEP).any(|p| p.trim() == dir) {
        return path_env.to_string();
    }
    if path_env.is_empty() {
        dir.into_owned()
    } else {
        format!("{dir}{PATH_ENV_SEP}{path_env}")
    }
}

async fn probe_git(path_env: &str, home_dir: &Path) -> (Option<PathBuf>, Option<String>) {
    let _managed = managed_dudu_data_dir(home_dir);
    let git_path = find_executable_in_path("git", path_env).or_else(|| {
        #[cfg(windows)]
        let candidates = [
            _managed.join("git").join("cmd").join("git.exe"),
            _managed.join("git").join("bin").join("git.exe"),
            PathBuf::from(r"C:\Program Files\Git\cmd\git.exe"),
            PathBuf::from(r"C:\Program Files (x86)\Git\cmd\git.exe"),
        ];
        #[cfg(not(windows))]
        let candidates = [
            PathBuf::from("/opt/homebrew/bin/git"),
            PathBuf::from("/usr/local/bin/git"),
            PathBuf::from("/usr/bin/git"),
        ];
        candidates.into_iter().find(|p| is_executable_file(p))
    });

    let Some(git_bin) = git_path else {
        return (None, None);
    };

    let mut cmd = Command::new(&git_bin);
    cmd.arg("--version")
        .env("PATH", path_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    hide_console_window(&mut cmd);

    match tokio::time::timeout(Duration::from_secs(3), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => {
            let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let ver = raw
                .strip_prefix("git version ")
                .unwrap_or(&raw)
                .trim()
                .to_string();
            (Some(git_bin), if ver.is_empty() { None } else { Some(ver) })
        }
        // Unconfigured macOS /usr/bin/git xcrun shim exits non-zero when CLT is missing
        _ => (None, None),
    }
}

const PYTHON_PMLIB_PROBE: &str = r#"
import importlib.util, json, os, sys
if sys.version_info < (3, 9):
    sys.exit(2)
info = {
    "pmlib": False,
    "version": None,
    "package_dir": None,
    "main": False,
    "rpc": False,
    "installer": False,
    "quick": False,
    "advisor": False,
}
try:
    import pmlib
    info["pmlib"] = True
    info["version"] = str(getattr(pmlib, "__version__", None) or "0.1.0")
    pkg_file = getattr(pmlib, "__file__", None)
    if pkg_file:
        info["package_dir"] = os.path.dirname(os.path.realpath(pkg_file))
    else:
        pkg_paths = list(getattr(pmlib, "__path__", []) or [])
        info["package_dir"] = os.path.realpath(pkg_paths[0]) if pkg_paths else None
    info["main"] = importlib.util.find_spec("pmlib.__main__") is not None
    info["rpc"] = importlib.util.find_spec("pmlib.rpc") is not None
    info["installer"] = importlib.util.find_spec("pmlib.installer") is not None
    info["quick"] = importlib.util.find_spec("pmlib.quick") is not None
    info["advisor"] = importlib.util.find_spec("pmlib.helpers.advisor") is not None
except Exception:
    pass
print(json.dumps(info))
"#;

#[derive(serde::Deserialize)]
struct PyProbeOutput {
    pmlib: bool,
    version: Option<String>,
    #[serde(default)]
    package_dir: Option<String>,
    main: bool,
    rpc: bool,
    installer: bool,
    #[serde(default)]
    quick: bool,
    #[serde(default)]
    advisor: bool,
}

async fn run_py_probe(
    py_bin: &Path,
    path_env: &str,
    extra_pythonpath: Option<&Path>,
) -> Option<PyProbeOutput> {
    let mut cmd = Command::new(py_bin);
    cmd.args(["-c", PYTHON_PMLIB_PROBE])
        .env("PATH", path_env)
        .env("PYTHONUTF8", "1")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env_remove("HC_TERMINAL_ID")
        .env_remove("HERDR_PANE_ID")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    hide_console_window(&mut cmd);

    if let Some(pp) = extra_pythonpath {
        let merged = match std::env::var("PYTHONPATH") {
            Ok(existing) if !existing.trim().is_empty() => {
                format!("{}{}{}", pp.to_string_lossy(), PATH_ENV_SEP, existing)
            }
            _ => pp.to_string_lossy().into_owned(),
        };
        cmd.env("PYTHONPATH", merged);
    }

    let out = tokio::time::timeout(Duration::from_secs(4), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    serde_json::from_slice::<PyProbeOutput>(&out.stdout).ok()
}

fn candidate_python_binaries(path_env: &str, home_dir: &Path) -> Vec<PathBuf> {
    let mut list = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |p: PathBuf| {
        if is_executable_file(&p) && seen.insert(p.clone()) {
            list.push(p);
        }
    };

    if let Ok(venv) = std::env::var("DUDU_PYTHON_VENV") {
        if !venv.trim().is_empty() {
            let root = expand_tilde(venv.trim(), home_dir);
            #[cfg(windows)]
            push(root.join("Scripts").join("python.exe"));
            #[cfg(not(windows))]
            push(root.join("bin/python3"));
        }
    }

    let managed = managed_dudu_data_dir(home_dir);
    #[cfg(windows)]
    {
        push(managed.join("venv").join("Scripts").join("python.exe"));
        push(managed.join("python").join("python.exe"));
    }
    #[cfg(not(windows))]
    {
        push(managed.join("venv").join("bin").join("python3"));
        push(managed.join("python").join("bin").join("python3"));
    }

    // Prefer bundled zero-config Python 3.12 runtime over system shims (e.g. unconfigured Xcode CLT).
    for root in bundled_resource_roots() {
        #[cfg(windows)]
        push(root.join("python").join("python.exe"));
        #[cfg(not(windows))]
        push(root.join("python").join("bin").join("python3"));
    }

    for dir in path_env.split(PATH_ENV_SEP) {
        if dir.trim().is_empty() {
            continue;
        }
        #[cfg(windows)]
        {
            push(Path::new(dir).join("python.exe"));
            push(Path::new(dir).join("python3.exe"));
        }
        #[cfg(not(windows))]
        push(Path::new(dir).join("python3"));
    }

    #[cfg(not(windows))]
    {
        push(PathBuf::from("/opt/homebrew/bin/python3"));
        push(PathBuf::from("/usr/local/bin/python3"));
        push(PathBuf::from("/usr/bin/python3"));
    }

    list
}

fn candidate_pmlib_roots(home_dir: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(custom) = std::env::var("DUDU_PMLIB_PATH") {
        if !custom.trim().is_empty() {
            roots.push(expand_tilde(custom.trim(), home_dir));
        }
    }
    // Bundled runtime first so a source checkout in the home directory never shadows it;
    // point `DUDU_PMLIB_PATH` at a checkout to develop against it.
    for root in bundled_resource_roots() {
        roots.push(root.join("pmlib"));
    }
    roots.push(home_dir.join(".claude/skills/pm/scripts"));
    roots.push(home_dir.join(".codex/skills/pm/scripts"));
    roots.push(home_dir.join(".config/herdr-app/mods/pm-dash/skill/scripts"));
    roots.push(home_dir.join("project/repos/pmlib/src"));
    roots.push(home_dir.join("project/repos/dudu/mods/pm-dash/skill/scripts"));
    roots
}

fn find_fallback_setup_py(home_dir: &Path, pmlib_root: Option<&Path>) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(root) = pmlib_root {
        // e.g. .../mods/pm-dash/skill/scripts -> .../mods/pm-dash/setup.py
        if let Some(skill_dir) = root.parent() {
            if let Some(dash_dir) = skill_dir.parent() {
                candidates.push(dash_dir.join("setup.py"));
            }
        }
    }
    candidates.push(home_dir.join("project/repos/dudu/mods/pm-dash/setup.py"));
    candidates.push(home_dir.join(".config/herdr-app/mods/pm-dash/setup.py"));
    candidates.into_iter().find(|p| p.is_file())
}

fn pm_py_capability_score(pm_py: &Path) -> u8 {
    let Some(dir) = pm_py.parent() else {
        return 0;
    };
    let pmlib_dir = dir.join("pmlib");
    let has_quick = pmlib_dir.join("quick").is_dir();
    let has_advisor = pmlib_dir.join("helpers").join("advisor.py").is_file();
    let has_approvals = pmlib_dir.join("commands").join("approvals.py").is_file()
        && pmlib_dir.join("project").join("approvals.py").is_file()
        && std::fs::read_to_string(pmlib_dir.join("project").join("approvals.py"))
            .map(|src| src.contains("expect_fingerprint") && src.contains("SECRET_TOOLS"))
            .unwrap_or(false);
    (u8::from(has_approvals) << 2) | (u8::from(has_advisor) << 1) | u8::from(has_quick)
}

fn find_fallback_pm_py_from_candidates(candidates: Vec<PathBuf>) -> Option<PathBuf> {
    let existing: Vec<PathBuf> = candidates.into_iter().filter(|p| p.is_file()).collect();
    let mut best: Option<(u8, PathBuf)> = None;
    for cand in existing {
        let score = pm_py_capability_score(&cand);
        if best
            .as_ref()
            .map_or(true, |(best_score, _)| score > *best_score)
        {
            best = Some((score, cand));
        }
    }
    best.map(|(_, path)| path)
}

fn find_fallback_pm_py(home_dir: &Path, pmlib_root: Option<&Path>) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(root) = pmlib_root {
        candidates.push(root.join("pm.py"));
    }
    candidates.push(home_dir.join(".claude/skills/pm/scripts/pm.py"));
    candidates.push(home_dir.join(".codex/skills/pm/scripts/pm.py"));
    candidates.push(home_dir.join(".config/herdr-app/mods/pm-dash/skill/scripts/pm.py"));
    candidates.push(home_dir.join("project/repos/dudu/mods/pm-dash/skill/scripts/pm.py"));
    find_fallback_pm_py_from_candidates(candidates)
}

pub fn is_rpc_capable_runtime(rt: &PythonRuntime) -> bool {
    rt.pmlib_available && rt.has_rpc_module && rt.has_module_main
}

pub async fn discover_python_runtime(path_env: &str, home_dir: &Path) -> Option<PythonRuntime> {
    let py_candidates = candidate_python_binaries(path_env, home_dir);
    let pmlib_roots = candidate_pmlib_roots(home_dir);

    let mut first_working_python: Option<PathBuf> = None;
    let mut fallback_installed_runtime: Option<PythonRuntime> = None;

    // Pass 1: check if any Python candidate already has `pmlib` installed in its own site-packages.
    // Always prioritize persistent RPC (`pmlib.rpc` + `pmlib.__main__`) so global state/CLI
    // keeps using the warm RPC sidecar; if that runtime lacks `pmlib.quick`, quick commands
    // fall back individually via `fallback_pm_py`.
    for py in &py_candidates {
        if let Some(probe) = run_py_probe(py, path_env, None).await {
            if first_working_python.is_none() {
                first_working_python = Some(py.clone());
            }
            if probe.pmlib {
                let runtime = PythonRuntime {
                    python_path: py.clone(),
                    pmlib_available: true,
                    pmlib_version: probe.version,
                    pythonpath: None,
                    pmlib_package_dir: probe
                        .package_dir
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(PathBuf::from),
                    has_module_main: probe.main,
                    has_rpc_module: probe.rpc,
                    has_installer_module: probe.installer,
                    has_quick_module: probe.quick,
                    has_advisor_module: probe.advisor,
                    fallback_pm_py: find_fallback_pm_py(home_dir, None),
                    fallback_setup_py: find_fallback_setup_py(home_dir, None),
                };
                if is_rpc_capable_runtime(&runtime) {
                    return Some(runtime);
                }
                if fallback_installed_runtime.is_none() {
                    fallback_installed_runtime = Some(runtime);
                }
            }
        }
    }

    // Pass 2: use the first working Python 3.9+ with candidate PYTHONPATH roots (e.g. pmlib/src or ~/.claude/skills/pm/scripts).
    let py = first_working_python?;
    let mut fallback_root_runtime: Option<PythonRuntime> = None;
    for root in &pmlib_roots {
        if !root.join("pmlib").is_dir() {
            continue;
        }
        if let Some(probe) = run_py_probe(&py, path_env, Some(root)).await {
            if probe.pmlib {
                let runtime = PythonRuntime {
                    python_path: py.clone(),
                    pmlib_available: true,
                    pmlib_version: probe.version,
                    pythonpath: Some(root.clone()),
                    pmlib_package_dir: probe
                        .package_dir
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(PathBuf::from)
                        .or_else(|| Some(root.join("pmlib"))),
                    has_module_main: probe.main,
                    has_rpc_module: probe.rpc,
                    has_installer_module: probe.installer,
                    has_quick_module: probe.quick,
                    has_advisor_module: probe.advisor,
                    fallback_pm_py: find_fallback_pm_py(home_dir, Some(root)),
                    fallback_setup_py: find_fallback_setup_py(home_dir, Some(root)),
                };
                if is_rpc_capable_runtime(&runtime) {
                    return Some(runtime);
                }
                if fallback_root_runtime.is_none() {
                    fallback_root_runtime = Some(runtime);
                }
            }
        }
    }

    if let Some(rt) = fallback_installed_runtime.or(fallback_root_runtime) {
        return Some(rt);
    }

    Some(PythonRuntime {
        python_path: py,
        pmlib_available: false,
        pmlib_version: None,
        pythonpath: None,
        pmlib_package_dir: None,
        has_module_main: false,
        has_rpc_module: false,
        has_installer_module: false,
        has_quick_module: false,
        has_advisor_module: false,
        fallback_pm_py: find_fallback_pm_py(home_dir, None),
        fallback_setup_py: find_fallback_setup_py(home_dir, None),
    })
}

pub async fn resolve_environment() -> ResolvedEnv {
    let home_dir = detect_home_dir();
    let current_path = std::env::var("PATH").ok();
    let current_pm_home = std::env::var("PM_HOME").ok().filter(|v| !v.trim().is_empty());

    let (shell_path, shell_pm_home) = probe_login_shell(&home_dir).await;

    let merged_base = match (shell_path.as_deref(), current_path.as_deref()) {
        (Some(sp), Some(cp)) => Some(format!("{}{}{}", sp, PATH_ENV_SEP, cp)),
        (Some(sp), None) => Some(sp.to_string()),
        (None, Some(cp)) => Some(cp.to_string()),
        (None, None) => None,
    };
    let path = augment_path(merged_base.as_deref(), &home_dir);
    let pm_home_env = current_pm_home.or(shell_pm_home);
    let ledger_home = resolve_ledger_home(pm_home_env.as_deref(), &home_dir);

    let hc = resolve_hc(&path, &home_dir).await;
    let path = path_with_hc_dir(&path, hc.path.as_deref());
    let python = discover_python_runtime(&path, &home_dir).await;
    let (git_path, git_version) = probe_git(&path, &home_dir).await;

    let bundled_python = python
        .as_ref()
        .map(|py| is_under_bundled_resources(&py.python_path))
        .unwrap_or(false);
    let bundled_pmlib = python
        .as_ref()
        .map(|py| {
            py.pythonpath
                .as_deref()
                .map(is_under_bundled_resources)
                .unwrap_or(false)
                || py
                    .pmlib_package_dir
                    .as_deref()
                    .map(is_under_bundled_resources)
                    .unwrap_or(false)
        })
        .unwrap_or(false);

    ResolvedEnv {
        home_dir,
        path,
        pm_home_env,
        ledger_home,
        hc_path: hc.path,
        hc_version: hc.version,
        hc_notice: hc.notice,
        hc_incompatible: hc.incompatible,
        python,
        git_path,
        git_version,
        bundled_python,
        bundled_pmlib,
        bundled_hc: hc.bundled,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_staged_runtime_generation_and_legacy_layout() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let selector = root.join("active-runtime.txt");
        assert_eq!(selected_runtime_root(root.into()), root);
        let generation = "runtime-865c6723-bc45-4bc0-82f1-f458961d7637";
        std::fs::write(&selector, format!("{generation}\n")).unwrap();
        assert_eq!(selected_runtime_root(root.into()), root.join(generation));
        std::fs::write(selector, "../outside").unwrap();
        assert_eq!(selected_runtime_root(root.into()), root);
    }

    #[test]
    fn test_parse_shell_probe_output_with_noisy_banners() {
        let noisy = "\
Last login: Sat Nov 28 00:00:00 on ttys001
Welcome to oh-my-zsh!
__DUDU_ENV_START__
PATH=/Users/tester/.local/bin:/opt/homebrew/bin:/usr/bin:/bin
PM_HOME=/Users/tester/custom-dudu
__DUDU_ENV_END__
Saving session...completed.";
        let (path, pm_home) = parse_shell_probe_output(noisy).expect("markers should parse");
        assert_eq!(
            path.as_deref(),
            Some("/Users/tester/.local/bin:/opt/homebrew/bin:/usr/bin:/bin")
        );
        assert_eq!(pm_home.as_deref(), Some("/Users/tester/custom-dudu"));
    }

    #[test]
    fn test_parse_shell_probe_output_empty_pm_home() {
        let raw = "__DUDU_ENV_START__\nPATH=/usr/bin:/bin\nPM_HOME=\n__DUDU_ENV_END__\n";
        let (path, pm_home) = parse_shell_probe_output(raw).expect("markers should parse");
        assert_eq!(path.as_deref(), Some("/usr/bin:/bin"));
        assert!(pm_home.is_none());
    }

    #[test]
    fn test_parse_shell_probe_output_missing_markers() {
        assert!(parse_shell_probe_output("PATH=/usr/bin").is_none());
    }

    #[test]
    fn test_augment_path_deduplicates_and_adds_standard_dirs() {
        let home = Path::new("/Users/tester");
        let sep = PATH_ENV_SEP.to_string();
        let initial = format!("/custom/bin{}/opt/homebrew/bin", sep);
        let augmented = augment_path(Some(&initial), home);
        let parts: Vec<&str> = augmented.split(PATH_ENV_SEP).collect();
        assert_eq!(parts[0], "/custom/bin");
        assert_eq!(parts[1], "/opt/homebrew/bin");
        assert!(parts.iter().any(|p| p.ends_with(".local/bin") || p.ends_with(".local\\bin")));
        assert!(parts.iter().any(|p| p.ends_with(".cargo/bin") || p.ends_with(".cargo\\bin")));
        #[cfg(not(windows))]
        assert!(parts.contains(&"/usr/local/bin"));
        assert_eq!(
            parts.iter().filter(|&&p| p == "/opt/homebrew/bin").count(),
            1
        );
    }

    #[test]
    fn test_path_env_sep_matches_platform() {
        #[cfg(windows)]
        assert_eq!(PATH_ENV_SEP, ';');
        #[cfg(not(windows))]
        assert_eq!(PATH_ENV_SEP, ':');
    }

    #[test]
    fn test_resolve_ledger_home_rules() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();

        // Rule 3: neither PM_HOME nor ~/.claude/pm exists -> ~/.dudu (without creating it!)
        let resolved = resolve_ledger_home(None, home);
        assert_eq!(resolved, home.join(".dudu"));
        assert!(!home.join(".dudu").exists());

        // Rule 1: PM_HOME overrides everything
        let resolved_env = resolve_ledger_home(Some("~/my-pm-ledger"), home);
        assert_eq!(resolved_env, home.join("my-pm-ledger"));

        // Rule 2: ~/.claude/pm exists as a distinct directory -> choose ~/.claude/pm
        let legacy = home.join(".claude").join("pm");
        std::fs::create_dir_all(&legacy).unwrap();
        assert_eq!(resolve_ledger_home(None, home), legacy);

        // Rule 2b: ~/.claude/pm is a symlink pointing to ~/.dudu -> choose ~/.dudu
        std::fs::remove_dir_all(&legacy).unwrap();
        let canonical = home.join(".dudu");
        std::fs::create_dir_all(&canonical).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&canonical, &legacy).unwrap();
            assert_eq!(resolve_ledger_home(None, home), canonical);
        }
    }

    #[test]
    fn test_find_fallback_pm_py_prefers_quick_capable_sibling() {
        let tmp = tempfile::tempdir().unwrap();
        let dir_old = tmp.path().join("old");
        let dir_quick = tmp.path().join("with_quick");
        std::fs::create_dir_all(&dir_old).unwrap();
        std::fs::create_dir_all(dir_quick.join("pmlib").join("quick")).unwrap();

        let old_pm = dir_old.join("pm.py");
        let quick_pm = dir_quick.join("pm.py");
        std::fs::write(&old_pm, "# old pm\n").unwrap();
        std::fs::write(&quick_pm, "# quick pm\n").unwrap();

        // Prefers sibling with pmlib/quick even when listed second
        let picked = find_fallback_pm_py_from_candidates(vec![old_pm.clone(), quick_pm.clone()]);
        assert_eq!(picked, Some(quick_pm.clone()));

        // Prefers sibling with pmlib/helpers/advisor.py + pmlib/quick over quick-only
        let dir_advisor = tmp.path().join("with_advisor");
        std::fs::create_dir_all(dir_advisor.join("pmlib").join("quick")).unwrap();
        std::fs::create_dir_all(dir_advisor.join("pmlib").join("helpers")).unwrap();
        let advisor_pm = dir_advisor.join("pm.py");
        std::fs::write(&advisor_pm, "# advisor pm\n").unwrap();
        std::fs::write(
            dir_advisor.join("pmlib").join("helpers").join("advisor.py"),
            "# advisor module\n",
        )
        .unwrap();
        let picked_adv = find_fallback_pm_py_from_candidates(vec![
            old_pm.clone(),
            quick_pm.clone(),
            advisor_pm.clone(),
        ]);
        assert_eq!(picked_adv, Some(advisor_pm));

        // Falls back to first existing pm.py when none has pmlib/quick
        std::fs::remove_dir_all(dir_quick.join("pmlib")).unwrap();
        let fallback_only = find_fallback_pm_py_from_candidates(vec![old_pm.clone()]);
        assert_eq!(fallback_only, Some(old_pm));
    }

    #[test]
    fn test_is_rpc_capable_runtime_and_quick_fallback_fields() {
        let rpc_rt = PythonRuntime {
            python_path: PathBuf::from("/usr/bin/python3"),
            pmlib_available: true,
            pmlib_version: Some("0.9.9".to_string()),
            pythonpath: None,
            pmlib_package_dir: None,
            has_module_main: true,
            has_rpc_module: true,
            has_installer_module: true,
            has_quick_module: false,
            has_advisor_module: false,
            fallback_pm_py: Some(PathBuf::from("/tmp/skills/pm.py")),
            fallback_setup_py: None,
        };
        let quick_only_rt = PythonRuntime {
            python_path: PathBuf::from("/usr/bin/python3"),
            pmlib_available: true,
            pmlib_version: Some("0.9.9".to_string()),
            pythonpath: Some(PathBuf::from("/tmp/skills")),
            pmlib_package_dir: Some(PathBuf::from("/tmp/skills/pmlib")),
            has_module_main: false,
            has_rpc_module: false,
            has_installer_module: false,
            has_quick_module: true,
            has_advisor_module: true,
            fallback_pm_py: Some(PathBuf::from("/tmp/skills/pm.py")),
            fallback_setup_py: None,
        };
        assert!(is_rpc_capable_runtime(&rpc_rt));
        assert!(!is_rpc_capable_runtime(&quick_only_rt));
    }

    #[test]
    fn hc_directory_joins_path_once() {
        let sep = PATH_ENV_SEP;
        let hc = Path::new("/apps/hc-dir/herdr-core");
        assert_eq!(path_with_hc_dir("/usr/bin", Some(hc)), format!("/apps/hc-dir{sep}/usr/bin"));
        let already = format!("/usr/bin{sep}/apps/hc-dir");
        assert_eq!(path_with_hc_dir(&already, Some(hc)), already);
        assert_eq!(path_with_hc_dir("/usr/bin", None), "/usr/bin");
    }

    #[test]
    fn test_bootstrap_info_includes_bundled_and_git_flags() {
        let env = ResolvedEnv {
            home_dir: PathBuf::from("/tmp/home"),
            path: "/usr/bin".to_string(),
            pm_home_env: None,
            ledger_home: PathBuf::from("/tmp/home/.dudu"),
            hc_path: Some(PathBuf::from("/Applications/dudu.app/Contents/Resources/bin/hc")),
            hc_version: Some("0.1.22".to_string()),
            python: None,
            git_path: Some(PathBuf::from("/usr/bin/git")),
            git_version: Some("2.44.0".to_string()),
            bundled_python: true,
            bundled_pmlib: true,
            bundled_hc: true,
            ..Default::default()
        };
        let info = env.to_bootstrap_info();
        assert!(info.git_available);
        assert_eq!(info.git_version.as_deref(), Some("2.44.0"));
        assert!(info.bundled_python);
        assert!(info.bundled_pmlib);
        assert!(info.bundled_hc);
    }
}
