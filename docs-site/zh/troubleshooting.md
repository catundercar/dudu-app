# 故障排查

先用内置的检查：

- 在桌面端：**Machines** → **本机环境** 打开 **运行环境检测与一键配置**。改动之后点 **重新检测**。
- 在命令行：`dudu-daemon doctor` 打印台账、`hc`、Python 和 `pmlib`、网关和推送的状态，并给出提示。

## 安装与打开

**macOS 提示 dudu「无法打开」或「已损坏」。** 安装包还没有 Apple Developer ID 签名。按住 Control 点按 → **打开**，或在 **系统设置 → 隐私与安全性** 中点 **仍要打开**，或用 `xattr -dr com.apple.quarantine /Applications/dudu.app` 清除隔离标记。见[安装](./install#macos)。

**Windows 提示「Windows 已保护你的电脑」。** 点 **更多信息**，再点 **仍要运行**。

**没有 Intel Mac 版本。** macOS 版 dudu 只支持 Apple Silicon。

## 运行环境

**hc Terminal Engine 显示「需要更新」。** 机器上的 `hc` 协议版本比 dudu 需要的旧，终端功能不可用。在运行环境检测中点 **更新**。如果这个核心是包管理器（例如 Homebrew）安装的，dudu 不会动它，请用该包管理器更新。

**hc Terminal Engine 显示「未安装」。** 点 **安装到本机** 安装 dudu 内置的核心。如果你设置了 `DUDU_HC_AUTO_INSTALL=0`，dudu 不会自动安装。

**缺少 Git，或 diff 提示「这台机器上没有安装 git。」** 在项目所在的机器上安装 Git（运行环境检测 → **Git** → **一键安装**）。远程项目要装在远程机器上。

**找不到 `pmlib`**（`dudu-daemon doctor`）。守护进程需要一个能加载 `pmlib` 的 Python 3.9+。在桌面端运行 **设置 PM**，或把 `DUDU_PMLIB_PATH` 指向包含 `pmlib` 包的文件夹。见[无界面守护进程](./daemon#依赖)。

## Agent

**「agent CLI `<command>` … was not found on PATH」。** 安装该 Agent，并确保它所在的目录在登录 shell 的 `PATH` 上。见[编程 Agent](./agents#你需要做的)。

**某个 Agent 变灰并提示「本机未检测到配置目录」。** dudu 找不到该 Agent 的目录（`~/.claude`、`~/.codex` 或 `~/.pi/agent`）。安装并运行一次该 Agent。

**横幅提示 PM 正停在终端里**（权限、目录信任、登录、升级、配额）。用横幅上的按钮，或 **打开终端** 在里面处理。见 [Agent 终端里的提示](./agents#agent-终端里的提示)。

## 手机与配对

**手机连不上主机。**

- 检查 **手机配对与网关** 中的 **监听网卡 / Bind Address**。`127.0.0.1` 只接受本机（或本机上的隧道）的连接。选择你的 Tailscale 或局域网地址，或在可信网络上选 `0.0.0.0`，然后点 **保存配置**。
- 改了地址后要重新生成配对码：配对码里带着手机要连的地址。
- 使用 Tailscale 时，确认两台设备连在同一个 tailnet 上。
- `dudu-daemon status` 会显示网关是否响应（`Gateway Listener: ONLINE`）。

**配对码被拒绝。** 配对码只能用一次，5 分钟后过期；请重新生成。15 分钟内失败 10 次后，所有配对会锁定 15 分钟。

**手机显示「需重配」，或桌面端显示「凭证失效 · 需重新配对」。** 该设备的令牌已不被接受，例如已被吊销。用新的配对码重新配对。

## 通知

**收不到推送。**

- 确认 **启用手机离线推送** 已打开、通道地址已填写，然后点 **发送测试推送**（或运行 `dudu-daemon push test`）。
- 你在使用电脑时 dudu 会暂缓推送。等过静默时间（默认 60 秒），或锁屏，或测试时把静默时间设为 `0`。
- 检查 **触发推送的事件类型**：**PM 普通阶段汇报与回复** 默认是关闭的。

**收不到 macOS 通知。** dudu 只在窗口不在前台时通知。检查 **系统设置 → 通知** 中是否允许 dudu 发送通知。Windows 上的桌面通知尚未实现。

## 远程机器

**机器显示「需登录」。** 运行 `hc machine login <name>`。

**「pmlib or pm.py not found on remote machine」。** 在那台机器上安装 `pmlib` 或 PM 技能。见[远程机器](./remote-machines#远程机器需要什么)。

## 日志与报告问题

桌面端会写一份启动日志：

- macOS：`~/Library/Application Support/dev.dudu.app/startup.log`
- Windows：`%LOCALAPPDATA%\dev.dudu.app\startup.log`

在 [GitHub Issues](https://github.com/catundercar/dudu-app/issues) 报告问题。请写明 dudu 版本、操作系统及版本、使用的客户端（Mac、Windows、iPhone、iPad）、你做了什么、预期是什么、实际发生了什么。Issue 是公开的：发布日志或截图前，请去掉用户名、机器名、IP 地址、文件路径、令牌、配对码，以及你不想公开的项目内容。安全问题请私下报告，见[安全](./security#报告漏洞)。
