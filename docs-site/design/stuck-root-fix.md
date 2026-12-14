---
title: "Fixing the orchestrator getting stuck, at the root"
editLink: false
---

# Fixing the orchestrator "stuck working" problem at the root: forensic review and root-cause architecture

::: info Design note (translation)
This is an English translation of a design note from the dudu repository; the Chinese original is on [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/pm-stuck-root-fix.md). Status today: **Implemented (workers on other machines are experimental)**. It records the plan and trade-offs at the time it was written, so parts may differ from how dudu works today. For how to use dudu, follow the other pages. "PM" in the text means the orchestrator.
:::

> **Status: Implemented.** Written 2026-11-25. Phases 0–6 were implemented one after another in late November 2026: the turn reducer and supervisor, occupation control, message routing and reporting, the recovery ladder, cleanup and worker supervision, and cross-machine transport. The cross-machine workers of phase 6 need `experimental.remote_workers` turned on; it is off by default.
> **Prior work**: `docs/design/pm-turn-and-delivery-reliability.md` (called "the previous design" below; task `#301`, commit `a70d24b`) already implemented `pm-turn.json`, `pm.py project send/interrupt`, UTC `at_ms`/`seq`, the activity line, 90-second / 300-second stall detection and `AsyncGate`. One day after it shipped, the user still reported that the orchestrator was "stuck working".
> **Terms**: In this note "orchestrator" corresponds to `pm` in code identifiers, file paths and CLI subcommands. All times are UTC; the `at` field in the ledger is the host's local time (UTC-5). In paths, `<ledger_home>` is the ledger root directory and `pmlib/` is `mods/pm-dash/skill/scripts/pmlib/`.
> **How evidence was gathered**: Read-only. Sources: the screenshot from the incident; `pm-turn.json`, `agy-transcript.json`, `conversation.jsonl`, `delivered.json` and `seat.json` under `<ledger_home>/projects/<slug>/`; the transcript of the orchestrator's current session (1244 lines, 162 turns); and the help text, interface definitions and read-only command runs of `hc` (herdr-core 0.1.22).

---

## 0. Conclusions first

**"Stuck working" mixes three different things (occupation, false stalls, real stalls), plus a message path attached to them. The previous design did not touch the one the user meant, got the most visible one backwards, and did half of each of the other two.**

| Category | What it is | Evidence | Previous design |
| --- | --- | --- | --- |
| **Occupation** | The orchestrator is alive and making progress, but it is doing the work itself in the foreground (reading code, writing briefs word by word, running commands), so the conversation is blocked | What the user's words actually meant (see 1.2). Over two days, 21 of 70 user turns took more than 60 seconds and 10 took more than 90 seconds. The turn in the screenshot took 71 seconds, 25 of them spent generating a brief word by word | **Not handled**: no budget, no measurement, no limit. Dispatch even requires the orchestrator to write the brief file first |
| **False stall** | The orchestrator is working normally, but the system says it is stuck, or cannot say what it is doing | All **11** "no progress for N minutes" events in the ledger since launch **were false alarms**. Not one true positive | **Backwards**: the stall clock hangs on the previous turn's timestamp; three read paths compute three different states; the activity line shows a command that has already finished |
| **Real stall** | The turn really stops making progress | Once on 11-23: the model stream was idle for 10 minutes and timed out, then 7 consecutive 503s; 13 minutes later the turn ended with no reply, and the user's question got no answer at all | **Alerts without acting**: shows two icons for the user to click; the interrupt result is not checked; when a turn ends in an error, nothing is left in the conversation |
| **Messages** | Something the user sent is reported as an error, duplicated or swallowed | Verified in code: when the backend answers "queued", the UI shows it as a red failure; if the user clicks retry, the orchestrator receives it twice. A message typed into the terminal but never read is silently cleared after 15 minutes | **Half done**: idempotent intake and writing to disk on the spot are right; after intake, nobody owns "was it read, was it answered" |

The root cause is not the thresholds. It is three structural problems:

1. **Observation**: heterogeneous signals (hooks, transcript, terminal state) are squashed into one scalar, `last_activity_ms`, which is then cut with two constant thresholds. The scalar is not bound to "which turn it belongs to", and it cannot tell what liveness evidence to expect while "generating", "running a tool" or "waiting on upstream".
2. **Writes**: `pm-turn.json` has five writers that do not know about each other (hooks, the transcript watcher, `project send`, the deliverer, the interrupt command), each with its own piece of local logic. Three readers then re-infer the state, each with different terminal information. The timing logic is scattered and cannot be tested as a whole: all of the timing behavior has only 8 unit tests, and one of them writes "a long command running for 305 seconds = stalled" as the expected result.
3. **Role**: the orchestrator is a serial LLM session. Whoever holds its foreground turn, the conversation waits for. The previous design read "stuck working" as "state desync", so it only made occupation visible. It did not make occupation smaller, and it did not let the user cut in or stop it at any time.

The root fix has four pillars, rolled out in phases 0–5, plus a phase 6 that extends to remote terminals and self-hosted workers (section 4):

- **A. Observation kernel**: one supervisor, one observation journal, one pure-function reducer. Turn identity is anchored on the turn boundaries the terminal reports itself. Each phase gets its own liveness contract instead of global constant thresholds. All readers read the same snapshot. When the supervisor's heartbeat has expired, the UI honestly shows "state unknown" and never extrapolates it into "stalled".
- **B. Occupation control**: give the orchestrator's foreground turns a budget and measure them. Provide "thin dispatch" so the orchestrator does not have to write briefs or diagnose in the foreground. The UI can stop it at any time, and a queued message says clearly "when it will see this".
- **C. Message lifecycle**: a message has a state all the way from "accepted" to "typed into the terminal" to "read" to "answered". There is a single typist. Messages not yet read are redelivered automatically when the session changes. A batch of worker reports counts as done when "this turn finished answering normally", not when it is "received".
- **D. Recovery ladder**: each kind of real stall has an automatic ladder that tries the least destructive step first (interrupt the stuck command → interrupt the turn and continue → a new session on a fallback model takes over → only then ask the user). Each step checks its effect, with a circuit breaker.

The acceptance checks are measurable (the four SLOs in 3.8), not "it doesn't look stuck any more".

---

## 1. Evidence: what actually happened

### 1.1 The moment of the screenshot (2026-11-25, UTC)

The screenshot (`paste-20261125-201849.png`) shows the orchestrator terminal: a run of `Read`/`Bash` calls, three blocks of thinking, and as the last line `Create(…/briefs/next/mention-history-threads.md)` with a spinning `Editing files...` below it. Compared step by step with the transcript:

| Time | What happened | Source |
| --- | --- | --- |
| 12:17:15 | The user sends "can't find it when I type @" from the UI | `conversation.jsonl` seq 106, `source: ui` |
| 12:17:16 – 12:17:46 | The orchestrator investigates on its own: reads the screenshot, runs `grep`, reads `model.js` and `main.js` (about ten thousand lines each), runs `grep` again. Four steps, each with a 5–9 second model round trip | Transcript steps 1204–1213 |
| 12:17:46 – 12:18:11 | **Generates the arguments of `write_file` (a 3.8 KB brief). For these 25 seconds the transcript has no new lines**, and the terminal shows `Create(…)` / `Editing files...`, which is what the screenshot shows | Step 1214 has `created_at` 12:17:46; the matching tool result line has `Created At` 12:18:11 |
| 12:18:13 – 12:18:21 | `pm.py new` + `dispatch` | Steps 1217–1218; two `thread` events in the ledger at 12:18:21 |
| 12:18:26 | The final reply is written to disk. **The whole turn took 71 seconds** | seq 107 |
| 12:19:24 | The user sends "carbon didn't fully fix the PM stuck-working problem" with this screenshot attached | seq 108 |
| 12:19:24 – 12:20:55 | The next turn takes **91 seconds**: reads the screenshot, reads two files, runs two commands, then spends **36 seconds generating a 5.5 KB brief word by word**, then dispatches | Steps 1220–1237 |

Conclusion: **in the screenshot the orchestrator was not stuck. It was writing a brief word by word in the foreground.** No foreground command in this turn took more than 9 seconds. The time went into "about 9 seconds of model round trip per step × 8 steps" plus "25 seconds writing a file".

There is no log of what the UI activity line showed at that moment (the UI does not write logs). Inferred from the code: during those 25 seconds the last transcript line was the result of the previous `grep`. The backend returns "the last finished tool" as the activity (`pmlib/project/turn_state.py:396-405`), and the frontend ignores `kind` and builds "Running \<summary> · \<turn duration>" (`mods/pm-project/model.js:2776-2810`). So while the terminal showed `Editing files...`, the UI said "Running grep … · 50s". This is an inference, not an observation.

### 1.2 What "stuck working" actually means

The phrase is the user's. In all three places it appears, the context is the same:

| Time (local) | The user's words | What was happening |
| --- | --- | --- |
| 11-22 00:35 | "I've noticed the Project's main conversation window often gets stuck on Bash?" Right after: "No wait, why is the PM main conversation doing the work?" | The orchestrator admitted it was running merge checks in the main conversation (up to 10 minutes), installing builds, and using `hc send` to wait for workers to go idle; "anything you send before it finishes, I can't receive" |
| 11-23 22:26 | "The PM still gets stuck working." With a screenshot: `• • •` at the bottom of the conversation, and the user's previous message still a translucent pending bubble | In those turns the orchestrator was investigating "why messages got lost" itself; single turns took 69–124 seconds and 6–14 steps |
| 11-25 12:19 | "carbon didn't fully fix the PM stuck-working problem." With the screenshot from this incident | See 1.1 |

All three mean the same thing: **the main conversation is taken up by work the orchestrator is doing with its own hands.** What the user wants is "when I say something, it picks it up right away". The background section of the previous design restated this as "the bottom of the conversation stays on `• • •` for a long time, double bubbles, missing echoes", and the problem definition slid from "occupation" to "state desync". The latter is real and should be fixed, but it is not what the user was talking about.

### 1.3 Numbers: this orchestrator's foreground occupation over two days

Step-by-step statistics over the current session transcript (11-23 16:13 to 11-25 12:21, 162 turns; "a turn" means all lines from one `USER_INPUT` up to the next, including self-woken continuation turns):

| | Turns | Median | p75 | p90 | ≥60 s | ≥90 s | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Turns started by the user | 70 | 40 s | 63 s | 109 s | 21 (30%) | 10 | 87 min |
| Turns triggered by worker reports | 92 | 19 s | 26 s | 44 s | 5 | 1 | 35 min |

Where the time went:

| Spent on | Total | Notes |
| --- | ---: | --- |
| Model generation (each step, from its start to the tool starting) | about 3460 s | 246 `run_command` steps averaging 9.2 s; 33 `write_file` steps averaging 21.4 s, longest 59 s (writing 4 briefs at once, 17 KB in total) |
| Tool execution | about 1720 s | Of which installing builds took 317 s and various `pm.py` commands about 600 s |
| Foreground commands over 20 s | 3 | The 11-22 rule "do not run slow commands in the foreground" mostly held |

Tool calls per user turn: median 3, p90 10, max 28. Only the last block of text in a turn reaches the conversation; before that, all the user sees is the activity line.

So today the main cause of occupation is no longer slow commands. It is **the orchestrator diagnosing on its own during user turns (many steps) and writing briefs word by word (long generation)**. The dispatch command requires a brief file to exist first (`pmlib/commands/dispatch.py:156`; with no file it reports `dispatch needs --brief <file>`), which means the process itself requires the orchestrator to write long text in the foreground.

