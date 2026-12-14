---
title: "Cross-model advisor: configuration, consultation and session reuse"
editLink: false
---

# Cross-model Advisor: configuration, consultation and session reuse

::: info Design note (translation)
This is an English translation of a design note from the dudu repository; the Chinese original is on [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/cross-model-advisor.md). Status today: **Implemented**. It records the plan and trade-offs at the time it was written, so parts may differ from how dudu works today. For how to use dudu, follow the other pages. "PM" in the text means the orchestrator.
:::

| No. | Date | Changed by | Change | Version |
| --- | --- | --- | --- | --- |
| 1 | 2026-12-01 | TBD | Organized the CLI, the project input box, config precedence and the consultation lifecycle | 1.0 |

> **Status: Implemented.** `pm.py advise` and `advise config`, session reuse and budgets, and `/advisor` and `/advise` in the project input box are available in the Herdr mod and in dudu-app.

## 1. Who starts a consultation

A task thread or a project PM that needs a second opinion can hand a specific question and a limited amount of code context to a read-only helper. The caller waits for that turn's advice and stays responsible for edits, commits and any follow-up execution. The advisor profile is chosen by configuration and can use a different engine from the caller. When you pick a cross-model combination, check the engine and model the profile actually resolves to.

```mermaid
flowchart TD
    UI["Project input box"] -->|/advisor| Settings["Advisor settings panel"]
    Settings --> Config["advise config"]
    UI -->|/advise plus a question| Chat["Project PM message entry"]
    Chat --> PM["PM seat"]
    PM --> Ask["pm.py advise"]
    Worker["Task thread"] --> Ask
    Config --> Store["Global config and project registry"]
    Store --> Ask
    Ask --> Advisor["Advisor · owner lock, budget and turns"]
    Advisor --> Seat["Read-only advisor helper"]
    Seat -->|This turn's advice| Advisor
```

| Concept | Object | Purpose |
| --- | --- | --- |
| Owner | task or project PM | Owns the helper, the consultation count and the result |
| Consultation profile | profile → WorkerSpec | Decides the engine, model and effort used to start the helper |
| Turn | The Nth consultation of the same owner | Tells follow-ups, stale results and the current reply apart |

## 2. Reading and writing config

`pm.py advise config --show --json` reads the global settings. Add `--project project-a` to read that project's overrides and final values; you can also use `--pm` to name the PM. The returned `global`, `project`, `effective` and `available_profiles` let a client tell inheritance, explicit off and a selected profile apart. The examples below set and restore values; the profile must be in the currently available list.

```bash
pm.py advise config --profile standard --max-calls 3
pm.py advise config --project project-a --max-calls 4
pm.py advise config --project project-a --show --json
pm.py advise config --project project-a --profile off
pm.py advise config --project project-a --clear
```

| Input | Config and read-back |
| --- | --- |
| Global profile only | Writes `advisor.profile` in `config.json`; the old `advisor_profile` is kept as a compatibility read path. With no profile configured, a consultation must choose one explicitly |
| Project call count only | Writes `advisor.max_calls` in the project registry; the profile is still inherited from global. The call count defaults to 2, and the CLI requires a positive integer |
| Project off / clear | `--profile off` explicitly sets the project profile to empty; `--clear` deletes the project override so it inherits global again. Clearing global removes the global advisor config and the old profile key |
| Single-use choice | The consultation's `--profile` takes precedence over the project profile and the global profile; it does not change persistent config. `--force` on the config command allows saving an unknown profile, but it must still resolve when actually used |
| Historical data | Advisor usage records that were mixed into old project registries are told apart by the config code and kept in `advisor_usage` when project config is updated. The UI accepts a count from 1 to 20; when only the profile changes, an existing larger positive integer is kept |

