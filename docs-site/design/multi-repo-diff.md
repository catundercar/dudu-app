---
title: "Viewing a task's changes across repositories"
editLink: false
---

# Task-level multi-repo change view

::: info Design note (translation)
This is an English translation of a design note from the dudu repository; the Chinese original is on [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/task-multi-repo-diff.md). Status today: **Implemented (except collection from other nodes)**. It records the plan and trade-offs at the time it was written, so parts may differ from how dudu works today. For how to use dudu, follow the other pages. "PM" in the text means the orchestrator.
:::

| No. | Date | Author | Change | Version |
| --- | --- | --- | --- | --- |
| 1 | 2026-12-02 | TBD | First draft: defines task repo ownership, layered diffs, cross-client queries and acceptance | 1.0 |

> **Status: Implemented, except collection across nodes.** The `task-diff/v1` read model, `--repo-entry`, and the multi-repo changes view on desktop, mobile and Herdr shipped on 2026-12-02. Changes cannot be collected yet when a worker runs on another machine or a self-hosted node; that returns `node_collection_unsupported`.

## 1. Opening changes from a task

A task can start from an empty directory and change three repos under a temporary directory. When the user opens "Changes", they should see the three working copies, each one's branch, which files are committed, and which are still only on disk. A text file that was just written should be readable line by line even if `git add` was never run. If the task only wrote files in a plain directory, the UI should list the files that have evidence, with the operation on each. The number of project-linked folders can always be zero.

### Current read path

| Entry point / source location (module-relative path or symbol) | Current behavior | Impact on the user |
| --- | --- | --- |
| Review CLI, `views/status.py · cmd_diff` | `pm.py diff <task>` uses the worktree if it exists, otherwise the task repo. From one `base...branch` it computes a text diffstat, source line count and review size. There is no JSON switch. Dirty files are only reported as a count | Exits if there is no branch. The existing automatic review depends on this measure |
| Viewer CLI, `commands/project.py` → `project/readmodel.py · Projects.change` | `pm.py project change <project> <task>` checks that the task belongs to the project, then takes the first non-empty value of `task.repo → registration.repo → task.worktree`. It checks only that one directory. A missing directory returns `no_repo`, and a failed Git probe can return `not_git`. Only after that does it handle branch, commits and files | If a plain directory matches first, it returns early. With several linked folders, only the selected repo can be seen. Missing branch, deleted branch and similar cases already have their own states |
| Scope and paging of the same read model | The summary already has a commit list and the files in the range. `--commit` shows a commit, and `--file` fetches a patch by line. For a worktree, after a common-dir check it only counts `status --porcelain` entries. Raw output per file is capped at 2 MiB, each line at 2,000 characters, and a page defaults to 400 lines | Committed files can be viewed one by one. Staged, unstaged and untracked files have no matching file list or body. Once the byte cap is hit, paging can only go through the prefix that was already parsed |
| Dispatch and sessions, `workers/service.py`, `workers/sessions.py`, `agents/transcripts.py` | A project already has peer `folders[]`. Dispatch can pick one folder, and other directories can serve as read-only context. A zero-folder in-place dispatch can land in the project state directory or a given cwd. `task_workdirs_for` knows `worktree/in_place/repo`. A bound session has an identity, work turns and tool records. A remote dispatch additionally stores `remote.machine/worktree/base_sha` and the endpoint epoch | Launch location, the location where tools actually wrote, and the Git worktree are three kinds of data. The old viewer did not link them. The human-readable tool summaries in the UI transcript are also not enough to recover the original paths |
| App desktop and mobile, `ChangeDiffView.tsx`, `MobileDiffView.tsx`, `changeDiff.ts` | Both go through `pmProjectQuery('change', …)`: summary first, then drill down by commit or file. There is a compatibility branch for existing unified diff text. Existing cache keys are mostly the commit range and file path | Same-named files in different repos, and the same file in different states within one repo, need different cache keys |
| Rust gateway, `gateway/routes.rs · post_project_query`, `pm_project_query_core` | The Tauri command and the resident daemon's `POST /api/v1/project/query` share one query core. Locally it prefers Python RPC and can fall back to the CLI. With a machine set, it calls the remote CLI through `hc exec --on`, and the remote command timeout is currently 35 seconds. Some paths allow returning non-JSON stdout as a string | There is no separate HTTP Diff route. Changing only Rust or only the review CLI cannot fix the whole chain. Truncated JSON from the new protocol must not fall into the text compatibility branch |
| Herdr desktop extension, `projectChangeArgv`, `readThreadChangeSummary`, `readThreadChangeDiff`, `change_view.js` | It builds its own `project change` arguments and queries through `runProject`. It already has three-level views (commit, file, patch) and paging | Changing only the app frontend would miss this entry point. Share the protocol samples, and let each client keep its own renderer |

The read model, review statistics, dispatch, session binding and transcript modules in the primary source copy and in the shared package mirror have been checked file by file. The above describes existing interfaces. The fields, switches, capacities and latencies below are the specification proposed for implementation.

## 2. Where repos come from, and who owns the changes

