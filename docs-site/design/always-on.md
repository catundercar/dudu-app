---
title: "An always-on orchestrator"
editLink: false
---

# Always-on PM: a study of Anthropic's "Building always-on agents" and how the dudu PM should evolve

::: info Design note (translation)
This is an English translation of a design note from the dudu repository; the Chinese original is on [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/always-on-pm-research.md). Status today: **Implemented**. It records the plan and trade-offs at the time it was written, so parts may differ from how dudu works today. For how to use dudu, follow the other pages. "PM" in the text means the orchestrator.
:::

| No. | Date | Author | Change | Version |
| --- | --- | --- | --- | --- |
| 1 | 2026-12-05 | TBD | First draft: breakdown of the article, source comparison, root-cause mapping and a phased blueprint, for product and engineering review | 1.0 |

> **Status: Implemented.** This note was written on 2026-12-05 as read-only research. P0–P4 in section 5 all shipped in early December 2026: hosting long-running services, timers, the outbox and the 24h stale reminder, deferred approvals, and the orchestrator sleeping when idle and waking on events. Differences from this note: sleeping is on by default for every project; when P0 finds a long-running service it states why it refuses instead of showing a question card; the UI does not yet show that the orchestrator is asleep.

**Conclusion first.** The most important line in the article is "An always-on agent is not actually 'always on.'" The term only describes the user experience. dudu's event bus already matches the article's Event Inbox: it has a mailbox per endpoint, batching in the Deliverer, idempotency keys, a single typist and crash recovery. The gap is on the other side: **the project PM still runs as one long-lived PTY process**, so the article's "the run ends, the agent sleeps" has not reached the PM. This causes four symptoms, each backed by code: the context keeps growing and only compaction holds it back; long-running services in the PM subtree hold up the old PM's retirement during rotation; waiting needs have no durable timer, so they can only be blocked after the fact; and human approvals and reminders have no throttled outbox.

We propose five steps. Each one can ship on its own and roll back on its own:

| Phase | What it does | Main reuse | Changes the PM runtime state? |
| --- | --- | --- | --- |
| **P0 Child-process ownership and rotation** | The PM no longer owns long-running child processes directly; retirement tells "services" from "work" | `procs.background_work`, `helpers`, `hc run --no-parent` | No |
| **P1 Timers** | A durable timer table (two kinds, `follow_up` and `schedule`); when one is due it only posts one Inbox event | The Deliverer's `change_waiter` loop, the SQLite pattern in `Operations` | No |
| **P2 Outbox** | One outbox that handles dedupe, merging, daily caps and quiet hours; the 24h stale reminder is its first user | The `pending_occupation_hint` cooldown, question cards, notifications | No |
| **P3 Deferred approval** | Human approval changes from "a live terminal parked on a dialog" to "write to disk, end the turn, resume when the answer arrives as an event" | Question cards, `QuestionCard`, Swarm's `question()` | No |
| **P4 PM sleep and cold wake** | The seat terminal stays; the agent process exits when idle and is natively resumed when an event arrives | Swarm `lifecycle.stop / can_cold_wake / save_checkpoint`, Quick's 12h reclaim, seat | **Yes (opt-in per project, needs a user decision)** |

> This note is read-only research. The baseline is dudu `main` `d660dcf`, plus the branch `dev/swarm-p4-monitor-ui` (which contains Swarm P1–P4). The article was fetched on 2026-12-05; it is dated 2026-11-13 and written by William Hu. Machine and project names are anonymized as host-a / project-a / repo-a.

---

## 1. Breaking down the article

### 1.1 Core paradigm: always-on is an experience, not a process state

The article's definition: an always-on agent is stateful, acts on its own initiative, manages context across sessions and can work with nobody watching. It **uses the same loop** as an ordinary agent; only the surrounding primitives differ. The key claim is that "always-on" only describes how it feels to the user. The agent sleeps most of the time, wakes on an event, does one run and goes back to sleep. **It spends no tokens while asleep.**

The article also explains why this is affordable now: models judge better, and intelligence has become cheaper. Its example: on one long-horizon coding benchmark, Opus 5.5's cost to solve a single task was 78% lower than Opus 5's, and about 40% lower on regular workloads.

| Article term | Meaning | dudu equivalent |
| --- | --- | --- |
| **run** | Receive an event, finish the task, write what happened back to storage | One PM turn |
| **session** | The transcript of messages and tool calls | The PM's native session (each agent's own transcript: Claude, Codex, etc.) |
| New session | Starts with the context overhead plus the triggering event | A new PM session plus `handover` |
| Resumed session | Reloads earlier messages and tool calls | Native `--resume` |

**A run can end in three ways:** (1) it sends a message to the outbox; (2) it decides there is nothing to send; (3) it makes a **deferred tool call**, and the session is saved to disk paused in the middle of that call.

### 1.2 Five primitives

