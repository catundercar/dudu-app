---
title: "Reliable message delivery and turn state"
editLink: false
---

# Fixing the orchestrator "stuck working" problem and message/state desync at the root: architecture design

::: info Design note (translation)
This is an English translation of a design note from the dudu repository; the Chinese original is on [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/pm-turn-and-delivery-reliability.md). Status today: **Implemented; parts later replaced by the next note**. It records the plan and trade-offs at the time it was written, so parts may differ from how dudu works today. For how to use dudu, follow the other pages. "PM" in the text means the orchestrator.
:::

> **Background**: In real use (especially when viewing a project from another machine, for example a `UTC+8` laptop connected to a `UTC-5` workstation, or when different coding agents such as `agy`, `pi`, Codex or Claude Code act as the project orchestrator), users repeatedly hit these problems: the bottom of the project conversation stays on `• • •` (working) and never goes away; sent messages show as double bubbles or never echo; a red error `Delivered to the PM terminal, but it never showed up in the conversation` appears; and leftover background processes block event delivery. Written in November 2026.
> **Status: Implemented (2026-11-23).** The pending-send queue, the v1 turn structure and the 90/300-second stuck detection were later replaced by the v2 turn reducer and message mailboxes from [`pm-stuck-root-fix.md`](./stuck-root-fix). This note starts from first principles. It analyzes the harness layer, multi-agent turn adaptation, the cross-machine time/causality protocol and the frontend state machine, then gives a single-source-of-truth design and a rollout plan. In this note, "orchestrator" corresponds to `pm` in code identifiers, file paths and CLI subcommands.

---

## 0. Core diagnosis and design principles

### 0.1 One sentence that cuts through the symptoms

The pain is not a UI animation or timeout-tuning problem. It is the inevitable result of four architectural misalignments stacked together:

1. **Messages travel a reversed chain: "blind PTY injection first, ledger reconstruction afterwards".** When the user clicks send, the frontend calls `hc send` directly to push characters into the terminal. The message is not recorded in the ledger through `pm.py`, and it carries no causal message ID (`msg_id`). The frontend then relies on text normalization and a local time window to guess, from `conversation.jsonl` and `receipts.json`, whether "the sentence I just sent was written to disk".
2. **Timezone-less local time strings are mixed with UTC milliseconds across machines.** Ledger events record only the host's local time string (`YYYY-MM-DD HH:MM:SS`). The frontend parses it with `new Date(...)` in the viewer's timezone and compares it with `Date.now()` / `receipts.at_ms` (UTC milliseconds). Across timezones (for example `UTC+8` viewing `UTC-5`, 13 hours apart), the comparison is always false or always true. This triggers permanent double bubbles or false "not delivered" reports every time.
3. **"The terminal process tree has background child processes" is treated as "the orchestrator is thinking in this turn".** The underlying `hc` terminal state `working` conflates "a foreground model inference turn" with "background shells / child processes left over after the turn ended". The escape hatch is also hard-coded to the English status string `shells? still running` and to `turns.log`, which only Claude and Codex write.
4. **Multi-agent adapters and the async frontend state machine each patch their own problems, with no single source of truth.** Claude/Codex rely on command hooks (the async `Stop` hook has an ordering race, and the 15-second synchronous hook timeout swallows messages). `agy` relies on a poller that lives inside the deliverer (with a hole where the `claimed` time window blacklists a session, and it goes deaf when the deliverer exits). `pi` has no conversation syncer at all. The frontend adds a module-level cache of unresolved Promises and boolean locks with no timeout.

### 0.2 First principles and architecture boundaries

This design follows the project's existing engineering boundaries. It does not hide the problems behind heavy new infrastructure:

- **Files on disk remain the single source of truth (file-backed).** Keep the existing `<ledger_home>` directory layout. Do not introduce a SQLite primary database, and do not add a standalone daemon that must always run. Cross-machine access keeps working through Herdr's native connection (`exec(..., { on: machine })` and the live terminal stream).
- **Causal identifiers (`msg_id` / `turn_id`) and monotonic counters (`seq` / `offset`) take priority over physical clocks.** Acknowledgement, deduplication, ordering and idempotent resend rely only on causal IDs and monotonic offsets. Every elapsed-time display uses only differences between same-source UTC clocks (`server_now_ms - at_ms`).
- **Any coding agent can serve as orchestrator on equal terms.** Claude Code, Codex, `agy`, `pi` and custom agents in `config.json` plug in through one turn-state contract. Agents without native hooks do not become second-class.
- **Old and new versions stay compatible during the rollout.** The built-in `mods/pm-dash/skill/scripts/pm.py` in the desktop app, the skill copy installed on the host, and `pm.py` on remote machines may differ in version for a short time. Every new protocol field and subcommand has a backward-compatible fallback.
- **Quiet, restrained interaction.** Status is transparent but never takes over the page. Actions are designed icons with hover tooltips, not large text buttons, and nothing loops or shakes.

---

## 1. Root-cause panorama

### 1.1 Full-chain sequence of today's desync and stalls

```mermaid
sequenceDiagram
    participant UI as pm-project frontend<br/>(for example client UTC+8)
    participant HC as herdr-core / PTY<br/>(host UTC-5)
    participant Hook as Hook / AgyWatch<br/>(host UTC-5)
    participant Disk as Ledger files<br/>conversation.jsonl & receipts.json

    UI->>HC: 1. Calls hc send directly (no msg_id, hard-coded 20s timeout)
    Note over UI: pending bubble queued (sentAt = UTC ms)<br/>typingNow = true -> shows "dudu • • •"

    alt Scenario A: Claude/Codex fire hooks normally, but viewed across timezones (UTC+8 viewing UTC-5)
        HC->>Hook: UserPromptSubmit
        Hook->>Disk: Writes receipts.json (at_ms = UTC ms)
        Hook->>Disk: Writes conversation.jsonl (at = "22:30:00", no timezone, UTC-5)
        Disk-->>UI: readLog pulls back events and receipts
        Note over UI: findReceiptMatch hits via at_ms -> bubble.received = true<br/>but settlePending parses eventTime("22:30:00") as UTC+8,<br/>13 hours earlier than receiptAt -> it can never settle!<br/>Result: the real message and the pending bubble coexist forever (double bubble)
    else Scenario B: UserPromptSubmit runs git_state / record_taken_in past 15s and is killed
        HC->>Hook: UserPromptSubmit (15s timeout)
        Hook->>Disk: Writes receipts.json + ack_delivery first
        Note over Hook: Scanning a large transcript or running git across many worktrees times out and gets SIGKILL!<br/>conv.record("user") and the stdout batch never run
        Disk-->>UI: Reads the receipt -> marks it received and deletes it from localStorage
        Note over UI: Never reports an error, never allows resend, but the message is missing from the conversation for good (missed echo)
    else Scenario C: agy terminal opened, claim happens >15s later, or pi is the orchestrator, or input starts with "<" / "/tmp "
        HC->>Hook: Terminal received it and replied, but no hook exists / _meets_claimed_floor rejects it for good / prompt_kind classifies it as other
        Note over UI: After 12s~20s the red error appears:<br/>"Delivered to the PM terminal, but it never showed up..."<br/>User clicks resend -> terminal receives it a second time (duplicate execution)
    else Scenario D: the orchestrator finished replying this turn but left 1 background shell
        HC-->>UI: Terminal status is still "working" (msg="1 shell still running")
        Note over UI: main.js:8051 wrote pmStatus === 'working' (missed the pmTurnWorking call)<br/>Result: the bottom "dudu • • •" stays there forever!
    end
```

### 1.2 Sixteen root causes in four layers (architectural defects vs. local bugs)

The tables below list every real root cause confirmed by code review, tagged **`[ARCH]` (architectural defect)** or **`[BUG]` (local implementation defect)**:

#### Layer 1: Harness and event delivery (`pmlib/events/`, `hooks.py`, `procs.py`, `setup.py`)