```mermaid
sequenceDiagram
    participant U as User
    participant UI as Settings panel
    participant C as advise config
    participant S as Config and project registry
    U->>UI: Open /advisor, choose a scope
    UI->>C: show
    C->>S: Read global and project overrides
    C-->>UI: global, project, effective, available_profiles
    U->>UI: Choose a profile, a count or inherit
    UI->>C: Set the given fields or clear
    C->>S: Validate the profile and count, then update the chosen scope
    C-->>UI: Return the config view after the write
```

## 3. Synchronous consultation and budget

```bash
pm.py advise --ask "这两种存储方案的恢复行为有什么差异？" --diff --json
pm.py advise --from-file question.md --files README.md --timeout 300
pm.py advise --pm --ask "如何验证这个设计的兼容性？"
```

At least one of `--ask` and `--from-file` must give a non-empty question. If both are given, the file is read first and the question is appended. `--diff` and `--files` attach a length-limited diff and file contents. A task uses its own worktree as the working directory by default; `--cwd` overrides it. The CLI waits 300 seconds by default; an explicit timeout must be positive. Before attaching files, check that they are suitable to hand to the chosen model.

```mermaid
sequenceDiagram
    participant O as Task or PM
    participant A as Advisor
    participant L as Owner record
    participant H as Advisor helper
    O->>A: Question, context and target owner
    A->>L: Resolve identity and profile, take the owner lock
    A->>L: Check the budget, clear the previous turn's result
    alt A usable advisor exists
        A->>H: Deliver the follow-up
    else First consultation or the old terminal exited
        A->>H: Start a read-only seat and deliver the first question
    end
    A->>L: Once the question is delivered, record this turn's count
    H-->>A: This turn's advice
    A-->>O: Advice, profile, calls used and reuse flag
```

Each owner's file lock serializes consultations on the same seat. Task budgets and PM usage records are kept separate. Once the limit is reached, ordinary consultations are rejected; going over budget needs explicit authorization through the consultation command's `--force`. A helper cannot start a nested consultation itself. After a question has been delivered, a wait timeout can still use up a call. What gets reused is the owner's seat that is still alive; you cannot infer from the profile name in the current command that a live seat has switched models.

`--json` outputs `advice`, `calls_used`, `max_calls`, `helper`, `profile`, `terminal`, `reused`. Session reuse can keep context; whether the cache hits is up to the engine. A timeout, a missing target, an unconfigured profile or an exhausted budget should each show the caller a specific reason.

## 4. Two slash commands in the project input box

`/advisor` opens the settings. The shared `buildAdviseConfigArgv` builds the CLI arguments, and project inheritance maps to `--clear`. For a remote project, the host picks the target machine and passes the project identifier on that machine to the CLI. `/advise <question>` sends a consultation request through the project message entry. When the input box shows "sent", the advisor may not have started yet; the actual advice appears in the PM's later reply. If there is only the command and no question, the input box is kept so the user can complete it.

```mermaid
sequenceDiagram
    participant U as User
    participant I as Project input box
    participant P as PM
    participant A as Advisor
    U->>I: /advise plus a question
    I->>I: Validate the question and build a project message
    I->>P: Send the consultation instruction and question
    I-->>U: Message delivery feedback
    P->>A: pm.py advise --pm --ask
    A-->>P: Return the advice or the failure reason
    P-->>U: Reply in the project conversation
```

## 5. Source and verification

| Checkpoint | Source entry | Behavior to re-check |
| --- | --- | --- |
| CLI arguments and result | [Command registration](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/commands/helpers.py) | The options of `advise --help` and `advise config --help` belong to different commands |
| Config precedence | [Config resolution and update](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/helpers/config.py) | Project overrides only the count, project off, inheriting again after clear, unknown profile rejected |
| Owner and turn | [Advisor service](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/helpers/advisor.py), [advisor test cases](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/tests/test_advisor.py) | First question creates a seat, follow-up on the same seat, rebuild after the terminal exits, budget and result ownership |
| Menu and message | [Slash commands](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/shared/domain/slash.js), [config argument builder](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/shared/domain/advisor.js), [project input entry](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-project/main.js) | First-line indentation, empty question, explicit off and sending a consultation request |