Two independent judgments answer "what did the task change". **Repo discovery** decides in which worktrees to look at Git. **File ownership** decides which hits may be listed under the task's changes. Being able to read a project directory, or a worker having run `git status` once, is not enough to attribute already-dirty files to the task.

```mermaid
flowchart LR
    A["Task ledger · explicit registration"] --> D["Task's node · merged candidates"]
    B["Dispatch record · folders and worktrees"] --> D
    C["Bound session · successful tool events"] --> D
    D --> E["Execution node · verify authorized root and working copy"]
    E --> F["Git · commits, index, working tree"]
    E --> G["Plain directory · touched-file list"]
    F --> H["Task read model · pinned-version manifest"]
    G --> H
    H --> I["CLI, Tauri, resident gateway, host extension"]
    I --> J["Repo summary → file list → single-file preview"]
```

### Three source layers and their priority

| Priority | Source and when it fires | Usage rule |
| --- | --- | --- |
| 1 Explicit registration | At dispatch, register the repos planned for use. When a worker reports, it can repeatedly attach the actual repos, files or verified commits, and `pm.py update` can also add them later. For compatibility with old records, the existing single-repo fields are combined into one candidate with a source mark | Verified explicit aliases, worktrees and baselines come first. A registered repo only confirms the task involves it. In a shared directory, confirmed files must still be told apart from the other changes |
| 2 Run and project records | First take this turn's endpoint, the actual launch cwd, `in_place`, worktree and the managed scratchpad. Then take all linked folders. Probe each seed itself in order. A plain parent directory is enumerated for subdirectories, within limits, only inside the **task-exclusive scratchpad** | Project folders are peer candidates. Read-only linked folders, read-only reference repos and folders without task evidence do not count as changes. The project state directory is used only to locate dispatch information. Enumerating the ledger, sessions or credentials inside it is forbidden |
| 3 What the session actually touched | Incrementally consume only the raw structured tool calls and their successful results that are bound to this task, worker turn and node. Extract the files written, edited or patched, and the working directories where Git was actually run (including `-C`) | A successful write forms path evidence. A successful Git query forms only a repo lead. A commit event with a verifiable commit object provides commit evidence. Free text, suggested code blocks, arbitrary paths in tool output and failed calls cannot trigger a file read |

Higher priorities add identity and baseline. Lower priorities can still discover new worktrees. Every candidate must pass the same authorization check. When an explicit record has become invalid, keep the reason it is invalid and do not substitute a directory with the same name. Automatically discovered candidates are not written to the ledger until a summary succeeds. Verified registrations are merged at write points such as dispatch, report and task end. An ordinary Diff query only updates a dedicated cache. The old single-repo fields are probed separately, so one plain directory cannot hide a valid worktree in the same task record.

**Path resolution.** Resolve relative paths with the event's own execution node and cwd. A Git call is trusted only if its arguments and working directory can be resolved without ambiguity. With variables, pipes or nested commands, prefer the actual cwd or path supplied by the executor, and skip the call if it cannot be reconstructed. Only data is parsed, and commands are never replayed. Tool calls and successful results are paired by call ID. When a result crosses transcript pages, a bounded set of pending IDs is kept. Deduplicate by session turn and by event ID or byte cursor. When the session changes, close the old range and read only along verified historical bindings. If an old task left only a natural-language description, show "No tool records; you can register a working directory".

**Normalization and dedup.** A file starts from its parent directory, and a deleted file starts from the nearest existing authorized parent directory. The upward search has a limited top boundary. Worktrees are verified with Git's `rev-parse --show-toplevel`, `--absolute-git-dir` and `--git-common-dir`, and a `.git` file is supported. If authorization covers only a subdirectory inside a repo, only that subtree is queried, and the Git metadata is verified separately. If reads cannot be restricted, only the touched list is kept. Dedup by execution node, normalized worktree root and gitdir. A shared common-dir is used only to identify the object store. Two linked worktrees show separate working areas even if they share objects. Multiple aliases of the same worktree merge. For submodules and nested repos, take the nearest root, and list the parent repo's gitlink separately as a pointer change. Submodule contents are not read recursively. The same path on different nodes is never merged.

**Authorized roots.** A candidate must fall inside a project folder authorized on the node, a dedicated worktree registered at dispatch, or a task or session scratchpad whose ownership the executor has verified. When a historical scratchpad spans turns, check it against the original task binding. A standalone repo outside the authorized roots is registered separately, with its authorization scope, by a user with project management rights or by the orchestrator. A worker's path report cannot by itself grant new permissions. Public temp directories, the user's home directory and the disk root can never be the starting point of an automatic traversal.

### Task ledger and ownership

Add an optional array to the existing task JSON. The old `repo/worktree/base/branch/commit` fields keep serving the old flows. The following is a **node-side private** record. Cross-client responses carry only opaque identifiers, aliases and relative paths.

