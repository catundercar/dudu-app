# 安装

安装包附在每个 [GitHub Release](https://github.com/catundercar/dudu-app/releases) 上。[下载页](https://getdudu.app/zh/download/) 始终链接到最新版本。

| 平台 | 文件 |
| --- | --- |
| macOS（Apple Silicon，macOS 11 及以上） | `dudu-macos-aarch64.dmg`、`dudu-daemon-macos-aarch64.tar.gz` |
| Windows 10 或 11，x64 | `dudu-windows-x64-setup.exe`（推荐）、`dudu-windows-x64.msi`、`dudu-daemon-windows-x64.exe` |
| Android 7.0 及以上，64 位 ARM | `dudu-android-arm64.apk` |
| 全部 | `SHA256SUMS.txt`：发行版中每个文件的 SHA-256 校验和 |

只有要运行[无界面守护进程](./daemon)时才需要 `dudu-daemon` 文件。没有 Intel Mac 版本，也没有 Linux 桌面版。

::: info 签名
macOS 版 dudu 和 macOS 版 `dudu-daemon` 用 Apple Developer ID 签名，并经过苹果公证，可以像其他下载的应用一样直接打开。Windows 版还没有签名，所以第一次运行时 Windows 会警告。请只从下载页或 GitHub Releases 下载，并在打开前核对校验和。
:::

## 核对下载文件

把 `SHA256SUMS.txt` 放到下载文件所在的同一个文件夹。

**macOS（终端）**

```sh
cd ~/Downloads
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
```

你的文件那一行应以 `OK` 结尾。

**Windows（PowerShell）**

```powershell
cd $HOME\Downloads
Get-FileHash .\dudu-windows-x64-setup.exe -Algorithm SHA256
Select-String dudu-windows-x64-setup.exe .\SHA256SUMS.txt
```

两个哈希值应一致（不区分大小写）。

## macOS

1. 打开 `dudu-macos-aarch64.dmg`，把 **dudu** 拖进 **应用程序**。
2. 从 **应用程序** 打开 **dudu**。第一次打开时，macOS 会问你是否要打开从互联网下载的应用，点 **打开**。

如果 macOS 拒绝打开，文件可能不完整或不是我们发布的：请从下载页重新下载，并核对校验和。

## Windows

1. 运行 `dudu-windows-x64-setup.exe`（需要集中管理或脚本安装时用 `dudu-windows-x64.msi`）。
2. 如果 Microsoft Defender SmartScreen 提示「Windows 已保护你的电脑」，点 **更多信息**，确认文件名无误，再点 **仍要运行**。
3. 按安装程序的步骤完成。完成后 dudu 会出现在开始菜单中。

如果你的组织在 Windows 上禁止运行未签名的应用，请联系管理员，或[从源码构建](./build-from-source)。

## 安装包里包含什么

发行版内置了 dudu 运行所需的组件：

- **Python 和 `pmlib`**：台账与协调者所用的包。
- **Herdr Core（`hc`）**：终端引擎（Apache-2.0；它的 `LICENSE` 和 `THIRD-PARTY-NOTICES` 随附在应用内）。

首次启动时，dudu 会查找机器上已有的 `hc`（`PATH`、`~/.local/bin`、`~/.local/share/herdr-core`、`%LOCALAPPDATA%\Programs\herdr-core` 或 Homebrew），找到就原样使用，从不自行更新它。如果没有，dudu 会安装内置的那一份：macOS 上装到 `~/.local/bin/herdr-core`（并建立 `hc` 链接），Windows 上装到 `%LOCALAPPDATA%\Programs\herdr-core`。安装不会启动核心。设置 `DUDU_HC_AUTO_INSTALL=0` 可以关闭这一行为。

你还需要 **Git**（项目文件夹和 diff 需要）以及想用的**编程 Agent**。首次启动时的[运行环境检测](./quick-start#运行环境检测)会检查 Git，Agent 见 [编程 Agent](./agents)。

## iPhone 与 iPad

iPhone 和 iPad 版正在 TestFlight 公测：先从 App Store 安装 [TestFlight](https://apps.apple.com/app/testflight/id899247664)，再打开[测试链接](https://testflight.apple.com/join/nNBZmnhb)。Android 版是每个发行版里的 `dudu-android-arm64.apk`。配对方法见 [iPhone 与 iPad](./mobile#获取应用)。

## 卸载

- **macOS**：退出 dudu，把 `/Applications/dudu.app` 移到废纸篓。
- **Windows**：在 **设置 → 应用** 中卸载 dudu。

你的数据不在应用里。台账（默认 `~/.dudu`）、网关状态（`~/.local/share/dudu/gateway/`）以及 dudu 安装的运行时（macOS 上是 `~/.local/share/dudu/`，Windows 上是 `%LOCALAPPDATA%\dudu`）会一直保留，直到你自己删除。如果 Herdr Core 是 dudu 安装的，它也会保留，因为其他工具可能在共用它。
