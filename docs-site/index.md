---
title: Introduction
---

# Introduction

dudu is a desktop and mobile client for coordinating coding agents on your own machine. You tell a project's coordinator what you want; it splits the work into threads, hands each thread to a coding agent (Claude Code, Codex, Antigravity and others), asks you when it needs a decision, and shows you the diffs.

dudu runs on:

- **macOS** (Apple Silicon) and **Windows** (x64): the desktop app, `dudu.app` / dudu for Windows.
- **iPhone and iPad** (and an Android build): touch clients that pair with the desktop app or with the headless daemon. See [iPhone & iPad](./mobile).
- **`dudu-daemon`**: a headless command-line daemon that serves the same remote gateway without the desktop app. See [Headless daemon](./daemon).

dudu is free and open source (MIT). It has no accounts and no server of its own: everything is read from and written to your machines. See [Privacy](./privacy).

![The dudu desktop app: a project conversation with three threads and the Threads panel](/images/mac-threads.webp)

## How it fits together

dudu does not talk to any AI model itself. It drives agent command-line tools that run in terminals on your machine:

- **herdr-core (`hc`)** keeps those terminals alive and lets dudu read and type into them. Release builds bundle a pinned Herdr Core; if your machine already has `hc`, dudu uses that one.
- **`pmlib`** (Python) keeps the task ledger and runs the coordinator's commands. Release builds bundle Python and `pmlib`.
- **The coding agents** (`claude`, `codex`, `agy`, …) are installed and signed in by you. dudu launches them in `hc` terminals. See [Coding agents](./agents).

## Concepts

### Project

A project has a name, optional workspace folders (none, one or several) and a coordinator. Create one with **New project** (sidebar `+`). Projects can live on this machine or on a [remote machine](./remote-machines).

### Coordinator (PM)

Each project has one coordinator, called the PM in the app. It is a coding agent (by default Claude, or agy, Codex, pi, Gemini, OpenCode) running in its own terminal with the PM skill. You talk to it in the project conversation: "Message the *project* coordinator…". It plans, dispatches threads, reviews their results and reports back.

### Threads

A thread is one piece of work the coordinator dispatched, usually run by its own agent (a worker). Threads are numbered (`#40`, `#41`, …) and move through states such as **Not started**, **In progress**, **Review** and **Needs you**. Each thread has **Conversation**, **Log** and **Changes** tabs; Changes shows the thread's diff.

### Question cards

When the coordinator or an agent asks you something, dudu shows it as a question card: lettered options, an optional **Recommended** option, and **Answer in your own words…**. dudu delivers your answer to the agent that asked, so you do not have to switch to its terminal. Unanswered questions are what dudu calls "waiting on you": they show in the bell in the project header, in the **Waiting on you** group of the Threads panel, in the tray menu, and (on macOS) as notifications.

![A question card from thread #41 with a recommended option](/images/mac-question-card.webp)

### Temp sessions

**Temp Sessions** are lightweight agent sessions that create no task or branch: ask a question, inspect a machine, or explore a project. You can later **Promote to Project…**, **Send summary to PM** or **Save to Library**.

### The ledger (`~/.dudu`)

The ledger is the folder where projects, threads, conversations and memory are stored. dudu picks it in this order:

1. `$PM_HOME`, if set;
2. `~/.claude/pm`, if that folder exists (and is not just a link to `~/.dudu`);
3. `~/.dudu`.

Herdr Desktop uses the same ledger and the same `hc` core, so both apps see the same projects. The remote gateway keeps its own state elsewhere (`~/.local/share/dudu/gateway/`), never inside the ledger. See [Configuration & environment](./configuration).

## Next steps

- [Install dudu](./install)
- [Quick start](./quick-start): your first project and first request
- [Pair an iPhone or iPad](./mobile)