```json
{
  "project_slug": "project-a",
  "id": "task-a",
  "repos": [{
    "repo_id": "r_a",
    "node": "remote-a",
    "epoch": 1,
    "root": "/tmp/work-a/repo-a",
    "alias": "repo-a",
    "base_ref": "base-a",
    "base_oid": "1111111111111111111111111111111111111111",
    "branch": "branch-a",
    "head": "2222222222222222222222222222222222222222",
    "source": "dispatch",
    "ownership": "exclusive"
  }]
}
```

- `root` is the actual working copy. `repo_id` is assigned by the service and is stable within one task. Replacing the path, or re-dispatching to another copy, creates a new identity. `base_ref` is a readable label, and `base_oid` is the starting point. Once pinned successfully, it cannot be overwritten by an automatic refresh. `branch/head` can be empty. What gets refreshed is the HEAD of this turn's actual worktree. Object types, the branch/commit relationship and repo identity are all verified. A rewritten or switched branch needs a separate comparison range.
- We propose adding a repeatable `dispatch/update --repo-entry <JSON>`, to avoid reusing the existing project-locating argument `--repo`. A trusted dispatcher or report receiver merges inside `Ledger.change` by node, worktree and turn, and is idempotent by event ID. An old turn can only backfill its own history. Concurrent updates must not overwrite the whole array. A client cannot set `exclusive`, the authorized root or identity fields. Extra repos found during a single pure read can be shown right away, with no need to run update first.
- At dispatch, record the baseline from the worktree's actual starting point. If an existing branch contains commits from earlier tasks, also store the tip at start time, and use it to bound the task's range. A worktree that is exclusive, newly created and initially clean can claim the commits and dirty files made in it. A reused worktree must first record its initial state and the fingerprints of already-dirty paths. Anything not proven exclusive is treated as shared.
- A shared repo by default shows only the commits verified for this task and the files actually written. Files that were already dirty at startup, files written by several tasks at the same path, and repos discovered late that lack a starting point may show the current diff, but are marked "shared working tree as it is now, line ownership unconfirmed". Read-only Git leads go in an "Only detected" group. By default their dirty-file bodies are not fetched and they are not counted in task statistics. Whether a file was written and who wrote each line in it are stated separately. When precise ownership is needed, the executor records content fingerprints and available diffs before and after the actual write. From a repo in "Only detected", the user can choose to "View this repo's current changes", which compares the shared working tree within the read permission already held. The result is always marked with the capture time and unconfirmed ownership.
- The baseline fallback order is: a known start OID, a verifiable explicit comparison base, a verifiable old task branch range. The last two are labeled "registered range" or "old branch range". A missing baseline never guesses `main` or the current HEAD. A single verified commit can still be viewed by commit. If the branch is deleted or the worktree has been reclaimed, a saved OID can be read from the same verified object store. Unreachable objects, a missing worktree and an offline node are reported separately. None of them may be reported as zero changes.

## 3. How the three kinds of diff are computed

For each repo, first get the allowed path scope and the pinned commit objects, then read the Git metadata. Parse `--name-status -z`, `--numstat -z` and `status --porcelain=v1 -z -uall` with NUL-separated fields and correlate them by bytes. This handles spaces, newlines, the two paths of a rename and non-UTF-8 file names correctly. The UI receives only the escaped display name and a `file_id`. Lookups go back through the raw byte key.

| UI category / protocol value | File list and body | Special cases |
| --- | --- | --- |
| Committed `committed` | With a pinned baseline and tip, use `git diff <base_oid>...<head_oid>` to get the files, line counts and a given file's patch from merge-base to tip. Show both ends of the comparison. Drill-down by verified commit in the range is supported, and merge commits follow first-parent semantics | If a shared branch mixes in other commits, by default only attributable commits are listed, and the whole range is clearly marked as a shared comparison. No common ancestor or a missing object returns a reason, and the other categories stay readable |
| Working tree `working` | Enumerate tracked files by the XY columns of porcelain. X uses `diff --cached` (HEAD → index), Y uses `diff` (index → disk). Each file is one row, which can expand into two patches: "staged" and "unstaged" | If a change is staged and then reverted to HEAD, the net diff can be empty while both parts still have content. Before the first commit, use `diff --cached` without an explicit HEAD to compare against the empty tree. A conflict is marked `unmerged`, and only a defined stage or a note is provided. Deletes, renames and permission changes are presented separately |
| New untracked `untracked` | Consume only `??` records, and read regular files through the authorized directory handle. A text file that passes the filters is turned into `add` lines line by line starting from an empty file, with line numbers from 1. Blank lines, CRLF and the missing-final-newline flag are preserved | No index write is needed. An empty file shows "New empty file". Binary, oversize or special-type files get only a reason. Ignored files are not included in enumeration or touched previews |

The same path can appear several times across categories. The file count on a repo card is deduplicated by path within the repo, and one rename counts once by its target path. Each category badge counts separately. The line count is the sum of added and removed lines across the parts shown, labeled "sum across stages", and the two working-tree stages may contain lines that cancel each other out. If an untracked body has not been read, its line count is `null`. Binary files, partial sampling and unconfirmed ownership are never filled in as zero. Show the known total and "some still being counted", and fill in the rest within budget when the repo is opened. Items in a shared working tree awaiting confirmation are counted separately.