| Primitive | Engineering points from the article |
| --- | --- |
| **Event Inbox** | Triggers include webhooks, scheduled jobs and background jobs. **Do not call the agent directly**, or you get concurrent runs and lost events. The structure is a durable table plus a handler (the HTTP entry point) and a worker. Dedupe by the source's unique ID; every event has a status; start with one inbox per user. Events that continue earlier work resume the original session; other events start a new one. The handler **must acknowledge quickly**; deep checks such as injection detection happen inside the run. **The inbox is the single source of truth**; if a worker crashes, a new worker retries. **Each inbox has only one active worker**: events that arrive during a run can wait for the next run, be folded into the current run, or interrupt it and restart. Pending events are **batched into the same run**. |
| **Timers** | Two kinds: `follow-up` is a deadline the agent sets for itself; `schedule` is a recurring job and must record its recurrence rule. Timers are **stored separately** from the inbox. A scheduler (a standalone service or a durable execution engine) polls at a fixed interval: a due follow-up is marked done, a schedule advances to its next occurrence, and then it **adds one event to the inbox**. **Timers do not start runs directly.** The article gives no polling interval. |
| **Memory** | A separate durable store (a database or object storage), with files organized in directories, following the same pattern as Claude Code auto memory and the Messages API memory tool. The principle: "**memory should only hold what the agent can't look up again**"; everything else is stored as a pointer. Four categories: user instructions (a separate file, loaded on every run), user notes (the index is loaded every time, files are fetched on demand), messages already sent (to avoid repeats), and task progress (one progress file per task). Example layout: `instructions.md`, `index.md` and `reported.md` load every time; `notes/` and `progress/` are read on demand. "Dreaming" reviews past sessions and tidies memory. On context: the system prompt, tools and always-loaded memory are paid for on every run, so keep them lean and use prompt caching; when a session gets too long, compact it or start a new one, **after first writing the key facts to memory**. |
| **Permissions** | The highest-risk item, because a run holds the user's access rights. **Credential proxy**: put a proxy outside the agent's environment that injects credentials into outbound requests, so the agent never holds them. Claude Code's auto mode uses a classifier to review dangerous actions; key decisions still go to the user. **Deferred tool calls**: a hook can defer a call, the run then ends, and the session pauses in the middle of the call; the request is shown to the user (for example as an interactive card via MCP Apps); the answer comes back as an inbox event and resumes the session. **While it waits, the worker keeps handling other events.** The article says nothing about approval timeouts or approver rules. |
| **Outbox** | Background delivery, not streaming. In most cases a single `send` tool is enough; when you need to control pacing or recover from errors, use a proper outbox (a table plus a dispatcher), and the dispatcher decides what gets sent. Deferred requests can go through the outbox or through the UI. Use evals to balance noise against misses: "it's better for the agent to **start quiet** and then earn more of the user's attention over time." The article **does not give** rate-limit numbers, quiet hours or concrete rules for merging digests. |

How the pieces fit together: events in the inbox (user messages, webhooks, timers) start a run; the run reads memory, acts within its permissions, updates memory, then writes to the outbox, and the dispatcher delivers. A run can set timers, and the user's answers come back as events.

**Hosted option (Claude Managed Agents, beta)**: Anthropic hosts the memory store (can be read-only, versioned; "dreaming" is a research preview) and decouples the "brain" from the "hands": the harness, the sandbox and the session log are separate, and if any layer breaks it can be recovered from the log. A Vault stores credentials, and permission policies can defer tool calls. Scheduled deployments handle schedule-type timers and **bypass the inbox to start sessions directly**. You still have to build follow-up timers, the inbox and the outbox yourself.

### 1.3 Anti-patterns: what the article says and what it doesn't

**A common misreading needs correcting: the article has no separate "anti-patterns" section.** Unbounded error retries, unbounded token use and live processes blocking while they wait are three anti-patterns inferred from the article's paradigm. The table separates what the article states explicitly from what this note infers:

| Anti-pattern | What the article states | This note's inference (the constraint dudu adopts) |
| --- | --- | --- |
| Live process blocking while it waits | Zero tokens while asleep; approvals use deferred calls and do not block; one worker per inbox | Rewrite every "wait" as a timer or an event; **no process or turn may sit in place and wait** (§3.3, §3.5) |
| Unbounded token use | Keep always-loaded context lean, use prompt caching, compact or start fresh when a session gets too long | Set a token and duration budget per wake; when idle, **end the process**, not just compact (§3.1) |
| Unbounded error retries | The inbox is the source of truth, and work is retried after a worker crashes; a proper outbox can "recover from errors" | Retries must **be capped, back off, go to a dead-letter queue and escalate to a card**; the article gives no numbers (§5.5) |
| Calling the agent directly | Explicitly advised against: it causes concurrent runs and lost events | dudu already has a single typist; aligned |
| Slow webhook acknowledgement | Explicitly advised against | `queue.accept` returns a receipt first; aligned |
| Flooding the user | Start quiet, then earn attention | Merging, daily caps, quiet hours (§5.3) |
| Credentials inside the agent environment | Explicitly advised against; inject them through a proxy | Listed as a long-term item (§5.4) |

---

## 2. What dudu already does (verified in source)

