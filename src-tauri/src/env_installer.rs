use std::path::Path;
#[cfg(target_os = "windows")]
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde::Serialize;
use tauri::State;
use tokio::process::Command;

use crate::herdr_core;
use crate::shell_env::{
    bundled_resource_roots, hide_console_window, managed_dudu_data_dir, ResolvedEnv,
};
use crate::types::BootstrapInfo;
use crate::AppState;

#[cfg(target_os = "windows")]
const WIN_PYTHON_EMBED_URL: &str =
    "https://www.python.org/ftp/python/3.12.9/python-3.12.9-embed-amd64.zip";
#[cfg(target_os = "windows")]
const WIN_MINGIT_URL: &str =
    "https://github.com/git-for-windows/git/releases/download/v2.47.1.windows.2/MinGit-2.47.1.2-64-bit.zip";

const MAC_X86_64_PYTHON_STANDALONE_URL: &str =
    "https://github.com/astral-sh/python-build-standalone/releases/download/20261124/cpython-3.12.16%2B20261124-x86_64-apple-darwin-install_only_stripped.tar.gz";
const MAC_AARCH64_PYTHON_STANDALONE_URL: &str =
    "https://github.com/astral-sh/python-build-standalone/releases/download/20261124/cpython-3.12.16%2B20261124-aarch64-apple-darwin-install_only_stripped.tar.gz";
const LINUX_X86_64_PYTHON_STANDALONE_URL: &str =
    "https://github.com/astral-sh/python-build-standalone/releases/download/20261124/cpython-3.12.16%2B20261124-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz";
const LINUX_AARCH64_PYTHON_STANDALONE_URL: &str =
    "https://github.com/astral-sh/python-build-standalone/releases/download/20261124/cpython-3.12.16%2B20261124-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz";

/// Resolve the `python-build-standalone` download URL for a Unix target (`OS` + `ARCH`).
/// Returns `Err` for unsupported targets instead of downloading a binary for the wrong OS.
pub fn unix_python_standalone_url(os: &str, arch: &str) -> Result<&'static str, String> {
    match (os, arch) {
        ("macos", "x86_64") => Ok(MAC_X86_64_PYTHON_STANDALONE_URL),
        ("macos", "aarch64") => Ok(MAC_AARCH64_PYTHON_STANDALONE_URL),
        ("linux", "x86_64") => Ok(LINUX_X86_64_PYTHON_STANDALONE_URL),
        ("linux", "aarch64") => Ok(LINUX_AARCH64_PYTHON_STANDALONE_URL),
        _ => Err(format!(
            "unsupported platform ({}/{}) for standalone Python download; install Python 3.9+ with your system package manager",
            os, arch
        )),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyInstallResult {
    pub ok: bool,
    pub component: String,
    pub message: String,
    pub needs_restart_or_recheck: bool,
    pub bootstrap: Option<BootstrapInfo>,
}

/// Patch Windows embeddable `python3XX._pth` so `site` and optional extra `pmlib` path are enabled.
pub fn patch_windows_pth_content(raw: &str, extra_path: Option<&str>) -> String {
    let mut lines: Vec<String> = raw
        .lines()
        .map(|l| {
            let trimmed = l.trim();
            if trimmed == "#import site" {
                "import site".to_string()
            } else {
                l.to_string()
            }
        })
        .collect();

    if let Some(extra) = extra_path.map(str::trim).filter(|s| !s.is_empty()) {
        if !lines.iter().any(|l| l.trim() == extra) {
            lines.insert(0, extra.to_string());
        }
    }
    if !lines.iter().any(|l| l.trim() == "import site") {
        lines.push("import site".to_string());
    }

    let joined = lines
        .into_iter()
        .filter(|l| !l.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\r\n");
    format!("{}\r\n", joined)
}

async fn download_to_file(url: &str, dest: &Path) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("failed creating download directory: {}", e))?;
    }

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| format!("failed creating HTTP client: {}", e))?;

    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("download failed ({}): {}", url, e))?;
    if !resp.status().is_success() {
        return Err(format!("download failed ({}): HTTP {}", url, resp.status()));
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("failed reading download body: {}", e))?;
    let tmp = dest.with_extension("part");
    tokio::fs::write(&tmp, &bytes)
        .await
        .map_err(|e| format!("failed writing {}: {}", tmp.display(), e))?;
    tokio::fs::rename(&tmp, dest)
        .await
        .map_err(|e| format!("failed finalizing {}: {}", dest.display(), e))?;
    Ok(())
}

