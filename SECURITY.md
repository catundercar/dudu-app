# Security

## Reporting a vulnerability

Please report vulnerabilities privately through **GitHub Security Advisories** ("Report a vulnerability" on the repository's Security tab). Do not open a public issue for security problems.

## Remote gateway network model

The remote gateway (in `dudu.app` and `dudu-daemon serve`) lets paired phones and browsers drive the local `hc` sessions and `~/.dudu` ledger. Treat it as remote control of your machine.

- **Plain HTTP.** The gateway serves HTTP/WebSocket only; it does not terminate TLS.
- **Loopback by default.** It binds `127.0.0.1:7341` unless you configure another bind host (`--host`, or the gateway settings). A non-default bind host is saved to the gateway config and reused.
- **Exposing it.** For access from other devices, prefer a private overlay network such as **Tailscale or WireGuard**, or put it behind an **HTTPS tunnel / reverse proxy** (e.g. Cloudflare Tunnel) and set `--public-origin`. Do not bind `0.0.0.0` on untrusted or shared networks.
- **Local owner.** A request is treated as the local owner (no token needed) only when it comes from a loopback address, its `Host` header is a loopback host, and it carries none of `X-Forwarded-For`, `Forwarded`, `CF-Connecting-IP`, `X-Real-IP` or `Via`. A reverse proxy on the same machine must forward one of these headers (or the public `Host`) so proxied requests are not trusted as local.

## Pairing and device tokens

- Devices pair with a one-time **8-digit code** that expires after 5 minutes. The code is stored only as a SHA-256 hash and compared in constant time.
- **Brute-force lockout:** a code is voided after 5 wrong attempts, and 10 failures within 15 minutes lock all pairing for 15 minutes.
- A successful pairing mints a random 256-bit **bearer token** per device. The host stores only its SHA-256 hash. Apart from the health check, pairing endpoint and static web UI, remote requests must present this token (`Authorization: Bearer <token>`, or a token on WebSocket connections).
- List and revoke devices with `dudu-daemon devices ls` / `dudu-daemon devices revoke <id>`; a revoked token is rejected immediately.

## Mobile cleartext settings

Because the gateway speaks plain HTTP on LAN and Tailscale addresses, the mobile apps allow cleartext traffic:

- iOS: `NSAllowsArbitraryLoads` and `NSAllowsLocalNetworking` in `src-tauri/gen/apple/dudu-app_iOS/Info.plist`.
- Android: `usesCleartextTraffic` and `cleartextTrafficPermitted="true"` in `src-tauri/gen/android`.

These settings are not limited to private address ranges. If you only reach your gateway over HTTPS, you can tighten them in your own builds.
