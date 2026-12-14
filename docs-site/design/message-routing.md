---
title: "Message scheduling, routing and transport across machines"
editLink: false
---

# PM message scheduling, routing and cross-machine transport architecture

::: info Design note (translation)
This is an English translation of a design note from the dudu repository; the Chinese original is on [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/pm-message-routing.md). Status today: **Implemented (workers on other machines are experimental)**. It records the plan and trade-offs at the time it was written, so parts may differ from how dudu works today. For how to use dudu, follow the other pages. "PM" in the text means the orchestrator.
:::

> **Status: implemented; cross-machine workers are experimental.** Written 2026-11-25. Envelopes, mailboxes, the router, the single typist and the unified report path were implemented at the end of November 2026 and are on by default. Transport for cross-machine and self-hosted workers is implemented too, but it must be turned on with `experimental.remote_workers` in the config. It is off by default.
> **Background**: this note extends `docs/design/pm-stuck-root-fix.md` (task `#328`, called "the root-cause design" below). It checks against `docs/design/pm-turn-and-delivery-reliability.md` (task `#301`) and the current main-line code (`4c5507c`), and gives a modular design that can be implemented directly as written.
> **Path conventions**: Python module paths without a prefix live under `mods/pm-dash/skill/scripts/pmlib/`. `<ledger_home>` is the ledger root on the orchestrator's machine (for example `~/.dudu`). `<worker_state>` is the small local state directory of a remote or self-hosted worker. The Herdr host interface docs are quoted read-only from `~/.config/herdr-app/AGENTS.md` and `herdr.d.ts`. `hc` behavior is quoted from `hc --help` for each subcommand and from `hc schema` (`herdr-core 0.1.22`).

---

## 0. Conclusions first, and a check of the agreed direction

### 0.1 Core goal and scope

Today `pmlib` mixes "what to send", "who to send it to", "when to wake or hold", "which terminal to type into" and "how the other side's report gets written back to the ledger" across more than 20 modules. Terminal typing is scattered over 14 `hc.send` calls, 5 `hc.keys`/`hc.interrupt` calls and 7 `tui` calls in the backend, plus 5 raw `hc send` call paths in the frontend `mods/pm-project/main.js` (`3855, 3945, 3959, 4557, 8040`). Addresses are told apart by bare string prefixes. Worker reports and hooks read and write the local ledger files directly. Identity is inferred from the `HC_TERMINAL_ID` environment variable. The existing "remote projects" in the UI (`mods/pm-project/main.js:612, 666, 671, 2915, 2938` run the whole `pm.py` on the remote through `remotePmArgv`) mean "the orchestrator and the ledger are both on the remote, and the UI views them across machines". That is not what the user wants now: **"the orchestrator and the ledger are on this machine, and workers are on a remote machine or in a self-hosted environment"**.

In the same change as the phase 3 rewrite of the root-cause design (message lifecycle), this design splits the PM-side message and report path into three layers with orthogonal duties: **envelope and mailbox (Envelope & Mailbox)**, a **pure-function router (Router)** and a **transport layer (Transport)**. It also gets the cross-machine seam right in one go: **later, to plug in an `hc` remote terminal (`<machine>/t7`) or a self-hosted worker, you only add one `Transport` implementation and fill in the surrounding prerequisites such as worktree and code sync. The router, the mailbox, the state machines and the business callers do not need to be reopened.**

```mermaid
flowchart TB
    subgraph Callers["Callers (know only logical addresses and envelopes)"]
        UI["Project UI / CLI\npm.py project send|interrupt"]
        PM["Orchestrator commands\ndispatch / send / approve / notify"]
        WK_CMD["worker / helper reports\npm.py update | log | remember | helper done"]
    end

    subgraph L2["Layer 2: pmlib/messaging (pure logic and append-only storage, zero terminal IO)"]
        AUTHZ["Identity check and authorization\nPrincipal + authorize_envelope()"]
        ROUTER["Pure-function router\nRouter.route(env, snapshot) -> RouteDecision"]
        REG["Endpoint registry\nEndpointRegistry: LogicalAddress -> Endpoint"]
        MB["Append-only mailbox and idempotency index\nMailboxStore (seq cursor + state snapshot)"]
    end

    subgraph L3["Layer 3: supervisor driving, report applying and transport adapters"]
        SUP["Endpoint supervisor and single typist\nSupervisor + EndpointDriver"]
        APPLIER["Idempotent report applier\nReportApplier -> Ledger / Updates / Memory / Helpers"]
        TR["Unified transport contract Transport\ndeliver() / observe() / interrupt() / capabilities"]
    end

    subgraph Transports["Transport implementations (pluggable per machine shape)"]
        T_LOCAL["LocalHcTransport + LocalTuiAdapter\n(implemented in phase 3)"]
        T_REMOTE["RemoteHcTransport (<machine>/t7)\n(implemented in phase 6a)"]
        T_SELF["SelfHostedPullTransport (one-way outbound pull)\n(implemented in phase 6b)"]
    end

    UI --> AUTHZ
    PM --> AUTHZ
    WK_CMD -->|"write to local outbox"| TR
    TR -->|"cross-machine/local sync of inbound reports"| AUTHZ
    AUTHZ --> ROUTER
    REG --> ROUTER
    ROUTER --> MB
    MB --> SUP
    MB --> APPLIER
    SUP --> TR
    TR --> T_LOCAL
    TR --> T_REMOTE
    TR --> T_SELF
```

### 0.2 Evidence-based check of the agreed direction, and three corrections

As the task asked, each point of the agreed direction was first checked against the source code and `hc schema`. The overall structure holds. But the real behavior of the code and of `hc` shows three details that the design must correct head-on (R1–R3):

| Agreed direction | Verdict | Evidence and required precise corrections |
| --- | --- | --- |
| **1. Implement together with phase 3 of the root-cause design; no general message bus, no resident global message service** | **Holds fully** | On this machine we keep reusing the per-project supervisor process that is started on demand (today `pm.py deliver`, `events/deliverer.py:86-120`). It may exit when idle, and `ensure_running` starts it on a read or on inbound traffic. No cross-project daemon and no external broker are introduced. |
| **2. Three-layer split (envelope and mailbox / pure-function routing / transport interface)** | **Holds, with two corrections (R1, R2)** | **Correction R1 (domain envelopes vs session bootstrap primitives)**: an inventory of all `14 + 5 + 7` terminal write points shows that `manager/service.py:326, 388` type `"exec pm.py seat ..."` into a bare shell, `workers/codex_pool.py:304` types `"/fast"` into a pooled warm-standby terminal, and `events/stalls.py:390` / `helpers/watch.py:150` / `workers/send.py:127` use `hc.keys` to auto-dismiss safety confirmation prompts. These are **low-level terminal control before a session is born or while a confirmation prompt is up**, not business messages. If they were put into domain envelopes, a session switch (G4) would retype `"exec ..."` into a model session that has already started. So they belong to the session launcher and `Transport.unblock_prompt()`. They are serialized by the same per-endpoint typing lock, but they do not enter domain routing.<br>**Correction R2 (terminal delivery state machine vs ledger report transaction state machine)**: messages sent to an agent terminal follow the four states of section 3.7 of the root-cause design (`accepted → typed → consumed → answered`). But the reports a worker sends back to the ledger (`update`/`log`/`remember`/`helper done`) end at the **ledger state machine (`ledger://<slug>`)**, not at a terminal PTY. There is no "typed into the terminal" and no "model finished a turn". Forcing the four states onto them would confuse "the ledger has been written" with "the PM has read the report". So the same `Envelope` structure carries two orthogonal sub-state chains: report envelopes go `queued → accepted → applied \| rejected`. If, after a successful apply, policy requires notifying the PM, a separate event envelope is derived and put into the `pm://<slug>` mailbox, where it goes `accepted → typed → consumed → answered`. |
| **3a. The supervisor can run on a different machine from the ledger; across machines only two append streams ("mailbox + observation journal") flow, synced by offset** | **Holds, with a correction to how offsets are represented (R3)** | **Correction R3 (a 64-bit monotonic record number `seq` replaces raw byte offsets as the cross-machine cursor)**: `hc file --help` and `hc schema` show that (1) the `offset` in `hc file read --on <machine> --offset <N> --limit <L>` is a **1-based line number**, not a byte offset (response cap 8 MB); (2) `hc file write --on <machine>` is a **whole-file atomic replace** (`Swapped in whole`, cap 8 MB), and **there is no remote file append primitive**. On top of that, cross-platform line endings or log segment rotation break raw byte offsets. So both JSONL append streams give every record a `seq: int` that increases strictly across segments (starting at 1). Locally a `(seq → file segment, byte_offset)` index allows $O(1)$ lookup. Cross-machine sync always pulls/pushes incrementally by an `after_seq` cursor. Using `hc file write` to overwrite a stream that is being written is strictly forbidden. |
| **3b. Reports go through envelopes too (worker writes a local outbox → transport carries it back to the ledger machine → idempotent apply)** | **Holds fully** | A local worker uses `LocalHcTransport` and goes through the same synchronous pass-through pipeline `ReportClient → Authz → ReportApplier` (it takes milliseconds and keeps the original CLI exit codes and error text). When a remote/self-hosted worker is offline, reports land in a local `outbox.jsonl` and are replayed idempotently by `idempotency_key` once the link is back. |
| **3c. Envelopes carry identity explicitly; the ledger side checks role permissions** | **Holds fully, and removes an existing forgery risk** | In the current code, `events/stalls.py:226` works around the `is_pm_caller` check in `landing.py:314` by injecting `env["HC_TERMINAL_ID"] = pm_term` when it starts a child process, forging the orchestrator terminal's identity. The new design replaces guessing identity from environment variables with an explicitly issued and verified `Principal`, which removes this risk at the root. |
| **4. Self-hosted workers pull their mailbox over a one-way outbound link; the ledger lives only on the orchestrator's machine** | **Holds fully** | A self-hosted worker stores only its own copies of `inbox.jsonl`, `outbox.jsonl` and `obs-journal.jsonl`, plus its credentials. It pulls its mailbox and pushes observations and reports over outbound HTTPS or SSH standard streams. No inbound port or NAT traversal is needed. |

### 0.3 Consistency with the invariants and guarantees of the root-cause design (`pm-stuck-root-fix.md`)

This design keeps all ten invariants (I1–I10) and all five message guarantees (G1–G5) of the root-cause design. Four of them touch cross-endpoint and cross-machine extension. Their precise generalizations are below. None is weakened:

| ID | Wording in the root-cause design | Consistency and generalization in this note |
| --- | --- | --- |
| **I1** | Turn identity `turn.id = <terminal>:<foreground pid>:<hc turn + 1>` | **Generalized**: with several machines a bare `<terminal>` (such as `t7`) can collide across machines. It becomes `<endpoint_uid>:<session_epoch_or_pid>:<turn_seq>` (for example `hc:local:t12:48291:455`, `hc:remote-a:t7:19022:12`, `sh:node-1:ep3:8812:4`). The phase 1 snapshot moves to the structured `Endpoint` at the same time (see sections 3 and 9). |
| **I2, I3, I5** | No stuck report without positive evidence; single-snapshot reads; pure-function reducer | **Kept as is**. Remote and self-hosted endpoints use exactly the same observation record format as local ones, so the reducer does not need to know where a machine is. |
| **I4** | Snapshot freshness is explicit; when the supervisor heartbeat is stale the state is `unknown`, never extrapolated | **Extends naturally to cross-machine partitions**: when `hc machine ls` shows a remote machine with `state != "connected"`, an RPC returns `{"kind": "unavailable"}`, or a self-hosted worker's pull/heartbeat lease times out, the endpoint state always reduces to `health: "unknown"` (with `link_state: "disconnected"`). It is **never judged `stalled` or `offline`/`gone`**, and every destructive automatic action (such as auto-reclaim or reassignment) is suspended. |
| **I6** | Only one process types into the orchestrator terminal | **Generalized to one typist per endpoint**: from phase 3 on, this covers not only the orchestrator seat but every managed endpoint (worker, reviewer, helper). Outbound delivery, confirmation-prompt keys and interrupts all go through `Transport`, called by the single driver that holds that endpoint's `typist.lock`. The lock-free concurrent background `pm.py _deliver-send` (`workers/send.py:170-193`) and direct frontend `hc send` are removed. Note: the turn reducer (`turn_reducer`), which tracks fine-grained turn phases, and the W1–W5 automatic recovery ladder still cover only the orchestrator seat in phases 1–4. Stuck checks for local workers stay in `events/stalls.py` for now (switched to envelopes and the `Transport` interface), and are merged into the reducer in phase 5 (aligned with section 4.6 and the scope note at the end of the root-cause design). |
| **I7 & G1–G5** | Inbound content is the system's responsibility until it "has been read and that turn has finished normally" | **Kept as is and closed in both directions**: conversational deliveries to both the orchestrator and workers obey G1–G5. A worker → ledger report envelope stays in the worker's local `outbox.jsonl` and is retried until the ledger's `ApplyReceipt(applied|rejected)` arrives. A rejection always produces explicit feedback to the worker or the orchestrator (section 6.4). The target file and the idempotency key are committed atomically in a single file (sections 2.3 and 2.5). Neither side loses anything, swallows errors silently or redoes work. |
| **I8, I9, I10** | Recovery ladder, foreground occupancy budget, the user can always stop things and is kept informed | **Kept as is**. For transports that cannot interrupt (`can_interrupt=False`), I10 requires stating the capability limit truthfully on the spot and offering alternatives: cancel the queued item or take over (see 5.4 and 11.5). |

---

## 1. Module boundaries, interface signatures and where existing modules go

### 1.1 Layer placement and dependency direction (aligned with `tests/test_layers.py`)

In `mods/pm-dash/skill/scripts/tests/test_layers.py:21-41` the repo uses a static AST check to enforce a five-layer directed acyclic graph (Layer 0 → Layer 4) and an import-at-the-top rule (no lazy `import` inside functions, so a long-running process never mixes old and new code after a hot update). The new modules fit strictly into the existing layers and add no reverse edges or cycles:

- **Layer 0** (unchanged): `__init__`, `errors`, `osutil`
- **Layer 1** (unchanged): `config`, `context`, `home`, `store`, `gitrepo`, `procs`, `terminals`, `agents`
- **Layer 2** (adds `"messaging": 2` and `"project/turn_reducer": 2`, removes the old `"events/policy": 2`):
  - `pmlib/messaging/` depends only on Layer 0, Layer 1 and the pure domain models that are also in Layer 2 (`ledger/task`, `project/project`, the `caller` base types).
  - The concrete `Transport` implementations (`local_hc.py`, `tui.py`, the future `remote_hc.py` and `self_hosted.py`) only call Layer 1's `terminals/hc`, `terminals/tui`, `procs` and `agents/turn_adapters`. So placing them in `pmlib/messaging/transports/` (Layer 2) lets every Layer 3 business service use them directly, without adding sideways edges inside Layer 3.
- **Layer 3** (adds `"reports": 3`):
  - `events/` (including `supervisor.py`): depends on Layer 2's `messaging` and `project/turn_reducer`. It drives outbound mailbox delivery, samples the observation journal and runs the recovery ladder.
  - `reports.py`: sits at the top of Layer 3, `ARROWS["reports"] = {"reactions", "review", "workers", "helpers", "events"}` (same level as `landing`). It implements `ReportClient` (builds and sends report envelopes) and `ReportApplier` (checks authorization and calls `Updates`/`Ledger`/`MemoryLayer`/`Helpers` to write idempotently). `ReportApplier` is mounted onto the supervisor loop with the same registration-injection pattern as the existing `procs.py:510-523` (`deliver_watchers`), so `events` does not import `reports` in reverse.
- **Layer 4** (unchanged): `cli`, `commands`, `hooks`, `views`, `compat`.

### 1.2 Core interface signatures (Python 3.11+)

```python
# === pmlib/messaging/address.py (Layer 2) ===
from dataclasses import dataclass
from typing import Literal, Protocol

AddressKind = Literal["pm", "worker", "reviewer", "helper", "ui", "discord", "hub", "ledger"]
RuntimeKind = Literal["hc", "tui", "self_hosted", "virtual"]

@dataclass(frozen=True, slots=True)
class LogicalAddress:
    kind: AddressKind
    project: str                 # project slug; "" for hub
    target: str                  # pm->slug, worker/reviewer->task_id, helper->"<owner_kind>:<owner_id>/<name>",
                                 # discord->channel_id, ui->slug, ledger->slug, hub->"local"
    def to_uri(self) -> str: ... # e.g. "pm://dudu", "worker://dudu-dudu-foo", "helper://pm:dudu/probe"
    @classmethod
    def parse(cls, uri: str) -> "LogicalAddress": ...

@dataclass(frozen=True, slots=True)
class Endpoint:
    runtime: RuntimeKind         # "hc" | "tui" | "self_hosted" | "virtual"
    machine: str | None          # None means the orchestrator's own machine; machine name for remote hc; registered node ID for self-hosted
    terminal: str                # "t12" for hc (no machine prefix and no "hc:"); pane id for tui; slot name for self-hosted
    workspace: str = ""          # hc workspace / TUI session
    session_id: str = ""         # model session ID or self-hosted session code
    agent_kind: str = ""         # "claude" | "codex" | "agy" | "pi" | "other"
    fg_pid: int | None = None    # current foreground pid (anchors turn identity)
    epoch: int = 1               # bumped on every rotate / reattach / escalate, isolates leftover messages from old sessions

    @property
    def uid(self) -> str:
        """Globally unique endpoint key, e.g. 'hc:local:t12', 'hc:remote-a:t7', 'sh:node-01:slot-0'."""
        host = self.machine or "local"
        return f"{self.runtime}:{host}:{self.terminal}"

class EndpointRegistry(Protocol):
    def resolve(self, addr: LogicalAddress) -> Endpoint | None: ...
    def reverse_lookup(self, endpoint: Endpoint) -> list[LogicalAddress]: ...
```

```python
# === pmlib/messaging/principal.py & authz.py (Layer 2) ===
RoleKind = Literal["user", "pm", "worker", "reviewer", "helper", "supervisor", "hub", "discord"]

@dataclass(frozen=True, slots=True)
class Principal:
    role: RoleKind
    actor_id: str                # e.g. "user:ui", "pm:dudu", "task:dudu-dudu-foo", "helper:pm:dudu/probe"
    project: str
    machine: str | None = None   # None = this machine
    task_id: str = ""            # task ID bound to the worker / reviewer / task-owned helper
    helper_name: str = ""
    helper_mode: Literal["", "readonly", "exec"] = ""
    for_task: str = ""           # target task ID bound to an exec helper delegated by the PM (e.g. land-<tid>)
    epoch: int = 1               # endpoint epoch at issue time
    credential_id: str = ""      # token ID (local spawn token, or remote/self-hosted enrollment credential ID)

@dataclass(frozen=True, slots=True)
class AuthzDecision:
    allowed: bool
    reason: str = ""

def authorize_envelope(
    principal: Principal,
    envelope: "Envelope",
    snapshot: "RoutingSnapshot",
) -> AuthzDecision: ...
```

```python
# === pmlib/messaging/envelope.py & mailbox.py (Layer 2) ===
Priority = Literal[0, 1, 2, 3, 4]  # 0=CONTROL, 1=USER, 2=RESUME, 3=DIRECT, 4=BATCH

DeliveryState = Literal[
    "accepted", "typed", "consumed", "answered", "failed", "expired", "superseded"
]
ReportState = Literal["queued", "accepted", "applied", "rejected"]

@dataclass(frozen=True, slots=True)
class Envelope:
    env_id: str                  # globally unique ID: "env_<utc_ms_hex>_<rand8>"
    idempotency_key: str         # dedup key (passed in by the caller or derived by a deterministic rule)
    schema_version: int          # always 1
    created_ms: int              # UTC milliseconds when the sender created it
    kind: str                    # e.g. "chat.user", "cmd.brief", "cmd.send", "cmd.approve_land",
                                 # "event.batch", "ctrl.interrupt", "report.update", "report.log", ...
    sender: Principal
    recipient: LogicalAddress
    project: str
    cause: dict[str, object]     # {"kind": "user"|"task_transition"|"stall"|..., "ref": ...}
    priority: Priority
    body: dict[str, object]      # structured payload; terminal deliveries carry "text": str, reports carry a dict of command arguments
    attachments: tuple[str, ...] = ()  # logical references to attachments (relative path or content hash; large files are not inlined)
    coalesce_key: str = ""       # merge/fold key (e.g. consecutive state events of the same task)
    require_reply: bool = False  # True -> must reach answered (user messages, report batches); False -> done at consumed
    max_attempts: int = 3
    ttl_ms: int = 0              # 0 means never expires

@dataclass(frozen=True, slots=True)
class MailboxItem:
    seq: int                     # 64-bit monotonic number in the mailbox append stream (increments from 1)
    envelope: Envelope
    state: DeliveryState | ReportState
    attempts: int
    accepted_ms: int
    updated_ms: int
    target_endpoint_uid: str = ""
    bound_turn_id: str = ""
    last_error: str = ""

class MailboxStore:
    """Manages one mailbox stream (JSONL segment files + materialized state snapshot + idempotency key set + typing lease)."""
    def enqueue(self, env: Envelope, *, initial_state: str = "accepted") -> tuple[MailboxItem, bool]:
        """Idempotent enqueue: if idempotency_key already exists, return the original item with created=False."""
    def transition(self, env_id: str, to_state: str, *, now_ms: int, **meta: object) -> MailboxItem: ...
    def pending_for_endpoint(self, endpoint_uid: str) -> list[MailboxItem]: ...
    def read_stream_after(self, after_seq: int, *, limit: int = 200) -> tuple[list[dict], int]: ...
    def record_intent(self, env_id: str, *, pre_turn: int, pre_status_ms: int, now_ms: int) -> None: ...
    def acquire_typist_lease(self, endpoint_uid: str, owner_pid: int, ttl_ms: int) -> bool: ...
```

