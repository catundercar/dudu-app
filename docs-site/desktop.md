# The desktop app

A tour of the desktop app on macOS and Windows. Labels are given as they appear in English; the app is also available in Chinese (see [Language, theme, and zoom](#language-theme-and-zoom)).

## Sidebar

- **Projects** opens the board; **+** creates a project. Below it, projects are grouped by status (**Needs attention**, **Online**, **Offline**) by default, with a **Wait** pill on projects that have something waiting for you. When remote machines are configured, use the switch in the **PM** header to group projects by machine (**Local** and each remote machine, collapsible).
- **Temp Sessions** (<kbd>⌘</kbd> <kbd>⇧</kbd> <kbd>N</kbd>) opens [temp sessions](#temp-sessions).
- **Agents** lists the coordinator and worker terminals with their state.
- At the bottom: **Cost & Token Usage**, **Machines** (see [Remote machines](./remote-machines)) and **Daemon** (the [remote gateway](./mobile)).
- The footer has the theme, the `中文 | EN` language switch, the **iOS** pill (gateway and pairing settings) and the PM setup pill.

<kbd>⌘</kbd> <kbd>B</kbd> hides or shows the sidebar.

## Project conversation

The middle of the window is the conversation with the project's coordinator.

- **Quote**: select text in a message and click **Quote**, or right-click a message for **Quote and comment**, **Quote message**, **Copy message Markdown** and **Open linked thread**. Up to 8 quotes can be attached to one reply.
- **Attachments**: attach, drop or paste files and screenshots (up to 25 MiB each).
- **Mentions**: <kbd>@</kbd> for files, documents and memory; <kbd>#</kbd> for threads.
- **Slash commands**: `/advisor` opens the [Advisor](#advisor) settings; `/advise <question>` asks the advisor a question. Slash commands work only in the project coordinator's composer.
- The **bell** in the header steps through items waiting for you.

## Threads panel

The **Threads** panel on the right groups the project's threads: **Waiting on you**, **Working**, **Paused**, **Not started**, then **Helpers**, **Temp Sessions**, **Finished** and **Archived**. Filter by title, `#number` or branch.

Open a thread to see:

- **Conversation**: the thread's messages. The composer here ("Message only this thread…") talks to that thread's agent only.
- **Log**: the thread's steps.
- **Changes**: the thread's diff. Diffs need Git on the machine that holds the project.

## Workbench tools

The right side can also hold tool tabs:

| Tool | Shortcut (macOS / Windows) | |
| --- | --- | --- |
| Files | <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>F</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> | Browse the project's files |
| Browser | <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>B</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd> | An embedded browser tab (macOS only) |
| Side chat | <kbd>⌘</kbd> <kbd>;</kbd> / <kbd>Ctrl</kbd>+<kbd>;</kbd> | A side conversation |
| Terminal | <kbd>⌘</kbd> <kbd>J</kbd> / <kbd>Ctrl</kbd>+<kbd>J</kbd> | A project shell, separate from the PM and worker sessions |

<kbd>⌘</kbd> <kbd>\\</kbd> shows or hides the right panel; <kbd>⌘</kbd> <kbd>⇧</kbd> <kbd>[</kbd> and <kbd>]</kbd> switch between its tabs.

**Library** (project documents, repository docs, research reports, instructions) and **Memory** (project memory, personal memory, candidates) are hidden by default. Turn them on in the **iOS** pill → **Preferences** → **Show Library / Memory in right sidebar**.

## Board

**Projects** opens the board with two views: **Flow** and **Status Board** (columns **Proposed**, **In Progress**, **In Review**, **Blocked**, **Paused**, **Done**). Filter by project, host, status, agent and time.

## Search

<kbd>⌘</kbd> <kbd>K</kbd> (in a project or temp session) searches threads, `#numbers`, messages, decisions and the Library. <kbd>↑</kbd> <kbd>↓</kbd> to move, <kbd>↵</kbd> to open, <kbd>Tab</kbd> to change the filter, <kbd>Esc</kbd> to go back.

## Temp sessions

A temp session is a lightweight agent session that creates no task or branch: ask a question, inspect a machine, or explore a project (linking a project is optional). Pick a machine and an engine preset (**Auto**, agy, Claude, Codex or pi presets) and start typing. From a temp session you can:

- **Promote to Project…**
- **Send summary to PM**
- **Save to Library**

## Coordinator controls

Click the project name in the header to open its menu:

- **PM Session** shows the coordinator's state. **Start PM** starts it when it is offline. **Rotate** hands over to a fresh PM session to free up context.
- **Switch PM model / agent**: choose another agent or model and click **Hand over and switch**.
- **Advisor**: see below.

### Advisor

The advisor is a cross-model, read-only advisor for architecture, security and root-cause trade-offs. Set it for **This project** or **Global**: choose an **Advisor model** (or turn it off) and **Max calls / task** (default 2, 1–20). Ask it something with `/advise <question>` in the project composer.

## Tray and notifications

dudu adds a tray (menu bar) icon. Its menu shows the gateway status, the number of connected clients, the threads waiting for you (click one to jump to it), and items to open the window, open the gateway settings, copy the gateway address, refresh, and quit. The tray menu is currently in Chinese only.

On macOS, when the dudu window is not focused, dudu shows a system notification for a new question waiting for you ("*project* · Waiting for you") and for a new PM reply ("*project* · PM"), on this computer or a remote machine. Replies that were already there when dudu started do not notify. Clicking a notification opens the project or thread. A project with an unread PM reply keeps its dot until you look at it with the dudu window focused; a window that is only visible behind another app does not count. macOS asks for permission the first time. Desktop notifications are not implemented on Windows yet. To get alerts on your phone instead, see [Notifications](./notifications).

## Language, theme, and zoom

- **Language**: the `中文 | EN` switch in the sidebar footer. dudu remembers your choice.
- **Theme**: the theme pill in the sidebar footer: **Graphite** (default), **Ink**, **Moss** or **Paper**.
- **Interface Zoom**: adjust desktop interface zoom (50%–200%, 10% steps) in **Preferences** → **Interface Zoom**, from the macOS **View** menu (**Zoom In**, **Zoom Out**, **Actual Size**), or with <kbd>⌘</kbd> <kbd>=</kbd> / <kbd>⌘</kbd> <kbd>+</kbd>, <kbd>⌘</kbd> <kbd>-</kbd>, and <kbd>⌘</kbd> <kbd>0</kbd>. dudu remembers your zoom level on launch.

## Keyboard shortcuts

On Windows use <kbd>Ctrl</kbd> where macOS uses <kbd>⌘</kbd>.

| Shortcut | Action |
| --- | --- |
| <kbd>⌘</kbd> <kbd>=</kbd> / <kbd>⌘</kbd> <kbd>+</kbd> | Zoom in (+10%, up to 200%) |
| <kbd>⌘</kbd> <kbd>-</kbd> | Zoom out (-10%, down to 50%) |
| <kbd>⌘</kbd> <kbd>0</kbd> | Reset zoom (100%) |
| <kbd>⌘</kbd> <kbd>K</kbd> | Search the current project |
| <kbd>⌘</kbd> <kbd>⇧</kbd> <kbd>N</kbd> | New temp session |
| <kbd>⌘</kbd> <kbd>B</kbd> | Toggle the sidebar |
| <kbd>⌘</kbd> <kbd>\\</kbd> | Toggle the right panel |
| <kbd>⌘</kbd> <kbd>⇧</kbd> <kbd>[</kbd> / <kbd>]</kbd> | Previous / next right-panel tab |
| <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>F</kbd>, <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>B</kbd>, <kbd>⌘</kbd> <kbd>;</kbd>, <kbd>⌘</kbd> <kbd>J</kbd> | Files, Browser, Side chat, Terminal |
| <kbd>⌘</kbd> <kbd>↵</kbd> | Create, in the New project dialog |
| <kbd>Enter</kbd> / <kbd>Shift</kbd> + <kbd>Enter</kbd> | Send / new line in the composer |