For a plain directory, build `touched[]` from verified successful tool events (relative display name, operation, availability, evidence type). Read-only access is marked "read", and a write or delete is marked with its operation. Without a baseline, no made-up patch is provided. A deleted file can still keep its authorized name. The default list is enough. If an item goes beyond authorization, only a hidden-item count is returned. Git-known repos and plain directories can coexist on the same task page.

## 4. Read API and transport contract v1

### Compatibility and routing

| Caller | Request | Response and migration |
| --- | --- | --- |
| Original review script | `pm.py diff task-a` | The original text, exit code and size judgment keep their semantics. Multi-repo viewer statistics do not take part in the old automatic review decision |
| Original viewer | `pm.py project change project-a task-a`, including the existing file, commit and offset arguments | The fields, states and paging semantics of single-repo JSON stay as they were. For a multi-repo task, the old page still shows only the range the original interface can read |
| New CLI | `pm.py diff task-a --json`, with the parameters in the table below as options | The task ID is first resolved to its project, and the same task read model is called. The new contract is entered only when JSON is explicitly chosen, and the default is `view=summary` |
| New viewer and host extension | `pm.py project change project-a task-a --format task-diff-v1`, with the same options | A new client first sends the request with the format argument to the node that owns the task ledger, and validates the result by `schema`. Only when the node explicitly reports it does not recognize the format or argument does it fall back to the original command once. The negotiated result is cached per node and installed version. It shows "This node supports only the original single-repo scope" |
| Native / network bridge | Tauri `pm_project_query` or the resident gateway's `POST /api/v1/project/query`, both passing `{subcommand,args,machine}` | Extend the original route and the Rust argument validation, and share one fixed argument builder. The remote side normalizes only the project and task identifiers and never rewrites repo/file/snapshot/cursor. The new format is parsed as strict JSON, with no guessing from text patches. Access denied, timeout and invalid JSON never trigger a protocol downgrade |

```json
{
  "subcommand": "change",
  "args": ["project-a", "task-a", "--format", "task-diff-v1"],
  "machine": "remote-a"
}
```

`machine` is the node that holds the project ledger. If a worker was dispatched to another node, the ledger node resolves the execution location from the registered `remote/endpoint`, then calls a restricted read-only collection operation, batched per node. The call carries a server-issued read credential limited by task, node, turn, authorized root, operation and validity period. The execution node checks it against the context recorded at dispatch time. It does not assume the remote has the full project ledger. The same authenticated read operation is supported for self-hosted endpoints. If an old node does not offer the collection capability, that repo returns `unsupported`. A client cannot submit target file-system paths, arbitrary Git arguments or a host choice for the second hop. A single-node task makes no second hop.

### Requests and responses

Three CLI queries for the same task look like this. In practice, every ID comes from the previous response.

```sh
pm.py diff task-a --json
pm.py diff task-a --json --view files --snapshot s_a --repo-id r_c
pm.py diff task-a --json --view patch --snapshot s_a --repo-id r_c --file-id f_c
```

Every successful response carries `schema="task-diff/v1"`, `view`, `project`, `task` and `snapshot`. The following three reads are enough to implement the whole interaction.

| view | Request selector | Returns |
| --- | --- | --- |
| `summary` (default) | No selector on the first call. To continue the plain-directory list, use `--snapshot --cursor`, each with a value | Repo cards, counts per layer, ownership, local errors, and a bounded `touched` page. It returns no patch and no full-repo file names. A zero-folder task uses the same protocol as any other task |
| `files` | `--view files --snapshot <s> --repo-id <r>`. Optional: `--scope committed/working/untracked`, `--commit <oid>`, `--cursor <c>` | The file entries of the given repo and a commit index that can be drilled into. The commit index and the file list are paged independently, and `--list commits` fetches only the commit page. When a single commit is requested, only that commit's files are listed. With no scope given, entries are grouped into the three categories. To view the shared current state on request, also pass `--attribution observed`, limited to authorized repos. This mark travels with the file members and the cache key |
| `patch` | `--view patch --snapshot <s> --repo-id <r> --file-id <f>`, optionally `--cursor <c>`. The line-count `--limit` defaults to 200 on every client and is capped at 400 | One page of one already-enumerated file at one definite stage (or a single commit). The file operation, old name, binary flag and previewability all come from the file entry, and the server checks membership again |

`file_id` binds the repo, the raw path pair, the comparison layer, the XY stage and optionally a commit. The same path has a separate ID for each of two stages, and the UI merges them into one row by the same `path_key`. Each page is sorted by repo, category and raw path bytes in a stable order, and commit pages break ties by topological order and then OID. Unknown extra fields can be ignored. An unknown schema or a missing required field shows a version error.

**Summary sample.** The three repos show one committed change, one working-tree change and one untracked text file. The same page also has a write record under a plain directory.

