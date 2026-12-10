# 编程 Agent

dudu 本身不调用任何 AI 模型，也不需要 API key。真正干活的是你自己安装并登录的编程 Agent 命令行工具。dudu 在 Herdr Core 终端里启动它们，并替你读取和输入。

## 支持的 Agent

| Agent | dudu 运行的命令 | dudu 中的模型预设 |
| --- | --- | --- |
| **Claude**（Claude Code） | `claude` | 默认 (Opus)、Opus、Sonnet、Haiku |
| **agy**（Antigravity） | `agy` | 机器默认 |
| **Codex** | `codex` | 默认、gpt-5、gpt-5-codex、o3 |
| **pi** | `pi` | 默认、opus、sonnet、gpt-5 |
| **Gemini** | `gemini` | 默认、2.5 Pro、2.5 Flash |
| **OpenCode** | `opencode` | 默认、opus、sonnet、gpt-5 |

不用预设也可以直接输入别的模型名。以上任何一个都可以担任项目的协调者；worker 线程用哪个 Agent，由协调者派发时决定。

## 你需要做的

1. **安装 Agent 的命令行工具**，让它的命令（`claude`、`codex`、`agy` 等）出现在运行它的那台机器的 `PATH` 上。在 macOS 上 dudu 会从你的登录 shell 读取 `PATH`，并额外查找 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin` 和 `~/.cargo/bin`。
2. **登录**：在终端里运行一次 Agent，完成它自己的登录流程。dudu 没有自己的登录。以后如果 Agent 需要重新登录，dudu 会显示「PM 需要在终端重新登录鉴权」；点 **打开终端** 在里面登录即可。
3. **在 dudu 中设置 PM**（见[快速上手](./quick-start#设置-pm)）。这会把 PM 技能复制到 Claude Code、Codex 和 pi 的技能目录，并添加它们的 hooks（Claude Code：`settings.json`；Codex：`hooks.json`）。

如果缺少某个 Agent，用它启动临时会话时会报错「agent CLI `<command>` for kind `<kind>` was not found on PATH」。

在 **新建项目** 对话框中，如果 dudu 找不到某个 Agent 的配置目录，它会变灰并提示「本机未检测到配置目录」。这项检查覆盖 Claude Code（`~/.claude` 或 `CLAUDE_HOME`）、Codex（`~/.codex` 或 `CODEX_HOME`）和 pi（`~/.pi/agent` 或 `PI_CODING_AGENT_DIR`）。

Agent 使用的是你自己的账号。它们向各自服务商发送什么，由服务商的条款约束，与 dudu 无关。

## 选择 Agent 和模型

- **协调者**：创建项目时选择 **协调者 Agent** 和 **模型（可选）**。之后可以在项目菜单 → **切换 PM 模型 / Agent** → **交接并切换** 中修改。当前工作会被中断。
- **Worker**：每个线程用哪个 Agent 和档位由协调者决定，dudu 会在线程上显示（「档位：…」）。
- **临时会话**：选择一个引擎预设（**自动 (主机默认)** 使用主机的默认设置）。
- **顾问**：可选的跨模型只读顾问（见[桌面端](./desktop#顾问)）。

## Agent 终端里的提示

Agent 有时会停在交互界面上。dudu 每隔几秒读取一次协调者的终端，并告诉你它在等什么：

| 横幅 | 含义 |
| --- | --- |
| PM 正停在终端提问对话框上 | Agent 提了一个问题（见下文） |
| PM 正等待终端里的权限确认 | 工具权限确认 |
| PM 正停在终端目录信任确认框上 | Agent 询问是否信任该目录 |
| PM 正停在终端升级提示框上 | 升级提示 |
| PM 正停在终端钩子或 MCP 审批框上 | hook 或 MCP 服务器审批 |
| PM 需要在终端重新登录鉴权 | 需要重新登录 |
| PM 遇到了配额或限流提示 | 限流或配额 |
| PM 的 API 请求出错或中断 | Agent 的 API 请求失败 |
| PM 终端里有未发送的草稿，清掉或发完后会自动送达 | 终端里有尚未发送的文字 |

横幅上会给出相应的按钮：**允许 / 确认**、**取消（Esc）**、**跳过更新**、**打断当前步骤** 和 **打开终端**。

### 提问卡片

当 Agent 用它自带的提问工具（Claude Code 的 `AskUserQuestion`、Codex 的 `request_user_input`、agy 和 pi 的 `ask_question`）提出选择题时，dudu 会把它变成一张[提问卡片](./index.md#提问卡片)。你的选择会被输入到 Agent 的终端里，dudu 会先核对屏幕再提交。信任、权限、MCP 和 hook 对话框永远不会被当作问题来回答，它们使用上面的横幅按钮。

### 审批

有些操作走的是台账的审批机制（标为 **操作审批**、**高危审批** 或 **极高危审批**）。你可以 **批准** 或 **拒绝**；极高危审批需要你输入一个确认码。涉及凭据的审批只能在桌面端或本地终端批准；在手机上仍然可以拒绝。
