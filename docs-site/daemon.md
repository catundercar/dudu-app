# Headless daemon

`dudu-daemon` runs the remote gateway and push notifications without the desktop app. Use it on a machine you reach only over SSH, or to keep the gateway up while `dudu.app` is closed. It shares the ledger (`~/.dudu`) and Herdr Core (`hc`) with the desktop app and with Herdr Desktop, so you can keep working on the computer while you triage from your phone.

## Get it

- **macOS (Apple Silicon)**: `dudu-daemon-macos-aarch64.tar.gz` from [GitHub Releases](https://github.com/catundercar/dudu-app/releases).
  ```sh
  tar -xzf dudu-daemon-macos-aarch64.tar.gz
  ./dudu-daemon --version
  ```
  The binary is not signed. If macOS blocks it, clear the download flag with `xattr -d com.apple.quarantine dudu-daemon`.
- **Windows x64**: `dudu-daemon-windows-x64.exe` from the same release.
- **Other systems** (Linux): build it from source, see [Build from source](./build-from-source#headless-daemon).

## Requirements

The daemon does not bundle a runtime. It needs, on the same machine:

- **Herdr Core (`hc`)**, found the same way as the desktop app finds it.
- **Python 3.9+ with `pmlib`**. It finds `pmlib` through `DUDU_PMLIB_PATH`, a Python that can import it, a runtime dudu installed under `~/.local/share/dudu/`, or the PM skill folders that **Set up PM** creates (for example `~/.claude/skills/pm/scripts`).

Run `dudu-daemon doctor` to see what it found.

## Commands

```text
dudu-daemon serve [--host 127.0.0.1] [--port 7341] [--public-origin <url>] [--name <hostName>]
dudu-daemon pair [--url <base_url>] [--name <hostName>] [--json]
dudu-daemon status [--json]
dudu-daemon doctor [--json]
dudu-daemon push status [--json]
dudu-daemon push set [options]
dudu-daemon push test [--json]
dudu-daemon devices ls [--json]
dudu-daemon devices revoke <id>
dudu-daemon service print [--host …] [--port 7341] [--public-origin …] [--name …]
dudu-daemon --version
dudu-daemon --help
```

Flags also accept the `--flag=value` form.

### `serve`

Starts the gateway and runs until you press <kbd>Ctrl</kbd>+<kbd>C</kbd> (or it receives `SIGTERM`).

| Flag | Default | Meaning |
| --- | --- | --- |
| `--host` | `127.0.0.1` | Address to bind. Use a Tailscale address (`100.x.y.z`) or LAN address to let other devices in |
| `--port` | `7341` | Port, 1–65535 |
| `--public-origin` | none | The public `https://` address when the daemon sits behind a tunnel or reverse proxy |
| `--name` | the computer's name | Host name shown on paired devices |

Values you pass are saved to the gateway configuration and reused next time (by `serve`, `pair` and `service print`). On start it prints the address it listens on, the recommended pairing address, and the Tailscale and LAN addresses it found:

```text
dudu-daemon v0.1.0 listening on http://100.x.y.z:7341 (hostName: studio-mac, pairedDevices: 1)
recommended endpoint: http://100.x.y.z:7341
```

::: warning
The gateway is plain HTTP and is a remote control for your machine. Bind a non-loopback address only on networks you trust, prefer Tailscale or WireGuard, and do not bind `0.0.0.0` on shared networks. See [Security](./security).
:::

### `pair`

Creates a one-time 8-digit pairing code (valid for 5 minutes) and prints it with a QR code for the phone:

```text
Scan with iPhone Camera to pair with dudu:

  ▄▄▄▄▄▄▄ …

  Pairing Code (5m):  1234 5678
  Host Name:          studio-mac
  Gateway URL:        http://100.x.y.z:7341
  Deep Link:          dudu://pair?url=…&code=12345678&name=studio-mac
  Web Fallback URL:   http://100.x.y.z:7341/?mobile=1&pair=12345678
```

- `--url <base_url>` puts a different gateway address in the code (for example your tunnel's `https://` address).
- `--name <hostName>` overrides the host name for this code.
- `--json` prints `code`, `formattedCode`, `expiresAtMs`, `baseUrl`, `hostName`, `uri` and `webUrl` instead.

If the saved gateway config is still bound to `127.0.0.1` with no `--public-origin`, `pair` refuses to emit an unreachable loopback code unless you pass `--url` explicitly.

`pair` writes the code to the gateway's state; a running `serve` (or the desktop app's gateway) accepts it. See [iPhone & iPad](./mobile#_3-pair) for the phone side.

### `status` and `doctor`

Both print a summary: the ledger folder and where it came from (`$PM_HOME`, `~/.claude/pm` or `~/.dudu`), `hc` and its version with live terminals and connected remote machines, the Python and `pmlib` in use, open and blocked tasks, whether the gateway answers on its health URL, paired devices, push settings, and on macOS the idle time and screen-lock state. `doctor` adds warnings and hints for anything missing. `--json` prints the same data as JSON.

### `push`

`push status`, `push set` and `push test` manage push notifications. See [Notifications](./notifications#set-it-up-with-dudu-daemon) for every flag.

### `devices`

```sh
dudu-daemon devices ls             # ID, NAME, PAIRED_MS, LAST_SEEN_MS
dudu-daemon devices revoke <id>    # the device's token stops working immediately
```

`ls` also accepts `list`; `revoke` also accepts `rm`.

### `service print`

Prints a service definition that runs `dudu-daemon serve` at login, using the saved settings plus any flags you give:

- **macOS**: a launchd agent (`dev.dudu.daemon`) that starts at load, restarts if it exits, and logs to `~/Library/Logs/dudu-daemon.log` and `~/Library/Logs/dudu-daemon.err.log`.
- **Linux and other systems**: a systemd unit that restarts on failure.

It only prints; it installs nothing. For example, on macOS:

```sh
dudu-daemon service print --host 100.x.y.z > ~/Library/LaunchAgents/dev.dudu.daemon.plist
launchctl load ~/Library/LaunchAgents/dev.dudu.daemon.plist
```

On Linux, save the output as a user unit (for example `~/.config/systemd/user/dudu-daemon.service`) and enable it with `systemctl --user enable --now dudu-daemon`.

There is no Windows service definition.

## The daemon and the desktop app

Both serve the same gateway from the same state folder (`~/.local/share/dudu/gateway/`), so paired devices and push settings are shared. Both default to port `7341`, so run one gateway per port. The desktop app's tray shows whether a gateway is running and whether it is the built-in one or a standalone daemon.