| ID | Type | Code location | Root-cause mechanism | What the user sees |
| --- | :---: | --- | --- | --- |
| **H1** | `[ARCH]` | `mods/pm-project/main.js:2644`, `hooks.py:507-546` | **User messages go "PTY first, ledger later" with no `msg_id`.** The frontend bypasses `pm.py` and calls `hc send` directly. It then relies on a later hook or transcript poll from the orchestrator to write back `conversation.jsonl`. When the orchestrator is in a long turn (for example Claude takes mid-turn input into a `queued_command`), `UserPromptSubmit` never fires. The message waits until the whole turn ends, or even until after an interruption, when the next turn's `record_taken_in` backfills it. | After sending, the bubble stays half-transparent on "Sending…" for a long time, state hangs across reloads, or a false timeout shows a red error. |
| **H2** | `[ARCH]` | `events/policy.py:26-52`, `events/deliverer.py:248-257` | **Terminal `working` conflates "foreground inference" with "leftover background processes".** When `state == "working"`, `manager_ready_for_batch` requires both `last_turn_stopped == True` (from `turns.log`) **and** `status.msg` matching the English regex `\bshells?\s+still\s+running\b`. For `agy`/`pi`, which do not write `turns.log`, or for background child processes whose `status.msg` is empty or not that English string, the readiness check is always `False`. | After a worker reports `review`/`blocked`/`done`, `pm.py deliver` is stuck and never delivers. Only after 15 minutes does it write a `deliver-stall` entry. |
| **H3** | `[BUG]` | `mods/pm-dash/setup.py:244`, `hooks.py:513-562`, `events/deliver.py:514,531` | **The `Stop` hook is `async: True`, which reorders `turns.log` and crosses `turn-cause.json` between turns.** `Stop` runs asynchronously. Before writing `turns.log` at the end, it runs `record_taken_in` (reads up to 32 MiB), `sweep_exited` (one `hc get` subprocess per in-progress task) and Discord sync in sequence. If the next turn's synchronous `UserPromptSubmit` finishes first and writes `UserPromptSubmit: turn`, the previous turn's late `Stop` then appends `Stop: turn` and reads/overwrites `turn-cause.json`, which has no lock and no turn number. | (1) `_last_turn_stopped` wrongly reads "stopped" in the middle of a new turn. (2) The user reply and the delivery batch's `after: "deliver"` marker get mixed up, which corrupts the handoff summary `tail()`. |
| **H4** | `[BUG]` | `hooks.py:514-543`, `events/deliver.py:422,451,536`, `setup.py:31` | **The 15-second `UserPromptSubmit` timeout leaves "receipt written, message unrecorded, batch swallowed".** The hook writes `receipts.json` first (line 514), then runs `record_taken_in` and `bring_pending` (`batch_text` runs `git status`/`rev-list` for every task), and only then writes `conv.record("user")` (line 543). `bring_pending` also commits `ack_delivery` before it prints stdout. On a slow disk or with many worktrees, the 15s timeout kills the process halfway. | The frontend sees the receipt, marks the bubble `received` and deletes it from `localStorage` (no more alarm, no resend), but `conversation.jsonl` never gets that user message (the classic **missed echo**), and the pending delivery batch is silently swallowed. |
| **H5** | `[BUG]` | `events/deliver.py:42,99-101` | **The `prompt_kind` filter is too broad and rejects legitimate user input.** Any message that starts with `<` (for example pasted HTML/XML/`<tag>`) or matches `SLASH_COMMAND` (`r"/[\w:.-]+(\s\|$)"`, for example the user writes `/tmp is full, take a look` or `/opt config files`) is classified as `"other"` and dropped directly in `hooks.py` and `agy_watch.py`. | The terminal actually received the message and replied, but the user's bubble gets no receipt and is not written to disk. After 12 seconds the red `unconfirmedSend` error always appears. |
| **H6** | `[BUG]` | `mods/pm-project/main.js:2647,3005`, `model.js:2483` | **The frontend's short 20s `hc send` timeout plus automatic requeue causes double sends.** The backend `hc send` uses a 180s timeout, but the frontend uses 20s. When cross-machine jitter or a pending terminal draft lasts over 20s, the local `exec` times out with an error, while the remote `herdr-core` may already have put the text into the terminal (especially when the orchestrator is busy and has not triggered a receipt yet). `deliverBubble` then resends automatically through `isQueueableSendError`. | The same message appears twice in the terminal and in the conversation. |
| **H7** | `[BUG]` | `project/conversation.py:145-148` | **`receipts.json` read-modify-write has no file lock.** `read_receipts` → `append` → `write_atomic` has no mutual exclusion. When a hook and a background sync write at the same time, they overwrite each other. | Receipts occasionally go missing, which degrades into a false timeout report. |

#### Layer 2: Multi-agent adaptation (`events/agy_watch.py`, `setup.py`, `pm_pi_compact.js`, `agents/`)

| ID | Type | Code location | Root-cause mechanism | What the user sees |
| --- | :---: | --- | --- | --- |
| **A1** | `[ARCH]` | `mods/pm-dash/setup.py:18-22`, `agents/base.py:17` | **There is no unified orchestrator turn and conversation-sync contract.** `pi` (`hooks_file = None`) and custom agents have neither hooks nor a transcript watcher. When `pi` is the orchestrator, no component writes `conversation.jsonl` or `receipts.json`. | With `pi` as orchestrator the project conversation is completely blank, and every send reports the red unconfirmed error. |
| **A2** | `[BUG]` | `events/agy_watch.py:361-373,428,464,560` | **`agy`'s `_meets_claimed_floor` permanently blacklists an orchestrator session that "started first, was claimed later".** The candidate discovery step requires the transcript's first-line time `first_at >= claimed_dt - 15s`. If the user opens `agy` in a terminal and says "be this project's PM" (runs `pm.py claim`) more than 15 seconds later, that session's first-line time is earlier than `claimed_dt - 15s`, and discovery skips it for good. (This makes `_should_seed_eof` at line 560, designed for exactly this case, unreachable dead code.) | For the whole `agy` orchestrator session `conversation.jsonl` is never synced, and anything you say reports the red `Delivered to the PM terminal, but it never showed up...` after 12 seconds. |
| **A3** | `[ARCH]` | `events/agy_watch.py:310,749`, `main.js:2644`, `views/state.py:117` | **`AgyTranscriptWatcher` runs only as a sub-poller of `Deliverer`, with no keep-alive loop.** Sending a message from the frontend (`hc send`) and polling `pm.py state` never call `Delivery.ensure_running()`, and `agy` has no hook that could start the deliverer. If `Deliverer` exits (a brief `hc` restart, `DELIVER_GONE=30s`, or repeated errors) and no worker updates the ledger, nobody restarts it. | `agy` answers normally in the terminal, but the project conversation view stops updating entirely and all bubbles time out in red. |
| **A4** | `[BUG]` | `events/agy_watch.py:74-110`, `events/deliverer.py:234-238` | **`agy` turns that end abnormally are never closed out, and serial `hc get` calls block the sync cycle.** `parse_agy_row` ignores `ERROR_MESSAGE` and interrupted tool steps. Also, `Deliverer.look` runs `hc get` as a subprocess for every in-progress worker, one by one, before it calls `watchers_look`. With many tasks, this stretches the 1.5s sync cycle to several seconds. | After `agy` errors or is interrupted, frontend state hangs. With many parallel tasks, the `agy` conversation echo visibly lags. |

#### Layer 3: Protocol, message identity and cross-timezone time model (`conversation.jsonl`, `model.js`, `pm-list`)

