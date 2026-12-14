# 无界面守护进程

`dudu-daemon` 不需要桌面端就能运行远程网关和推送通知。适合只能通过 SSH 访问的机器，或者想在关掉 `dudu.app` 时网关仍然在线。它与桌面端和 Herdr Desktop 共用台账（`~/.dudu`）和 Herdr Core（`hc`），所以你可以继续在电脑上工作，同时用手机处理待办。

## 获取

- **macOS（Apple Silicon）**：从 [GitHub Releases](https://github.com/catundercar/dudu-app/releases) 下载 `dudu-daemon-macos-aarch64.tar.gz`。
  ```sh
  tar -xzf dudu-daemon-macos-aarch64.tar.gz
  ./dudu-daemon --version
  ```
  这个二进制没有签名。如果 macOS 拦截它，用 `xattr -d com.apple.quarantine dudu-daemon` 清除下载标记。
- **Windows x64**：同一个发行版中的 `dudu-daemon-windows-x64.exe`。
- **其他系统**（Linux）：从源码构建，见[从源码构建](./build-from-source#无界面守护进程)。

## 依赖

守护进程不内置运行时。同一台机器上需要有：

- **Herdr Core（`hc`）**，查找方式与桌面端相同。
- **Python 3.9+ 和 `pmlib`**。它会通过 `DUDU_PMLIB_PATH`、能导入 `pmlib` 的 Python、dudu 安装在 `~/.local/share/dudu/` 下的运行时，或 **设置 PM** 创建的技能目录（例如 `~/.claude/skills/pm/scripts`）找到 `pmlib`。

运行 `dudu-daemon doctor` 查看它找到了什么。

## 命令

```text
dudu-daemon serve [--host 127.0.0.1] [--port 7341] [--public-origin <url>] [--name <hostName>]
dudu-daemon pair [--url <base_url>] [--name <hostName>] [--json]
dudu-daemon status [--json]
dudu-daemon doctor [--json]
dudu-daemon push status [--json]
dudu-daemon push set [options]
dudu-daemon push test [--json]
dudu-daemon devices ls [--json]
dudu-daemon devices revoke <id>
dudu-daemon service print [--host …] [--port 7341] [--public-origin …] [--name …]
dudu-daemon --version
dudu-daemon --help
```

参数也支持 `--flag=value` 的写法。

### `serve`

启动网关，一直运行到你按 <kbd>Ctrl</kbd>+<kbd>C</kbd>（或收到 `SIGTERM`）。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `--host` | `127.0.0.1` | 监听地址。想让其他设备连入，用 Tailscale 地址（`100.x.y.z`）或局域网地址 |
| `--port` | `7341` | 端口，1–65535 |
| `--public-origin` | 无 | 守护进程在隧道或反向代理后面时的公网 `https://` 地址 |
| `--name` | 电脑名 | 在已配对设备上显示的主机名 |

传入的值会保存到网关配置，下次（`serve`、`pair` 和 `service print`）继续使用。启动时会打印监听地址、推荐的配对地址，以及找到的 Tailscale 和局域网地址：

```text
dudu-daemon v0.1.0 listening on http://100.x.y.z:7341 (hostName: studio-mac, pairedDevices: 1)
recommended endpoint: http://100.x.y.z:7341
```

::: warning
网关是明文 HTTP，相当于这台机器的遥控器。只在信任的网络上绑定非回环地址，优先使用 Tailscale 或 WireGuard，不要在共享网络上绑定 `0.0.0.0`。见[安全](./security)。
:::

### `pair`

生成一个一次性的 8 位配对码（5 分钟内有效），并连同供手机扫描的二维码一起打印：

```text
Scan with iPhone Camera to pair with dudu:

  ▄▄▄▄▄▄▄ …

  Pairing Code (5m):  1234 5678
  Host Name:          studio-mac
  Gateway URL:        http://100.x.y.z:7341
  Deep Link:          dudu://pair?url=…&code=12345678&name=studio-mac
  Web Fallback URL:   http://100.x.y.z:7341/?mobile=1&pair=12345678
```

- `--url <base_url>` 在配对码中放入另一个网关地址（例如隧道的 `https://` 地址）。
- `--name <hostName>` 为这次配对指定主机名。
- `--json` 改为打印 `code`、`formattedCode`、`expiresAtMs`、`baseUrl`、`hostName`、`uri` 和 `webUrl`。

如果保存的网关配置仍绑定 `127.0.0.1` 且未配置 `--public-origin`，`pair` 会拒绝生成手机不可达的回环配对码，除非显式传入 `--url`。

`pair` 会把配对码写入网关状态，正在运行的 `serve`（或桌面端的网关）都能接受它。手机端的步骤见 [iPhone 与 iPad](./mobile#_3-配对)。

### `status` 与 `doctor`

两者都打印一份摘要：台账文件夹及其来源（`$PM_HOME`、`~/.claude/pm` 或 `~/.dudu`），`hc` 及其版本、存活终端数和已连接的远程机器，使用的 Python 和 `pmlib`，未关闭和阻塞的任务数，网关是否响应健康检查，已配对设备，推送设置，以及（macOS 上）空闲时间和锁屏状态。`doctor` 还会针对缺失项给出警告和提示。`--json` 以 JSON 输出同样的数据。

### `push`

`push status`、`push set` 和 `push test` 管理推送通知。全部参数见[通知推送](./notifications#用-dudu-daemon-设置)。

### `devices`

```sh
dudu-daemon devices ls             # ID、NAME、PAIRED_MS、LAST_SEEN_MS
dudu-daemon devices revoke <id>    # 该设备的令牌立即失效
```

`ls` 也可以写作 `list`；`revoke` 也可以写作 `rm`。

### `service print`

打印一份在登录时运行 `dudu-daemon serve` 的服务定义，使用已保存的设置加上你传入的参数：

- **macOS**：launchd 代理（`dev.dudu.daemon`），加载即启动，退出后自动重启，日志写到 `~/Library/Logs/dudu-daemon.log` 和 `~/Library/Logs/dudu-daemon.err.log`。
- **Linux 及其他系统**：失败时自动重启的 systemd 单元。

它只负责打印，不会安装任何东西。以 macOS 为例：

```sh
dudu-daemon service print --host 100.x.y.z > ~/Library/LaunchAgents/dev.dudu.daemon.plist
launchctl load ~/Library/LaunchAgents/dev.dudu.daemon.plist
```

在 Linux 上，把输出保存为用户单元（例如 `~/.config/systemd/user/dudu-daemon.service`），再用 `systemctl --user enable --now dudu-daemon` 启用。

没有 Windows 服务定义。

## 守护进程与桌面端

两者从同一个状态文件夹（`~/.local/share/dudu/gateway/`）提供同一个网关，因此已配对设备和推送设置是共用的。两者默认都用端口 `7341`，同一个端口只运行一个网关。桌面端的托盘会显示网关是否在运行，以及是内置网关还是独立守护进程。