```python
# === pmlib/messaging/router.py (Layer 2) ===
ActionKind = Literal["deliver", "hold", "coalesce", "drop_duplicate", "apply_report", "mirror_only", "reject"]

@dataclass(frozen=True, slots=True)
class RouteDecision:
    action: ActionKind
    endpoint: Endpoint | None
    priority: Priority
    wake: bool                   # whether the target endpoint must be started/woken right away
    if_idle_only: bool           # True -> type only when the target endpoint is idle (e.g. report batches); False -> may type while it is working
    hold_reason: str = ""        # explicit reason when action == "hold" (for UI display or log audit)
    settle_until_ms: int = 0     # debounce settle deadline (e.g. the 8 s window for back-to-back question cards)
    coalesce_into_env_id: str = ""
    rule_id: str = ""            # ID of the matched routing table rule (e.g. "R-USER-PM"), for unit test asserts and debugging

class Router:
    """Pure-function router: takes an envelope and the current read-only snapshot; does no file writes, subprocesses or network calls."""
    def route(self, env: Envelope, snapshot: "RoutingSnapshot") -> RouteDecision: ...
```

```python
# === pmlib/messaging/transport.py (Layer 2) ===
LinkState = Literal["connected", "connecting", "disconnected", "unauthorized"]

@dataclass(frozen=True, slots=True)
class TransportCapabilities:
    can_report_status: bool      # whether the endpoint reports explicit status words (e.g. OSC 7501 idle/working; dynamically False when hc reported==False)
    can_interrupt: bool          # whether interrupting the current turn is supported (Esc / SIGINT / remote cancel)
    can_unblock_keys: bool       # whether sending confirmation-prompt keys is supported (hc keys)
    can_observe_screen: bool     # whether screen text summary sampling is supported
    can_observe_procs: bool      # whether foreground process tree sampling is supported
    can_observe_transcript: bool # whether step-level transcript delta sampling is supported
    delivery_mode: Literal["push", "pull"]
    supports_if_idle: bool       # whether the lower layer natively supports an atomic --if idle check (must be False when can_report_status==False)

@dataclass(frozen=True, slots=True)
class DeliverOutcome:
    status: Literal[
        "typed",                 # injected into the target session's input (started_turn says whether a turn started; None for stateless endpoints)
        "status_mismatch",       # if_idle=True was passed but the target is no longer idle (hc error.kind=="status_mismatch"); not injected
        "blocked_prompt",        # target is stopped at a confirmation prompt (hc error.kind=="blocked"); not injected
        "endpoint_gone",         # positive evidence that the target terminal/session has exited or does not exist (hc finished / not_found)
        "partitioned",           # machine unreachable / link down (hc unavailable / machine_unknown; must map to unknown)
        "timeout_uncertain",     # transport call timed out (>70s); cannot tell whether the bytes reached the PTY (reconcile via pre_turn)
        "rejected",              # format- or protocol-level rejection (not retryable)
    ]
    started_turn: bool | None = None
    observed_turn: int | None = None
    observed_status_ms: int | None = None
    detail: str = ""

@dataclass(frozen=True, slots=True)
class InterruptOutcome:
    # Matches the real four states of hc schema InterruptResult.outcome, plus three transport-layer states:
    status: Literal[
        "stopped",               # left working, or the shell is back at its prompt
        "exited",                # the process exited because of the interrupt signal (e.g. a non-reporting terminal exits on ctrl+c)
        "still_working",         # no stop observed within the timeout window
        "unknown",               # target does not report status (reported==False); hc cannot tell whether the interrupt worked
        "unsupported",           # the transport implementation does not support interrupts (can_interrupt==False)
        "partitioned",           # cross-machine link is down
        "endpoint_gone",         # target terminal has ended or does not exist
    ]
    key_sent: str = ""           # key hc actually sent: "esc" for status-reporting programs, "ctrl+c" for non-reporting ones
    detail: str = ""

@dataclass(frozen=True, slots=True)
class ObserveBatch:
    link_state: LinkState
    observations: tuple[dict[str, object], ...]  # normalized observation events (fed straight to turn_reducer)
    next_cursors: dict[str, int]                 # {"transcript_seq": ..., "obs_seq": ...}
    inbound_reports: tuple[Envelope, ...] = ()   # report envelopes brought back piggybacked from the remote outbox

class Transport(Protocol):
    def capabilities(self, endpoint: Endpoint) -> TransportCapabilities: ...
    def deliver(
        self, endpoint: Endpoint, item: MailboxItem, *, if_idle: bool, timeout_s: float
    ) -> DeliverOutcome: ...
    def observe(
        self, endpoint: Endpoint, cursors: Mapping[str, int], *, include_screen: bool, include_procs: bool
    ) -> ObserveBatch: ...
    def interrupt(self, endpoint: Endpoint, *, timeout_s: float = 5.0) -> InterruptOutcome: ...
    def unblock_prompt(self, endpoint: Endpoint, keys: Sequence[str]) -> bool: ...
```

### 1.3 State ownership and the single typist

| State data | Sole owner module | Allowed readers | Constraints |
| --- | --- | --- | --- |
| Mailbox streams `mailboxes/<box>/mailbox.*.jsonl` and `mailbox.state.json` | `messaging/mailbox.py` | `events/supervisor.py`, `reports.py`, `views/` (through a read-only snapshot) | Every write must hold `<box>/mailbox.lock`. State transitions may only append events and refresh the snapshot. Other modules must never edit the JSON by hand. |
| Endpoint typing lease `endpoints/<uid>.typist.lock` | `events/supervisor.py` (`EndpointDriver`) | The fallback direct-send path (only tries a non-blocking lock grab when the supervisor is not ready) | **System-wide single-typist contract**: only the process holding `<uid>.typist.lock` may call `Transport.deliver()` or `Transport.unblock_prompt()` for that endpoint. |
| Observation journal `*-turn-journal.jsonl` and turn snapshot `pm-turn.json` v2 | `events/supervisor.py` + `project/turn_reducer.py` | `commands/project.py`, `views/state.py`, frontend mods | Hooks only append observation lines. No reader pieces together terminal state on its own to extrapolate "stuck" (I3, I4). |
| Ledger tasks and project registry `tasks/<id>.json`, `pms/<slug>.json` | `ledger/ledger.py`, `project/project.py` | Read-only for everyone; only `Updates` / `ReportApplier` / `Manager` on the orchestrator's machine may write | **Exists only on the orchestrator's machine**. A remote or self-hosted worker has no local `tasks/` directory. |
| Report idempotency table `projects/<slug>/applied-reports.json` | `reports.py` (`ReportApplier`) | `reports.py` | `idempotency_key -> ApplyReceipt` is recorded in the same critical section as the task/memory write. |

**Who is the single typist of each endpoint?**
1. **The local orchestrator endpoint (`pm://<slug>`) and local/remote `hc` worker endpoints (`worker://<tid>`, `reviewer://...`, `helper://...`)**: all are driven by the project's supervisor process running on the orchestrator's machine (`pm.py deliver`, internally upgraded to `ProjectSupervisor`). The supervisor keeps one non-blocking `EndpointDriver` state machine for each active endpoint in the project. It holds that endpoint's `typist.lock` and dequeues and types by priority.
2. **Cold-start fallback for the supervisor (keeps G2 available without breaking the single typist)**: when `project send`, or `pm.py send` for a project without a PM, finds after enqueueing that the supervisor heartbeat is stale, it first calls `ensure_running()` to start the supervisor. Only if the supervisor has still not taken over within 3 seconds does the caller try to take **the same `endpoints/<uid>.typist.lock`** and do one delivery itself. If the supervisor has just come up and holds the lock, the caller fails to get it and exits safely. There is never a double write.
3. **Self-hosted worker endpoints (`runtime == "self_hosted"`)**: the terminal and PTY are on the worker's own machine. `SelfHostedPullTransport.deliver()` on the orchestrator's machine only marks the envelope as "ready for pull (`ready_for_pull`)". A small agent running locally on the worker machine, `pm.py worker-agent`, is that terminal's single typist. It holds the local `typist.lock`, injects content into the local agent session, and pushes `typed` / `consumed` observation events back to the orchestrator's machine.

### 1.4 Where each existing module goes

| Existing module (under `pmlib/`) | Current duties and problems | Place in the new architecture |
| --- | --- | --- |
| `terminals/hc.py` | Thin wrapper over the `hc` CLI (the 14 `send` and 5 `keys`/`interrupt` call sites call it directly) | **Stays in Layer 1**, called only by `messaging/transports/local_hc.py`, `remote_hc.py`, the session launchers (`seat`/`codex_pool`) and read-only queries. A new AST rule in `test_layers.py` forbids business modules from calling `ctx.hc.send/keys/interrupt` directly. |
| `terminals/tui.py` | Herdr TUI socket wrapper (7 direct calls to `agent_prompt`/`agent_send_keys`/`pane_run`) | **Stays in Layer 1**. Delivery and keys are gathered into `messaging/transports/tui.py`. Maintenance only, no new features (in line with the product direction). |
| `events/policy.py` | Wake rules `wake_rule`, `is_news`, `manager_ready_for_batch` | **Deleted and moved into `messaging/router.py`**, removing the duplicate definitions of `wake_rule` and `is_news` (see section 4). |
| `events/inbox.py` | Old TUI inbox: byte-offset reads of `<pm>.log` and polling by `pm.py watch` (`52-64`) | **Deprecated and deleted in phase 5** (read-only draining kept during the transition), replaced by `MailboxStore` organized by logical endpoint. |
| `events/deliver.py` | Cursor scan of `conversation.jsonl`, builds batch text, writes `delivered.json` and `turn-cause.json` | **Split and shrunk**: batch formatting stays as `events/batch_format.py`. The cursor and "done only when that turn has finished (G5)" move into the `event.batch` envelope state machine of the `pm://<slug>` mailbox. `delivered.json` and `turn-cause.json` retire in phase 5. |
| `events/deliverer.py` | Per-project background loop, calls `hc.send` synchronously (can block up to 180 seconds) | **Upgraded to `events/supervisor.py`**: non-blocking driver for outbound mailbox delivery of each endpoint in the project, observation sampling, snapshot reduction and the recovery ladder. `deliverer.py` keeps a thin entry point for `pm.py deliver` compatibility. |
| `events/notify.py` | `pm.py notify` records to the conversation log and nudges the deliverer | **Becomes an envelope delivery wrapper**: it builds a `kind="event.notify"` envelope and hands it to `Router` for enqueueing. The branch in `commands/events.py:63` that skips the queue and types straight via `ctx.hc.send` is deleted. |
| `events/stalls.py` | Checks for stuck workers, calls `hc.keys` to dismiss confirmation prompts, forges `HC_TERMINAL_ID` to call `approve` | **Split in two**: automatic confirmation-prompt keys go through the endpoint driver calling `Transport.unblock_prompt()`. Stall escalation and auto-merge triggers send envelopes / call services with an explicit `Principal(role="supervisor")`. The environment-variable forgery in `events/stalls.py:226` is deleted. |
| `events/deps_watch.py` | Watches for prerequisites being met and records `deps-ready` events | **Stays as a supervisor watcher**. It produces `event.deps_ready` envelopes that `Router` delivers to `pm://<slug>`. |
| `project/turn_state.py` | Mixes turn state, `outbox`, `inflight`, `hc.send` (lines 853, 978) and `hc.interrupt` (line 918) | **Heavily slimmed**: turn computation moves into `project/turn_reducer.py`. `outbox`/`inflight`/`recent_msg_ids` move into `MailboxStore`. All code that calls `hc.send/interrupt` directly is deleted. `send_user_message` only writes the envelope to the queue and returns (G1). |
| `events/agy_watch.py` | Syncs the `agy` transcript and changes `TurnTracker` state directly | **Reduced to an adapter and conversation mirror**: step-level evidence is written to the observation journal through `TurnAdapter`. Final user/PM text keeps syncing to `conversation.jsonl`, but it no longer drives turn phases directly. |
| `workers/send.py` | Start-brief sending `send_when_ready`, `send_back_for` for `update --send`, lock-free background `_deliver-send` | **Rewritten and shrunk**: the start brief and `send_back` both become `cmd.brief` / `cmd.send` envelopes delivered to the `worker://<tid>` mailbox. The lock-free subprocess `_deliver-send` is deleted (the endpoint's single typist takes over). |
| `workers/service.py` | `dispatch`, `Workers.send` (line 1206), `deliver_send` (line 1238); line 1134 rejects `"/" in term` | **Decoupled from terminal details**: `dispatch` registers a structured `Endpoint` and enqueues `cmd.brief`. `pm.py send` enqueues `cmd.send` (`--wait` now waits for a receipt that the envelope reached `typed`/`consumed`). Remote and self-hosted workers are supported naturally. |
| `workers/lifecycle.py` & `project/readmodel.py` | `is_pane_live_for` (line 59) blindly returns `True` on `"/"`; `readmodel.py` skips remotes in four places | **Query the endpoint snapshot and `EndpointRegistry` instead**: when a remote machine is disconnected, return `unknown` instead of a false "alive" or false "dead". |
| `workers/reattach.py` & `workers/escalate.py` | Line 289 refuses to take over remote workers; line 401 calls `hc.interrupt` directly | `escalate` bumps `Endpoint.epoch`, sends a `ctrl.interrupt` envelope first, then switches the target endpoint. `reattach` supports reattaching remote `hc` sessions through `Transport`. |
| `workers/codex_pool.py` | Warm-standby pool starts sessions and types `"/fast"` (line 304) | **Stays as the local/remote `hc` session bootstrapper**. `"/fast"` stays in the session init step before a pool slot is bound to a business endpoint. |
| `helpers/records.py`, `helpers/service.py`, `helpers/watch.py` | `helpers/records.py:340` calls `hc.send` directly to notify the parent worker; `helpers/service.py:896` `done` writes the parent ledger directly; `helpers/watch.py:150` calls `hc.keys` directly | `helper done` sends a `report.helper_done` envelope through `ReportClient`. Notifying the parent worker becomes enqueueing `event.helper_done` into the `worker://<tid>` mailbox (if the parent worker is in `helper wait`, the router decides `hold/mirror_only`, which removes the race). |
| `manager/seat.py`, `manager/rotate.py`, `manager/service.py` | `manager/service.py:326,388` type `"exec ..."`; `manager/seat.py:398` types the takeover prompt from a background thread; `manager/rotate.py:402` calls `hc.send` directly | `"exec pm.py seat ..."` stays as a bare-shell bootstrap primitive. The first takeover prompt and the "old seat has not exited" reminder are both put into the new seat's `pm://<slug>` mailbox (bumping `epoch` and reclaiming the old session's unread envelopes per G4). |
| `landing.py` & `review/review.py` | `landing.py:355` sets `worker_live=False` for remotes; line `465` calls `send_async_later` directly | `approve` checks liveness through `EndpointRegistry` and delivers a `cmd.approve_land` envelope (remote repo constraints: see the walkthrough in 11.4). Automatic review start is triggered or suppressed through `Router`. |
| `hooks.py` | Hooks change `TurnTracker` directly, write `turns.log`/`receipts.json` (`580`), and on the worker side scan `raw_tasks()` directly and rewrite `tasks/<id>.json` (`188, 259, 548`) | **Local context reads + local observation appends only**: on any machine, hooks only read the local session context `<worker_state>/context.json` (or local token metadata) and local marker files, and only append `hook_*` lines to the local observation journal. Zero cross-machine ledger scans (details in section 6.5). `receipts.json` retires in phase 5. |
| `commands/ledger.py`, `views/status.py`, `commands/memory.py`, `commands/helpers.py` | `update`, `log`, `remember`, `helper done` write `<ledger_home>` directly; `recall`, `show`, `helper start|wait|ls|stop` read `<ledger_home>` directly | **Both reads and writes go through one gate**: the write path sends `report.*` envelopes via `ReportClient.submit()` to `ReportApplier` (sections 6.1–6.4). The read path and child helpers run through the local snapshot `context.json` / a read-only `QueryClient` / the local co-located supervisor (section 6.5). |
| `discord.py` | Board single-message updates (`208-233`) and conversation reply mirroring (`290-299`, called from `hooks.py:631, 648, 670`) | **Wrapped as an outbound mirror observer / virtual endpoint `discord://<slug>/<ch>`**, still zero overhead when not configured. |
| `mods/pm-project/main.js` (frontend) | 5 paths call raw `hc send` directly through `sendArgv` (`model.js:2684`): two fallbacks in the main input box (`3945, 3959` → `3855`), the right-hand thread input box `sendThread` (`4557` → `3898`), and the floating mini window `sendAgentWindowMessage` (`8040`) | **All moved behind backend envelope commands**: the main input box always uses `pm.py project send` (supports `--from` for large text; the 60 KB raw-send bypass is removed). The right-hand thread box and the floating mini window both use `pm.py send <target> --from -` to enqueue into a `worker://` or `helper://` mailbox. The frontend no longer calls `hc send` directly. |

---

## 2. Envelope schema and mailbox storage format

### 2.1 Envelope fields and idempotency key rules

Messages in every direction (user → PM, PM → worker/helper, system event → PM, worker/helper report → ledger, control signal → endpoint) share one outer JSON envelope structure:

```json
{
  "env_id": "env_019ae41f8c10_7f3a9c12",
  "idempotency_key": "ui:dudu:msg-9b12e4",
  "schema_version": 1,
  "created_ms": 1795648200125,
  "kind": "chat.user",
  "sender": {
    "role": "user",
    "actor_id": "user:desktop",
    "project": "dudu",
    "machine": null,
    "task_id": "",
    "helper_name": "",
    "helper_mode": "",
    "for_task": "",
    "epoch": 1,
    "credential_id": "local-uid"
  },
  "recipient": "pm://dudu",
  "project": "dudu",
  "cause": { "kind": "user_prompt", "question_task": "" },
  "priority": 1,
  "coalesce_key": "",
  "require_reply": true,
  "max_attempts": 3,
  "ttl_ms": 0,
  "attachments": [],
  "body": {
    "text": "看一下 #329 的路由表有没有漏掉 helper wait",
    "format": "plain"
  }
}
```

**IDs and idempotency keys (`env_id` vs `idempotency_key`) have separate jobs:**
- **`env_id`**: the primary key of an envelope instance, in the form `env_<48-bit UTC milliseconds in hex>_<32-bit random hex>`. It sorts roughly in time order by plain string order. It is used for log tracing, state transition references and matching transcript receipts.
- **`idempotency_key`**: the dedup key for business meaning. When the same business intent is retried after a timeout, resent after a network drop, or resent when the user clicks a failed bubble, it **must keep the same `idempotency_key`**:
  - UI user messages: `ui:<slug>:<msg_id generated by the frontend>` (reuses the fix from section 4.1 of the root-cause design, where retries keep the original `msg_id`).
  - CLI `pm.py send` / `approve`: support `--idempotency-key`. If it is not passed, the command entry point generates one and keeps it fixed for in-process retries. `approve` defaults to `approve:<task_id>:<commit_sha>:<epoch>`, so a double-clicked approval does not send the merge command twice.
  - Report commands (`update`/`log`/`remember`/`helper done`): the worker side generates `rep:<actor_id>:<local_outbox_seq>:<rand6>` when it first writes to the local `outbox.jsonl`, and persists it. From then on, no matter how long the network is down or how many times it is re-pushed, it carries this fixed key.
  - System-derived events (such as stall alarms, prerequisites ready): use deterministic business keys, such as `deps_ready:<task_id>:<dep_hash>` and `stall:<task_id>:<round_turn>:<stage>`, so duplicates never get enqueued in the first place.

### 2.2 Two sub-state machines (one shared envelope, each ending at its own destination)

