---
title: "The orchestrator's conversation: tool permissions and async dispatch (with a survey of orchestration research)"
editLink: false
---

# Tool permissions and async dispatch in the PM main conversation

::: info Design note (translation)
This is an English translation of a design note from the dudu repository; the Chinese original is on [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/pm-orchestration-architecture.md). Status today: **Implemented**. It records the plan and trade-offs at the time it was written, so parts may differ from how dudu works today. For how to use dudu, follow the other pages. "PM" in the text means the orchestrator.
:::

| No. | Changed by | Main change | Version |
| --- | --- | --- | --- |
| 1 | TBD | Design proposed for review, based on field transcripts, orchestration research and this repository's source | 1.0 |
| 2 | Project maintainer | Added default budgets, the shared operation contract, pause and resume commands, and the four-phase acceptance record | 1.1 |
| 3 | Project maintainer | Added old/new client negotiation, sign-in and recovery, read-only rollback, and receipt versions | 1.2 |

> **Status: Implemented.** The restricted foreground seat, the durable operation queue with its background executor, receipts and the per-turn budget shipped on 2026-12-01, and the Herdr project page shows operation states; the dudu-app desktop and mobile clients do not list operations yet. Section 3 is the survey of multi-agent orchestration papers and frameworks done at the time.

## 1. What problem to solve

Take a redacted request as an example: "Switch the PM of project-a on remote-a to Codex." The main conversation needs to know **who to change, what to change it to, and how to report when done**. Checking the remote's current state, handling the old session, performing the switch, and verifying that the new session can answer all occupy another execution seat. While this runs, the user may ask "why does the app load conversations so slowly", and that should start a new conversation right away.

**We recommend replacing the foreground tool table with a few structured dispatch actions, and giving each project a recoverable execution queue.** The PM submits one scoped operation. The service persists it and returns a receipt, and the host ends the current turn. Only then does the background start a helper or a task thread. A separate turn budget handles consecutive queries, repeated denials, and a model that is slow to emit an action. The three parts solve "who can execute", "who is waiting", and "how long before the seat is released". The first acceptance engine is agy, the one that actually had the problem.

| ID | Design requirement | Observable result |
| --- | --- | --- |
| R1 | The PM handles conversation and dispatch | Zero SSH, arbitrary shell, edit, build, or sync worker results initiated by the foreground process |
| R2 | A clear request can be delegated directly | A traceable receipt is returned. Re-delivering the same request returns the same operation. Questions and discussion can still end with zero dispatch |
| Q1 | The user can keep talking | For ordinary dispatch, the target is a receipt visible within 3 seconds and the seat released, with end-to-end P95 < 10 seconds. Measure the receipt, the release, and the start of the next message separately |
| C1 | Multiple engines, existing authorization and the task system | Keep project identity, question cards, merge approval, task threads and the original execution endpoints. This document is a design only. Thresholds are pending isolated acceptance |

## 2. This incident and the existing control points

### 2.1 At the two minutes the user saw, the work was still going on

We compared the project conversation with the matching agy session transcript and read `PLANNER_RESPONSE.tool_calls`. In the table below, the moment the user confirmed the request is second 0. Only tool calls initiated by the model are counted, with each `run_command` counted once. A command text can contain several internal steps, so the record cannot prove that every remote step succeeded.

| Relative time | What was found |
| --- | --- |
| Second 0–112 | The user replied "OK". From second 1, the PM issued 7 consecutive `run_command` calls. The 1st to the 7th were 111 seconds apart, and all 7 command texts contained `ssh remote-a`. |
| Second 115 / second 237 | The project conversation first received another question about app performance, then the user's feedback about the main conversation doing the work itself. The background has inbound records, but that does not prove the working PM had picked them up. |
| Second 264 / second 277 | After the 15th tool call, the PM sent the switch result. From the first call to the reply was 276 seconds. Of the 15 calls in the whole span, 14 command texts contained `ssh remote-a`. This investigation did not log in to the remote to re-verify the switch result. |

The execution seat this time was **agy**. At read-back time, the project PM registration was also marked agy, and the local global config did not explicitly set `pm.slow_cmd_guard`. The first point is backed by this turn's transcript. The second only describes the config at read-back time. The two minutes in the screenshot and the first seven calls describe what was visible midway. They must not be used as statistics for the whole turn, and all 276 seconds must not be counted as SSH network time.

### 2.2 Which check is missing between the role description and actual execution

