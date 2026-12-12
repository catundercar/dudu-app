# Notifications

dudu can tell you when something is waiting for you:

- **On the Mac**: a macOS notification when a new question or a new PM reply arrives while the dudu window is not focused (see [The desktop app](./desktop#tray-and-notifications)). Not available on Windows yet.
- **On your phone**: a push through **Bark**, **ntfy** or a **webhook**, sent by the desktop app or by `dudu-daemon`. dudu runs no push server of its own; the host sends the notification text to the service and address you enter.

Push is off until you turn it on.

## Channels

| Channel | What you enter | Sent as |
| --- | --- | --- |
| **Bark** (iOS) | Your Bark URL with its device key, e.g. `https://api.day.app/<device_key>`. A bare device key or a self-hosted Bark address also works | JSON `POST` with `title`, `body`, `group` and `url` |
| **ntfy** | A topic name, or a full topic URL. The server defaults to `https://ntfy.sh` | JSON `POST` to the server with `topic`, `title`, `message`, `click` and `tags` |
| **Webhook** | Any URL that accepts a JSON `POST` | See [Webhook payload](#webhook-payload) |

Each notification carries a link such as `dudu://p/<project>?thread=<id>`. On an iPhone with the dudu app, tapping it opens that project and thread.

## Set it up in the desktop app

Open the gateway settings (**Daemon** in the sidebar, or the **iOS** pill) and choose the **Push Alerts (Bark · ntfy · Webhook)** tab.

1. Turn on **Enable Mobile Push Alerts**.
2. Pick a **Push Channel** and fill in its field: **Bark Endpoint URL (with Device Key)**, **ntfy Server URL** and **Topic Name**, or **Webhook POST URL**. Saved secrets are masked; leave the field blank to keep the saved value.
3. Set the quiet period, **Only push after desktop unfocused for N s** (see below).
4. Choose the **Alert Triggers**.
5. Click **Test Push** (it saves first, then sends a test), then **Save Push Settings**.

### Alert triggers

| Trigger | Default | `dudu-daemon` flag |
| --- | --- | --- |
| **Thread Blocked / Decision Needed** | On | `--blocked` |
| **PM Question Card / Option Prompt** | On | `--dialog` |
| **General PM Replies** (every coordinator reply; noisy) | Off | `--reply` |

**Thread Blocked** and **General PM Replies** also cover PMs on [remote machines](./remote-machines): the host checks their state about every 30 seconds. A remote notification's title starts with the machine name, its `project` is `<machine>/<project>`, and its link is `dudu://p/<project>?machine=<machine>&thread=<id>`. What a machine already has when the host first reads it is treated as seen, not pushed.

### Quiet while you are at the computer

dudu does not push to your phone while you are working at the host. A notification is held back when:

- the dudu window is focused, or was focused within the quiet period; or
- on macOS, the keyboard or mouse was used within the quiet period.

When the Mac's screen is locked, notifications are always sent. The quiet period is 60 seconds by default; `0` turns this suppression off. On Windows only the dudu window's focus is checked.

A PM reply held back this way counts as seen and is not pushed later. A blocked task is still pushed once you have been away for the quiet period.

## Set it up with `dudu-daemon`

```sh
dudu-daemon push status                      # show the settings (secrets masked)
dudu-daemon push set --bark <bark_url_or_key> --enable
dudu-daemon push set --ntfy <topic_or_url> [--ntfy-server <url>] --enable
dudu-daemon push set --webhook <url> --enable
dudu-daemon push set --quiet-secs 120 --reply on
dudu-daemon push test                        # send a test notification
```

`push set` flags:

| Flag | Meaning |
| --- | --- |
| `--enable`, `--disable` | Turn push on or off |
| `--bark <url_or_key>` | Set the Bark URL and switch to Bark |
| `--ntfy <topic_or_url>` | Set the ntfy topic (or topic URL) and switch to ntfy |
| `--ntfy-server <url>` | ntfy server, if not `https://ntfy.sh` |
| `--webhook <url>` | Set the webhook URL and switch to webhook |
| `--channel bark\|ntfy\|webhook` | Choose the channel explicitly |
| `--quiet-secs <N>` | Quiet period in seconds (`0` = off) |
| `--blocked on\|off`, `--dialog on\|off`, `--reply on\|off` | Alert triggers |
| `--json` | Print the saved settings as JSON |

The desktop app and the daemon share one push configuration, `push-config.json` in the [gateway folder](./configuration#files-and-folders).

## Webhook payload

The webhook receives a JSON `POST` like this:

```json
{
  "event": "task_blocked",
  "title": "my-project · task waiting",
  "body": "Approve database migration?",
  "project": "my-project",
  "threadId": "t-42",
  "url": "dudu://p/my-project?thread=t-42",
  "deepLink": "dudu://p/my-project?thread=t-42",
  "ts": 1767225600000
}
```

`event` is one of `task_blocked`, `quick_blocked` (a temp session), `pm_blocked`, `pm_reply` or `test`. `ts` is a Unix time in milliseconds.