```mermaid
stateDiagram-v2
    direction LR
    state "A. Terminal deliveries (chat.* / cmd.* / event.*)" as TermFlow {
        [*] --> accepted: enqueued and persisted (G1)
        accepted --> typed: single typist injected it
        accepted --> accepted: held (draft / confirmation prompt / session switch / idle-only delivery)
        typed --> consumed: hook or transcript confirms it was read (G3)
        typed --> accepted: session rotated (G4) or W6 finds it was not picked up
        consumed --> answered: require_reply=true and this turn replied (G5)
        consumed --> [*]: require_reply=false (one-way notice done)
        consumed --> accepted: this turn interrupted/errored/silent (attempts+1)
        accepted --> failed: attempts >= max_attempts
        accepted --> superseded: explicitly replaced by a new session or a cancel action
    }

    state "B. Ledger reports (report.*)" as ReportFlow {
        [*] --> queued: worker writes local outbox.jsonl
        queued --> r_accepted: transport delivers to ledger machine inbound
        r_accepted --> applied: ReportApplier validates and writes idempotently
        r_accepted --> rejected: not permitted or prior state conflict (no retry)
    }
```

### 2.3 Ordering, at-least-once delivery and idempotent apply

1. **Strict priority + FIFO within a priority**:
   For each target endpoint, the outbound queue picks the next deliverable item by `(priority ASC, seq ASC)`:
   - `P0 (CONTROL)`: `ctrl.interrupt`, `ctrl.cancel_queued` (control actions always run before any text waiting to be typed).
   - `P1 (USER)`: `chat.user` (what the user says directly in the project UI or the thread sidebar).
   - `P2 (RESUME)`: `cmd.resume_turn` (the resume prompts of W1/W2/W6 in the root-cause design, so the interrupted turn is closed before a new batch comes in).
   - `P3 (DIRECT)`: `cmd.brief`, `cmd.send`, `cmd.approve_land` (explicit point-to-point commands).
   - `P4 (BATCH)`: `event.batch`, `event.notify`, `event.helper_done`, `event.deps_ready` (background state summaries; typed only when the target endpoint is `idle`, and merged by `coalesce_key` while waiting).
   - **Anti-starvation rule**: while the orchestrator is working, `P1` can be typed right away if the runtime supports reading mid-turn (or queues it in an end-of-turn buffer). When the orchestrator is back to `idle` and there is no pending `P1/P2/P3`, `P4` items are merged into one batch and typed immediately. A steady stream of new `P4` events cannot postpone it forever (the settle window can postpone it at most to `first_event_ms + max_settle_ms`).
2. **At-least-once delivery + idempotent apply**:
   - **Terminal side**: every `chat.*` / `cmd.*` / `event.batch` typed into a terminal carries a light envelope anchor marker on its first line (for example `<hc from="pm" id="env_019ae4...">` or `[from pm.py #env_019ae4...]`). Transcripts and hooks match `consumed` precisely by `env_id` first (terminal input typed by hand without a marker still falls back to text-prefix matching). This fully avoids mismatches when the user sends the same sentence twice in a row ("continue").
   - **Ledger side (idempotency marker committed atomically in a single file + write-ahead reaction log, which removes redo after a crash between two files)**: if we first changed `tasks/<id>.json` and then wrote a separate `applied-reports.json`, a crash between the two steps would make the retry run the state change and the downstream reactions again. If we first wrote the idempotency table and then changed the task file, a crash would skip the change forever. So we use **an idempotency key embedded in the target file + write-ahead intent recovery**:
     1. `ReportApplier` first appends `{"rec": "applying", "idem_key": K, "env_id": ...}` to the append stream `applied-reports.jsonl`.
     2. While holding the target lock (such as `task.lock`) and running `write_atomic` to replace `tasks/<id>.json` (or `pms/<slug>.json`, or the `memory/<name>.md` frontmatter), it **writes `idem_key: K` together with the business change into the `last_applied_keys` ring table of that same target file (and into the latest `log[-1].idem_key`)**. Because a single-file `os.replace` is atomic, "the business data is on disk" and "this target has applied `K`" live and die together at the OS level.
     3. The downstream derived actions that follow (writing `conversation.jsonl`, enqueueing a wake envelope to `pm://<slug>`, starting an automatic review, triggering `deps`/`rollup`) all run with deterministic idempotency keys derived from `K` (such as `react:wake:<K>` and `autorev:<tid>:<sha>`), so they are naturally re-entrant.
     4. When all reactions are done, it appends `{"rec": "applied", "idem_key": K, "receipt": ...}` to `applied-reports.jsonl` and updates the in-memory/snapshot index. On crash recovery or a resend, a hit on `"applied"` returns the cached receipt directly. A hit on `"applying"` (meaning the last run crashed between steps 2 and 4) first reads the target file to check for `K`. If `K` is already in the target file, it **skips redoing the main state** and only idempotently completes the unfinished downstream enqueue actions, then writes `"applied"`.

### 2.4 Append stream offsets (`seq`), retention, directory layout and lock hierarchy

**Append stream record format (JSONL, one immutable event per line):**
- Enqueue record: `{"rec": "enq", "seq": 41, "at_ms": ..., "env": { ...full envelope... }, "state": "accepted"}`
- Pre-delivery intent record (handles crashes halfway): `{"rec": "intent", "seq": 42, "at_ms": ..., "env_id": "env_...", "attempt": 1, "pre_turn": 18, "pre_status_ms": 1795648100000}`
- State transition record: `{"rec": "st", "seq": 43, "at_ms": ..., "env_id": "env_...", "from": "accepted", "to": "typed", "attempt": 1, "turn_id": "hc:local:t12:48291:19"}`

The `seq` of each record increases strictly and without gaps from `1` over the life of the stream (it does not reset across file segments). The materialized snapshot `mailbox.state.json` stores `{ "last_seq": 43, "segment": "mailbox.0002.jsonl", "byte_offset": 18492, "active": { ...non-terminal items... }, "recent_keys": { ...last 2048 idempotency_key -> env_id/state... } }`.