| ID | Type | Code location | Root-cause mechanism | What the user sees |
| --- | :---: | --- | --- | --- |
| **T1** | `[ARCH]` | `project/conversation.py:88`, `mods/pm-project/model.js:1025,1049,1716,2574,2835`, `mods/pm-list/model.js:179` | **Timezone-less local time strings are mixed with UTC milliseconds across machines.** The host writes a timezone-less local time `at` (for example `UTC-5`). The viewer's `eventTime(e.at)` parses it into milliseconds in the viewer's timezone (for example `UTC+8`) and adds or subtracts it directly against `sentAt` / `receipt.at_ms` (true UTC milliseconds). | (1) **`UTC+8` viewing `UTC-5` (`-13h`):** `settlePending` is always false. With a receipt, **every message gets a permanent double bubble.** Without a receipt, it always reports the red error and resending doubles the message. `settledReceiptIndices` never settles old receipts.<br/>(2) **`UTC-5` viewing `UTC+8` (`+13h`):** `turnEndedAfter` is always true in the middle of thinking, which causes an early timeout error. New bubbles are inserted above 13 hours of past history. Relative times in the sidebar and the today divider are wrong. |
| **T2** | `[ARCH]` | `mods/pm-project/model.js:1049,1432,2529`, `events/agy_watch.py:60` | **Deduplication relies on whole-text equality of a single message, so when several queued messages are merged by the agent during a busy period, matching fails 100% of the time.** When the user sends 2+ short messages in a row while the orchestrator is busy, `agy` (and some buffered-input cases) joins the queued inputs with newlines into one `<USER_REQUEST>`. As a result `conversation.jsonl` and `receipts.json` hold the merged long text, while the frontend `pending` queue still holds two separate short bubbles. Every full-text and digest exact match fails, and both bubbles time out in red with `Delivered to the PM terminal, but it never showed up...`. Repeated short phrases (`"好"`) or image-only attachments are also easy to attribute to the wrong bubble. | Send two messages in a row while busy. The orchestrator received and executed both, but the UI marks both red as errors. Clicking resend then runs them twice. |

#### Layer 4: Frontend state machine, mod lifecycle and remote polling (`pm-project`, `pm-nav`, `pm-list`, `python.js`)

| ID | Type | Code location | Root-cause mechanism | What the user sees |
| --- | :---: | --- | --- | --- |
| **F1** | `[BUG]` | `mods/pm-project/main.js:8051,8075`, `mods/pm-list/model.js:9` | **`render()` misses `pmTurnWorking`.** `model.js:2430` already implements `pmTurnWorking`, which excludes `shells? still running`, but `main.js:8051` still writes `const working = pmStatus === 'working'` and feeds it straight to `typingNow`. `pm-list` likewise treats a pure background shell as `working` and keeps spinning. | As long as the orchestrator leaves any background shell (for example a background merge check or test run), the conversation's bottom `dudu • • •` and the sidebar spinner **never go away**, even after the reply is long finished. |
| **F2** | `[BUG]` | `mods/{pm-dash,pm-project,pm-nav,pm-list}/python.js:41-45` | **A module-scope cache holds an unresolved Promise.** `found = findPython(run).then(...)` caches an unresolved Promise. When Herdr switches Layout or closes another instance of the same module (`pm-project` has several instances at once: `header`, `body`, `agentWindow`), the pending HostModule `exec` Promise of the original instance is dropped, so `found` stays pending forever. | If a Layout switch or opening/closing a small window hits the first probe, state refresh and log reads freeze for the whole UI, and only restarting the app helps. |
| **F3** | `[ARCH]` | `mods/pm-project/main.js:430,493,2909`, `model.js:2764,2941` | **Boolean async locks have no timeout, and a `received` bubble leaves the persistent queue too early.** If a remote `exec` hangs before the cleanup path, `loading` / `logLoading` / `flushingQueue` stay locked forever (and `flushingQueue === true` also disables the `inFlight` timeout fallback in `reconcilePendingSends:2764`). `sendStage(p)` returns `''` when `p.received`, which removes the bubble from `localStorage` before it lands in `conversation.jsonl`. | After remote jitter the UI no longer refreshes or cannot send new messages. After a Layout switch, a message just sent briefly disappears. |
| **F4** | `[ARCH]` | `mods/pm-project/main.js:383,8050`, `pm-nav/main.js:165`, `views/state.py:132-195` | **Remote "live terminal stream vs. 10s log polling" desync, plus many full `state` calls hammering the host.** A remote has no `watchFolder`. When the orchestrator ends a turn, `agents()` pushes the stream within milliseconds and `• • •` disappears at once, but **no edge-triggered logic pulls `readLog`**. That leaves a vacuum of up to 10 seconds where the dots are gone and the reply has not appeared. Meanwhile `pm-nav` (4s timeout only), `pm-list` and `pm-project` each call `pm.py state` at high frequency on their own. Inside, it reads the full conversation of every blocked project and runs `hc get` for each one. | Viewing a project remotely lags visibly, replies often appear several seconds late, and the sidebar often times out and flickers. |

---

## 2. Single source of truth design

### 2.1 Architecture paradigm: ledger records inbound first, two sources converge

From first principles, the project conversation UI and the orchestrator terminal should have only one **clear, one-way chain of responsibility**:

```mermaid
flowchart LR
    subgraph Client["Frontend view layer (pm-project / pm-list / pm-nav)"]
        Composer["Composer generates a unique msg_id"]
        LocalQ["localStorage idempotent queue<br/>(kept until msg_id is settled in the log)"]
        Render["Pure-function render model<br/>(zero cross-machine clock comparison)"]
    end

    subgraph Harness["Host harness layer (pm.py / Deliverer)"]
        SendCmd["pm.py project send<br/>(locked idempotent inbound)"]
        TurnFile[("projects/&lt;slug&gt;/pm-turn.json<br/>active turn + durable outbox + live tool progress")]
        ConvFile[("projects/&lt;slug&gt;/conversation.jsonl<br/>single history source: seq + offset + at_ms + msg_id")]
        Deliverer["Deliverer daemon loop<br/>(drains outbox + delivers worker batches + stall patrol)"]
    end

    subgraph Runtime["Agent runtime (Claude / Codex / agy / pi)"]
        PTY["hc terminal (PTY + OSC 7501)"]
        Adapter["Unified turn adapter<br/>(Hooks / AgyWatch / PiBridge)"]
    end

    Composer -->|"1. project send --msg-id"| SendCmd
    SendCmd <-->|"idempotent lookup / stage in queue"| TurnFile
    SendCmd -->|"2a. hc send when ready"| PTY
    SendCmd -->|"2b. atomically append user(msg_id) now"| ConvFile
    Deliverer <-->|"drain outbox & stall patrol"| TurnFile
    Deliverer -->|"batch delivery"| PTY
    PTY --> Adapter
    Adapter -->|"update phase / activity / turn_seq"| TurnFile
    Adapter -->|"append pm reply (turn_id) & input typed in the terminal"| ConvFile
    ConvFile -->|"project events (incremental offset + server_now_ms)"| Render
    TurnFile -->|"turn snapshot returned with state & events"| Render
    Render -->|"settle exactly by msg_id"| LocalQ
```

The **layers of the converged single source of truth**:

1. **History source `projects/<slug>/conversation.jsonl`**: the only append-only log of "what was said and what happened in the project". Every user message from the UI is written by `pm.py` directly, **in the same atomic operation that delivers it to the terminal**. It no longer waits for an agent hook to backfill it later.
2. **Active turn and outbox source `projects/<slug>/pm-turn.json`**: atomically read-modify-written under `locks/turn-<slug>.lock`. It gathers the orchestrator's current turn state (`phase`, `turn_id`, `cause`, `activity`, `bg_shells`), the queue of user messages waiting for delivery (`outbox`), and an idempotency table of recently accepted messages (`recent_msg_ids`). **It replaces and gradually retires the lock-free `receipts.json`, the easily crossed `turn-cause.json`, and the orchestrator's `turns.log` check, which mixes projects together.**
3. **Host terminal layer `hc` (`TerminalInfo` + `procs.background_work`)**: only a sensor of processes and screen content feeding the harness. The frontend no longer treats a raw `hc status == "working"` as "the orchestrator is replying".

### 2.2 End-to-end monotonic counters, UTC time and causal ID protocol (eliminating cross-timezone error at the root)

#### 1) Evolution of the `conversation.jsonl` event structure (100% backward compatible)