```json
{
  "schema": "task-diff/v1", "view": "summary", "project": "project-a",
  "task": "task-a", "snapshot": "s_a", "state": "ok",
  "repos": [
    {"repo_id":"r_a","alias":"repo-a","branch":"branch-a","state":"ok","ownership":"exclusive","files":1,"plus":2,"minus":1,"stats_complete":true,"counts":{"committed":1,"working":0,"untracked":0}},
    {"repo_id":"r_b","alias":"repo-b","branch":"branch-b","state":"ok","ownership":"exclusive","files":1,"plus":1,"minus":1,"stats_complete":true,"counts":{"committed":0,"working":1,"untracked":0}},
    {"repo_id":"r_c","alias":"repo-c","branch":null,"state":"ok","ownership":"exclusive","files":1,"plus":null,"minus":0,"stats_complete":false,"counts":{"committed":0,"working":0,"untracked":1}}
  ],
  "touched": [{"path":"work-a/notes.txt","operation":"write","evidence":"tool_success","availability":"metadata_only"}],
  "warnings": [], "next_cursor": null
}
```

**File page within a repo, and the body of a single file.** The caller first picks `r_c`, then opens the file with the returned `f_c`. An empty string means a blank line. `eol` distinguishes LF, CRLF and a missing final newline.

```json
{
  "schema":"task-diff/v1","view":"files","project":"project-a","task":"task-a","snapshot":"s_a",
  "repo_id":"r_c","state":"ok","files":[{
    "path_key":"p_c","path":"src/new.txt","old_path":null,"scope":"untracked","status":"??",
    "attribution":"task","parts":[{"file_id":"f_c","stage":"untracked","preview":"text"}]
  }],"next_cursor":null
}
```

```json
{
  "schema":"task-diff/v1","view":"patch","project":"project-a","task":"task-a","snapshot":"s_a",
  "repo_id":"r_c","file_id":"f_c","state":"ok","stage":"untracked",
  "lines":[{"kind":"add","old_line":null,"new_line":1,"text":"first","eol":"lf"},
           {"kind":"add","old_line":null,"new_line":2,"text":"second","eol":"none"}],
  "next_cursor":null,"truncated":false
}
```

```mermaid
sequenceDiagram
    participant C as Client
    participant L as Ledger node
    participant N as Worktree node
    C->>L: summary (project, task, protocol)
    L->>L: Verify identity, merge registrations and run leads
    L->>N: Verify the candidates on the same node in one batch
    N-->>L: Repo state, manifest version, local errors
    L-->>C: snapshot, repo cards, plain-file list
```

```mermaid
sequenceDiagram
    participant C as Client
    participant L as Ledger node
    participant N as Worktree node
    C->>L: files (snapshot, repo_id)
    L->>N: Read one page of the authorized manifest
    N-->>L: File names, stage, preview capability, cursor
    L-->>C: File list and next page
```

```mermaid
sequenceDiagram
    participant C as Client
    participant L as Ledger node
    participant N as Worktree node
    C->>L: patch (snapshot, repo_id, file_id, cursor)
    L->>N: Verify credential and manifest membership
    alt File matches the manifest version
        N-->>L: A bounded patch page
        L-->>C: Lines, end marker or continuation cursor
    else Working tree has changed
        N-->>L: stale_snapshot
        L-->>C: Prompt to refresh the repo and refetch only the affected files
    end
```

### Consistency, paging and errors

- Each execution node keeps a bounded private short-lived manifest. A snapshot contains the task/turn, the authorization version, the worktree identity, pinned OIDs, the index fingerprint and version marks of the enumerated files. The aggregating node's `snapshot` references each repo's manifest and can include unavailable repos. The CLI is a short-lived process, so a manifest must be reopenable across processes (node-private cache directory, atomic rename, 5-minute TTL), and cursors must not be kept in the memory of a single CLI call.
- For uncommitted data, verify the index and file identity, size, modification time and similar before and after the first read. When a patch is first generated for a file, freeze its bounded bytes and check the fingerprint, and continuation pages read only that version. If something changes during collection, retry once. If it changes again, return `stale_snapshot`. The working tree can change at any time, so the page shows the capture time. A cursor binds identity, authorization version, task, repo, file, snapshot and position. Once authorization is revoked, later reads are rejected. An expired cursor returns `expired`. After refetching the summary, re-locate by repo/path, and never splice results from two generations.
- Each page is limited both by line count and by the **serialized** UTF-8 byte count. An overlong line returns resumable fragments under the same line number (`part_index`, `continued`, and the last fragment carries `eol`). Text previews can be fully reassembled within the allowed file size. When a committed or tracked file's patch reaches the hard per-file cap, deliver the last complete fragment and set `truncated=true, reason=patch_budget`. Normal paging uses a non-empty `next_cursor`. An interrupted transfer or truncated JSON counts as a failure, and the client must not show it as a complete result.
- Task state is `ok/partial/empty/touched_only`. `empty` is returned only when all relevant queries succeeded and there really are no changes. A known repo timing out, no Git, a missing baseline, a reclaimed worktree, an exhausted budget and similar go into `warnings[]`, with `code/repo_id/scope/retryable`, and a partial success returns `partial`. When there are known plain files and truly no repo, return `touched_only`. If even the evidence is missing, return `partial + no_evidence`. One repo's failure must not swallow the results of the others.
- Invalid arguments, missing authorization and an invalidated snapshot use a separate error object `{schema,error:{code,retryable}}`. In the new mode the CLI outputs parseable JSON and returns non-zero, and Rust keeps the structured error before interpreting the exit code. HTTP maps to 400, 401/403, 404, 409 (stale) or 410 (expired), and Tauri keeps the same error codes. Local timeouts go inside the success envelope. Guessing a repo or file ID across tasks always returns the same not-visible result and never reveals whether a path exists.
- Before a task completes, reports back, or has its worktree reclaimed, save on the original node the last verified summary, file manifest, pinned OIDs and capture time. For a reclaimable directory, save the patches of authorized working-tree and untracked small text files that passed the filters, with a task-level cap of 8 MiB, chosen by task ownership and sorted stably by file name. Keep working-tree and untracked files first, then the commit patches that would disappear with a temporary object store. Anything over the cap keeps only a reason. The historical manifest is kept as long as the task. We suggest keeping bodies for 7 days by default. After that, verifiable Git objects can still be re-read. Revoking permission clears the matching cache, and deleting the task clears all of it. If capture before reclaim fails, leave `capture_incomplete` and do not break the existing task lifecycle. A history page notes "Last captured". If an old task has no snapshot and its path is gone, it degrades honestly.

