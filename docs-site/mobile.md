# iPhone & iPad

The iPhone and iPad apps are remote controls for a dudu host: the desktop app on your Mac (or Windows PC), or a [headless daemon](./daemon). The phone connects straight to that host over your local network or a private network you set up. There is no dudu relay in between.

<div class="shots">
  <img src="/images/iphone-inbox.webp" alt="The iPhone inbox with four projects">
  <img src="/images/iphone-diff.webp" alt="A diff on iPhone">
</div>

## Getting the app

You can:

- **Join the TestFlight beta** (iPhone and iPad, iOS 15 or later): install [TestFlight](https://apps.apple.com/app/testflight/id899247664) from the App Store, then open the [beta link](https://testflight.apple.com/join/nNBZmnhb). The app is not on the App Store itself yet.
- **Build the iOS app from source** and install it with Xcode. See [Build from source](./build-from-source#iphone-and-ipad).
- **Use a phone browser**: the host also serves the same mobile interface over HTTP. `dudu-daemon pair` prints a **Web Fallback URL** of the form `http://<host>:7341/?mobile=1&pair=<code>`; open it in the phone's browser and tap **Pair & Connect**.
- **Android** (7.0 or later, 64-bit ARM): download `dudu-android-arm64.apk` from the [latest release](https://github.com/catundercar/dudu-app/releases/latest). It has no built-in QR scanner and no automatic LAN discovery yet.

## 1. Choose how the phone reaches the host

The gateway on the host speaks plain HTTP and listens on `127.0.0.1:7341` (this machine only) until you change it. Pick one:

| Network | Bind address | Notes |
| --- | --- | --- |
| **Tailscale** (or WireGuard) | The machine's Tailscale address, `100.x.y.z` | Recommended. Works from anywhere both devices are on your tailnet |
| **Local network** | The machine's LAN address, or `0.0.0.0` (all interfaces) | Only on a network you trust |
| **HTTPS tunnel / reverse proxy** (for example Cloudflare Tunnel) | `127.0.0.1` | Set **Public Origin URL** to the tunnel's `https://` address |

Do not bind `0.0.0.0` on untrusted or shared networks. See [Security](./security).

## 2. Turn on the gateway

In the desktop app, open the gateway settings: click **Daemon** at the bottom of the sidebar, or the **iOS** pill in the footer, or **远程网关与手机连接…** in the tray menu. The window is **Mobile Gateway & Push Alerts**.

On the **Mobile Pairing & Gateway** tab:

1. Turn on **Enable Desktop Remote Gateway**.
2. Choose the **Bind Address**. The list shows each Tailscale and LAN address, plus **127.0.0.1 (Reverse-Proxy-Only)** and **0.0.0.0 (All Interfaces)**.
3. Keep **Port** at `7341` unless you need another.
4. For a tunnel, fill in **Public Origin URL** (for example `https://dudu.example.com`).
5. Optionally set a **Host Display Name**.
6. Click **Apply**.

::: tip Pick a reachable address before pairing
While **Bind Address** is `127.0.0.1` and **Public Origin URL** is empty, **Generate Pairing Code** is disabled because a phone cannot reach `127.0.0.1`. Pick a Tailscale or LAN address (or enter a Public Origin URL) first; the warning banner also offers one-click switching when Tailscale or LAN addresses are detected.
:::

The address in the code is chosen like this: the Public Origin URL if set; otherwise, for `0.0.0.0`, the first Tailscale address, then the first LAN address; otherwise the bind address itself. With `0.0.0.0` the code also carries a second address (a LAN or Tailscale one) that the phone tries if the first fails.

With the headless daemon, the same settings are `dudu-daemon serve --host … --port … --public-origin … --name …`.

## 3. Pair

On the host, click **Generate Pairing Code** (or run `dudu-daemon pair`). You get:

- a QR code with a `dudu://pair?…` link,
- an 8-digit code shown as `1234 5678`,
- a countdown. The code works **once** and expires after **5 minutes**. **Refresh Code** makes a new one.

On the phone, the **Pair Host** screen offers several ways in:

- **Scan QR**: the iOS app's built-in scanner. Point it at the QR code.
- **iPhone Camera**: scanning the QR with the Camera app opens the `dudu://pair` link in dudu.
- **Paste Link**: paste the `dudu://pair?…` link.
- **By hand**: enter the **Host Gateway Address** (for example `100.x.y.z:7341` or an `https://` tunnel address) and the **8-Digit Pairing Code**.
- **Remote Control · LAN**: the iOS app lists dudu hosts it finds on the local network (macOS hosts announce themselves over Bonjour unless bound to loopback; the app also probes port 7341 on the local subnet). Tap **Pair** and enter the code.

You can also set a **Device Name** (shown on the host) and a **Host Label** (shown on the phone). Tap **Pair & Connect**. A link from the scanner or the Camera pairs straight away when it contains both the address and the code.

If pairing fails, the app tells you whether the code was wrong, expired, locked out, or the host was unreachable. After 5 wrong attempts a code is void; 10 failures within 15 minutes lock all pairing for 15 minutes.

## What you can do on the phone

- **Inbox**: all your projects, filtered by **All**, **Waiting**, **Running** and **Remote**. Decisions waiting for you are pinned at the top across projects: tap **Decide**, pick an option (the **Recommended** one is marked) or answer in your own words.
- **Talk to the coordinator** from the composer, and **attach photos or files** (camera or photo library on iOS).
- **Threads, Library and Memory** in the bottom sheet, the **Changes Diff** viewer, a terminal view, **Temp Sessions**, a new project, and **Cost & Token Usage**.

## iPad

The iPad app uses the same code and adapts to the window size:

- narrower than 900 points (or shorter than 540), such as iPad mini in portrait or Slide Over: the single-column phone layout;
- 900–1279 points wide: a two-pane layout with a sidebar and the conversation; the sidebar folds away when the right-hand workbench opens;
- 1280 points or wider: three panes (sidebar, conversation, workbench).

On iPad you can swipe in from the edges to open the sidebar and the workbench.

![The iPad app: a project conversation with an answered question card](/images/ipad-conversation.webp)

## Several hosts

The phone can keep several hosts. **Manage hosts** on the home screen opens **Hosts & Pairing**, where you switch, edit or remove saved hosts and pair new ones.

Removing a host on the phone asks for confirmation and revokes this device's token on the host before removing it locally. If the host is offline or unreachable at the time, revoke the device on the host once it is back online: **Revoke** in **Connected Clients** (which also asks for confirmation), or `dudu-daemon devices revoke <id>`. A revoked device is rejected immediately.

## Another computer as a client

A desktop dudu can also be a client of another host, for example a Windows PC driving the agents on your Mac. In the gateway settings, under **Connect to Remote Host**, click **Pair Host**, paste the `dudu://pair?…` link or the gateway address (`100.x.y.z:7341` or `https://…`), enter the **8-digit pair code**, and click **Pair & Connect**. Saved hosts are listed there with **Connect**; click **This Mac (Local Host)** to switch back.

## Push notifications

The phone app does not receive notifications by itself; the host sends them through Bark, ntfy or a webhook. See [Notifications](./notifications).