While holding `locks/events-<slug>.lock`, `FileStore.append_event(slug, event)` injects a monotonic counter and a UTC millisecond timestamp into every new event. It fully keeps the existing `at` field for existing CLIs and unit tests:

```json
{
  "seq": 418,
  "at": "2026-11-23 22:30:05",
  "at_ms": 1795491005142,
  "tz": "-05:00",
  "type": "user",
  "msg_id": "u-m3vr8k2p-9f41c2a8",
  "source": "ui",
  "text": "帮我看下 #298 的合并冲突"
}
```

Orchestrator reply events carry a causal link too:

```json
{
  "seq": 419,
  "at": "2026-11-23 22:30:19",
  "at_ms": 1795491019804,
  "tz": "-05:00",
  "type": "pm",
  "by": "hc:t12",
  "turn_id": "t12:27",
  "reply_to": "u-m3vr8k2p-9f41c2a8",
  "text": "已查看 [#298](thread:dudu-foo)，冲突在 `store.py`，已派 helper 处理。"
}
```

- **`seq` needs no extra file.** When `append_event` opens `conversation.jsonl` under the lock, it reads the `seq` of the last valid event with the existing `_each_line_back` (with no historical `seq`, it starts from the current line count or `1`) and adds `1`. This is an O(1) block read and adds no new lock or file. `Store.events()` keeps returning the byte anchor `offset`.
- **The server returns `server_now_ms` and `tz` consistently.** Both `pm.py state` and `pm.py project events` add `"server_now_ms": int(clock.time() * 1000)` and `"server_tz": "+08:00" | "-05:00"` at the top level.

#### 2) Three iron rules that remove cross-machine clock assumptions from the frontend

1. **Bubble settlement prefers `msg_id`, and also natively supports ordered line-splitting to settle "merged events/receipts of several bubbles" (two layers of protection that fix T1 + T2):**
   - **Layer 1 (harness causal inbound + merge deduplication):** UI sends go through `pm.py project send --msg-id`. Each message is written atomically to `conversation.jsonl` with its own `msg_id`, `seq` and `at_ms` as it enters the terminal, and registered in `pm-turn.json.unhooked_ui_prompts`. When `agy` or Claude merges several queued inputs into one newline-joined `<USER_REQUEST>` at a turn switch, `TurnTracker.consume_ui_prompt` recognizes the batch by ordered line-splitting and consumes the already-written `unhooked_ui_prompts` in one step. It never writes a third merged bubble into `conversation.jsonl`.
   - **Layer 2 (frontend `matchCoalescedBubbles`, precise many-to-one settlement):** Even when connected to a remote that is not yet upgraded, or when the fallback direct `hc send` path was used, so that `conversation.jsonl` / `receipts.json` already hold newline-joined merged text, `settlePending`, `findCoalescedReceiptMatch` and `settledReceiptIndices` all support exact matching by ordered line slices. A single merged event or receipt is split without loss and settles the corresponding 2..N independent `pending` bubbles, with zero false red errors and zero false resends.
   - **Zero-offset timezone calibration:** The frontend always takes an event's true UTC milliseconds through `eventTimeUtcMs(e, clockOffsetMs)`. It prefers `e.at_ms`. For old events or a remote that is not upgraded, it solves the timezone offset `clockOffsetMs` exactly from the `(now, server_now_ms)` pair returned in the same server snapshot, which is completely independent of network round-trip delay.
2. **Relative durations and timeout countdowns are always computed from the same-source clock:**
   - How long the orchestrator's current turn has run (`elapsed_ms`), how long it has been idle (`idle_ms`), and how long ago tasks and projects were updated (`age`) all use `server_now_ms - record.at_ms` plus the local monotonic delta since the client received the snapshot, `monoNow - snapshotReceivedMono`.
3. **Date dividers (`Today` / `Yesterday`) align with project time or convert explicitly:**
   - When `at_ms` exists, the date and `HH:MM` are formatted with `new Date(e.at_ms)` in the viewer's local timezone (so a user in `UTC+8` sees local times and "today/yesterday" dividers that match their own watch). Old events without `at_ms` fall back to the raw `e.at` string.

### 2.3 Full message lifecycle state machine and idempotent inbound protocol (`pm.py project send`)

#### 1) Lifecycle state machine of a single user message

```mermaid
stateDiagram-v2
    [*] --> Draft: User types or pastes an attachment in the composer (saved in localStorage.drafts)
    Draft --> ClientSending: Send clicked, a unique msg_id is assigned (saved in localStorage.queued_sends)
    ClientSending --> QueuedInOutbox: project send returns status="queued"<br/>(terminal has a draft / stuck on a permission dialog / starting or rotating)
    ClientSending --> InjectedAndLogged: project send calls hc send successfully<br/>writes conversation.jsonl(msg_id) atomically and opens pm-turn
    ClientSending --> RetryableFailed: Remote attachment upload failed / project archived or has no orchestrator and none is starting

    QueuedInOutbox --> InjectedAndLogged: Host Deliverer sees the block clear<br/>sends to the terminal in FIFO order and writes conversation.jsonl(msg_id) atomically
    QueuedInOutbox --> RetryableFailed: Orchestrator offline past swapWaitMs without recovering (msg_id kept for one-click resubmit)

    InjectedAndLogged --> TurnWorking: Frontend incrementally pulls user(msg_id) and settles the local bubble<br/>bottom status line enters TurnWorking (shows thinking / tool progress)
    TurnWorking --> TurnStalled: No progress past threshold (Soft 90s / Hard 300s)
    TurnStalled --> TurnWorking: Output resumes, or the user clicks interrupt / hands over to a new session
    TurnWorking --> TurnCompleted: Orchestrator Stop / transcript final state writes the pm reply, phase returns to idle
    TurnCompleted --> [*]
```

#### 2) `pm-turn.json` data structure (one file per project, under `locks/turn-<slug>.lock`)

`projects/<slug>/pm-turn.json` (also added to `INTERNAL_PROJECT_FILES` in both `pmlib/store.py` and `mods/pm-project/model.js`):

```json
{
  "version": 1,
  "updated_ms": 1795491012400,
  "terminal": "t12",
  "session_key": "fg:48291",
  "agent_kind": "claude",
  "turn_seq": 27,
  "phase": "working",
  "cause": "user",
  "batch": null,
  "active_msg_ids": ["u-m3vr8k2p-9f41c2a8"],
  "started_ms": 1795491005140,
  "last_activity_ms": 1795491012100,
  "activity": {
    "kind": "tool",
    "tool": "Bash",
    "summary": "pm.py diff #298",
    "started_ms": 1795491009300,
    "steps": 3
  },
  "bg_shells": {
    "count": 0,
    "commands": []
  },
  "dialog": null,
  "outbox": [],
  "unhooked_ui_prompts": [
    {
      "msg_id": "u-m3vr8k2p-9f41c2a8",
      "digest": "e3b0c442...",
      "at_ms": 1795491005140
    }
  ],
  "recent_msg_ids": {
    "u-m3vr8k2p-9f41c2a8": { "seq": 418, "offset": 94820, "at_ms": 1795491005142 }
  }
}
```

- **Size is strictly bounded.** `recent_msg_ids` keeps only the latest 64 entries (FIFO eviction). `unhooked_ui_prompts` keeps only the latest 16 (evicted once consumed by a hook/transcript or older than 10 minutes). `outbox` holds at most 40 entries. The file stays under 8 KiB.

#### 3) Workflow and crash safety of the new `pm.py project send` subcommand

Command signature:
`pm.py project send <slug> --msg-id <id> [--question <ask_key>] [--from <tmpfile> | --text <text>]`

Steps (all run locally on the host where the orchestrator lives):

