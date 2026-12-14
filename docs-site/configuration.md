# Configuration & environment

Most settings live in the app (gateway, push, preferences). This page lists the folders dudu uses and the environment variables it reads.

## Files and folders

| What | macOS | Windows |
| --- | --- | --- |
| **Ledger**: projects, threads, conversations, memory | `~/.dudu` (see [below](#ledger-location)) | `%USERPROFILE%\.dudu` |
| **Gateway state**: `config.json`, `devices.json`, `pairing-state.json`, `push-config.json`, `push-seen.json` | `~/.local/share/dudu/gateway/` | `%USERPROFILE%\.local\share\dudu\gateway\` |
| **Runtime dudu installed**: Python (`python/`, `venv/`), Git (`git/`), downloads | `~/.local/share/dudu/` | `%LOCALAPPDATA%\dudu\` |
| **Herdr Core**, if dudu installed it | `~/.local/bin/herdr-core` (and an `hc` link) | `%LOCALAPPDATA%\Programs\herdr-core\` |
| **Startup log** | `~/Library/Application Support/dev.dudu.app/startup.log` | `%LOCALAPPDATA%\dev.dudu.app\startup.log` |
| **Daemon logs** (launchd service from `service print`) | `~/Library/Logs/dudu-daemon.log`, `dudu-daemon.err.log` | n/a |

The gateway folder is kept outside the ledger on purpose. On macOS and Linux it is created with mode `0700` and its files with `0600`. Device tokens are stored only as SHA-256 hashes.

Language, theme, and desktop zoom choices are stored by the app itself.

### Ledger location

dudu picks the ledger folder in this order:

1. `$PM_HOME`, if it is set and not empty (`~` is expanded);
2. `~/.claude/pm`, if it is a folder and does not resolve to the same place as `~/.dudu`;
3. `~/.dudu`.

`dudu-daemon status` shows which one is in use. Herdr Desktop and the PM skill use the same rule, so they share one ledger.

The ledger's `config.json` also holds the default interface language: `{"lang": "zh"}` for Chinese, English otherwise. Choosing a language with the `中文 | EN` switch overrides it in the app.

## Environment variables

### Read at run time

| Variable | Used by | Effect |
| --- | --- | --- |
| `PM_HOME` | app, daemon, `pmlib` | Ledger folder (see above) |
| `DUDU_GATEWAY_DIR` | app, daemon | Gateway state folder instead of `~/.local/share/dudu/gateway/` |
| `DUDU_HC_AUTO_INSTALL` | app, daemon | `0`, `false` or `no`: do not install the bundled Herdr Core when the machine has none (dudu then runs the copy inside its bundle) |
| `DUDU_PYTHON_VENV` | app, daemon | A Python virtual environment to try first (`bin/python3`, or `Scripts\python.exe` on Windows) |
| `DUDU_PMLIB_PATH` | app, daemon | A folder containing the `pmlib` package, used before the bundled one. For developing against a `pmlib` checkout |
| `DUDU_WEB_DIST` | app, daemon | A built web UI folder (containing `index.html`) for the gateway to serve to phone browsers |
| `HERDR_APP_BIN` | app | Path to Herdr Desktop's `herdr-app` command (see [Remote machines](./remote-machines#herdr-desktop)) |
| `CLAUDE_HOME`, `CODEX_HOME`, `PI_CODING_AGENT_DIR` | `pmlib` (Set up PM) | Where to find Claude Code, Codex and pi, instead of `~/.claude`, `~/.codex`, `~/.pi/agent` |

On macOS the desktop app reads `PATH` and `PM_HOME` from your login shell, so setting them in your shell profile is enough. Other variables must be in the environment the app or daemon starts with; for the daemon, put them in your shell or in the service definition.

### Set by dudu

Shells that dudu starts for a temp session get `DUDU_QUICK_ID` (the session's ID) and `DUDU_QUICK_SANDBOX` (its working folder).

### Build time only

`DUDU_HC_BIN` and `DUDU_PMLIB_SRC` change what the packaging scripts bundle. See [Build from source](./build-from-source#bundled-runtime).

## Gateway settings

The gateway's `config.json` holds whether it is enabled, the bind address (default `127.0.0.1`), the port (default `7341`), the public origin and the host name. Change them in the app (**Mobile Pairing & Gateway** tab) or with `dudu-daemon serve` flags; see [iPhone & iPad](./mobile) and [Headless daemon](./daemon).
