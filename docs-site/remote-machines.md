# Remote machines (SSH)

dudu can run projects and agents on other computers you reach over SSH, for example a Linux build box or a second Mac, and show them next to your local projects. This works through Herdr Core's machines: dudu does not open SSH connections itself, it asks `hc` for the machines you added and runs commands there through `hc`.

## Add a machine

Open **Machines** at the bottom of the sidebar and click **Add remote machine**:

- **Target**: how ssh reaches it: a Host from `~/.ssh/config` (`build-box`), `user@address`, or `user@address:2222`. ssh must log in without a password prompt (keys or an agent).
- **Name** (optional): what dudu and `hc` call it. It defaults to the host.
- **Install hc there automatically** (on by default): copies this computer's `hc` there when it has none or an older one.
- **Temporary machine**: a short-lived sandbox for a task.
- **Advanced**: **Reach it with a command (`--via`)** instead of ssh (it needs a name), and the **hc session** to use there (`--session`).

The dialog runs `hc machine add` for you and shows the machine as soon as it is added. If `hc` cannot reach it, the error and `hc`'s hint appear under the form.

The same in a terminal:

```sh
hc machine add build-box --install       # a Host from ~/.ssh/config
hc machine add you@100.x.y.z --install   # user@address
hc machine add you@100.x.y.z:2222        # with a port
hc machine ls                            # list them
```

## What the remote machine needs

- **A POSIX shell** (macOS or Linux). dudu runs its commands there with `sh`.
- **`pmlib`**, found as `~/.local/share/dudu/venv/bin/python3`, as `python3 -m pmlib`, or as the PM skill under `~/.claude`, `~/.codex` or `~/.pi/agent` (installed by **Set up PM** or by the `pmlib` installer). Without it dudu reports "pmlib or pm.py not found on remote machine".
- **The coding agents** you want to run there, installed and signed in on that machine.
- **Git**, for diffs.

## Machines in the app

**Machines** at the bottom of the sidebar opens **Machines & Remote Nodes**. It shows the local host and each remote machine with its state:

| State | Meaning |
| --- | --- |
| **Connected** | Reachable; its projects and terminals are shown |
| **Connecting…** | `hc` is connecting |
| **Needs login** | It wants a password or code: use **Log in in terminal** |
| **Unreachable** | `hc` cannot reach it; the reason is shown |

Each machine has these actions:

- **Test** (**Reconnect** when it is not connected): runs a short command there through `hc` and shows the round trip in milliseconds, its Git version, and whether dudu's `pmlib` is there. A test that works also makes dudu poll it again at once.
- **Log in in terminal**: shown when the machine needs a login. It opens your terminal app running `hc machine login <name>`; finish there, then **Test**.
- **Update hc**: copies this computer's `hc` there (`hc machine update`).
- **Rename**: edit the name in place; Enter saves, Esc cancels (`hc machine rename`).
- **Remove**: asks first, then runs `hc machine rm`. dudu stops showing its projects and terminals; they keep running on that machine.

After any change dudu refreshes the machine list, remote projects and terminals right away. **Sync Now** refreshes every machine. **Env** opens the local [Environment Setup](./quick-start#environment-setup).

On a paired phone or browser, the dialog offers only **Test**: adding, renaming, updating and removing machines is for the computer that runs them, and its gateway refuses those requests from paired devices.

## Working on a remote machine

- **New project**: when you have machines, the dialog shows **Target machine**. Pick one, then add folders on that machine with its directory browser.
- **Names and grouping**: remote items carry the machine name, for example `build-box/t7` for a terminal or `build-box/<project>` for a project. You can switch the project list between **Status** and **Machine** grouping (persisted locally) in both the desktop sidebar and mobile home view, and board/inbox filters also have **Host** / **Remote** options.
- **What works remotely**: the coordinator and its threads, the project state, diffs (**Changes**), logs, reading files, and attachments (files you attach are sent to the remote terminal with `hc put`).
- **Temp sessions** can run on a remote machine: choose it in the machine picker.
- **On the phone**: remote projects show in the inbox (the **Remote** filter).

If the remote `pmlib` is too old to manage workspace folders, dudu says "Update pm.py on *machine* to manage workspace folders."

## Herdr Desktop

If Herdr Desktop is installed, dudu also names the Herdr Space and PM tab it creates for a remote project. Set `HERDR_APP_BIN` if the `herdr-app` command is not on `PATH` or in `/Applications/Herdr.app`.
