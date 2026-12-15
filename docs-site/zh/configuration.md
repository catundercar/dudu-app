# 配置与环境变量

大多数设置都在应用里（网关、推送、偏好设置）。本页列出 dudu 使用的文件夹和读取的环境变量。

## 文件与文件夹

| 内容 | macOS | Windows |
| --- | --- | --- |
| **台账**：项目、线程、对话、记忆 | `~/.dudu`（见[下文](#台账位置)） | `%USERPROFILE%\.dudu` |
| **网关状态**：`config.json`、`devices.json`、`pairing-state.json`、`push-config.json`、`push-seen.json` | `~/.local/share/dudu/gateway/` | `%USERPROFILE%\.local\share\dudu\gateway\` |
| **dudu 安装的运行时**：Python（`python/`、`venv/`）、Git（`git/`）、下载缓存 | `~/.local/share/dudu/` | `%LOCALAPPDATA%\dudu\` |
| **Herdr Core**（由 dudu 安装时） | `~/.local/bin/herdr-core`（以及 `hc` 链接） | `%LOCALAPPDATA%\Programs\herdr-core\` |
| **启动日志** | `~/Library/Application Support/dev.dudu.app/startup.log` | `%LOCALAPPDATA%\dev.dudu.app\startup.log` |
| **守护进程日志**（`service print` 生成的 launchd 服务） | `~/Library/Logs/dudu-daemon.log`、`dudu-daemon.err.log` | 无 |

网关文件夹刻意放在台账之外。在 macOS 和 Linux 上，它以 `0700` 权限创建，其中的文件为 `0600`。设备令牌只以 SHA-256 哈希保存。

语言、主题和桌面端缩放比例由应用自己保存。

### 台账位置

dudu 按以下顺序选择台账文件夹：

1. `$PM_HOME`（已设置且不为空；会展开 `~`）；
2. `~/.claude/pm`（如果它是文件夹，且与 `~/.dudu` 不是同一个位置）；
3. `~/.dudu`。

`dudu-daemon status` 会显示正在使用哪一个。Herdr Desktop 和 PM 技能使用同样的规则，所以它们共用一个台账。

台账中的 `config.json` 还保存默认界面语言：`{"lang": "zh"}` 为中文，否则为英文。在应用里用 `中文 | EN` 切换后，以你的选择为准。

## 环境变量

### 运行时读取

| 变量 | 使用者 | 作用 |
| --- | --- | --- |
| `PM_HOME` | 应用、守护进程、`pmlib` | 台账文件夹（见上文） |
| `DUDU_GATEWAY_DIR` | 应用、守护进程 | 用它代替 `~/.local/share/dudu/gateway/` 作为网关状态文件夹 |
| `DUDU_HC_AUTO_INSTALL` | 应用、守护进程 | 设为 `0`、`false` 或 `no`：机器上没有 Herdr Core 时不自动安装内置版本（dudu 改用应用包内的那份） |
| `DUDU_PYTHON_VENV` | 应用、守护进程 | 优先尝试的 Python 虚拟环境（`bin/python3`，Windows 上为 `Scripts\python.exe`） |
| `DUDU_PMLIB_PATH` | 应用、守护进程 | 包含 `pmlib` 包的文件夹，优先于内置版本使用。用于对着 `pmlib` 源码开发 |
| `DUDU_WEB_DIST` | 应用、守护进程 | 已构建的网页界面文件夹（包含 `index.html`），由网关提供给手机浏览器 |
| `HERDR_APP_BIN` | 应用 | Herdr Desktop 的 `herdr-app` 命令路径（见[远程机器](./remote-machines#herdr-desktop)） |
| `CLAUDE_HOME`、`CODEX_HOME`、`PI_CODING_AGENT_DIR` | `pmlib`（设置 PM） | Claude Code、Codex、pi 的目录，代替 `~/.claude`、`~/.codex`、`~/.pi/agent` |

在 macOS 上，桌面端会从你的登录 shell 读取 `PATH` 和 `PM_HOME`，所以写在 shell 配置文件里即可。其他变量必须出现在应用或守护进程启动时的环境里；对守护进程来说，可以写在 shell 里或服务定义中。

### 由 dudu 设置

dudu 为临时会话启动的 shell 会带上 `DUDU_QUICK_ID`（会话 ID）和 `DUDU_QUICK_SANDBOX`（它的工作目录）。

### 仅构建时使用

`DUDU_HC_BIN` 和 `DUDU_PMLIB_SRC` 会改变打包脚本内置的内容。见[从源码构建](./build-from-source#内置运行时)。

## 网关设置

网关的 `config.json` 保存是否启用、监听地址（默认 `127.0.0.1`）、端口（默认 `7341`）、公网地址和主机名。可以在应用里（**手机配对与网关** 标签页）或用 `dudu-daemon serve` 的参数修改；见 [iPhone 与 iPad](./mobile) 和[无界面守护进程](./daemon)。
