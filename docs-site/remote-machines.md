# Remote machines (SSH)

dudu can run projects and agents on other computers you reach over SSH, for example a Linux build box or a second Mac, and show them next to your local projects. This works through Herdr Core's machines: dudu does not open SSH connections itself, it asks `hc` for the machines you added and runs commands there through `hc`.

## Add a machine

Machines are added with Herdr Core on the computer that runs dudu:

```sh
hc machine add build-box                 # a Host from ~/.ssh/config
hc machine add you@100.x.y.z             # user@address
hc machine add you@100.x.y.z:2222        # with a port
hc machine ls                            # list them
```

`hc machine add` can copy `hc` to the other machine if it has none (`--install`) and takes `--name` to choose what to call it. When a machine asks you to sign in again, run `hc machine login <name>`. Run `hc machine --help` for the rest (`update`, `rename`, `rm`).

::: tip
The **Machines** dialog's empty state says to run `hc remote`. The command is `hc machine add`.
:::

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
| **Needs Login** | Run `hc machine login <name>` |
| **Unreachable** | `hc` cannot reach it; the reason is shown |

**Sync Now** refreshes every machine. **Env** opens the local [Environment Setup](./quick-start#environment-setup).

## Working on a remote machine

- **New project**: when you have machines, the dialog shows **Target machine**. Pick one, then add folders on that machine with its directory browser.
- **Names and grouping**: remote items carry the machine name, for example `build-box/t7` for a terminal or `build-box/<project>` for a project. You can switch the project list between **Status** and **Machine** grouping (persisted locally) in both the desktop sidebar and mobile home view, and board/inbox filters also have **Host** / **Remote** options.
- **What works remotely**: the coordinator and its threads, the project state, diffs (**Changes**), logs, reading files, and attachments (files you attach are sent to the remote terminal with `hc put`).
- **Temp sessions** can run on a remote machine: choose it in the machine picker.
- **On the phone**: remote projects show in the inbox (the **Remote** filter).

If the remote `pmlib` is too old to manage workspace folders, dudu says "Update pm.py on *machine* to manage workspace folders."

## Herdr Desktop

If Herdr Desktop is installed, dudu also names the Herdr Space and PM tab it creates for a remote project. Set `HERDR_APP_BIN` if the `herdr-app` command is not on `PATH` or in `/Applications/Herdr.app`.
