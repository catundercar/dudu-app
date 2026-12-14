---
title: "Temp sessions: agents without a workspace"
editLink: false
---

# Opening an agent directly with no workspace (No Workspace / Quick Agents): architecture and interaction design

::: info Design note (translation)
This is an English translation of a design note from the dudu repository; the Chinese original is on [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/no-workspace-agent.md). Status today: **Implemented**. It records the plan and trade-offs at the time it was written, so parts may differ from how dudu works today. For how to use dudu, follow the other pages. "PM" in the text means the orchestrator.
:::

> **Related task**: `#413 dudu-agent-no-workspace-cursor-no-repo`  
> **Status**: **Implemented.** The full set of `pm.py quick` commands, closing the terminal automatically after 12 idle hours, and token attribution to `__no_workspace__` were implemented on 2026-11-29. dudu-app calls the entry point "Temp Sessions" (临时会话 in Chinese); the Herdr mod still calls it "No Workspace" (无工作区).  
> **Scope**: `dudu` (Layer 0 `pmlib` + Herdr GPUI mods), the standalone mirror package `pmlib`, `dudu-app` (iOS inbox + Desktop client + `dudu-daemon`)  
> **Companion 2× high-resolution mockup (`3160 × 3980`)**: [`./no-workspace-agent-mock.png`](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/no-workspace-agent-mock.png) (synced to the project Library `docs/`; click the image below to view it full screen)

