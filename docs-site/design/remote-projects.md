---
title: "Projects on remote machines, with several folders"
editLink: false
---

# Project model and interaction upgrade: Remote machine creation, one-to-one Space, and equal multi-folder linking

::: info Design note (translation)
This is an English translation of a design note from the dudu repository; the Chinese original is on [GitHub](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/docs/design/project-multi-folder-remote.md). It records the plan and trade-offs at the time it was written, so parts may differ from how dudu works today. For how to use dudu, follow the other pages. "PM" in the text means the orchestrator.
:::

> **Related task**: `#375 dudu-project-remote-machine-space`  
> **Status**: **Final (Final Approved Spec)**. The user confirmed that D1–D4 are all locked to option A. The user also decided the final design for "equal linked folders (no Primary concept, 0/1/N folders)", "Library fully decoupled from code repos", and "upgrade all folder icons to the 1.5px Linear/Lucide minimal style". Ready for implementation.

---

## 0. Final overview and record of locked decisions (Locked Decisions)

### 0.1 Three core architecture decisions, final

1. **Remote machine + `agy` created in one flow**:
   - The `New project` dialog gains a `Machine` selector (`Local` / a connected `hc` remote machine such as `remote-a`). If a remote Space is currently focused, that machine is preselected. If there are no remote machines, the row is hidden.
   - On a remote machine, the dialog supports path input, a single probe check (directory exists, is a Git repo, and a one-click `Create folder` when it does not exist), and an inline lightweight remote directory browser popover. It uses a **two-phase idempotent protocol: "remote `pm.py start --no-app-space --json` starts a guarded Seat, and the local client mounts a `machine`-specific Space"**.
   - `Manager` now has `agy` built in (matching the four runtimes `Claude Code / agy / Codex / pi`, following the target machine's `config.json` defaults and availability probing). The desktop `Archive` / `Restore` restriction on remote projects is lifted.
2. **Establish the `1 Project = 1 Dedicated Space` one-to-one relationship**:
   - **Remove the `Where: [ New space | Current space ]` row from the `New project` dialog**. This ends multiple projects sharing one Space and projects being bound to the wrong machine.
   - Persist an explicit `space_id` field in `pms/<slug>.json` (with `space_name` as a fallback for rebuilding). For existing projects, `space_id` is backfilled silently from the `herdr.space` label of the running PM terminal during `state` / `claim` / `rotate`.
3. **Equal multi-folder linking (Workspace Folders, `0 / 1 / N` folders, no Primary concept) + Library fully decoupled**:
   - **Product and UI are fully equal**: Remove every `Primary` / `main directory` badge, the `Make primary` action, and any primary/secondary distinction. A Project can link **0, 1, or many fully equal folders**. Any folder can be added or removed at any time, including unlinking down to 0 folders.
   - **Underlying data is 100% backward compatible**: The project identity `slug` is fixed in `pms/<slug>.json` at creation. The underlying JSON keeps only an optional mirror field `repo = folders[0].path` (`""` when there are 0 folders) for old scripts. The PM terminal starts with `cwd` set to the first linked folder (`~/.dudu/projects/<slug>/` when there are 0 folders). This is fully transparent to the user.
   - **Library fully decoupled**: Library **manages only the project's own ledger documents (`~/.dudu/projects/<slug>/docs/`)**. It no longer scans or aggregates documents inside any linked folder or code repo. Looking up or referencing repo files goes through `@` multi-directory file search.
   - **Folder icons fully refreshed**: Drop the heavy `2px` icon with a sharp folded corner. Use a **Linear / Lucide style `1.5px` thin-stroke SVG with double-arc shoulder lines** everywhere (replacing `mods/pm-dash/folder.svg` and `mods/pm-project/folder.svg`).

### 0.2 All locked design decisions (do not ask again; implement as written)

| ID | Decision topic | Locked decision (Final Decision) |
| :--- | :--- | :--- |
| **D1** | **What happens to the dedicated Space when a project is archived (Archive)** | **Clean-close when idle**: After stopping the PM session, if the dedicated Space holds only the PM tab or an idle default shell with no foreground task, close the Space automatically. If the user opened a process there by hand that has not exited (such as `nvim`, a build, or a separate session), close only the PM tab and keep the Space. On Restore, reuse the original `space_id` if it still exists. If it was closed, rebuild it under the original name. |
| **D2** | **Folder selection UI for a remote machine (such as `remote-a`)** | **Input + Remote Subfolder Picker**: The user can paste a path directly, and it is probed immediately on blur. The directory button on the right opens a list of non-hidden remote subdirectories through `hc exec --on <machine>`. Git repos get a `git` badge. Click to drill down, or press Enter to add. |
| **D3** | **`dispatch` rules and permission boundary with multiple folders** | **Equal folders, auto-pick a single Git repo, explicit `--folder` for multiple Git repos**: The PM session gets confirmation-free read-only access to all linked folders. `dispatch` **auto-selects the repo when the project has only 1 Git repo**. When there are **2 or more Git repos, `--folder <alias>` must be passed explicitly** (never quietly favor the first item in the list). `1 Thread = 1 target repo`. The project's other linked folders are added to the worker's `outside_reads` automatically, for read-only lookup during cross-repo work. |
| **D4** | **How the underlying Space is synced when creating or switching projects** | **Bind `space_id` silently, focus the terminal on demand**: When creating or switching a project, switch to the `pm-project` conversation view instantly. Do not take the underlying `space.select` terminal focus. This removes the bug where `pm-nav` was triggered by mistake and jumped back to the plain terminal page. Switch into the project's bound `space_id` only when the user clicks `>_` in the top bar (open PM terminal) or explicitly switches back to the terminal workspace. |
| **D5** | **Folder role model and count limits** | **Drop the Primary (main repo) concept entirely**: All linked folders are 100% equal in product and UI, with `0 / 1 / many` folders supported. Remove every Primary label and every delete or edit restriction. The underlying data keeps only an optional `repo = folders[0].path` for old scripts. |
| **D6** | **Relationship between Library and linked folders** | **Fully decoupled**: Library manages only the project's own documents in `~/.dudu/projects/<slug>/docs/` (including ledger research reports and archived past decisions). It **does not scan documents inside linked folders or code repos** (and the old single-repo `repo_docs` / `instructions` repo-scan coupling is cleaned up). |
| **D7** | **Folder icon visual spec** | **Use Linear / Lucide style `1.5px` thin rounded-stroke SVG throughout**. When this is implemented, directly replace `mods/pm-dash/folder.svg` and `mods/pm-project/folder.svg`, and add a matching `folder-plus.svg`. |

---

## 1. Audit of current state: single-repo assumptions and the root cause of Space mismatch

| Module and file location | Current implementation and implicit assumptions | Real problems and where to change |
| :--- | :--- | :--- |
| **New dialog and list interaction**<br>[projects.js](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/projects.js#L282-L420)<br>[model.js](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/model.js#L1097-L1108) | 1. `v.form = { repo, name, kind: 'claude', space: 'new' }` has no `machine` or `folders[]`, and requires `Boolean(f.repo)` to submit;<br>2. `chooseFolder()` only calls the local `pickFolder()`;<br>3. `KINDS = ['claude', 'codex', 'pi']` is missing `agy`;<br>4. `Where` shows `New space` and `Current space`;<br>5. `&& local` disables archive and restore for remote projects. | 1. Upgrade to `form = { machine, folders: [], name, kind }`, supporting `0..N` equal folders (a non-empty `name` is enough to create);<br>2. Add the `Machine` selector and remote probe and directory picking;<br>3. Add `agy`, remove the `Where` row, and enable remote archive and restore. |
| **Agent registry and PM launch**<br>[agents/base.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/agents/base.py#L23-L33)<br>[manager/launch.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/manager/launch.py#L484-L586)<br>[manager/service.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/manager/service.py#L359-L601) | 1. `AGENT_KINDS` does not include `agy`;<br>2. `pms/<slug>.json` stores only `space_name`, not `space_id`;<br>3. `start` is bound to a single physical directory `repo` and derives `slug` from it, and a remote host has no local `herdr-app` GUI;<br>4. `restore()` always creates a new Space. | 1. Add `agy` to `AGENT_KINDS`;<br>2. Support starting by `--name` / `--slug` + `0..N` `--folder` flags (with 0 folders, `cwd` transparently falls to `projects/<slug>/`);<br>3. Persist `space_id`, backfill existing projects, close idle Spaces on archive, and reuse them on restore. |
| **Project identity and task ownership**<br>[home.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/home.py#L15-L18)<br>[project/project.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/project/project.py#L240-L357)<br>[project/readmodel.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/project/readmodel.py#L81-L104)<br>[ledger/ledger.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/ledger/ledger.py#L55-L110) | 1. `owner_of(task, pms)` and `store._reg_index()` compare only a single `pm["repo"]`;<br>2. `Ledger.project_tasks()` requires `t["repo"] == repo`;<br>3. `Change.note_on()` uses `raw["repo"]` to look up `projects/<slug>/conversation.jsonl`. | **Key decoupling**: A project's one constant identity is its `slug`. Tasks gain an explicit `project_slug` that pins the conversation stream and task numbering. `task["repo"]` records the target folder the thread actually works on. This removes the risk of multi-repo tasks writing to the wrong conversation stream or becoming `unclaimed`. |
| **Worker dispatch and cross-repo read-only access**<br>[workers/service.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/workers/service.py#L553-L825)<br>[agents/reads.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/agents/reads.py#L63-L135) | 1. `dispatch` accepts only a single `repo` and writes `task["project"]` as the directory name;<br>2. `outside_reads` does not include the project's other linked directories. | 1. Add `--folder <alias|path>`: auto-pick a single Git repo, require it explicitly for multiple Git repos;<br>2. Add all of the project's linked `folders[]` to the confirmation-free `Read` scope of the PM and the workers. |
| **Library and `@` search**<br>[store.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/store.py#L1961-L2532)<br>[pm-project/model.js](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-project/model.js#L8808-L9060) | 1. `Store.library()` is coupled to the code repo's `repo_docs` and `instructions` scans;<br>2. `Store.repo_files()` scans only one Git directory. | 1. **Decouple and slim down Library**: return only the project's own documents under the ledger directory `~/.dudu/projects/<slug>/docs/` (plus ledger research reports and archived history);<br>2. **Upgrade `@` file search**: walk all equal `folders[]` (including a safe scan of non-Git directories), and with multiple directories prefix results with an `<alias>/` namespace. |
| **Token stats and icon assets**<br>[views/tokens.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/views/tokens.py#L161-L571)<br>[pm-dash/folder.svg](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/folder.svg)<br>[pm-project/folder.svg](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-project/folder.svg) | 1. `_build_project_index` indexes only a single `repo`;<br>2. The current `folder.svg` has a stroke width of `1.9–2.0px` and a harsh folded corner. | 1. `tokens.py` includes all `folders[]` and their worktrees, and keeps each file attributed to one place only (global dedup);<br>2. Replace `folder.svg` in both mods with the `1.5px` Linear/Lucide arc-stroke icon. |

---

## 2. Core design A: Create projects on a remote machine + add `agy` to Manager

### 2.1 `New project` dialog flow

1. **`Machine` selector**:
   - Read `hc machine ls --json` and `spaces()` in parallel. List `Local` and the added remote machines (`connected` is selectable; `unreachable` / `needs_login` are greyed out and unselectable, with a hover tooltip giving the recovery command). If no remote machine is configured, hide the `Machine` row automatically.
   - **Context-aware preselection**: If the user's currently active Space belongs to a `connected` remote machine (for example, they are in a Space on `remote-a` and click `+`), `remote-a` is selected by default.
2. **`Folders` (equal optional list, `0..N` items)**:
   - **Local**: Clicking `+ Add folder…` opens the native `pickFolder()` (pasting a path directly also works). Each add creates one equal folder row. If `Name` is still empty, the first folder added prefills `Name` with its directory name. After that, adding or removing folders no longer changes a `Name` that is already filled in.
   - **Remote (such as `remote-a`)**:
     - Clicking `+ Add folder on remote-a…` opens a monospace path input row (supports `~/...` and absolute paths), with a directory browse icon button on the right;
     - **Lightweight remote directory browser popover (Remote Subfolder Picker)**: It lists remote subdirectories through `exec('sh', ['-c', REMOTE_LIST_DIRS_SH, 'sh', prefix], { on: machine, timeout: 4000 })` (marked with a `git · <branch>` badge). Click to drill down, press Enter, or click `Add` to add one to the list;
     - **Single probe check (`<150ms`)**: One call checks the remote `$HOME`, whether `pm.py` is ready, whether each path exists, and whether it is a Git repo. If a path does not exist yet, the row offers a one-click **`[Create folder]`** that runs `mkdir -p`.
   - **Create with zero folders**: Even when `Folders` is empty (`0` items), the submit button is ready as soon as `Name` is filled in (such as `project-e`).
3. **`Manager` four engines (including `agy`)**:
   - Built-in `KINDS = ['claude', 'agy', 'codex', 'pi']`. `AGENT_KINDS` in `pmlib/agents/base.py` gets the built-in entry:
     ```python
     "agy": {"argv": ["agy"], "model": ["--model", "{}"], "effort": [], "prompt_arg": False}
     ```
     (A user's custom `agents.agy` in `config.json`, such as `["agy", "--dangerously-skip-permissions"]`, still overrides the built-in default.)
   - The default selection is the `pm.kind` set in the target machine's `config.json` (or the `kind` matching `pm.profile`, defaulting to `claude`). `knownAgents({ on: machine || null })` greys out CLIs not installed on the target machine.

### 2.2 Two-phase remote creation and the archive/restore loop

1. **Phase 1 (start the PM Seat on the target machine and write the registry)**:
   - Run this on the target machine, locally or through `exec(...remotePmArgv(['start', '--name', name, ...folderFlags, '--kind', kind, '--no-app-space', '--json']), { on: machine, timeout: 120000 })`:
     - Determine the project's unique `slug` (for a new project, `slugify(name)`) and make sure `~/.dudu/projects/<slug>/` exists;
     - The PM Seat's working directory `cwd` is `folders[0].path` if `folders` is non-empty, or `~/.dudu/projects/<slug>/` if `folders` is empty (transparent to the user);
     - Start the `pm.py seat` terminal `tXX` in the target machine's `herdr-core` (labeled `pm=<slug>`, `pm.seat=1`), write `pms/<slug>.json`, start the `deliver` daemon, and print the JSON: `{"ok": true, "slug": "...", "name": "pm-...", "terminal": "tXX", "cwd": "..."}`.
2. **Phase 2 (the local desktop binds the 1:1 Space and opens the conversation directly)**:
   - The local side receives `terminal` (for a remote one it is joined as `<machine>/<tXX>`), creates or adopts the dedicated Space in the background (`machine`, `name`, `folder: cwd`, `focus: false`), mounts the PM terminal in a `PM-<name>` tab, and writes `space_id` back to `pms/<slug>.json` on the target machine;
   - After refreshing the state cache, it immediately calls `openProject(qualifiedPmName, machine)` to enter the project conversation view.
3. **Remote project Archive / Restore unlocked**:
   - `mods/pm-dash/projects.js` and `mods/pm-list/main.js` drop the `!c.machine` / `!row.machine` restriction. Remote archive and restore both go through `exec(...remotePmArgv(['archive' | 'restore', slug]), { on: machine })`, and also manage the matching local `remote-a/sp...` Space.

---

## 3. Core design B: One-to-one binding between Project and Space

### 3.1 Core invariants

1. **1 Project = 1 Dedicated Space**: Every active Project has one dedicated `space_id` on its own `machine` and never shares it with another active Project. The dialog drops the `Where` row entirely.
2. **Two-way persistent anchoring**: `pms/<slug>.json` stores both `"space_id": "sp..."` and `"space_name": "..."` explicitly.
3. **Conversation and terminal focus decoupled (fixes the bug where switching shows only the terminal and not the conversation)**:
   - When creating or switching a project, only switch `pm-stage` to the `pm-project` conversation view. Do not take the underlying terminal focus;
   - Switch into the project's dedicated Space by `space_id` only when the user clicks `>_` (Open PM terminal) in the top bar. If the user closed that Space by hand earlier, rebuild it in place from `space_name` + `cwd` + `machine` and update `space_id`.

### 3.2 Archive, restore, and self-healing of existing projects

- **Archive (locked as D1 option A)**: End the PM session and pause unfinished tasks. Check the tabs in `space_id`. If only the exited PM tab or an idle default shell with no foreground child process remains, close the Space automatically with `space.close`. If the user has an active process open by hand, close only the PM tab and keep `space_id`.
- **Restore**: If the original `space_id` still exists and is not in use, reuse that Space to start a new PM tab. Otherwise create a new dedicated Space with the same name and update `space_id` (so same-name Spaces are never created twice).
- **Silent backfill for existing projects**: For existing projects that have no `space_id` yet (such as the local `project-a` and `project-b`, and `project-d` on `remote-a`), `pm.py state` / `claim` / `rotate` extract `labels["herdr.space"]` from the live PM terminal and write it atomically to `pms/<slug>.json`.

---

## 4. Core design C: Equal multi-folder linking and the end-to-end contract

### 4.1 Ledger data model (equal `folders[]` + compatible mirror `repo` + task `project_slug`)

#### 1) Project registry `pms/<slug>.json` (supports `0 / 1 / N` equal folders)

```json
{
  "slug": "project-a",
  "name": "pm-project-a",
  "project": "project-a",
  "space_id": "sp-example",
  "space_name": "project-a",
  "agent": "agy",
  "runtime": "hc",
  "terminal": "t1",
  "seat": true,
  "folders": [
    {
      "path": "/workspace/project-a",
      "alias": "project-a",
      "git": true,
      "default_branch": "main"
    },
    {
      "path": "/workspace/project-b",
      "alias": "project-b",
      "git": true,
      "default_branch": "main"
    }
  ],
  "repo": "/workspace/project-a"
}
```

- **Fully equal**: `folders[]` has no `role` or `primary` field. Every item is an equal `{ path, alias, git, default_branch? }`. `alias` defaults to the directory name. When names collide within a project, a parent directory prefix is added to tell them apart, such as `v1-api` / `v2-api`, and the alias can also be edited by hand.
- **Project with 0 folders**: `"folders": []`, `"repo": ""`. The project's ledger, conversation, memory, and Library all live in `~/.dudu/projects/<slug>/` by default, so there is no missing-path problem.
- **100% backward-compatible reader `project_folders(rec)`**:
  - If an existing `pms/<slug>.json` has no `folders` field but has a non-empty `repo`, it is normalized automatically to `[{"path": rec["repo"], "alias": Path(rec["repo"]).name, ...}]`;
  - Every write to `folders[]` also syncs the compatible key `rec["repo"] = folders[0]["path"] if folders else ""`, so old scripts and components that are not upgraded notice nothing.

#### 2) Task record `tasks/<id>.json` (project ownership decoupled from code checkout)

```json
{
  "id": "project-a-fix-pty-resize",
  "number": 376,
  "title": "修复 PTY 窗口尺寸同步竞态",
  "project": "project-a",
  "project_slug": "project-a",
  "repo": "/workspace/project-b",
  "folder_alias": "project-b",
  "branch": "fix/pty-resize",
  "base": "main",
  "worktree": "/workspace/worktrees/project-b/fix-pty-resize",
  "status": "in_progress"
}
```

- **Project-level routing uses `project_slug`**: `Change.note_on()` (writes `projects/<slug>/conversation.jsonl`), `allocate_task_number()` (reads `projects/<slug>/task-seq.json`), `owner_of()`, `Ledger.project_tasks()`, `Delivery`, and `MemoryLayer` all locate the project by `project_slug` first (falling back to matching `folders[].path` for compatibility).
- **Code-tree operations use `task["repo"]`**: `git worktree add`, `pm.py review`, `pm.py land`, and the right-hand `Change` diff view keep operating directly on `task["repo"]` (`/workspace/project-b`). All existing Git logic is reused with no changes.

---

### 4.2 Behavior boundaries across the whole chain (6 stages)

1. **Transparent PM start directory, equal read-only access, and context sync**:
   - **Transparent `cwd`**: The PM process starts in `folders[0].path` (`~/.dudu/projects/<slug>/` when there are 0 folders). Even if `folders[0]` is unlinked later, the running PM session does not need to be interrupted. The next restart or rotation switches to the first remaining directory, or to the project's ledger directory.
   - **Equal confirmation-free read-only access**: `launch.py:lean_pm()` writes all `folders[]` (excluding `wide_folder`) equally into `permissions.allow: ["Read(//path/**)"]` and `blockReadsExemptPaths` of `projects/<slug>/pm-settings.json`.
   - **`handover` and hot-update notice**: `pm.py handover` lists all `Workspace folders (N)` equally (with `alias`, path, and whether it is Git). When folders are added or removed while the PM is running, `pm-settings.json` is rewritten at once and a lightweight `[workspace]` change notice is delivered to the PM.
2. **`pm.py dispatch` equal target resolution**:
   - New `--folder <alias|path>` (compatible with `--repo`):
   - **When `--folder` is not passed**:
     - With `--branch` (branch worktree mode): count the repos in `folders[]` with `git == true`. **Exactly 1 auto-selects that Git repo**. **0 prompts the user to link a Git repo first or use `--here`**. **2 or more is rejected, and all available `--folder <alias>` options are listed** (never quietly default to the first one, which keeps full equality and guards against mistakes);
     - With `--here` (in-place mode): when `len(folders) == 1` that directory is selected automatically. When `len(folders) == 0` it runs in place in `projects/<slug>/`. When `len(folders) >= 2` it requires an explicit `--folder <alias>`.
   - **Cross-repo read-only work**: A worker dispatched to one folder automatically gets read-only `outside_reads` access to the project's other linked `folders[]`. The task brief includes the list of linked directories so the worker can look up interfaces across repos.
   - **Gate check `verify`**: Supports a per-folder `projects/<slug>/verify.<alias>` (single-repo projects stay compatible with the existing `projects/<slug>/verify`).
3. **Library fully decoupled (manages only the project's own documents in `~/.dudu/projects/<slug>/docs/`)**:
   - `Store.library(slug)` is fully decoupled from linked code repos and serves only the project's own accumulated knowledge:
     - `docs`: `~/.dudu/projects/<slug>/docs/**` (the panel supports creating, editing, drag-importing files, and `.history/` version rollback) + the archived history `decisions.md`;
     - `research`: the project's ledger research reports `~/.dudu/projects/<slug>/docs/research/**` (and it still reads old unmigrated reports for compatibility).
   - It no longer scans `repo_docs` or `instructions` in linked folders. The Library of a project with 0, 1, or many folders is always equally clean and fast, and conflicts between ledger drafts and repo documents are gone.
4. **`@` file search aggregates multiple directories equally (`Store.repo_files` & Mention Menu)**:
   - `pm.py project files <slug>` walks all `folders[]` equally:
     - Directories with `git == true` use `git -C <path> ls-files -z`;
     - Directories with `git == false` use the safe tree walk `_scan_tree` (skips hidden directories and build output such as `node_modules`/`dist`/`target`, with a limit of `2,000` files per non-Git directory);
   - `len(folders) == 0` returns an empty list. `len(folders) == 1` keeps unprefixed relative paths (100% compatible with today). `len(folders) >= 2` uses the `<alias>/<rel_path>` namespace throughout and splits the quota evenly across directories within `REPO_FILES_MAX = 20,000`.
   - Typing either `@pty.rs` or `@herdr/pty` in the input box finds a match. The candidate subtitle shows the owning folder `herdr`. Clicking the inline chip opens a read-only code preview, resolved by `alias` through `_locate(root="repo")`.
5. **Token stats with equal attribution and strict global dedup (`views/tokens.py`)**:
   - `_build_project_index` adds all of a project's `folders[].path` and their `worktree_home` to the scan `scopes` and `pinfo["roots"]`;
   - `_attribute_files` uses a deterministic funnel so that **each session file is attributed to at most 1 project globally**:
     1. Explicit PM session registries (`pms/*.json`, `agy-transcript.json`, `taken-in.json`, `pm-turn.json`, `seat.json`) → attributed to that PM;
     2. Explicit task session IDs (`session.id` / `prior_sessions`) → attributed to `task["project_slug"]`;
     3. A verified PM opening, a task's first-sentence hint, or a dedicated worktree → attributed to the matching `project_slug`;
     4. Unregistered ad-hoc sessions fall back to `cwd`: the owner is decided uniquely by `(longest matching root path length, non-archived first, most recently active first, slug lexicographic order)`, so a directory shared by projects is never counted twice.
6. **Add and remove linked folders inside a project (in-place top-bar chip + `Workspace folders` popover + CLI)**:
   - An in-place trigger next to the project name in the top bar (no new button on the right):
     - `0` folders: a faded `[ 🗂+ Add folder… ]`;
     - `1` folder: shows `[ 🗂 <workspace>/dudu ]`;
     - `≥2` folders: shows `[ 🗂 <workspace>/dudu  +1 ▾ ]` (or short aliases side by side).
   - Clicking opens a borderless micro-surface popover **`Workspace folders (N)`**. All directories are listed equally. Each row lets the user edit the `alias` inline or click `×` to unlink (there is no "main directory cannot be removed" restriction; if an active thread is running in that directory, a second inline confirmation is enough to unlink it, and files on disk are never deleted). The bottom has `+ Add folder…`.
   - Equivalent CLI: `pm.py project folders <slug> [add <path> [--alias <a>] | rm <alias|path> [--force] | alias <old> <new>]`.

---

## 5. Folder icon redesign and bilingual copy spec

### 5.1 Linear / Lucide style `1.5px` minimal folder SVG spec

When implementing this, replace [mods/pm-dash/folder.svg](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/folder.svg) and [mods/pm-project/folder.svg](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-project/folder.svg) together. The old icon used `stroke-width="1.9~2.0"` and a sharp `l2 2` corner, which looks rough and heavy at small sizes. Upgrade both to a double-arc transition shoulder line with a fine `1.5px` stroke:

```xml
<!-- mods/pm-dash/folder.svg & mods/pm-project/folder.svg -->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"
     stroke="#000" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
  <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>
</svg>
```

```xml
<!-- mods/pm-dash/folder-plus.svg & mods/pm-project/folder-plus.svg (for the empty state / add-folder button) -->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"
     stroke="#000" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
  <path d="M12 10v6M9 13h6"/>
  <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>
</svg>
```

### 5.2 New and updated bilingual copy table (`STRINGS.en` / `STRINGS.zh`)

| Key | English (`lang = "en"`) | Chinese (`lang = "zh"`) |
| :--- | :--- | :--- |
| `machine` | `Machine` | `机器` |
| `localMachine` | `Local` | `本机` |
| `machineOfflineTip` | `(m, st) => \`${m} is ${st}; connect with hc machine login\`` | `(m, st) => \`${m} 当前 ${st}；请用 hc machine login 连接\`` |
| `folders` | `Folders` | `文件夹` |
| `optionalFoldersHint` | `Optional · link 0 or more folders` | `可选 · 支持关联 0 或多个文件夹` |
| `addFolder` | `Add folder…` | `添加文件夹…` |
| `noFoldersLinked` | `No folders linked yet` | `暂未关联文件夹` |
| `enterRemotePath` | `m => \`Path on ${m}, e.g. /workspace/…\`` | `m => \`${m} 上的路径，如 /workspace/…\`` |
| `browseRemoteTip` | `m => \`Browse folders on ${m}\`` | `m => \`浏览 ${m} 上的文件夹\`` |
| `folderNotFoundRemote` | `m => \`Directory does not exist on ${m}\`` | `m => \`${m} 上不存在该目录\`` |
| `createRemoteFolder` | `Create folder` | `新建此目录` |
| `dedicatedSpaceHint` | `(name, m) => m ? \`Starts PM on ${m} in space “${name}” and opens conversation.\` : \`Starts PM in space “${name}” and opens conversation.\`` | `(name, m) => m ? \`在 ${m} 的专属空间「${name}」启动 PM 并打开对话。\` : \`在专属空间「${name}」启动 PM 并打开对话。\`` |
| `workspaceFolders` | `n => \`Workspace folders (${n})\`` | `n => \`关联文件夹（${n}）\`` |
| `unlinkFolderActiveWarn` | `(alias, n) => \`${n} active threads still run in “${alias}”. Unlink anyway?\`` | `(alias, n) => \`「${alias}」下仍有 ${n} 个进行中线程，确定解除关联？\`` |

---

## 6. Implementation slices and verification matrix

1. **Slice 1 · Equal multi-folder ledger model, Library decoupling, and CLI (backend `pmlib`)**:
   - Register `AGENT_KINDS["agy"]` as built in. `pms/<slug>.json` supports `slug`, `space_id`, equal `folders[]` (`0..N` items), and the compatible mirror `repo`. Add the `pm.py project folders` subcommand;
   - `tasks/<id>.json` gets `project_slug`, and the target checkout repo `repo` / `folder_alias` is decoupled from it. `dispatch --folder <alias>` implements "auto-pick a single Git repo, explicit for multiple Git repos" and cross-repo `outside_reads`;
   - `Store.library` is decoupled and no longer scans code repos (it manages only the project's own documents, research, and archive in `~/.dudu/projects/<slug>/docs/`). `Store.repo_files` and `views/tokens.py` finish multi-directory `<alias>/` aggregation and five-level dedup;
   - **Check**: the related unit tests all pass.
2. **Slice 2 · Space 1:1 lifecycle, the new `New project` dialog, and the full remote loop (`manager` + `pm-dash` + `pm-list`)**:
   - `pm.py start` supports `--no-app-space` / `--json` and starting with `0` folders, lazy backfill of `space_id` for existing projects, auto-closing idle Spaces on archive (D1), and reusing the Space first on restore;
   - Replace `mods/pm-dash/folder.svg` (+ `folder-plus.svg`). Upgrade the `New project` dialog in `projects.js` (the `Machine` selector, remote probe and directory browser, equal `0..N` folders, the four engines with `agy`, no `Where` row). Unlock `Archive` / `Restore` for remote projects;
   - **Check**: `SimHc` remote create/archive/restore unit tests + `pm-dash` unit tests.
3. **Slice 3 · In-place equal `Workspace folders` management popover and the `@` multi-repo experience inside a project (`pm-project`)**:
   - Replace `mods/pm-project/folder.svg` (+ `folder-plus.svg`). Implement the top-bar path micro-chip (with `0 / 1 / N` states) and the equal `Workspace folders` popover for add, remove, and alias edit;
   - Implement the multi-directory subtitle for `@` mentions and the cross-repo `folder_alias` micro-badge on the Threads panel. Per D4, make sure switching projects does not take terminal focus;
   - **Check**: `mods/pm-project/model.test.mjs` + the full `tests/run_checks.py` + `render_check`.
