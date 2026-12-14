# Troubleshooting

Start with the built-in checks:

- In the desktop app: **Machines** → **Env** opens **Environment Setup & Dependencies**. Click **Re-check** after you change something.
- On the command line: `dudu-daemon doctor` prints the ledger, `hc`, Python and `pmlib`, gateway and push status, with hints.

## Installing and opening

**macOS says dudu "can't be opened" or "is damaged".** The macOS app is signed with an Apple Developer ID and notarized, so this usually means the download is incomplete or did not come from us. Download it again from the [download page](https://getdudu.app/download/) and [check the checksum](./install#check-the-download). See [Install](./install#macos).

**Windows shows "Windows protected your PC".** Click **More info**, then **Run anyway**.

**There is no Intel Mac build.** dudu for macOS runs on Apple Silicon only.

## Runtime

**hc Terminal Engine shows Update needed.** Your machine's `hc` speaks an older protocol than dudu needs, so terminals are unavailable. Click **Update** in Environment Setup. If that core was installed by a package manager (for example Homebrew), dudu leaves it alone; update it with that package manager.

**hc Terminal Engine shows Missing.** Click **Install** to install the core bundled with dudu. If you set `DUDU_HC_AUTO_INSTALL=0`, dudu does not install it on its own.

**Git is missing, or a diff says "git is not installed on this machine."** Install Git (Environment Setup → **Git** → **Install**) on the machine that holds the project. For a remote project, install it on the remote machine.

**`pmlib` was not found** (`dudu-daemon doctor`). The daemon needs a Python 3.9+ that can load `pmlib`. Run **Set up PM** in the desktop app, or point `DUDU_PMLIB_PATH` at a folder containing the `pmlib` package. See [Headless daemon](./daemon#requirements).

## Agents

**"agent CLI `<command>` … was not found on PATH".** Install the agent, and make sure its folder is on the `PATH` of your login shell. See [Coding agents](./agents#what-you-need).

**An agent is greyed out with "not detected locally".** dudu could not find that agent's folder (`~/.claude`, `~/.codex` or `~/.pi/agent`). Install and run the agent once.

**A banner says the PM is waiting in its terminal** (permission, folder trust, login, update, quota). Use the banner's buttons, or **Open terminal** and answer there. See [Prompts in the agent's terminal](./agents#prompts-in-the-agent-s-terminal).

## Phone and pairing

**The phone cannot reach the host.**

- Check the **Bind Address** in **Mobile Pairing & Gateway**. `127.0.0.1` only accepts connections from the same machine (or from a tunnel on it). Choose your Tailscale or LAN address, or `0.0.0.0` on a trusted network, and click **Apply**.
- Generate a new code after changing the address: the code contains the address the phone uses.
- With Tailscale, make sure both devices are connected to the same tailnet.
- `dudu-daemon status` shows whether the gateway answers (`Gateway Listener: ONLINE`).

**The code is rejected.** Codes are single-use and expire after 5 minutes; generate a new one. After 10 failed attempts within 15 minutes all pairing is locked for 15 minutes.

**The phone shows Re-auth, or the desktop shows "Unauthorized · Re-pair".** The device's token is no longer accepted, for example because it was revoked. Pair again with a new code.

## Notifications

**No push arrives.**

- Check that **Enable Mobile Push Alerts** is on and the channel's address is filled in, then click **Test Push** (or run `dudu-daemon push test`).
- dudu holds pushes while you are using the computer. Wait for the quiet period (60 seconds by default) or lock the screen, or set the quiet period to `0` to test.
- Check **Alert Triggers**: **General PM Replies** is off by default.

**No macOS notifications.** dudu notifies only when the window is not focused. Check that notifications for dudu are allowed in **System Settings → Notifications**. Desktop notifications are not implemented on Windows yet.

## Remote machines

**A machine shows Needs Login.** Run `hc machine login <name>`.

**"pmlib or pm.py not found on remote machine".** Install `pmlib` or the PM skill on that machine. See [Remote machines](./remote-machines#what-the-remote-machine-needs).

## Logs and reporting a problem

The desktop app writes a startup log:

- macOS: `~/Library/Application Support/dev.dudu.app/startup.log`
- Windows: `%LOCALAPPDATA%\dev.dudu.app\startup.log`

Report problems on [GitHub Issues](https://github.com/catundercar/dudu-app/issues). Include the dudu version, your OS and version, which client (Mac, Windows, iPhone, iPad), what you did, what you expected and what happened. Issues are public: before you post logs or screenshots, remove user names, machine names, IP addresses, file paths, tokens, pairing codes and project content you do not want to share. Report security problems privately, see [Security](./security#reporting-a-vulnerability).