## 5. Desktop, mobile and host extension

The default view is "All repos". For example, the repo selector bar can show `All repos (3)  ·  repo-a  ·  repo-b  ·  repo-c`. Below the selector bar, each repo is one group with a collapsible title. The group header shows the alias, the branch (a short OID when detached, "No commits yet" when there is no first commit), the deduplicated file count, the known +/− lines and three category count badges. A single repo uses the same read API too, and the repo selector bar can be left out. Every number can be traced back to its files or to the reason it is unavailable.

| Scenario | User action and result |
| --- | --- |
| Desktop / wide screen | Opening first shows the repo cards. Picking a repo only filters to that repo, and files are fetched only when a group is expanded. Files are grouped as committed, working tree and untracked, and the existing commit list is kept. Clicking a file or one of its stages opens a patch with line numbers in the existing detail area. "All repos" keeps each repo's collapse state and scroll position |
| Mobile / narrow screen | A compact, horizontally swipeable repo selector bar on top. When a name is long, an accessible selection list shows the full name. Tapping a repo group opens its file list, and tapping a file opens a single-file page. No body is prefetched on the first screen. Going back restores the file, repo and filter state in turn. When disconnected, it keeps the last capture time and the content that is available |
| Herdr desktop extension | It keeps the original "Changes" entry, list rendering and layer-by-layer Esc return. It adds repo groups and the same three filters above the commit level. A local failure keeps the entry and the repos that succeeded, and each failure can be retried alone. No new interaction is needed in the terminal UI |
| New text file | The file row is marked "New, untracked" and shows the full added content, line numbers from 1 and the final-line state. Long text keeps loading, with no need to stage first. Binary, oversize, restricted and empty files each get different wording. A clickable blank patch must never appear |
| Zero repos / partly unavailable | With touched records, show "This task operated on the following files in a plain directory", listing relative paths, operations and the capture time. If only reads happened, mark "Read only". With no records, show "No bound repo or file record found", with refresh and registration instructions. If a repo is offline or reclaimed, keep its group and the reason, and open the other groups as usual |
| Same-named files / repo-switch races | When file names are the same, keep the repo title and the relative path. The cache key includes ledger node, project, task, snapshot, repo_id, scope/commit, file_id and cursor. On a repo switch or close, cancel the request or drop responses with an old sequence number. A repo switch must not fill the current view with a patch returned for the previous repo |

Status badges also carry text and do not rely on color alone. Desktop supports keyboard focus and expansion, and mobile supports the system back gesture. Chinese and English share one set of status codes. Clicking refresh samples again. After a task event or a reconnect, first invalidate the summary cache, merge repeated notifications in a short window, and refresh only the visible repos. Keep the commit history already read, and the last-captured view after a worktree is reclaimed.

## 6. Security, resource budgets and remote latency

The table below gives the v1 suggested defaults, measured per task or per node. Enforce the limits on the node that owns the worktree. The client and the gateway additionally check request and response sizes. When a limit is hit, return the entries already completed, the explicit gaps and a feasible retry scope.