1. **Locked idempotent short-circuit.** Take `locks/turn-<slug>.lock` (5s timeout). If `msg_id` is already in `recent_msg_ids`, return `{"ok": true, "status": "delivered", "msg_id": id, ...}` directly. If it is already in `outbox`, return the current `{"ok": true, "status": "queued", ...}`. **However many times the frontend retries because of network timeouts, Layout switches or manual clicks, the host never injects a second time.**
2. **Keep the deliverer alive.** Call `Delivery(ctx, repo).ensure_running()` to make sure the `Deliverer` process is online. (This also keeps the `agy` transcript watcher, automatic outbox draining and stall patrol running.)
3. **Decide whether the terminal can accept delivery.** Read the registry and `hc get <term>`:
   - If the orchestrator is starting or rotating (`seat` switching, `next_session_ready` true), or the terminal is on a `blocked`/`error` interactive dialog, or an unexpired `inflight` send lease exists (`now_ms < inflight.lease_until_ms`, which keeps a strict single writer per terminal), or earlier messages are already queued in `outbox` (to keep strict FIFO): write to `outbox`, release the lock, and return immediately `{"ok": true, "status": "queued", "reason": "...", "dialog": ...}`.
   - If the terminal is online and can accept input (`idle`, `done`, or `working` with input buffering): write `inflight = {msg_id, term, pre_turn: info.turn, at_ms, lease_until_ms: at_ms + 50_000}` to `pm-turn.json`, release the lock, then call `ctx.hc.send(term, text, timeout=45, errors=True)`:
     - **Success (`send_succeeded`):** Take the lock again and clear `inflight`. Call `Conversation.record("user", msg_id=id, source="ui", text=text)` to write atomically and get `(seq, offset, at_ms)`. Record it in `recent_msg_ids` and `unhooked_ui_prompts`. If the current `phase == "idle"`, advance `turn_seq += 1`, `phase = "working"`, `cause = "user"`. Return `{"ok": true, "status": "delivered", "seq": seq, "offset": offset, "at_ms": at_ms}`.
     - **Not delivered because of a terminal draft or a temporary block:** Take the lock again, clear `inflight` and move the message to `outbox` (`status: "queued"`). `Deliverer` continues the delivery automatically. Return `status: "queued"`.
     - **The host crashes or times out midway:** `Deliverer` takes over a leftover `inflight` only after the lease expires (`now_ms >= inflight.lease_until_ms`). It compares `info.turn > pre_turn` or the transcript. If the text was delivered, it writes `conversation.jsonl`. If not, it moves the message back to `outbox` to continue delivery. No message is lost, there is no concurrent race, and nothing is resent.

### 2.4 Unified turn-detection contract for orchestrators across agents (Claude / Codex / `agy` / `pi` / Generic)

Core abstraction: **fully decouple the "orchestrator foreground turn (`turn.phase`)" from "terminal background processes (`turn.bg_shells`)".** One three-level evidence chain (active hooks → transcript tail probe → `hc` state and child process tree) drives every agent:

| Agent type | Turn start (`working`) | In-turn progress (`activity` / `last_activity_ms`) | Authoritative signal for turn end (`idle`) | Writing `user` / `pm` to the conversation |
| --- | --- | --- | --- | --- |
| **Claude Code** | `project send` or `UserPromptSubmit` (assigns `turn_seq`) | `PreToolUse` + summary of the last `tool_use` block at the transcript tail and the file's `mtime_ns` | `Stop` hook (checks `turn_seq` matches the active turn), or a non-tool `assistant` final state in the transcript + `hc` `idle`/`done` | UI goes through `project send`; input typed in the terminal goes through `hook-turn` + `record_taken_in` (deduplicated against `unhooked_ui_prompts`) |
| **Codex** | `project send` or `UserPromptSubmit` (assigns `turn_seq`) | `PreToolUse` + summary of the last `function_call`/`command` at the tail of the `~/.codex/sessions` rollout transcript and `mtime_ns` | `Stop` hook (checks `turn_seq`) or `hc` `idle`/`done` (`turn > pre_turn`) | UI goes through `project send`; terminal input and replies go through `hook-turn` |
| **`agy`** | `project send`, or a new `USER_INPUT` in the transcript, or `hc.turn` incrementing | `transcript_full.jsonl` `mtime_ns` + the `toolSummary`/tool name of the latest `PLANNER_RESPONSE.tool_calls` | A final `PLANNER_RESPONSE` (`status=="DONE"` with no `tool_calls`) or `ERROR_MESSAGE`, or `hc` back to `idle`/`done` with a quiet transcript | UI goes through `project send`; terminal input and replies go through the repaired `AgyTranscriptWatcher` |
| **`pi`** | `project send` or the built-in extension's `agent_start` | Built-in extension's `tool_execution_start` (records tool name and argument summary) | Built-in extension's `agent_end` (calls `pm.py hook-turn` to write the reply and close to `idle`), with `hc` `idle`/`done` as fallback | UI goes through `project send`; replies and terminal input are bridged by the upgraded `pm_pi_compact.js` |
| **Other custom agents** | `project send` or `hc` `status=="working"` | `hc` `status_ms` / `status.msg` | `hc` `status in ("idle", "done")` | UI goes through `project send` (at least guarantees user messages are never lost and never shown red) |

#### Fixes for the existing holes in the four main agents

1. **Slim hooks and sequence-number protection against reordering (fixes H3, H4, H5):**
   - **`UserPromptSubmit` is guaranteed to finish in <200ms:**
     - Remove slow operations. `deliver.py:batch_text` in `bring_pending` (the synchronous hook path) **no longer calls the `ctx.git.git_state` subprocess**. (Tasks already have a `commit` field. Branch `ahead/dirty` is left to the async `Deliverer` delivery, or to the orchestrator running `pm.py diff`.) **It must first run `ctx.out.line(text_out)` and `flush()` successfully, and only then call `ack_delivery(start, end)`,** so a batch is never swallowed even if the process is killed by an external signal.
     - If the increment is over `256 KiB`, `record_taken_in` in `UserPromptSubmit` catches up asynchronously in a detached background subprocess, and never holds up the 15-second ceiling of the synchronous hook.
   - **`Stop` hook closes out atomically by `turn_seq`:**
     - When `UserPromptSubmit` starts a new turn, it increments `turn_seq` in `pm-turn.json` and records `cause` (`"user"` or `{"after": "deliver", "batch": [s, e]}`) under that `turn_seq`.
     - The async `Stop` hook reads `pm-turn.json` first: it writes the `"pm"` reply and consumes the `cause` of the matching turn. **It sets `phase` to `"idle"` only if `pm-turn.json.turn_seq` still equals this turn's number (that is, no newer turn started while it was slowly finishing).** Only then does it run the batched `sweep_exited` (changed to a single `hc ls --all` lookup, eliminating N `hc get` calls) and Discord sync.
   - **Tighten the system filter boundary of `prompt_kind`:**
     - Classify text as `"other"` only when it matches a known protocol wrapper tag (`<hc\b`, `<task-notification\b`, `<system-reminder\b`, `<local-command-`), or is a built-in slash command without a path separator (or whose first word does not carry a common system directory prefix such as `/tmp`, `/var`, `/opt`, `/etc`, `/dev`, `/proc`, `/home`, `/Users`). This guarantees that a user sending a `<div>` code block or `/tmp logs` is treated as `"user"` every time.

2. **`agy` session discovery fix and live watching (fixes A2, A3, A4):**
   - **Remove `_meets_claimed_floor`'s wrong block on `first_at`.** In `_db_candidates` / `_fs_candidates`, require only that the transcript file's **last modified time** `mtime >= claimed_dt - 15s` (plus `cid not in exclude`, and a first screen that is not a worker/helper task brief). This allows binding an active session where the user "started an `agy` chat first and ran `pm.py claim` a few minutes later". Leave `first_at < claimed_dt - 15s` to `_should_seed_eof`, which sets the cursor to the current end of file on first attach. Old conversation from before the claim is not replayed, and every new message after the claim syncs in real time 100% of the time.
   - **`ChangeWaiter` watches the bound `agy` transcript file directly.** `AgyTranscriptWatcher` exposes `watched_files(repo)` and injects the currently bound `transcript_full.jsonl` into `Deliverer`'s `DirectoryEvents` (macOS `kqueue` / Linux `inotify` / Windows file notifications). This wakes the sync **in <100ms** after `agy` writes to disk (`AGY_POLL_SECONDS` is only a fallback).
   - **Self-healing restart of `Deliverer`.** When `pm.py state` and `pm.py project events` find that a project has an active desktop orchestrator and `deliver.lock` is not held, they make one non-blocking call to `Delivery.ensure_running()`. This removes the sync blind spot after an unexpected deliverer exit.