#[cfg(target_os = "windows")]
async fn extract_zip_windows(archive: &Path, dest: &Path) -> Result<(), String> {
    tokio::fs::create_dir_all(dest)
        .await
        .map_err(|e| format!("failed creating {}: {}", dest.display(), e))?;

    let mut cmd = Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Expand-Archive -LiteralPath $env:DUDU_ARCHIVE -DestinationPath $env:DUDU_DEST -Force",
    ])
    .env("DUDU_ARCHIVE", archive)
    .env("DUDU_DEST", dest)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    hide_console_window(&mut cmd);

    let out = tokio::time::timeout(Duration::from_secs(120), cmd.output())
        .await
        .map_err(|_| "zip extraction timed out".to_string())?
        .map_err(|e| format!("failed invoking powershell Expand-Archive: {}", e))?;

    if !out.status.success() {
        return Err(format!(
            "Expand-Archive failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn find_bundled_pmlib_root() -> Option<PathBuf> {
    bundled_resource_roots()
        .into_iter()
        .map(|r| r.join("pmlib"))
        .find(|p| p.join("pmlib").is_dir())
}

async fn install_python_runtime(env: &ResolvedEnv) -> Result<(bool, String, bool), String> {
    let data_dir = managed_dudu_data_dir(&env.home_dir);
    let py_dir = data_dir.join("python");

    #[cfg(target_os = "windows")]
    {
        let archive = data_dir.join("downloads").join("python-3.12.9-embed-amd64.zip");
        download_to_file(WIN_PYTHON_EMBED_URL, &archive).await?;
        extract_zip_windows(&archive, &py_dir).await?;

        let bundled_pmlib = find_bundled_pmlib_root();
        let bundled_str = bundled_pmlib
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned());
        if let Ok(mut rd) = tokio::fs::read_dir(&py_dir).await {
            while let Ok(Some(entry)) = rd.next_entry().await {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.ends_with("._pth") {
                    let pth_path = entry.path();
                    if let Ok(raw) = tokio::fs::read_to_string(&pth_path).await {
                        let patched = patch_windows_pth_content(&raw, bundled_str.as_deref());
                        let _ = tokio::fs::write(&pth_path, patched).await;
                    }
                }
            }
        }
        return Ok((
            true,
            format!("Python 3.12 installed into {}", py_dir.display()),
            false,
        ));
    }

    #[cfg(not(target_os = "windows"))]
    {
        let download_url =
            unix_python_standalone_url(std::env::consts::OS, std::env::consts::ARCH)?;
        let archive = data_dir.join("downloads").join("python-3.12-standalone.tar.gz");
        download_to_file(download_url, &archive).await?;
        tokio::fs::create_dir_all(&py_dir)
            .await
            .map_err(|e| format!("failed creating {}: {}", py_dir.display(), e))?;

        let mut cmd = Command::new("tar");
        cmd.args(["-xzf"])
            .arg(&archive)
            .args(["--strip-components=1", "-C"])
            .arg(&py_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hide_console_window(&mut cmd);

        let out = tokio::time::timeout(Duration::from_secs(120), cmd.output())
            .await
            .map_err(|_| "Python archive extraction timed out".to_string())?
            .map_err(|e| format!("failed invoking tar: {}", e))?;
        if !out.status.success() {
            return Err(format!(
                "tar failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }

        return Ok((
            true,
            format!("Python 3.12 installed into {}", py_dir.display()),
            false,
        ));
    }
}

async fn install_git_tool(env: &ResolvedEnv) -> Result<(bool, String, bool), String> {
    #[cfg(target_os = "windows")]
    {
        let mut winget_cmd = Command::new("winget");
        winget_cmd
            .args([
                "install",
                "--id",
                "Git.Git",
                "-e",
                "--source",
                "winget",
                "--accept-package-agreements",
                "--accept-source-agreements",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hide_console_window(&mut winget_cmd);

        if let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(180), winget_cmd.output()).await {
            if out.status.success() {
                return Ok((true, "Git for Windows installed via winget.".to_string(), false));
            }
        }

        let data_dir = managed_dudu_data_dir(&env.home_dir);
        let archive = data_dir.join("downloads").join("MinGit-2.47.1.2-64-bit.zip");
        let git_dir = data_dir.join("git");
        download_to_file(WIN_MINGIT_URL, &archive).await?;
        extract_zip_windows(&archive, &git_dir).await?;
        return Ok((
            true,
            format!("MinGit portable installed into {}", git_dir.display()),
            false,
        ));
    }

    #[cfg(target_os = "macos")]
    {
        let _ = env;
        let mut cmd = Command::new("xcode-select");
        cmd.arg("--install")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let out = cmd
            .output()
            .await
            .map_err(|e| format!("failed to launch xcode-select --install: {}", e))?;
        let stderr_str = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if out.status.success() || stderr_str.contains("install requested") {
            return Ok((
                true,
                "已弹出系统安装向导，请点击安装 Command Line Tools，完成后点击「重新检测」。".to_string(),
                true,
            ));
        }
        return Ok((
            false,
            if stderr_str.is_empty() {
                "无法自动拉起 xcode-select，请运行 brew install git 或安装 Xcode CLT。".to_string()
            } else {
                stderr_str
            },
            true,
        ));
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = env;
        Ok((
            false,
            "请使用系统包管理器安装 git（例如 apt install git）。".to_string(),
            true,
        ))
    }
}

/// Installs the Herdr Core bundled with dudu when the machine has none, or, when the user asks,
/// updates a core whose protocol generation is too old. Never copies over an existing hc: that
/// may be a symlink into someone else's `Herdr Core.app`.
async fn install_hc_tool(env: &ResolvedEnv) -> Result<(bool, String, bool), String> {
    let Some(bundled) = herdr_core::bundled_core_in(&bundled_resource_roots()) else {
        return Ok((
            false,
            "这个 dudu 安装包没有内置 Herdr Core。请安装 Herdr Core（curl -fsSL https://releases.herdr.dev/core/install.sh | sh）或 Herdr Desktop。 / \
             This dudu build has no bundled Herdr Core. Install it (curl -fsSL https://releases.herdr.dev/core/install.sh | sh) or Herdr Desktop."
                .to_string(),
            true,
        ));
    };

    match env.hc_path.as_deref() {
        Some(system) if env.hc_incompatible && !env.bundled_hc => {
            let message = herdr_core::update_from_bundled(&env.home_dir, system, &bundled).await?;
            Ok((true, message, false))
        }
        Some(existing) if !env.bundled_hc => Ok((
            true,
            format!(
                "已在使用 {} 的 hc，无需安装。 / Already using hc at {}; nothing to install.",
                existing.display(),
                existing.display()
            ),
            false,
        )),
        _ => {
            let installed = herdr_core::install_bundled(&env.home_dir, &env.path, &bundled).await?;
            Ok((
                true,
                format!(
                    "已安装 Herdr Core 到 {}。 / Installed Herdr Core into {}.",
                    installed.display(),
                    installed.display()
                ),
                false,
            ))
        }
    }
}

#[tauri::command]
pub async fn install_dependency(
    component: String,
    state: State<'_, AppState>,
) -> Result<DependencyInstallResult, String> {
    let comp = component.trim().to_ascii_lowercase();
    let current_env = state.core.get_env().await;

    let (ok, message, needs_restart_or_recheck) = match comp.as_str() {
        "python" => install_python_runtime(&current_env).await?,
        "git" => install_git_tool(&current_env).await?,
        "hc" => install_hc_tool(&current_env).await?,
        other => return Err(format!("unknown dependency component: {}", other)),
    };

    let refreshed = state.core.refresh_env().await;
    Ok(DependencyInstallResult {
        ok,
        component: comp,
        message,
        needs_restart_or_recheck,
        bootstrap: Some(refreshed.to_bootstrap_info()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_patch_windows_pth_content_enables_site_and_pmlib() {
        let raw = "python312.zip\r\n.\r\n\r\n# Uncomment to run site.main() automatically\r\n#import site\r\n";
        let patched = patch_windows_pth_content(raw, Some("../pmlib"));
        assert!(patched.contains("../pmlib"));
        assert!(patched.lines().any(|l| l.trim() == "import site"));
        assert!(!patched.lines().any(|l| l.trim() == "#import site"));
    }

    #[test]
    fn test_managed_dudu_data_dir_resolves_under_home() {
        let dir = managed_dudu_data_dir(Path::new("/tmp/dudu-user"));
        assert!(dir.to_string_lossy().ends_with("dudu"));
    }

    #[test]
    fn test_unix_python_standalone_url_selects_matching_os_and_arch() {
        let mac_x64 = unix_python_standalone_url("macos", "x86_64").unwrap();
        assert!(mac_x64.contains("x86_64-apple-darwin"));

        let mac_arm = unix_python_standalone_url("macos", "aarch64").unwrap();
        assert!(mac_arm.contains("aarch64-apple-darwin"));

        let linux_x64 = unix_python_standalone_url("linux", "x86_64").unwrap();
        assert!(linux_x64.contains("x86_64-unknown-linux-gnu"));
        assert!(!linux_x64.contains("apple-darwin"));

        let linux_arm = unix_python_standalone_url("linux", "aarch64").unwrap();
        assert!(linux_arm.contains("aarch64-unknown-linux-gnu"));
        assert!(!linux_arm.contains("apple-darwin"));

        let err = unix_python_standalone_url("freebsd", "x86_64").unwrap_err();
        assert!(err.contains("freebsd/x86_64"));

        let err_arch = unix_python_standalone_url("linux", "riscv64").unwrap_err();
        assert!(err_arch.contains("linux/riscv64"));
    }
}