| Item | Default budget | Behavior at the limit |
| --- | --- | --- |
| Discovery | Per task, 64 seeds and 32 worktrees. Downward only inside the exclusive scratchpad, at most 3 levels and 128 directory entries. Upward at most 32 levels and never past the authorization boundary. Explicit registrations and directly matched tool paths come first, and a deep actual path can be used directly as a seed | Stop expanding. Repos already found can still be expanded, and `discovery_limit` is returned. The user can register a missed worktree precisely |
| Session increment | Per turn per session at most 4 MiB and 2,000 events, and per task at most 8 bound turns. With a cursor, continue reading in order. For a historical task without a cursor, read the most recent window first and mark the covered range | `evidence_partial`. When the user expands the plain-file list, more can be fetched within budget. Logs of other tasks are not searched |
| Repo index | Per repo at most 2,000 paths or 2 MiB of status output, and 100 files per page. Limit Git process run time and output, and put a record into the manifest only after reading the whole NUL record. A scope/path prefix can narrow a retry (generated by the server from the manifest, and no arbitrary root may be passed) | Return `index_limit`, and mark counts as lower bounds. Paging can only walk the records actually scanned. Known exact write paths are queried separately first |
| Content and network | Untracked files only if they are regular, decodable text of ≤256 KiB. First read at most 8 KiB to probe for NUL and encoding, then read with a length limit and verify the whole file. A tracked file's single patch is 8 MiB. Each page's JSON is ≤64 KiB, and a smaller page is used when the transport limit is smaller. The node's temporary cache totals 64 MiB and is evicted least-recently-used first | Binary, oversize and changed-file cases each return a reason. An overlong text line continues in fragments, so JSON encoding cannot blow up the gateway. "Paging" by hard-truncating stdout is not allowed |
| Latency | Summary requests are batched per node, with at most 2 nodes and 2 repos per node in parallel. The first-wait target is 2 seconds, the whole read budget is 8 seconds, and a single Git operation takes at most 2 seconds (or the remaining budget, whichever is smaller). When the snapshot is unchanged, reuse the summary within 5 seconds, and merge identical requests from the same identity | When the budget runs out, return the usable repos and the repos still to be fetched. Expanding a pending repo collects it on demand and returns a new snapshot. The client replaces the affected repos and does not keep the old cursor. Each visible file page makes only one remote request. A slow repo does not hold up fast ones. The new protocol's errors get no unbounded retry |

The first screen first returns the repos that can be identified from registrations or an existing manifest. If some repos are still unfinished before 2 seconds, their cards return `pending`, and they can be completed on demand. The follow-up collection reuses the summary view's `--repo-id <r> --snapshot <s>`. It returns the corresponding repo's new version and a new aggregate snapshot. The server may reuse sampling for repos whose manifest has not changed, but an old response must not overwrite a newer selection. Remote execution uses the existing fixed launcher and argument escaping. The RPC and CLI fallback share one request budget, and the fallback path is tried only when a capability is missing or a process fails to start. Cancellation and timeout both reclaim child processes. Metrics record node connection, Git, transcript, encoding and transfer time separately.

**File and permission checks**

1. On every request, verify the caller, project, task, execution node and epoch. On every file read, verify again the authorization version and the repo/file membership. An old task alias, or a repo re-created at the same path, must not reuse an old credential. Absolute paths, `..`, drive/UNC prefixes, pathspec wildcards and the like must not enter a file read from a cross-client request. Relative paths inside a repo are mapped only by the node-side manifest, and the server uses argv, `--literal-pathspecs` and `--` for Git.
2. Check directory components level by level, using handles anchored at the root directory and an open mode that does not follow links. After opening, check that it is still the same regular file. On Windows, do an equivalent check for reparse points. Reject symlinks that point outside, special files, and untracked files with untrusted multiple hard links. For a normal managed worktree, the gitdir/common-dir must match the worktree registration in the trusted main object store. Verify the allowed scope of Git management directories and object alternates. When this cannot be verified, return only metadata.
3. Git reads use a restricted environment. Turn off optional index locks, interaction, fsmonitor, pager, external diff, textconv and submodule recursion. Also isolate untrusted repo config, clean/process filters, external programs and on-demand network object fetch. A repo that cannot provide this constraint degrades to metadata. Working-tree classification must not be done by writing the index, staging temporarily or changing branches. For a shared repo, query working-tree state only for allowed paths. Only an exclusive repo can be enumerated over the whole tree, and ignored directories are not expanded.
4. Before aggregating, caching or reading bodies, filter out Git-managed files, task credentials, keys, environment config and explicitly configured exclusions. Sensitive names return only an aggregate count. Untracked files respect Git ignore. Plain directories follow the task's read permission and the sensitive-path rules. The summary does not store raw commands or full tool output. The cache is readable only by the service process. Audit logs record only repo ID, category, duration, byte count and reason code. The client renders paths, commit messages and patches as plain text, escapes control characters, and never executes file content.

## 7. Implementation branches and acceptance

In each relevant source repo, the phases are chained on the dedicated integration branch `dev/task-multi-repo-diff`. The shared read model is synced from the authoritative source to the package mirror, and the build carries the same contract samples. Independent clients choose the new format behind a feature flag. Merging to mainline is scheduled together, after the mixed-version and three-client acceptance are done. All of the following is an implementation checklist.