### 1.4 "No progress for N minutes" events: all 11 were false alarms

Events with `source: pm-stall` in `conversation.jsonl`: the first appeared at 11-24 15:32, and there were 11 by the time evidence was gathered. Each was compared with the events before and after it:

| Feature | Result |
| --- | --- |
| When it fired | 10 fired 4–5 seconds after a worker report (`wake: true`); 1 fired after the user typed directly into the terminal |
| The "N minutes" in the event | 5, 9, 7, 5, 7, 10, 6, 10, 5, 19, 111, exactly equal to the gap **from the end of the previous turn to this wake** |
| Afterwards | All 11 were followed by a normal orchestrator reply within 14–43 seconds |

True positives: 0.

These events are not visible in the project conversation: no UI code under `mods/` references `pm-stall`, and the timeline renders only four kinds, `user` / `pm` / `decision` / `thread` (`model.js:1997-2068`). They just take up slots in the 200-event window. What the user sees comes through another path: when a stall is recorded, the phase in the file is set to `stalled`; the local UI watches the file, rereads it immediately, turns the activity line red with "Unresponsive for N minutes" and shows two icons, "interrupt / new session". It recovers 4–5 seconds later when the watcher reads a new line (this part is inferred from code; the UI does not write logs). If the user clicks as prompted, they interrupt a turn of normal work that has just started.

Across the whole transcript (including before launch), "woken after being idle ≥ 300 seconds" happened 48 times (22 by reports, 26 by user messages), so this is not a rare condition. Messages sent from the UI do not trigger the false alarm, because `project send` resets the timestamp (`turn_state.py:715-727`); every other path does.

Cause (verified line by line in the code):

1. After the deliverer sends a report batch into the terminal with `hc send`, it only advances the delivery cursor and **does not register a new turn** (`pmlib/events/deliverer.py:282-297`).
2. `agy` writes its transcript per "step": a line is appended only after a step finishes, and `created_at` is the time the step started. The `USER_INPUT` line appears only after the first step finishes. One measurement: the message was typed in at 12:19:24.8, and the watcher only read the line at 12:19:29.3 (`started_ms` in `pm-turn.json`), a lag of 4.5 seconds, matching the 4–5 second gap of the 11 false alarms.
3. During those 4–5 seconds the terminal state is already `working`, while `pm-turn.json` is still the `idle` left by the previous turn. For this combination the snapshot function computes the idle time directly from `started_ms` / `last_activity_ms` in the file (`turn_state.py:1152-1159`), and those values belong to **the previous turn**. If the previous turn ended more than 300 seconds ago, it immediately judges `stalled`.
4. Stall registration does not check the phase in the file. It writes a conversation event and sets the phase to `stalled` (`turn_state.py:1001-1023`). After that, `stalled` is sticky (`turn_state.py:1172`, `model.js:2779`) and is only cleared when the watcher reads a new line.

### 1.5 Real stalls: two in two days

| Time | What happened | Outcome |
| --- | --- | --- |
| 11-23 16:50:36 | The user asked "what's the progress". After the model request went out there was **no output at all for 10 minutes**; at 17:00:36 it reported `stream idle timeout (10m0s)`; the next 7 retries all failed with `503 No capacity available for model …`, and it gave up at 17:03:53 | **The turn ended with no reply.** The user's question got no answer, and the conversation had no explanation. The next user message was "continue", 7 hours later |
| 11-24 02:47:20 | A model request had no output for 151 seconds; at 02:49:51 it reported an upstream connection `EOF`, retried automatically and succeeded, and replied at 02:49:56 | Healed itself; the user waited an extra two and a half minutes |

Background figure: the transcripts of the last 60 `agy` sessions on this machine contain 57 `ERROR_MESSAGE` lines in total. Upstream errors are routine, not rare.

The worker side has two more incidents of the same kind, showing that "the message was typed in but not picked up" is a real class of problem: on 11-22 a merge approval never made it into a worker's conversation, and the worker sat idle for 7.5 hours without anyone noticing; on 11-25 05:37 an approval came back `started=false`, and this time the harness automatically handed it to a helper instead (the worker side already has a ladder; the orchestrator side does not).

### 1.6 Behavioral facts about `hc` (the parts this design depends on)

The following comes from `hc --help`, `hc schema` and read-only runs (hc 0.1.22):

| Fact | Source | What it means for the design |
| --- | --- | --- |
| `status` is a word the program reports itself through OSC 7501 (`idle`/`working`/`done`/`blocked`/`error`), with `msg`, `kind` (permission / question / auth) and `progress` | Interface definition `Status` | Turn boundaries and "waiting for confirmation" are declared by the program itself. This is the fastest and most uniform signal, but if the program hangs it stays on `working` forever |
| `status_ms`: when this word last changed | `Terminal.status_ms` | While `working`, it is **the start time of this turn**; no need to wait for hooks or the transcript |
| `turn`: "incremented each time the status leaves `working`" | `Terminal.turn` | It counts **finished turns**, not starts. The existing code uses `after_turn > pre_turn` to decide "the message got in" (`turn_state.py:859-865`), which cannot detect the "idle → start working" case |
| Rows from `hc ls` have only `address, agent, cwd, state, status (one word), turn, where`; `status_ms`, `foreground` and the status text are only available from `hc get` | Measured | `pm.py state` feeds the snapshot function with rows from `hc ls --all` (`pmlib/views/state.py:192,204-210`), so it gets neither the text nor the foreground process |
| `hc send`: first waits for a human to send or clear their draft (up to 60 seconds after the last keystroke), otherwise waits for about 3 seconds of quiet, then types; refuses when the program is `blocked` (unless `--force`); returns `started` (whether it entered `working` within a few seconds; null for programs that do not report status) | `terminal.send` | One `send` takes at least about 3 seconds, and over 60 seconds in the worst case; the existing `project send` gives it a 35-second timeout |
| `hc interrupt`: presses `esc` for programs that report status, otherwise `ctrl+c`, and **never escalates**; returns `outcome`: `stopped` / `exited` / `still_working` / `unknown` | `terminal.interrupt` | Whether an interrupt worked can be checked; the existing `interrupt_pm` ignores the return value (`turn_state.py:918`) |
| `hc read` reads the current screen text, about 15 milliseconds per call (8 measurements, 7–26 ms) | Measured | The screen can be sampled at low frequency as a liveness probe |
| A working Claude Code screen changes every second (timer and token count): 8 samples 1 second apart were all different; an idle `agy` screen gave 4 identical samples in 4 seconds | Measured | "The screen is changing" is a usable process-level liveness signal. Samples of `agy` and Codex while working have not been measured yet (see section 8) |
| The event subscription only pushes `created/lost/restarted/keep/finished/removed/status/turn/title/labels/size/doc` | `events.subscribe` | There is no fact like "time of last output"; output liveness can only come from sampling with `hc read` or from the raw stream of `attach --observe` |

---

## 2. Review: why the previous design did not fix it at the root

### 2.1 Defect list

The "Runtime" column: C = Claude Code, X = Codex, A = `agy`, P = `pi`.

#### False stalls and blind spots (the orchestrator is working, but the state machine says the wrong thing or cannot say)

