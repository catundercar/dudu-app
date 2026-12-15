# Build from source

Everything is in the [GitHub repository](https://github.com/catundercar/dudu-app). Its README is the reference for maintainers; this page collects the steps.

## Requirements

- **Node.js 22** and npm
- **Rust** (stable toolchain)
- **Python 3.9 or later** with `pmlib`, or the bundled runtime staged by `npm run build:mac`
- **Herdr Core (`hc`)**: downloaded and staged by the build scripts, nothing to install first
- Optional:
  - **Xcode** with the `aarch64-apple-ios-sim` Rust target (and `aarch64-apple-ios` for a device) for iPhone and iPad
  - **Android SDK + NDK 27 + JDK 21** with the `aarch64-linux-android` Rust target for Android

## Check out and test

```sh
git clone https://github.com/catundercar/dudu-app.git
cd dudu-app
npm ci

npm run typecheck
npm test
cargo test --manifest-path src-tauri/Cargo.toml
```

## Desktop app

```sh
# macOS: dudu.app and a .dmg, with Python, pmlib and Herdr Core bundled
npm run build:mac

# Windows: NSIS installer (cross-builds with cargo-xwin)
npm run build:win
```

`build:mac` and `build:win` first stage the bundled runtime (`npm run stage:mac` / `npm run stage:win`), then run `tauri build`.

::: warning Signing
Tauri copies `Herdr Core.app` into `dudu.app/Contents/Resources` byte for byte and signs only the outer app, so Herdr's signature stays valid. Do not re-sign `dudu.app` with `codesign --deep`, which would replace it.
:::

### Bundled runtime

- `npm run stage:mac` / `stage:win` download the Herdr Core release pinned in `scripts/herdr-core.lock.json` into `~/.cache/dudu-build`, refuse it on a checksum mismatch, and on macOS check its Developer ID signature. Once cached, staging works offline.
- `DUDU_HC_BIN=<herdr-core binary or .app>` stages a developer build of the core instead.
- `pmlib` is unpacked from the pinned copy in `scripts/vendor/pmlib-src.tar.gz`, a release of [pmlib](https://github.com/catundercar/pmlib) that `scripts/backend-source.lock.json` names by tag and commit. `node scripts/pin-pmlib.mjs --from <pmlib clone> --ref <tag>` writes both files from a release. Set `DUDU_PMLIB_SRC=<folder containing pmlib/>` to stage from another source tree. Staged sources must match the hashes in `scripts/backend-source.lock.json`.
- At run time, `DUDU_PMLIB_PATH` points dudu at a `pmlib` checkout for development.

## Headless daemon

```sh
cargo build --manifest-path src-tauri/Cargo.toml --release --bin dudu-daemon
./src-tauri/target/release/dudu-daemon --help
```

This also works on Linux. See [Headless daemon](./daemon).

## iPhone and iPad

The iOS app is in public beta on [TestFlight](https://testflight.apple.com/join/nNBZmnhb). To build and sign it yourself:

1. Install Xcode and the Rust targets:
   ```sh
   rustup target add aarch64-apple-ios-sim aarch64-apple-ios
   ```
2. Run `npm ci` in the repository.
3. Open the Xcode project:
   ```sh
   open src-tauri/gen/apple/dudu-app.xcodeproj
   ```
4. Select the `dudu-app_iOS` target, choose your own team under **Signing & Capabilities** (the project ships without one), and pick a simulator or your device.
5. Build and run. Xcode's build phase builds the web interface (`npm run build`) and the Rust library for the selected target.

The app needs iOS 15 or later. Then [pair it](./mobile#_3-pair) with your Mac.

## Android

```sh
ANDROID_HOME="$HOME/Library/Android/sdk" \
NDK_HOME="$HOME/Library/Android/sdk/ndk/27.2.12479018" \
JAVA_HOME="$HOME/Library/Android/sdk/jdk-21/Contents/Home" \
npx tauri android build --apk --target aarch64
```

Adjust the paths to your SDK, NDK and JDK. The Android build is provided as is: it has no native QR scanner and no automatic LAN discovery, so paste the `dudu://pair` link or enter the address and code by hand.

## This documentation

The docs are a VitePress site in `docs-site/`:

```sh
cd docs-site
npm ci
npm run dev       # live preview
npm run build     # output in docs-site/.vitepress/dist
```
