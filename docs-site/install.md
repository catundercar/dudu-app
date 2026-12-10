# Install

Installers are attached to each [GitHub Release](https://github.com/catundercar/dudu-app/releases). The [download page](https://getdudu.app/download/) always links to the latest one.

| Platform | Files |
| --- | --- |
| macOS (Apple Silicon, macOS 11 or later) | `dudu-macos-aarch64.dmg`, `dudu-daemon-macos-aarch64.tar.gz` |
| Windows 10 or 11, x64 | `dudu-windows-x64-setup.exe` (recommended), `dudu-windows-x64.msi`, `dudu-daemon-windows-x64.exe` |
| All | `SHA256SUMS.txt`: SHA-256 checksums of every file in the release |

The `dudu-daemon` files are only needed if you want to run the [headless daemon](./daemon). There is no Intel Mac build, and no Linux desktop build.

::: warning Builds are not signed yet
dudu is not yet signed with an Apple Developer ID or a Windows code-signing certificate, so macOS and Windows warn you the first time you open it. Download only from the download page or GitHub Releases, and check the checksum before you open the file.
:::

## Check the download

Put `SHA256SUMS.txt` in the same folder as the file you downloaded.

**macOS (Terminal)**

```sh
cd ~/Downloads
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
```

The line for your file should end in `OK`.

**Windows (PowerShell)**

```powershell
cd $HOME\Downloads
Get-FileHash .\dudu-windows-x64-setup.exe -Algorithm SHA256
Select-String dudu-windows-x64-setup.exe .\SHA256SUMS.txt
```

The two hashes should match (case does not matter).

## macOS

1. Open `dudu-macos-aarch64.dmg` and drag **dudu** into **Applications**.
2. In Finder, open **Applications**, Control-click (or right-click) **dudu** and choose **Open**. Click **Open** again in the dialog. You only need to do this once.
3. On macOS 15 (Sequoia) and later the dialog may offer only **Done** or **Move to Trash**. Click **Done**, open **System Settings → Privacy & Security**, scroll to the message about dudu, click **Open Anyway** and confirm.

If macOS still refuses, or says the app "is damaged and can't be opened", remove the quarantine flag macOS adds to downloads, then open dudu again:

```sh
xattr -dr com.apple.quarantine /Applications/dudu.app
```

This only clears the download flag on dudu. It does not change any system-wide security setting.

## Windows

1. Run `dudu-windows-x64-setup.exe` (or `dudu-windows-x64.msi` for managed or scripted installs).
2. If Microsoft Defender SmartScreen shows "Windows protected your PC", click **More info**, check that the file name is right, then click **Run anyway**.
3. Follow the installer. dudu appears in the Start menu when it finishes.

If your organization blocks unsigned apps, ask your administrator, or [build dudu from source](./build-from-source).

## What is included

Release builds bundle what dudu needs to run:

- **Python and `pmlib`**, the ledger and coordinator package.
- **Herdr Core (`hc`)**, the terminal engine (Apache-2.0; its `LICENSE` and `THIRD-PARTY-NOTICES` ship next to it inside the app).

On first launch dudu looks for an existing `hc` on your machine (on `PATH`, in `~/.local/bin`, `~/.local/share/herdr-core`, `%LOCALAPPDATA%\Programs\herdr-core`, or Homebrew) and uses it as it is; it never updates it on its own. If there is none, dudu installs the bundled one: into `~/.local/bin/herdr-core` (with an `hc` link) on macOS, or `%LOCALAPPDATA%\Programs\herdr-core` on Windows. Installing starts no core. Set `DUDU_HC_AUTO_INSTALL=0` to turn this off.

You still need **Git** for project folders and diffs, and the **coding agents** you want to use. The first-run [Environment Setup](./quick-start#environment-setup) dialog checks for Git, and [Coding agents](./agents) covers the agents.

## iPhone and iPad

The mobile apps are not on the App Store or TestFlight. You build them from source in Xcode; see [iPhone & iPad](./mobile#getting-the-app).

## Uninstall

- **macOS:** quit dudu and move `/Applications/dudu.app` to the Trash.
- **Windows:** uninstall dudu from **Settings → Apps**.

Your data is not stored in the app. The ledger (`~/.dudu` by default), the gateway state (`~/.local/share/dudu/gateway/`) and any runtime dudu installed (`~/.local/share/dudu/` on macOS, `%LOCALAPPDATA%\dudu` on Windows) stay until you delete them. Herdr Core, if dudu installed it, stays too, because other tools may share it.