**File layout of the ledger root (`<ledger_home>`, only on the orchestrator's machine):**

```text
<ledger_home>/
├── projects/<slug>/
│   ├── pm-turn.json                     # v2 turn snapshot (with structured Endpoint and a projection of the active inbox view)
│   ├── pm-turn-journal.0001.jsonl       # orchestrator observation journal segment (with monotonic seq)
│   ├── pm-turn.beat                     # orchestrator supervisor heartbeat file
│   ├── applied-reports.0001.jsonl       # report write-ahead and completion append stream (applying -> applied | rejected)
│   ├── applied-reports.json             # materialized idempotency receipt snapshot (keeps the last 4096 records or 30 days)
│   ├── mailboxes/
│   │   ├── pm/                          # mailbox of pm://<slug>
│   │   │   ├── mailbox.lock
│   │   │   ├── mailbox.0001.jsonl
│   │   │   └── mailbox.state.json
│   │   ├── inbound-reports/             # cross-machine/local report stream received by ledger://<slug>
│   │   │   ├── mailbox.lock
│   │   │   ├── mailbox.0001.jsonl
│   │   │   └── mailbox.state.json
│   │   └── endpoints/                   # outbound mailboxes and observation streams of each worker / reviewer / helper in the project
│   │       └── <endpoint_safe_uid>/
│   │           ├── mailbox.lock
│   │           ├── typist.lock          # mutex for this endpoint's single typist
│   │           ├── mailbox.0001.jsonl
│   │           ├── mailbox.state.json
│   │           ├── obs-journal.0001.jsonl
│   │           └── turn.state.json
└── tokens/                              # 0700 directory: local session credentials and self-hosted worker registry
    ├── local-<endpoint_safe_uid>.token  # 0600, issued when a terminal is dispatched
    └── workers.json                     # self-hosted node public keys/hashed credentials and revocation list
```

> **Hard rule on syncing the internal file list**: when implementing, the names `pm-turn-journal*`, `pm-turn.beat`, `applied-reports*` and the `mailboxes` directory must be added **at the same time** to `INTERNAL_PROJECT_FILES` in both `pmlib/store.py` and `mods/pm-project/model.js`, so the project document scan does not list them as user Library files.

**Local state directory of a remote / self-hosted worker (`<worker_state>`, such as `~/.dudu-worker/<node_id>/`):**
It stores only the local runtime state of the tasks this node is authorized for: `credential.json` (`0600`); `context.json` (a read-only snapshot of the task and project memory sent along with `cmd.brief` at dispatch, read by local hooks and offline `recall`; see section 6.5); `hook-state.json` (local hook dedup markers such as `subplan_reminded` and `reported_this_round`); `inbox.0001.jsonl` (a mirror of pending envelopes pulled from the orchestrator + `ack_seq`); `outbox.0001.jsonl` (the local report outbox + `acked_seq`); `obs-journal.0001.jsonl` (the locally sampled observation stream + `pushed_seq`). **No authoritative `tasks/`, no `pms/`, no global ledger.**

**Retention and compaction:**
- When a single `.jsonl` segment reaches **2 MiB**, a new segment is started (`mailbox.0002.jsonl`), and its first line is a segment header `{"rec": "seg", "seq": 1420, "prev_last_seq": 1419}`.
- Once every envelope in an old segment is in a terminal state (`answered` / `applied` / `rejected` / `failed` / `expired` / `superseded`) and the cross-machine sync cursor `ack_seq` has passed the last `seq` of that segment, the most recent **2** archived segments are kept for reference and older ones are cleaned up automatically.
- `applied-reports.json` keeps the last **4,096 records or 30 days** (the union, capped at 8,192 records). That is enough to cover idempotent dedup when "a worker comes back after hours or even days offline and resends".

**Strict lock order (deadlock prevention):**
When one operation needs more than one lock, locks may only be taken in this one-way order, never in reverse:
`task/project ledger lock (task.lock / registration.lock)` → `report idempotency table lock (applied-reports.lock)` → `target mailbox lock (mailbox.lock)` → `observation journal lock (turn.lock)`.
`typist.lock` is a non-blocking lease lock (`try_lock`). While holding it and delivering to the terminal, the process **does not hold** `mailbox.lock` (take `mailbox.lock` to write `intent` and release it → take `typist.lock` and call `Transport.deliver` → take `mailbox.lock` again to write the `typed` transition). This guarantees that no slow IO can block a frontend `project send` enqueue (G1).

### 2.5 Recovery matrix for a crash between any two states

| Crash point | State left on disk | Deterministic recovery on restart / next loop | Guarantee |
| --- | --- | --- | --- |
| **C1. Crash while `enqueue` is writing half a JSONL line** | A trailing fragment without `\n` or that fails JSON validation | The reader scans by `\n`, drops the last incomplete line and truncates to the previous newline. The caller never got an acceptance receipt and resends with the original `idempotency_key` | No dirty data, no lost messages |
| **C2. Crash after writing `enq` (before `mailbox.state.json` is flushed)** | `.jsonl` has `seq=N`, `state.json` has `last_seq < N` | Opening a mailbox always replays the `.jsonl` delta lines after `state.json.byte_offset` before serving anything, so memory and snapshot catch up at once | Accepted means persisted (G1) |
| **C3. Crash after writing `intent`, while blocked in `Transport.deliver` (unknown whether it reached the terminal)** | The last line of `.jsonl` is `intent(env_id, pre_turn, pre_status_ms)`, with no `st(to=typed)` | **Reconcile first, then decide whether to retype**: the supervisor first samples the endpoint state and the transcript tail. If the terminal has `turn > pre_turn`, or `(state=="working" and status_ms > pre_status_ms)`, or the transcript already contains the `env_id` marker, it writes `typed` (and `consumed`) directly and **does not type again**. If the terminal is still at `pre_turn` and no turn has started, it retypes with the original `env_id` | Shrinks the "double typing after a mid-way crash" window to a minimum |
| **C4. Crash after `typed`, before `consumed`** | The item is in `typed` | After restart the supervisor keeps following the transcript/hooks from the `obs-journal` cursor. On a match of `env_id` or text it moves to `consumed`. If the session restarted during the crash (`fg_pid`/`epoch` changed), it goes back to `accepted` per G4 and is retyped. If it is idle for more than 20 s with no match, it enters W6 | Typed but unread is never lost silently (G3, G4) |
| **C5. Crash after `consumed`, before `answered`** | The item is in `consumed`, bound to `bound_turn_id` | The reducer replays the observation journal and closes `bound_turn_id`. If the outcome is `replied`, it moves to `answered`. If the outcome is `interrupted`/`errored`/`silent` and `require_reply=True`, it does `attempts + 1` and goes back to `accepted`, triggering a resume or redelivery (G5) | Dead or interrupted turns do not swallow user questions or report batches |
| **C6a. The report has atomically rewritten `tasks/<id>.json`, but crashed before writing the downstream reactions and the `applied` record in `applied-reports`** | The last line of `applied-reports.jsonl` is `applying(idem_key=K)`, while `last_applied_keys` in `tasks/<id>.json` already contains `K` | On restart or a resend it sees `applying`, reads the target file and finds `K` already there. It **skips a second change to the main file**, only finishes the downstream enqueue reactions with deterministic idempotency keys (`react:wake:<K>` and so on), and finally appends the `applied` receipt | Fully removes duplicate log entries or duplicate review starts caused by the gap between file writes |
| **C6b. The report and the `applied` receipt are both on disk, but it crashed or the network dropped before the receipt went back to the worker** | Both the ledger and `applied-reports` have finished `K`; the worker's local `outbox.jsonl` still says `queued` | After reconnecting the worker re-pushes the same envelope. `ReportApplier` hits the `applied` cache and returns the `ApplyReceipt` as is, with zero IO side effects. The worker advances its local `acked_seq` | A cross-machine report takes effect exactly once |

---

## 3. Addressing model: logical addresses, structured endpoints and smooth migration from the old format

### 3.1 Logical address scheme (the only addresses callers and envelopes see)

Business code and envelope fields **must no longer pass bare terminal numbers (such as `hc:t12`)**. They always use `LogicalAddress`:

| Logical address kind | Example URI | Role it stands for | Source used by `EndpointRegistry.resolve()` |
| --- | --- | --- | --- |
| **Project orchestrator seat** | `pm://dudu` | The project's current active PM session | The `endpoint` field of `pms/<slug>.json` (on a session switch, `terminal`/`session_id`/`epoch` are updated in place; the logical address does not change) |
| **Task worker** | `worker://dudu-dudu-pm-routing` | The current worker on that development/research task | The `endpoint` field of `tasks/<id>.json` (`escalate`/`reattach` update the endpoint and bump `epoch`) |
| **Independent reviewer** | `reviewer://dudu-dudu-pm-routing-review` | Session of a read-only code review subtask | The `endpoint` field of the review task `tasks/<review_id>.json` |
| **Temporary helper session** | `helper://pm:dudu/probe-1` or `helper://task:dudu-dudu-foo/land-1` | A read-only/exec helper owned by the orchestrator or a task | The `endpoint` of the active entry with that name in `helpers[]` of the owner record (`pms/<slug>.json` or `tasks/<id>.json`) |
| **Project UI / user** | `ui://dudu` | The project conversation panel and the reader of question cards | Resolves to the virtual endpoint `Endpoint(runtime="virtual", machine=None, terminal="ui:dudu")`, written to `conversation.jsonl` / task question card fields |
| **Discord channel mirror** | `discord://dudu/123456789` | Optional external channel bridge | Resolves to the virtual endpoint `Endpoint(runtime="virtual", ..., terminal="discord:...")`, consumed by `DiscordMirror` |
| **Local cross-project hub** | `hub://local` | Multi-project summary coordination session (`references/hub.md`) | The `endpoint` of `pms/_hub.json` (if registered) |
| **Project ledger entry** | `ledger://dudu` | The authoritative state machine that receives `report.*` report envelopes | Resolves to a virtual endpoint on the orchestrator's machine, `Endpoint(runtime="virtual", machine=None, terminal="ledger:dudu")`, handled by `ReportApplier` |

### 3.2 Structured endpoints (`Endpoint`)

When the router resolves a logical address to a physical delivery target, it gets a structured `Endpoint` (persisted in a new `"endpoint"` object in `pms/<slug>.json` and `tasks/<id>.json`):

```json
{
  "runtime": "hc",
  "machine": "remote-a",
  "terminal": "t7",
  "workspace": "ws_9a2",
  "session_id": "conv_81f2...",
  "agent_kind": "claude",
  "fg_pid": 19022,
  "epoch": 2
}
```

- **Local `hc` terminal**: `runtime="hc", machine=None, terminal="t12"` → the `hc` CLI target argument is `"t12"`.
- **Remote `hc` terminal**: `runtime="hc", machine="remote-a", terminal="t7"` → the `hc` CLI target argument is `"remote-a/t7"` (exactly matching the `address: "remote-a/t7"` returned by `hc run --on remote-a` and the definition of `Machine.name` in `hc schema`).
- **Self-hosted worker**: `runtime="self_hosted", machine="node-east-1", terminal="slot-0"` → goes through `SelfHostedPullTransport`.
- **Herdr TUI pane**: `runtime="tui", machine=None, terminal="w1:p2", workspace="main"` → goes through `LocalTuiTransport`.

### 3.3 Compatible reads of bare strings in the existing ledger, and cleanup of historical contradictions

An inventory of the current code shows that `pmlib` contradicts itself about remote addresses:
- `hc_terminal_of(task)` in `ledger/task.py:263-266` only accepts `pane.startswith("hc:")`, and returns `""` for a bare `"remote-a/t7"`.
- But `workers/lifecycle.py:47-48, 59-60` (`is_pane_live_for`) checks `if "/" in pane: return True` first (whether or not it is `hc:`; even TUI's `"sess/w1:p1"` matches!), so remote panes or panes with a slash are always blindly judged "alive".
- At the same time, `events/stalls.py:299`, `workers/send.py:274`, `workers/service.py:1134`, `landing.py:355, 503`, `workers/reattach.py:289` and `project/readmodel.py:110, 143, 193, 214` strip `hc:` and then use `"/" in term` to skip, or throw `Refused` outright!

**Unified parsing function for the migration period, `parse_legacy_endpoint(raw_pane: str, raw_ws: str = "", agent_kind: str = "") -> Endpoint | None`:**

| Shape of the existing `pane` string | Parsed structured `Endpoint` | Notes |
| --- | --- | --- |
| `""` or `None` | `None` | No bound terminal (such as `proposed` or purely manual tasks) |
| `"hc:t12"` | `Endpoint(runtime="hc", machine=None, terminal="t12", workspace=raw_ws)` | Existing local `hc` terminal |
| `"hc:<machine>/t7"` | `Endpoint(runtime="hc", machine="<machine>", terminal="t7", workspace=raw_ws)` | Remote `hc` terminal with the `hc:` prefix |
| `"<machine>/t7"` (last part matches `^t[0-9a-z]+$` and contains no `:`) | `Endpoint(runtime="hc", machine="<machine>", terminal="t7", workspace=raw_ws)` | Remote address as returned natively by `hc run --on` |
| `"w1:p1"` or `"<sess>/w1:p1"` (pane coordinates containing `:`) | `Endpoint(runtime="tui", machine=None, terminal="w1:p1", workspace="<sess>" or raw_ws)` | Herdr TUI pane (fixes the earlier hole where `"sess/w1:p1"` was mistaken for a remote machine because it contains `/`) |

Write compatibility: in phases 1 and 3, writes to `tasks/<id>.json` and `pms/<slug>.json` **dual-write** the structured `"endpoint"` field and a backward-compatible `"pane"` string (local `"hc:t12"`, remote `"hc:<machine>/t7"`, self-hosted `"sh:<node>/<slot>"`), so old read-only tools do not crash. All new code only reads `record_endpoint(rec)`, and `hc_terminal_of` and the scattered `"/" in term` checks are removed for good.

---

## 4. Router policy: full inventory of current rules, conflict resolution and a declarative routing table

### 4.1 Full inventory of current routing / wake / hold / merge / dedup / reaction rules in the code

Every entry below was verified line by line against the source in the current worktree (paths are relative to `mods/pm-dash/skill/scripts/pmlib/`; frontend paths are given in full):

| ID | Source file and exact lines | What the current rule really does | Audit flag (duplicate / contradiction / defect) |
| --- | --- | --- | --- |
| **E-01** | `events/policy.py:29-53`, `events/deliverer.py:259-277`, `events/deliver.py:379-385`, `procs.py:545-546` | `manager_ready_for_batch` looks only at the terminal status word: `state=="idle"` returns `(True, True)`, `state=="done"` returns `(True, False)`, and `state=="working"` with `last_turn_stopped` and (a match on the English `shells still running` or `bg_work`) returns `(True, False)`. Everything else (including the empty status `""`/`null`) always returns `(False, False)`. `is_held_back()` holds the batch back while `seat.next_session_ready` (a `next-session.json` exists during a session switch). | **Serious delivery black hole + ignores the user outbox + FS-12**: ① when the terminal reports no status (`reported: false`), it returns "not ready" forever, even when the `Stop` in `turns.log` and `pm-turn.json` prove the turn has closed (task `#330`); ② it is completely unaware of `outbox`/`inflight` in `pm-turn.json`; ③ `events/deliverer.py:271-273` and `project/turn_state.py:1096-1100` pass an integer `fg_pid` to `background_work`, which only accepts a dict/object. |
| **E-02** | `project/turn_state.py:61, 72-76, 816-904` | `send_user_message`: if there is a `should_queue_reason` (`blocked`/`error`/`starting`/`next_session`), `outbox` is not empty, or the 50-second `INFLIGHT_LEASE_MS` (`61, 844`) has not expired, it queues into `pm-turn.json:outbox` and returns `status="queued"`. Otherwise, whether `idle` or `working`, it calls `ctx.hc.send(term, body, timeout=35, errors=True)` (`853`) directly. If the error matches `_DIALOG_OR_DRAFT_ERR_RE` (`72-76`), it is put back at `outbox[0]` (`877`). | **Timeout conflicts with `hc` (MSG-4) + frontend treats it as an error (MSG-5)**: `hc send` waits up to 60 s internally for a user draft. After the 35 s timeout kills it, if it did not reach the `turn` increment branch, it either requeues or throws `Refused`. And the frontend `mods/pm-project/main.js:3954-3956` throws `status==="queued"` as an exception. |
| **E-03** | `project/turn_state.py:931-999` & `events/deliverer.py:247-249, 282` | `drain_outbox_and_check_stall`: first recovers expired `inflight` leases (`942-970`). Then, as long as `outbox` is not empty and `live_state not in ("blocked", "error") and not next_session.is_file()` (`975`, which includes `working`, `idle`, `done` and empty status), it calls `ctx.hc.send(term, head["text"], timeout=35)` to drain the head of the queue. | **Two-typist race (violates I6)**: when draining `outbox` at line `975` it **does not check for an unexpired `inflight` lease** (another process's `project send` may be blocked in `hc.send` at line `853`!). And right after that `events/deliverer.py:282` sends a batch to the same terminal. The two queues do not exclude each other. |
| **E-04** | `events/policy.py:17-18, 56-113` | Write side `wake_fields` / `wake_rule(task, status, reported, caller)`: a write by the PM itself returns `{"source": "pm"}` (with an `app_pm`, `wake_fields_for` marks `wake=False`). Writes by others are classed as `worker`/`helper`/`session` (cross-task writes add `from_task`, `109-110`). `wake=True` is set when the new status is in `WAKING = ("review", "blocked", "done", "proposed")` (`17`), or when a `worker`/`helper` reports with `--note`/`--commit` while the task is already in `REPORT_WAKING = ("review", "blocked", "done")` (`18`) (`111-112`). | **Defined twice together with E-05, and inconsistent about `merged`**: note that `WAKING` **does not contain `"merged"` or `"abandoned"`** (nor a return from blocked to `"in_progress"`). When `has_app_pm` is true, `wake_fields_for` (`58-62`) explicitly writes `wake=False` for statuses not in `WAKING`. |
| **E-05** | `events/policy.py:116-159` | Read side `is_news(e, pms, task_of)`: first checks the explicit boolean. `e.get("wake") is False` returns `False`, `e.get("wake") is True` returns `True` (`133-136`; `notify`, `stall`, `deps`, `rollup`, `helper` and `thread` with `wake` all hit here). Only when there is no `wake` field (old records, or written without an `app_pm`) does it fall back to parsing `type=="thread"` (`137-158`): it excludes `source=="pm"` or `by in pms`; it special-cases `status=="merged"` to return `True` when `moved=="merged"` and `source in ("worker", "helper")` (`143-145`); otherwise it requires `status in WAKING` plus a status transition, a first task-creation record within 90 s (`152-153`), or a commit / non-field-only note under `REPORT_WAKING` (`154-158`). | **Rules duplicated on the read and write sides, with an asymmetric trap for delegated `merged`**: `143-145` means to let a worker/helper's `status=merged` wake the PM. But if it was written through `Updates` while `has_app_pm` is true, E-04 has already written `wake=False` because `merged not in WAKING`, so E-05 short-circuits at line `133` and returns `False`! |
| **E-06** | `events/deliver.py:34`, `events/policy.py:182-189`, `events/deliverer.py:250-253` | A 2-second settle window for logs that land before the task file (`SETTLE = 2`): when `pending_items` meets a log line whose timestamp is within `[now - 2s, now + 60s]`, it cuts the batch scan there (`end = at`). `Change.note` first appends to `conversation.jsonl` and only then saves `tasks/<id>.json` atomically, so the reader has to wait for the task file to land before it can get the commit and the latest status to build the batch. | **A patch for the reversed order "write the conversation log first, save the task file later"**. In the new architecture `ReportApplier` first writes the task file atomically and then enqueues the event envelope, which carries its own snapshot summary. There is no longer any need to guess the write timing from the wall clock. |
| **E-07** | `ledger/transition.py:265-277`, `review/review.py:192-230, 526-589`, `reactions.py:180-189, 228-230`, `events/deliver.py:441-484` | Wake suppression and combined presentation for automatic review: when `should_auto_review` decides an automatic review is needed (or `skip_reason == "duplicate running commit"`), `ledger/transition.py:266-277` **overwrites `told["wake"]` with `False`** before writing the task log, and writes `task["auto_review"] = {"status": "starting", ...}`. Then `reactions.py:228-230` (reaction row 3) calls `run_auto_review` to start the review and `return`s early (if starting fails, `review/review.py:551-563` adds a `wake=True` log entry to hand the report to the PM). When the reviewer reports `done`, `reactions.py:180-189` injects the parent task's `worker_commit`/`worker_note` into `review_extra`, and `events/deliver.py:441-484` puts the worker report and the review verdict into one batch item that wakes the PM. | **The state machine is coupled to patching log line fields**, but the business loop is clear and sound. After moving into the `ReportApplier` reaction table and the router, the external behavior stays exactly the same. |
| **E-08** | `events/policy.py:19, 190-228` | The three batch fold-and-drop rules of `pending_items`: ① **PM intervention supersedes** (`191-195`): if the log has a `thread` line with `by in pms` whose status differs from the task's earlier pending item, the old pending item is removed. ② **Dedup by key with a count** (`199-211`): `type in ("thread", "stall")` dedups by `dedup_key = task`, and `type=="event"` with `source in ("deps", "rollup")` dedups by `dedup_key = (source, task)`; only the latest is kept and an `earlier` count is added up. ③ **`moved_on` terminal/stale filter** (`213-228`): apart from a worker/helper finishing a delegated merge itself (`status=="merged"`, `219-221`), which is kept, it reads the task's current on-disk status `st`. `deps` events are dropped when `st != "proposed"` (`223-224`), `rollup` events are dropped when `st == "done"` or `st in MOVED_ON` (`225-226`), and other events are dropped when `st in MOVED_ON` (`merged`/`released`/`abandoned`) (`227`). | **Key dedup and anti-stale-noise rules. Section 4.2 must keep them in full**. |
| **E-09** | `events/deliver.py:30, 285-306, 536-592` & `hooks.py:593-620` | Batch consumption confirmation and piggybacking: ① as soon as the `UserPromptSubmit` hook reads a batch header it calls `took_delivery` → `ack_delivery`, which records the byte range in `received` in `delivered.json` (at most `MAX_RECEIVED_RANGES=128` ranges). If the range is already covered it prints a duplicate warning, "do not process this again" (`events/deliver.py:559-562`). ② When the user sends a message and triggers `UserPromptSubmit`, it calls `peek_pending` + `ack_delivery` (`hooks.py:610-620`) to print pending events into this turn's context along the way. | **"Received means done" violates G5 of the root-cause design** (if the turn is interrupted, the batch is lost, and the redelivery is even suppressed by the warning). Piggybacking (`bring_pending`) is a good mechanism that saves turns. In the new mailbox it marks the items as `consumed` with this turn and moves them to `answered` only once this turn is `replied`. |
| **E-10** | `commands/events.py:25-72`, `events/notify.py:20-59`, `events/inbox.py:52-64` | `pm.py notify`: `Notifier.target` finds the PM by explicit `--repo` → the caller's own task → parent directory → TUI workspace. With a desktop `app_pm`, it writes `type="agent", source="session", wake=True` to `conversation.jsonl` (`commands/events.py:51`). Otherwise it appends to `inbox/<name>.log` and, when there is no active `pm.py watch` lock (`57`), calls `ctx.hc.send(target[3:], text)` (`63`) or `ctx.tui.agent_prompt` (`63, 67`) directly. | **The no-repo desktop path and the TUI path bypass the single typist and type into the terminal directly**. Everything goes through the target endpoint's mailbox. |
| **E-11** | `helpers/records.py:325-384` | `_notify_helper_owner_for`: when the owner is the PM, it writes `type="helper", wake=not quiet` to `conversation.jsonl` (`376-381`). When the owner is a worker, if there is no `helper_wait_active_for` lock, the task is still `in_progress`, the terminal has not changed and `hc` is `live`, it calls `ctx.hc.send` directly without a lock (`340`). | **PM and worker notification are split apart, and the worker terminal is typed into without a lock**. |
| **E-12** | `events/stalls.py:26-29, 162-289, 333-408, 447-487` | Stuck-worker and merge-timeout checks: ① an in-memory dict `stops[tid] = (key, now_, reported)` settles for `STALL_GRACE=5` seconds keyed on `key = f"{term}:gone"` or `f"{term}:{state}:{turn}"` (`367-377`), and calls `hc.keys` at most twice to auto-approve safe `trust`/`update` confirmation prompts (`386-404`). ② Before persisting a `stall` event it scans `conv.events()` backwards and compares the `key` of the task's latest entry to dedup (`479-482`; `fallback_land_to_helper` at line `282` filters `type=="stall"` first and then compares `key`, a slightly different rule in the two places). ③ `worker_stopped` catches workers that park without reporting in the Claude Code `Stop` hook (`447-469`). ④ When a worker's delegated merge exceeds `LAND_APPROVE_TIMEOUT=300` seconds (`28, 333-361`), it grabs `fallback_at`, forges `env["HC_TERMINAL_ID"] = pm_term` (`226`) and calls `approve --via helper`. | **Dedup depends on scanning the whole conversation log backwards + identity forged through a subprocess environment variable + remotes completely unchecked (`"/" in term`, line `299`)**. |
| **E-13** | `events/deps_watch.py:30-115`, `commands/ledger.py:108-121`, `ledger/transition.py:204-209, 227-228`, `reactions.py:269-280` | Prerequisite-ready reconciliation: when all `depends_on` of a `proposed` task are met or abandoned, it compares and writes `task["deps_notified"] = dep_key` under the task lock (`events/deps_watch.py:68-70`), and on success records a `type="event", source="deps"` entry that wakes the PM. `deps_notified` is cleared when `depends_on` changes or the task leaves `proposed`. | **A clean idempotent lock-claim design. Keep it in the reaction table, with the envelope idempotency key as a second safeguard**. |
| **E-14** | `reactions.py:281-418` & `commands/ledger.py:155-156` | Parent/child task `Family.rollup` cascade (reaction row 10, at most `MAX_ROLLUP_DEPTH=5` levels up): when a child task reaches a terminal state, the parent task is locked and recomputed. If auto-close conditions are met, the parent is set to `status=done` (`source="rollup", wake=wake_pm`) and the cascade continues to dependency reconciliation and the grandparent (`362-398`). If the orchestrator must be notified, it compares and writes `parent["rollup_notified"] = key` and then emits `type="event", source="rollup"` (`352-361, 399-415`). Adding a child or a child returning to `ACTIVE` calls `clear_rollup_notified` (`284-285`). | **A key cascade rule. Kept in full in the ledger-side `ReportApplier` / `Updates` reaction chain**. |
| **E-15** | `reactions.py:6-21, 193-206, 212-290` & `workers/send.py:170-193, 258-307` | The ordered `Updates` reaction table (rows 1–9b): PM `--send` automatically unblocks a worker back to `in_progress` (`193-199`, without misreading question cards the PM sent itself); collecting research reports (row 2, `224-227`); short-circuit for automatic review (row 3, `228-230`); `--send` typing (row 4; `workers/send.py:274` reports `Refused` on `"/" in term`, and a PM call spins off a lock-free `_deliver-send`); mutually exclusive reclaim/close of review and worker terminals and cleanup of memory candidates (rows 5a/5b/6/7, `235-265`); syncing the parent task's `@review` step (row 8, `266-267`). | **The ordered reaction chain itself must be kept in full on the ledger side**, but all its terminal typing, closing and remote blocking logic must be replaced by `Router` envelopes and `Transport` calls. |
| **E-16** | `landing.py:353-476` | `pm.py approve`: line 355 forces `worker_live=False` on `"/" in term` (`--via worker` is always refused, and by default it silently falls back to a local helper). When delegating to a worker it spins off a lock-free `send_async_later` (`465`). | **Remote branch is dead + lock-free concurrent typing**. |
| **E-17** | `discord.py:41-64, 208-233, 290-299`, `procs.py:506-508`, `hooks.py:631, 648, 670` | Optional Discord mirror: the `after_save` hook edits the single board message in place (`discord.py:208`). `hooks.py` calls `DiscordMirror.mirror` to forward text when turns are sent and received (skipped if `replied_on_discord` sees that the plugin's reply tool already answered, `41-64`). Inbound messages are brought into the session by the official plugin MCP server. | **Keep the plugin's inbound path and board sync. Outbound forwarding becomes a mirror observer subscribed to conversation/alert events**. |
| **E-18** | `events/deliverer.py:110-158` | `_note_undelivered` / `_record_deliver_stall`: when a batch has been stuck for 900 seconds, it only writes a `source="deliver-stall", wake=False` record to `conversation.jsonl` that nothing renders, and sets `_stall_warned=True`. | **The alert never reaches a human** (`#330`). Replaced by `R-UNDELIVERED-ALERT` in section 4.3. |

### 4.2 Ledger reaction table and pure-function router rule table

The current system is hard to change because it mixes "**domain reactions after a ledger state transition** (update the parent task, release dependencies, dispatch reviews, close worktrees)" with "**how messages are folded, suppressed, ordered and delivered to terminals**". This design splits the two into two tables that hand off from one to the next:

#### 4.2.1 Ordered reaction table for ledger state transitions (in `ReportApplier` → `Updates`, fully inheriting `reactions.py:6-21`)

After `report.task_update` (or a local `pm.py update` / `new`) finishes its state change under lock on the orchestrator's machine, the reactions run in the fixed order below, but they **no longer touch any terminal directly**:

| Order | Trigger (strictly matching `reactions.py`) | Ledger and file system actions | Envelopes produced (handed to `Router.route`) |
| --- | --- | --- | --- |
| **Row 1** | The change meets the wake condition (not a PM self-edit, and the Row 3 auto-review suppression was not triggered): the new status is in `("review", "blocked", "done", "proposed")`, or a worker/helper that finished a delegated merge reports `"merged"` (**fixes the E-04/E-05 asymmetry**), or a report with `--note`/`--commit` under `("review", "blocked", "done")` | After the task file is saved atomically (no 2 s `SETTLE` wait needed) | `Envelope(kind="event.task_updated", idempotency_key="react:wake:<K>", recipient="pm://<slug>", coalesce_key="task:<tid>")` |
| **Row 2** | Status is in `("review", "blocked", "done", "merged", "released")` and the status changed or the report carries `--note`/`--commit` | Local tasks call `collect_research`; cross-machine tasks read the report artifacts already synced to `<ledger_home>/artifacts/<tid>/` | — |
| **Row 3** | `will_auto_review == True` (`should_auto_review` passes: there is a new commit, `no_review` is not set, the round limit is not exceeded) | The task records `auto_review={"status": "starting", ...}`; calls `Reviews.run_auto_review` to create the review subtask and short-circuits Rows 4–9b. **If starting the review fails** (`review/review.py:551-563`), `auto_review.status` is set to `"failed"` | Success: deliver `cmd.brief` to `reviewer://<rid>` (the original task does not send `event.task_updated` yet). Failure: immediately send `event.task_updated(wake=True)` to hand it to the PM |
| **Row 4** | The request carries `--send` (the PM guiding a worker; if the old status was a worker-reported `blocked` and no status was given explicitly, `probe` has already restored it to `in_progress`) | Update the task's `round` baseline anchor | `Envelope(kind="cmd.send", priority=3, recipient="worker://<tid>", body={"text": note})` (no more `_deliver-send` spin-off; remotes are supported as usual) |
| **Row 5a/5b/6/7** | Mutually exclusive lifecycle wrap-up: `5a` `merged` closes the linked review thread; `5b` a PM-dispatched `merged` (or a post-merge step `done`) without `--keep` reclaims the worktree and session; `6` a terminal state without `--keep` closes the terminal per config and cleans up `MemoryCandidates`; `7` `review` closes the terminal once idle per `close_reported` | Update ledger markers and clean up memory candidates | Send asynchronous reclaim commands to the `Transport` / `WorkspaceProvisioner` of the target endpoint (if it closes itself, wait for the current turn to end) |
| **Row 8** | A `review_of` review subtask becomes `done` | `Reviews.sync_on_done` updates the parent task's `@review` step, the `auto_review` verdict and `last_reviewed_commit` | The produced `event.task_updated` envelope automatically carries the parent task's `(worker_commit, worker_note)` and this review's verdict, merged into one batch item sent to `pm://<slug>` |
| **Row 9a/9b** | `9a` `proposed` sets `--depends-on` and records `deps_notified`; `9b` the task enters `("merged", "released", "done", "abandoned")` | `DependencyWatcher.reconcile_dependents_of` locks the affected `proposed` downstream tasks and claims `deps_notified = dep_key` | For each ready downstream task it claims, it emits `Envelope(kind="event.deps_ready", idempotency_key="deps:<dep_tid>:<dep_key>", coalesce_key="deps:<dep_tid>")` to that task's project |
| **Row 10** | A child task relationship changes or a child enters a terminal state, and a `parent` exists | `_rollup_ancestors` cascades at most 5 levels up: if auto-close conditions are met, set the parent to `done` and keep cascading; if notification conditions are met, lock the parent and claim `rollup_notified = rollup_key` | Auto-close produces `event.task_updated(source="rollup")`; notify-only produces `Envelope(kind="event.rollup", idempotency_key="rollup:<parent_id>:<rollup_key>", coalesce_key="rollup:<parent_id>")` |

#### 4.2.2 Declarative pure-function routing and batch fold/drop table (implementation spec for `Router.route` + `MailboxStore`)

`Router.route(env, snapshot) -> RouteDecision` does no IO and matches from top to bottom:

| Rule ID | Envelope `kind` and conditions matched | Resolved target | Priority | Delivery timing (Wake / Hold) | Merge, supersede and `moved_on` drop rules | Done when |
| --- | --- | --- | --- | --- | --- | --- |
| **R-REPORT** | `report.*` (`recipient == ledger://<slug>`) | Local `ReportApplier` | `P0` | Validate right away and run the atomic write + the 4.2.1 reaction table | Exact dedup by the `idem_key` embedded in the target file + `applied-reports` | `applied` or `rejected` |
| **R-REPORT-REJECTED** | `event.report_rejected` (derived automatically when `ReportApplier` rejects an asynchronous report; see section 6.4) | If the original worker is still active, has the same `epoch`, and it was not a permission violation → `worker://<tid>`; otherwise (or for a permission rejection) → `pm://<slug>` + `ui://<slug>` | `P3` (back to the worker) / `P4` (to the PM) | `wake=True`; an offline rejection is never dropped silently | Dedup by `rejected:<orig_env_id>` | `consumed` (worker) or `answered` (PM) |
| **R-CTRL** | `ctrl.interrupt` / `ctrl.cancel` | `resolve(recipient)` | `P0` | Run right away; with `can_interrupt==False` return `unsupported` and support cancelling the pending queue | Interrupts for the same target in the same turn are merged into one | `InterruptOutcome` returned |
| **R-USER-PM** | `chat.user` → `pm://<slug>` | The `pm://<slug>` endpoint | `P1` | `wake=True, if_idle_only=False`; `hold` while the endpoint is `starting` / in a `next-session` handover / at a `blocked` confirmation prompt / partitioned. **Piggybacking (keeps E-09 `bring_pending`)**: if the mailbox has ready `P4` events when the turn starts, they are attached to this turn's context and marked `consumed` with this turn | Dedup by `idempotency_key`; with `steers_mid_turn==False` (such as `agy`) and the endpoint working, it stays at the head of the queue and is typed right at the end of the turn | `answered` (this turn `replied`, G5) |
| **R-USER-WK** | `chat.user` → `worker://<tid>` or `helper://...` (the right-hand thread input box `main.js:4557` and the floating mini window `main.js:8040`) | The matching endpoint | `P1` | `wake=True, if_idle_only=False`; `hold` at a confirmation prompt or when partitioned | Dedup by `idempotency_key` | `consumed` |
| **R-RESUME** | `cmd.resume_turn` (W1/W2/W6 resume prompts) | The matching endpoint | `P2` | `wake=True, if_idle_only=True` (typed after the interrupted turn leaves `working`) | Only the latest one per `turn_id` is kept | `answered` (PM) or `consumed` (worker) |
| **R-DIRECT** | `cmd.brief` / `cmd.send` / `cmd.approve_land` → `worker`/`reviewer`/`helper`/`pm` | `resolve(recipient)` | `P3` | `cmd.brief` and similar wait for first readiness (a confirmation prompt is handled with `unblock_prompt` first); `cmd.send` / `cmd.approve_land` are `if_idle_only=False`. **PM intervention supersedes (inherits E-08 ①)**: when the PM sends a status change or a new instruction for a task, that task's undelivered old status events in the `pm://<slug>` mailbox are automatically marked `superseded` | `approve` dedups by `approve:<tid>:<sha>:<epoch>`; a new approval supersedes an unsent old one | `consumed` |
| **R-SELF-SUPPRESS** | `event.*` where `sender` and `recipient` are the same logical principal (such as the PM editing a task itself) | `ui://<slug>` / `discord` | — | `action="mirror_only", wake=False` (absorbs the E-04/E-05 self-write suppression) | — | Done once written |
| **R-QUIET** | `event.helper_done(quiet=True)`, or pure `subplan`/`log` silent progress, or a `proposed` task whose dependencies are not all met | `ui://<slug>` | — | `action="mirror_only", wake=False` | — | Done once written |
| **R-BATCH-PM** | `event.task_updated` / `event.deps_ready` / `event.rollup` / `event.stall` / `event.helper_done` / `event.notify` / `event.late_report` | `pm://<slug>` | `P4` | `wake=True, if_idle_only=True` (merged into a batch and typed when there is no `next-session` hold, no pending `P0–P3`, and the three-level evidence readiness of section 4.3 is met) | **Fully inherits the three rules of `events/policy.py:199-228`**:<br>① **Fold by key**: task/stall events use `coalesce_key="task:<tid>"`, dependency-ready uses `"deps:<tid>"`, parent/child rollup uses `"rollup:<tid>"`; for each key only the latest is kept and `earlier` is counted up.<br>② **Live `moved_on` recheck before dequeue**: check the task's current status `st` in the snapshot. Apart from a worker/helper finishing a delegated merge (`status=="merged"`), which is kept, `deps:*` is marked `superseded` when `st != "proposed"`, `rollup:*` is marked `superseded` when `st in ("done","merged","released","abandoned")`, and other `task:*` is marked `superseded` when `st in ("merged","released","abandoned")` | `answered` (the turn that handles the batch `replied`, G5; a redelivery says "last processing was interrupted", not "duplicate, do not touch") |
| **R-NOTIFY-WK** | `event.helper_done` (owner is `worker://<tid>`, `quiet=False`) | `worker://<tid>` | `P4` | If that worker has an active `helper wait` or the task has left `in_progress`: `action="mirror_only"` (inherits E-11 `helpers/records.py:328-336`); otherwise deliver with `if_idle_only=False` | Dedup by `helper_done:<owner>:<name>:<run_id>` | `consumed` |
| **R-UNDELIVERED-ALERT** | `alert.undelivered` (pending envelopes stuck past a threshold: `P1/P3` > 2 minutes, `P4` > 15 minutes) | **To a human**: `ui://<slug>` + `hub://local` + `discord://<slug>` | `P1` | Routed to a human right away (never back to the blocked target endpoint itself) | Updated in place by `undelivered:<endpoint_uid>:<oldest_seq>`; clears itself once drained | The queue is drained or a human handles it |

### 4.3 Readiness from multi-level evidence, and alerting a human when a message is undelivered for N minutes (covers endpoints that report no status)

The production incident of 2026-11-26 (task `#330`) exposed a basic lesson: **whether an endpoint can report status words (`idle`/`working`) to the host is only an optional capability of the transport and runtime (`TransportCapabilities.can_report_status`). It must never be an assumption the deliverer depends on to work.** Old CLI versions, sessions started by hand in a bare shell, `pi` without the bridge installed, TUI panes or minimal self-hosted wrappers may all stay `status: null, reported: false` for their whole life.

#### 1. Three-level evidence readiness table for `if_idle_only=True` (such as `P4` report batches)

The router and the endpoint driver decide in layers, based on the evidence that **actually exists** for the endpoint right now, "can a batch be typed now" and "should `deliver()` be called with `if_idle=True`":

| Evidence level | Applies when | When it is judged ready (`ready=True`) | `deliver(if_idle=...)` argument | Edge cases and anti-stuck fallback |
| --- | --- | --- | --- | --- |
| **Level 1: terminal status words exist** | `can_report_status == True` and a non-empty status word has been observed | ① status is `idle` → ready; ② status is `done` → ready; ③ status is `working` but T4 is met (end-of-turn evidence for this turn has been seen and only background shells remain in the process tree) → ready; anything else (truly `working` / `blocked`) → hold | `if_idle=True` only in case ①; `if_idle=False` in cases ② and ③ (`hc --if` only knows `idle` and `working`) | Keeps the existing precise edges |
| **Level 2: no terminal status words, but step/turn evidence exists** | `can_report_status == False` (such as `hc`'s `reported == False`), but hooks or the transcript adapter have records | ① the latest turn in the observation journal/snapshot has closed (a `Stop` hook or a final reply in the transcript, phase `idle`) → **ready at once**; ② the latest turn is in an active phase → hold | Always `if_idle=False` (the lower layer has no status to check, but the input box draft protection still applies) | **Fallback for an Esc interrupt with no `Stop`**: if the last record is a turn start (such as `UserPromptSubmit`) but transcript steps, the screen summary and foreground child process CPU have all been silent for **30 seconds** in a row, the reducer closes the dangling turn as `silent` and readiness returns. This stops a single Esc from blocking later batches forever |
| **Level 3: no status words and no hook/transcript evidence (pure black-box endpoint)** | Reports no status words and has no hooks or readable transcript | **Release after a bounded silence ("never deliver" is explicitly forbidden)**: as long as the endpoint process is alive, the screen text has not changed for **10 seconds** in a row (not scrolling output), and the **15-second** cooldown since the last typing into this endpoint has passed → **judged ready** | Always `if_idle=False` | Modern command-line agents (Claude Code, Codex and so on) fold input received mid-turn into the current turn or queue it in an end-of-turn buffer, and `hc send` has built-in protection for unsent user drafts of up to 60 s (`terminal.send`). Bounded silence ensures that even black-box sessions reliably get notified within a dozen or so seconds |

#### 2. "Undelivered for N minutes" must be routed to a human (W8 blocked-delivery escalation)

Whenever any pending envelope is stuck because of a confirmation prompt (`blocked_prompt`), `hc send` waiting on a draft being typed in the terminal, a long turn that will not end (`working`), a disconnected machine (`machine_disconnected`) or a missing endpoint (`endpoint_gone`), the system actively reaches a **human** on a two-step timeline. This fully replaces the `deliver-stall` dead log that nothing renders:
1. **Immediate status projection (from 0 seconds)**: the mailbox writes `{ "count": N, "oldest_ms": ..., "reason": "..." }` to the `undelivered` field of the snapshot in real time. The project UI bubble and top bar show the reason at once, and `pm.py status` and `pm.py state` print a one-line pending-delivery notice (visible at a glance even when `pm.py status` runs over a plain SSH command line).
2. **Timeout escalation alert (`P1/P3` stuck for 2 minutes, `P4` report batches stuck for 15 minutes)**: the supervisor generates an `alert.undelivered` envelope, which `R-UNDELIVERED-ALERT` routes to:
   - **The project UI and conversation timeline (`ui://<slug>`)**: writes and updates in place a prominent `source="pm-incident", class="W8_undelivered"` banner ("N reports have waited 15 minutes without reaching the orchestrator. Reason: \<specific reason>"), and puts a waiting badge on the sidebar `pm-list`.
   - **The cross-project hub (`hub://local`) and a configured `discord://<slug>`**: proactively push an alert summary (what is blocked is often that project's own orchestrator terminal, so only the hub or an external notification channel can make sure a human gets it).
   - Once the backlog is later `typed` successfully or cleared by hand, the incident banner collapses in place to "delivery restored".

---

## 5. Transport contract and failure semantics

### 5.1 Timeouts, non-blocking asynchronous sends, and alignment with the `hc` draft-wait contract

Checking `hc schema` (`0.1.22`) shows two key facts:
- `terminal.get` (the `Terminal` schema) **has no "is there an unsent draft" field at all**. Draft protection is done entirely by `terminal.send` inside `herdr-core` (*"Paste text and press Enter after a person sends or clears their draft (at most 60 s since their last key), otherwise after ~3 s of quiet. Refuses a blocked program unless force."*).
- The real error enum of `terminal.send` is: `not_found`, `machine_unknown`, `finished`, `unavailable`, `blocked` (the program is stopped at a confirmation prompt), `status_mismatch` (`--if idle` was passed but the status is no longer `idle`), `invalid_params`, `config`, `cancelled`.

The root-cause design found two timing defects: `Deliverer` calls `hc send` synchronously and blocks for up to 180 seconds, freezing the whole loop (RS-4); and `project send` kills, with a 35-second timeout, an `hc send` that may wait up to 60 seconds for a draft (MSG-4). Both are fixed at the root by the following mechanism:

1. **Non-blocking supervisor main loop + subprocess timeout aligned with the `hc` 60-second draft window**:
   - `EndpointDriver` **never waits synchronously for `deliver()` in the main loop**. It holds `typist.lock` (a **75-second** lease) and starts one `hc send` as an asynchronous background subprocess (**without `--wait`**, with the subprocess timeout set to **`timeout_s = 70.0`**, which fully covers `hc`'s longest 60-second draft wait + the 3-second quiet period + margin for cross-machine RPC). Each main loop pass only does a non-blocking `poll()` of the exit code, so a single step always takes `< 2 seconds`.
   - If the target is stopped at a confirmation prompt or `--if idle` does not match, `hc send` returns `blocked` or `status_mismatch` within milliseconds. That maps to `DeliverOutcome("blocked_prompt" | "status_mismatch")`, and the envelope stays `accepted` for the next pass.
   - If that asynchronous `hc send` subprocess has run for more than **5 seconds** without exiting (that is, it is past the usual ~3-second quiet window, which means `herdr-core` is waiting for a human-typed draft to be cleared or sent), `EndpointDriver` marks the envelope's live activity sub-state as `waiting_quiet_or_draft`. Under the UI bubble it says truthfully "Delivering (if the terminal is being typed in, it will be injected once typing stops or the draft is sent)". It neither kills the process early with an error nor freezes observation sampling.
2. **Partial delivery (`timeout_uncertain`) and pre-send anchor reconciliation**:
   When the network jitters or SSH stalls, `hc send` may have written the bytes into the remote PTY while the receipt times out on the way back (it returns `timeout_uncertain`). In this case **blindly retyping at once is strictly forbidden**:
   - Before calling `deliver()`, `EndpointDriver` has already recorded `(pre_turn, pre_status_ms)` in the mailbox `intent` record.
   - After `timeout_uncertain`, the envelope enters a short `reconciling` sub-state. As soon as connectivity is back in a following observation cycle, it compares the remote endpoint's current `(turn, status_ms)` and the `env_id` marker in the transcript tail. If things have moved forward, it confirms `typed`/`consumed`. Only if nothing has moved does it retype.
3. **Layered receipts (to avoid mixing concepts)**:
   - **Transport receipt (`DeliverOutcome.typed`)**: only proves the bytes were sent into the target session's input stream (moves to `typed`).
   - **Consumption receipt (observation stream `obs_consumed`)**: proves the model session has read the envelope into its context (moves to `consumed`).
   - **Completion receipt (reducer `turn_closed(replied)` / ledger `ApplyReceipt`)**: proves the turn finished with a normal reply (`answered`) or the report has been written to the ledger (`applied`).

### 5.2 Network partition semantics (strictly following invariant I4: `unknown`)

The biggest failure mode that cross-machine work brings in is **network partition (SSH disconnects, the remote machine sleeps, a self-hosted node loses its network)**. The transport layer and the reducer enforce these iron rules together:

- **Positive partition detection**:
  - In `hc schema` (`0.1.22`), `machine.list` returns `state: "connecting" | "connected" | "needs_login" | "unreachable"` and `since_ms` for each remote machine, while `terminal.send`, `terminal.interrupt`, `machine.exec` and `file.read` return the error `{"kind": "unavailable"}` when disconnected (note: the error enums of `terminal.get` and `terminal.read` contain only `not_found` / `machine_unknown`, and during a disconnect they may return the last cached mirror or `lost`).
  - So `RemoteHcTransport.observe()` **must first check the connection state of this `endpoint.machine` in `machine.list`**. As soon as `state != "connected"` or any RPC returns `unavailable` / `needs_login`, it immediately returns `ObserveBatch(link_state="disconnected", ...)`, and `deliver()` returns `DeliverOutcome(status="partitioned")`.
  - `SelfHostedPullTransport`: when more than `lease_timeout_s` (30 seconds by default) has passed since that worker's last outbound sync request (`/sync` heartbeat), `observe()` returns `link_state="disconnected"`.
- **Reducer and policy response (I4)**:
  1. When `link_state != "connected"`, the endpoint snapshot's `health` is forced to **`"unknown"`** (with `unknown_reason: "machine_disconnected"` and the disconnect start `since_ms`). **All stall timers (W1/W4/W5/W6) are paused and frozen, and never add up to trigger `stalled`**.
  2. **Destructive fallbacks are suspended**: while a remote worker is `unknown`, the system must not decide on its own that it "has exited" and reclaim the task, and must not start a second competing writer on the same branch without the user's confirmation. Envelopes for that endpoint stay safely in the mailbox in `accepted`, and delivery resumes automatically after reconnecting.

### 5.3 Full behavior matrix of the three transport implementations

| Interface and dimension | 1. `LocalHcTransport` (implemented in phase 3; includes `LocalTuiAdapter` compatibility) | 2. `RemoteHcTransport` (phase 6a: remote `hc` terminal `<machine>/t7`) | 3. `SelfHostedPullTransport` (phase 6b: self-hosted worker, outbound only) |
| --- | --- | --- | --- |
| **Prerequisites** | `herdr-core` (or the TUI socket) runs on the orchestrator's machine | The user has set up SSH with `hc machine add/login`, and `herdr-core` runs on the remote | The worker machine only needs outbound access to the orchestrator-side sync interface (HTTPS or a restricted SSH channel). No inbound port, no Herdr desktop install |
| **`capabilities`** | `can_report_status` is returned dynamically from `reported` in `hc get` (`False` if no status word has been reported, which also makes `supports_if_idle=False`); `can_interrupt=True`, `can_unblock_keys=True`, `can_observe_screen=True`, `can_observe_procs=True`, `can_observe_transcript=True`, `delivery_mode="push"` (under `tui`: `can_report_status=False`, `can_observe_procs=False`, `supports_if_idle=False`) | `can_report_status` is returned dynamically from `reported` in the remote `hc get`; `can_interrupt=True`, `can_unblock_keys=True`, `can_observe_screen=True`, `delivery_mode="push"`. If the remote light supervisor helper is enabled (see section 7), `procs` and `transcript` are both `True`; otherwise it relies only on native `hc` status and the screen as a fallback | `delivery_mode="pull"`; `can_report_status` and `can_interrupt` are declared from what the local runtime really does (a wrapper with no OSC 7501 or a pure pipe wrapper declares `can_report_status=False` and automatically uses level 2/3 evidence readiness from 4.3); `can_observe_*=True` (collected and pushed by the worker's local supervisor) |
| **`deliver()`** | An asynchronous subprocess calls `hc send <term> [--if idle] <tagged_text>` (the 70 s timeout covers `hc`'s 60 s draft protection; `error.kind=="blocked"` → `blocked_prompt`, `"status_mismatch"` → `status_mismatch`, `"finished"\|"not_found"` → `endpoint_gone`); TUI calls `tui.agent_prompt` | First checks `machine` connectivity; asynchronously calls `hc send <machine>/<term> [--if idle] <tagged_text>` (70 s timeout); on `error.kind == "unavailable"` returns `partitioned` | No outbound call on the orchestrator side: it marks the mailbox item `ready_for_pull` and wakes the long-poll waiter. On the worker side, `worker-agent` pulls it, writes the local `inbox.jsonl`, injects it into the local PTY/stdin, and pushes back the `typed` receipt in the next sync |
| **`observe()`** | Subscribes to `hc events` + `hc get <term>` + on-demand `hc read <term>` screen summaries + the local `ps` child process tree + local incremental reads of the transcript file by byte/line offset | `hc get <machine>/<term>` + on-demand `hc read <machine>/<term>`. If the remote has the `pm.py` supervisor helper installed, it pulls the remotely generated `obs-journal.jsonl` and `outbox.jsonl` lines incrementally with `hc file read --on <machine> --offset <seq_line> --limit 200` | The orchestrator side reads the `obs-journal` delta lines (`after_seq`) and `outbox` report envelopes pushed by the worker's latest outbound `POST /sync`. If no sync arrives within the lease, it reports `link_state="disconnected"` |
| **`interrupt()`** | Calls `hc interrupt <term>` and reads the returned `{key, outcome}` (`hc schema`: status-reporting terminals get `esc`, **non-reporting terminals get `ctrl+c`**; `outcome` is `stopped` / `exited` / `still_working` / `unknown`) | Calls `hc interrupt <machine>/<term>` and checks `{key, outcome}`; on `unavailable` returns `partitioned` | Writes a high-priority `P0 ctrl.interrupt` envelope to that worker's control channel and wakes the long poll. The worker's local agent receives it, interrupts the local subprocess/PTY, and sends back the real `InterruptOutcome` |
| **`unblock_prompt()`** | Calls `hc keys <term> <keys...>` | Calls `hc keys <machine>/<term> <keys...>` | The worker's local supervisor runs it locally per the allowlist policy sent down, or sends back a summary of the confirmation prompt |

### 5.4 Contract when a transport cannot interrupt (`can_interrupt == False`)

Not every future self-hosted runtime can gracefully interrupt mid-turn (for example single-shot stateless container tasks, external webhook batch workers, or pipe wrappers without a key channel). When `capabilities(endpoint).can_interrupt == False`:
1. `Transport.interrupt()` immediately returns `InterruptOutcome(status="unsupported", detail="transport does not support live turn interruption")` and does not pretend to succeed.
2. The router and mailbox layer **still apply queue-level damage control right away**: on request, all low-priority pending items in that endpoint's mailbox that are not yet `typed` are marked `superseded` (if the user clicked "cancel queued messages"), or the user's interjection is put at the head of the `P1` queue so it is the first thing read once the current turn ends.
3. The UI (I10) shows clear feedback on the spot: "This execution environment cannot interrupt a running turn. Your new instruction is pinned to the top and will be handled right after this turn ends (you can also force-unbind the task)." A click is never swallowed silently.

---

## 6. Report path: one envelope format, and zero-regression pass-through on the local machine

### 6.1 How the report commands change

Today workers and helpers report to the orchestrator by reading and writing the shared file system directly. There are four core commands plus one merge wrap-up command:
- `pm.py update <id> ...` (`commands/ledger.py:165` → `reactions.py:142` `Updates.update`)
- `pm.py log <id> "<text>"` (`views/status.py:26` → `Ledger.change`)
- `pm.py remember "<text>" ...` (`commands/memory.py:28` → `MemoryLayer.remember`)
- `pm.py helper done ...` (`commands/helpers.py:36` → `helpers/service.py:896` `Helpers.done`)
- (Also) the status write-back after a worker that is authorized to run `pm.py land <id>` finishes the merge (`landing.py`)

In the new architecture all of these commands become **a client–server logical split (one codebase: in-process pass-through on the local machine, asynchronous sync across machines)**:

```mermaid
sequenceDiagram
    participant CLI as worker runs pm.py update/log/remember/helper done
    participant RC as ReportClient (worker side)
    participant OB as Local outbox.jsonl (enabled for remote/self-hosted)
    participant TR as Report transport channel (LocalLoopback / RemoteHc / SelfHosted)
    participant AP as ReportApplier (orchestrator ledger machine)
    participant LD as Ledger / Updates / MemoryLayer / Helpers

    CLI->>RC: 1. Local syntax and required-field precheck + build Envelope(kind="report.*", sender=Principal)
    alt Remote or self-hosted worker
        RC->>OB: 2a. Append a queued record (generate a persistent idempotency_key)
        RC->>TR: 3a. Try to push right away with flush()
    else Local worker / local PM / local CLI
        RC->>TR: 2b. In-memory pass-through submit (same Envelope and idempotency_key)
    end
    TR->>AP: 4. Deliver to inbound on the ledger machine
    AP->>AP: 5. Verify credential + authorize_envelope() + check applied-reports.json
    AP->>LD: 6. Run the atomic change and downstream reactions (event.* envelopes derived for the PM)
    AP-->>TR: 7. Persist and return ApplyReceipt(status="applied"|"rejected", lines, exit_code)
    TR-->>CLI: 8. Print the receipt text and exit with the matching exit_code (when offline, print "queued in local outbox, will sync on reconnect" and exit 0)
```

### 6.2 Report envelope payloads, and keeping local synchronous semantics

| Command | Envelope `kind` | Structured `body` fields | Ledger-side `ReportApplier` action | How local pass-through stays 100% compatible |
| --- | --- | --- | --- | --- |
| `pm.py update` | `report.task_update` | `task_id`, `status`, `note`, `commit`, `plan`, `subplan`, `step`, `ask`, `options`, `recommend`, `send` and so on (one-to-one with `UpdateRequest`) | Calls `Updates(ctx).update()`: runs the checks (for example, refuses `merged` without approval and refuses `blocked` without `--ask`, `reactions.py:124-130`), writes the task log, and triggers automatic review or hands the wake event to `Router` as an `event.task_updated` envelope | `LocalReportTransport` calls `ReportApplier.apply(env)` synchronously in the same process, and raises/formats `Refused` / `NotFound` error codes and stdout lines exactly as before. Added latency `< 2ms` |
| `pm.py log` | `report.task_log` | `task_id`, `text` | Calls `Ledger.change` to append a log entry with `env_id` and `by=principal.actor_id`, and routes a `mirror_only` event | Returns synchronously, no behavior change |
| `pm.py remember` | `report.memory_write` | `scope` (`project`\|`personal`), `text`, `type`, `name`, `quote`, `verified`, `body`, `expires`, `new`, `topic` | Checks which memory types the role may write (for example a worker writes `pitfall`/`reference` and may not tamper with a `decision` the user made), then calls `MemoryLayer.remember` | `ApplyReceipt` brings back `notes` and the quota-exceeded flag. If the entry limit is hit, `commands/memory.py:58-59` still exits with code `3` as before |
| `pm.py helper done` | `report.helper_done` | `owner_kind`, `owner_id`, `name`, `conclusion` (the result body is inlined across machines, capped at 256 KiB), `summary` | Writes `conclusion` atomically to the `result` path registered for that helper on the orchestrator's machine (this solves the lack of a shared result file across machines!), calls `finalize_helper_for` to update status, and routes `event.helper_done` to the owner's mailbox | A local helper can write the local `result` file first or pass `--text`/`--stdin`. Both go through the same `ReportApplier` for wrap-up and terminal cleanup |

### 6.3 Staleness and state conflict rulings after reconnecting (Staleness & Conflict)

When a remote or self-hosted worker has been offline for an hour and then pushes the reports piled up in its local `outbox.jsonl`, the task in the ledger may have changed (for example the user `paused` / `abandoned` the task, or the PM `reattach`ed / `escalate`d it to a new worker because the machine was unreachable, so the task's `endpoint.epoch` has gone from `1` to `2`). `ReportApplier` rules safely as follows and never silently overwrites newer state:

1. **Append-type reports are always kept faithfully (no work is lost)**:
   - `report.task_log` and `report.memory_write`: as long as the sender was once a legitimate worker of the project, the log is appended as usual (marked `[delayed report from epoch 1, created <UTC>]`), and memory is stored idempotently by content as usual.
2. **State-transition reports check `epoch` and protect terminal states**:
   - If `env.sender.epoch == task.endpoint.epoch` and the task is still active (`in_progress` / `blocked` / `review`): run the state transition normally (for example move to `review` and record `commit`).
   - If `env.sender.epoch < task.endpoint.epoch` (the task has been taken over by someone else) or the task is already in a terminal state (`merged` / `done` / `abandoned`): **do not roll back or overwrite the task's current main state or its current owner**. Instead the report is downgraded and written into the task's `log[]` and the project conversation log (marked `late_report: true`, keeping its commit hash `commit` and full `note`), and a `P4 event.late_report` is derived to remind the orchestrator: "The old worker (epoch 1) reconnected and submitted a report from while it was offline (commit `<sha>`). The task has moved to epoch 2, so the status was not changed automatically. Please check whether to adopt it." The receipt is marked `applied` (downgraded and archived successfully), the worker's local `outbox` clears the item normally, and there is no endless retry loop.

### 6.4 Feedback and visibility contract when a report is rejected (`rejected`) (never dropped silently)

When `ReportApplier` marks a report `rejected` because of a business rule conflict (for example reporting `blocked` again without `--ask` after the user has answered, `reactions.py:124-130`; a commit hash that does not exist; `merged` without approval) or a failed permission check (`authorize_envelope` returns `allowed=False`), two paths, synchronous and asynchronous, guarantee that **someone always sees it**:

1. **Online synchronous submit (local pass-through, or an interactive CLI while the cross-machine link is up)**:
   While connected, `ReportClient.submit()` waits up to 5 seconds for an `ApplyReceipt`. As soon as it gets `status == "rejected"`, the command prints the rejection reason to `stderr` on the spot and returns a non-zero exit code (`1` by default, `3` for memory over quota) to the worker running the Bash tool. The worker sees the error in the same turn and can fix the command and resend.
2. **Asynchronous resend rejected after offline buffering (the worker has long since left that command, and may even have finished its turn and gone idle)**:
   The command-line process ended long ago. If we only marked `inbound-reports` as `rejected`, neither the worker nor the orchestrator would know. So when `ReportApplier` writes `ApplyReceipt(status="rejected")` (which stops the endless `outbox` resend loop), it also **always derives an `event.report_rejected` envelope routed by `R-REPORT-REJECTED`**:
   - **If the original worker is still active, has the same `epoch`, and the rejection is a business validation one**: deliver it as `P3` to the `worker://<tid>` mailbox to wake that worker (`"[from pm.py ledger] 你提交的汇报（seq=<N>）被拒绝：<原因>。请修正后重新汇报。"`, meaning "your report (seq=\<N>) was rejected: \<reason>. Please fix it and report again.").
   - **If the original worker is offline/retired/replaced, or the rejection reason is a permission violation (`authz_denied`)**: write the rejection details straight into the task's `log[]` / `conversation.jsonl` (for the UI `ui://<slug>` to render), and deliver it as `P4 wake=True` to `pm://<slug>` to wake the orchestrator to decide.

### 6.5 Ledger read paths, child helpers and the local hook contract for remote and self-hosted workers

"The ledger lives only on the orchestrator's machine" does not only constrain writes (reports). It must also say how each of the four real ways a worker currently **reads** `<ledger_home>` during a run works across machines:

| Existing read/coordination case on the worker side | Current code location | Decoupling that works the same across machines and locally |
| --- | --- | --- |
| **1. Session hooks (`SessionStart` / `PreToolUse` / `PreCompact` / `UserPromptSubmit` / `Stop`)** | `hooks.py:180-313, 353-392, 534-556` (every tool call / turn end scans `raw_tasks()` and `own_pm_record()`, and even edits `subplan_reminded` and `agent_session` in `tasks/<id>.json` directly) | **Hooks become fully local (zero cross-machine RPC, zero full-table scans)**: when `cmd.brief` is sent at dispatch, a read-only session context `{role, project, task_id, epoch, has_app_pm, land_approved, lang}` is written to `<worker_state>/context.json` at the same time. ① `PreToolUse` reads `context.json` directly to intercept `AskUserQuestion`, and records `subplan_reminded` in the local `hook-state.json`. ② When `ReportClient` successfully submits `--plan` or a status report, it also updates `subplan_recorded` / `reported_this_round` in `hook-state.json`, so the `Stop` hook decides purely locally in `< 2ms` whether to stop a worker from parking without reporting (inherits `events/stalls.py:447-469`). ③ `session_id` / `transcript_path` are appended to the local `obs-journal.jsonl` as an `obs_session` record and synced with the stream, instead of editing the task file directly. |
| **2. Reading project/personal memory (`pm.py recall` / `pm.py memory`)** | `commands/memory.py:62-103` (the brief footer suggests `pm.py recall <name>` as needed; post-merge steps also read memory, `landing.py:275`) | **Dispatch snapshot + on-demand read-only query as a double safeguard**: `context.json` holds a read-only index and body snapshot of the project's and personal memory as of dispatch (usually `< 300 KiB` in total), so `pm.py recall` hits locally within milliseconds even when offline. When online, if there is no local hit or `--live` is passed, the latest entries are pulled from the orchestrator's machine through the authorized read-only interface `QueryClient.query("memory.recall")` (scope strictly isolated by `Principal.project`). |
| **3. Viewing task metadata (`pm.py show <id>`)** | `views/status.py:40-80` | Read directly on the local machine. Remote/self-hosted workers pull a redacted task summary within the same project read-only through `QueryClient.query("task.show", task_id)` (when offline, it falls back to the snapshot of its own task in `context.json`). |
| **4. A worker dispatching temporary read-only child helpers (`pm.py helper start\|wait\|ls\|stop`)** | `helpers/service.py` (at most 3 parallel read-only research helpers, which need to read the code in the worker's current branch worktree) | **Run in place + send lifecycle envelopes back**: the code a child helper reads is in the worktree on the worker's machine, so the child helper must be started and waited on **in place**, on the same machine as that worker, by the local `hc` or `worker-agent` (the limit of 3 and the read-only constraint are enforced locally). Start and finish send `report.helper_started` and `report.helper_done` envelopes to the ledger, so the Threads panel of the desktop UI can still show the child helpers under that task in real time. |

---

## 7. Where the supervisor is deployed, and the cross-machine data boundary

### 7.1 Why the sensors must sit next to the terminal

Of the five liveness signals in section 3.2 of the root-cause design, three are by nature **local machine resources**:
1. **Step-level transcript files** (`~/.claude/projects/.../*.jsonl`, `~/.codex/sessions/...`, `~/.gemini/.../transcript_full.jsonl`) are written only to the disk of the machine that runs the model CLI.
2. **The foreground tool child process tree and its CPU time** (`ps` looking up descendants of `fg_pid`) can only be read in the OS kernel where that terminal runs.
3. **The terminal PTY and confirmation-prompt/draft state** sit right next to the local host process.

So the iron rule of the architecture is: **sampling sensors go with the terminal (Co-located Sensing), the ledger and global routing stay on the orchestrator's machine (Centralized Ledger & Router), and only two append-only data streams may cross between them.**

### 7.2 Supervisor placement in the three shapes, and the cross-machine two-stream contract

```mermaid
flowchart LR
    subgraph PM_Host["Orchestrator machine (the only holder of the <ledger_home> ledger and Router)"]
        L_LEDGER["Ledger and router\ntasks/ · pms/ · memory/\nRouter + ReportApplier"]
        L_MB["Endpoint outbound mailbox stream\nmailboxes/endpoints/<uid>/mailbox.*.jsonl"]
        L_OBS["Endpoint observation mirror stream\nmailboxes/endpoints/<uid>/obs-journal.*.jsonl"]
        L_RED["Pure-function reducer\nturn_reducer -> turn.state.json"]
        L_LEDGER <--> L_MB
        L_OBS --> L_RED
        L_RED --> L_LEDGER
    end

    subgraph Boundary["Cross-machine boundary (only two monotonic-seq append streams + the report outbox)"]
        S1["① Down: mailbox delta (after_seq)"]
        S2["② Up: obs-journal delta + outbox reports (after_seq)"]
    end

    subgraph Worker_Host["Remote machine / self-hosted node (no ledger files)"]
        R_SUP["Endpoint-local supervisor\nEndpointSupervisor / worker-agent"]
        R_SENSORS["Local sensors\nPTY state · transcript tail · screen summary · ps process tree"]
        R_TERM["worker terminal / model session"]
        R_OUT["Local report outbox.jsonl"]
        R_SUP -->|"single typist"| R_TERM
        R_SENSORS --> R_SUP
        R_TERM --> R_SENSORS
        R_TERM -->|"pm.py update/log/..."| R_OUT
    end

    L_MB --> S1 --> R_SUP
    R_SUP --> S2
    R_OUT --> S2
    S2 --> L_OBS
    S2 --> L_LEDGER
```

**All the data allowed to cross the cross-machine boundary (no other file reads or writes):**

| Direction | Stream name | Content of one record | Sync cursor | Size and frequency |
| --- | --- | --- | --- | --- |
| **Orchestrator machine → worker machine** | **Downstream mailbox stream** (`mailbox`) | Envelopes to deliver to that worker (`cmd.brief` with the initial read-only `WorkerContextSnapshot`, `cmd.send`, `cmd.approve_land`, `event.report_rejected`, `chat.user`, `ctrl.interrupt`), plus the ledger's `ApplyReceipt` acknowledgment number for upstream reports, `acked_outbox_seq` | `worker_inbox_seq` (64-bit monotonic integer) | Low frequency: 1 record per dispatch / message / interrupt (a dispatch with its memory snapshot is around a hundred KB, the rest a few KB) |
| **Worker machine → orchestrator machine** | **Upstream observation and report stream** (`obs-journal` + `outbox`; plus stateless read-only queries `query.*`) | ① Normalized observation events (`hc_state`, `obs_session`, `step_tool_start`, `step_tool_end`, `pty_frozen`, `pty_resumed`, `proc_stat`, `consumed(env_id)`, `heartbeat`); ② new `report.*` envelopes in the worker's local `outbox` | `obs_seq` and `outbox_seq` (separate 64-bit monotonic integers) | Normally 1–2 observations per step (about 200 B each); when idle, only one heartbeat every 10 s |

**Two-stage engineering trade-off for remote `hc` terminals (`<machine>/t7`):**
- **Light mode (usable by default in phase 6a)**: `herdr-core` itself already bridges the remote terminal's `get` (including `status`, `status_ms`, `turn`, `foreground`), `read` (screen text), `send`, `keys`, `interrupt` and event push over SSH! So even without deploying an extra daemon on the remote machine, the orchestrator's local `RemoteHcTransport` gets terminal state and the screen probe directly (meeting section 3.10 of the root-cause design, "the minimum guarantee comes from terminal state and the screen probe"), and pulls the `outbox.jsonl` written by the remote worker with `hc file read --on <machine> --offset <next_seq>`.
- **Full-sensor mode (enabled on demand)**: on the remote, `hc exec` / the session wrapper starts a light `pm.py endpoint-watch` together with the worker. It collects the remote transcript and `ps` process tree in place and writes them to the remote `obs-journal.jsonl`, and the orchestrator side pulls them back incrementally by line-number `seq`. Because the boundary has been these two streams from the start, upgrading from light mode to full-sensor mode needs **zero changes** to the orchestrator-side reducer and router.

### 7.3 Checklist of surrounding prerequisites for self-hosted workers (drawing the boundary; not designed in depth in this module)

The messaging and routing module fully decouples "how to address, send commands, watch liveness and collect reports". But for a self-hosted worker to really run coding tasks on another machine, the following 5 independent prerequisite modules are also needed. As the task asked, this lists each one's duty and interface contract without designing them in depth:

| Prerequisite | Why it is needed | Minimum contract it must expose to other modules |
| --- | --- | --- |
| **1. Git code transport (Git Transport)** | The worker needs the base branch code, and at review/merge time the orchestrator's machine needs the branch objects the worker committed | A shared remote (SSH/HTTPS Git remote), or `git bundle create / unbundle` over the sync channel. Before reporting `review`, a worker must make sure `commit_sha` has been pushed to a ref the orchestrator can fetch (such as `refs/remotes/workers/<node>/<branch>`); otherwise `ReportApplier` refuses to mark it as mergeable locally. |
| **2. Remote worktree lifecycle (Remote Worktree)** | `dispatch` currently calls `git worktree add` directly in the local `~/.herdr/worktrees/` | Abstract worktree preparation as `WorkspaceProvisioner.prepare(task, endpoint)` and `cleanup(task, endpoint)`, which check out the given `base` and `branch` on the worker's machine. |
| **3. Brief and attachment distribution (Briefs & Attachments)** | Today the brief passes local absolute paths directly (such as `<ledger_home>/briefs/...` or screenshot paths), which a remote machine cannot open | The `cmd.brief` envelope body carries the full rendered Markdown brief. Binary or large text attachments go into the envelope's content-addressed `attachments` list (`sha256` + relative name). The worker downloads them on demand to `<worker_state>/attachments/` when it pulls the envelope and rewrites the local path placeholders. |
| **4. Evidence artifact collection (Evidence Collection)** | The `evidence/<topic>/` or screenshots produced by research/test threads are on the remote disk | Provide a separate file upload command or `pm.py artifact put <path>` (with a size quota and an extension allowlist) that lands in `<ledger_home>/artifacts/<task_id>/` on the orchestrator's machine, instead of cramming tens of MB of images into JSONL envelopes. |
| **5. Cross-machine verify checks (Verify Checks)** | The `verify` run before `pm.py land` (such as unit tests or a build) may depend on a specific machine environment (such as a GPU or a particular OS) | The merge policy distinguishes "run the final `verify` in an integration worktree of the main repo on the orchestrator's machine (the default; guards against a polluted worker environment or a forged green light)" from "explicitly delegate a trusted remote runner to run platform-specific checks and issue a structured test receipt". |

---

## 8. Authentication, role authorization and threat model

### 8.1 No more guessing identity from environment variables: an explicit `Principal`

The current code reads the `HC_TERMINAL_ID` environment variable directly to decide whether the caller is the PM or a particular worker, in many places: `procs.py:461`, `events/deliver.py:323`, `events/stalls.py:226`, `helpers/service.py:508,530`, `landing.py:367,500` and the frontend `mods/pm-project/model.js:3541-3542,3662`. Any child process on the same machine can impersonate the orchestrator just by changing an environment variable (`events/stalls.py:226` even writes this impersonation into normal business logic), and across machines environment variables cannot be trusted at all.

The new design rules: **every envelope carries a structured `Principal` (see 1.2), but the ledger-side `authorize_envelope()` never blindly trusts the `Principal` an envelope claims. The transport layer must first verify that `Principal` with an unforgeable channel credential (Bind & Verify).**

| Transport channel | How the identity credential is issued and carried | How the ledger side verifies identity (what makes it unforgeable) |
| --- | --- | --- |
| **Local terminal (`LocalHcTransport`)** | When `dispatch` / `seat` / `helper start` starts a terminal, a random 256-bit token file (`0600`) is created in `<ledger_home>/tokens/` (mode `0700`). Only the token file path or handle is passed to that session. The token record binds `(role, project, task_id, epoch, terminal)` | Local processes all run as the current system user UID, and `ReportClient` presents a token HMAC when submitting an envelope. A manual local CLI (the user typing `pm.py` in their own terminal) has no session token, but runs with the same local UID and is not inside any managed worker terminal (this can be checked through the `hc get` foreground process tree), so it maps to `Principal(role="user", actor_id="user:cli")`. Internal supervision actions such as `stalls.py` use the supervisor's own `Principal(role="supervisor")` and no longer need to forge `HC_TERMINAL_ID` |
| **Remote `hc` terminal (`RemoteHcTransport`)** | The root of trust is the local-to-remote SSH authentication channel set up by `hc machine add/login`. When a remote worker starts, a random per-task token is generated for its `(task_id, epoch)` and injected into the remote `<worker_state>/credential.json` (`0600`) | The orchestrator's machine actively pulls `outbox.jsonl` from that worker's directory through the given `<machine>`, and checks the per-task token HMAC on each envelope. This ensures worker A on the remote machine cannot impersonate worker B on the same machine, let alone the orchestrator |
| **Self-hosted worker (`SelfHostedPullTransport`)** | **Two levels of credential, enrollment + task lease** (see 8.3): the node holds a long-lived `node_credential`, and gets a short-lived `task_grant(task_id, epoch, exp_ms)` for each task it takes | Outbound requests carry `Authorization: Bearer <token>` or an Ed25519 request signature. The gateway looks up the real `(node_id, allowed_projects, active_task_grants)` from the credential table and **forcibly overwrites/checks** the `sender` field in the envelope. A client that fills in a high-privilege role itself gets `403 rejected` |

### 8.2 Role permission matrix (RBAC + resource scope checks)

`authorize_envelope(principal, env, snapshot)` is a zero-IO pure function that decides by this matrix:

| Sender role `Principal.role` | Envelope `kind`s and target scope it may send | **Permission violations explicitly rejected (`rejected`)** |
| --- | --- | --- |
| **`user`** (local desktop UI / local unmanaged CLI) | `chat.user` (to the PM / worker / helper of any project), `ctrl.interrupt`, `cmd.*`, local direct management commands | None (the highest-privilege principal) |
| **`discord`** (a bound channel bridge) | `chat.user` to `pm://<slug>` of the bound `<slug>` | Cross-project delivery; calling `approve` / `report.*` directly |
| **`pm`** (the active orchestrator seat of a project `<slug>`, with a matching `epoch`) | `cmd.brief` / `cmd.send` / `cmd.approve_land` / `ctrl.interrupt` within its project; `report.*` for its project; cross-project summary reports to `hub://local` | Changing projects it does not govern (unless a cross-project scope is configured); continuing to send `cmd.approve_land` under an old `epoch` that has been rotated out |
| **`supervisor`** (the project supervisor's internal identity) | `cmd.resume_turn` (W1/W2/W6), `ctrl.interrupt` (W1/W4/W5), `event.stall`, `event.deps_ready`, policy-allowed triggers that assist a delegated merge | Tampering with user conversation text; restarting endlessly past the circuit-breaker limit |
| **`worker`** (bound to a specific `task_id`) | ① To `ledger://<slug>`: `report.task_update` **for its own `task_id` only** (status limited to `in_progress`/`blocked`/`review`, or `merged` when it holds a valid `land_approved`), and `report.task_log`; ② `report.memory_write` (types limited to `pitfall` / `reference`; may not write `decision`, may not delete or edit others' protected entries); ③ control of and waiting on `helper`s it owns | **Strictly forbidden**: sending `cmd.approve_land` (it cannot approve its own merge!); changing other `task_id`s; setting status to `merged`/`done` without `land_approved`; editing the project Library or an architecture `decision`; sending commands directly to the worker of another task |
| **`reviewer`** (bound to a read-only review task `review_task_id`) | `report.task_update` (`done` / `blocked`) and `report.task_log` for its own `review_task_id`; writing `pitfall`/`reference` memory | Changing the status of the parent task under review; approving or running a merge; sending `cmd.*` to any worker |
| **`helper` (`readonly`)** | **Only** one `report.helper_done` for its own bound `(owner_kind, owner_id, helper_name)` | Any `report.task_update`, `report.memory_write` or `cmd.*`, or passing `--pm`/`--task` to mark another helper done (keeps the `helpers/service.py:914-928` constraint) |
| **`helper` (`exec`, such as a `for_task` merge executor)** | Besides its own `report.helper_done`, if `land_approved.helper_name == principal.helper_name` for `for_task` in the ledger, it may submit the merge-done report for that task | Acting on any other task or branch not granted to it |

### 8.3 Enrollment, authentication and revocation for self-hosted workers

1. **Issue a single-use, short-lived enrollment code (run on the orchestrator's machine)**:
   The user runs `pm.py worker enroll --name <node-alias> --projects <slug> [--ttl 15m]`. The orchestrator generates a one-time high-entropy enrollment token `enroll_<256bit>` (valid for 15 minutes, burned after use, with only its SHA-256 digest stored in `<ledger_home>/tokens/workers.json`), and prints a one-line bootstrap command to copy and run on the target machine.
2. **Node binding and long-lived credential exchange (run on the self-hosted machine)**:
   The target machine runs `pm.py worker join --hub <url-or-ssh-host> --token enroll_...`. It generates an Ed25519 key pair in the local `<worker_state>/credential.json` (`0600`), submits the public key and a capability declaration to the orchestrator's machine with the one-time enrollment token, and gets back a fixed `node_id` (no sensitive private information about the host is recorded; only the logical alias `<node-alias>` the user chose is stored).
3. **Request authentication and replay protection**:
   Every outbound sync request (`POST /v1/worker/sync` or the restricted SSH subcommand `pm.py mailbox-sync --stdio`) signs `(node_id, timestamp_ms, request_body_sha256)` with Ed25519 (a ±300 s clock skew window + a short-lived nonce cache against replay).
4. **Task-level least privilege (Task Grant) and immediate revocation**:
   Even if an enrolled self-hosted node is compromised, it normally has **no write permission on any task**. Only when the orchestrator dispatches a specific task `T` to that node through `dispatch` is a task grant bound to `(node_id, task_id=T, epoch=E)` issued. Once the task is closed (`merged`/`done`/`abandoned`) or the user runs `pm.py worker revoke <node-alias>`, the node's pull and report permissions stop working at once. Even if an attacker tampers with the local `outbox.jsonl`, they cannot rewrite other tasks in the ledger or approve their own merge.

### 8.4 Threat model (just as deep as needed)

- **Trust boundary**: the orchestrator's machine (the host where `<ledger_home>` lives, and the user logged in on it) is the only trusted computing base (TCB). Cross-machine network links, shared remote dev machines and self-hosted worker machines are all treated as **semi-trusted / restricted execution domains that may be compromised individually**.
- **Threats to defend against, and countermeasures**:
  1. *A compromised or runaway remote worker tries to approve its own code straight into the main line, or tampers with another task's or project's memory* → the ledger is on the orchestrator's machine, and `authorize_envelope` blocks every write request from an unauthorized role or for another `task_id`. The final check before `git` merges into the main branch verifies on the orchestrator side that the `land_approved` record matches the commit hash (`landing.py:340-348`).
  2. *Eavesdropping on or man-in-the-middle tampering with cross-machine messages* → `RemoteHcTransport` goes through an encrypted SSH tunnel. `SelfHostedPullTransport` must use TLS (HTTPS) or SSH, together with Ed25519 request signatures.
  3. *Oversized payloads or flooding that fill up the orchestrator's disk (DoS)* → a single envelope is capped at **512 KiB**, a single sync batch at **4 MiB**, with per-node rate limiting.
  4. *Malicious branch code uses test scripts run during merge to execute arbitrary commands on the orchestrator's machine* → this is the security job of code review itself (which is exactly why the `approve` permission is strictly locked in the hands of the orchestrator and the user: the reviewer first reviews the given `commit_sha` in a separate worktree, and only then does the orchestrator issue a `land_approved` bound to that `commit_sha`).
- **Explicitly out of scope (Non-Goals)**: we do not defend against a local attacker with root/shell access under the same UID on the orchestrator's machine (the local user already owns the system). We do not do multi-tenant SaaS-grade organization isolation.

---

## 9. Phased implementation and smooth migration plan

### 9.1 Incremental changes to phase 1 of the root-cause design (observation kernel)

So that the `pm-turn.json` v2 that phase 1 has just put on disk does not go through another breaking change in phases 3 and 6, phase 1 makes two zero-cost forward-looking alignments:
1. **Structured session and endpoint fields**: the `session` block of `pm-turn.json` v2 stores the structured `Endpoint` fields directly (`{"runtime": "hc", "machine": null, "terminal": "t12", "workspace": "...", "session_id": "...", "agent_kind": "agy", "fg_pid": 48291, "epoch": 1}`), and `turn.id` uses `<endpoint.uid>:<fg_pid>:<hc_turn + 1>` (such as `hc:local:t12:48291:455`).
2. **The observation journal carries `seq` natively**: from phase 1 on, every line of `pm-turn-journal.jsonl` carries a monotonically increasing integer `"seq"`, so the local observation journal has 100% the same shape as the phase 6 cross-machine observation journal.

### 9.2 Phase 3 (message lifecycle + modular routing) implementation steps and the migration order of the `14 + 5 + 7` call sites

While implementing I6, I7 and G1–G5 of the root-cause design, phase 3 builds the three-layer skeleton in one go (implementing only `LocalHcTransport` and `LocalTuiTransport`):

**Step 3.1: create `pmlib/messaging/` (Layer 2) and `pmlib/reports.py` (Layer 3)**
- Land `address.py` (including `parse_legacy_endpoint`, which fixes the historical contradiction between `hc_terminal_of` and `"/" in pane`), `principal.py`, `envelope.py`, `mailbox.py`, `router.py` (absorbs and deletes `events/policy.py`), `authz.py`, `transport.py`, `transports/local_hc.py`, `transports/tui.py`, `transports/fake.py`.
- Update `LAYERS` and `ARROWS` in `tests/test_layers.py`.

**Step 3.2: migrate all `14 hc.send + 5 hc.keys/interrupt + 7 TUI + 5 frontend hc send` call sites in four waves**

| Migration wave | Existing call sites involved (exact file and line) | Migration action |
| --- | --- | --- |
| **Wave 1: classify and strip out low-level session bootstrap primitives (5 sites)** | `manager/service.py:326` (`claim` types `"exec ..."`), `manager/service.py:388` (`start` types `"exec ..."`), `workers/codex_pool.py:304` (pool warm standby types `"/fast"`); plus TUI's `manager/rotate.py:73` and `workers/reattach.py:197` (`pane_run`) | Kept in dedicated bootstrap methods `bootstrap_shell_exec()` / `init_session_flag()` in `terminals/hc.py` / `tui.py`, explicitly allowed only before the endpoint is bound to an active business mailbox. |
| **Wave 2: orchestrator seat inbound, interrupts and the frontend main input box (8 backend + 3 frontend sites)** | Backend: `project/turn_state.py:853` (`send_user_message`), `project/turn_state.py:978` (`drain_outbox`), `project/turn_state.py:918` (`interrupt_pm`), `events/deliverer.py:282` (batch `hc.send`), `commands/events.py:63, 67` (`notify`'s `hc.send` and `tui.agent_prompt`), `manager/seat.py:398` (first takeover line), `manager/rotate.py:402` (old seat reminder);<br>Frontend: `mods/pm-project/main.js:3855` (the base `send` method) and the two fallbacks in `deliverProject` (`main.js:3945` old-command fallback, `main.js:3959` over-60 KB fallback) | All become `chat.user` / `event.batch` / `event.notify` / `cmd.brief` / `ctrl.interrupt` envelopes delivered to the `pm://<slug>` mailbox. `events/supervisor.py` holds `typist.lock` and becomes the single typist of the orchestrator terminal. Large text from the frontend goes through a file/stdin stream with `pm.py project send --from`, and the raw `hc send` fallback bypass is removed. |
| **Wave 3: worker / reviewer / helper delivery, keys, interrupts, and the frontend sidebar/mini window (12 backend + 2 frontend sites)** | Backend: `workers/send.py:127` (`hc.keys`), `workers/send.py:140` (`send_when_ready`), `workers/send.py:284` (`send_back_for`), `workers/service.py:1028` (TUI `dispatch`), `workers/service.py:1206` (`Workers.send`), `workers/service.py:1238` (`deliver_send`), `workers/escalate.py:334` (`tui_prompt_for`), `workers/escalate.py:401, 403` (`hc.interrupt` and `tui.agent_send_keys`), `helpers/records.py:340` (`hc.send` to notify the parent worker), `events/stalls.py:390` (`hc.keys`), `helpers/watch.py:150` (`hc.keys`);<br>Frontend: `mods/pm-project/main.js:4557` (right-hand thread detail box `sendThread` → `3898` `this.deliver`) and `mods/pm-project/main.js:8040` (floating mini window `sendAgentWindowMessage` calling `sendArgv` directly) | Business messages and frontend sidebar/mini-window chat are all enqueued into the target endpoint's mailbox (`worker://<tid>` / `helper://...`). The lock-free background subprocess `_deliver-send` and the frontend `model.js:2684` `sendArgv` are deleted. The 3 confirmation-prompt `hc.keys` sites go through `Transport.unblock_prompt()` under `typist.lock`. `escalate` sends a `ctrl.interrupt` envelope instead. (Note: worker stall detection stays in `events/stalls.py` in phases 3–4 and moves into `turn_reducer` in phase 5.) |
| **Wave 4: report write path, localized hooks and the read contract** | `commands/ledger.py:165` (`update`), `views/status.py:26` (`log`), `commands/memory.py:28` (`remember`), `commands/helpers.py:36` (`helper done`), `hooks.py:180-313, 353-392, 534-556` (worker hooks read `context.json` locally); delete the `HC_TERMINAL_ID` forgery in `events/stalls.py:226` | Local reports pass through `LocalReportTransport` synchronously to `ReportApplier` (with the idempotency key embedded in the target file). Add an AST gate in `test_layers.py` and frontend unit test asserts so nothing can call `hc send`/`keys`/`interrupt` directly again. |

**How old and new paths coexist during the migration (each cut can be merged on its own, with no double sends and no lost sends):**
- **Absorb the old queue on upgrade**: when the `MailboxStore` of `pm://<slug>` is opened and it finds leftover v1 `outbox` items in the old `pm-turn.json`, or a non-empty old `inbox/<pane>.jsonl`, it takes the lock once, converts them into `accepted` envelopes in the new mailbox and clears the old fields.
- **Monotonic cursor handover**: the old `delivered.json` offset of `events/deliver.py` is used as the starting point of the `conversation.jsonl` bridge scanner when the new supervisor first starts. From then on, new events come as ready-made envelopes from `ReportApplier` / the command entry points, instead of guessing what is new by scanning the chat log after the fact.

### 9.3 Later separate phase: phase 6 (remote terminals and self-hosted workers)

- **Phase 6a: `RemoteHcTransport` (based on `hc` SSH remote machines `<machine>/t7`)**
  - Implement `messaging/transports/remote_hc.py`: hook up the `machine.list` connectivity check (disconnected → `unknown`), delivery and interrupts to `<machine>/<term>`, and pulling the remote `outbox.jsonl` with `hc file read --on <machine> --offset <seq>`.
  - Get worktree preparation and Git branch fetching working on remote `hc` machines (the `hc exec --on <machine>` implementation of prerequisites 1–3 in 7.3).
- **Phase 6b: `SelfHostedPullTransport` and `worker-agent` (self-hosted one-way pull nodes)**
  - Implement `pm.py worker enroll | join | revoke | list` and `pm.py worker-agent` (with local sensor sampling, a local typing driver, local `outbox.jsonl` buffering and the outbound sync client).
  - Provide a light sync endpoint on the orchestrator side (integrated into the HTTP API of the resident dudu service, plus a restricted SSH stdio `pm.py mailbox-sync` mode when there is no public HTTP), and fill in prerequisites 4–5 of 7.3.

### 9.4 What we explicitly do not do now (Deliberate Non-Goals Now)

1. **No network daemon, HTTP server or message middleware (Redis/NATS/SQLite WAL service) in phase 3**.
2. **No multiple machines holding or dual-writing the same ledger (Multi-Master Ledger)**: the ledger always has exactly one authoritative copy, on the orchestrator's machine.
3. **No cross-machine Git bundle transport, remote worktree creation or artifact upload in phase 3**: only the interface seams of the two streams that carry messages, reports and supervision are frozen.
4. **No remote or self-hosted management interactions for the Herdr TUI**: the TUI only keeps its existing local features working through `LocalTuiTransport`.

---

## 10. Testing strategy

The design requires every layer to be verifiable deterministically with no real remote machine and no sleeping (zero `time.sleep`):

| Test suite | What it tests | Concrete asserts and means |
| --- | --- | --- |
| **1. Pure-function tests for the router and reaction table** (`test_router_policy.py`) | The 4.2.1 reaction table (Rows 1–10), the 4.2.2 routing table (12 rules + `moved_on` drops) and the 4.3 three-level readiness | Build `(Envelope, RoutingSnapshot)` input tables purely in memory, covering: ① E-01/4.3 (three-level readiness under `can_report_status=False`, and the 30 s silence fallback for Esc without `Stop`); ② the E-04/E-05 fix (delegated `merged` always wakes); ③ E-07 (auto-review suppression and the resend when starting fails); ④ all three parts of E-08 (a PM status change supersedes old items, folding by `task`/`deps`/`rollup` key, `moved_on` terminal-state drops while keeping delegated `merged`); ⑤ section 6.4: when an offline report is rejected, `R-REPORT-REJECTED` wakes the original worker or the orchestrator; ⑥ E-18: an overdue backlog raises `alert.undelivered` to a human. |
| **2. Crash-injection tests for mailbox and report idempotency** (`test_mailbox_properties.py`) | Idempotency, priority + FIFO order, segment rotation, all 7 crash points of section 2.5 (C1–C5, C6a, C6b) | A fixed random seed drives the state machine to generate interleaved operation sequences thousands of steps long: ① assert that one `idempotency_key` only ever produces one `seq` item; ② specifically inject **C6a (crash right after the `os.replace` of `tasks/<id>.json`, before `applied-reports` writes `applied`)**, and assert that the recovery resend does not write a second task log entry, does not open a second review thread, and does complete the unfinished downstream enqueues; ③ assert that C3 (crash after `intent`) reconciles correctly and that `.jsonl` replay matches the snapshot byte for byte. |
| **3. Programmable fake transport `FakeTransport`** (`pmlib/messaging/transports/fake.py`) | A fully controlled endpoint stand-in for the upper-layer supervisor, reducer and migration tests | Works with a virtual clock `FakeClock` and supports scripted injection of: normal input and turn start; never reporting status words (`can_report_status=False`, with `interrupt` simulating `ctrl+c` and returning `unknown` or `exited`); `hc send` waiting internally on a human draft (for example succeeding after a 25 s delay); stopping at a confirmation prompt (`blocked_prompt`); an `--if idle` race mismatch (`status_mismatch`); typing taking over 70 s (`timeout_uncertain`); no interrupt support (`can_interrupt=False`); and network partitions switching on and off. |
| **4. Unified transport contract test `TransportContractTest`** (`test_transport_contract.py`) | One behavioral contract base class that every `Transport` implementation must pass | Defines `TransportContractMixin`: ① the `deliver` idempotency anchor format, and `if_idle=True` returning `status_mismatch` when the target is busy, never injecting; when `can_report_status=False`, `supports_if_idle` must be `False`; ② `observe` cursor monotonicity; ③ an ended endpoint returns `endpoint_gone`, and a broken link **must** return `partitioned` / `link_state="disconnected"`; ④ `interrupt` returns the real four states (`stopped`/`exited`/`still_working`/`unknown`) or `unsupported`, consistent with `capabilities()`. |
| **5. End-to-end test with a simulated network partition** (`test_partition_resilience.py`) | Verify that a full cross-machine outage cycle satisfies I4, I6, I7 and idempotent reconciliation of offline reports | A script runs the full timeline: the worker is working normally → inject a partition lasting 60 minutes of virtual time (and verify meanwhile: the orchestrator-side endpoint snapshot stays `health: "unknown"`, 0 false `stalled` alarms, no auto-reclaim; the `cmd.send` sent by the PM stays in `accepted`; two `pm.py update` and one `pm.py log` run offline by the worker land in the local `outbox.jsonl`) → inject reconnection and deliberately drop the response on the first sync to simulate a resend → assert: the suspended `cmd.send` is typed exactly once automatically, the 3 offline reports take effect exactly once and in order, and the state returns to `ok`. |
| **6. Extension of the static layering gate** (`test_layers.py`) | Lock down the single-typist boundary so nobody later goes back to calling `hc.send` directly | Add an AST check to `test_layers.py`: except in `terminals/`, `messaging/transports/` and the 2 explicitly registered low-level bootstrap functions (the `seat` shell bootstrap and `codex_pool` init), any module that contains `.hc.send(`, `.hc.keys(`, `.hc.interrupt(` or `.tui.agent_prompt(` fails the test. |

---

## 11. End-to-end walkthrough of seven key edge cases

Below, the six edge cases the task asked for, plus the 2026-11-26 production case of delivering to a terminal that reports no status, are each run from start to finish through the new design, checking each module's input, on-disk state and output:

### 11.1 Case one: the user sends a new message while the orchestrator is mid-turn (Mid-Turn)

1. **Acceptance (done within tens of milliseconds, G1)**: in the project UI the user types "while you're at it, check whether the #325 branch was deleted" and clicks send. The frontend generates `msg_id="m-88"` and calls `pm.py project send dudu ... --msg-id m-88`. `commands/project.py` builds `Envelope(kind="chat.user", idempotency_key="ui:dudu:m-88", sender=Principal(role="user"), recipient="pm://dudu", priority=1, require_reply=True)`.
2. **Routing and enqueueing**: `Router.route` matches `R-USER-PM` → `RouteDecision(action="deliver", priority=1, wake=True, if_idle_only=False)`. `MailboxStore.enqueue` takes `mailboxes/pm/mailbox.lock` and appends `enq(seq=105, state="accepted")`, writes the user bubble to `conversation.jsonl` and wakes the supervisor. The CLI immediately returns `{"status": "accepted", "env_id": "env_..."}`.
3. **Delivery split by runtime capability (`TurnAdapter.steers_mid_turn`)**:
   - **Case A: the orchestrator runtime is Claude Code (`steers_mid_turn == True`)**: the supervisor's `EndpointDriver` sees `if_idle_only=False` and a terminal that is not `blocked`. It takes `typist.lock` at once (75 s lease), writes `intent(pre_turn=12)`, and calls `LocalHcTransport.deliver(..., if_idle=False, timeout_s=70)` as a non-blocking asynchronous subprocess (if someone happens to be typing a draft in the terminal right now, `hc send` waits internally up to 60 s for typing to stop or the draft to be sent before injecting; after 5 s the UI shows "delivering, waiting for the terminal to stop typing"). When it finishes, the state moves to `typed`. Under the UI bubble it shows: **"Delivered. It will see this after it finishes the current step"** (with an "interrupt it and handle this first" button next to it). Claude Code reads the input at the next boundary after the current tool call ends, and the matching line appears in the transcript → the observation journal moves the state to `consumed` (bound to the current turn's `turn.id`), and the UI changes to "read". When this turn closes with `replied`, it moves to `answered`.
   - **Case B: the orchestrator runtime is `agy` (`steers_mid_turn == False`; text typed in mid-turn waits until the turn ends, and what happens to it if the turn is interrupted with Esc is undetermined)**: the router/driver sees that the current endpoint has `phase in ("generating", "tool")` and `steers_mid_turn == False`, and keeps the envelope at the head of the mailbox in `accepted` (`hold_reason="mid_turn_buffered"`). Under the UI bubble it says truthfully: **"The orchestrator is \<summary of current activity>. This message will be delivered right after it finishes this turn (click here to interrupt it and handle this now)"**. As soon as this turn leaves `working` (whether it finished normally or the user clicked interrupt), the `P1` priority makes sure `EndpointDriver` types it first, before any `P4` worker report batch, and starts a new turn. It is marked `answered` once the new turn reaches `replied`.

### 11.2 Case two: the same worker report arrives twice

1. **First send and a network blip**: a remote worker finishes commit `a1b2c3d` and runs `pm.py update dudu-dudu-foo --status review --commit a1b2c3d --note "已完成路由表实现与单测"` (the note means "routing table implementation and unit tests done"). `ReportClient` generates `env_id="env_01"`, `idempotency_key="rep:task:dudu-dudu-foo:7:9f21aa"`, writes it to the local `outbox.jsonl` (`seq=7, state="queued"`) and starts the push.
2. **First processing on the ledger machine**: the envelope reaches the `inbound-reports` mailbox on the orchestrator's machine. `ReportApplier` verifies that the worker's task credential is valid, `authorize_envelope` lets it through, and `applied-reports` has no hit → it first writes `applying(idem_key="rep:task:dudu-dudu-foo:7:9f21aa")`, then takes the task lock and calls `Updates`. In a single `write_atomic` to `tasks/dudu-dudu-foo.json` it **atomically writes the `review` status, the ledger log entry and this `idem_key` in `last_applied_keys` together**. Then, per row 3 of the 4.2.1 reaction table, it starts one automatic review thread `dudu-dudu-foo-review` (the original task's wake is suppressed per E-07, and the PM is woken together once the reviewer finishes). Finally it appends the `applied` record and caches `ApplyReceipt(applied=True, lines=[...], exit_code=0)`. At this point the receipt is lost to a timeout on its way back to the worker (even if the process had crashed after `write_atomic` and before the `applied` record, recovery would see this `idem_key` already in the task file and would not redo the change).
3. **Second arrival**: the worker side never got the `ack`, so it retries pushing **the same envelope** (the original `idempotency_key`). When `ReportApplier` receives it again: verify the credential → check `applied-reports` (or the target file's `last_applied_keys` during recovery reconciliation) → **direct hit** on `rep:task:dudu-dudu-foo:7:9f21aa`!
4. **Result**: `Updates.update` **is never called a second time**. The task's `log[]` has only one report entry, no second duplicate review thread is opened, and no second event is written to `conversation.jsonl`. `ReportApplier` sends back the cached `ApplyReceipt` as is, and the worker advances the local `outbox`'s `acked_seq` to `7`.

### 11.3 Case three: the worker's machine is offline for an hour and then sends its reports

1. **T = 0m (the outage starts)**: the remote machine sleeps or loses its network. Within 30 seconds, `Transport.observe()` on the orchestrator's machine detects `machine.state == "unreachable"` (or the self-hosted sync lease times out) and produces `link_state="disconnected"`. Per I4, the reducer sets that worker endpoint's snapshot to `health: "unknown", unknown_reason: "machine_disconnected"`. The board's task row gently shows "disconnected · status unknown". No stall is reported and nothing gets killed.
2. **T = 25m (the worker finishes on the offline machine and reports)**: assume a laptop that lost its network while local processes keep running (or a container on an isolated internal network). The worker runs `pm.py log <tid> "修掉边界用例"` (meaning "fixed the edge cases") and `pm.py update <tid> --status review --commit 8899aa1 --note "..."`. `ReportClient` persists both envelopes (`seq=11, 12`) into the local `<worker_state>/outbox.jsonl` and flushes to disk (`fsync`). After failing to connect to the orchestrator, it prints to the worker's stdout: `[pm] ledger unreachable; report queued locally (seq=12) and will sync automatically when reconnected`. The command returns normally with exit code `0`, the worker session closes its turn and goes idle, and nothing crashes with an error.
3. **T = 60m (the network is back; two sub-cases)**:
   - **Sub-case 3A (the orchestrator waited for it the whole time, no handover, `epoch == 1`)**: the moment connectivity returns, the sync channel pushes `seq=11, 12` in order from `after_seq=10` to `ReportApplier`. The check `sender.epoch (1) == task.endpoint.epoch (1)` passes, and the `log` and `status=review` land in the ledger idempotently one after the other (keeping the original `created_ms` for audit). The endpoint `health` returns to `ok`, and automatic review and notification fire as usual.
   - **Sub-case 3B (at minute 40 the user got tired of waiting and ran `pm.py reattach` by hand to start a new worker on the local machine; `task.endpoint.epoch` is now `2`)**: at T = 60m the old machine comes online and pushes `seq=11, 12` (carrying `sender.epoch == 1`). `ReportApplier` follows the rules of section 6.3: `seq=11` (`log`) is logged as usual with an offline tag; `seq=12` (`status=review`) detects `epoch 1 < 2`, **refuses to overwrite the state of the new worker that is currently working**, downgrades the old worker's `commit 8899aa1` and its note into the task log, and sends an `event.late_report` to `pm://<slug>` so the orchestrator can decide whether to cherry-pick the commit the old worker already finished. Neither side's work is lost, and the state machine does not mix the two up.

### 11.4 Case four: sending a merge approval to a remote worker (`pm.py approve`)

This case is the best test of whether the "message routing boundary" and the "physical location of the Git repo" are cut cleanly:

1. **The orchestrator runs `pm.py approve <tid>`**: `landing.py` checks that the caller is a valid `Principal(role="pm")`, and that the `commit_sha` to approve is visible in the repo on the orchestrator's machine (prerequisite 1 in 7.3: before reporting `review`, the remote worker has pushed its branch to a ref the orchestrator can fetch).
2. **Routing and choosing the executor (fixing the current `landing.py:355` logic that blindly disables remotes)**:
   - The job of `pm.py land` is to **merge the branch into the main repo workspace on the orchestrator's machine (the `<repo>` main checkout) and run the merge gate checks**. The remote worker's disk only has its own remote worktree, not the `<repo>` main workspace on the orchestrator's machine!
   - So, from first principles, merging a remote or self-hosted task takes two cooperating steps:
     - **Case A (the default and recommended: a local merge executor + notifying the remote session to wrap up)**: because the target main workspace is on the orchestrator's machine, `approve` automatically starts a light local exec helper on the orchestrator's machine (`land-<tid>`, authorized with `for_task=<tid>`) that does the `git merge/rebase` and `verify` in the main repo. At the same time, `Router` delivers an informational notice envelope `event.land_delegated` to the remote `worker://<tid>` mailbox ("The PM approved commit `<sha>` and the local merger is merging it. Please stand by. If the merge conflicts, it will come back to you."). If the local merge fails with a conflict, the orchestrator/helper wraps the conflict details into a `cmd.send` envelope and sends it back to the remote `worker://<tid>` through `RemoteHcTransport` / `SelfHostedPullTransport`, so the remote worker, which still has the full context, resolves the conflict in its original worktree and pushes again! After a successful merge, the remote session is closed or kept through `Transport` according to `no-auto-retire-unclosed-tasks` / the reclaim policy.
     - **Case B (the user explicitly passes `--via worker` and both share the main line of the same remote bare repo)**: `approve` writes `land_approved(executor="worker", commit=commit_sha, epoch=E)` to the ledger and builds `Envelope(kind="cmd.approve_land", idempotency_key="approve:<tid>:<sha>:<E>", priority=3, recipient="worker://<tid>")`, which goes into the remote endpoint's mailbox. If the remote machine is online, `RemoteHcTransport.deliver` injects the merge command into the remote terminal. After it finishes and pushes the main line, the remote worker sends back `report.task_update(status="merged", landed={...})` through `ReportClient` (`authorize_envelope` lets it be written only after verifying that the ledger really has a `land_approved` matching that `worker` and `commit_sha`). If the remote machine is disconnected (`unknown`), the envelope waits safely in the mailbox as `accepted`, and the command tells the PM on the spot: "Merge authorization recorded and queued. The remote machine is currently disconnected; it will be delivered automatically once it is back (if you need it merged urgently, run `pm.py approve <tid> --via helper` to merge directly on this machine)."

### 11.5 Case five: sending an interrupt request to an endpoint that cannot interrupt (`can_interrupt == False`)

1. **Trigger**: a self-hosted batch worker is running (for example a `SelfHostedPullTransport` endpoint that runs a long inference evaluation in a single-shot cloud job container, registered with `can_interrupt=False`). The user clicks the thread's "interrupt" icon in the UI (or the orchestrator runs `pm.py interrupt <tid>`), and right after that sends a new instruction, "switch to the small dataset and run a smoke test first".
2. **Handling the control envelope**: the `ctrl.interrupt` envelope enters `Router` at `P0` priority → `EndpointDriver` finds that `transport.capabilities(endpoint).can_interrupt` is `False`, calls `transport.interrupt(endpoint)` and immediately gets `InterruptOutcome(status="unsupported")`.
3. **Queue damage control and honest feedback**:
   - `EndpointDriver` checks whether the endpoint's mailbox has older task instructions that are not yet `typed` (if so, with `--cancel-queued` it can mark them `superseded` so old instructions are not sent).
   - The new "switch to the small dataset" message sits at the head of the mailbox as `P1 chat.user` in `accepted`.
   - The reducer and the UI never pretend to enter `interrupted`. Instead they immediately return a structured receipt to the user/orchestrator, `{"outcome": "unsupported", "queued_next": true}`, and the UI pops a clear notice: "This self-hosted worker cannot interrupt the current running step. Your new message is pinned to the top and will run first once the current step returns (to drop this step entirely, click 'Unbind and redispatch' to switch to a new worker)."
   - If the endpoint also triggered the recovery ladder of the root-cause design (such as a W1 upstream hang), the recovery executor reads `can_interrupt == False` and automatically skips the "② interrupt this turn" level, going straight to the waiting-stream timeout or escalating to the user per the ladder rules. It does not get stuck retrying a useless interrupt.

### 11.6 Case six: two senders send to the same endpoint at the same moment

1. **Concurrent arrival (T = 0ms)**: let the target endpoint be `pm://dudu` (it works exactly the same for `worker://<tid>`, for example when the PM types `pm.py send <tid>` in the same millisecond that the worker's helper process finishes and triggers `event.helper_done`).
   - Process A (the user clicks send in the desktop UI): calls `pm.py project send dudu "先停一下发版"` (meaning "hold the release for now"; `P1 chat.user`).
   - Process B (a background task has just ended and enqueues an event, or another terminal runs `pm.py notify`): submits `event.notify` / `event.batch` (`P4`), or another place runs `pm.py send` at the same time (`P3`).
2. **Mailbox serialization (microsecond file lock, zero race)**:
   Process A and process B each call `MailboxStore.enqueue()` and append serially to `mailboxes/pm/mailbox.0001.jsonl` under the OS kernel's `fcntl.flock` / `msvcrt.locking` (the existing cross-platform `file_lock` in `store.py`). Suppose process B gets the lock first and is assigned `seq=201` (`P4`), and 1 millisecond later process A gets the lock and is assigned `seq=202` (`P1`). Each process releases `mailbox.lock` after writing, and process A immediately returns `accepted` to the UI.
3. **Single-typist lease and priority ruling (zero interleaved typing)**:
   - Whether the resident supervisor is woken by the file change, or the supervisor was not running and processes A and B both try the cold-start fallback direct send, both sides must first grab **the same non-blocking `endpoints/hc_local_t12.typist.lock`**.
   - Only one winner (usually the supervisor process) gets `typist.lock`. The loser leaves the typing path at once.
   - The winning `EndpointDriver` calls `pending_for_endpoint()` and sorts by `(priority ASC, seq ASC)`. Although process B's `seq=201` landed on disk earlier, process A's user message is `P1 (priority=1)` and comes before `P4 (priority=4)`!
   - If both have the same priority (for example two admin windows sent two `P1`s in the same millisecond), they are typed one at a time strictly in `(seq=201) -> (seq=202)` order (after the first one starts a turn and enters `working`, the second follows in order or is merged at the end of the turn depending on `steers_mid_turn`). The PTY input stream never gets characters from two texts interleaved, and there are never two `_deliver-send` processes fighting over the same terminal.

### 11.7 Case seven: the orchestrator terminal never reports a status word (`status: null`), and a batch backlog goes undelivered for N minutes

This matches the failure on 2026-11-26 where the orchestrator silently went deaf for 13 hours (task `#330`):

1. **Endpoint capabilities reported truthfully**: the orchestrator was started by hand in a bare shell with an old version, or a session without OSC 7501 output, and `hc get` returns `status: null, reported: false`. `LocalHcTransport.capabilities(endpoint)` returns `can_report_status=False, supports_if_idle=False`.
2. **Tiered readiness release when worker reports arrive (section 4.3)**:
   - **Sub-case 7A (hooks or transcript are readable)**: when the orchestrator's previous turn ended, the `Stop` hook appended `hook_stop` to `pm-turn-journal.jsonl`, and the reduced snapshot has `phase == "idle"`. After a worker reports `review`, `EndpointDriver` uses **level 2 evidence readiness**, confirms the previous turn has closed, and immediately types the batch into the terminal with an asynchronous `deliver(..., if_idle=False, timeout_s=70)` (no more waiting forever for an `hc` `idle` status word that does not exist; if someone is typing a draft, `hc send`'s own protection waits up to 60 s). If a later turn is interrupted by the user with Esc and does not trigger `Stop`, the 30-second screen + transcript + process CPU silence fallback closes the dangling turn automatically, and the next batch of reports is delivered as usual. (Also note: because of `reported: false`, calling `hc interrupt` on it sends `ctrl+c` and returns `outcome: "unknown"` or `"exited"`, and `InterruptOutcome` passes that result through truthfully.)
   - **Sub-case 7B (a black-box session with no status words and no hooks/transcript)**: uses **level 3 evidence readiness**. After sampling confirms the screen has had no scrolling output for 10 seconds in a row and the 15-second cooldown since the last typing has passed, it releases within bounds and calls `deliver(..., if_idle=False)`, which removes the "never delivered" case.
3. **Suppose the terminal really cannot receive because of a pending confirmation prompt or a hung long turn (the "N minutes to a human" walkthrough)**:
   - For example, the orchestrator is stopped at an unusual permission/login dialog (`hc send` immediately returns `error.kind == "blocked"` → `DeliverOutcome("blocked_prompt")`), or the previous turn's foreground process never exits.
   - **T = 0s**: the mailbox snapshot updates `undelivered = { count: 2, oldest_ms: ..., reason: "blocked_prompt" }`. Whether the user looks at the project UI or runs `pm.py status` / `pm.py state` over SSH, they immediately see "2 reports waiting to be delivered (terminal stopped at a confirmation prompt)".
   - **T = 15m**: the backlog reaches the threshold. The supervisor emits `alert.undelivered`, which `R-UNDELIVERED-ALERT` sends straight to `ui://<slug>` (a persistent banner + a `pm-list` badge), `hub://local` and a configured `discord://<slug>`, actively calling a human in to deal with it. It never just writes one `deliver-stall` line that nothing renders and then stays silent for 13 hours.

---

## 12. Decisions left to the user, and unverified items

### 12.1 Decisions needed (the first option of each is the recommendation)

| ID | Decision | Options (first one recommended) | Why recommended |
| --- | --- | --- | --- |
| **MR-D1** | Default place to run the merge when a remote / self-hosted worker task is approved (`pm.py approve`) | **1. (Recommended) By default a light exec helper on the orchestrator's machine does the merge and the final `verify` in the main repo, while the remote worker stays alive on standby (conflicts are sent back to the remote worker to resolve)** / 2. As long as the remote worker is alive, it merges and `git push`es the main line itself | Only the orchestrator's machine has the authoritative main workspace and a consistent gate environment, and there is no need to give semi-trusted remote/self-hosted nodes write access to push directly to the `main` branch. Conflicts can still go back seamlessly to the original worker, which can use its context to resolve them. |
| **MR-D2** | Default network protocol for self-hosted worker outbound sync (phase 6b) | **1. (Recommended) One protocol over two channels: prefer the HTTPS JSON endpoint of the local/remote dudu service (`POST /v1/worker/sync`), and also support restricted SSH standard streams that need no public port (`ssh <host> pm.py mailbox-sync --stdio`)** / 2. HTTPS only / 3. SSH only | Both channels carry exactly the same JSON request and response bodies. With a resident server, HTTPS suits container/NAT environments best. For a single person with several machines and no public domain, SSH standard streams work out of the box. |
| **MR-D3** | Whether remote `hc` terminals (`<machine>/t7`, phase 6a) start a remote observation helper process by default | **1. (Recommended) Gradual, on demand: phase 6a first works with the terminal state and screen probe bridged natively by `hc` (zero remote daemons), and only attaches a light `endpoint-watch` automatically when step-level transcripts and remote `ps` process tree diagnosis are needed** / 2. Always force a resident supervisor on the remote | `hc` (`0.1.22`) already syncs status words, `status_ms`, `turn` and the screen over SSH, which is enough for core delivery and the baseline stall guarantee. Gradual adoption keeps the deployment complexity of phase 6a as low as possible. |
| **MR-D4** | How to alert the orchestrator about stale status reports that arrive after an offline reconnect (`sender.epoch < current_epoch`) | **1. (Recommended) Archive automatically into the task log and send the orchestrator a low-priority `P4` event summary (without changing the task's current status)** / 2. Log silently without waking the orchestrator / 3. Drop it and return `rejected` | The offline worker may already have fixed and committed a hard bug. One reminder lets the orchestrator decide whether to reuse its commit directly, while never disturbing the new worker that has taken over. |

### 12.2 Unverified parts and checks before implementation

Under the hard constraints, this design did not add any remote machine to `hc`, and did not start or type into terminals on other machines. The items below were derived statically from the source and `hc schema` only, and must be tested for real before the matching phase is implemented:

| Item | Current basis | How to verify during implementation |
| --- | --- | --- |
| 1. The exact delay and behavior of the error `hc` returns for a blocked `terminal.send` at the moment SSH blips | `hc schema` says `terminal.send` errors include `unavailable`, but the time to the timeout return in a real unplugged-cable/sleep case has not been measured, nor whether bytes from the last moment before the disconnect may already have reached the remote PTY | In phase 6a, run `TransportContractTest` in an isolated test environment using local loopback SSH forwarding (killing the TCP connection on purpose), and measure the `timeout_uncertain` and `pre_turn` reconciliation paths for real. |
| 2. On Windows (NTFS), the handle-sharing behavior when one process holds a lock and appends to `mailbox.jsonl` while another read-only diagnostic process reads the tail without a lock | The repo already has the cross-platform file lock in `store.py` and experience from `windows-utf8-reexec`, but rotating the new mailbox segments (`rename`/cleaning old segments) on Windows raises `PermissionError` if a read handle is still open | When implementing `MailboxStore` in phase 3, make sure every read uses a short-lived `with open(...)` that closes right after reading, and run the `test_mailbox_properties.py` rotation unit tests on a Windows 11 VM. |
| 3. Perceived latency and transcript match rate for `agy` once it no longer gets typed into mid-turn and instead gets merged mailbox delivery at the end of the turn | The code check confirmed the `USER_INPUT` extraction logic in `events/agy_watch.py:88-98`, but the on-disk format in the `agy` transcript of several merged messages with `<hc id="env_...">` markers has not been tested | In phase 3, record single and merged delivery fixtures with `env_id` markers for Claude Code, Codex, `agy` and `pi` each in the real-terminal simulation layer (`turn_sim`). |
| 4. Round-trip time of a single `hc file read --on <machine>` over a high-latency cross-border SSH link | `hc schema` gives a per-call cap of 8 MB and a default 60 s timeout, but throughput and CPU cost at a 100 ms RTT have not been measured | Measure in phase 6a. Set the polling interval to event-triggered + idle backoff (2s → 10s) to avoid frequent empty pulls. |
