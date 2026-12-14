# 远程机器（SSH）

dudu 可以在你通过 SSH 访问的其他电脑上（例如一台 Linux 编译机或第二台 Mac）运行项目和 Agent，并和本机项目放在一起显示。这依靠 Herdr Core 的 machine 功能：dudu 自己不建立 SSH 连接，它向 `hc` 查询你添加的机器，并通过 `hc` 在那里执行命令。

## 添加机器

机器用运行 dudu 的那台电脑上的 Herdr Core 添加：

```sh
hc machine add build-box                 # ~/.ssh/config 中的一个 Host
hc machine add you@100.x.y.z             # 用户@地址
hc machine add you@100.x.y.z:2222        # 带端口
hc machine ls                            # 列出已添加的机器
```

`hc machine add` 可以在对方没有 `hc` 时把它复制过去（`--install`），也可以用 `--name` 指定名称。机器要求重新登录时，运行 `hc machine login <name>`。其余子命令（`update`、`rename`、`rm`）见 `hc machine --help`。

::: tip
**Machines** 对话框的空状态提示运行 `hc remote`，实际命令是 `hc machine add`。
:::

## 远程机器需要什么

- **POSIX shell**（macOS 或 Linux）。dudu 在那里用 `sh` 执行命令。
- **`pmlib`**：可以是 `~/.local/share/dudu/venv/bin/python3`、`python3 -m pmlib`，或 `~/.claude`、`~/.codex`、`~/.pi/agent` 下的 PM 技能（由 **设置 PM** 或 `pmlib` 安装器安装）。找不到时 dudu 会报「pmlib or pm.py not found on remote machine」。
- 想在那台机器上运行的**编程 Agent**，在那台机器上安装并登录。
- **Git**，用于 diff。

## 应用中的机器

侧边栏底部的 **Machines** 打开 **Machines 节点与同步**，显示本机和每台远程机器及其状态：

| 状态 | 含义 |
| --- | --- |
| **在线** | 可以访问，它的项目和终端会显示出来 |
| **连接中…** | `hc` 正在连接 |
| **需登录** | 运行 `hc machine login <name>` |
| **不可达** | `hc` 连不上，并显示原因 |

**立即同步** 刷新所有机器。**本机环境** 打开本机的[运行环境检测](./quick-start#运行环境检测)。

## 在远程机器上工作

- **新建项目**：有远程机器时，对话框会出现 **目标机器**。选好机器后，用它的目录浏览器添加那台机器上的文件夹。
- **命名与分组**：远程条目带有机器名，例如终端 `build-box/t7`、项目 `build-box/<project>`。桌面侧栏与移动端首页均支持在 **状态** / **机器** 分组之间切换（自动记住选择）；看板和收件箱的筛选里也有 **主机** / **远端** 选项。
- **远程可用的功能**：协调者及其线程、项目状态、diff（**改动**）、记录、读取文件，以及附件（你添加的文件会用 `hc put` 发送到远程终端）。
- **临时会话** 也可以在远程机器上运行：在机器选择器中选它即可。
- **手机上**：远程项目会出现在收件箱中（**远端** 筛选）。

如果远程的 `pmlib` 太旧、无法管理工作区文件夹，dudu 会提示「请更新 *机器* 上的 pm.py 以管理关联文件夹。」

## Herdr Desktop

如果装了 Herdr Desktop，dudu 还会为远程项目创建的 Herdr Space 和 PM 标签页命名。如果 `herdr-app` 命令不在 `PATH` 上，也不在 `/Applications/Herdr.app` 里，请设置 `HERDR_APP_BIN`。
