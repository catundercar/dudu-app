# dudu-app (macOS · iOS · Android · `dudu-daemon`)

Standalone desktop & mobile client for **dudu**, built directly on **herdr-core (`hc`)** and the standalone [**`pmlib`**](https://github.com/catundercar/pmlib) Python package using **Tauri v2 (Rust + React 19 + TypeScript)**.

Website and downloads: **[getdudu.app](https://getdudu.app/)** ([privacy](https://getdudu.app/privacy/) · [support](https://getdudu.app/support/)).

## Architecture Highlights

- **macOS Desktop Workbench (`dudu.app`)**:
  - Direct `hc connect` (`events.subscribe`) + persistent `python3 -m pmlib rpc` sidecar + native FSEvents ledger watching.
  - Mature coordinator conversation (`turn2` causal receipt deduplication, native DOM selection floating **Quote (`引用`)** toolbar, `@file` / `@doc` / `@memory` & `#thread` autocomplete, clipboard screenshot paste, Question Cards, CLI blocked prompt quick-key banner, full-window Lightbox, `Cmd+K` search).
  - Claude-Desktop-style dual-mode Multi-Tab Split Workbench (`Threads`, `Session`, `Changes Diff`, `Library` reader/editor/history, `Memory`) + interactive SVG Topology Board.
- **Zero-Trust Remote Gateway & Headless CLI (`dudu-daemon`)**:
  - Directly shares `~/.dudu` ledger + `herdr-core` (`hc`) with **Herdr Desktop** and **macOS `dudu.app`**, so you can keep working in Herdr Desktop on Mac while triaging and dispatching from iPhone.
  - Works seamlessly over **Tailscale / WireGuard / LAN IP** or behind **Cloudflare Tunnel / HTTPS reverse proxies** (`X-Forwarded-For` / `CF-Connecting-IP` zero-trust detection + SHA-256 hashed 256-bit device Bearer tokens + arbitrary-origin Bearer CORS).
  - One-time **8-digit pairing code + terminal Unicode QR code (`▀▄█`) + offline SVG QR code** (`dudu://pair?url=...&code=...`) with per-code & global anti-brute-force lockout, plus embedded Web SPA fallback (`http://<host>:7341/?mobile=1&pair=<code>`).
  - **System-Idle-Aware Anti-Spam Push (`Bark` · `ntfy` · `Webhook`)**: automatically suppresses mobile pushes while you are actively at your Mac (`HIDIdleTime < 60s` and screen unlocked, or `dudu.app` focused), firing immediately with `dudu://p/<slug>?thread=<id>` deep links when idle or away.
  - Full pass-through for remote `hc` SSH machines (`<machine>/<project>`, `<machine>/t<N>`, remote diff/log/events, and remote `hc put` photo uploads).
- **Tauri v2 iOS Touch Client (`MobileShell`)**:
  - Native iOS `dudu://` URL scheme deep-link routing (`dudu://pair?...`, `dudu://p/<slug>?thread=<id>&machine=<m>`).
  - Single-stack iOS navigation + multi-detent (`58dvh` / `92dvh`) swipeable **Bottom Sheet Workbench** (including direct Worker message composer).
  - Pinned cross-project **Waiting on You (`等你拍板`)** triage inbox, `15.5px` conversation typography, `48px+` haptic Question Cards, long-press quote bar, `window.visualViewport` zero-jump soft keyboard tracking, `Enter`-newline / circular `↑` send, native iOS Camera / Photo Library upload, and single-column compact mobile `Diff` viewer.

## Project tags

Click or tap the tag icon on a project in the sidebar or mobile home screen. Add comma-separated tags, reuse an existing tag, or remove one with **×**, then **Save tags**. Tags stay on this device, separate for each host and SSH machine; they do not sync to other devices.

After adding a tag, use **All tags** in the project list header to filter by a tag or **Untagged**. The **Tag** grouping shows a project in each of its groups, while the project count counts it once. On mobile, the tag filter works together with the inbox filters.

## Download & Install

Installers are attached to each [GitHub Release](https://github.com/catundercar/dudu-app/releases), with a `SHA256SUMS.txt` to check them against:

| Platform | Files |
| --- | --- |
| macOS (Apple Silicon only) | `dudu-macos-aarch64.dmg`, `dudu-daemon-macos-aarch64.tar.gz` |
| Windows x64 | `dudu-windows-x64-setup.exe` (NSIS), `dudu-windows-x64.msi`, `dudu-daemon-windows-x64.exe` |

- **macOS builds are signed with a Developer ID and notarized by Apple**, so dudu opens like any other downloaded app. Only Apple Silicon (M-series) Macs are supported for now; there is no Intel build.
- **Windows builds are not code-signed yet**, so Microsoft Defender SmartScreen shows a warning on first run: choose **More info → Run anyway**.
- **iPhone and iPad** are in public beta on TestFlight: install [TestFlight](https://apps.apple.com/app/testflight/id899247664), then open https://testflight.apple.com/join/nNBZmnhb on the device.

Maintainers: pushing a `v<version>` tag runs `.github/workflows/release.yml`. The tag must match the version in `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`; the workflow creates a **draft** release, which is published by hand.

## Requirements

- **Node.js 22** and npm
- **Rust** (stable toolchain)
- **Python ≥ 3.9** with `pmlib`, or the bundled runtime staged by `npm run build:mac`
- **herdr-core (`hc`)**: bundled. Release builds ship the pinned Herdr Core (Apache-2.0) listed in `scripts/herdr-core.lock.json`; nothing to install first
- Optional:
  - **Herdr Desktop**, to share the same `~/.dudu` ledger and `hc` sessions (not required: dudu and Herdr Desktop share one core whichever is installed first)
  - **Tailscale** (or another private network) for remote/mobile access
  - **Xcode** with the `aarch64-apple-ios-sim` Rust target for the iOS simulator
  - **Android SDK + NDK 27 + JDK 21** with the `aarch64-linux-android` Rust target for Android

### Bundled Herdr Core

`npm run stage:mac` / `stage:win` download the Herdr Core release pinned in `scripts/herdr-core.lock.json` (url and SHA-256 per target, copied from `https://releases.herdr.dev/core/<version>/manifest.json`) into `~/.cache/dudu-build`, refuse it on a checksum mismatch, and on macOS check its Developer ID signature (`codesign --verify --strict`, team `2W9652Q7QR`). The whole signed `Herdr Core.app` (Windows: `herdr-core.exe` with its ConPTY files) is staged under `src-tauri/resources/<runtime>/herdr-core/` together with Herdr's `LICENSE` and `THIRD-PARTY-NOTICES` from the same archive. Once cached, staging works offline. `DUDU_HC_BIN=<herdr-core or .app>` stages a developer build instead. To move to a newer core, copy the new manifest's `version`, `generation` and `targets` into the lock file.

At startup dudu uses the machine's own core when it has one (`hc`/`herdr-core` on `PATH`, `~/.local/bin`, `~/.local/share/herdr-core`, `%LOCALAPPDATA%\Programs\herdr-core`, Homebrew), as it is, and never updates it on its own; Environment Setup offers an update only when that core is older than its protocol generation. With no core on the machine, dudu installs the bundled one the way Herdr's `install.sh` does: `herdr-core --hc-install-bundle` into `~/.local/bin/herdr-core` (with an `hc` link) on macOS, `%LOCALAPPDATA%\Programs\herdr-core` on Windows. Installing starts no core. `DUDU_HC_AUTO_INSTALL=0` turns this off (dudu then runs the copy inside its bundle).

Signing: Tauri copies `Herdr Core.app` into `dudu.app/Contents/Resources` byte for byte and signs only the outer app, so Herdr's signature stays valid. Do not re-sign `dudu.app` with `codesign --deep`, which would replace it.

When staging the bundled runtime, `pmlib` is unpacked from the pinned copy in `scripts/vendor/pmlib-src.tar.gz`. That copy is a release of [pmlib](https://github.com/catundercar/pmlib): `scripts/backend-source.lock.json` names the tag and commit, `node scripts/pin-pmlib.mjs --from <pmlib clone> --ref <tag>` writes both files from a release, and CI checks them against the pmlib repository. Changes to the backend are made in pmlib, not here. Sibling checkouts such as `../pmlib` are never used on their own; set `DUDU_PMLIB_SRC=<dir containing pmlib/>` to stage from an external source tree instead. Staged sources must match the hashes in `scripts/backend-source.lock.json`. At runtime, set `DUDU_PMLIB_PATH` to a directory containing the `pmlib` package to develop against a source checkout.

## Development & Packaging

```bash
# Install frontend dependencies (from package-lock.json)
npm ci

# Typecheck & run all frontend + Rust unit/integration tests
npm run typecheck
npm test
cargo test --manifest-path src-tauri/Cargo.toml

# Build macOS desktop app (dudu.app, .dmg) with the bundled Python + pmlib + Herdr Core runtime staged first
npm run build:mac
# Headless daemon (dudu-daemon)
cargo build --manifest-path src-tauri/Cargo.toml --release --bin dudu-daemon

# Headless daemon CLI (shares ~/.dudu + hc with Herdr Desktop)
# Binds 127.0.0.1 by default; bind a Tailscale/LAN address only on trusted networks (see SECURITY.md)
./src-tauri/target/release/dudu-daemon serve --host 127.0.0.1 --port 7341
./src-tauri/target/release/dudu-daemon pair            # 8-digit code + terminal QR + Safari URL
./src-tauri/target/release/dudu-daemon status          # Gateway / hc / Tailscale / push summary
./src-tauri/target/release/dudu-daemon doctor          # Full environment & connectivity check
./src-tauri/target/release/dudu-daemon devices ls      # List or `devices revoke <id>`
./src-tauri/target/release/dudu-daemon push status     # Or `push set --bark <key-or-url> --enable` / `push test`
./src-tauri/target/release/dudu-daemon service print   # launchd (macOS) / systemd (Linux) unit

# Open the Xcode project for iOS Simulator or device signing & deployment:
open src-tauri/gen/apple/dudu-app.xcodeproj

# Build Android arm64 APK (requires Android SDK, NDK, JDK 21, and aarch64-linux-android Rust target):
ANDROID_HOME="$HOME/Library/Android/sdk" \
NDK_HOME="$HOME/Library/Android/sdk/ndk/27.2.12479018" \
JAVA_HOME="$HOME/Library/Android/sdk/jdk-21/Contents/Home" \
npx tauri android build --apk --target aarch64
```

## Code Signing

Free code signing provided by SignPath.io, certificate by SignPath Foundation. Signing for Windows builds through this program is planned. macOS builds are already signed with a Developer ID and notarized by Apple. See [CODE_SIGNING.md](CODE_SIGNING.md) for the signing policy, team roles and release process.

## Security

See [SECURITY.md](SECURITY.md) for the gateway's network model and how to report vulnerabilities.

## Acknowledgements

dudu is built on other people's open-source work. Thank you to:

- [Herdr Core](https://herdr.dev) (Apache-2.0), the terminal and session runtime the agents run in
- [Tauri](https://tauri.app) (MIT or Apache-2.0), the desktop and mobile app framework
- [React](https://react.dev) and [Vite](https://vite.dev) (MIT), the interface and its build
- [xterm.js](https://xtermjs.org) (MIT), the terminals
- [Mermaid](https://mermaid.js.org) (MIT), the flowcharts and diagrams
- [marked](https://marked.js.org) (MIT), Markdown rendering
- [Lucide](https://lucide.dev) (ISC), the icons
- [CPython](https://www.python.org) (PSF License), built by [python-build-standalone](https://github.com/astral-sh/python-build-standalone) (MPL-2.0), the bundled Python
- [Tokio](https://tokio.rs), [reqwest](https://github.com/seanmonstar/reqwest) and [Serde](https://serde.rs) (MIT, some also Apache-2.0), on the Rust side
- [VitePress](https://vitepress.dev) (MIT), the documentation site

## License

[MIT](LICENSE) © 2026 catundercar

Release builds bundle Herdr Core, licensed under Apache-2.0; its `LICENSE` and `THIRD-PARTY-NOTICES` ship next to it inside the app (`Resources/resources/<runtime>/herdr-core/`).

Every app also ships `THIRD-PARTY-NOTICES.txt` with the licence texts of the npm packages, Rust crates and Android libraries it includes (`npm run notices` writes it to `src-tauri/resources/`; release builds do this before bundling). Each GitHub release has a copy too.