3. **`pi` built-in extension bridge (fixes A1):**
   - In `mods/pm-dash/skill/scripts/pm_pi_compact.js`, which is already mounted automatically when the orchestrator starts, add a non-blocking bridge of about 30 lines using `pi`'s native event interface. On `agent_start` / `tool_execution_start` / `agent_end`, it calls `pm.py hook-turn` in a detached async process (stdin carries standard JSON `{hook_event_name, cwd, last_assistant_message, tool_name, ...}`). A `pi` orchestrator then gets reply persistence and turn-state sync with zero configuration.

4. **Unified policy for leftover background commands and batch readiness (fixes H2, F1):**
   - Upgrade `policy.py:manager_ready_for_batch(term_info, turn_state, bg_work)`:
     - It is ready when `term_info.agent_state in ("idle", "done")`.
     - When `term_info.agent_state == "working"`, as long as **`turn_state.phase == "idle"`** (the orchestrator's inference for this turn was clearly closed by a hook or a transcript final state, and no new inbound turn exists) and only background child processes remain (`bool(bg_work)` or `shells? still running`), it always returns `(True, False)` and allows delivery! This removes the fragile dependence on one English string and on `turns.log`.

---

## 3. Non-blocking UX, observability and recovery

### 3.1 Goodbye to the black-box `dudu • • •`: a single quiet progress line

While the orchestrator is actively processing or has messages queued, the bottom of the conversation used to draw only a `typing` row of three breathing gray dots (`mods/pm-project/main.js:5236`). It becomes a **single-line quiet progress bar** driven by the single source `pm-turn.json`. It has no bordered card noise, does not change the conversation column width and does not loop or shake:

| Orchestrator's real state (`pm.turn`) | Shown at the bottom of the conversation (Chinese / English) | Notes |
| --- | --- | --- |
| `outbox` has queued messages + `dialog` is non-empty | Red dot + `排队中 · 等待终端权限确认` + `[terminal icon]`<br/>`Queued · waiting on terminal permission` | Replaces the old hint that appeared only after a send had already failed |
| `phase == "starting"` | Thin spinning ring + `正在启动会话并从台账接手…`<br/>`Starting session from handover…` | Clearly separates a cold start or rotation takeover from ordinary thinking |
| `phase == "working"` (initial inference <3s) | Breathing three dots `• • •` | Short replies stay minimal and breathing, with no flashing text |
| `phase == "working"` (pure thinking ≥3s) | Breathing three dots + `正在思考 · 12s`<br/>`Thinking · 12s` | Counts seconds with the same-source `server_now_ms - started_ms` |
| `phase == "working"` (running a tool / compacting) | Breathing three dots + `正在运行 pm.py diff #298 · 18s`<br/>`Running pm.py diff #298 · 18s` | Shows the latest tool action (`Read`/`Bash`/`Grep`/dispatch/context compaction), trimmed to 56 characters |
| `phase == "idle"` and `bg_shells.count > 0` | **Do not show `• • •`** (the reply is over and the user can chat normally) | Removes the experience of the bottom pretending to "type" while a script runs in the background. Only when the mouse hovers the terminal icon in the header does a line appear: `1 background command running` |

**Performance guarantee for extracting the tool summary from the transcript tail:**
`TurnTracker.refresh_live_activity(ctx, slug)` reads the **last 64 KiB** of the current orchestrator's transcript file only when `phase == "working"`. It caches in memory and in a file by `(inode, size, mtime_ns)`, so there is zero disk parsing when the transcript has not grown. From that tail it extracts the tool name and single-line target argument of the last unpaired `tool_result`. It reuses the existing `INPUT_FIELDS` and the `Tidier.line` path redaction logic in `pmlib/agents/transcripts.py`. One pass takes <1ms.

### 3.2 Automatic two-level detection of timeouts and real stalls, with one-click interrupt/recovery

Orchestrator stalls come from three real causes: (1) it broke the background rule and ran a long or stuck command in the foreground (for example stuck on an interactive `git`/`ssh`/full test run); (2) the upstream model stream stalls, a 429 retry happens, or the network drops; (3) the terminal shows an unexpected confirmation dialog.

In `TurnTracker`, the harness makes a two-level judgment from the **last effective progress time `last_activity_ms`** (a new inbound message, transcript file byte growth, a tool step advancing, or a terminal `turn` change all refresh this timestamp):

1. **Level 1: long-running reminder (Soft Slow, `now_ms - last_activity_ms >= 90_000` or a single foreground command running `>= 120_000`)**
   - The text of the bottom progress line turns to a gentle hint color: `等待命令返回：python3 tests/... · 2m 10s` (English: `Waiting on command: ... · 2m 10s`).
   - Two **icon actions** quietly appear at the end of the line (icon + hover tooltip only, no text buttons):
     - **`[interrupt icon (stop)]`**: Tooltip: `Interrupt the current long-running operation (sends an interrupt signal and keeps the current session)` → calls `pm.py project interrupt <slug>`.
     - **`[terminal icon (terminal)]`**: Tooltip: `Open the orchestrator terminal to view its output` → focuses that terminal.

2. **Level 2: stall alert and takeover recovery (Hard Stalled, `now_ms - last_activity_ms >= 300_000`, or the process is hung or the quota is used up)**
   - `phase` is raised to `"stalled"` (`Deliverer` also records one idempotent `pm-stall` diagnostic entry in `conversation.jsonl`, with a one-time entry transition and no looping shake).
   - The bottom status line shows a clear diagnosis (for example `The orchestrator has not responded for 5 minutes (stuck on command: ...)`), and **three icon actions** appear at the end of the line:
     - **`[interrupt icon (stop)]`**: calls `pm.py project interrupt <slug>` (internally runs `hc interrupt <term>` to send `SIGINT`, which clears the stuck foreground tool while the session itself stays alive).
     - **`[take over with a new session icon (reattach/rotate)]`**: calls `pm.py rotate --repo <repo> --reason "从无响应轮次恢复"` (the reason means "recover from an unresponsive turn"). Inside the original `seat` terminal it cleanly ends the stuck child processes and starts a new orchestrator session that takes over from the ledger. (The conversation keeps one line recording the switch, and messages queued in `pm-turn.json` `outbox` pass to the new session seamlessly.)
     - **`[terminal icon (terminal)]`**: opens the native terminal directly for investigation.

### 3.3 Frontend idempotent self-healing, and protection against cross-machine / Layout-switch stalls

1. **Fix `python.js`: the module level caches only resolved values and never an unresolved Promise**
   ```js
   let resolved = null;
   export async function python(run) {
     if (resolved) return resolved;
     const found = await findPython(run);
     if (found) resolved = found;
     return found;
   }
   export function forgetPython() { resolved = null; }
   ```
   Even if a small window or header block of `pm-project` is destroyed by a Layout switch in the middle of probing, and its underlying HostModule `exec` Promise never settles, live views and new views probe completely independently. This pulls out cross-view deadlock at the root.

2. **A bounded async gate (`AsyncGate`) replaces bare boolean locks**
   - In `model.js`, extract a pure function / lightweight state holder to manage `refresh`, `readLog` and `flushQueue`. Each request gets an increasing `seq` and a hard deadline `deadlineAt = monoNow + timeoutMs + 2000`.
   - When the next trigger arrives, if `gate.busy && monoNow < gate.deadlineAt`, set `gate.again = true`. If `deadlineAt` has passed (so the underlying cross-machine process, or the Promise of an unmounted view, is hanging), **increment `gate.seq` and take over immediately.** If the old async closure returns late and finds `mySeq !== gate.seq`, its result is ignored. This ends the problem where one hanging RPC freezes the whole page.

3. **The `localStorage` send queue is kept alive until the log settles it**
   - Change `sendStage(p)`: a bubble the server has acknowledged but that is not yet in the current `events` window (`stage: 'injected'`, carrying `msgId` and `eventSeq`) **stays in `localStorage[QUEUE_KEY]`** until the matching `msg_id` is read in `events` (or `logState` has passed that `eventSeq`). Across Layout switches and mod reloads the bubble stays rock steady. It neither flickers away nor gets resent.

4. **Cross-machine "terminal-state edge trigger" for fast echo**
   - In `pm-project`'s `render` / state sync, record the last observed live signature of the remote orchestrator `(pmLiveStatus, pmTerm.turn, pmTerm.report?.msg)` (from Herdr's millisecond live pushes of `terminals()` / `agents()`).
   - When the orchestrator goes from `working` to `done`/`idle`/`blocked`, or `pmTerm.turn` increments, **immediately trigger one incremental `readLog(cx)` with a 150ms debounce** (`pm.py project events <slug> --after <offset>`), with no need to wait for the 10-second polling timer. The delay for seeing a reply across machines drops from **up to 10 seconds to about 250ms**.

