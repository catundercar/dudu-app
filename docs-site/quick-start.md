# Quick start

This walks you from a fresh install to your first request. It assumes you have [installed dudu](./install) and at least one [coding agent](./agents).

## First-run setup

The first time dudu opens with no projects, it walks you through setup in four steps. Each step can be skipped, and **Skip setup** (top right) leaves it altogether. dudu remembers that you finished or skipped it and does not open it again. If you already have projects, it never opens by itself.

1. **Welcome**: what dudu does. Click **Get started**.
2. **Coding agents**: one card each for Claude Code, Codex and Antigravity. A card shows **Ready** when the agent's command is on your `PATH` and you are signed in, **Installed · signed out** when it is installed but you are not signed in, and **Not installed** otherwise, with the command to install or sign in and a **Re-check** button. Ready agents still need the dudu skill: install it per card with **Install skill**, for every ready agent at once with **Install for all**, or click **Install skills & continue** to install them and move on. The **Runtime** row below the cards lists Python, `pmlib`, Git and the terminal engine, with a fix button for anything missing.
3. **First project**:
   - **Import from your coding agents** lists the projects your ready agents used recently, newest first, with the agents that used each one, its branch and when it was last active. dudu reads only those agents' own project records (it does not scan your disk), and leaves out temporary folders, Git worktrees and projects you already have. Tick the ones to import.
   - **Choose a folder…** adds one folder. An empty folder is turned into a Git repository.
   - **Skip — open an empty workbench**: add projects later with **+** next to **Projects**.
4. **Phone setup**, in four tabs:
   - **Install app**: a QR code for the iPhone/iPad TestFlight beta or the Android download.
   - **Network**: your phone can only reach dudu if the gateway listens beyond this computer. If it listens only on `127.0.0.1`, a warning shows; pick **Same Wi-Fi (LAN)** or **Tailscale** to switch it in one click.
   - **Scan to pair**: **Generate pairing code** shows a QR code and an 8-digit code, valid for 5 minutes. Pairing is greyed out while the gateway listens only on `127.0.0.1`. The step completes as soon as your phone pairs.
   - **Alerts**: turn on push alerts, pick Bark, ntfy or a webhook, choose which events alert you, and **Send test alert**. See [Notifications](./notifications).

   **Set up later** finishes without a phone.

The last screen sums up what is ready; click **Open the workbench**.

To go through it again, open the **iOS** pill at the bottom of the sidebar → **Preferences** → **Quick setup**. It opens beside a live preview of your workbench and starts at **Coding agents**.

## Environment Setup

When first-run setup does not open (you already have projects, or you finished or skipped it) and something in dudu's runtime is missing, the **Environment Setup & Dependencies** dialog opens on its own. It has three rows:

| Row | What it checks | If it is missing |
| --- | --- | --- |
| **Python 3.9+ & pmlib** | A Python 3.9 or later that can load `pmlib` | **Install** downloads a standalone Python 3.12 (macOS & Linux: python-build-standalone from GitHub; Windows: the python.org embeddable zip) |
| **Git** | `git` on your machine. Needed for project folders and the diff views | **Install** runs `xcode-select --install` on macOS; on Windows it tries `winget install Git.Git`, then falls back to MinGit from GitHub |
| **hc Terminal Engine** | Herdr Core (`hc`), which runs agent terminals | **Install** installs the core bundled with dudu, or **Update** when your core is too old |

Release builds bundle Python, `pmlib` and Herdr Core, so these rows usually show **Bundled** or **Ready**. Click **Re-check** after installing something yourself, and **Done** to close. Once closed, the dialog does not open on its own again; reopen it from **Machines** (bottom of the sidebar) → **Env**.

On Windows, when the terminal engine is not ready, the dialog also offers **Connect Windows to Mac / Linux Host (Recommended)**: instead of running agents on Windows, you can [pair this computer with another dudu host](./mobile#another-computer-as-a-client).

## Set up PM

The coordinator is a coding agent that runs with the **PM skill**. dudu installs that skill for you:

1. Click the setup pill at the bottom right of the sidebar (it reads **Set up** until the skill is installed), or open the **Projects** board.
2. On the **Set up PM** card, check which agents dudu found (Claude Code, Codex, pi). An agent shows **detected** when its folder (`~/.claude`, `~/.codex`, `~/.pi/agent`) exists.
3. Click **Set up PM**. dudu copies the PM skill into those agents' skill folders and adds their hooks.

The pill then reads **Ready**. When a newer skill ships with dudu, it reads **Update** and the board offers **Update Skill & Hooks**.

## Create a project

1. Click **+** next to **Projects** in the sidebar (**New project**).
2. Fill in the dialog:
   - **Project name**: required, up to 80 characters. Adding a folder fills it in from the folder name.
   - **Workspace folders** (optional): one or more folders the project works in. Use **Browse…** or type a path and click **Add**. A project with no folder is fine.
   - **Coordinator agent**: which agent runs the coordinator (Claude, agy, Codex, pi, Gemini or OpenCode).
   - **Model (optional)**: pick a preset or type a model ID; leave it blank for the agent's default.
   - **Target machine**: only shown if you have [remote machines](./remote-machines).
3. Click **Create** (<kbd>⌘</kbd> <kbd>↵</kbd>).

dudu starts the coordinator in the background (through herdr-core) and opens the project conversation.

## Send your first request

Type in the composer at the bottom ("Message the *project* coordinator…") and press <kbd>Enter</kbd>. <kbd>Shift</kbd> + <kbd>Enter</kbd> adds a new line.

The buttons under the composer:

- **Attach** (paperclip): attach files. You can also drop files on the composer or paste a screenshot.
- **@**: mention a repository file, a Library document or a memory.
- **#**: reference a thread by number or title.
- **/**: slash commands (`/advisor`, `/advise <question>`).

Your message shows its delivery state (**Sending…**, **Queued**, **Delivered**, **Read**). While the coordinator is working, a stop button lets you **Stop current turn**.

## Follow the work

- The coordinator replies in the conversation and dispatches **threads**. Each thread appears as a row under its message and in the **Threads** panel on the right (toggle it with <kbd>⌘</kbd> <kbd>\\</kbd>).
- When something needs you, a **question card** appears. Click an option, or **Answer in your own words…**. The bell in the project header steps through everything waiting for you.
- Open a thread to see its **Conversation**, **Log** and **Changes**. Changes is the thread's diff.
- If the coordinator's terminal stops on an interactive prompt (a permission check, folder trust, login, an update notice), a banner explains what it is waiting for and offers buttons such as **Confirm / Allow**, **Cancel (Esc)** or **Open terminal**.

Next: learn the rest of [the desktop app](./desktop), or [pair your phone](./mobile).