| Primitive | dudu's current implementation | Evidence | Alignment |
| --- | --- | --- | --- |
| **Inbox: durability and status** | One append-only, segmented `MailboxStore` per endpoint, with a monotonically increasing `seq`. Statuses are accepted, typed, consumed, answered, failed, expired and superseded, with an attempts counter and crash recovery | [mailbox.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/messaging/mailbox.py) | ✅ |
| **Inbox: single worker** | Each endpoint has a `typist.lock` lease, so there is only one typist; Swarm members may not type into each other's terminals either | [typist.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/messaging/typist.py), `docs/design/cross-vendor-swarm.md` (Swarm branch) | ✅ |
| **Inbox: batching and idempotency** | The Deliverer waits until the PM is idle and then batches, with the idempotency key `batch:{slug}:{start}-{end}`; a batch that is being sent or whose outcome is unknown is neither superseded nor stacked on ("otherwise the event would be typed twice"); a wider batch supersedes an older one | [deliverer.py:306](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/events/deliverer.py), `look()` lines 517–518 | ✅ Matches the article's "batch into one run" |
| **Inbox: event-driven wake** | `run()` watches `conversation.jsonl`, the registration, the tasks/ directory and the urgent wake file (`deliver_wake`, which wakes on enqueue), plus a periodic reconcile that catches missed notifications; when idle it only refreshes the heartbeat and does not poll `hc get` | deliverer.py:223–304, [home.py:458](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/home.py) | ✅ |
| **Inbox: fast receipt** | The operation queue `Operations.accept` writes to SQLite and returns a receipt first, then runs the work in the background; `PROJECT_CONCURRENCY = 1`, `QUEUE_LIMIT = 128` | [operations.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/project/operations.py), [orchestration design §5.2](./orchestrator) | ✅ Matches "the handler acknowledges quickly" |
| **Memory** | The project conversation `conversation.jsonl`, the ledger `tasks/`, `decisions.md`, layered memory (types and topics), the Library, guided compaction (PreCompact plus `SessionStart[compact]`, which injects the on-disk truth), auto-dream | [rotation vs. compaction research](./rotation-vs-compaction), [auto-dream](./memory-consolidation), [launch.py:29–31](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/manager/launch.py) | ✅ The article's "write memory before compacting" is already done |
| **Permissions: hard guardrails** | `hook-pre-tool` rejects waits, sleeps, edits, background jobs and out-of-scope execution by a registered PM outright (#592); Agy's native hooks are wired in (#630) | [hooks.py:432, 532](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/hooks.py), `evidence/pm-rotation-monitor-exit` (rotation monitor evidence) | ⚠️ This is **blocking**, not yet **deferred approval** |
| **Permissions: question cards** | `update --status blocked --option` creates a card; the user's answer goes back into the project conversation and triggers delivery | `ledger/question.py` | ⚠️ Used when the PM asks the user; a worker's own native permission dialog still sits on a live terminal |
| **Sleep and wake (Swarm P2)** | Member runtime states are `working / waiting / stopped / killed`. At the end of a turn, `save_checkpoint` records `checkpoint_seq`; when idle longer than `idle_ttl_s` (default 600) with nothing pending and a resumable native session, `stop()` only ends the process and keeps the session, worktree and checkpoint; `can_cold_wake` checks the checkpoint generation; `wake` dedupes with `wake_attempt`: "when the scheduler sees the same unread post again, it must not start another process" | `dev/swarm-p4-monitor-ui:swarm/lifecycle.py`: `stop` at line 327, `reconcile` at line 509, `can_cold_wake` at line 624; `swarm/handoff.py:save_checkpoint` | ✅ **This is the article's sleep/wake, only applied to workers** |
| **Sleep (Quick)** | A QuickSession PTY idle longer than `quick.idle_ttl_hours` (default 12h) is killed and marked `hibernated_at`; it resumes automatically when a message is sent | [quick/service.py:1143](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/quick/service.py), `quick/store.py:21` | ✅ |
| **Throttling (early form)** | The occupation hint has `OCCUPATION_HINT_COOLDOWN_MS = 10 min`, so at most once every 10 minutes; when delivery has been backed up for 15 minutes, a single `deliver-stall` is logged | [turn_reducer.py:43](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/project/turn_reducer.py), deliverer.py:37 | ⚠️ Throttling rules are scattered; there is no unified outbox |

**In one sentence:** dudu's **messaging plane** (Inbox and Memory) is more detailed than the article requires, with four-state delivery, generation epochs and a guard against premature commits. The **runtime plane** (when the PM ends its process and when it is woken) exists only at the worker level (Swarm, Quick) and has not been extended to the PM.

---

## 3. Mapping pain points to root causes

### 3.1 A long-lived PTY bloats the context

- **Current state.** Since the 200k rotation was dropped, the PM has been "a fixed seat plus native compaction": `COMPACT_TOKENS = 200000`, and Claude pre-compacts when idle at `150_000` ([launch.py:29–31](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/manager/launch.py)). The seat process stays alive the whole time; field evidence shows a session that had run for more than a day and was still in the same generation (`evidence/pm-rotation-monitor-exit`, the rotation monitor evidence).
- **Root cause.** Compaction reclaims the **working set**, not the **runtime state**. The process never exits, so every wake carries "the last compaction summary plus every turn since". Context growth depends on wall-clock time, not on the number of events to handle. In the article's model, the input to each run is "always-loaded memory plus the triggering event" (a new session) or "the resumed session", and it is bounded. Also, Agy does not support configuring the compaction threshold or PreCompact (see the rotation vs. compaction research), so for an Agy PM there is no upper bound at all.
- **Gap.** The PM has no path for "end the process when idle, resume when an event arrives". The seat only swaps processes during rotation; see the module description of [seat.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/manager/seat.py): it hosts PM sessions one after another in a fixed terminal.

### 3.2 Service PTYs in the PM subtree block rotation

- **Chain of evidence.**
  1. The retirement loop ([rotation.py:544–595](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/project/rotation.py)) uses the condition `busy = not verified or not idle or (not force and background_work(...))`; without force, it needs **two idle checks in a row (`quiet >= 2`)** before it stops the old PM.
  2. `procs.background_work` ([procs.py:277](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/procs.py)) counts all of the following as "background work": every `shell-snapshots/snapshot-` Bash shell in the Claude subtree, and subcommands started directly by agy, codex or pi that are not in the same process group (only sidecars such as MCP, LSP and watchdog, plus `pm.py wait`, are excluded). It **cannot tell "work that will finish" from "a service that never will"**.
  3. The retirement wait limit is `RETIRE_WAIT = MAX_AGE = 3600` seconds ([seat.py:80](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/manager/seat.py), `rotation_marker.py:6`).
  4. In the field: the old PM (agy, whose seat started before #592 was merged) had **3 background HTTP services** under it. The fix "did not force-kill these services", and "a normal rotation still needs to see background work finish" (`evidence/pm-rotation-monitor-exit`, the rotation monitor evidence). The direct cause of the two quick cancellations was the monitor receiving SIGHUP, fixed in `b7d4e4f`. But as long as services hang off the PM subtree, a non-force rotation **will eventually fail with `end-session deadline expired`**.
- **Root cause.** The PM process **plays two roles at once: the "conversational brain" and the "process host"**. The article's "separate the brain from the hands" is not implemented here. Since #592, a new PM turn can no longer start background jobs itself (`deny_pm_selfwork("background")`), but old seats, engines without hooks and commands the rules do not cover still leave child processes behind, and the retirement logic can only wait passively for them to finish.

### 3.3 Blocking waits on a foreground clock.sleep

Two things need to be kept apart:

| Subject | Current state | Assessment |
| --- | --- | --- |
| **Waits started by the PM model** (`sleep N`, `pm.py wait`, polling) | #592 hard-rejects wait-type tools at the PreToolUse stage (`deny_pm_selfwork("wait")`); slow commands (`sleep ≥ 10s`, SSH, installs, full test runs) only warn by default | **Blocked, but with no replacement yet.** What the model really needs is "check in 15 minutes whether the worker has done anything" or "remind me tomorrow morning". After the rejection it can only end the turn and hope some other event comes along; it cannot **set a timer**. This is exactly the gap the article's Timers primitive fills. |
| **`ctx.clock.sleep` inside the harness** | The Deliverer waits in heartbeat-sized chunks with `change_waiter`, which is event-driven; the polling in `rotation.retire`, `seat` and `workers/send` runs in **background processes** and is bounded (for example `SEAT_POLL = 0.2`, `RETIRE_WAIT = 3600`) | It does not occupy a PM turn and counts as "scheduler polling" in the article's sense, so it is acceptable. But hour-long in-process polling like `retire` is in essence **a live process blocking while it waits**, and should become "a due event plus reconciliation" (P0, P1). |

**Root cause:** dudu can only "wake when an event arrives"; it cannot "wake at a given time". Every need with a time component (follow-ups, rechecks, stale reminders, daily reports) is either forbidden or depends on some live process counting the seconds for it.

### 3.4 No light reminder for discussions idle 24h, and no anti-flooding throttle

- The discussion session design ([repo-discussion-sessions.md](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/repo-discussion-sessions.md) §4) has `last_active_at`, auto-archiving based on last activity (D3 suggests 7 days), and "the due check runs on the owning machine and is rechecked under a lock". But there is **no scheduler to run such checks**, and **no delivery channel or throttling rules for reminders**.
- The design of the 24h stale reminder (D3/M4 in the #625/#626 design draft in the project conversation: "a merged reminder card when the PM main conversation has been idle ≥24h") still leaves two product questions open: **at most 1 reminder per project per day**, and **the granularity of "stop reminding me"**.
- Today's throttling is just two hard-coded cooldowns: 10 minutes for the occupation hint and 15 minutes for delivery backlog. There is no unified dedupe key, merge window, daily cap or quiet hours.
- **Root cause:** the Timers and Outbox primitives are missing. Using the PM model for timed patrols would need a live process and would pay for the context every time, which is exactly what the article argues against.

### 3.5 Live terminals sit and wait during human approval

- **Current state.** The Deliverer treats `trust / update / hook_review / mcp / permission / quota / auth` dialogs as **blocking dialogs** ([deliverer.py:40](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/events/deliverer.py) `_BLOCKING_DIALOG_KINDS`); while one is up it neither delivers nor types. A worker parked on a native permission dialog keeps its PTY and process occupied the whole time. When the PM asks the user through a question card, the PM itself can end its turn, but the worker being asked is still alive and waiting.
- **Root cause.** There is no "deferred tool call": an approval request is not yet a **persisted object**, so the process state is the only source of truth. In the article, a hook defers the call, the run ends, the session is saved to disk paused in the middle of the call, and the answer comes back as an inbox event that resumes it. Waiting costs no tokens and holds no process.

### 3.6 Summary of root causes

```mermaid
flowchart LR
  A[PM is a long-lived PTY process] --> B[Context grows with wall-clock time<br/>only compaction holds it back]
  A --> C[PM is also the process host<br/>services hang off its subtree]
  C --> D[Retirement waits for background work<br/>fails after up to 1h]
  E[No Timers primitive] --> F[Waits can only be blocked<br/>with no replacement]
  E --> G[24h stale check<br/>has nobody to run it]
  H[No Outbox primitive] --> I[Reminders lack dedupe, merging, caps<br/>only scattered cooldowns]
  J[No deferred approval] --> K[Live terminals sit waiting during approval]
  G --> I
```

---

## 4. Gap matrix by primitive

| Primitive | What the article requires | dudu today | Gap | Phase |
| --- | --- | --- | --- | --- |
| Inbox | Durability, dedupe, status, single worker, batching, fast acknowledgement | All present | Cold wake: when the PM is gone, the Deliverer exits after `DELIVER_GONE = 30s`, and **events do not bring the PM back up** | P4 |
| Timers | Durable timer table, a polling scheduler, due timers write to the inbox, never start a run directly | None | The whole primitive is missing | P1 |
| Memory | Store only what cannot be looked up, keep the always-loaded part lean, write to disk before compacting | Ledger, memory, Library, guided compaction | "Messages already sent" (reported.md) is not explicit, and reminder dedupe depends on it | P2 (folded into the outbox ledger) |
| Permissions: blocking | auto mode classifier | #592 plus Agy hooks | Mostly aligned | — |
| Permissions: deferred approval | A hook defers the call, the session is saved to disk, the answer resumes it as an event | Question cards cover only the PM | A worker's native approval sits on a live terminal | P3 |
| Permissions: credential proxy | A proxy outside the environment injects credentials | Workers inherit the host's environment variables and credentials | Missing entirely | Long term |
| Outbox | A dispatcher controls pacing, can recover, starts quiet | Writes straight to the conversation and notifications, scattered cooldowns | The whole primitive is missing | P2 |
| Runtime state | Zero tokens while asleep, short runs driven by events | Workers have it (Swarm, Quick); the PM does not | Missing on the PM side | P4 |

---

## 5. Phased rollout blueprint

Overall principle: **add the primitives first, then change the runtime state.** P0 through P3 do not change the fact that "the PM is a long-lived seat", and any step can ship on its own. P4 is the only step that touches the PM's runtime state, and it is rolled out gradually with a per-project switch.

### 5.1 P0: the PM holds no long-running child processes, and rotation tells services from work

| Item | Content |
| --- | --- |
| Architecture change | (1) **Move services out of the PM subtree.** Every long-running command (dev server, HTTP service, `watch`) is started in its own terminal with `helper start --exec --async` or `hc run --bg --no-parent`, and registered as a `service` record that hangs off the project instead of the PM process. `start_hc_retirement` has already shown that hosting via `--no-parent` works. (2) **Classify `background_work`.** Processes registered as `service` do not count as work; unregistered processes that have run longer than a threshold and are listening on a port are classed as "suspected services" and written into the retirement result, instead of a silent wait for the full hour. (3) **Retirement budget.** When a non-force rotation is waiting on suspected services, it **raises a question card** instead: "The old PM has N services: migrate / stop / force rotation", rather than waiting out `RETIRE_WAIT`. |
| Minimal MVP | Only (2) and (3): classification plus a question card. Foreground behavior stays the same; only "wait silently for an hour, then fail" becomes "visible at once, with choices". |
| Reuse | `procs.background_work`, `_BG_SIDECAR_RE`, `result(observed=…)` in `rotation.retire`, `QuestionCard`, `helpers/service.py` |
| Risks and trade-offs | Detecting a listening port needs `lsof` or a platform API, and platforms behave differently (Windows especially), so we can start by looking only at "run time plus not a sidecar". Migrating a service changes its parent process, so the Agents tree in Herdr has to change its display to match. |
| Acceptance checks | In an isolated ledger, start a rotation while the PM subtree has an HTTP service: a card appears within 10 seconds; after choosing "migrate", the service PID is unchanged, its parent terminal becomes the project's service terminal, the rotation succeeds and the epoch goes up by exactly one. |

### 5.2 P1: the Timers primitive

**Data model**, stored in `<PM_HOME>/projects/<slug>/timers.sqlite`, written the same way as `operations.py` and serialized by SQLite:

```text
timers(id, kind ∈ {follow_up, schedule, system},
       owner ∈ {pm, task:<id>, discussion:<id>, system:<name>},
       due_ms, rrule|interval_s|null, tz,
       payload_json, idempotency_key UNIQUE,
       state ∈ {armed, fired, cancelled, failed}, fired_through_ms, attempts, created_ms, updated_ms)
```

**The scheduler does not get its own process.** The Deliverer's `run()` is already a long loop that reacts to file changes. Each pass only needs to use `min(next_due - now, original timeout)` as its wait limit, with the existing `_wait_with_heartbeat` and `change_waiter`. When a timer is due, **one transaction** marks it `fired` (or, for a schedule, advances it to the next occurrence) and then `enqueue`s an `event.timer` into the PM mailbox with the idempotency key `timer:{id}:{occurrence_ms}`; the existing batching logic carries it into the next run. **A timer never starts a run directly**, as in the article.

**Missed firings:** if the Deliverer is not running (the PM has left, the machine is asleep), missed firings are sent on the next start. A follow-up is sent once; for a schedule, only the most recent occurrence is sent, and the number of skipped occurrences goes into the payload (`missed: n`) instead of one event per missed occurrence flooding the user.

**CLI and guardrails:** add `pm.py timer set --in 15m|--at <iso>|--every 1d --note "…" [--task <id>]`, `timer ls` and `timer cancel`. Add one line of guidance to the rejection message of `deny_pm_selfwork("wait")`: "To check back later, use `pm.py timer set --in …`". That gives the #592 block a replacement.

| Item | Content |
| --- | --- |
| Minimal MVP | Only `follow_up`, attached to the Deliverer, posting `event.timer` when due; the guardrail message steers the model toward timers. |
| Reuse | The Deliverer's `change_waiter`, `Envelope` and `idempotency_key`, the SQLite pattern in `Operations`, `Clock` (a controllable clock for tests) |
| Risks and trade-offs | There is **one Deliverer per project**, and it exits (after 30s) when the PM is gone. So P1 timers are only on time while "the PM seat is alive"; when the PM is gone, they are sent on the next start. Real "a timer can wake the PM even when it is gone" has to wait for P4, or for moving the scheduler up into the always-running dudu service (see §7 D2). Also, schedules need time zone and daylight saving semantics; the MVP does no rrule, only fixed intervals. |
| Acceptance checks | With a controllable clock, a due event is **delivered exactly once** (no duplicates across a Deliverer restart or two competing processes); nothing is delivered after cancellation; a missed firing is sent only once; calling `sleep 900` in a PM turn is rejected, and the message shows how to use timer. |

### 5.3 P2: the Outbox primitive (first user: the 24h stale reminder)

**Why a separate outbox:** messages "proactively sent to the user", such as reminders, daily reports and blocker summaries, are a different thing from replies in a PM turn. The replies are conversation; the proactive messages need **dedupe, merging, caps and quiet hours**. The article's advice is to start quiet, then earn attention.

```text
outbox(id, project, channel ∈ {conversation_card, notification, discord, push},
       topic_key,            -- merge key, e.g. "stale-discussions:project-a"
       dedupe_key UNIQUE,    -- e.g. "stale:d-42:2026-12-05"
       priority ∈ {urgent, normal, digest},
       body_json, not_before_ms, state ∈ {queued, merged, sent, suppressed, failed}, attempts, sent_ms)
outbox_policy(project, daily_cap, quiet_hours, digest_at, muted_topics[], muted_items[])
```

**Dispatcher rules:**

1. `urgent` (blocked cards, answers to the user's questions, failed merges) is **not subject to caps; it is only deduped**.
2. `normal` and `digest` are first merged into one card by `topic_key`, then checked against the daily cap and quiet hours. Anything over the limit is pushed to the next window, marked `suppressed` with a reason, so the UI can answer "why didn't you remind me".
3. Delivery failure: retry 3 times with backoff, then mark `failed` and report it in the next digest. **No unbounded retries.**
4. Reminders already sent are recorded by `dedupe_key`, which corresponds to `reported.md` in the article's memory.

**The full path of the 24h stale reminder (zero model tokens):**

```mermaid
sequenceDiagram
  participant T as Timers - system kind, daily scan
  participant S as Discussion service on the owning machine
  participant O as Outbox dispatcher
  participant U as Project conversation card
  participant P as PM
  T->>S: Due, scan the discussions of project-a
  S->>S: Recheck under lock that last_active_at ≥ 24h, nothing awaits an answer, no handoff is pending, not muted
  S->>O: enqueue(topic=stale-discussions:project-a, dedupe=stale:d-42:date)
  O->>O: Merge by topic, check the daily cap of 1 and quiet hours
  O->>U: One merged reminder card with exits continue / write up conclusions / create a task / archive / stop reminding
  U-->>P: Only when the user picks an exit that needs the PM is the PM woken by an inbox event
```

The key trade-off: **the harness generates the reminder card directly and does not wake the PM model.** In the article, timers write to the inbox and start a run, because the reminder content needs the model's judgment. The content of a stale reminder is fixed (title, how long it has been idle, exit buttons); having a model generate it only costs money and may flood the user. Only when the user chooses "create a task" or "send summary to PM" is the PM woken through the inbox. This also naturally meets the article's "start quiet".

| Item | Content |
| --- | --- |
| Minimal MVP | The outbox table plus a dispatcher (only the `conversation_card` channel at first), shipping the stale reminder: merged once per project per day, can be muted. The existing `pending_occupation_hint` cooldown moves into an outbox policy. |
| Reuse | Question card rendering (options, free text), the idle check and recheck under lock from §4 of the discussion design, the `notifications-pm-only` notification channel |
| Risks and trade-offs | Users are not bothered by "why didn't it remind me this time", but are very sensitive to flooding, so the defaults must be conservative (once a day, quiet hours 22:00–09:00). Across clients (desktop and phone), the outbox sends everything and each client only displays it, which avoids duplicate pushes. |
| Acceptance checks | With a controllable clock: 3 discussions in the same project go stale at the same time and only 1 card appears; the next one only appears the next day; muted items do not appear; during quiet hours delivery is pushed back; after 3 failed deliveries the item is marked `failed` and shows up in the digest. |

### 5.4 P3: deferred approval

| Item | Content |
| --- | --- |
| Architecture change | An approval becomes a **persisted object**: an `approval` record holds the requester, the tool, a summary of the arguments, a risk level and `expires_ms`. The requester's turn **ends at once**; the Outbox renders a card; the user's answer is delivered back to the requester's mailbox as `event.approval`. If the requester is already asleep (Swarm or P4), that event wakes it. |
| Two implementation paths | (A) **Harness level**: whenever a worker hits something that needs a human decision, it goes through `pm.py update --status blocked` (a question card). This covers every engine and works today; Swarm's `question()` already follows this pattern. (B) **Engine native**: the article says a Claude Code hook can defer a tool call and save the session. Feasibility, fields and each engine's level of support **were not tested in this study**; each engine needs to be verified before we wire it in. |
| Minimal MVP | Take path A: when the Deliverer detects a `permission`-type blocking dialog that has lasted more than N minutes, it creates a card "worker X is waiting for permission: approve / deny / hand to PM", **instead of letting it silently hold the terminal**. |
| Reuse | `classify_stuck_screen`, `_BLOCKING_DIALOG_KINDS`, `unblock_endpoint`, `QuestionCard`, Swarm's `question / finish_question` |
| Risks and trade-offs | Clicking "approve" on the user's behalf is itself granting the permission, so the card must spell out the tool and arguments, and only an authenticated client user may trigger it; the PM must not answer for the user. The default approval timeout must be defined (the article gives none); we suggest treating a timeout as a denial and notifying the user. |
| Long term | Credential proxy: workers no longer inherit host credentials, and outbound requests get credentials injected by a proxy on the dudu service side. This needs its own threat model and is out of scope for this note. |

### 5.5 P4: PM sleep and cold wake (changing the runtime state)

**Target shape:** the seat terminal (its address, the `hc parent` tree, its position in Herdr) **stays**; the agent process inside the seat **exits** when idle; when an event arrives, the seat **natively resumes** it. This does not conflict with the conclusion of [dropping rotation in favor of compaction](./rotation-vs-compaction). That study argued against "killing the process and starting a new session to reclaim the working set"; this proposal is "stop the process when idle and **resume the same session**", so session continuity is unchanged.

**State machine:** copied from the Swarm member lifecycle, dedicated to the PM.

```mermaid
stateDiagram-v2
  [*] --> working: event delivered
  working --> waiting: turn ends / save_checkpoint
  waiting --> working: new event, process still alive
  waiting --> dormant: idle ≥ idle_ttl with nothing pending, no background work, resumable
  dormant --> starting: inbox or timer event / user opens the project
  starting --> working: native resume succeeds, batch delivered
  starting --> waiting_user: resume fails, show card for new session plus handover / retry
```

**Preconditions for sleep** (all must hold, rechecked under lock, same as `swarm.lifecycle.stop`): no unfinished turn; no mailbox items in accepted or typed status; no background work in the PM subtree (this depends on P0); no pending rotation transaction; the native session can be resumed; `keep_warm` is not set.

**Wake path:** when the Deliverer sees the PM in `dormant` with a batch waiting to be delivered, it no longer exits after 30 seconds. Instead it submits a `seat.wake` operation to the seat, through `Operations` with an idempotency key, reusing Swarm's `wake_attempt` to prevent double starts. The seat brings the process up with `--resume <native_session_id>`, and once it is ready the existing delivery logic types the batch.

| Item | Content |
| --- | --- |
| Minimal MVP | Claude seats only (`launch_command` currently only allows Claude to resume; see [service.py:279](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/manager/service.py)); opt-in per project; `idle_ttl` defaults to **55 minutes** (see risk 1 below for why); Herdr and dudu-app show "PM asleep · wakes automatically on new messages". |
| Reuse | `swarm/lifecycle.py` (`stop`, `reconcile`, `can_cold_wake`, the wake dedupe in `enqueue`), `swarm/handoff.py:save_checkpoint`, the reclaim logic in `quick/service.py`, the start check in `seat.py` (`SEAT_START_WAIT`), `Operations` |
| Risk 1: cold cache cost | The prompt cache TTL is 1 hour; after that, a resume pays input cost for the full context again. We suggest **aligning** sleep with Claude's idle pre-compaction (`idleCompaction`, about 55 minutes): compact first, then stop the process, so a resume loads a compacted summary of about 15k and the cold-start cost is bounded. |
| Risk 2: first-response latency | Q1 of the orchestration design targets a receipt within 3 seconds and P95 < 10 seconds. A cold start plus resume may take more than 10 seconds. The `queue.accept` receipt can still be immediate, but the PM's first reply gets slower and needs to be measured. While the user is looking at the project page, the client can send a `keep_warm` heartbeat to postpone sleep. |
| Risk 3: multiple engines | Resume support in Codex, pi and Agy must be probed one by one with `capabilities(kind)["resume"]`; engines that do not support it **do not get sleep**. Do not fall back to "new session plus handover", because that would bring rotation back. |
| Risk 4: external dependencies | The Discord host, MCP connections and compaction hooks all need to be reattached after a resume, and this must be covered by regression tests. |
| Acceptance checks | In an isolated ledger: after idling to the TTL the process exits, the terminal address is unchanged, and the workers' `hc parent` is unchanged; then a worker report arrives, the PM is woken and handles it exactly once; two events arriving at the same time cause only one wake; when resume fails a card appears and no events are lost; full-day token usage is compared against an always-running control group. |

### 5.6 Cross-cutting: per-wake budgets and retry discipline

1. **Turn budget.** §5.4 of the orchestration design already has a 45-second soft budget and a 120-second hard budget. Add a **token cap per wake** on top: once it is exceeded, end the turn and write a digest instead of continuing to reason.
2. **Retry discipline.** The mailbox already has `attempts`, `failed` and `expired`; Timers and Outbox also need a cap (we suggest 3 attempts) and exponential backoff, with failed items going to a dead-letter queue and escalated to the user **as a card**. No component may retry without limit.
3. **Observability.** Track, per project per day, the number of wakes, the average tokens per wake, the share of time asleep and the number of suppressed floods, as the basis for judging whether P2 and P4 meet expectations.

---

## 6. How this connects to "project discussion sessions + 24h stale reminder"

| Need in the discussion design | Primitive that covers it | Notes |
| --- | --- | --- |
| Discussions sleep when idle (end the PTY, keep messages and the brief) | The same lifecycle as P4 (already proven in Swarm and Quick) | The discussion agent uses the same `waiting → stopped` as Swarm members; no third lifecycle |
| D3: auto-archive after N idle days, "the due check runs on the owning machine and is rechecked under a lock" | P1 `system` timer | One daily scan timer per owning machine; archiving goes through Operations with a `request_id` to stay idempotent |
| Merged reminder card for discussions idle ≥24h | P1 plus P2 | See the sequence diagram in §5.3; the reminder uses **zero model tokens** |
| The PM only steps in after "create a task / send summary to PM" | Inbox | A PM event only exists once the user picks an exit, which fits the discussion design's principle that "discussions do not pollute the PM context" |
| Write operations in a discussion that need human confirmation | P3 | The discussion agent itself is read-only; every exit that writes goes through client confirmation, the same pattern as deferred approval |

**Conclusion:** the stale reminder should not be built as a one-off special case of the discussion feature. It should be the first user of Timers and Outbox. Once P1 and P2 are done, P2 of the discussion feature (outcomes and archiving) can use them directly.

---

## 7. Decisions needed from the user

The recommended option comes first in each item.

- [ ] **D1 · Default policy for stale reminders.** We suggest at most 1 merged reminder per project per day, with quiet hours 22:00–09:00; "stop reminding" applies to a single discussion by default, and project settings offer a separate "off for this project". Alternatively, remind per discussion: more timely, but it floods the user when there are many discussions.
- [ ] **D2 · Where the timer scheduler lives.** We suggest putting it on each project's Deliverer for P1, which is the smallest change, with missed firings sent when the PM comes back; before P4, move it up into the always-running dudu service as a single global scheduler. Alternatively, put it in the always-running service from the start: best timeliness, but it means touching the service process and cross-machine routing.
- [ ] **D3 · Whether and how to turn on PM sleep.** We suggest making it opt-in per project, off by default; first try it with a Claude seat on one low-traffic project for two weeks, then look at the token and first-response data. Alternatively, turn it on by default: it saves more, but the risks of slower first responses and engine differences land on every project.
- [ ] **D4 · Default handling of human approval timeouts.** We suggest treating a timeout as a denial and notifying the user; alternatively, leave it pending after the timeout and remind once a day in the digest.

---

## 8. Method and unverified items

**Sources:**

- The full text of the article (fetched 2026-12-05).
- dudu `main` `d660dcf` source: `events/deliverer.py`, `project/rotation.py`, `procs.py`, `hooks.py`, `manager/seat.py`, `manager/launch.py`, `manager/service.py`, `messaging/mailbox.py`, `project/operations.py`, `project/turn_reducer.py`, `quick/service.py`.
- `swarm/lifecycle.py` and `swarm/handoff.py` on `dev/swarm-p4-monitor-ui`.
- Design drafts: `pm-orchestration-architecture.md`, `repo-discussion-sessions.md`, `cross-vendor-swarm.md`.
- Evidence: `evidence/pm-rotation-monitor-exit`, `evidence/rotation-sync-630`, `evidence/rotation-vs-compaction`.
- The records of #592 and #625/#626 in the project conversation.

**Unverified items:**

- No code was run, and no experiments were done on production seats.
- The exact fields and semantics of Claude Code's "hook defers a tool call", and the resume support of Codex, pi and Agy, were not tested.
- There is no data on P4's cold-start latency or token savings; the table states expectations, which need to be measured with the acceptance steps in §5.5.
- The only numbers the article gives are the cost comparisons (78% and about 40%); the polling intervals, caps, quiet hours and other values in this note are our suggestions, not the article's.