---

## 4. Phased implementation plan

So that every step can be coded, checked, rolled out gradually and rolled back on its own, the work is split into 5 phases: **stop the bleeding and remove deadlocks first → then set up the single-source-of-truth base → then unify multi-agent hooks and transcripts → then add observability and one-click recovery → finally slim down cross-machine polling.**

> **Merge-check note**: Phases that change only `mods/pm-dash/skill/` and tests run `python3 tests/run_checks.py --only ...`. Phases that touch `mods/pm-project/`, `mods/pm-list/` or `mods/pm-nav/` also run the Node unit tests (`node --test mods/*/model.test.mjs`) and the pre-merge render check, as the repository rules require.

### Phase 1: Quick fixes to remove frontend deadlocks, cross-timezone double bubbles and phantom busy from leftover background processes (no new state file)

- **Goal**: Without changing the existing inbound command, immediately remove the 6 most painful deterministic bugs (F1 phantom `• • •`, F2 `python.js` deadlock, T1 13h cross-timezone double bubbles / false red errors, H5 messages starting with `<` or `/tmp` being swallowed, H7 `receipts.json` without a lock, F4 remote reply lag of 10s).
- **Files changed**:
  - `mods/{pm-dash,pm-project,pm-nav,pm-list}/python.js`: cache only resolved probe results.
  - `mods/pm-project/main.js`, `mods/pm-project/model.js`, `mods/pm-list/model.js`:
    - `main.js:8051` switches to `pmTurnWorking(pmTerm, this.live())`; `pm-list`'s `liveStatus` also excludes leftover pure background shells;
    - introduce `AsyncGate` timeout takeover protection;
    - add a debounced incremental `readLog` triggered by orchestrator terminal state edges (`working -> done/idle` or a `turn` increment);
    - compare times with `at_ms` + `server_now_ms` everywhere (for a remote that is not upgraded, use `state.now` to infer `remoteClockOffsetMs` and calibrate `eventTime`), and pre-wire `msgId` generation and priority matching for bubbles.
  - `mods/pm-dash/skill/scripts/pmlib/store.py`, `project/conversation.py`, `project/readmodel.py`, `views/state.py`, `events/deliver.py`:
    - `Store.append_event` writes `seq`, `at_ms`, `tz` automatically under the lock;
    - `state` and `project events` output `server_now_ms`, `server_tz`;
    - `Conversation.record_receipt` takes the `locks/receipts-<slug>.lock` mutex;
    - `deliver.py:prompt_kind` tightens the `<` and slash-command allowlist so it no longer catches code tags and paths like `/tmp`.
- **Verification**:
  - Add cross-timezone regression unit tests (simulate a `UTC+8` client consuming logs from `UTC-5` and `UTC+8` hosts in both directions, and verify `settlePending`, `settledReceiptIndices`, `turnEndedAfter`, `flushPendingBefore` and `age` give zero double bubbles and zero false timeouts);
  - add a unit test that `python.js` can still complete a second call after an unresolved Promise is dropped;
  - add table tests for `prompt_kind` on `<div>...</div>`, `/tmp 报错`, `<hc from="t1">` and `/compact`.
- **Expected benefit and rollback**: Merging this removes 80% of the everyday stuck `• • •` and remote double bubbles. All new fields are incremental and optional, so rolling back either side carries no data migration burden.

### Phase 2: Single-source-of-truth base: the `pm-turn.json` state machine and idempotent inbound through `pm.py project send`

- **Goal**: Build a server-side single source for turns and the outbox. Move user sending from "the frontend calls `hc send` blindly and guesses afterwards" to "host-side locked idempotent inbound + immediate write to `conversation.jsonl`".
- **Files changed**:
  - New `mods/pm-dash/skill/scripts/pmlib/project/turn_state.py` (implements `TurnTracker`, locked read/write of `pm-turn.json`, the idempotency table and outbox queue management).
  - `pmlib/home.py`, `pmlib/store.py`, `mods/pm-project/model.js`: register the `pm-turn.json` path and add it to `INTERNAL_PROJECT_FILES` on both sides (and add a Python/JS consistency assertion for the `INTERNAL_PROJECT_FILES` sets in the tests!).
  - `pmlib/commands/project.py`, `pmlib/project/readmodel.py`, `pmlib/views/state.py`, `pmlib/events/deliverer.py`:
    - add `pm.py project send <slug> --msg-id ...`;
    - `Deliverer.look` drains `pm-turn.json.outbox` first, in FIFO order;
    - `state` and `project events` carry the `turn` state snapshot, and call `ensure_running()` automatically when the orchestrator is online but `Deliverer` is not running.
  - `mods/pm-project/main.js`, `mods/pm-project/model.js`:
    - `deliver` goes through `project send --msg-id` first (on an old remote, `isOldPmCommand` falls back smoothly to the old `hc send` path);
    - `localStorage[QUEUE_KEY]` keeps bubbles that are inbound but not yet in the window until the `msg_id` is settled in `events`.
- **Verification**:
  - Python unit tests cover: concurrent duplicate submissions of the same `msg_id` run `hc send` only once and write only one `"user"` event; when the terminal is `blocked` or holds a draft, the message goes to `outbox` automatically and `Deliverer` delivers and writes it after recovery; a message sent in the middle of a long `working` turn is written at once without a red error.
  - JS unit tests cover: recovery after a Layout-switch reload, automatic fallback on an old remote `pm.py`, and exact `msg_id` settlement of image-only and repeated short-text messages.
- **Expected benefit and rollback**: This removes `Delivered to the PM terminal, but it never showed up in the conversation` and the duplicate messages from timeout resends at the architectural root. If the frontend is rolled back, `pm-turn.json` does not affect the old read path.

### Phase 3: Atomic hooks and unified multi-agent turn adaptation (Claude / Codex / `agy` / `pi`)

- **Goal**: Close the turn loop for all mainstream coding agents. Fix the 15s hook timeout swallowing messages, async `Stop` reordering and crossing, `agy` going permanently deaf when started before `claim`, and `pi` having no orchestrator conversation sync.
- **Files changed**:
  - `pmlib/hooks.py`, `pmlib/events/deliver.py`:
    - `UserPromptSubmit` deduplicates against `unhooked_ui_prompts` and `project send`; `bring_pending` drops the synchronous `git_state` subprocess, flushes stdout before `ack_delivery`, and makes large `record_taken_in` runs asynchronous;
    - `Stop` checks turn ownership against `pm-turn.json.turn_seq` and consumes `cause`; `sweep_exited` becomes a single `hc ls --all`.
  - `pmlib/events/agy_watch.py`, `pmlib/terminals/events.py`, `pmlib/events/deliverer.py`:
    - fix `_meets_claimed_floor` (check `mtime` instead of blocking on `first_at`, and activate `_should_seed_eof` to follow the tail);
    - connect the bound `agy` transcript file to `ChangeWaiter` file notifications, and close out `ERROR_MESSAGE` and interrupted turns.
  - `mods/pm-dash/skill/scripts/pm_pi_compact.js`: add an async bridge from `agent_start` / `tool_execution_start` / `agent_end` to `pm.py hook-turn`.
  - `pmlib/events/policy.py`: `manager_ready_for_batch` uses `phase == "idle"` from `pm-turn.json` plus `procs.background_work`, so batch delivery goes through for every agent when only background processes remain.
