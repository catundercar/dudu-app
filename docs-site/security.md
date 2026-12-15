# Security

The remote gateway (in the desktop app and in `dudu-daemon serve`) lets paired phones and browsers drive the `hc` sessions and the ledger on your machine. Treat it as remote control of that machine.

## Network model

- **Plain HTTP.** The gateway serves HTTP and WebSocket only; it does not terminate TLS.
- **Loopback by default.** It binds `127.0.0.1:7341` unless you choose another bind address (`--host`, or **Bind Address** in the app). A non-default bind address is saved and reused.
- **Exposing it.** For access from other devices, prefer a private network such as **Tailscale** or **WireGuard**, or put the gateway behind an **HTTPS tunnel or reverse proxy** (for example Cloudflare Tunnel) and set the public origin (`--public-origin`, or **Public Origin URL**). Do not bind `0.0.0.0` on untrusted or shared networks.
- **Local owner.** A request counts as the local owner (no token needed) only when it comes from a loopback address, its `Host` header is a loopback host, and it carries none of `X-Forwarded-For`, `Forwarded`, `CF-Connecting-IP`, `X-Real-IP` or `Via`. A reverse proxy on the same machine must forward one of these headers (or the public `Host`), so proxied requests are not trusted as local.

Without a token, only the health check (`/api/v1/health`), the pairing endpoint (`/api/v1/pair`) and the static web interface are available.

## Pairing and device tokens

- Devices pair with a one-time **8-digit code** that expires after **5 minutes**. The code is stored only as a SHA-256 hash and compared in constant time.
- **Brute-force lockout:** a code is voided after 5 wrong attempts, and 10 failures within 15 minutes lock all pairing for 15 minutes.
- A successful pairing creates a random 256-bit **bearer token** for that device. The host stores only its SHA-256 hash. Remote requests must present it (`Authorization: Bearer <token>`, or a token on WebSocket connections).
- List and revoke devices in the app (**Connected Clients** → **Revoke**, with confirmation) or with `dudu-daemon devices ls` / `dudu-daemon devices revoke <id>`. A revoked token is rejected immediately.
- Removing a host on a paired client asks for confirmation and calls `POST /api/v1/unpair` to revoke that device's token on the host. If the host is offline at the time, revoke it on the host once it is back online.

## Secrets and approvals

- Approvals that grant access to secrets can only be approved on the desktop or in a local terminal. Over the gateway (from a phone) they can be denied but not approved, and the gateway refuses `pm secret` commands.
- Push settings are shown masked (`https://api.day.app/***`), in the app and in `dudu-daemon push status`.

## Mobile cleartext settings

Because the gateway speaks plain HTTP on LAN and Tailscale addresses, the mobile apps allow cleartext traffic:

- iOS: `NSAllowsArbitraryLoads` and `NSAllowsLocalNetworking` in `src-tauri/gen/apple/dudu-app_iOS/Info.plist`.
- Android: `usesCleartextTraffic` and `cleartextTrafficPermitted="true"` in `src-tauri/gen/android`.

These settings are not limited to private address ranges. If you only reach your gateway over HTTPS, you can tighten them in your own builds.

## Code signing

The macOS app and `dudu-daemon` for macOS are signed with an Apple Developer ID and notarized by Apple. The Windows builds are not code-signed yet. Download them only from the [download page](https://getdudu.app/download/) or [GitHub Releases](https://github.com/catundercar/dudu-app/releases) and [check the checksum](./install#check-the-download).

## Reporting a vulnerability

Report vulnerabilities privately through **GitHub Security Advisories** ("Report a vulnerability" on the repository's [Security tab](https://github.com/catundercar/dudu-app/security)). Do not open a public issue for security problems.