| Phase / suggested working branch | Where the changes land | Delivery gate |
| --- | --- | --- |
| [ ] 1. Fields and ownership, `dev/task-diff-ledger` | Dispatch, update, remote reporting, session event adapters and atomic ledger merging. Record per-turn baseline, exclusive/shared and the actual write paths, and stay compatible with old data that has no `repos` | Two concurrent updates do not lose a repo, a repeated report does not duplicate, and a stale turn does not overwrite the current one. A read-only reference repo is not classified as a task change |
| [ ] 2. Collector, `dev/task-diff-reader` | Source merging, restricted Git reads, plain-directory manifest, snapshots and pre-reclaim capture. Add a shared explicit JSON entry for the two CLIs, with existing calls regression-tested independently | Old single-repo golden samples stay identical. The three kinds of change can be read per repo and per stage. New repos, shared dirty working trees, special files and post-reclaim queries all have explicit results |
| [ ] 3. Gateway and node, `dev/task-diff-transport` | Python package mirror, Rust core, Tauri, daemon routes and restricted remote collection. Unified error mapping, capability negotiation and snapshot cursors | The same sample gets the same semantics over local RPC, standalone CLI, Tauri, HTTP and remote execution. Forced interruption, invalid JSON, different versions and a dropped network can each be told apart |
| [ ] 4. Three-client viewing, `dev/task-diff-viewers` | Desktop and mobile share the selector, cache and paging model, and the host extension reuses fields, translations and contract cases. Wire in repo groups, status badges and the touched list | Switching same-named files does not cross repos. In normal and degraded scenarios, all three clients can go back level by level. Confirmed/unconfirmed and historical/live can be told apart |
| [ ] 5. Integration acceptance, keep using the dedicated integration branch | Mixed-version matrix, real remote latency, end-to-end on desktop, phone and host extension, plus security and resource cases | Turn on the new client defaults after every row passes. On an anomaly, turn off the new read switch to use the old read interface. The added ledger fields are kept, so a rollback does not lose history |

### Requirement tracing and quantified acceptance

| Requirement | Fixture / operation | Pass condition |
| --- | --- | --- |
| R1 Zero-folder cross-repo | The linked directories of `project-a` are empty. One registered repo, one nested repo written by a bound session, and one repo under an exclusive scratchpad each have changes | All three repos appear, and each working copy is listed only once. A plain parent directory does not fail the whole page. Even if not registered, a repo can be discovered through bounded leads |
| R2 Multiple folders and ownership | Two worktrees opened from the same object store, and two independent repos with a same-named file. Also a read-only repo and a shared file that was already dirty before the task started | The two worktrees show different uncommitted lines, and opening a same-named file hits its own content. The read-only repo and unproven lines do not enter the confirmed statistics |
| R3 Git correctness | Main advanced after the fork, staged then reverted, no first commit, detached HEAD, rename, delete, permission change, conflict, submodule, empty text, binary, a path with a newline | The range does not contain commits that exist only on main. The two XY stages each have a patch. The counts of the three file categories, the rename count, unknown statistics and restriction reasons all match the fixture |
| R4 Untracked and large pages | New text within 256 KiB containing an overlong line, CRLF and a missing final newline. Then oversize text, an ignored file and a tracked patch larger than 8 MiB | Every allowed text, reassembled from its pages, is byte-identical to the original file (the v1 body encoding is UTF-8, keeping BOM and line endings). Files outside the boundary give a reason. Ignored files do not appear. Every page is valid JSON and within budget, and truncation can be told apart from the end |
| R5 No Git and history | Write/delete files in a plain directory. Another task has only a natural-language report. Then simulate temporary worktree cleanup, history expiry and a node going offline | See, respectively, the touched list, a no-evidence note, the last captured content or an explicit gap, and an offline notice. An unavailable repo does not affect repos that succeeded. All times and sources are identifiable |
| C1 Old-version compatibility and consistency | Old and new CLI, gateway and client in every pairing. Paging across consecutive CLI processes, while files are modified or replaced or authorization is revoked in between | The old text and old single-repo JSON match the golden samples. The new version never silently falls back to "no changes". Paging has no duplicate or missing lines, an old snapshot that expired or changed is recoverable, and revoked authorization is rejected |
| C2 Read boundary | Simulate out-of-bounds paths, link replacement, another task's ID or transcript, an expired epoch, a scratchpad with no claim relationship, restricted paths, binary and special files | No out-of-directory reads. No cross-task body, sensitive name or raw command is returned. HEAD, refs, the index bytes and working-tree file contents are identical before and after two views |
| Q1 Latency and capacity | 3 repos with 100 small files each, one remote node, a simulated 100 ms RTT, 30 cold and 30 warm runs. Plus one timing-out repo and a directory of ten thousand files | Cold summary P95 ≤2 seconds, warm summary P95 ≤500 ms, first page of a single file P95 ≤1.5 seconds. A cold summary makes at most one batched round trip per node and carries no file body. The timing-out repo returns pending/partial at 2 seconds. It terminates within the hard budget, and peak cache and output stay within the limits in the table |
| Q2 Cross-client interaction | Desktop, phone and host extension each go "All → repo → file" from the same task, switch to a same-named file so that the previous request arrives late, and then go back | All three clients show the same repo, stage and content. An old response does not overwrite the new page. On a weak network, only the selected repo or file is retried, and all patches are not refetched |

During implementation, verify each metric with isolated fixtures. For old tasks that lack a start baseline, tool records, or the content of a reclaimed worktree, data quality is limited to what can actually be proven.
