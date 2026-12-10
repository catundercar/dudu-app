# Coding agents

dudu does not call any AI model itself and needs no API key. The work is done by coding-agent command-line tools that you install and sign in to. dudu starts them in Herdr Core terminals and reads and types into those terminals for you.

## Supported agents

| Agent | Command dudu runs | Model presets in dudu |
| --- | --- | --- |
| **Claude** (Claude Code) | `claude` | Default (Opus), Opus, Sonnet, Haiku |
| **agy** (Antigravity) | `agy` | Host default |
| **Codex** | `codex` | Default, gpt-5, gpt-5-codex, o3 |
| **pi** | `pi` | Default, opus, sonnet, gpt-5 |
| **Gemini** | `gemini` | Default, 2.5 Pro, 2.5 Flash |
| **OpenCode** | `opencode` | Default, opus, sonnet, gpt-5 |

You can always type another model ID instead of a preset. Any of these can be the project's coordinator; worker threads use whatever agent the coordinator dispatches them to.

## What you need

1. **Install the agent's command-line tool** so that its command (`claude`, `codex`, `agy`, …) is on the `PATH` of the machine that runs it. On macOS dudu reads `PATH` from your login shell, and also looks in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and `~/.cargo/bin`.
2. **Sign in** by running the agent once in a terminal and completing its own login. dudu has no login of its own. If an agent's session needs to log in again later, dudu shows "PM needs login or authentication in its terminal"; click **Open terminal** and sign in there.
3. **Set up PM** in dudu (see [Quick start](./quick-start#set-up-pm)). This copies the PM skill into the skill folders of Claude Code, Codex and pi, and adds their hooks (Claude Code: `settings.json`; Codex: `hooks.json`).

If an agent is missing, starting a temp session with it fails with "agent CLI `<command>` for kind `<kind>` was not found on PATH".

In the **New project** dialog an agent is greyed out with "not detected locally" when dudu cannot find its configuration folder. This check covers Claude Code (`~/.claude`, or `CLAUDE_HOME`), Codex (`~/.codex`, or `CODEX_HOME`) and pi (`~/.pi/agent`, or `PI_CODING_AGENT_DIR`).

Agents run under your own accounts. What they send to their providers is governed by those providers' terms, not by dudu.

## Choosing agents and models

- **Coordinator**: pick the **Coordinator agent** and **Model (optional)** when you create a project. Change it later from the project menu → **Switch PM model / agent** → **Hand over and switch**. The current turn is interrupted.
- **Workers**: the coordinator chooses the agent and profile for each thread. dudu shows the choice on the thread ("Profile: …").
- **Temp sessions**: pick an engine preset (**Auto** uses the host's default).
- **Advisor**: an optional cross-model, read-only advisor (see [The desktop app](./desktop#advisor)).

## Prompts in the agent's terminal

Agents sometimes stop on an interactive screen. dudu reads the coordinator's terminal every few seconds and tells you what it is waiting on:

| Banner | Meaning |
| --- | --- |
| PM is waiting on a terminal question dialog | The agent asked a question (see below) |
| PM is waiting for a permission confirmation in its terminal | A tool permission prompt |
| PM is waiting on a folder trust dialog in its terminal | The agent asks whether to trust the folder |
| PM is waiting on a CLI update prompt in its terminal | An update notice |
| PM is waiting on a hook or MCP approval dialog in its terminal | A hook or MCP server approval |
| PM needs login or authentication in its terminal | Sign in again |
| PM hit a rate limit or quota prompt in its terminal | Rate limit or quota |
| PM API request failed or was interrupted | The agent's API request failed |
| PM terminal has an unsent draft — clear or send it there | Text is sitting unsent in the terminal |

The banner offers the matching buttons: **Confirm / Allow**, **Cancel (Esc)**, **Skip update**, **Interrupt step** and **Open terminal**.

### Question cards

When an agent asks a multiple-choice question with its own question tool (Claude Code `AskUserQuestion`, Codex `request_user_input`, agy and pi `ask_question`), dudu turns the question into a [question card](./index.md#question-cards). Your choice is typed into the agent's terminal, and dudu checks the screen before it commits. Trust, permission, MCP and hook dialogs are never answered as questions; they use the banner buttons above.

### Approvals

Some actions go through the ledger's approval system instead (labelled **Action Approval**, **High-Risk Approval** or **Critical Approval**). You **Approve** or **Deny** them; a critical approval asks you to type a confirmation code. Approvals that grant access to secrets can be approved only on the desktop or in a local terminal; on a phone you can still deny them.
