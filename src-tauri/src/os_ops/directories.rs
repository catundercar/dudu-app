use super::*;
use serde::{Deserialize, Serialize};

const LIST_DIRS: &str = include_str!("list_dirs.py");
const LIST_ENTRIES: &str = include_str!("list_entries.py");
const TIMEOUT_SECS: u64 = 10;
const MAX_DIR_ENTRIES: usize = 2000;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Directory {
    name: String,
    path: String,
    is_git: bool,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct DirectoryListing {
    current: String,
    parent: Option<String>,
    home: String,
    dirs: Vec<Directory>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryItem {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub is_symlink: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirEntriesListing {
    pub current: String,
    pub entries: Vec<DirEntryItem>,
    pub truncated: bool,
}

pub async fn list_dirs_core(
    core: &HostCore,
    path: Option<String>,
    machine: Option<String>,
) -> Result<DirectoryListing, String> {
    let path = path.as_deref().filter(|p| !p.is_empty()).unwrap_or("~");
    if path.len() > 4096 || path.chars().any(char::is_control) {
        return Err("Invalid directory path".into());
    }
    let env = core.get_env().await;
    let args = ["-I", "-c", LIST_DIRS, path];
    let (success, stdout, stderr) = if let Some(machine) = machine.filter(|m| !m.is_empty()) {
        if machine.starts_with('-')
            || machine.len() > 255
            || machine.chars().any(char::is_whitespace)
            || machine.chars().any(char::is_control)
        {
            return Err("Invalid machine name".into());
        }
        let argv = std::iter::once("python3")
            .chain(args)
            .map(String::from)
            .collect::<Vec<_>>();
        let result = run_hc_remote_exec(&env, &machine, None, &argv, TIMEOUT_SECS).await?;
        (result.code == 0, result.stdout, result.stderr)
    } else {
        let python = env
            .python
            .as_ref()
            .map(|p| p.python_path.as_path())
            .unwrap_or_else(|| Path::new(if cfg!(windows) { "python" } else { "python3" }));
        let mut cmd = Command::new(python);
        cmd.args(args)
            .env("PATH", &env.path)
            .env("HOME", &env.home_dir)
            .env("USERPROFILE", &env.home_dir)
            .kill_on_drop(true);
        crate::shell_env::hide_console_window(&mut cmd);
        let result = tokio::time::timeout(Duration::from_secs(TIMEOUT_SECS), cmd.output())
            .await
            .map_err(|_| "Directory listing timed out".to_string())?
            .map_err(|err| format!("Failed to list directories: {err}"))?;
        (
            result.status.success(),
            String::from_utf8_lossy(&result.stdout).into_owned(),
            String::from_utf8_lossy(&result.stderr).into_owned(),
        )
    };
    if !success {
        return Err(if stderr.trim().is_empty() {
            "Could not list directories".into()
        } else {
            stderr.trim().into()
        });
    }
    serde_json::from_str(stdout.trim()).map_err(|err| format!("Invalid directory listing: {err}"))
}

#[tauri::command]
pub async fn list_dirs(
    path: Option<String>,
    machine: Option<String>,
    state: State<'_, AppState>,
) -> Result<DirectoryListing, String> {
    list_dirs_core(&state.core, path, machine).await
}

fn contains_sensitive_dir_component(path: &Path) -> bool {
    path.components().any(|comp| {
        if let std::path::Component::Normal(seg) = comp {
            let low = seg.to_string_lossy().to_ascii_lowercase();
            SENSITIVE_DIR_NAMES.contains(&low.as_str())
        } else {
            false
        }
    })
}

pub async fn list_dir_entries_core(
    core: &HostCore,
    path: String,
    machine: Option<String>,
) -> Result<DirEntriesListing, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.chars().any(char::is_control) {
        return Err("invalid directory path".into());
    }

    let env = core.get_env().await;

    if let Some(machine) = machine
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
    {
        if machine.starts_with('-')
            || machine.len() > 255
            || machine.chars().any(char::is_whitespace)
            || machine.chars().any(char::is_control)
        {
            return Err("Invalid machine name".into());
        }
        let argv = vec![
            "python3".to_string(),
            "-I".to_string(),
            "-c".to_string(),
            LIST_ENTRIES.to_string(),
            trimmed.to_string(),
        ];
        let result = run_hc_remote_exec(&env, machine, None, &argv, TIMEOUT_SECS).await?;
        if result.code != 0 {
            return Err(if result.stderr.trim().is_empty() {
                "Could not list directory entries".into()
            } else {
                result.stderr.trim().into()
            });
        }
        return serde_json::from_str(result.stdout.trim())
            .map_err(|err| format!("Invalid directory entries listing: {err}"));
    }

    let resolved = expand_tilde(trimmed, &env.home_dir);
    if !resolved.is_absolute() {
        return Err("invalid directory path".into());
    }
    let canonical = tokio::fs::canonicalize(&resolved)
        .await
        .map_err(|e| format!("cannot resolve {}: {}", resolved.display(), e))?;
    if !canonical.is_dir() {
        return Err(format!("not a directory: {}", canonical.display()));
    }

    let allowed_roots = collect_local_allowed_read_roots(&env);
    let within_allowed = allowed_roots.iter().any(|root| canonical.starts_with(root));
    if !within_allowed {
        return Err(
            "access denied: path is outside allowed project workspaces and ledger directories"
                .into(),
        );
    }
    if contains_sensitive_dir_component(&canonical) {
        return Err("access denied: listing sensitive directory is not allowed".into());
    }

    let mut read_dir = tokio::fs::read_dir(&canonical)
        .await
        .map_err(|e| format!("failed to read directory {}: {}", canonical.display(), e))?;

    let mut entries = Vec::new();
    while let Some(entry) = read_dir
        .next_entry()
        .await
        .map_err(|e| format!("failed reading entry in {}: {}", canonical.display(), e))?
    {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() || name.chars().any(char::is_control) {
            continue;
        }
        let low = name.to_ascii_lowercase();
        if SENSITIVE_DIR_NAMES.contains(&low.as_str()) {
            continue;
        }
        let Ok(ft) = entry.file_type().await else {
            continue;
        };
        let is_symlink = ft.is_symlink();
        let is_dir = if is_symlink { false } else { ft.is_dir() };
        let size = if is_dir {
            0
        } else {
            tokio::fs::symlink_metadata(entry.path())
                .await
                .map(|m| m.len())
                .unwrap_or(0)
        };
        entries.push(DirEntryItem {
            name,
            path: entry.path().to_string_lossy().into_owned(),
            is_dir,
            size,
            is_symlink,
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });

    let truncated = entries.len() > MAX_DIR_ENTRIES;
    if truncated {
        entries.truncate(MAX_DIR_ENTRIES);
    }

    Ok(DirEntriesListing {
        current: canonical.to_string_lossy().into_owned(),
        entries,
        truncated,
    })
}

#[tauri::command]
pub async fn list_dir_entries(
    path: String,
    machine: Option<String>,
    state: State<'_, AppState>,
) -> Result<DirEntriesListing, String> {
    list_dir_entries_core(&state.core, path, machine).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    async fn check_listing(core: &HostCore, machine: Option<String>, home: &Path) {
        let root = list_dirs_core(core, None, machine.clone()).await.unwrap();
        assert_eq!(
            Path::new(&root.home).canonicalize().unwrap(),
            home.canonicalize().unwrap()
        );
        assert_eq!(root.current, root.home);
        let names: Vec<_> = root.dirs.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, ["a repo's ($test)", "普通目录"]);
        assert!(root.dirs[0].is_git);
        assert!(!root.dirs[1].is_git);
        let repo = list_dirs_core(core, Some("~/a repo's ($test)".into()), machine.clone())
            .await
            .unwrap();
        assert_eq!(repo.parent.as_deref(), Some(root.home.as_str()));
        assert_eq!(repo.current, root.dirs[0].path);
        assert!(repo.dirs.is_empty());
        for path in [
            "relative",
            "~/../",
            "~/.hidden",
            "~/file",
            "~/missing",
            "bad\npath",
        ] {
            assert!(
                list_dirs_core(core, Some(path.into()), machine.clone())
                    .await
                    .is_err(),
                "{path}"
            );
        }
    }

    fn fixture(home: &Path) {
        fs::create_dir_all(home.join("a repo's ($test)")).unwrap();
        fs::write(home.join("a repo's ($test)/.git"), "gitdir: elsewhere").unwrap();
        fs::create_dir(home.join("普通目录")).unwrap();
        fs::create_dir(home.join(".hidden")).unwrap();
        fs::write(home.join("file"), "").unwrap();
    }

    #[tokio::test]
    async fn lists_local_directories_and_rejects_invalid_inputs() {
        let tmp = tempfile::tempdir().unwrap();
        fixture(tmp.path());
        let env = ResolvedEnv {
            home_dir: tmp.path().to_owned(),
            path: std::env::var("PATH").unwrap(),
            ..Default::default()
        };
        let core = HostCore::new_with_env(env);
        check_listing(&core, None, tmp.path()).await;
        assert!(list_dirs_core(&core, None, Some("-o".into()))
            .await
            .is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn lists_on_selected_hc_machine_with_its_own_home_and_literal_argv() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("remote");
        fixture(&home);
        symlink(home.join(".hidden"), home.join("link")).unwrap();
        let hc = tmp.path().join("hc");
        fs::write(&hc, format!("#!/bin/sh\n[ \"$1 $2 $3 $4 $5 $6\" = 'exec --on dev --timeout 10 --' ] || exit 2\nshift 6\nHOME={} exec \"$@\"\n",
            posix_single_quote(&home.to_string_lossy()))).unwrap();
        fs::set_permissions(&hc, fs::Permissions::from_mode(0o755)).unwrap();
        let env = ResolvedEnv {
            home_dir: tmp.path().to_owned(),
            path: std::env::var("PATH").unwrap(),
            hc_path: Some(hc),
            ..Default::default()
        };
        let core = HostCore::new_with_env(env);
        check_listing(&core, Some("dev".into()), &home).await;
        assert!(
            list_dirs_core(&core, Some("~/link".into()), Some("dev".into()))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn lists_local_workspace_dir_entries_with_root_and_sensitive_guards() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let ledger = home.join(".dudu");
        let repo = home.join("workspace").join("repo-a");
        let outside = home.join("outside-dir");
        fs::create_dir_all(ledger.join("pms")).unwrap();
        fs::create_dir_all(repo.join("src")).unwrap();
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::create_dir_all(repo.join(".github")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(repo.join("README.md"), "# repo-a\n").unwrap();
        fs::write(repo.join("src").join("index.ts"), "export const x = 1;\n").unwrap();
        fs::write(
            ledger.join("pms").join("project-a.json"),
            serde_json::json!({ "repo": repo.to_string_lossy() }).to_string(),
        )
        .unwrap();

        let env = ResolvedEnv {
            home_dir: home.clone(),
            ledger_home: ledger.clone(),
            path: std::env::var("PATH").unwrap(),
            ..Default::default()
        };
        let core = HostCore::new_with_env(env);

        let root_res = list_dir_entries_core(&core, repo.to_string_lossy().into_owned(), None)
            .await
            .unwrap();
        let names: Vec<&str> = root_res.entries.iter().map(|e| e.name.as_str()).collect();
        // Directories first (sorted), then files; `.git` excluded while `.github` kept
        assert_eq!(names, vec![".github", "src", "README.md"]);
        assert!(root_res.entries[0].is_dir);
        assert!(root_res.entries[1].is_dir);
        assert!(!root_res.entries[2].is_dir);
        assert_eq!(root_res.entries[2].size, 9);
        assert!(!root_res.truncated);

        // Nested subdirectory works
        let sub_res = list_dir_entries_core(
            &core,
            repo.join("src").to_string_lossy().into_owned(),
            None,
        )
        .await
        .unwrap();
        assert_eq!(sub_res.entries.len(), 1);
        assert_eq!(sub_res.entries[0].name, "index.ts");

        // Outside allowed project roots -> denied
        assert!(list_dir_entries_core(&core, outside.to_string_lossy().into_owned(), None)
            .await
            .is_err());
        // Sensitive `.git` dir -> denied
        assert!(list_dir_entries_core(
            &core,
            repo.join(".git").to_string_lossy().into_owned(),
            None
        )
        .await
        .is_err());
        // Relative path -> rejected
        assert!(list_dir_entries_core(&core, "relative/path".into(), None)
            .await
            .is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn lists_remote_workspace_dir_entries_over_hc_exec() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let remote_home = tmp.path().join("remote-home");
        let remote_ledger = remote_home.join(".dudu");
        let remote_repo = remote_home.join("work").join("project-a");
        fs::create_dir_all(remote_ledger.join("pms")).unwrap();
        fs::create_dir_all(remote_repo.join("docs")).unwrap();
        fs::create_dir_all(remote_repo.join(".git")).unwrap();
        fs::write(remote_repo.join("Cargo.toml"), "[package]\nname = \"repo-a\"\n").unwrap();
        fs::write(
            remote_ledger.join("pms").join("project-a.json"),
            serde_json::json!({
                "folders": [{ "path": remote_repo.to_string_lossy(), "alias": "repo-a" }]
            })
            .to_string(),
        )
        .unwrap();

        let hc = tmp.path().join("hc");
        fs::write(
            &hc,
            format!(
                "#!/bin/sh\n[ \"$1 $2 $3 $4 $5 $6\" = 'exec --on remote-a --timeout 10 --' ] || exit 2\nshift 6\nHOME={} PM_HOME={} exec \"$@\"\n",
                posix_single_quote(&remote_home.to_string_lossy()),
                posix_single_quote(&remote_ledger.to_string_lossy()),
            ),
        )
        .unwrap();
        fs::set_permissions(&hc, fs::Permissions::from_mode(0o755)).unwrap();

        let env = ResolvedEnv {
            home_dir: tmp.path().to_owned(),
            path: std::env::var("PATH").unwrap(),
            hc_path: Some(hc),
            ..Default::default()
        };
        let core = HostCore::new_with_env(env);

        let res = list_dir_entries_core(
            &core,
            "~/work/project-a".into(),
            Some("remote-a".into()),
        )
        .await
        .unwrap();
        let names: Vec<&str> = res.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["docs", "Cargo.toml"]);
        assert!(res.entries[0].is_dir);
        assert!(!res.entries[1].is_dir);

        // Remote outside allowed root -> denied
        assert!(list_dir_entries_core(&core, "/tmp".into(), Some("remote-a".into()))
            .await
            .is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn lists_remote_entries_prefers_claude_pm_when_dudu_attachments_coexist() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let tmp = tempfile::tempdir().unwrap();
        let remote_home = tmp.path().join("remote-home");
        let claude_ledger = remote_home.join(".claude").join("pm");
        let dudu_dir = remote_home.join(".dudu");
        let remote_repo = remote_home.join("work").join("project-a");
        let outside_dir = remote_home.join("outside-dir");

        fs::create_dir_all(claude_ledger.join("pms")).unwrap();
        fs::create_dir_all(claude_ledger.join("projects").join("project-a").join("docs")).unwrap();
        // Simulate remote attachment upload & quick sandbox creating ~/.dudu without pms/
        fs::create_dir_all(dudu_dir.join("tmp").join("attachments")).unwrap();
        fs::create_dir_all(dudu_dir.join("quick").join("q1").join("work")).unwrap();
        fs::create_dir_all(remote_repo.join("src")).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();
        fs::write(remote_repo.join("README.md"), "# project-a\n").unwrap();
        fs::write(
            claude_ledger.join("projects").join("project-a").join("docs").join("spec.md"),
            "# spec\n",
        )
        .unwrap();
        fs::write(dudu_dir.join("tmp").join("attachments").join("shot.png"), b"png").unwrap();
        fs::write(dudu_dir.join("quick").join("q1").join("work").join("out.txt"), "ok").unwrap();
        fs::write(
            claude_ledger.join("pms").join("project-a.json"),
            serde_json::json!({
                "folders": [{ "path": remote_repo.to_string_lossy(), "alias": "project-a" }]
            })
            .to_string(),
        )
        .unwrap();

        let hc = tmp.path().join("hc");
        fs::write(
            &hc,
            format!(
                "#!/bin/sh\n[ \"$1 $2 $3 $4 $5 $6\" = 'exec --on remote-a --timeout 10 --' ] || exit 2\nshift 6\nunset PM_HOME\nHOME={} exec \"$@\"\n",
                posix_single_quote(&remote_home.to_string_lossy()),
            ),
        )
        .unwrap();
        fs::set_permissions(&hc, fs::Permissions::from_mode(0o755)).unwrap();

        let env = ResolvedEnv {
            home_dir: tmp.path().to_owned(),
            path: std::env::var("PATH").unwrap(),
            hc_path: Some(hc),
            ..Default::default()
        };
        let core = HostCore::new_with_env(env);

        // 1) Registered workspace from ~/.claude/pm/pms/*.json is allowed despite ~/.dudu existing
        let repo_listing = list_dir_entries_core(
            &core,
            "~/work/project-a".into(),
            Some("remote-a".into()),
        )
        .await
        .expect("workspace registered under ~/.claude/pm/pms must be allowed");
        let names: Vec<&str> = repo_listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["src", "README.md"]);

        // 2) Both ~/.claude/pm and ~/.dudu ledger/attachment directories are allowed
        for allowed in [
            "~/.claude/pm/projects/project-a/docs",
            "~/.dudu/tmp/attachments",
            "~/.dudu/quick/q1/work",
        ] {
            assert!(
                list_dir_entries_core(&core, allowed.into(), Some("remote-a".into()))
                    .await
                    .is_ok(),
                "expected allowed directory {allowed} to succeed"
            );
        }

        // 3) Out-of-bounds directories (including ledger roots, pms/, ~/.claude, outside) are rejected
        for denied in [
            "~/outside-dir",
            "~/.claude",
            "~/.claude/pm",
            "~/.claude/pm/pms",
            "~/.dudu",
            "/tmp",
        ] {
            let err = list_dir_entries_core(&core, denied.into(), Some("remote-a".into()))
                .await
                .expect_err(&format!("expected denied directory {denied} to be rejected"));
            assert!(
                err.contains("access denied"),
                "expected access denied for {denied}, got: {err}"
            );
        }

        // 4) Samefile (~/.claude/pm symlink -> ~/.dudu) and stale empty ~/.claude/pm -> falls back to ~/.dudu/pms
        let home_samefile = tmp.path().join("remote-samefile");
        let dudu_samefile = home_samefile.join(".dudu");
        let repo_samefile = home_samefile.join("work").join("project-b");
        fs::create_dir_all(dudu_samefile.join("pms")).unwrap();
        fs::create_dir_all(home_samefile.join(".claude")).unwrap();
        fs::create_dir_all(&repo_samefile).unwrap();
        fs::write(repo_samefile.join("index.md"), "ok").unwrap();
        fs::write(
            dudu_samefile.join("pms").join("project-b.json"),
            serde_json::json!({ "repo": repo_samefile.to_string_lossy() }).to_string(),
        )
        .unwrap();
        symlink(&dudu_samefile, home_samefile.join(".claude").join("pm")).unwrap();

        let hc_samefile = tmp.path().join("hc-samefile");
        fs::write(
            &hc_samefile,
            format!(
                "#!/bin/sh\nshift 6\nunset PM_HOME\nHOME={} exec \"$@\"\n",
                posix_single_quote(&home_samefile.to_string_lossy()),
            ),
        )
        .unwrap();
        fs::set_permissions(&hc_samefile, fs::Permissions::from_mode(0o755)).unwrap();
        let core_samefile = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().to_owned(),
            path: std::env::var("PATH").unwrap(),
            hc_path: Some(hc_samefile),
            ..Default::default()
        });
        let sf_res = list_dir_entries_core(
            &core_samefile,
            "~/work/project-b".into(),
            Some("remote-b".into()),
        )
        .await
        .expect("samefile symlink ~/.claude/pm -> ~/.dudu must read ~/.dudu/pms");
        assert_eq!(sf_res.entries.len(), 1);
        assert_eq!(sf_res.entries[0].name, "index.md");

        // 5) Stale ~/.claude/pm without pms/*.json while ~/.dudu/pms/*.json exists -> selects ~/.dudu
        let home_stale = tmp.path().join("remote-stale");
        let dudu_stale = home_stale.join(".dudu");
        let repo_stale = home_stale.join("work").join("project-c");
        fs::create_dir_all(home_stale.join(".claude").join("pm")).unwrap();
        fs::create_dir_all(dudu_stale.join("pms")).unwrap();
        fs::create_dir_all(&repo_stale).unwrap();
        fs::write(repo_stale.join("notes.md"), "ok").unwrap();
        fs::write(
            dudu_stale.join("pms").join("project-c.json"),
            serde_json::json!({ "repo": repo_stale.to_string_lossy() }).to_string(),
        )
        .unwrap();

        let hc_stale = tmp.path().join("hc-stale");
        fs::write(
            &hc_stale,
            format!(
                "#!/bin/sh\nshift 6\nunset PM_HOME\nHOME={} exec \"$@\"\n",
                posix_single_quote(&home_stale.to_string_lossy()),
            ),
        )
        .unwrap();
        fs::set_permissions(&hc_stale, fs::Permissions::from_mode(0o755)).unwrap();
        let core_stale = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().to_owned(),
            path: std::env::var("PATH").unwrap(),
            hc_path: Some(hc_stale),
            ..Default::default()
        });
        let stale_res = list_dir_entries_core(
            &core_stale,
            "~/work/project-c".into(),
            Some("remote-c".into()),
        )
        .await
        .expect("stale ~/.claude/pm without pms/*.json must fall back to ~/.dudu/pms");
        assert_eq!(stale_res.entries.len(), 1);
        assert_eq!(stale_res.entries[0].name, "notes.md");
    }
}