![dudu agents with no workspace (No Workspace / Quick Agents): 2× high-resolution architecture and interaction mockup](https://raw.githubusercontent.com/catundercar/dudu/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/no-workspace-agent-mock.png)

---

## 0. First-principles insight: why is the "0-folder Project" of `#375` not the same as `No Workspace`?

In [`#375 project-multi-folder-remote.md`](./remote-projects) we already support creating a regular Project linked to `0` folders (such as `project-e` and `project-d`). But in real, frequent use, users pull out their phone or press a shortcut to ask something, the way they use Cursor `No Repo` (for example: *"Find out why Docker overlay2 on the `remote-a` machine is full and clean up unused images"*, *"Write a one-off Python script that computes weekly retention from this CSV"*, *"Compare the throughput of two message queues and draft a prototype for a new product"*). For this, **a 0-folder Project is not the right primitive, either in the product's mental model or in the underlying harness topology**:

| Dimension | Regular Project (including 0-folder Projects) | Agent with no workspace (`No Workspace` / `QuickSession`) |
| :--- | :--- | :--- |
| **Up-front ceremony** | **Project setup ritual**: first name the project, pick a resident orchestrator, get a dedicated 1:1 Herdr Space, write `pms/<slug>.json`, and stay permanently in the sidebar and the inbox main list | **Zero up-front configuration (Zero-Ceremony)**: pick `无工作区` (Temp Sessions; the last machine and model profile are remembered by default) → type and send → you are in a separate conversation right away |
| **Harness execution topology** | **Orchestrated two hops (`User -> PM -> Worker -> PM`)**: the PM session is constrained by `lean_pm` (MCP/browser trimmed by default) and `pm.slow_cmd_guard`. Even a simple question goes through the two relay hops `handover -> dispatch -> report`, which doubles the time to first output and the context overhead | **Direct single hop (`User <-> Direct Agent`)**: `1 QuickSession = 1 separate coding agent`. It keeps the full interactive toolchain (Shell / Python / Web / MCP / personal memory `recall`), answers in seconds over one hop, and supports free multi-turn follow-ups |
| **Concurrency and directory boundaries** | The project shares one `conversation.jsonl` and one project memory. With 0 folders, several `--here` threads share `projects/<slug>/` and easily overwrite each other's scripts of the same name | **A separate empty sandbox per session (`~/.dudu/quick/<id>/work/`)**: several No Workspace sessions run fully in parallel, never bleed into each other, and never pollute the user's `$HOME` |
| **Lifecycle and where it ends up** | A long-lived, evolving project asset that keeps a permanent place in the sidebar `PM` list and on the `Projects` board | **Use and leave, with promotion**: 90% are one-off and get archived; the 10% that turn out to have lasting value are promoted with one click via **"Promote to Project / Link Folder"** |

> [!IMPORTANT]
> **Core architectural conclusion**: `No Workspace` is not "a new-project form with one less path to fill in". It is a **lightweight, direct, single-agent session primitive (Direct Ephemeral-to-Promotable Agent Session)** that complements the "multi-role orchestrated Project". It brings start-up friction down to **0** without giving up cross-machine use (`Local` / `ssh:remote-a`), question-card decisions, transcript stream rendering, or unified token accounting.

---

## 1. Audit of the current code and inventory of reusable assets

Before introducing a new concept, we check the existing paths in `pmlib`, `dudu-app` and Herdr `mods` for blockers and for underlying infrastructure that can be reused directly:

| Module and code location | Current implementation and implicit binding assumptions | Impact on `No Workspace` and reuse path |
| :--- | :--- | :--- |
| **iOS inbox and quick bar**<br>`dudu-app/src/components/mobile/MobileHomeView.tsx` | 1. The bottom quick pill renders only when `activeRows.length > 0` (a host with no projects has no entry point);<br>2. The top of the expanded sheet iterates only `activeRows` (regular PMs), and the bottom-left corner hardcodes `activeHost?.name`, so you cannot switch between `Local / ssh:remote-a` or pick a model;<br>3. Sending is hardcoded to `pmExec(['project', 'send', slug, ...])`. | 1. The bottom pill is always present (on a host with `0` projects it points to `无工作区` (Temp Sessions) by default);<br>2. The first pill in the quick bar is pinned to `[ ◌ 无工作区 ]` (Temp Sessions); when it is selected, the bottom-left area becomes a light `[ 机器 ⌄ ]` (machine) + `[ 模型档位 ⌄ ]` (model profile);<br>3. Add a separate `No Workspace` list page and a direct conversation mode. |
| **Agent session transcript reading**<br>[transcripts.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/agents/transcripts.py)<br>[views/project.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/views/project.py) | `Sessions` already fully supports paged `turns()`, `context_tokens()` and structured extraction of `QUESTION_TOOLS` (`AskUserQuestion` / `ask_question` and so on) for **`Claude Code`, `agy` and `Codex`** (`#410` merged `CodexSessions`). But `cmd_project_session` currently requires a `task_id`. | **Reuse the `Sessions` transcript parser 100%**: the `quick` command layer only has to feed the `agent_session` recorded in `session.json` to the same `reader.turns()`. That gives the rich-text stream, collapsed tool pills and question-card rendering for all three engines with no duplicated code. |
| **Terminal delivery and the single-typist lock**<br>[workers/send.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/workers/send.py)<br>`pmlib/messaging/typist.py` | Each `hc` terminal queues typing serially through `Endpoint` + `TypistLease`, and automatically detects `started_turn` and stuck-screen prompts (`classify_stuck_screen`). | **Reuse the `TypistLease` delivery pipeline 100%**: multi-turn follow-ups queue their typing through `worker_endpoint(term)` directly. If the terminal has gone dormant and exited, first start a new terminal with `--resume`, then deliver. |
| **Agent profiles and CLI registration**<br>[agents/base.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/agents/base.py)<br>[agents/profiles.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/agents/profiles.py) | The four runtimes `claude / agy / codex / pi` are built in, plus custom `profiles` in `config.json` (such as `light / standard / hard` and `neon-medium / carbon / opus`). | **Reuse `profiles` and `AGENT_KINDS` directly**: the UI offers `Auto` (reads the target machine's default profile) and switches for common engines and profiles, with no second model table to maintain. |
| **Cross-language state and remote sync**<br>[views/state.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/views/state.py)<br>[state.schema.json](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/contracts/state.schema.json) | `pm-nav` is the single writer of `cache/remote-states.json`, which aggregates the `pm.py state` snapshots of `Local` and every connected `hc` remote machine. `contracts/README.md` allows new optional top-level fields without bumping `contract_version`. | Add an optional field `"quick_sessions": [...]` to `pm.py state` (and update the schema and the redacted golden fixtures with it). Cross-machine state sync for `Local + ssh:remote-a` then works end to end **with no new polling path**. |
| **Token attribution funnel**<br>[views/tokens.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/views/tokens.py) | `_build_project_index` currently scans only the linked directories and `worktree_home` of registered `pms/*.json`. Standalone sessions outside those are not included in `scopes`, so today's global usage is undercounted. | Add `<PM_HOME>/quick` to the scanned `scopes` and register a virtual attribution bucket `slug = "__no_workspace__"` (display name `No Workspace / 无工作区`). The global pulse ledger then adds up exactly and can be drilled into by bucket. |

---

## 2. First-principles comparison of the underlying model: option A vs option B

For the underlying architecture, we start from how the harness works and compare two candidate models strictly:

- **Option A (clearly recommended): a separate first-class `QuickSession` (a direct session with no workspace)**  
  Stored in `<PM_HOME>/quick/<id>/`. Each conversation maps directly to 1 background `hc` agent terminal running in its own sandbox `work/` (no PM middleman, no Herdr Space, nothing mixed into `pms/` and `tasks/`). It supports multi-turn direct chat, automatic `--resume` after idle dormancy, and one-click `Promote to Project`.
- **Option B (alternative for comparison): a built-in implicit 0-folder `General / No Workspace` project**  
  Preset a hidden or pinned `pms/_no_workspace.json` (`folders: []`). Each No Workspace conversation becomes a `Task` thread under it (either relayed through the resident PM, **B1**, or skipping the PM and writing `tasks/nw-*.json` directly, **B2**).

### 2.1 In-depth comparison along eight dimensions

| Dimension | Option A: separate first-class `QuickSession` (recommended) | Option B1: implicit project + resident PM orchestration | Option B2: implicit project + no PM, disguised as a `Task` |
| :--- | :--- | :--- | :--- |
| **1. First-response latency and token cost** | **Best (1 direct hop)**: user input goes straight to the executing agent, with no `handover` or `dispatch` relay overhead, and full MCP/search ability is kept | **Poor (2 relay hops)**: every simple question has to wake the PM to dispatch and then relay the answer. Slow, and burns twice the PM context | **Good (1 hop)**: skips the PM, but needs a fake `brief` to get past the dispatch checks |
| **2. Multi-session concurrency and directory isolation** | **Isolated by design**: each session owns `~/.dudu/quick/<id>/work/`, so 10 concurrent sessions can each write `main.py` with no conflict, and `claude_folder(cwd)` pins the transcript exactly 1:1 | **Topics bleed together + overwrites**: a single `conversation.jsonl` mixes all unrelated topics; with 0 folders, `--here` shares one directory and files step on each other | **Needs patches**: by default a `Task` either needs a Git `worktree` or shares the project root with `--here`, so an extra subdirectory field is still needed |
| **3. Fit with the session state machine** | **Pure conversation states**: `working -> idle / blocked -> archived`. After answering it naturally stops at `idle` and waits for the user's next follow-up; the chat can continue at any time | **Heavy development states**: forced through `in_progress -> review -> done` | **Semantic mismatch (fatal)**: `tasks/*.json` is tightly coupled to `StallWatcher`, the uncommitted `--commit` warning, `review` collapsing and the `merged_today` board. Every one of them needs an `if not no_workspace` special case |
| **4. Cleanliness of the Herdr desktop Spaces** | **No pollution**: the background `hc` terminal carries a `quick=<id>` label and creates no Herdr Space. When you need to see the PTY, `peek` opens a popup on demand | Takes 1 permanent `_no_workspace` Space and a PM tab | Easy to confuse with the regular Task terminal list |
| **5. Offline recovery and idle residency** | **Invisible `--resume`**: after the PTY is reclaimed on idle timeout, the user's next message automatically resumes the session in the original `work/` using `agent_session.id` | The PM stays resident and uses memory; child workers retire by default when they finish, which does not suit a casual follow-up the next day | Reopening a closed `Task` goes through the `reattach/escalate` logic, a heavy interaction |
| **6. Mental model and component complexity** | **Precise subtraction**: conversation stream + a light `Scratch Files` output drawer (no empty shells of `Board / Changes Diff / Library`) | Forced to show the single-stream PM chat box + a multi-thread drawer on the right, which goes against the Cursor `No Repo` intuition | The thread detail has a meaningless three-way `[Conversation \| Log \| Changes]` switch |
| **7. Token accounting and budget visibility** | Goes into its own `__no_workspace__` aggregate bucket. It counts toward today's global pulse without bloating the project ranking. On promotion, the historical `session_id` moves into the new project in place | Everything is mixed under the `_no_workspace` project; when one conversation is promoted, its cost is hard to separate from the shared PM ledger | Same as B1; costs must be split and moved per `Task` |
| **8. Promotion** | **Smooth upgrade**: a single session owns a complete `work/` directory and a clean context, so it can be upgraded in place within 1 second to a separate `Project` (1:1 Space) or attached to an existing directory | Many topics are mixed in the same PM stream and `memory/`, so one exploration cannot be cleanly split out into its own project | The fake `Task` has to be taken apart in reverse and promoted into the `PM` registry |

### 2.2 Architecture topology (option A)

```mermaid
flowchart LR
    subgraph Clients["Unified entry on every client (zero up-front configuration)"]
        IOS_BAR["iOS inbox quick bar\n[◌ Temp Sessions] + [Machine ⌄] + [Profile ⌄]"]
        IOS_PAGE["iOS standalone No Workspace page\nSession list + Composer always at the bottom"]
        DESK_NAV["Desktop / Herdr left sidebar\n◌ Quick Agents (+ ⌘⇧N)"]
    end

    subgraph Harness["Layer 0: pmlib QuickSessions service (Local or hc exec --on remote-a)"]
        QS_SVC["pm.py quick\nstart | send | ls | session | stop | archive | delete | promote"]
        SANDBOX["Separate empty sandbox\n~/.dudu/quick/<id>/\n├── session.json\n├── prompts.jsonl\n├── attachments/\n└── work/  (cwd)"]
        TYPIST["messaging.typist\nSingle-typist lock + automatic --resume when offline"]
        SESSIONS["agents/transcripts.py\nUnified Turns + question cards for Claude / agy / Codex"]
        TOKENS["views/tokens.py\nSeparate __no_workspace__ attribution bucket"]
    end

    subgraph Runtime["herdr-core execution layer (no Space pollution)"]
        HC_TERM["Background direct agent terminal hc:tXX\nlabels: quick=<id>, dudu.role=quick\n(keeps MCP / Web / Shell / personal memory)"]
    end

    subgraph Promote["One-click promotion loop"]
        PROJ["Regular Project (pms/<slug>.json)\n1:1 Herdr Space + PM takes over the sandbox outputs and a context summary"]
    end

    IOS_BAR --> QS_SVC
    IOS_PAGE --> QS_SVC
    DESK_NAV --> QS_SVC
    QS_SVC --> SANDBOX
    QS_SVC --> TYPIST --> HC_TERM
    HC_TERM -.->|writes native transcript| SESSIONS
    SESSIONS --> TOKENS
    QS_SVC -.->|quick promote| PROJ
```

---

## 3. Detailed end-to-end design of the harness layer (based on recommended option A)

### 3.1 On-disk directory layout and cross-language contract

#### 1) Sandbox directory layout (`<PM_HOME>/quick/<id>/`)

`Home` (`pmlib/home.py`) gets a new `home.quick` (`~/.dudu/quick`) and `QuickSessionFiles(home.quick / qid)`:

```text
~/.dudu/
└── quick/
    └── q-20261129-8f3k/
        ├── session.json        # the session's single authoritative state (Layer 0 atomic write + lock)
        ├── prompts.jsonl       # record of what the user sent (msg_id dedup for idempotency, optimistic rendering, pi fallback)
        ├── settings.json       # lightweight Claude/Codex sandbox permission config, generated on demand
        ├── attachments/        # screenshots and attachments uploaded with messages from mobile/desktop
        └── work/               # the real cwd the agent process starts in (an empty directory at first)
```

**Why must each session use its own empty directory `quick/<id>/work/` as `cwd`?**
1. **Fully protect `$HOME`**: if the agent starts in `~`, the toolchain (file tree scans, `@` indexing, the upward lookup of `CLAUDE.md`, default `rg` searches) sweeps the user's personal directories (Desktop, Documents, keys and config). That is slow and carries privacy and accidental-change risks. A separate empty `work/` directory is a natural, safe isolation boundary.
2. **Parallel sessions with no conflicts**: when two Quick Agents generate `script.py` or `report.md` or pull temporary reference code at the same time, they are fully isolated, and the files the user sees in the `Scratch Files` drawer on the conversation page are 100% this session's clean output.
3. **O(1) deterministic transcript mapping**: Claude Code stores session files in folders keyed by `claude_folder(cwd)`. Owning `work/` means the session's underlying transcript can be pinned 1:1 with no heuristic guessing. Even if the process is killed, the session ID can be found instantly for `--resume`.

#### 2) `session.json` record structure

```json
{
  "id": "q-20261129-8f3k",
  "title": "排查 remote-a 机 Docker overlay2 磁盘占满与日志清理",
  "title_source": "auto",
  "status": "idle",
  "profile": "carbon",
  "kind": "agy",
  "model": "carbon",
  "effort": "high",
  "terminal": "t2",
  "pane": "hc:t2",
  "cwd": "<ledger>/quick/q-20261129-8f3k/work",
  "agent_session": {
    "kind": "agy",
    "id": "00000000-0000-4000-8000-000000000001",
    "path": "<agent-home>/antigravity-cli/brain/00000000-0000-4000-8000-000000000001/.system_generated/logs/transcript.jsonl"
  },
  "prior_sessions": [],
  "turn_count": 3,
  "scratch_files_count": 2,
  "question": null,
  "created_at": "2026-11-29 00:12:04",
  "updated_at": "2026-11-29 00:16:42",
  "last_active_ms": 1795929402000,
  "archived_at": null,
  "promoted_to": null
}
```

#### 3) `pm.py state` contract extension (compatible with `contract_version: 1`)

Following the rules in [`pmlib/contracts/README.md`](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/contracts/README.md), add an **optional array field** `"quick_sessions"` at the top level of `state.schema.json` (it does not break existing consumers, and `contract_version` stays `1`):

- Return every unarchived `QuickSessionEntry` (plus the latest `N=20` archived ones for the collapsed count), merged live by `views/state.py` with:
  - the live state of the `hc` terminal (`working` / `blocked` / `idle`);
  - context usage from `sessions.context_tokens(agent_session)`;
  - the number of non-hidden output files in `work/`, `scratch_files_count` (an O(1) shallow count, capped at 50).
- The `pm.py state` output of a remote machine (such as `remote-a`) is synced to this machine through the existing `remote-states.json`, and `mergeMachineStates` normalizes remote items to `id: "remote-a/q-..."`, `machine: "remote-a"`.

---

### 3.2 Start protocol, tool permissions and invisible resume (Start / Send / Auto-Resume)

#### 1) CLI subcommands (`pm.py quick ...`)

All clients (iOS Gateway, the Tauri desktop app, Herdr GPUI mods) go through the Layer 0 CLI / RPC. Frontends must never write to disk directly:

```bash
# 1. In one step, create the sandbox, start the direct agent and deliver the first message (returns JSON in <150ms; typing runs asynchronously in the background and does not block the UI)
pm.py quick start --text "帮我查下 Docker overlay2 为什么满了" \
  [--profile carbon | --kind agy --model carbon --effort high] \
  [--attachment /path/to/img.png ...] [--msg-id <client_msg_id>] [--json]

# 2. Send a follow-up or a question-card answer to an existing No Workspace session (if the PTY has gone dormant and exited, it is woken in place with --resume automatically)
pm.py quick send <id> --text "把超过 14 天的悬空镜像清掉，保留基础镜像" \
  [--question <ask_key>] [--attachment ...] [--msg-id <client_msg_id>] [--json]

# 3. Read the paged conversation transcript stream (reuses Sessions.turns, merging optimistic messages from prompts.jsonl and the sandbox file list)
pm.py quick session <id> [--before <offset> | --after <offset>] [--limit 120]

# 4. Session management and promotion
pm.py quick rename <id> "Docker 磁盘清理脚本"
pm.py quick stop <id>                                      # interrupt the current turn or close the PTY (the session is kept and can continue any time)
pm.py quick archive <id> | pm.py quick unarchive <id>      # archive (stops an idle PTY automatically; keeps the on-disk record and outputs)
pm.py quick delete <id>                                    # delete the quick/<id>/ directory entirely (irreversible; the UI asks for a second confirmation)
pm.py quick promote <id> --name <project_name> [--folder <path> ...] [--keep-quick]
```

#### 2) Harness bootstrap and permission boundaries of the direct agent

Unlike the resident PM and development workers, a Quick Agent follows a **"full interactive tools + minimal sandbox guardrails"** strategy:
- **No `lean_pm`**: keep the user's configured MCP Servers, Web Search, Python/Bash execution and image reading, for open-ended needs such as research, writing scripts, reading logs and drawing charts.
- **No development Git straitjacket**: do not inject the `commits: 1-3` or `pm.py update --status review` requirements. In each turn the agent just answers naturally, and goes to `idle` when it is done, waiting for the next turn.
- **A light system bootstrap prefix (injected only on the first turn, or attached with `--append-system-prompt`)**:
  1. State that it runs in a separate No Workspace sandbox `~/.dudu/quick/<id>/work` (put generated scripts, temporary data and reports directly in this directory);
  2. Do not change existing code repositories or system-level config on the host unless the user explicitly names the path and agrees;
  3. To look up the user's personal preference memory, it can call `pm.py recall`; when it needs the user to choose, it calls the native question tool directly (`AskUserQuestion` / `ask_question` / `request_user_input`).
- **Background start with no Space**: call `hc spawn` with `--cwd <work_dir>` and the labels `--label quick=<id> --label dudu.role=quick`, and **do not call `app_spaces` to create a Herdr Space**, so the desktop workspace stays 100% clean.

#### 3) Dormancy reclaim and invisible multi-turn `--resume`

- **Automatic reclaim of idle PTYs (keeps zombie processes from piling up)**: during the `supervisor` / `state` patrol, if a `QuickSession` is `idle` and more than the threshold has passed since `last_active_ms` (default `12` hours, configurable as `quick.idle_ttl_hours` in `config.json`), its background `hc` terminal process is ended gracefully and its memory use drops to `0`. The status in `session.json` stays `idle`, ready to continue (`terminal: ""`).
- **Invisible wake on send**: when the user opens an old `No Workspace` conversation hours or days later and sends a message, `pm.py quick send <id>` detects that the terminal is no longer running:
  1. If `agent_session` is recorded and the engine supports native resume (`claude --resume <sid>`, `codex resume <sid>`, `agy --resume <cid>`), it starts the resumed session directly in the original `work/` directory and delivers the new message;
  2. If the engine does not support native resume (such as `pi`), it builds a compact context summary from `prompts.jsonl` and the last result, starts a new process to continue, and moves the old session into `prior_sessions` so the token ledger stays continuous.

---

### 3.3 State transitions and the link to the inbox "awaiting a decision" deck

`QuickSession` keeps only **4 clear lifecycle states**, with none of the development-process noise:

1. **`working` (running)**: set to `working` as soon as the first message is sent or a follow-up is typed into the terminal. It falls back to `idle` automatically when the `Stop` hook fires or the terminal state returns to `idle`.
2. **`blocked` (awaiting a decision)**:
   - Set to `blocked` when the agent calls one of the `QUESTION_TOOLS` (captured by `hooks.py` `hook-pre-tool` and written to `session.json["question"]`, or parsed live by `Sessions.turns()` from a pending `AskUserQuestion` / `ask_question` call at the end of the transcript), or when the terminal is stuck on a permission prompt (`classify_stuck_screen`);
   - **First-level link in the iOS inbox**: a `blocked` No Workspace session automatically surfaces in the **"awaiting a decision" card deck (Triage Deck)** at the top of the inbox. Its top metadata line shows `● ◌ 无工作区 · remote-a` (Temp Sessions · remote-a), and the user can pick an option with one tap right in the inbox, without opening a second-level page!
3. **`idle` (ready / current turn done)**: the agent has answered. At any time it accepts further follow-ups, previews of sandbox outputs, archiving or promotion.
4. **`archived`**: removed from the active list; if a terminal is still alive in the background, it is closed gracefully right away.

---

### 3.4 One-click "upgrade to a regular project / bind a folder" loop (Promote & Bind Folder)

When a casual `No Workspace` exploration grows into real engineering work that needs parallel threads and a long-term `Library` and `Memory`, `pm.py quick promote <id>` offers a lossless upgrade path:

1. **Inputs**: project name `--name` (prefilled with the current session title by default) + optional linked directories `--folder <path>` (`0..N` of them), supporting:
   - **Mode 1 · Move the sandbox output into a new directory and create the project**: for example, after building prototype code in the sandbox, name a new path `<workspace>/new-tool`; `work/*` is moved there automatically, with an optional `git init`, and the Project is created with it as a linked folder;
   - **Mode 2 · Create the project on an existing repository**: link an existing code repository to the new Project;
   - **Mode 3 · Pure 0-folder project**: convert directly into a regular 0-folder Project, and move the documents under `work/` into `~/.dudu/projects/<slug>/docs/`.
2. **Atomic handover**:
   - Call `ManagerSessions.start` to create `pms/<slug>.json` and a dedicated 1:1 Herdr Space;
   - Write the key first and last turns of the original No Workspace conversation and the list of sandbox outputs into `~/.dudu/projects/<slug>/conversation.jsonl` as the first handover summary (`type: "event", subtype: "promoted_from_quick"`), so the newly started PM has the full back story from the start;
   - Register the `agent_session` and `prior_sessions` from `session.json` in the new project's set of historical sessions (`taken-in.json` / `retired_sessions`), mark `"promoted_to": "<slug>"` in the original `session.json`, and archive it automatically.

---

### 3.5 Single token attribution and the no-double-counting guarantee

Extend the attribution index in [`views/tokens.py`](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/views/tokens.py):

1. **Complete the scan scope (`scopes`)**: add `<PM_HOME>/quick` to the default scan roots, and inject the `agy` session IDs recorded in every `quick/*/session.json` into `agy_cids`. This fixes today's undercount of stray sessions.
2. **Virtual aggregate bucket `__no_workspace__`**:
   - Unpromoted No Workspace sessions all belong to `slug = "__no_workspace__"` (`pm_name = "__no_workspace__"`; the display name is `No Workspace` / `无工作区` depending on the language);
   - In the **iOS top-bar pill for today's pulse (`3.4M · $0.80`)** and the **Desktop Board token analytics shelf**, `__no_workspace__` counts toward the global total naturally. In the `By Project` ranking bars it shows as its own row; tap it to see, per `QuickSession` (mapped to rows of the `by_task` view), how many tokens and how much money each casual question cost.
3. **Costs move with promotion seamlessly**: once a `QuickSession` runs `promote` and becomes the regular project `<slug>`, its session ID matches the new project's registered session set in the priority funnel, so past and future spend go to the new project automatically. **Globally, the invariant "1 transcript file belongs to at most 1 owner" holds strictly.**

---

## 4. Cross-client interaction and visual spec

### 4.1 iOS (`dudu-app` Mobile): zero friction across three progressive levels

Comparing the current state on a real device (`IMG_6527`, the quick bar at the bottom of the inbox) with Cursor `No Repo` (`IMG_6528`), we connect the following four core surfaces while keeping dudu's **Calm Monochrome (restrained monochrome subtle surfaces + two themes, `paper` warm white and `graphite` dark)** character:

#### 1) In-place upgrade of the quick bar at the bottom of the inbox (Quick Composer Sheet)
- **Always present when collapsed**: remove the `activeRows.length > 0` gate. Even if the host has no Project yet, the frosted-glass pill at the bottom stays, so a new user can send a message and run an agent in the first second after pairing.
- **Target pill bar at the top when expanded**:
  - **The first item is fixed as `[ ◌ 无工作区 ]` (Temp Sessions)**, followed on its right by a thin `1px` divider, then the active project pills in a row: `[dudu] [project-b · remote-a] [project-c] [project-d · remote-a]`;
  - The pill uses a fine `1.5px` dashed ring icon (standing for "a free sandbox not bound to a physical directory"). The selected state uses the same high-contrast solid pill as the existing design (`var(--m-cta-bg)` / `var(--m-cta-ink)`).
- **Light environment bar at the bottom when expanded (changes shape with the target)**:
  - When a **regular project** (such as `dudu`) is selected: keep today's minimal layout. On the left, the `+` attachment button and the read-only host label `本机` (Local); on the right, `[ ↑ ]` to send;
  - When **`◌ 无工作区`** (Temp Sessions) is selected: the bottom-left area expands into two borderless subtle-surface pills (`height: 30px, borderRadius: 999, background: var(--m-surface-2)`):
    1. **Machine pill**: such as `[ 🖥 本机 ⌄ ]` (Local) or `[ ⇄ ssh:remote-a ⌄ ]` (tap to open a compact single-choice host list: this machine and every `connected` `hc` remote machine; offline machines are grayed out with the reason);
    2. **Model/engine profile pill**: such as `[ ⚡ Auto · Neon ⌄ ]`, `[ A Carbon ⌄ ]`, `[ C Opus ⌄ ]`, `[ X Codex ⌄ ]` (remembers the last choice by default; tap to open a light profile panel);
    - On the right is still the familiar solid round `[ ↑ ]` button. **Pick, type, and it runs, with 0 popups or page jumps along the way.**

#### 2) Fixed No Workspace aggregate entry in the inbox
- Below the inbox filter pills and above the `项目` (Projects) list, add an airy `52px` aggregate entry row (rather than stuffing scattered sessions into the `项目` list and flooding it):
  - Left: the `◌` sandbox icon + a live status dot (bright green if any session is `working`, bright amber if any is `blocked`);
  - Middle: **`无工作区`** (Temp Sessions) + a count badge (such as `3`);
  - Right: a summary of the latest activity (such as `1 运行中 · 刚刚 >`, "1 running · <1m"; with no active session it shows a faded `随手开 Agent >`, "Start a lightweight temp session").
- The filter pill bar stays restrained: the `全部` (All) view shows the awaiting-decision deck, the `无工作区` aggregate row and the `项目` list together; the `远端` (Remote) filter automatically narrows to the count of No Workspace sessions on remote machines (such as `remote-a`).

#### 3) Separate `无工作区 / No Workspace` aggregate page (modeled on `IMG_6528`)
- Slides in when the `无工作区` aggregate row in the inbox is tapped:
  - **Top bar**: `<` on the left goes back to the inbox; on the right, `🔍` to search sessions and `⋯` (archive all idle sessions in one tap); the large title is `无工作区` (Temp Sessions);
  - **Session list**: each separate session, sorted by most recent activity, showing a status dot, the title, the remote machine tag (`remote-a`), an engine badge (`agy · Carbon` / `Claude · Opus` / `Codex`), context usage and relative time (`24k · 3 分钟`, "24k · 3m"); supports native iOS swipe-left `归档` (Archive session) / `删除` (Delete permanently); the empty state is calm white space with a hint;
  - **Floating Composer always at the bottom**: inline in the top-left are `[ ◌ 无工作区 ⌄ ]` (Temp Sessions; can switch to another project at any time) and `[ ⇄ ssh:remote-a ⌄ ]`; bottom-left `[ + ]` + `[ A Carbon ⌄ ]`; bottom-right `[ ↑ ]`. Typing and sending on this page starts a new, separate No Workspace session.

#### 4) Direct agent conversation page (Direct Agent Conversation View)
- Reuses from `MobileConversationView` the edge swipe-right to go back, swipe-to-quote on message bubbles, code block highlighting and the inline **Question Card for one-tap decisions**;
- **Dedicated top bar and light output drawer**:
  - The top bar's main title is the session name (tap to rename); the subtitle shows `◌ 无工作区 · ssh:remote-a · agy Carbon · 24k` (Temp Sessions · ssh:remote-a · agy Carbon · 24k) concisely;
  - In the top-right corner, the project-only multi-thread board button is removed and replaced with a **`[ 📄 2 ]` sandbox output button** (a number appears when `work/` has generated scripts/reports/charts; tap to bring up a half-screen `Scratch Files` preview and export drawer) + a **`[ ⋯ ]` menu** (containing **`转为正式项目…`** (Promote to Project…), **`绑定文件夹…`** (Link Folder & Promote…), `查看实时终端` (Live terminal), `停止轮次` (Stop turn), `归档` (Archive session), `彻底删除` (Delete permanently)).

---

### 4.2 Desktop (`dudu-app` Desktop + Herdr `dudu` Mods): unified presentation

Strictly follows the restrained top bar and left sidebar spec of `#370` (no rounded vertical highlight bar on the left edge, a typical AI-slop pattern; the selected state is always a soft subtle-surface fill):

1. **Left sidebar entry (`Sidebar.tsx` & `mods/pm-nav` + `pm-list`)**:
   - Directly below the top `Projects` nav row and above the `PM` list title, add a compact `32px` nav item **`◌ Quick Agents`** (Chinese `◌ 无工作区`):
     - On the right it shows a running badge by default (such as a green dot + `2`); on hover, a `+` quick-create icon button appears on the right;
     - Supports the global shortcut **`⌘⇧N`** (Windows `Ctrl+Shift+N`): from any page, one press jumps to the `No Workspace` new-session input and focuses it.
2. **Main-stage `No Workspace` workbench and direct conversation view**:
   - **New / overview state**: on top, a centered wide Composer card (with `[ 🖥 Local / remote-a ▾ ]` + `[ ⚡ Auto / Profile ▾ ]` + drag-and-drop attachments); below, a clean list of recent No Workspace sessions (with status filters, collapsed archive and search);
   - **Single-session conversation state**: on the left, the main conversation stream (rendering `Turns` rich text directly, with collapsed tool call rows, the `hc:tXXX` label and inline question cards); the right side of the top bar offers:
     - a one-click `[ 🗂+ Promote to Project… ]` button;
     - `[ 📄 Files (2) ]` to toggle a right-hand split pane for viewing and copying files in the `work/` sandbox;
     - `[ >_ ]` to open a small terminal popup on demand that shows the underlying `hc` live screen (without leaving the current view and without creating a Herdr Space).

---

### 4.3 New bilingual copy spec (`STRINGS.en` / `STRINGS.zh`)

| Key | English (`lang = "en"`) | Chinese (`lang = "zh"`) |
| :--- | :--- | :--- |
| `noWorkspace` | `No Workspace` | `无工作区` |
| `quickAgents` | `Quick Agents` | `无工作区` |
| `quickComposerPlaceholder` | `Ask, inspect a host, or write scripts (no folder needed)…` | `直接提问、排查机器或写脚本（无需绑定目录）…` |
| `quickInboxSubtitle` | `n => n > 0 ? \`${n} running\` : 'Start an agent anywhere'` | `n => n > 0 ? \`${n} 运行中\` : '随手开独立 Agent'` |
| `quickEmptyTitle` | `No Quick Agents Yet` | `暂无无工作区会话` |
| `quickEmptyHint` | `Pick a machine and model below, then type to start an isolated agent.` | `选好机器与模型，在下方直接输入即可启动独立沙箱 Agent。` |
| `autoProfile` | `m => \`Auto (${m})\`` | `m => \`自动 (${m})\`` |
| `scratchFiles` | `n => \`Scratch files (${n})\`` | `n => \`沙箱文件 (${n})\`` |
| `promoteToProject` | `Promote to Project…` | `转为正式项目…` |
| `bindExistingFolder` | `Link Folder & Promote…` | `关联文件夹并立项…` |
| `deleteQuickConfirm` | `Delete this session and all files in its scratch folder?` | `确定彻底删除该会话及其沙箱目录内的全部文件？` |

---

## 5. Decisions awaiting the user (for confirmation)

Before implementation starts, please decide the following **3 key architecture and interaction trade-offs** (in each, the first option is the first-principles recommendation):

### D1 · Underlying domain model and execution topology
- **[Recommended] Option A: a separate first-class `QuickSession` (stored in `~/.dudu/quick/<id>/`, a direct single agent with no PM relay)**
  - Each No Workspace conversation owns an empty sandbox `work/` and talks directly to a coding agent (full MCP/search/script ability, a single low-latency hop). It supports invisible `--resume` after idle dormancy, does not pollute `Projects` or Herdr `Spaces`, and can be promoted with one click via `Promote to Project` when needed.
- **Alternative option B: a built-in implicit 0-folder `General / No Workspace` project, with each conversation as a thread under it**
  - Reuses the existing `pms/` + `tasks/` tables, but needs many special-case branches to skip the PM or to exempt the `Task` development state machine (`review` / `commit` / `StallWatcher`), and many topics in one project easily bleed into each other.

### D2 · Lifecycle and cleanup policy of the sandbox directory (`work/`)
- **[Recommended] Option A: processes go dormant automatically when idle (the background PTY is reclaimed after 12h), archiving keeps the files, and the on-disk sandbox is deleted only by a manual "Delete permanently"**
  - After more than 12 hours idle in the background, the terminal exits automatically to free memory (the next message resumes it with `--resume`), but the scripts, CSVs and charts produced in `work/` on disk are kept long-term by default, so the user's temporary results are never deleted by mistake.
- **Alternative option B: automatically clean up the `work/` sandbox files 30 days after archiving (keeping only the conversation transcript)**
  - Saves more disk space, but a user who comes back for a script or exported data casually generated a month ago may find it already reclaimed.

### D3 · Form of the left sidebar entry on desktop (`dudu-app` & Herdr `dudu` layout)
- **[Recommended] Option A: a fixed single-line compact entry `◌ Quick Agents / 无工作区` directly below `Projects` in the left sidebar (the list of sessions is not expanded by default; click it to view in the main stage on the right, or click `+` / press `⌘⇧N` to start one quickly)**
  - Takes only a fixed `32px` height (with a running count badge on the right), strictly follows the minimal, restrained left-sidebar principle of `#370`, and does not squeeze the core `PM` project list below it.
- **Alternative option B: under `Quick Agents` in the left sidebar, expand the 3 most recently active No Workspace sessions inline by default**
  - Saves one click when switching to a single session, but takes vertical space in the sidebar and adds a second list that competes visually with the `PM` list.

---

## 6. Suggested implementation slices after the decisions (Implementation Slices)

Once the user confirms D1–D3, the work can be split into 4 engineering slices with clear boundaries that can proceed in parallel:

1. **Slice 1 · Layer 0 `QuickSessions` core service, contract and token attribution (`dudu` repo `pmlib` + mirror sync)**:
   - Land `home.quick`, `QuickSessions` (`start / send / session / stop / archive / delete / promote`), question-card capture in `hooks.py`, idle PTY reclaim and the `--resume` wake;
   - Extend `state.schema.json` (optional `quick_sessions[]`) and `views/tokens.py` (`__no_workspace__` attribution bucket + no double counting when costs move on promotion), refresh the golden fixtures and sync the `pmlib` repo.
2. **Slice 2 · End-to-end No Workspace experience on iOS (`dudu-app` Mobile)**:
   - Upgrade the bottom quick bar of `MobileHomeView` (always present + first item `◌ 无工作区` (Temp Sessions) + light machine/model pickers) and add the inbox `无工作区` aggregate entry + the link to the awaiting-decision deck;
   - Add a separate `MobileQuickSessionsView` (list + Composer always at the bottom) and the direct conversation mode (with the `Scratch Files` drawer and one-tap `转为正式项目` (Promote to Project)).
3. **Slice 3 · `dudu-app` desktop entry and workbench (`dudu-app` Desktop)**:
   - Add the `Quick Agents` entry and the `⌘⇧N` shortcut to the left sidebar `Sidebar.tsx`, and land the main-stage `No Workspace` Composer, the session conversation stream and the `Scratch Files` split pane.
4. **Slice 4 · Align the Herdr desktop Mods (`mods/pm-nav` + `pm-list` + `pm-project`)**:
   - Sync the left sidebar `Quick Agents` entry, the main-stage direct session view and the `>_` small terminal popup, and pass the `tests/run_checks.py` and `render_check` gates.
