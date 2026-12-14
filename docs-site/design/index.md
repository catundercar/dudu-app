# Design notes

These are the design notes and research reports behind dudu's core features. The originals live in the [catundercar/dudu](https://github.com/catundercar/dudu/tree/main/docs) repository. They record the plan, the trade-offs and the acceptance checks at the time they were written, for anyone who wants to know why dudu works the way it does or wants to contribute. Each one is marked with its status today; details may differ from how dudu works now, so for how to use dudu, follow the other pages.

Most were written in Chinese; the pages marked as translations are English translations.

## Design notes

### [The orchestrator's conversation: tool permissions and async dispatch (with a survey of orchestration research)](./orchestrator) (translation)

**Implemented.** What the orchestrator may do itself in the main conversation, what it hands to workers, and how dispatched work reports back, pauses and resumes. Section 3 surveys multi-agent orchestration papers and frameworks (LLMCompiler, ReWOO, MetaGPT, AutoGen / Magentic-One, LangGraph and others) for how they keep a coordinator from doing the work itself.

### [Reliable message delivery and turn state](./delivery-reliability) (translation)

**Implemented; parts later replaced by the next note.** Why an orchestrator could look stuck and messages and state could drift apart, and the first fix, built on the ledger as the single source of truth.

### [Fixing the orchestrator getting stuck, at the root](./stuck-root-fix) (translation)

**Implemented (workers on other machines are experimental).** Starting from evidence of real stalls, a rework of turn state: a turn reducer and supervisor, occupation rules, recovery ladders, and the same treatment for workers.

### [Message scheduling, routing and transport across machines](./message-routing) (translation)

**Implemented (workers on other machines are experimental).** How every message to the orchestrator or a worker goes into a mailbox, how it is routed and who types it into the terminal, and the transports for workers on other machines or self-hosted nodes.

### [An always-on orchestrator](./always-on) (translation)

**Implemented.** Checks dudu against Anthropic's "Building always-on agents" and lets the orchestrator stay on duty for days: timers, an outbox, deferred approvals, and sleeping when idle until an event wakes it.

### [Model selection and multi-model composition at dispatch](./model-selection)

**Implemented.** The light / standard / hard / deep profiles, review by a different model, and escalation after a failed review.

### [Cross-model advisor: configuration, consultation and session reuse](./advisor) (translation)

**Implemented.** When a worker or the orchestrator is stuck, it asks a read-only helper on another model for advice and reuses that helper's session.

### [Background memory consolidation](./memory-consolidation) (translation)

**Implemented (automatic runs off by default).** How project memory is merged, de-duplicated and pruned after it is written, and the safety checks around each step.

### [Repository design docs in the Library](./library-repo-docs) (translation)

**Implemented.** How the project Library shows the design docs from code repositories next to the project's own documents, and how a draft that has been finalized is marked.

### [Temp sessions: agents without a workspace](./temp-sessions) (translation)

**Implemented.** Open an agent and talk to it without creating a project or choosing a folder; its terminal closes after 12 idle hours, and it can be promoted to a project later.

### [Viewing a task's changes across repositories](./multi-repo-diff) (translation)

**Implemented (except collection from other nodes).** How a task that touches several repositories records them, shows committed and uncommitted changes by layer, and serves them to desktop and phone.

### [Projects on remote machines, with several folders](./remote-projects) (translation)

**Implemented.** Creating a project on a remote machine, and linking a project to zero, one or several equal folders.

### [Token analytics on the Board](./token-analytics)

**Implemented.** Reads Claude Code, Codex, agy and pi transcripts incrementally and shows token use, cache hits and estimated cost on the Board.

## Research reports

### [Orchestrator sessions: rotation or context compaction](./rotation-vs-compaction)

**Implemented.** When the orchestrator's context fills up, hand over to a fresh session or use the agent's own context compaction; the answer was guided compaction.

### [Thread workers and helpers: how they show and how long they live](./threads-and-helpers)

**Implemented.** How thread workers, which return commits, and temporary helpers, which return written findings, are shown, who they belong to and when they end, and how that survives an orchestrator rotation.

### [Getting worker reports to the orchestrator: push or wait](./deliver-vs-wait)

**Implemented in the desktop app.** Whether the orchestrator waits for a worker's report or dudu delivers it when the orchestrator is idle; the desktop app delivers.

### [Designing the project Library and Memory](./library-memory)

**Implemented.** Drawing on Cursor Projects and Claude Projects: what goes into the Library and what does not, and why memories get their own page and how they are grouped.