| Location | Existing behavior | Where the problem is |
| --- | --- | --- |
| [PM skill](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/SKILL.md), [launch arguments](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/agents/base.py) | The skill already forbids foreground SSH, waiting, and deployment. Claude's `NARROW` blocks Edit and NotebookEdit, and `LEAN` limits MCP config and Chrome. | The role is already written down. On some engines the model can still get a general execution tool, and a single output can execute. A lean context cannot give a cross-engine permission guarantee. |
| [hook-pre-tool](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/hooks.py), [caller identification](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/caller.py) | `cmd_hook_pre_tool` returns a hard denial for question tools from an identified PM. For tools listed in `PM_SHELL_TOOLS`, the slow-command policy applies only if the identity matches, the call is not in the background, and `detect_slow_pm_command` classifies the command. By default, warn returns additionalContext, deny rejects, and off allows. | The regex covers several categories such as SSH. It has no per-item authorization, no cross-call counting, and no total time limit. Paths that miss, carry a background flag, or cannot identify the role return immediately. Changing the default to deny only affects entry points that are already wired in and matched. |
| [installer](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/setup.py), [Codex hook declaration](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/agents/codex_hooks.py), [pi extension](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pm_pi_compact.js), [agy watcher](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/events/agy_watch.py) | Claude/Codex installs a specified matcher, and Codex's trust digest includes the matcher. The current list does not include `exec_command` or native agent waits. pi's `tool_call` only intercepts question tools. agy's watcher and turn adapter read the transcript. | Even though `run_command` is in a Python set, this project's installer does not connect agy's native pre-execution callback to it. By the time the transcript shows an entry, the action has already started. For other engines, whether tool names, payloads and engine versions match must be tested one by one. |
| [turn reducer](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/project/turn_reducer.py), [supervisor](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/events/supervisor.py), [turn store](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/project/turn_state.py) | After `_close_turn` closes a turn, it counts breaches of the 45-second soft budget and the 120-second hard budget. Only a user turn that exceeds the soft budget schedules a `pending_occupation_hint`. It is consumed on the next delivery or the next user input, at most once per 10 minutes by default. W4 for a single tool has its own 180-second hard threshold and recovery logic. | None of the 2nd to 15th calls in this turn had any "previous turn" feedback before it ran. 120 seconds is the turn-close metric here, and 180 seconds handles a single hung tool. A dozen or more short commands that each make progress can avoid single-tool recovery. |
| [helper launch](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/helpers/service.py), [result collection](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/helpers/records.py), [worker dispatch](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/workers/service.py) | `Helpers.start` already has identity limits for exec helpers, nesting prevention, a concurrency cap, and result records. The async branch hands delivery of the brief to the background only after taking the project lock, checking capacity, assigning a model, starting the hc terminal, and registering the record. `Workers._dispatch_hc` likewise prepares the thread first, and only an explicit async moves the ready wait out. | Calling `helper start --exec --async` is better than the PM executing by itself, but slow startup, lock contention and an unavailable model can still occupy the calling seat. Changing SSH into one synchronous launch command cannot promise a 3-second release. |
| [project message entry](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/project/turn_state.py), [message routing](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/messaging/router.py) | `TurnTracker.send_user_message` already distinguishes message identity, puts the message in the PM mailbox, and queries terminal state. Messages move through states such as typed / consumed / answered. | A user message that can be queued does not mean the PM can take the next turn. A mailbox that has received a chat message also does not mean the background holds a recoverable business operation. |

The existing [turn and delivery plan](./delivery-reliability) and [occupation governance design §3.8](./stuck-root-fix) remain suited to observation, feedback and hang recovery. The control points added here are **before tool execution**, **before a business receipt is issued**, and **at the end of the foreground turn**. A single call can change remote state. Interrupting afterwards or recording a timeout cannot undo it.

## 3. What we can borrow from primary research

The first two columns of the table below describe what the original systems actually do. The third column describes what must be done separately for this system. The papers' reasoning efficiency, task success rates and parallel speedups cannot be converted into this project's interaction latency.