| ID | Mechanism | Location | Runtime | Evidence / symptom |
| --- | --- | --- | --- | --- |
| **FS-1** | **Stale anchor**: when the terminal is already `working` but the file still holds the previous turn's `idle`, idle time is computed from the previous turn's `started_ms`/`last_activity_ms` | `turn_state.py:1152-1159`; `deliverer.py:282-297` does not register a new turn after delivery | A: every wake by a report, every time someone types directly into the terminal. C/X: background-command completion notices, slash commands and session-handover prompts are all classed as `other`/`rotate` and do not register a new turn (`pmlib/hooks.py:591-592,633-634`). P: all terminal and batch turns | 11/11 false alarms (1.4) |
| **FS-2** | **Sticky stall**: once `stalled` is written, it stays no matter what new evidence arrives | `turn_state.py:1018-1021,1172`; `model.js:2779` | All | After a false alarm the icons stay until the next transcript line appears |
| **FS-3** | **Three read paths, three truths**: the deliverer uses `hc get` (full data); `pm.py state` uses `hc ls` rows (only one status word); `pm.py project events` passes no terminal information at all | `deliverer.py:241`; `views/state.py:192,204-210`; `pmlib/commands/project.py:424` | All | The UI prefers the `project events` copy (`mods/pm-project/main.js:3888-3890`). That snapshot does not know what the terminal is doing: when the phase in the file is `idle` it is always `idle`, and the activity line is just three dots with no text, timer or icons; when the phase in the file is stale, it outputs from the old timestamp directly. The correction "leftover background work does not count as busy" does not apply on this path either |
| **FS-4** | **Blind spot within a step**: the transcript is written per step, so within one step (long thinking, long file generation) nothing changes on disk; the thresholds are a flat 90 s / 300 s for every case | `turn_state.py:59-60` | All (C's hooks also fire only after a step finishes) | The 25 s and 36 s in 1.1; the 59 s maximum in 1.3. Writing one long document crosses 90 seconds |
| **FS-5** | **Long tool = stalled**: hooks report no tool progress at all. `PreToolUse` only matches question and edit tools and does not touch turn state; `PostToolUse` is not registered | `mods/pm-dash/setup.py:27-37`; `hooks.py:271-312` | C, X | A unit test writes "`run_checks.py` running for 305 seconds = `stalled`" as the expected result (`tests/test_turn_reliability.py:290-321`) |
| **FS-6** | **The activity line describes the previous thing**: the probe returns "the last finished tool" as the activity (`kind: thinking` but carrying the old tool's summary), and the frontend ignores `kind` | `turn_state.py:396-405`; `model.js:2776-2810` | All | The terminal is writing a file while the UI shows "Running \<previous command> · \<turn duration>" (1.1) |
| **FS-7** | **`agy` closes the turn on any error**: an `ERROR_MESSAGE` (even "attempt 1 failed, retrying") ends the turn directly, and later tool activity does not change `idle` back to `working` | `pmlib/events/agy_watch.py:111-112,842-843`; `turn_state.py:580-581` | A | Transcript steps 52 and 489: after the error, the same turn kept working and replied normally |
| **FS-8** | **`agy` self-wakes have no start**: timers and background-task completions open a new turn with a `SYSTEM_MESSAGE` line, which the watcher does not recognize; a text-only intermediate reply is treated as final and closes the turn | `agy_watch.py:75-114,831-841` | A | 11 self-woken continuation turns in two days |
| **FS-9** | **The `Stop` hook carries no turn number**: the previous design required closing by `turn_seq`, but the implementation's `end_turn()` does not pass `expected_seq`; and `Stop` is an async hook | `hooks.py:656-657`; `setup.py:243-244`; `turn_state.py:603-612` | C, X | A late `Stop` from the previous turn sets the new turn to `idle` and takes away its cause |
| **FS-10** | **No `Stop`, no close**: there is no `Stop` when Esc interrupts, the process exits or it crashes (a code comment says so itself); there is no persisted correction; changing session, claiming, or restarting the seat do not reset `pm-turn.json` | `hooks.py:687-688`; in the whole repo only `turn_state.py` writes this file | C, X, P | The file stays at `working`. Whether the UI shows the activity line depends only on the terminal's current state, so this is invisible while idle. But the next time the terminal enters `working` without a new turn being registered, or the user sends a message that is still pending confirmation, this old timestamp is used directly to show "Unresponsive for N minutes" |
| **FS-11** | **The wrong transcript file is read**: it reads `agent_session.transcript`, while production writes the key `path`; and as long as `agy-transcript.json` remains in the project directory, every runtime first reads that `agy` transcript | `turn_state.py:1034-1049`; `pmlib/workers/sessions.py:46,65-69` | X: the transcript has **never** been probed, so any turn over 300 seconds is always judged stalled. C: read only by luck, when the path built from the session ID happens to exist. A project that once used `agy` and switched back to C/X reads a dead file | Verified in code |
| **FS-12** | **Background-process detection is dead code**: two call sites pass a process ID (an integer) to a function that only accepts a dict / object, so it always returns empty | `turn_state.py:1096-1100`; `deliverer.py:271-273`; `pmlib/procs.py:254-268` | All | Measured: `background_work(<pid>)` is always `[]`. Leftover background work can only be recognized by the English text `shells still running`, which means only Claude is supported. In every other case it can both cause false stalls and block batch delivery (`pmlib/events/policy.py:51`) |
| **FS-13** | **The frontend crosses thresholds on its own**: it extrapolates idle time with the local clock and judges `slow`/`stalled` itself | `model.js:2775,2779-2780` | All | As soon as the data is old (remote jitter, a read that hangs), the UI makes up "unresponsive" itself |
| **FS-14** | **One UI message counts as two turns**: `project send` increments `turn_seq` once, and the watcher / hook increments it again when it reads the same message | `turn_state.py:715-720,542-548` | All | Deduplication logic keyed on turn number, such as `stall_logged_seq`, has unstable semantics |
| **FS-15** | **`pi` only bridges the end**: the `agent_start` and `tool_execution_start` the design called for were not implemented | `mods/pm-dash/skill/scripts/pm_pi_compact.js:95-129` | P | Turns started by typing in the terminal or by batches have no start and no activity |
| **FS-16** | **The activity line's timer freezes**: the once-per-second tick is scheduled only once per full page render; its callback only notifies the conversation panel, and the panel's render does not schedule the next tick | `main.js:10518-10528` | All | From reading the code, the duration only jumps about every 10 seconds (once per poll), so it looks frozen. Commit `e10c7f0` changed the old self-renewing full-page notification to notify only the panel. Whether the host enables the child-entity mode has not been verified at runtime (section 8) |
| **FS-17** | **"Slow / unresponsive" shows the whole turn's duration**, not the time without progress | `model.js:2784` | All | A turn that has run for 40 minutes, with no progress in the last 5, shows "Unresponsive for 40 minutes" |

#### Real stalls (when it really is not progressing, detection does not rescue it)

| ID | Mechanism | Location | Symptom |
| --- | --- | --- | --- |
| **RS-1** | **Alerts without acting**: shows two icons, with no automatic step at all. The backend `interrupt_pm` ignores the `outcome` of `hc interrupt`, and `interrupted_ms` is written but never read; the frontend discards the results of the interrupt and new-session commands and swallows errors. The icons only appear when "slow / unresponsive"; after an interrupt click or a sent message the timestamp resets, so the icons vanish for 90 seconds, and the new-session icon waits another 300 seconds. Changing session does not reset `pm-turn.json`, so the turn the new session takes over may still show "unresponsive" | `turn_state.py:727,906-929`; `pmlib/terminals/hc.py:473-479`; `main.js:3892-3924`; `model.js:2792-2814` | If the user is not there, it stays stuck; after clicking interrupt, the user does not know whether it worked, and a failure shows nothing at all |
| **RS-2** | **Silent dead turn**: when a turn ends in an error with no reply, the state goes back to `idle`, nothing is left in the conversation, and nothing is retried | `agy_watch.py:842-843`; C/X register no hook for closing on failure | The first case in 1.5: the user's question vanished without a trace |
| **RS-3** | **An upstream hang can only wait for the program's own timeout**: `agy`'s stream idle timeout is 10 minutes; even if the 300-second check is right, it only alerts. For errors like insufficient model capacity (503), retrying the same model does not help | — | In the first case in 1.5, the only way out that would have worked was switching models |
| **RS-4** | **The supervision loop blocks itself**: the deliverer loop is single-threaded; a batch `hc send` waits synchronously for up to 180 seconds and an outbox `hc send` for 35 seconds; meanwhile `agy` transcript sync, stall checks and the outbox all stop | `deliverer.py:282-287`; `turn_state.py:978` | When someone leaves a draft in the orchestrator terminal, the conversation UI stops updating too |
| **RS-5** | **Nobody knows when the supervisor is gone**: stall registration and outbox draining run only in the deliverer; the deliverer exits the current loop when the terminal is offline; `state` and `project events` do not start it (the previous design required this); there is no heartbeat | `deliverer.py:241-249` | Readers keep extrapolating from the old file |
| **RS-6** | **No handling when the orchestrator does not pick up a message**: after `started=false`, only a regex on the error text decides between queueing and failing | `turn_state.py:853-904` | The worker side already hands the same problem to a helper automatically; the orchestrator side does not |

#### Message delivery

| ID | Mechanism | Location | Symptom |
| --- | --- | --- | --- |
| **MSG-1** | **"Delivered" is not "read"**: once a message is typed into the terminal it is recorded as delivered and written to the conversation. While the orchestrator is busy, it just sits in the input queue; the pending-match marker is silently cleared after 15 minutes | `turn_state.py:64,510-516,670-741` | If this turn is interrupted, crashes or the session changes, the message shows as sent in the UI but the orchestrator never saw it, and there is no hint at all |
| **MSG-2** | **Changing session does not carry over messages "typed in but not read"** | No `pm-turn` or outbox references in rotate / handover / seat / service under `pmlib/manager/` | Same as above |
| **MSG-3** | **A batch is "done when received"**: the hook / watcher acknowledges a batch as soon as it reads it; a redelivery is marked "this is a duplicate, do not process it again" | `pmlib/events/deliver.py:536-563` | If the turn handling the batch dies halfway, this batch of worker reports is lost for the orchestrator |
| **MSG-4** | **Two typists, mismatched timeouts**: both `project send` in the UI process and the deliverer call `hc send`, and the lease only covers user messages; `hc send`'s 35-second timeout is shorter than `hc`'s own draft wait of up to 60 seconds, and after the timeout the error text does not match the requeue regex, so it is thrown as a rejection | `turn_state.py:72-76,853,904`; `hc.py:245-255` | When there is a draft in the orchestrator terminal, sending from the UI reports an error instead of queueing |
| **MSG-5** | **The backend says "queued", the frontend treats it as a failure**: when `project send` returns `status: "queued"` the frontend throws directly, then classifies the error with regexes; when the reason is `inflight`, `fifo`, `starting` or `pm is error`, no regex matches and it takes the failure branch | `main.js:3878-3880,4460-4462`; `model.js:2892-2894`; `turn_state.py:818-835` | A red "Not sent: fifo", the draft is restored and the bubble leaves the local queue, while the copy in the backend outbox is delivered anyway. If the user clicks retry, a new `msg_id` is generated and **the orchestrator receives it twice**. This always happens while the orchestrator is changing session (`starting`), which is exactly the case that edge case 10 of the previous design promised to solve |
| **MSG-6** | **Sending the same words a second time within 60 seconds gets cancelled out by the first message's log line**: text-based matching does not exclude events that carry a different `msg_id` | `model.js:1226-1233,1272-1282` | The second bubble disappears immediately, and if its delivery later fails there is nowhere to show it |
| **MSG-7** | **Two cases bypass `msg_id`**: a message over 60 KB; or an error text containing something like `unrecognized arguments`, misread as an old backend, after which everything goes through bare `hc send` until the project is switched | `main.js:3858-3884`; `model.js:4193-4197,4531` | Back to the non-idempotent path from before the previous design |
| **MSG-8** | **The send queue's latches are not all in place**: `flushQueue` still uses a boolean lock, and its 50-second escape hatch does not fire on its own; `pm-list` and `pm-nav` still use bare boolean locks with calls that have no timeout | `main.js:4132-4150,4314`; `mods/pm-list/main.js:90-95`; `mods/pm-nav/main.js:129-134` | If one call never returns, later bubbles stay "queued" forever and the sidebar data freezes |

#### Occupation

| ID | Mechanism | Symptom |
| --- | --- | --- |
| **OCC-1** | There is no concept of a "foreground budget": no measurement, no feedback, no limit; only one sentence in the playbook and two memory entries | The rule relies on the model's self-discipline, and it slipped back even after being laid down twice |
| **OCC-2** | Dispatch requires a brief file first, so the orchestrator can only write it word by word in the foreground | 33 file writes, averaging 21 s, longest 59 s |
| **OCC-3** | When the user reports a problem, the orchestrator first diagnoses it itself, then dispatches | p90 of 10 steps per user turn, about 9 s per step |
| **OCC-4** | Silent whole turn: only the final reply reaches the conversation; the activity line updates per step and can be wrong (FS-6) | What the user faces is 40–110 seconds of `• • •` |
| **OCC-5** | The user can neither cut in nor stop it: `agy` queues mid-turn input until the end of the turn and merges it; the UI only offers the interrupt icon when "slow / unresponsive" | `model.js:2792-2813` |

#### Tests

| ID | Mechanism |
| --- | --- |
| **TST-1** | All turn timing behavior has only 8 unit tests in `test_turn_reliability.py`; the mapping from hooks to `pm-turn.json` has no assertions at all; one test writes a false stall as the expected result; the test doubles do not simulate `status_ms` or turn boundaries; there is no test that "replays a real timeline" |

### 2.2 What each of the four runtimes can see today

| | Turn start | Turn end | Within a step | Current blind spots |
| --- | --- | --- | --- | --- |
| **Claude Code** | `UserPromptSubmit` (only for the user / batches / other agents' messages) | Only `Stop` (async, no turn number) | Nothing (hooks do not report tool progress, and the transcript is often not read) | FS-1, 5, 9, 10, 11 |
| **Codex** | Same as above | Same as above | Nothing (the transcript has never been read) | Same as above; FS-11 is the worst |
| **`agy`** | `USER_INPUT` appears in the transcript (one step late) | A text-only reply or any error line appears in the transcript | Nothing (written per step) | FS-1, 4, 7, 8 |
| **`pi`** | Only messages sent from the UI | The bridged `agent_end` | Nothing | FS-15 |

What they have in common: **no runtime uses the turn boundaries the terminal reports itself (`status` / `status_ms`) to give a turn its identity**, and none can tell, within a step, "generating" from "running a command" from "hung".

### 2.3 What to keep from the previous design

`msg_id` idempotent intake and writing to disk on the spot, `seq`/`at_ms`/`server_now_ms`, the outbox, ordered line matching for merged messages, `AsyncGate`, `python.js` caching only resolved results, and incremental log reads triggered by terminal state edges. These solve "messages and display out of sync"; the direction is right, and this design builds on them.

---

## 3. Root-cause architecture

### 3.1 Invariants

Implementation and review both go by these ten:

| ID | Invariant |
| --- | --- |
| **I1** | Every clock belongs to one specific turn. Turn identity comes from the boundaries the terminal reports itself; when the turn changes, every timer restarts from the start of the new turn |
| **I2** | No "stalled" without positive evidence. "Saw no progress" and "saw that it is not moving" are two different things; the former can only be "unknown" or "slow" |
| **I3** | At any moment all readers see the same state. Readers only read the snapshot; they do not re-infer |
| **I4** | The snapshot's freshness is explicit. When the supervisor's heartbeat has expired, the state is "unknown" and the supervisor is started; nothing is extrapolated |
| **I5** | The turn state machine is a pure function whose input is a sequence of observation records. Any incident can be exported, replayed and asserted on |
| **I6** | Only one process types into the orchestrator terminal |
| **I7** | An inbound item (a user message or a report batch) stays the system's responsibility until it "has been read and that turn finished answering normally"; any failure along the way puts it back to pending |
| **I8** | Each kind of real stall has a written recovery ladder; each step checks its effect; automatic recovery has a limit on attempts |
| **I9** | The orchestrator's foreground time is a measured, budgeted resource; going over budget is an event, not a feeling |
| **I10** | The user can stop it at any time, and always knows what state their message is in and when it will be seen |

### 3.2 Liveness signals: none of them is "the true signal"; each gets its own job

| Signal | What it can prove | What it cannot prove | Latency | Cost | Coverage |
| --- | --- | --- | --- | --- | --- |
| **Terminal state** (`hc`: `status`, `status_ms`, `turn`, pushed) | Turn start / end / waiting for confirmation, as declared by the program itself | Still `working` when the program hangs; what is happening inside the turn | Milliseconds | Subscription, near zero | Every program that reports 7501 |
| **Step-level evidence** (new transcript lines; plus hooks for runtimes that have them) | A step finished; what tool or error the step had; the final reply | Anything within a step | Equal to the step's duration | File notification + tail read | C, X, A; P through the bridge |
| **Screen changes** (whether the text digest from `hc read` changes) | The process is alive and its event loop is turning | Whether upstream is producing tokens (a spinner is not generation) | Sampling interval | About 15 ms per sample | Every program with a terminal UI |
| **Screen text hints** (optional per-runtime parsing: retry banners, token counts, confirmation dialog titles) | Bonus evidence such as "on retry N" or "token count rising" | Parsing gets brittle across versions; **it can only add credit, never be the basis for an alert** | Same as above | Same as above | Adapted runtime by runtime |
| **Process tree** (`ps`) | Whether the foreground tool's child process exists, how long it has run, whether its CPU time is rising; whether background leftovers remain after the turn ended | Anything about the model request | Sampling interval | One `ps` | All |

How the jobs split:

- **Turn boundaries belong to the terminal state.** It is the fastest, uniform across runtimes, and it is what the program says itself. Boundaries from hooks and transcripts only add "why it started" and "how it ended".
- **Progress belongs to step-level evidence.**
- **Whether the process is alive belongs to screen changes.** This is the only signal that can speak within a step, and the only one that can give positive evidence of "it stopped moving".
- **Tool state belongs to the process tree.**
- The screen probe is only on when needed: only in a working phase, and only after step-level evidence has been quiet for more than 10 seconds, does it sample every 5 seconds. In the normal case of a turn lasting tens of seconds, it hardly samples at all.

"Cannot be faked" holds only for "the process is alive". There is no single unfakeable signal for "making progress": when the upstream stream is cut, the spinner keeps spinning (the first case in 1.5). So progress can only be bounded by "phase contracts": each phase states what evidence should keep appearing, how long without it is suspicious, and how long counts as stalled (section 3.5).

### 3.3 Supervisor, observation journal, reducer

```
          Sampling (read-only)                    Reduction (pure function)                 Execution (side effects, supervisor only)
 ┌─ Terminal state (hc subscribe / hc get) ─┐                                               ┌─ Typing (single typist)
 ├─ Hooks (C/X), bridge (P) ────────────────┤                                               ├─ Recovery ladder (interrupt command / interrupt turn / continue / new session)
 ├─ Transcript tail (per-runtime adapter) ──┼─▶ Observation journal ─▶ reduce(state, obs) ─▶┼─ Incident line in the conversation (one per incident, updated in place)
 ├─ Screen digest (hc read, on demand) ─────┤   (append-only)          │                    └─ Occupation hint (attached to the next inbound item)
 └─ Process tree (ps, on demand) ───────────┘                          ▼
                                                           pm-turn.json v2 (snapshot) ◀── every reader reads only this
```

**No new long-running process.** The supervisor is the existing per-project deliverer process (`pm.py deliver`): it already has an exclusive lock, a keep-alive entry point, and wakes on file / terminal changes. What changes is its internal structure:

- **Observation journal** `projects/<slug>/pm-turn-journal.jsonl`: append-only, one line per record, `{"t": <UTC ms>, "src": "...", ...}`. Writers: the supervisor's own sampling, hook processes, `project send` (accepting a message), `project interrupt` (user intent). Hooks no longer change the state directly; they only append an observation. Appends happen under `pm-turn.lock` (the same as the existing `append_event` appending under a lock), and the lock is held only for one small write. The screen and process probes record only **changes** ("stopped changing", "changing again"), not every sample. The file rotates at 1 MiB, keeping the two most recent.
- **Reducer** `pmlib/project/turn_reducer.py`: `reduce(state, obs, cfg) -> state` and `tick(state, now_ms, cfg) -> (state, due_actions)`, with zero IO. Whoever holds `pm-turn.lock` can reduce the unreduced part of the log into the snapshot (the snapshot records `journal_offset`). Reduction is deterministic, so the result is the same no matter who does it. **Only the supervisor may execute actions.**
- **Snapshot** `pm-turn.json` v2 (section 3.4).
- **Heartbeat** `projects/<slug>/pm-turn.beat`: the supervisor `utime`s it once per loop instead of rewriting a large file. Readers use its modification time to decide whether anyone is maintaining the snapshot.
- **The supervision loop must never wait synchronously.** Typing, interrupting and `ps` are all started as child processes whose results are polled; no single step in the loop may take more than 2 seconds synchronously. This directly removes RS-4.

**Reader contract** (`pm.py state`, `pm.py project events`, the UI):

1. Take the lock, reduce the unreduced log, read the snapshot.
2. Heartbeat within 10 seconds: return the snapshot as is, with `supervised: true`.
3. Heartbeat expired: call `ensure_running` once; do one degraded direct read (one `hc get`) and use only the terminal state word to give `working`/`idle`/`blocked`, with `health: "unknown"` and `supervised: false`. **Compute neither slow nor stalled.**

From now on the three read paths go through the same function with the same input, so FS-3 no longer exists.

### 3.4 Turn identity, anchoring rules and snapshot structure

**Turn identity** `turn.id = <terminal>:<foreground pid>:<hc turn + 1>`. When the terminal or the foreground process ID changes (new session, seat restart), the whole turn state is reset. This also closes the "changing session does not reset" part of FS-10.

**Anchoring rules** (four rules in the reducer, all testable with tables):

| Rule | Condition | Action |
| --- | --- | --- |
| **T1 Open turn** | The terminal is observed as `working`, and `(turn, status_ms)` differs from the current turn in the snapshot | Open a new turn: `started_ms = status_ms`, and clear all evidence and timers of the previous turn. The cause is assigned from the inbound queue: whoever owns the most recent "typed in" item before `status_ms`; if there is none, it is `self` (self-wake). **No need to wait for hooks or the transcript.** |
| **T2 Early open** | The typing result is `started=true`, or the `UserPromptSubmit` hook arrives first | Enter `submitted` and wait for T1 to confirm; merge when T1 arrives, without counting a second turn (removes FS-14) |
| **T3 Close turn** | The terminal leaves `working` (to `idle`/`done`/`error`); for runtimes with hooks, an earlier `Stop` also counts | End this turn and set its outcome: there is a final reply → `replied`; there is an interrupt action awaiting verification → `interrupted`; the last step-level evidence is an error or the terminal is `error` → `errored`; otherwise `silent`. A late `Stop` is discarded if the turn number has changed (removes FS-9) |
| **T4 Leftovers are not a turn** | The terminal is still `working`, but this turn's closing evidence (`Stop` / final transcript state) has been seen, and the process tree shows only background child processes | The phase is `idle`, with `bg_shells` recorded separately. Decided by the process tree, not by English text (removes FS-12) |

An error line no longer means the turn is closed (removes FS-7): `agy`'s `ERROR_MESSAGE` and Claude's retry notice are just one piece of step-level evidence; T3 decides whether the turn closes.

**Snapshot structure** (`pm-turn.json` v2, illustrative; fields with the same names as in v1 are kept, see the compatibility notes in 4.8):

```json
{
  "version": 2,
  "journal_offset": 48213,
  "session": { "terminal": "t12", "agent_kind": "agy", "fg_pid": 48291 },
  "turn": {
    "id": "t12:48291:455",
    "phase": "generating",
    "health": "ok",
    "cause": { "kind": "user", "msg_ids": ["u-…"], "batch": null },
    "started_ms": 1795609035000,
    "phase_since_ms": 1795609066000,
    "evidence": {
      "hc":   { "state": "working", "status_ms": 1795609035000, "obs_ms": 1795609081000 },
      "step": { "last_ms": 1795609066000, "count": 5 },
      "pty":  { "changed_ms": 1795609080000, "frozen_since_ms": 0, "hint": "" },
      "proc": { "tool_pid": 0, "cmd": "", "since_ms": 0, "cpu_ms": 0 }
    },
    "activity": { "kind": "generate", "tool": "", "summary": "", "since_ms": 1795609066000 },
    "budget":   { "soft_ms": 45000, "hard_ms": 120000, "over": false }
  },
  "last_turn": { "id": "t12:48291:454", "outcome": "replied", "duration_ms": 71000,
                 "split": { "generate_ms": 52000, "tool_ms": 19000, "steps": 8 } },
  "inbox": [
    { "id": "u-…", "kind": "user", "state": "consumed", "accepted_ms": 0, "typed_ms": 0, "consumed_ms": 0, "attempts": 1 }
  ],
  "incident": null,
  "bg_shells": { "count": 0, "commands": [] }
}
```

`phase`: `idle` / `submitted` / `generating` / `tool` / `waiting_upstream` / `blocked` / `recovering` / `starting` / `offline`.
`health`: `ok` / `slow` / `suspect` / `stalled` / `unknown`. `slow` is a neutral notice; `suspect` means probing has been stepped up; only `stalled` triggers recovery.

`activity` describes only **the current phase**: in `generating`, `kind` is `generate` and there is no tool name; only in `tool` are there a tool name and summary, and `since_ms` is when that tool started (removes FS-6).

### 3.5 Phase contracts

These replace the two global constants, 90 s / 300 s. Defaults live under `pm.turn` in `config.json` and can be overridden per project.

| Phase | Entered on | Evidence that should keep appearing while healthy | Slow (notice only, neutral color) | Suspect (probe more often) | Stalled (triggers recovery) |
| --- | --- | --- | --- | --- | --- |
| **`submitted`** typed in, waiting for the turn to open | Typing succeeded | The terminal enters `working` within 8 seconds | — | 8 s: read the screen once, recognize a confirmation dialog / draft | Still no turn after 20 s → type W6 |
| **`generating`** the model is thinking or producing text | Turn opened; the previous step's tool result was written | The screen changes at least every 5 seconds, and the next step-level evidence appears within budget | 75 s without a new step: show "Writing a long piece · duration" | Screen unchanged for 20 s in a row: switch to sampling every second to double-check | Screen unchanged for 45 s in a row → W5; a known retry banner appears on screen → move to `waiting_upstream`; 240 s without a new step and no bonus evidence → W1 |
| **`tool`** running a tool | A tool-call line appears in the transcript / a foreground child process appears in the process tree | The child process exists | Over the foreground command soft budget (30 s by default for the orchestrator): show "Running X · duration" and record one occupation | Child process present, CPU time not rising for 60 s, screen unchanged for 60 s: mark "may be waiting for input" | Suspect for 120 s, or over the hard budget (180 s by default) → W4 |
| **`waiting_upstream`** the program is retrying on its own | Step-level evidence or a screen hint says "retry N" | The retry count is moving | Show "Model service retrying" right away, truthfully | — | The program gives up (turn closes with outcome `errored`) → W2; lasts 5 minutes → W1 |
| **`blocked`** waiting for confirmation | Terminal state `blocked` | — | Show "Waiting for you in the terminal" right away, with the dialog type | — | Known-safe dialogs are answered automatically by policy; the rest notify the user (W3) |

Where the numbers come from: over two days, the longest single model generation step took 59 seconds, so the 75-second "slow" line leaves a margin; 240 seconds is 4 times the longest observed value, and clearly shorter than `agy`'s own 10-minute stream idle timeout. The two stall lines in `generating` are different in kind: an unchanged screen is **positive evidence** (the process has stopped moving), so 45 seconds is enough; no new step is only **missing evidence**, so it gets 240 seconds and does not fire when there is bonus evidence (for example, a token count rising on screen).

Looking back at the incidents with this table: the 25-second and 36-second file writes in 1.1 are `generating / ok` all the way; for the 11 wakes in 1.4, T1 opens a new turn as soon as the terminal enters `working`, and no timer crosses a line; the first case in 1.5 enters the W1 ladder at 240 seconds instead of waiting idly for 13 minutes.

### 3.6 Recovery ladder

Seven kinds of real stall, one ladder each. The principle: **tell first, then take the least destructive step, check its effect, go up one level only if it did not work, and only come to the user last.**

| Type | What it is | How it is recognized | Ladder (escalating step by step) |
| --- | --- | --- | --- |
| **W1 Upstream hang** | The model request produces no tokens while the program keeps spinning | `generating` with no new step for 240 s, the screen changing, no bonus evidence | ① The activity line shows "Model service not responding" → ② interrupt this turn and check `outcome == stopped` → ③ continue (see below) → ④ if it fails again, move to W2 |
| **W2 Dead turn** | The turn ended in an error with no reply | Turn outcome `errored` or `silent`, and the cause is a user message or a batch | ① Write an incident line in the conversation, "This turn was aborted because of \<error summary>; retrying" → ② continue after 20 s → ③ continue once more after 90 s → ④ a new session on the fallback profile takes over (model-capacity errors jump straight to this step) → ⑤ notify the user |
| **W3 Waiting for confirmation** | Permission / trusted directory / upgrade prompt / question dialog | Terminal `blocked` and its `kind` | ① Answer automatically when the dialog is known to be safe and policy allows it (reusing how `pmlib/terminals/tui.py` handles workers) → ② show it on the activity line and notify the user. **Not a stall, and not an incident** |
| **W4 Command hung** | The foreground command is waiting for input or has exceeded the hard budget | Suspect / hard budget in the `tool` phase | ① Touch only this command: send `SIGINT` to the command process and its descendants, `SIGTERM` after 5 s, `SIGKILL` after another 5 s. The command returns as failed, and **the turn continues on its own**. Signals cannot be sent by process group: the foreground command is in the same group as the agent itself (this is exactly how `procs.py` decides a command is in the background: "a different group") → ② only if the command cannot be killed, interrupt the whole turn → ③ continue, explaining "Foreground command X exceeded Ns and was interrupted; run long commands in the background or delegate to a helper" |
| **W5 Process not moving** | The screen stays unchanged while the state is `working`, or the foreground process is no longer the program | Screen probe / `hc`'s `foreground` | ① First read the screen and classify it: if it is a confirmation dialog that did not report status, move to W3 (pressing Esc would count as declining it); otherwise interrupt and check; `still_working` → ② restart the session in the same seat and take over from the ledger → ③ notify the user |
| **W6 Not picked up** | Typing succeeded but no turn opened | `submitted` for 20 s | ① Read the screen and classify it: a confirmation dialog moves to W3; if there is a draft, wait; otherwise ② press Enter once more → ③ type the same item again (same `id`, idempotent) → ④ notify the user |
| **W7 Supervisor down** | The heartbeat has expired | Noticed by a reader | The reader starts it. If the lock is held but the heartbeat has been expired for more than 60 s, end the process whose ID is recorded in the heartbeat file, then start it again. This does not go through an incident; the reader does it directly |

**Continue** means typing a prompt with a fixed prefix into the terminal, not sending the original message again (the original message is already in the session context):

> `[from pm.py supervisor]` The previous turn was interrupted before replying (reason: \<one sentence>). The user's message has not been answered yet: "\<summary>". First run `pm.py status` to check what actions are already done, then continue replying without repeating completed actions.

When the cause is a batch, the batch of reports is instead put back to pending and redelivered. The batch header says "delivery N, last processing was interrupted", and the "duplicate, do not process" suppression is removed (G5 in 3.7).

**Execution and limits:**

- The incident object `incident = { id, class, turn_id, stage, opened_ms, next_due_ms, actions: [...] }` lives in the snapshot, and the supervisor advances it one level per loop according to `next_due_ms`. The ladder is a data table, not branches scattered around the code.
- Every action is checked: an interrupt by the `outcome` of `hc interrupt`; a signal by whether the process is still there; a continue by whether a new turn opened; a session change by whether the new session is ready. Only a failed check escalates.
- Circuit breaker: at most 2 automatic interrupts per turn; at most 1 automatic session change per project in 30 minutes; once the cap is reached, only notify the user.
- The strength is configurable: `pm.recovery.auto` is `off` (notify only) / `safe` (default: W4's signals, W5, W6, W2's continue, and W1's interrupt and continue) / `full` (also includes automatically switching to the fallback model). See decisions D1 and D5 in section 7.
- Each incident has exactly one line in the conversation, updated in place by `key`; incidents that recover automatically within 60 seconds collapse into "Auto-recovered". There are no more one-line-each-time events like "no progress for N minutes".

### 3.7 Message lifecycle and the single typist

```mermaid
stateDiagram-v2
    [*] --> accepted: project send / new batch (persisted, with id)
    accepted --> typed: supervisor types it into the terminal (hc send succeeds)
    accepted --> accepted: terminal waiting for confirmation / draft present / session changing (waits in place, UI shows the reason)
    typed --> consumed: this item appears in a hook or the transcript
    typed --> accepted: session changed / W6 decides it was not picked up (retype, same id)
    consumed --> answered: the turn that read it ends as replied
    consumed --> accepted: that turn ends as interrupted / errored / silent (attempts + 1, goes to W1/W2)
    answered --> [*]
    accepted --> failed: attempts reach the limit
    failed --> [*]: UI marks it red, can be resent by hand
```

Guarantees:

| ID | Guarantee | How |
| --- | --- | --- |
| **G1** | Acceptance comes before any side effect | `project send` does only two things: under the lock, it writes the message into `inbox` (idempotent dedup reuses the existing `recent_msg_ids`) and writes the conversation log, then it returns. This UI call drops from "up to 35 seconds" to tens of milliseconds |
| **G2** | Single typist | User messages, continue prompts and report batches all go into the same `inbox`, and the supervisor types them in by priority "user > continue > batch". When the supervisor's heartbeat has expired, `project send` first starts it, and only types the message itself if the supervisor is not up within 3 seconds (reusing the existing lease), so a supervisor failure never stops a message from being sent |
| **G3** | "Read" is an explicit state | Reuse the existing text matching and ordered line matching for merged messages (`consume_ui_prompt`), but a successful match must be recorded as `consumed`. An unmatched item is no longer silently cleared after 15 minutes; instead it enters W6 20 seconds after the orchestrator next goes idle |
| **G4** | Changing session carries over unread messages | When the session identity changes, every item that is `typed` but not `consumed` goes back to `accepted` and is retyped once the new session takes over; items that are `consumed` but not `answered` are written into the handover summary under "unanswered user messages" |
| **G5** | A batch is fully processed at least once | A batch's completion condition changes from "the hook received it" to "the turn that processed it ended as `replied`"; otherwise it goes back to pending for redelivery, up to 3 times, after which it is recorded as an event that needs the user |

Batches are only typed in while the orchestrator is idle (reusing the existing `--if idle`). User messages are typed in immediately even while the orchestrator is working: Claude Code reads them at the next tool boundary, and `agy` queues them until the end of the turn. The UI wording differs for the two cases (section 3.9).

### 3.8 Occupation control

The goal is four measurable SLOs, measured directly from the observation journal:

| ID | Metric | Target |
| --- | --- | --- |
| **SLO-1 Pick-up** | A user message from acceptance to "read", and to the orchestrator's first visible text | When the orchestrator is idle, p90 ≤ 10 s; when it is busy, the UI immediately shows the queue state and when to expect it |
| **SLO-2 Occupation** | Duration of user-started turns | p90 ≤ 45 s; any turn over 120 s is recorded as an occupation overrun (the current p90 is 109 s) |
| **SLO-3 Truthfulness** | False stall reports | 0 on the replay set; reviewed once a week in production |
| **SLO-4 Self-healing** | Real stalls that can be handled automatically, from occurrence to recovery | ≤ 4 minutes, with no action from the user |

Mechanisms:

- **O-a Measurement**. When each turn closes, its duration and breakdown (generation / tools / steps / longest step) are written to the observation journal and `last_turn`. A new `pm.py turns <slug> [--since 24h]` prints the distribution and the most time-consuming kinds of action, for the orchestrator itself and for the user.
- **O-b Thin dispatch**. A new `pm.py dispatch --ask "<the user's words or a one-line intent>" [--attach <file>]… [--note "<orchestrator's additions, a few lines at most>"] [--profile …]`. The harness assembles the brief from a template: the user's words (verbatim), attachments, pointers to where the last few turns of conversation are, the orchestrator's additions, and fixed investigation and reporting requirements ("Investigate it yourself before acting; if a decision is needed, report blocked"), followed by the existing reporting and memory sections. The orchestrator no longer writes brief files in the foreground, and no longer has to read code just to write a brief. The worker does the investigation.
  A side note: the brief for this very task took the orchestrator 36 seconds to write, and it restated the user's "stuck working" as "freezing while working", while the user's words plus the conversation history pointed to "occupation". Passing the words on verbatim is more faithful than a hurried paraphrase.
- **O-c Budget feedback**. When a user turn goes over the soft budget (45 seconds by default), the supervisor prepends one line to **the next** item typed into the orchestrator: `[Occupation hint] Last foreground turn took 91s (budget 45s): writing a brief 36s, reading code 15s. Use pm.py dispatch --ask for delegation and offload investigation to threads.` It is attached only on an overrun, at most once every 10 minutes. It does not block or interrupt; it just puts the facts in front of the orchestrator.
- **O-d Slow-command limits**. For runtimes with hooks (Claude Code, Codex): in the orchestrator session, `PreToolUse` rejects foreground commands in known slow categories (full checks, installing builds, `ssh`, merge checks, `hc wait`, `pm.py wait`, long `sleep`) and suggests what to do instead (run it in the background or hand it to a helper). For runtimes without hooks, W4's hard budget is the backstop. Whether to turn on hard blocking is decision D2.
- **O-e Can always be stopped, always explained**. The activity line carries the interrupt icon for the whole working period, instead of only appearing once things are "slow". While the orchestrator is busy, a line above the input box says: "The orchestrator is \<activity>; this message will be seen after it \<finishes this step / finishes this turn>", with an option "Interrupt it and handle this first". This is preemption started by the user; whether to add automatic preemption is decision D3.
- **O-f An activity line in plain words**. Besides the tool name, the opening line of the orchestrator's current step (the sentence Claude writes before a tool call, `agy`'s per-step thinking summary) is trimmed to one line and shown on the activity line. It does not go into the conversation and is not persisted. The user sees "Looking for where the @ popup gets its candidates" instead of 40 seconds of `• • •`.

### 3.9 Frontend state machine

The frontend only maps; it does not judge. The input to `pmActivityView` becomes the backend's `turn` (v2), `supervised` and the snapshot's age; the two places where it crosses thresholds locally are removed (FS-13). Durations are still extrapolated locally from the same-source clock, for display only.

| Backend state | Activity line (Chinese / English) | Icons |
| --- | --- | --- |
| `supervised: false` or snapshot not updated for more than 15 s | `状态未知，正在重连…` / Status unknown, reconnecting… | Open terminal |
| `submitted` | `• • •` | — |
| `generating`, `ok`, under 3 s | `• • •` | Interrupt |
| `generating`, `ok` | `正在思考 · 12s` (shows the opening line when there is one) / Thinking · 12s | Interrupt |
| `generating`, `slow` | `正在生成较长内容 · 1m 40s` / Writing a long piece · 1m 40s | Interrupt |
| `tool`, `ok` | `正在运行 <摘要> · 8s` (the duration is this command's) / Running \<summary> · 8s | Interrupt |
| `tool`, `slow` | `前台命令已运行 <时长>：<摘要>` / Foreground command running for \<duration>: \<summary> | Interrupt, open terminal |
| `tool`, `suspect` | `命令可能在等输入：<摘要>` / Command may be waiting for input: \<summary> | Interrupt, open terminal |
| `waiting_upstream` | `模型服务重试中（第 3 次）` / Model service retrying (attempt 3) | Interrupt |
| `blocked` | `等你在终端确认：<类型>` / Waiting for you in the terminal: \<type> | Open terminal |
| `recovering` | `正在自动恢复：<当前这一步>` / Recovering: \<current step> | Open terminal |
| `health: stalled` and automatic recovery is off or has hit its cap | `无响应 <时长>（依据：<屏幕 45 秒未变 / 4 分钟没有新的一步>）` / Unresponsive for \<duration> (\<screen unchanged for 45s / no new step for 4m>) | Interrupt, new session, open terminal |
| `idle` and `bg_shells.count > 0` | No activity line; the hover text of the terminal icon in the header bar notes the number of background commands | — |

Key points: the "unresponsive" line must state its basis; "status unknown" is a real state, shown in a muted gray, not an alert color; "slow" does not use an alert color.

Message bubble states (small text under the bubble, using the existing style): Sending → Queued (reason) → Delivered, waiting for it to \<finish this step / finish this turn> → Read → disappears once the reply appears. Only `failed` is red.

The UI currently does not render `source: pm-stall` events. Keep it that way (they are all false alarms), and do not change the ledger. The new incident line is new rendering: grouped by `source: pm-incident` and `key`, updated in place.

The activity line's once-per-second tick is renewed in the conversation panel's own render and does not depend on a full-page render (removes FS-16). The duration shown for "slow / unresponsive" is "how long without progress", with the whole turn's duration added to the hover text (removes FS-17). The results of the interrupt and new-session commands are shown: `still_working` shows "The interrupt did not take effect", and a failed command shows the reason.

All new text comes in both Chinese and English, in `STRINGS.en` / `STRINGS.zh`.

### 3.10 Runtime adapters

`pmlib/agents/turn_adapters.py`, one per runtime. Their only jobs are "translate this program's raw signals into uniform observation records" and "declare a few capabilities":

```python
class TurnAdapter(Protocol):
    kind: str
    steers_mid_turn: bool          # whether a message typed in mid-turn is read at the next step (True) or queued until the end of the turn (False)
    stream_idle_budget_s: int      # the program's own stream idle timeout; the hard line for generating must be below it
    def transcript_path(self, reg, files) -> Path | None: ...
    def steps(self, path, offset) -> tuple[list[Obs], int]: ...   # new lines from offset → step-level observations
    def screen_hint(self, text) -> str: ...                        # optional: "retry:3" / "tokens:12345" / ""
```

| Runtime | Turn open | Step-level evidence | Extra closing signal | Mid-turn messages | What needs adding |
| --- | --- | --- | --- | --- | --- |
| **Claude Code** | Terminal state; `UserPromptSubmit` confirms early | `tool_use` / `tool_result` lines in the JSONL transcript (path from the `transcript_path` the hook provides, fixing FS-11) | `Stop` (with turn-number check) | Read at the next tool boundary | Hooks change to only append observations; if the runtime offers failure-closing or notification hooks, register them as async speed-up signals |
| **Codex** | Same as above | `function_call` / `…_output` lines in the rollout (actually read for the first time only after FS-11 is fixed) | Same as above | To be measured | Same as above |
| **`agy`** | Terminal state (no longer waits for `USER_INPUT`) | `transcript_full.jsonl`: `PLANNER_RESPONSE` with a tool call = tool start, `GENERIC` = tool end, `ERROR_MESSAGE` = error evidence, `SYSTEM_MESSAGE` = the cause of a self-wake | The final text line only supplies the reply text; it does not decide the close | Queued until the end of the turn and merged | The watcher steps back from "driving the state" to "supplying evidence and reply text" |
| **`pi`** | Terminal state | The bridge adds `agent_start` and `tool_execution_start` (which the previous design called for) | `agent_end` | To be measured | Bridge three events |
| **Others** | Terminal state; for programs that do not report status, screen changes stand in | None | Terminal state | — | Only guarantees that messages are not lost and the state does not lie |

The key change: **every runtime's baseline is provided by the terminal state and the screen probe**; hooks and transcripts only make the state finer-grained. Runtimes without hooks are no longer second-class, and broken hooks (not trusted, session not restarted) no longer send the state machine off course.

### 3.11 Message scheduling, routing and the cross-machine transport boundary

The message lifecycle and single typist of 3.7 do not only serve the local orchestrator seat. They also fully decouple message addressing and routing decisions from the underlying terminal transport, leaving a clean seam for later connecting remote `hc` machines (`<machine>/t7`) and self-hosted workers. The full design is in [`docs/design/pm-message-routing.md`](./message-routing). The core module boundaries:

- **Three orthogonal layers (no long-running global message service)**:
  1. **Envelope and mailbox (`pmlib/messaging/envelope.py`, `mailbox.py`)**: content in every direction (user messages, orchestrator instructions, event batches, control signals, worker reports) shares one envelope structure (with an explicit identity `Principal`, a logical address `LogicalAddress` and a business idempotency key `idempotency_key`) and an append-only mailbox stream with a monotonic record number `seq`. Terminal delivery follows 3.7's `accepted → typed → consumed → answered`; ledger reports follow `queued → accepted → applied | rejected`.
  2. **Pure-function router (`pmlib/messaging/router.py`)**: takes an envelope and a read-only snapshot, and outputs a structured endpoint `Endpoint` plus a delivery policy (priority, wake, debounce settling, automatic-review suppression, same-task folding, tiered evidence readiness and stuck-message alerts), with zero terminal IO and zero child processes. Business callers only know logical addresses (`pm://<slug>`, `worker://<tid>`, `helper://...`, `ledger://<slug>`, `ui://<slug>`) and no longer pass raw terminal IDs.
  3. **Unified transport contract (`pmlib/messaging/transport.py`)**: a narrow interface, `deliver` / `observe` / `interrupt` / `unblock_prompt` / `capabilities` (explicitly declaring capabilities such as `can_report_status`: an endpoint that does not report a status word is let through based on existing hooks/transcripts or bounded screen silence, and is never refused delivery forever; a queue that has been stuck past the threshold without delivery is routed to a human continuously through `alert.undelivered`). Phase 3 implements only local transport (`LocalHcTransport` and `LocalTuiTransport`). Adding remote machines or self-hosted workers later only needs a new `Transport` implementation, without reopening the router, mailbox or callers.
- **Three hard rules reserved for cross-machine and self-hosted use**:
  1. **The ledger lives only on the orchestrator's machine; only two append streams cross machines**: when the supervisor runs with the terminal on another machine, it syncs only the **mailbox stream** and the **observation journal stream** with the ledger machine, using monotonic `seq` cursors, and never reads or writes any other ledger file directly. A network partition always reduces to `health: "unknown"` (I4) and is never misjudged as `stalled` or `offline`.
  2. **Reports go through envelopes too**: `pm.py update|log|remember|helper done` are wrapped as report envelopes, carried back to the ledger side by the transport and applied idempotently (`ReportApplier`). The local pass-through keeps synchronous exit codes and millisecond latency; an offline node caches them in a local `outbox.jsonl` to reconcile on reconnect.
  3. **Explicit identity and authorization on the ledger side**: drop the practice of guessing identity from the `HC_TERMINAL_ID` environment variable. Envelopes carry a `Principal` verified against the channel credentials, and the ledger side authorizes by role scope (for example, a remote worker's report can never approve a merge or tamper with other tasks).

---

## 4. Phased rollout

Each phase can be merged and rolled back on its own. Phases that only change `mods/pm-dash/skill/` and tests run `python3 tests/run_checks.py`; phases that touch `mods/pm-project/` also run the Node unit tests and render checks.

### 4.1 Phase 0: stop the bleeding (no new structure, only fix confirmed defects)

Goal: bring false alarms to zero and stop the UI from saying wrong things. Expected: one thread, within one day.

| Change | Files | Defects |
| --- | --- | --- |
| In the snapshot function, when the terminal is `working` and the file phase is `idle`, or when the terminal's `status_ms` is later than the file's `last_activity_ms`, restart timing with `status_ms` as this turn's start; remove the stickiness of `or st.get("phase") == "stalled"` | `project/turn_state.py` | FS-1, FS-2 |
| Before registering a stall, require the file phase to be `working`/`stalled` and the start to belong to the current turn; **pause** writing `pm-stall` events into the conversation (write to a log file instead), and bring them back as incident lines once phase 1's evidence model ships | Same as above | FS-1 |
| Register a new turn (cause `deliver`) right after a batch `hc send` succeeds; merge it with later registrations from the hook / watcher by the same terminal turn | `events/deliverer.py`, `project/turn_state.py` | FS-1, FS-14 |
| `ERROR_MESSAGE` no longer closes the turn directly; the first model line after `SYSTEM_MESSAGE` registers a new turn (cause `self`); tool activity changes `idle` back to `working` while the terminal is `working` | `events/agy_watch.py`, `project/turn_state.py` | FS-7, FS-8 |
| The two `background_work(fg_pid)` calls pass the terminal info dict instead | `project/turn_state.py`, `events/deliverer.py` | FS-12 |
| `project events` passes the result of one `hc get` to the snapshot function; `pm.py state` adds one extra `hc get` for the orchestrator terminal | `commands/project.py`, `views/state.py` | FS-3 |
| The transcript path reads `agent_session.path`; `agy-transcript.json` is used only when the current runtime is `agy` | `project/turn_state.py` | FS-11 |
| The `Stop` hook passes the turn number from when the turn opened when it closes the turn | `hooks.py` | FS-9 |
| `interrupt_pm` returns and records the `outcome` of `hc interrupt` | `project/turn_state.py` | RS-1 |
| The activity carries a tool name only while a tool is unfinished; the frontend no longer crosses thresholds locally | `project/turn_state.py`, `mods/pm-project/model.js` | FS-6, FS-13 |
| When `project send` returns `queued`, the frontend treats it as "queued" and shows the reason, without throwing or restoring the draft; retrying a failed bubble keeps the original `msg_id`; text matching skips events that carry a different `msg_id` | `mods/pm-project/main.js`, `model.js` | MSG-5, MSG-6 |
| The activity line's once-per-second tick renews itself in the conversation panel's render; "slow / unresponsive" shows the time without progress; the results and errors of interrupt and new session are shown | `mods/pm-project/main.js`, `model.js` | FS-16, FS-17, RS-1 |

Tests: write the scenario from 1.4 as a regression (the terminal double must simulate `status_ms` and state changes; a clock double advances time): idle for 10 minutes → deliver a batch → terminal `working` → `USER_INPUT` appears only 5 seconds later; assert that there is no `stalled` and no conversation event at any point. Change the assertion in `test_turn_reliability.py:290-321` that judges a long command as stalled. Add tests with real arguments at the `background_work` call sites, assertions on the mapping from hooks to `pm-turn.json`, and assertions on the path with no terminal info.

Acceptance: 48 hours after deployment, the ledger has 0 new `pm-stall` events; `project events` and `state` return the same phase for the same moment.

### 4.2 Phase 1: observation kernel

Goal: I1–I5 hold, and endpoints and turn identity get a structured, cross-machine-safe representation ahead of time (see 3.2 and 9.1 of `docs/design/pm-message-routing.md`).

- Add `project/turn_reducer.py` (the reducer and phase contracts, zero IO), `agents/turn_adapters.py` (four adapters) and `events/supervisor.py` (sampling, heartbeat, non-blocking execution); the loop in `events/deliverer.py` calls the supervisor instead; `project/turn_state.py` shrinks to storage and the external facade.
- Structured session and turn identity: the `session` block of `pm-turn.json` v2 and the task/orchestrator ledger records adopt a structured `Endpoint` (`runtime`, `machine`, `terminal`, `workspace`, `session_id`, `agent_kind`, `fg_pid`, `epoch`), with compatible parsing of existing bare `pane` strings; turn identity is generalized to `<endpoint.uid>:<fg_pid>:<hc_turn + 1>` to avoid name clashes between terminals on different machines.
- Add the internal files `pm-turn-journal.jsonl` (each line carries a monotonically increasing `seq`, the same shape as the cross-machine observation stream) and `pm-turn.beat`, and add them to `INTERNAL_PROJECT_FILES` in both `pmlib/store.py` and `mods/pm-project/model.js`.
- Hooks (`hooks.py`) and the `pi` bridge (`pm_pi_compact.js`) append observations instead; the `agy` watcher keeps conversation sync, and its turn part produces observations instead.
- `state` / `project events` follow the reader contract in 3.3; the output adds `turn2` (the full v2) and `supervised`, and the old `turn` field keeps giving a projection in v1 shape.
- The screen probe and process probe are connected under the throttling rules in 3.2.
- Add `pm.py turn-journal export <slug> [--since …]` to export a redacted slice of the observation journal, usable directly as a test fixture.

Acceptance: the reducer table tests, the replay set and the property tests from section 5 all pass; 10 seconds after the supervisor is stopped, the UI shows "status unknown", and the supervisor is started within one read.

### 4.3 Phase 2: occupation control

Goal: I9 and I10 hold; SLO-1 and SLO-2 are measurable and start to come down.

- `commands/dispatch.py`, `workers/dispatch.py`: `dispatch --ask` (O-b in 3.8); the brief template lives under the skill's `references/`.
- `events/supervisor.py`: turn-close statistics and occupation hints (O-a, O-c); a new `turns` subcommand under `commands/`.
- `hooks.py`: slow-command limits for the orchestrator session (O-d, implemented according to the option chosen in decision D2).
- `mods/pm-project/model.js`, `main.js`: the interrupt icon on the activity line for the whole turn, the queue note and "Interrupt it and handle this first", showing the opening line (O-e, O-f); rewrite `pmActivityView` from the mapping table in 3.9.
- The skill's playbook: turn "the orchestrator does not do work in the foreground" into three actionable rules: dispatch with `--ask`; hand any investigation longer than one step to a thread or a read-only helper; for user turns longer than 10 seconds, reply with one sentence first, then do the work.

Acceptance: over a one-week observation period, the user-turn p90 is ≤ 45 seconds; long generation like `write_file` has basically disappeared from the orchestrator session.

### 4.4 Phase 3: message lifecycle and modular routing

Goal: I6 (generalized to a single typist per endpoint) and I7 hold, and the three-layer message and report skeleton lands in one go (for the detailed interfaces and migration waves see sections 1–6 and 9.2 of `docs/design/pm-message-routing.md`).

- Add `pmlib/messaging/` (Layer 2: logical addresses and `EndpointRegistry`, explicit identity `Principal` and `authz`, the unified `Envelope` and append-only `MailboxStore`, the declarative pure-function `Router`, the `Transport` contract and `LocalHcTransport` / `LocalTuiTransport` / `FakeTransport`) and `pmlib/reports.py` (Layer 3: `ReportClient` and the idempotent `ReportApplier`); merge and remove `events/policy.py`.
- `project/turn_state.py`: `outbox`, `inflight`, `unhooked_ui_prompts` and `recent_msg_ids` move into the `MailboxStore` of `pm://<slug>` (3.7); `project send` is reduced to "enqueue under the lock and return"; close off all 5 bare `hc send` paths in the frontend `mods/pm-project/main.js` (including the main input box fallback, the thread box on the right and the floating mini window).
- `events/supervisor.py`: hold a per-endpoint `typist.lock` to type asynchronously without blocking, reconcile `intent` before sending, decide `consumed`, and enter W6. In four waves, close off the 14 `hc.send` calls, 5 `hc.keys`/`hc.interrupt` calls and 7 direct TUI calls in the backend, plus the 5 `hc send` calls in the frontend (keeping only two kinds of pre-session bootstrap primitives: bare shell launch and pool initialization). Remove the lockless background `_deliver-send`, and lock this down with a static gate in `tests/test_layers.py`.
- `events/deliver.py`: a batch's completion condition becomes "that turn finished answering" (G5); redelivery has a count limit and drops the "duplicate, do not process" suppression. Report endpoints without status (`can_report_status=False`) are let through by three-level evidence readiness, and an overdue backlog is routed through `alert.undelivered` to the UI, `status/state`, the cross-project hub and Discord (generalizing and absorbing the local fix in `#330`).
- Close off the report path: `pm.py update|log|remember|helper done` all submit `report.*` envelopes through `ReportClient`, and the local path passes through synchronously to `ReportApplier` (an idempotency key embedded in the target file + `applied-reports*` write-ahead receipts, also added to both `INTERNAL_PROJECT_FILES`; rejected reports get explicit routed feedback). Remove the practice in `events/stalls.py` of faking `HC_TERMINAL_ID`.
- `manager/rotate.py`, `manager/handover.py`: increment `Endpoint.epoch` when the session changes, automatically reclaim envelopes that are `typed` but not `consumed` and requeue them, and add "unanswered user messages" to the handover summary.
- `mods/pm-project/model.js`: bubble states mapped as in 3.9.

Acceptance: replaying four kinds of scenario, "session changes right after typing in", "the turn handling a batch is interrupted", "two sides send to the same endpoint concurrently" and "the same report is submitted twice", all behave as expected; when there is a draft in the orchestrator terminal, the UI shows "Queued (there is an unsent draft in the terminal)" instead of an error; the router table tests, mailbox property and crash-injection tests, and `LocalHcTransport` contract tests all pass.

### 4.5 Phase 4: recovery ladder

Goal: I8 holds and SLO-4 is met.

- `project/turn_reducer.py`: the incident object and the seven ladder tables; `events/supervisor.py`: the action executor, checks and circuit breaker.
- `procs.py`: send signals to the foreground command process and its descendants (not by process group).
- `manager/rotate.py`: `--reason` and `--profile` for the ladder to call; `config.json` adds `pm.recovery.auto` and `pm.recovery.fallback_profiles`.
- `mods/pm-project/`: rendering of incident lines, and the `recovering` activity line.

Acceptance: the simulated-agent scenarios in section 5 (upstream hang, dead turn, command waiting for input, process not moving, not picked up) all recover, or escalate correctly, with no human intervention.

### 4.6 Phase 5: wrap-up

- Delete old things that no longer have readers: the orchestrator's dependency on `turns.log`, `receipts.json`, `turn-cause.json`, v1 fields such as `stall_logged_seq` (kept read-only compatible for one version, then removed).
- Extend the fine-grained turn reducer (`turn_reducer`) and automatic recovery ladder built for the orchestrator seat in phases 1–4 to worker terminals (with different budgets: workers are allowed long commands and long generation). This replaces the turn-checking logic in `events/stalls.py` that phases 3–4 still keep for now, and provides one shared reduction kernel for phase 6's cross-machine worker observation stream (`obs-journal`).
- Propose the fact "time of the terminal's last output" to Herdr upstream (decision D6); with it the screen sampling could be dropped, but the design does not depend on it.

### 4.7 Phase 6: remote terminal and self-hosted worker transport

Goal: without changing the router, mailbox format or business callers, keep the orchestrator and ledger on the orchestrator's machine and extend workers to remote machines and self-hosted environments (see sections 5, 7, 8 and 9.3 of `docs/design/pm-message-routing.md`).

- **Phase 6a (remote `hc` terminal `<machine>/t7`)**: add `messaging/transports/remote_hc.py`, connecting to `hc`'s cross-machine terminal control and the connectivity state from `machine.list` (a disconnect strictly reduces to `health: "unknown"`, following I4); pull the remote worker's local report outbox and the on-demand observation stream by monotonic `seq`; fill in worktree preparation and Git branch fetching on remote `hc`.
- **Phase 6b (self-hosted one-way pull worker)**: add `messaging/transports/self_hosted.py`, `pm.py worker enroll|join|revoke` (a one-time enrollment code exchanged for node credentials + per-task authorization), and the worker-side local supervision agent `pm.py worker-agent` (pulls the mailbox outbound only, pushes the observation journal and report outbox, stores no ledger locally); plus the surrounding prerequisites: syncing code for the land step, distributing brief attachments, collecting evidence artifacts and the merge gate.

Acceptance: `RemoteHcTransport` and `SelfHostedPullTransport` pass the same `TransportContractTest` as `LocalHcTransport`; in a simulated one-hour network outage and a replay test of duplicate reports, the state stays `unknown` throughout the partition, and after recovery messages and reports have zero loss and zero redone work.

### 4.8 Compatibility

- **New backend + old UI** (the mod on a remote machine has not been upgraded): the `turn` field keeps the v1 shape (`phase` takes only `idle`/`working`/`stalled`/`blocked`/`starting`/`offline`; `slow`/`stalled` are projected from `health`; `last_activity_ms` is the time of the most recent evidence). The old UI still extrapolates locally, but because the anchor is right, it no longer raises false alarms from the previous turn's time.
- **Old backend + new UI**: without `turn2`, fall back to reading `turn`, and do no local threshold judgment (better to show only "working on it").
- **`pm-turn.json`**: when v2 reads a v1 file, it upgrades it in place (`outbox` and the like merge into `inbox`); after a rollback to old code, the old code reads with defaults and does not crash.
- **Hooks**: no old entries are removed from the registry; all new hooks are async and do not add latency the user can feel.

---

## 5. Test strategy

To "close for good" each kind of failure, the tests must target timelines, not functions.

| Layer | What it does | Which defects it closes |
| --- | --- | --- |
| **Reducer table tests** | Input/output tables for `reduce` / `tick`: several rows for each anchoring rule, each line of each phase contract, and each ladder table. Pure functions, no clock, no IO | FS-1, 2, 7, 8, 9, 14; I1, I2 |
| **Replay set** | `tests/fixtures/turn_journals/*.jsonl`, each file a slice of the observation journal plus an expected phase timeline. The first fixtures come straight from this investigation: ① woken by a report after being idle (the 11 cases in 1.4 combined into one) ② `agy`'s `USER_INPUT` one step late ③ long generations of 25 / 36 / 59 s, plus a synthetic 200 s long generation (screen changing) ④ a 10-minute stream timeout plus 7 × 503 (the first case in 1.5) ⑤ the same turn continuing after an error (steps 52, 489) ⑥ a timer self-wake ⑦ a wake by Claude's background-command completion notice ⑧ only background shells left after `Stop` ⑨ an Esc interrupt (no `Stop`) ⑩ a late `Stop` ⑪ a session change ⑫ the supervisor stopping | All FS; RS-2, 3, 5 |
| **Simulated agent (double layer)** | A test double `FakePmAgent`: drives the terminal double's status word and `status_ms`, writes the transcript, provides screen text, attaches a child process table; together with a clock double, it runs the whole supervisor. Scripted scenarios: normal turn, long generation, long command, command waiting for input, upstream hang, dead turn, process not moving, confirmation dialog, not picked up, session change after typing in | RS-1, 4, 6; MSG-1…4; I6, I7, I8 |
| **Simulated agent (real terminal layer, optional)** | `tests/turn_sim/fake_agent.py`: a real terminal program that emits OSC 7501, draws a spinner, writes a transcript, and hangs or errors according to a script. The supervisor runs on an isolated ledger directory and a real `hc`, with time compressed proportionally. `run_checks.py --only turn_sim`, not in the default set | Real `hc` behavior the double layer cannot cover: `send`'s waiting, `interrupt`'s `outcome`, screen sampling |
| **Property tests** | With a fixed seed, generate many "healthy" observation sequences (step-level evidence and screen changes all within contract, with timing randomly interleaved, reordered and duplicated), and assert the reduced result never goes above `suspect`; then generate sequences with "only missing evidence, no positive evidence", and assert `stalled` never appears before the missing-evidence line | I2 |
| **Cross-language contract** | One JSON fixture of the `turn` view, read by both the Python v1 projection and the JS `pmActivityView`, asserting they produce the same set of text keys and icons | FS-3, 13; frontend/backend drift |
| **Occupation gate** | Replay statistics over a redacted real orchestrator log: the number of false stalls must be 0; also print the user-turn p90 as a trend figure (no hard gate) | SLO-3; regression watch for OCC |

Two rules:

1. For any future report of "it's stuck again", the first step is to export that slice with `pm.py turn-journal export` and add it to the replay set, and only then change code. Investigating an incident will no longer need digging through five files the way this one did.
2. Tests must never assert "no evidence seen" as `stalled`.

---

## 6. Edge case walkthrough

| Scenario | Today | New architecture |
| --- | --- | --- |
| The orchestrator is woken by a worker report after 20 minutes idle | Within 5 seconds it reports "no progress for 20 minutes", and the UI shows the interrupt icon | T1 opens a new turn at the terminal's `status_ms`, and timing starts from zero |
| The orchestrator writes an 8 KB document, generating for 100 seconds | At 90 s it turns into "waiting for a response" in an alert color; at 300 s it would report stalled | `generating`; from 75 s it neutrally shows "Writing a long piece"; the screen is changing, so no incident |
| The orchestrator runs a 5-minute check in the foreground | At 300 s it reports stalled (and a unit test requires this) | From 30 s it shows the command and duration and records occupation; at 180 s W4 interrupts this command and tells it to run it in the background |
| A command is stuck on `ssh`'s host confirmation | At 300 s it reports stalled; the user goes to the terminal themselves | At 60 s it is marked "may be waiting for input"; after 120 s the command is interrupted and the turn continues |
| A model request produces no tokens for 10 minutes, then 503 | The user waits 13 minutes, gets no answer, and the conversation has no explanation | Interrupt and continue at 4 minutes; on 503, a new session on the fallback profile takes over; one incident line in the conversation records the whole thing |
| An error "attempt 1 failed", then a successful retry | The state is first set to idle, and the work that follows is not shown | One piece of error evidence; the phase moves to `waiting_upstream`, then back to `generating` |
| The user presses Esc in the terminal | The file stays at `working`, and the UI keeps showing it until "unresponsive" | The turn closes as soon as the terminal leaves `working`, with outcome `interrupted` |
| The orchestrator has finished answering, but a command is still running in the background | With non-English text it both misjudges a stall and blocks delivery | T4 decides by the process tree; the phase is `idle` and delivery goes on as usual |
| The user sends two messages in a row while the orchestrator is busy | Recorded as delivered; if the turn is interrupted, both are lost with no hint | Both are `typed`; after an interrupt they go back to pending and are continued or retyped; the UI shows their state throughout |
| A message is sent while the orchestrator is changing session | The backend queued it in the outbox, but the UI shows a red "Not sent: starting"; the user clicks retry and the orchestrator receives it twice | The UI shows "Queued (changing session)"; the items already typed into the old session but not read are reclaimed too |
| The turn handling a batch of reports is interrupted | The batch counts as processed | The batch goes back to pending, marked as delivery 2 |
| Someone left a draft in the orchestrator terminal | Sending from the UI reports an error after 35 seconds | Queued, with the reason stated; typed in automatically once the draft is cleared |
| The deliverer process died | Readers extrapolate from the old file and may show "unresponsive" | Heartbeat expired → "status unknown" → started within one read |
| A timer wakes `agy` up to work on its own | The file says idle while the terminal is working; it may raise a false alarm, or show nothing at all | T1 opens a new turn with cause `self` |
| Codex as orchestrator, a turn longer than 5 minutes | Always judged stalled (the transcript has never been read) | The terminal state and screen probe are the baseline; the rollout provides step-level evidence |
| The UI on a remote machine has not been upgraded | — | Uses the v1 projection; the anchor is right, so no more false alarms |

---

## 7. Decisions the user needs to make

The first option in each row is the recommendation.

| ID | Decision | Options |
| --- | --- | --- |
| **D1** | Default strength of automatic recovery | **`safe`**: automatically interrupt hung commands, automatically continue dead turns, automatically restart the session when the screen is not moving; switching models still takes a click / `full`: switching to the fallback model is automatic too / `off`: notify only, everything manual |
| **D2** | Slow foreground commands of the orchestrator | **Budget hints + automatic interrupt over the hard budget** (no upfront blocking) / reject known slow categories directly in a hook (only works for Claude Code and Codex) / hints only, no interrupt |
| **D3** | Can a user message jump the queue while the orchestrator is busy | **Manual by the user**: "Interrupt it and handle this first" above the input box / automatic: when the orchestrator has spent more than 20 seconds on a turn handling worker reports, it automatically yields to the user message / neither, only show the queue |
| **D4** | Default dispatch method | **`dispatch --ask` (thin dispatch) as the default**, with the orchestrator adding only a few lines; a file can still be given when a long brief is needed / keep things as they are |
| **D5** | Fallback profile when a model is unavailable | The user gives an order (for example, another profile on the same runtime first, then a different runtime); if none is given, W2 stops at "notify the user" |
| **D6** | Whether to propose "time of the terminal's last output" to Herdr upstream | **Propose it**; this design does not wait for it / do not propose |
| **D7** | Values of the orchestrator's foreground budget | **User turn soft 45 s, overrun 120 s; foreground command soft 30 s, hard 180 s** / other values |

---

## 8. Unverified parts and risks

| Item | Current state | How to fill the gap |
| --- | --- | --- |
| `agy` writes `USER_INPUT` to disk one step late | One direct sample (4.5 s) plus the matching time gaps of the 11 events; no dedicated measurement | Measured directly from the observation journal once phase 0 ships |
| What the UI activity line actually showed at the moment of the screenshot | The UI does not write logs; the conclusion is inferred from code | The observation journal can be replayed after phase 1 |
| How finely Claude Code / Codex transcripts are written to disk within one step | Not documented in the repo, and not measured this time | Record a fixture for each when the adapters are connected in phase 1 |
| Whether Claude Code fires `UserPromptSubmit` when woken by a background-command completion notice | The code classes such input as `other` and skips it, which shows it does reach the hook; not measured on the current version | Record a fixture. In the new architecture, opening a turn does not depend on it |
| Whether a working `agy` or Codex screen always changes within 5 seconds | Only measured for Claude Code (8/8) and idle `agy` (4/4 unchanged); the `agy` screenshot has spinner characters | Sample each on the real terminal layer in phase 1; if a runtime does not meet it, turn off the "screen unchanged" line for that runtime and keep only the "missing step-level evidence" line |
| The terminal state of each runtime while a confirmation dialog is shown | `hc` defines `blocked` and `kind`, but whether every program reports it has not been checked one by one | Trigger one on the real terminal layer for each |
| After `agy` is interrupted with Esc, whether queued input is kept or dropped | Unknown. The transcripts of 60 sessions have no dedicated "interrupted" line | It affects the automatic option of D3 and the continue wording of W1; measure before implementing |
| After signalling a process group, whether each runtime treats it as a tool failure or as aborting the whole turn | Not measured | Test once on each of the three runtimes before W4's first level ships; for those that abort the whole turn, use "interrupt and continue" directly |
| The continue prompt may make the orchestrator repeat actions it already did | The prompt asks it to check first; most ledger commands can detect duplicates, but not all are idempotent | Phase 4 review goes through the consequences of repeating each of the orchestrator's common commands, one by one |
| More writers to the observation journal | Single-line appends with rotation; hook processes do one more small write | Load test in phase 1: reduction and read time at 20 observations per second |
| How badly the activity line timer freezes (FS-16) in production | Derived from reading code; it depends on whether the host enables the child-entity mode and whether terminal state pushes rerun the full page render, neither verified at runtime | Record the screen locally to confirm the symptom before fixing it in phase 0 |
| The host's semantics for an `exec` timeout (whether it kills the process, the default when no timeout is given) | The repo has only one test string to go by | It affects how MSG-8 is fixed; check the Herdr docs or measure before changing it |
| Frontend audit and hook audit | Each was produced by a subagent reading through the code; the items cited in this note were spot-checked one by one against the source; items not cited were not rechecked | Go by the source code when implementing each phase |

**Scope**: the fine-grained turn-phase reducer, the foreground occupation budget and the W1–W5 automatic recovery ladders of phases 1–2 and phase 4 apply only to the orchestrator seat. Phase 3's three-layer message routing, mailbox, single typist per endpoint and report envelopes cover both the orchestrator and local worker/reviewer/helper endpoints (removing the direct typing calls scattered across the repo; `events/stalls.py` keeps its checking logic for now but goes through the new transport and envelope interfaces). Phase 5 brings worker turn observation into the same reducer, and phase 6 builds on that to connect remote machines and self-hosted workers (see `docs/design/pm-message-routing.md`).