- **Verification**:
  - `test_hooks.py`: simulate a slow repository plus an async `Stop` that arrives after the next turn's `UserPromptSubmit`. Verify `phase` does not roll back by mistake, `after: "deliver"` does not cross turns, and no batch is `ack`ed before the timeout.
  - `test_agy_watch.py`: build an `agy` transcript where `pm.py claim` runs 10 minutes after startup. Verify the first attach does not replay old history, every later turn syncs in real time, and consuming `unhooked_ui_prompts` does not write twice.
  - Add unit tests for the `pm_pi_compact` bridge, and `test_bg_work_delivery.py` unit tests for background-process delivery with non-English or empty `status.msg`.
- **Expected benefit and rollback**: Claude, Codex, `agy` and `pi` orchestrators get a fully equal experience and no agent drops the ball because of how it differs from the others.

### Phase 4: Orchestrator turn observability, stall detection and one-click interrupt/recovery

- **Goal**: Upgrade the black-box `• • •` to a quiet, transparent live line of tool/thinking state. On long runs or real stalls, provide icon-based one-click interrupt (`interrupt`) and takeover by a new session (`rotate`).
- **Files changed**:
  - `pmlib/project/turn_state.py`, `pmlib/agents/transcripts.py`: add lightweight extraction of the active tool from the last 64 KiB of Claude, Codex and `agy` transcripts (cached by `(inode, size, mtime_ns)`), and the two-level 90s / 300s stall detection.
  - `pmlib/commands/project.py`: add `pm.py project interrupt <slug>` (a safe wrapper around `hc interrupt` that records a user-interrupt marker).
  - `mods/pm-project/main.js`, `mods/pm-project/model.js`, new icon assets (such as `stop.svg`):
    - render the bottom single-line live activity text and the same-source elapsed-seconds count;
    - on Soft Slow / Hard Stalled, show the `[interrupt]`, `[take over with a new session]` and `[open terminal]` icon actions with bilingual Chinese/English tooltips.
- **Verification**:
  - Python unit tests verify tool summary extraction for each agent's transcript, cache hits, and the 90s/300s state transitions.
  - Node unit tests verify the completeness of the `STRINGS.en` / `STRINGS.zh` copy and the state mapping.
  - Run the UI render check to confirm the progress line and icons lay out cleanly, without overflow, in light and dark themes and in narrow windows.
- **Expected benefit and rollback**: Users always know what the orchestrator is doing. When it is really stuck, they can interrupt it or hand over to a new session with one click on the current page, without switching to Spaces to hunt for the terminal.

### Phase 5: Lighten `pm.py state` and cross-machine polling, and clean up

- **Goal**: Remove the heavy subprocess cost of many concurrent mods, make the remote cross-machine experience as light as local, and clean up historical baggage from the transition period.
- **Files changed**:
  - `pmlib/views/state.py`:
    - cache the `answered_tasks` result of blocked projects by `(conversation.jsonl inode, size, mtime_ns)`, so each `state` call no longer parses the whole conversation log from the start;
    - fill `hc_pm` from one shared `hc ls --all` result, which removes the extra `hc get` subprocess for every registered orchestrator;
    - read `turns.log` as a fixed-length 64 KiB tail.
  - `mods/pm-nav/main.js`, `mods/pm-project/main.js`: raise the `pm-nav` remote `state` timeout to `10000ms`. When `pm-project` has just pulled the latest `state` from the same remote machine, it writes it to a shared cache for the sidebar to reuse, which reduces repeated cross-machine `hc exec` calls.
- **Verification**:
  - A benchmark compares the number of `pm.py state` subprocess calls and the elapsed time with 10 projects + 50 tasks + a 5 MB conversation log (expect `hc` calls to fall from `O(PMs)` to `1`, and total time to drop by 60%+);
  - run the full `python3 tests/run_checks.py` and the render check.
- **Expected benefit and rollback**: Local battery and CPU cost drop sharply, cross-machine SSH/tunnel congestion eases, and state changes in the sidebar and the project page line up exactly.

---

## 5. Edge-case verification matrix

| Extreme scenario | Current behavior | Deterministic behavior in the new architecture |
| --- | --- | --- |
| **1. A `UTC+8` laptop sends a message to a `UTC-5` remote workstation** | `eventTime` is off by `-13h`, `settlePending` never matches → 100% double bubbles or false red errors | `project send` writes with `msg_id` and `at_ms`; the frontend settles exactly by `msg_id` instantly; elapsed time is shown with `server_now_ms - at_ms`; the time difference has no effect |
| **2. The user sends two messages while the orchestrator is busy, and `agy` merges them into one `<USER_REQUEST>`** | The log and receipt hold the newline-joined long text; the frontend's two separate short bubbles both fail to match → both time out in red | (1) New chain: `project send` writes each message immediately under its own `msg_id`, and `TurnTracker.consume_ui_prompt` deduplicates the merged transcript input by splitting it into lines. (2) Fallback chain: `settlePending` and `findCoalescedReceiptMatch` natively support ordered line-splitting across several bubbles, so one merged event/receipt settles all child bubbles exactly |
| **3. The user chats with `agy` in the terminal for 5 minutes, then runs `pm.py claim`** | `first_at < claimed_dt - 15s` is blacklisted for good by `_meets_claimed_floor`, with zero sync afterwards | Discovery finds the currently active session by `mtime`, `_should_seed_eof` fixes the first attach at EOF, and every sentence after the claim syncs in real time in <200ms |
| **4. Using `pi` as the project orchestrator** | No hooks and no syncer: the conversation is empty and every send reports a red error | UI messages are written directly by `project send`; `pi` replies and tool progress are bridged to `hook-turn` by the `pm_pi_compact.js` extension |
| **5. The orchestrator finished replying, but `sleep 3600` or a test script runs in the background** | `hc` reports `working`, `main.js:8051` keeps `• • •` from ever disappearing, and with a non-English hint it also blocks `Deliverer` | `Stop`/the final state already set `pm-turn.json.phase` to `idle` (`bg_shells.count = 1`); the bottom draws no `• • •`, and `Deliverer` delivers new events normally |
| **6. A slow disk or many worktrees push `UserPromptSubmit` close to its timeout** | Receipt first, log second; the 15s kill causes "missed echo + swallowed batch" | The user message was already written in `project send`; the hook drops the synchronous `git` subprocess and strictly flushes stdout before `ack_delivery`, so it finishes in under 100ms |
| **7. The user sends `<div>示例</div>` or `/tmp 磁盘满了`** | `prompt_kind` classifies it as `"other"` and drops it; a red error follows after 12s | `project send` writes it directly, and the tightened `prompt_kind` also recognizes it as `"user"` when typed directly in the terminal |
| **8. A Herdr Layout switch or closing a small window happens during `findPython` / a remote `exec`** | A module-level unresolved Promise or `this.loading = true` locks the whole page for good | `python.js` caches only resolved results; after `AsyncGate` times out, it increments `seq` and takes over, so the page recovers on its own |
| **9. The orchestrator breaks the rules and runs an infinite loop or a blocking command in the foreground** | The UI shows only a black-box `• • •`; the user has no idea and cannot recover from the page | At 90s it shows the exact command being waited on with a one-click `[interrupt]` icon; at 300s it reports a stall and offers `[interrupt]` and `[take over with a new session]` |
| **10. The user sends a message during the few seconds when the orchestrator is rotating its `seat` session** | `hc send` runs into the process switch or the old/new session boundary, and it easily gets reordered or garbled | `project send` detects the `seat` switching state and stores the message directly in `pm-turn.json.outbox`; once the new session is ready, `Deliverer` sends the first message in strict FIFO order |
