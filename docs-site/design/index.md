# Design notes

These are the design notes behind dudu's core features. The originals live in the [catundercar/dudu](https://github.com/catundercar/dudu/tree/main/docs/design) repository. A design note records the plan, the trade-offs and the acceptance checks at the time it was written, for anyone who wants to know why dudu works the way it does or wants to contribute. Parts may differ from how dudu works today; for how to use dudu, follow the other pages.

Most notes were written in Chinese; the pages marked as translations are English translations.

## [The orchestrator's conversation: tool permissions and async dispatch](./orchestrator) (translation)

What the orchestrator may do itself in the main conversation, what it hands to workers, and how dispatched work reports back, pauses and resumes.

## [Model selection and multi-model composition at dispatch](./model-selection)

The light / standard / hard / deep profiles, review by a different model, and escalation after a failed review.

## [Cross-model advisor: configuration, consultation and session reuse](./advisor) (translation)

When a worker or the orchestrator is stuck, it asks a read-only helper on another model for advice and reuses that helper's session.

## [Background memory consolidation](./memory-consolidation) (translation)

How project memory is merged, de-duplicated and pruned after it is written, and the safety checks around each step. Design final, not implemented yet.

## [Reliable message delivery and turn state](./delivery-reliability) (translation)

Why an orchestrator could look stuck and messages and state could drift apart, and the fix built on the ledger as the single source of truth. Implemented.

## [An always-on orchestrator](./always-on) (translation)

Checks dudu against Anthropic's "Building always-on agents" and proposes how the orchestrator can stay on duty for days: timers, an outbox, deferred approvals, and sleeping when idle until an event wakes it. A five-step plan.

## [Viewing a task's changes across repositories](./multi-repo-diff) (translation)

How a task that touches several repositories records them, shows committed and uncommitted changes by layer, and serves them to desktop and phone.

## [Projects on remote machines, with several folders](./remote-projects) (translation)

Creating a project on a remote machine, and linking a project to zero, one or several equal folders.