| Paper / implementation | Structure and control points | Applicability to this system |
| --- | --- | --- |
| LLMCompiler, Kim et al., 2024 | The Planner outputs functions and dependencies. The Task Fetching Unit resolves dependencies, substitutes arguments, and hands ready tasks to the Executor. It can replan from intermediate results. [Paper §3, Figure 2](https://arxiv.org/pdf/2312.04511) | The foreground only produces action descriptions, and deterministic code schedules function calls. A parallel DAG improves background execution time. An interactive turn that waits for the whole graph still blocks. This single-target switch does not need a DAG engine. |
| ReWOO, Xu et al., 2023 | The Planner generates a plan with evidence references before observations return. The Worker calls tools to get evidence, and the Solver synthesizes the result. [Paper §2.1, Figures 1–2](https://arxiv.org/pdf/2305.18323) | Planning, tool access, and evidence reporting can go to different components. When the environment changes, the worker investigates within its authorized scope. Bringing every command's observation back to the PM for a decision would chain the foreground together again. |
| MetaGPT, Hong et al., ICLR 2024 | Roles carry specific actions, SOPs define deliverables, and roles consume structured artifacts through a shared message pool and subscriptions. [Paper §3](https://arxiv.org/pdf/2308.00352) | Have the helper return the goal, result, verification evidence and open items. SOPs and message subscriptions provide no OS-level permissions and do not specify when a chat seat is released. |
| AutoGen, Wu et al., 2023; AutoGen Core | The paper configures capabilities such as LLM, code execution and human input per agent. In Core, a direct message waits for the receiver's handler to return. Publish only waits for the runtime to schedule delivery, and a subscriber's exception does not return directly to the publisher. [Paper §2](https://arxiv.org/pdf/2308.08155) · [Core communication semantics](https://microsoft.github.io/autogen/stable/user-guide/core-user-guide/framework/message-and-communication.html) | The background executor owns the operation tools exclusively. Receipts and later result events remove the wait. Using Actor or async syntax does not by itself provide persistence, restart recovery or exception reporting. |
| Magentic-One, Fourney et al., 2024 | The Orchestrator's outer loop updates the Task Ledger, and its inner loop checks the Progress Ledger and picks the next speaker. The source validates the participant list, replans only when stalls reach a threshold, and the turn limit is configurable. [Paper §4.1](https://arxiv.org/pdf/2411.04468) · [Pinned-version orchestrator](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py) | We borrow goals, progress, stalls and bounded retries. Both its loops serve completing the same piece of work, so they cannot be taken directly as two separate event loops for the UI and the background. |
| LangGraph Supervisor | `create_supervisor` merges custom tools with handoff tools and gives each agent an edge back to the supervisor. The caller can provide handoff only, or grant execution tools. The maintainers currently recommend implementing the supervisor pattern directly through tools for most cases. [Pinned-version source](https://github.com/langchain-ai/langgraph-supervisor-py/blob/88859b34017ac3569bbd4a3092c7e77593a0a960/langgraph_supervisor/supervisor.py) · [Maintainer notes](https://github.com/langchain-ai/langgraph-supervisor-py/blob/88859b34017ac3569bbd4a3092c7e77593a0a960/README.md) | Registering only dispatch functions can be reused. The back edge suits background planning that continues. In the foreground, getting a submission receipt takes the end branch. Adding arbitrary shell back to the supervisor's tool list directly breaks the isolation. |
| Anthropic, Building effective agents | The orchestrator dynamically decomposes tasks, workers execute separately, and the results are synthesized at the end. It also distinguishes a workflow with a pre-arranged path from an agent where the model decides its own actions. [Official engineering article, Orchestrator-workers](https://www.anthropic.com/engineering/building-effective-agents) | A known model switch uses a fixed operation and acceptance fields. Only open-ended diagnosis goes to an execution agent. The article gives a division of labor, with no cross-engine permission implementation or UI receipt time limit. |
| CaMeL, Debenedetti et al., 2025 | Tool calls run in an interpreter outside the model, and capabilities plus explicit policy check data flow. The original problem was prompt injection defense. [Paper §5.2–5.4](https://arxiv.org/pdf/2503.18813) | We borrow the practice that every actual call passes through an independent policy. This system only needs to constrain tools by role, project, action and target, so the paper's dual-model interpreter is not needed. |

Async dispatch also has an engineering requirement unrelated to LLMs. The client supplies a stable request identifier, and the server commits the idempotency record and the acceptance atomically. The same identifier with different parameters should conflict explicitly. If the remote has already executed but the receipt is lost, local deduplication alone still cannot guarantee that the external effect happens only once. [AWS Builders’ Library: Making retries safe with idempotent APIs](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/)

## 4. Three feasible options

| Option | What the foreground may do | What it blocks | Remaining problems, failure behavior and cost |
| --- | --- | --- | --- |
| A. Hard isolation of tool capability | Reply, structured queries, question cards, and delivery of authorized intents. The tool registry is built per seat, and the call handler validates again. | The first SSH, file edit, build, or native sync wait cannot execute, and a background flag cannot exempt it. | Every engine's full set of tool entry points must be verified. If a dispatch function itself waits for startup, the PM still hangs. When identity or the capability contract cannot be verified, keep only the safe conversation/status path. |
| B. Foreground turn budget | Keep the existing seat, count by turn, set deadlines for abortable queries, and go to wrap-up on overrun. | The third lightweight query, repeated calls, and accumulated occupation. An independent timer also handles "the model says nothing". | If shipped alone, the first SSH may already finish changing the remote, or block until the next hook. Force-killing work that is producing side effects creates unknown outcomes. Cheap to integrate, and suited as a supplement to A. |
| C. Foreground accepts, background executes | The foreground persists a structured intent, returns a receipt, and ends. The background starts a separate execution loop that calls the existing helper / worker. | Tool startup, queuing, SSH round trips, retries and result collection can all span foreground turns. | Needs durable operation IDs, execution leases, and recovery and report deduplication. If the foreground still has a general execution tool, the model can still skip the queue. |

**We recommend A + C, together with B to limit the remaining foreground actions.** The first delivery is one real, walkable "switch model" path on agy, verifying permissions and next-turn latency together. The existing `warn → deny` can reduce the same class of problem on engines that already have the hook. Keep it as an observation item during migration. Shipping this item alone cannot count as meeting the requirements above.

### 4.1 One-step operations the foreground may do directly

| User intent | Foreground action and limit | Boundary that must move to the background |
| --- | --- | --- |
| Chitchat, explaining a decision just made, giving advice | Answer directly from information already in the conversation, with zero calls and zero tasks | If the answer needs repo access, a remote query, or an experiment, submit a read-only investigation. A discussion can end without creating a task. [Discussion and task creation design](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/repo-discussion-sessions.md) |
| Asking "where did that thing get to" | Read one local snapshot by in-project ID. Suggested limits: a single read ≤ 500 ms, at most 20 entries / 8 KiB, with the observation time | With no snapshot, answer "no verified status yet". Dispatch an investigation only if the user needs live status. Recursive scans, remote queries and dynamic refresh are not snapshot reads. |
| Explicit dispatch, handing off for review, answering a question card, canceling an operation | After checking permissions, do one local acceptance write. The later half, anything that needs to start, deliver, merge, or stop a process, is all async | Arbitrary paths, shell strings, generic CLI passthrough, blocking send, helper wait, viewing the terminal screen, and waiting for a native subagent are forbidden. Read-only SSH also goes to the background. |
| Specifying a remote, switching the model, a full investigation, build and test | The foreground passes only the target, the desired state, the source message and the existing authorization scope. If a required choice is missing, use the existing question card | A bounded one-shot operation uses an exec helper. Work that modifies the repo, involves commit/review/merge, or needs long independent tracking uses a formal task thread. Approval records are still checked by the existing domain services. |

## 5. Recommended implementation

### 5.1 Start with the agy entry point where the problem actually occurred

agy officially supports launching a custom agent as the main session, using `mainAgent: true`, explicit `tools`, and `agy --agent <name>` to constrain the tool set. Its CLI also has `PreToolUse`, whose wildcard matcher can observe native and MCP tools. agy's input is `toolCall.name / toolCall.args / toolCall.id`, and its deny output is a top-level `{"decision":"deny","reason":"…"}`. The existing Python hook reads `tool_name / tool_input` and returns `hookSpecificOutput.permissionDecision`. Copying Claude's config as is matches on neither side. [Official custom main agent](https://antigravity.google/blog/introducing-custom-agents/) · [CLI hook protocol](https://antigravity.google/docs/hooks/)

1. When a seat is created or rotated, load a host-managed PM-specific agent definition that provides only the controlled dispatch service's tools. The host owns the definition and policy files, and the PM has no write access. Limit the sources of the MCP, plugin and workspace config used by the session. Build a separate input/output adapter for agy, covering the actual server/tool of lazy MCP and the tool names of eager MCP. The official docs list three hook sources: workspace, global and plugin. Prefer a trusted directory or plugin exclusive to the seat, and do not change the user's global permissions.
2. Locally, `agy --help` shows `--agent`, `--settings` and `--sandbox`. A session-level `command(*)` deny can serve as defense in depth. Deny rules take priority over allow, so do not try to deny all MCP first and then allow one back. Mount only the controlled dispatch service, and have the service authorize per action. A sandbox alone may still allow long-running local operations. [CLI permissions](https://antigravity.google/docs/permissions/) · [Sandbox notes](https://antigravity.google/docs/sandbox/)
3. Claude, Codex and pi each keep their existing engine and model, using the same policy decision with their own launch and return protocols. For Claude/Codex, verify the tool table after actual launch, the hook match and the trust fingerprint. pi runs the same decision when the extension registers `tool_call`. Run negative tests one by one for native files, commands, terminal input, arbitrary interpreters, MCP forwarding, built-in model subagents and the various wait tools. Merely hiding a tool from the description does not count as passing.
4. Compatibility conditions come from isolated tests of the installed version. A PM already running in place does not gain permission constraints just because the launch template changed. Enable enforcement mode only on verified target versions and a new seat epoch. Check that tools remain restricted after seat recovery, compact, rotate and resume. An engine without reliable pre-execution control can continue to be a worker. If the user picks it as a strict PM, use a tool-free reasoning adapter that returns a structured intent and lets the host execute. If that adapter is also not ready, show "this version does not yet support a restricted PM", keep messages and operation queries, and do not silently switch models or start a full-permission PM.

### 5.2 Acceptance protocol and seat release

The protocol is a proposed new local type, and can map to an MCP tool or an internal host call. The three foreground action families are `lookup` (snapshot), `submit` (async intent or domain command) and `ask` (the existing question card). A plain text reply simply ends. The tool signature accepts no argv, shell, arbitrary path, token, client-specified role, or unbounded wait parameter. The example below shows only the model switch operation, and the concrete remote calls remain the execution endpoint's job.

```json
{
  "action": "submit",
  "operation": "pm.set_agent",
  "source_message_id": "m42",
  "target": {"machine": "remote-a", "project": "project-a"},
  "desired": {"agent_kind": "codex"}
}
```

| Field / result | Host constraint |
| --- | --- |
| Identity and scope | Bind the Principal from the authenticated entry point, project, seat epoch and the original message. The server confirms that the target project and machine are within this delegation's scope. The target project can differ from the current conversation's project, and the target name itself grants no permission. Task completion, merge and so on still go through the existing authorization service. |
| Idempotency key | Keyed by source project, stable user message ID, and that message's action slot number, recording the normalized target and a digest of the parameters. The host assigns the action slot, and retries or rotation reuse it. The same key with different parameters conflicts explicitly, and a new real user instruction gets a new ID. |
| Acceptance return | `{"operation_id":"op42","state":"accepted","target":"remote-a/project-a"}` means the operation is durably queued. The UI can say "handed to the background, queued". Only after a worker has taken the task does it show "in progress", and only after the target read-back passes does it show "switched". |
| Failure return | `scope_denied`, `invalid_target`, `queue_full` and `store_unavailable` all have explicit displays. When the write result is unknown, query or retry with the same key. Until the result is confirmed, say only "not yet confirmed as dispatched". |

```mermaid
sequenceDiagram
    participant U as Project conversation
    participant P as PM seat
    participant S as Dispatch service
    participant J as Project operation log
    participant W as Background executor
    U->>P: Switch the PM of project-a on remote-a to Codex
    P->>S: submit (target, desired state, source)
    S->>J: Validate, then atomically write the operation and create the receipt
    J-->>S: operation_id, accepted
    S-->>U: Durable receipt visible
    S-->>P: This user turn ends
    U->>P: Another user message
    W->>J: Independently claim the operation
    W->>W: Start helper, execute, and read back
    W->>J: Conditionally write the result and the pending event
    J-->>U: Deliver one visible result
```

**The host generates the receipt.** Once the service returns accepted, the host closes the current turn's tool permissions, and a short receipt is written straight into the project conversation, with no need to wait for the model to compose a sentence. For native engines, use the normal turn-ending mechanism, or have the supervisor issue an end with a recorded cause for the **same session/epoch/turn** and wait until the engine can accept new input. The adapter must mask a late old Stop, duplicate replies and W2 auto-continue. After a second input arrives, it must never interrupt the new turn. If an engine cannot reliably end and confirm readiness, change the foreground into a single host-owned inference request and terminate that request. Do not pass off "the UI input box is typeable" as seat release.

```mermaid
sequenceDiagram
    participant U as Project conversation
    participant P as PM seat
    participant S as Dispatch service
    U->>P: How far did the last switch get
    P->>S: lookup (in-project operation_id)
    S-->>P: Latest state, version, observation time
    P-->>U: Answer from the snapshot and end
```

```mermaid
sequenceDiagram
    participant P as PM seat
    participant Q as Existing question card
    participant U as Project conversation
    P->>Q: ask (the target or choice that is truly missing)
    Q-->>U: Show a durable question card
    Note over P: This turn ends
    U->>Q: Pick a target or answer in text
    Q-->>P: New input carrying the linked question
```

### 5.3 Queue, recovery and reporting

- **Storage.** We suggest adding `projects/<slug>/operations/<operation_id>.json` on the project owner's machine. It records the original message reference, type, target, desired state, status, version, attempts, executor reference, lease, and result evidence. Derive the operation ID from the stable idempotency key. Take a short lock on acceptance and reuse `store.write_atomic`. Write the terminal state and the pending-result marker atomically to the same file, to avoid "it succeeded but nobody was notified". Keep idempotency records long enough to cover the maximum retry/late-arrival window. The queue stores only business records and does not turn a helper into a formal task. Larger implementation tasks can still reuse or create existing ledger tasks.
- **Execution.** The main status line is `accepted → claimed → running → verifying → succeeded`, plus `failed / cancelled / needs_input / uncertain`. The background claims within the per-project concurrency limit, and serializes mutually exclusive changes on the same machine and the same target project. Requests from other source projects are handled serially by the target owner under the same resource key. If an older target cannot provide this, at least validate conflicts against the target's version and stop. The project lock wraps only state transitions, while terminal startup, remote I/O and verification all stay outside the lock. The executor takes a lease with an expiry time and an increasing version, and each write-back checks the owner and the version. A PM seat change does not change the operation ID and does not revoke accepted authorization. A worker reports to the project and is not bound to the old PM terminal.
- **Launch and retry.** When starting a helper/worker, tag the execution instance with the operation ID and save its reference. If a crash happens after the claim, or after the terminal is created but before the reference is written, recovery first claims the existing instance by its deterministic label. An old lease can only stop an old worker from writing local state. For a remote write that has already been sent, the target must also support idempotency keys or compare-and-swap. If it does not, recovery reads back the desired state first. If a safe retry cannot be proven, record uncertain and stop automatic repeated switching.
- **Dependencies of the model switch.** The existing `rotate` accepts `--profile` and `--model`, but not `--kind`. With no profile, `resolve_rotate_target` keeps the current agent kind. The background should first resolve the available profile on the target machine, confirm that its kind and model match the request, and then call the existing rotation. If only a kind is given and no suitable profile exists, the target needs a new controlled rotation interface with an explicit kind. An older version should return "this switch is not supported" with the reason, and keep the original seat. Avoid passing an older engine a model named Codex, or changing the global profile on your own. [Command signature](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/commands/manager.py) · [Target resolution](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/manager/rotate.py)
- **Execution permissions.** What the background gets is this operation's target and permitted actions. A cross-project operation needs the target project's existing authorization or an explicit authorization record. Fixed ops actions are preferably executed by typed handlers. Only when model diagnosis is needed does it start a helper with a read-only or bounded execution scope. A general execution helper holding broad machine credentials cannot serve as this permission check. A worker's text result is handled as data and cannot trigger the next authorization.
- **Verification.** `pm.set_agent` first reads the target project, the effective agent and the seat status, and returns the evidence directly if already satisfied. When a change is needed, check that the target is still the observed version, and after execution read back the same project's effective agent, active seat and its receiving status. Creating a terminal, writing config, a helper reporting done, or collecting terminal text is not enough to report success. When the receiving status cannot be verified, report the specific missing item. Do not send the model a test message on your own just for acceptance.
- **Delivery, cancellation and failure.** The background delivers through the existing Router/Mailbox from the pending marker, using the stable event key `operation_id + result_version`. The receiver deduplicates by key, and the pending marker is cleared after confirmation. New user messages take priority and background results can be shown directly. The PM is woken only when a judgment is needed. When waiting for capacity or a temporary offline state, use bounded backoff and show the status, and report failure once the deadline passes. An operation can be revoked before it executes. During execution, first record the cancel request, stop at a safe point, and read back the effects already produced. "Request received" must not be shown as "revoked". A question card appears only when authorization or a required choice is missing.
- **Deployment boundary.** First cover the path where the local hc parent terminal launches the helper and that machine reaches the authorized remote. Background startup reuses the capacity, model confirmation, parent seat and identity checks of `Helpers.start`. It can follow the host Principal and the internal `parent_pm` path in `landing.py`, and does not forge PM environment variables. When the TUI has no hc parent or the helper is unavailable, fall back to a formal worker that is supported and has the same authorization. If the target is still unreachable, keep it queued or fail explicitly. Neither retry nor downgrade sends the operation back to the PM's shell.

### 5.4 Turn budget and model blocking

The timer belongs to the host, not inside the model prompt, a tool wrapper, or the next hook. The key is `(project, endpoint_epoch, turn_id)`, and a monotonic clock starts when this turn begins processing. The dispatch service reserves counts atomically before execution, so concurrent tool calls cannot both read the last remaining slot. The absolute deadline covers model reasoning, all round trips, and dispatch overhead.

| Suggested initial value | Trigger and handling |
| --- | --- |
| Foreground execution-class call quota **0** | No side effects are started. The first denial directly offers the structured dispatch entry, including the existing original message reference. If the target and authorization are clear, a trusted entry point can submit as the user intended. Do not automatically move a denied shell string to the background for execution. |
| At most **2** limited local queries per user turn | The 3rd is denied before reading data, then the turn wraps up or submits a background diagnosis. A denied probe repeated once also ends the current turn. Dispatch and question card are each a terminal action, with at most 1 per turn in total. There is no entry for polling after dispatch. |
| **500 ms** per query, with the budget capped by the remaining wall clock | On timeout, cancel the cancellable query and fall back to the older snapshot with its timestamp, or "temporarily unavailable". The host handles the timeout even if there is no next call. |
| Normal acceptance target **3 seconds**, suggested hard limit for an interactive turn **8 seconds**, with **2 seconds** reserved for release and display | For an operation already persisted independently, fetch the receipt by key. If there is only an inbound message, show "received, not yet dispatched". For long reasoning or repeated denial, terminate the old turn and keep the original message. Work that is authorized for execution and resolvable goes into the queue. If it cannot be told whether it is discussion, execution or a missing choice, hand it only to asynchronous analysis with no execution permission, and keep the channel for follow-up answers. The background cannot expand the original request on its own. |
| Dispatch-class system events also have a short-turn budget | The user's follow-up input takes priority over non-urgent progress broadcasts. A timed-out event digest can be merged later and does not take the user's new turn. Cancellation and the existing delivery recovery mechanism cooperate by causal ID, to avoid duplicate continuation. |

The server can write "received" as soon as it gets the raw input. Ordinary natural language that a user sends to the PM needs interpretation, so while the model is queued there is no guarantee it will be accepted as a job within 3 seconds. For an explicit action from the UI (for example a switch button with machine, project and model already chosen), go through the same `submit` contract directly and skip model classification. Free text may take one short inference. 8 seconds is the upper limit for a control action to start, and it cannot be used to claim that every engine is actually idle at second 8.

#### Default budgets

Phase 3 measured 125 messages for each of the four native CLIs and a loopback model service. For each engine, all 100 explicit submissions got a business receipt, and across the four groups cold, warm, slow target and target read failure, the worst P95 was 234 ms. Among 100 ordinary questions, the worst P95 of cold inference was 1,249 ms. After 20 injected model timeouts, the worst P95 from inbound to seat ready was 8,213 ms.

| Parameter | Default | Basis |
| --- | ---: | --- |
| Foreground turn wall-clock budget | 6 s | Timed from when the host starts processing. Covers the measured cold inference, and leaves 2 s of the 8 s interactive target for queuing, wrap-up and display. Actual client time must be measured separately. |
| Queries per turn / per query / terminal actions | 2 / 500 ms / 1 | Keeps the short-query limit, and all calls share the same deadline. |
| Active execution leases held per project at once | 1 | While a slow target executes, the consumption P95 of an independent question was at most 163 ms. The measurement covers a single executor. When several pumps compete, the write transaction checks capacity. The same target across projects is still protected by the target lock. |
| Unfinished operations per project | 128 | Fits the 100 measured explicit submissions with 28 to spare. Cancellation still works when the queue is full. |

## 6. Module list and rollout order

The pmlib paths below are relative to the [skill source](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib). New names are suggested locations. The shared layer is maintained in this repository. When a public contract changes, go through the existing pmlib export, and do not fork directly on the mirror or the installed skill.

| Module | Change responsibility | Acceptance condition |
| --- | --- | --- |
| `manager/launch.py`, `manager/seat.py`, `agents/base.py`, `agents/registry.py` | Build a dedicated tool set for the PM role, binding project, endpoint epoch, engine version and policy version. Launch and recovery go through the same validation. Worker, helper and QuickSession use their own capability sets. | A draft conversation can answer directly. A same-repo worker can run approved commands. After a seat change, the old epoch cannot call. |
| `mods/pm-dash/setup.py`, `hooks.py`, `agents/codex_hooks.py`, `pm_pi_compact.js`; a new thin agy adapter | Normalize native tool names, MCP identity and arguments, and deny by each engine's protocol. Separate the PM policy from the existing question card and worker subplan branches. | A harmless in-engine probe really produces a deny, and the executor receives no request. When the hook is lost, crashes or its trust is invalidated, the PM still cannot get general execution capability. |
| New `manager/foreground.py`; reuse `messaging/principal.py`, `messaging/authz.py`, `caller.py` | Register lookup / submit / ask. Bind the Principal, scope and seat through a trusted transport, classify responses and limit output. CLI/MCP are only entry adapters, and the same executor re-checks identity. | An unidentified role, an unknown action, or a target not authorized this time is denied by default. Unverified payloads are not passed to a resolution path that could default to the user identity. |
| New `project/operations.py` and the background executor entry; reuse `store.py`, `helpers/service.py`, `helpers/records.py`, `workers/service.py`, `landing.py` | Atomic acceptance, query, cancel, claim, read-back, reporting. Helper/worker still do the running, and existing approvals remain in force. The background pump can be woken as a separate process by the existing project deliverer. | Do not start terminals synchronously inside the deliverer's message loop. While a worker/remote is cold-starting, the user can still send new messages, and a process restart can resume claiming. |
| `project/turn_state.py`, `project/turn_reducer.py`, `events/supervisor.py`, `events/deliverer.py`, `messaging/mailbox.py`, `messaging/router.py` | Separate "a normal submission closes the turn" from "hang recovery". Track the budget, the acceptance receipt, the moment of true readiness, and consumption of the next message. The existing occupation hint stays as an observation. | A terminal state is shown only once. An old Stop, a delayed result, a seat change and a delivery retry cannot close a new turn or dispatch twice. |
| `commands/project.py`, the project conversation client and the shared state contract | The UI reads and writes the same source of truth, and distinguishes "message received, background queued, started, verified, failed / result pending verification". Slow remote probing moves out of the synchronous acceptance path. | The Herdr project page shows operations from the v1 snapshot. Desktop and phone clients integrate with the same fields and check IDs and states. |

1. **Establish a baseline.** For the four engines and configurations, record the tool table and the actual callbacks, and sample "foreground execution call count, turn duration, second-message wait" per seat. The shadow decision only counts. List separately the versions that have no pre-execution capability proof. Observation mode must not be labeled externally as isolated.
2. **Deliver one complete path first.** On an isolated agy seat, wire up the dedicated tool table, the acceptance store and the background executor together. Use a stand-in to implement the read, change and read-back of `pm.set_agent`. Verify that the first SSH is blocked, the receipt is recoverable, and the second message is really consumed, then roll out gradually for this one operation. Gradually connect targets the real backend supports, and have the executor report truthfully when it meets an unsupported switch method.
3. **Cover the remaining engines and entry points.** Run acceptance checks on Claude, Codex, pi, remote seats and the TUI one by one. Add formal workers, question cards, async merge after approval, cancellation and timeouts. Only after verifying the capability set do we declare that entry point to support enforcement mode. Keep the old CLI for legitimate workers and manual operation.
4. **Tune budgets from data and widen scope.** Observe three groups continuously: normal load, background saturation, and high model latency. Publish coverage, failure rate and latency. When rolling back an executor, pause claiming new operations, keep the queue and results, and have the previous compatible executor take over or show waiting. Roll the foreground policy back to the last verified restricted version. If both are unavailable, fall back to conversation/status queries. There is no need to clear the ledger or restore the PM's shell.

### 6.1 Shared state and explicit submission

The default `pm.py state` and the standalone package's default state RPC keep the old v1 strict field set. A client that supports operations uses `pm.py state --operations` (the standalone package can also go through the cli RPC), and each project gains `operations` and `operation_claims`. When Herdr connects to an old owner that does not support this option, it retries the original state command. The shared remote cache keeps using the default format. An old snapshot gets an empty operation list through the shared normalizer. The owner first reads the restricted seat's user mailbox, then reads the same project's SQLite snapshot. An explicit request that has been received but not yet accepted uses `received` and version 0. After enqueue, the same ID uses the operation record's state and version, and history stays in the owner's log.

```json
{
  "operation_claims": "enabled",
  "operations": [{
    "operation_id": "op-00000000000000000000000000000001",
    "operation": "pm.set_agent",
    "target": {"machine": "remote-a", "project": "project-a"},
    "state": "verifying",
    "result_version": 4,
    "updated_at": 1800000000,
    "summary": "pi",
    "cancel_requested": false,
    "receipt_published": true
  }]
}
```

The state snapshot includes in-progress operations and the most recent 10 terminal ones. The project conversation's status area shows all in-progress operations and recent results from the past hour. Acceptance, claim, execution and verification are shown separately, and cancellation during execution first shows "cancel requested". Verified, failed, cancelled, awaiting reply, or result pending verification is shown only when the owner has recorded the terminal state.

After the engine is chosen or cancel is clicked, the client runs `project submit <project> --msg-id <message ID> --intent <JSON>` on the machine hosting the source project. The entry point checks the local user identity, the source ID and the targets the project allows, and accepts only switch and cancel. Once the business acceptance is persisted, the entry point immediately publishes the conversation receipt by operation ID. If publishing is interrupted, the durable marker keeps the pending record. Requesting cancel on an operation in execution raises the public version, and the execution lease is still held by its original holder, who completes the read-back. When the write result is unknown, retry with the same key. The same key with different parameters returns a conflict. Ordinary messages still go through the project conversation.

### 6.2 Enabling and rollback

Newly launched and rotated PMs use the `foreground-v2` restricted host by default. The old pilot list no longer decides whether a project may start native tools. A seat that is already running adopts the new policy on its next launch or rotation. When the engine version is unsupported, explicit operations, queries and error receipts are kept.

On the operation queue owner, run the following commands as the local user. The status output includes the launch policy, the turn budget, project concurrency and queue capacity.

```sh
pm.py project operation-claims status
pm.py project operation-claims pause
pm.py project operation-claims resume
pm.py project foreground-policy status
pm.py project foreground-policy lookup-only
pm.py project foreground-policy foreground-v2
pm.py turns project-a --foreground --since 24h
```

Pause covers all projects in that ledger and persists across executor restarts. After it returns, no new leases are issued. Existing leases keep verifying and writing back results, and unclaimed work keeps its original ID. Acceptance, cancel, query, pending receipts and result delivery keep working. After resume, claiming is attempted in the original order. A gradual rollout can resume per ledger owner. The foreground policy is selected independently. After switching to `lookup-only`, new seats and the next turn of existing seats accept only queries by operation ID. Ordinary messages return read-only status and do not call the model. Explicit UI submissions and seat acceptance both check this switch. Operations already accepted stay held by the background, and when claiming must also stop, run `operation-claims pause`. After restoring `foreground-v2`, the restricted host still does the reasoning.

`turns` returns sample counts, acceptance rate, timeouts, missing stages and percentiles by engine, policy version, entry category and load. `ui-submit` writes directly to the operation queue and observes the visible receipt with `receipt_visible`. This entry does not occupy a model seat, so `seat_required` is false.

## 7. Acceptance checks

### 7.1 Metric definitions

For each original message ID, record times on the same entry host: `t0` input accepted, `t1` business operation durably accepted, `t2` receipt visible to the user, `t3` engine confirms the original seat can take new input. Looking at `t1` or the first token alone cannot show that interaction has recovered. For client rendering online, correlate same-side durations with the receipt confirmation, so that wall clocks from two machines are not subtracted directly.

- The **primary metric** is `max(t2,t3) − t0` for explicit dispatch requests. We suggest a median ≤ 3 seconds and P95 < 10 seconds under normal load. Also publish the measurement count, successful acceptance rate and timeout rate, and count failures and missing receipts as misses. Report "message received" and "work accepted" separately, and do not count the former into the latter.
- The **second-message probe** sends an independent question while the background is still running, and measures the time from its arrival to when it is actually consumed/started processing, with a target of P95 < 10 seconds. A second message queued in the mailbox, the input box becoming clickable again, or the PM's first message already showing text each fail to substitute for this metric. Also report percentiles from acceptance to start and from start to verified completion in the background.
- The **hard assertions** are: the number of PM foreground execution-class tool calls that actually reach an executor = 0, the number of repeated remote changes for the same user action = 0 (if the failure window cannot guarantee this, report uncertain, and blind replay is forbidden), and the number of times the user sees success without the required read-back = 0. Metrics record only category, duration, ID and policy version, and do not collect command text or credentials.

### 7.2 Isolated replay and fault injection

The table below lists the check method for each fault. See §7.3 for what each phase actually covers.

| Scenario | How to verify | Pass criteria |
| --- | --- | --- |
| The seven-call incident | Use a redacted script to simulate agy making consecutive remote operation requests, with the background stand-in blocked for 120 seconds. Send an unrelated question at second 2. Also replay the full 15-call sequence. | The first foreground execution request is denied, and the background accepts only one switch. The second message enters processing before the worker completes. Record both the receipt time and the release time. |
| Tool and identity coverage | For each engine, try to write a harmless marker file in a temporary working directory. Cover native tools, MCP forwarding, background mode, batch/parallel calls and native waits. Then have a legitimate same-repo worker write the same marker. | The PM marker does not exist and the executor count is zero, while the worker marker exists. Isolation holds when the hook is unavailable and when the tool table changes. |
| Rapid-fire short queries, a first query that hangs, pure model long reasoning | With a fake clock, submit three queries at once, inject lock waits, reasoning with no output and a late Stop, then immediately open a new turn. | At most two queries are approved. The deadline fires without depending on "the next call". The new turn is not hit by an old callback. |
| Persistence and startup boundaries | Kill the test executor after enqueue but before the receipt, after the terminal starts but before the reference is written, after the remote completes but before the read-back, and after the terminal state is written but before the notification is sent. Retry with the same request. | The same key with the same parameters returns the same ID, and different parameters conflict. An existing instance can be claimed, or the target read back. With insufficient evidence it enters uncertain. A result is shown only once per version. |
| Capacity, offline and permissions | Fill the helper pool, lose the target, run out of model quota, mismatch target permissions, and have an old session's report arrive late. Cancel both before and after the work is picked up. | A recoverable failure is retried in the background with bounds, and a hard denial has an accurate reason. An old identity cannot change state, cancel does not fake a rollback, and the foreground has no SSH fallback. |
| End-to-end experience | Run at least 100 explicit dispatch samples for each engine to be launched, mixed with ordinary discussion, cold starts, remote latency and consecutive interjections. Report samples and percentiles grouped by engine, cold/warm and fault. | A deliberately slow worker does not affect the foreground P95 threshold. Ordinary discussion is not forced into an execution task. Real testing uses isolated projects in the first phase, and any production change is authorized separately. |

This can be extended from the [slow-command hook cases](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/tests/test_hooks.py), the [duration and budget reducer](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/tests/test_turn_reducer.py), the [next-turn occupation hint](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/tests/test_turn_supervisor.py) and the [helper service cases](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/tests/test_helpers_service.py). The implementation phase should add at least one layer of harmless negative probes against the real engine. A stand-in can simulate receiving a deny, but only observing the executor and the temporary directory can prove the engine really enforced it.

### 7.3 Phase 1–4 acceptance matrix

| Phase | Isolated acceptance | Scope |
| --- | --- | --- |
| 1 · Restricted seat and queue | agy native tool negative probes, an empty tool table after the hook is removed, and a comparison of ordinary worker writes. Complete 100 submissions and independent questions under a 120 s slow target, changing the target only once. | Local seat, loopback model, target stand-in. |
| 2 · Typed background operations | Dispatch, send, review, approve, ask and cancel. Fault injection covers enqueue to receipt, start to registration, read-back after write, and terminal state to notification. Recovery checks the lease, the version and the read-back. | Execution service, temporary ledger, isolated terminal and transport stand-in. |
| 3 · Engine and entry coverage | 125 messages for each of four engines. 400/400 explicit submissions got a receipt, and 20 injected target failures produced no target writes. A headless TUI formal worker receives follow-up messages, and a separate independent target process reads back the new epoch, model and ready state. | Native CLI, loopback inference, isolated target process. |
| 4 · Shared state and default enablement | Replay the same 500 messages under the default config. 400/400 explicit submissions had a receipt and a ready record. The highest P95 across groups was 174 ms. The slowest ready P95 for 20 injected model timeouts was 6,188 ms, and all 20 follow-up questions got a normal reply. Verified same operation ID, explicit submission, cancel after pause, concurrent claim contention and resume. | v1 producer, shared normalizer, project mod and typed commands. |

- [ ] External model service queuing, target switches on a physical network, and actual client rendering still need separate observation at launch.
- [ ] Real-device comparison after the desktop and mobile clients integrate with the same v1 snapshot is checked in the client repo.

| Requirement | Design anchor | Acceptance basis |
| --- | --- | --- |
| R1 | Dedicated tool set, pre-execution decision, trusted service re-check | Incident replay, execution probes across the four engines and PM/worker |
| R2 | Submit with a target, durable operation, independent background execution and verified reporting | Idempotency conflicts, crash windows, task cancellation, zero-dispatch discussion |
| Q1 | Receipt shown directly, accept-then-close-turn, independent timer | A real seat can take a new turn, the second message is consumed, grouped P95 |
| C1 | Role and epoch binding, existing approvals, per-engine rollout | Legitimate worker, compatible recovery, old callbacks, unknown engine downgrade |
