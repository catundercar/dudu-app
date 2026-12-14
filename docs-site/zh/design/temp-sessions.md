---
title: "临时会话：不需要工作区的 Agent"
editLink: false
---

# 无工作区直开 Agent（No Workspace / Quick Agents）架构与交互设计

::: info 设计文档
这是 dudu 仓库里的设计文档，原文在 [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/no-workspace-agent.md)。当前状态：**已实现**。它记录的是写作时的方案和取舍，部分内容可能和当前实现不同，使用方法以其他文档为准。文中的「PM」就是协调者。
:::

> **关联任务**：`#413 dudu-agent-no-workspace-cursor-no-repo`  
> **状态**：**已实现。** `pm.py quick` 全套命令、空闲 12 小时自动关闭终端、`__no_workspace__` 的 Token 归属已于 2026-11-29 实现；dudu-app 中的入口叫「临时会话 / Temp Sessions」，Herdr mod 里仍叫「无工作区 / No Workspace」。  
> **适用范围**：`dudu`（Layer 0 `pmlib` + Herdr GPUI mods）、独立镜像包 `pmlib`、`dudu-app`（iOS 收件箱 + Desktop 客户端 + `dudu-daemon`）  
> **配套 2× 高清视觉稿（`3160 × 3980`）**：[`./no-workspace-agent-mock.png`](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/no-workspace-agent-mock.png)（已同步至项目 Library `docs/`，点击下图可全屏放大查阅）

![dudu 无工作区直开 Agent（No Workspace / Quick Agents）2× 高清架构与交互视觉稿](https://raw.githubusercontent.com/catundercar/dudu/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/no-workspace-agent-mock.png)

---

## 0. 第一性原理洞察：为什么 `#375` 的「0 文件夹 Project」不等于 `No Workspace`？

我们在 [`#375 project-multi-folder-remote.md`](./remote-projects) 中已支持创建关联 `0` 个文件夹的正式 Project（如 `project-e`、`project-d`）。但在真实高频使用中，用户像使用 Cursor `No Repo` 一样随手掏出手机或敲快捷键提问时（例如：*“帮我查下 `remote-a` 机 Docker overlay2 为什么满了并清理无用镜像”*、*“写个一次性 Python 脚本算一下这份 CSV 的周留存”*、*“对比两套消息队列吞吐并起草个新产品原型草稿”*），**0 文件夹 Project 在产品心智与底层 Harness 拓扑上都并非正确原语**：

| 维度 | 正式 Project（含 0 文件夹 Project） | 无工作区 Agent（`No Workspace` / `QuickSession`） |
| :--- | :--- | :--- |
| **前置仪式感** | **立项仪式**：需先起项目名、选常驻 Manager、分配 1:1 专属 Herdr Space、写 `pms/<slug>.json` 并常驻侧栏与收件箱主列表 | **零前置配置（Zero-Ceremony）**：选 `无工作区`（默认记忆上次机器与模型档位）→ 打字发送 → 立即进入独立对话 |
| **Harness 执行拓扑** | **协调双跳（`User -> PM -> Worker -> PM`）**：PM 会话受 `lean_pm`（默认裁剪 MCP/浏览器）与 `pm.slow_cmd_guard` 约束，简单问题也需走 `handover -> dispatch -> report` 两跳中转，双倍首包延迟与双倍上下文开销 | **直连单跳（`User <-> Direct Agent`）**：`1 QuickSession = 1 独立编码 Agent`，保留完整交互工具链（Shell / Python / Web / MCP / 个人记忆 `recall`），单跳秒级响应、支持多轮自由追问 |
| **并发与目录边界** | 项目共享一套 `conversation.jsonl` 与项目记忆；0 文件夹下多条 `--here` 线程共用 `projects/<slug>/` 易互覆写同名脚本 | **每会话独立空沙箱（`~/.dudu/quick/<id>/work/`）**：多条无工作区会话完全并行、互不串味、绝不污染用户 `$HOME` |
| **生命周期与归宿** | 长期演进的项目资产，在侧栏 `PM` 列表与 `Projects` 看板长期占有一席之地 | **即用即走 + 可转正**：90% 一次性结案归档，10% 聊出长期价值时一键 **「转为正式项目 / 绑定文件夹」** |

> [!IMPORTANT]
> **核心架构结论**：`No Workspace` 的本质不是“少填一个路径的新建项目表单”，而是与「多角色编排型 Project」互补的**轻量直连单 Agent 会话原语（Direct Ephemeral-to-Promotable Agent Session）**。它在不牺牲跨机（`Local` / `ssh:remote-a`）、问题卡拍板、转写流渲染与 Token 统一记账的前提下，把启动摩擦降到 **0**。

---

## 1. 现状代码审计与可复用资产盘点

在引入新概念前，先核查 `pmlib`、`dudu-app` 与 Herdr `mods` 现有链路中的阻塞点与可直接复用的底层基础设施：

| 模块与代码位置 | 现状实现与隐式绑定假设 | 对 `No Workspace` 的影响与复用路径 |
| :--- | :--- | :--- |
| **iOS 收件箱与快捷栏**<br>`dudu-app/src/components/mobile/MobileHomeView.tsx` | 1. 底部快捷胶囊仅在 `activeRows.length > 0` 时渲染（空主机无入口）；<br>2. 展开 Sheet 顶部仅遍历 `activeRows`（正式 PM），左下角静态写死 `activeHost?.name`，无法切 `Local / ssh:remote-a` 或选模型；<br>3. 发送写死 `pmExec(['project', 'send', slug, ...])`。 | 1. 底部胶囊常驻（`0` 项目主机默认指向 `无工作区`）；<br>2. 快捷栏胶囊首项置顶 `[ ◌ 无工作区 ]`，选中时底部左区变为轻量 `[ 机器 ⌄ ]` + `[ 模型档位 ⌄ ]`；<br>3. 新增独立 `No Workspace` 列表页与直连对话模式。 |
| **Agent 会话转写读取**<br>[transcripts.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/agents/transcripts.py)<br>[views/project.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/views/project.py) | `Sessions` 已完整支持 **`Claude Code`、`agy`、`Codex`**（`#410` 已合入 `CodexSessions`）的分页 `turns()`、`context_tokens()` 与 `QUESTION_TOOLS`（`AskUserQuestion` / `ask_question` 等）结构化提取；但 `cmd_project_session` 目前强校验 `task_id`。 | **100% 复用 `Sessions` 转写解析器**：只需在 `quick` 命令层把 `session.json` 记录的 `agent_session` 喂给同一套 `reader.turns()`，即可零重复实现三引擎富文本流、工具折叠胶囊与问题卡渲染。 |
| **终端投递与单打字员锁**<br>[workers/send.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/workers/send.py)<br>`pmlib/messaging/typist.py` | 每个 `hc` 终端通过 `Endpoint` + `TypistLease` 串行排队打字，自动检测 `started_turn` 与卡屏提示（`classify_stuck_screen`）。 | **100% 复用 `TypistLease` 投递管线**：多轮追问直接复用 `worker_endpoint(term)` 排队打字；若终端已休眠退出，先走 `--resume` 拉起新终端再投递。 |
| **Agent 档位与 CLI 注册**<br>[agents/base.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/agents/base.py)<br>[agents/profiles.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/agents/profiles.py) | 已内置 `claude / agy / codex / pi` 四大运行时及 `config.json` 自定义 `profiles`（如 `light / standard / hard`、`neon-medium / carbon / opus`）。 | **直接复用 `profiles` 与 `AGENT_KINDS`**：UI 提供 `Auto`（读取目标机默认 profile）及常用引擎/档位切换，无需维护第二套模型表。 |
| **跨语言状态与远端同步**<br>[views/state.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/views/state.py)<br>[state.schema.json](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/contracts/state.schema.json) | `pm-nav` 单一写入 `cache/remote-states.json`，聚合 `Local` 与各已连接 `hc` 远端机器的 `pm.py state` 快照；`contracts/README.md` 允许在不升 `contract_version` 的前提下新增可选顶层字段。 | 在 `pm.py state` 新增可选字段 `"quick_sessions": [...]`（同步更新 schema 与脱敏 golden 夹具），`Local + ssh:remote-a` 跨机状态同步**零新增轮询链路**即可自动贯通。 |
| **Token 统计归因漏斗**<br>[views/tokens.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/views/tokens.py) | `_build_project_index` 目前仅扫描已注册 `pms/*.json` 的关联目录与 `worktree_home`；散落在外的独立会话不会被纳入 `scopes`，导致全局今日用量漏计。 | 将 `<PM_HOME>/quick` 纳入扫描 `scopes`，注册虚拟归因桶 `slug = "__no_workspace__"`（展示名 `No Workspace / 无工作区`），实现全局脉冲总账严丝合缝且支持按桶下钻。 |

---

## 2. 第一性原理底层模型对比：方案 A vs 方案 B

针对底层架构，我们从 Harness 机制出发严格对比两种候选模型：

- **方案 A（明确推荐）：独立一等公民 `QuickSession`（无工作区直连会话）**  
  存储于 `<PM_HOME>/quick/<id>/`，每条对话直接对应 1 个运行在独立沙箱 `work/` 下的后台 `hc` Agent 终端（无 PM 二传手、不建 Herdr Space、不混入 `pms/` 与 `tasks/`），支持多轮直聊、空闲休眠自动 `--resume`，以及一键 `Promote to Project` 转正。
- **方案 B（备选对照）：系统内置隐式 0 文件夹 `General / No Workspace` 项目**  
  预置一个隐藏或置顶的 `pms/_no_workspace.json`（`folders: []`），每条无工作区对话作为其下属的一条 `Task` 线程（无论经由常驻 PM 转发 **B1**，还是跳过 PM 直接写 `tasks/nw-*.json` **B2**）。

### 2.1 八维深度对比

| 评估维度 | 方案 A：独立一等公民 `QuickSession`（推荐） | 方案 B1：隐式项目 + 常驻 PM 协调 | 方案 B2：隐式项目 + 无 PM 伪装 `Task` |
| :--- | :--- | :--- | :--- |
| **1. 首响延迟与 Token 成本** | **最优（1 跳直连）**：用户输入直达执行 Agent，零 `handover` 与 `dispatch` 中转开销，保留完整 MCP/搜索能力 | **差（2 跳中转）**：每次简单提问都需唤醒 PM 派单再转述，慢且多烧一倍 PM 上下文 | **良（1 跳）**：跳过 PM，但需构造假 `brief` 绕过派单检查 |
| **2. 多会话并发与目录隔离** | **天然隔离**：每会话独占 `~/.dudu/quick/<id>/work/`，10 个并发会话各自写 `main.py` 零冲突，且 `claude_folder(cwd)` 1:1 精确锚定 transcript | **串味 + 覆写**：单条 `conversation.jsonl` 混杂所有无关话题；0 文件夹 `--here` 共享同一目录互踩文件 | **需打补丁**：`Task` 默认要么要 Git `worktree`，要么 `--here` 共用项目根，仍需额外造子目录字段 |
| **3. 会话状态机契合度** | **纯净对话态**：`working -> idle / blocked -> archived`，回答完自然停在 `idle` 等用户下一轮追问，支持随时续聊 | **重度研发态**：强制走 `in_progress -> review -> done` | **语义错配（致命）**：`tasks/*.json` 被 `StallWatcher`、未提交 `--commit` 告警、`review` 折叠、`merged_today` 看板强耦合，每处都要加 `if not no_workspace` 特判 |
| **4. Herdr 桌面 Space 纯净度** | **零污染**：后台 `hc` 终端带 `quick=<id>` 标签，不创建 Herdr Space；需要看 PTY 时按需 `peek` 弹窗 | 占用 1 个常驻 `_no_workspace` Space 及 PM 标签页 | 易与常规 Task 终端列表混淆 |
| **5. 离线恢复与空闲驻留** | **无感 `--resume`**：PTY 空闲超时回收后，用户再发消息自动凭 `agent_session.id` 在原 `work/` 续接会话 | PM 常驻占内存；子 Worker 结束后默认退休，不适合隔天随手追问 | `Task` 关闭后重开走 `reattach/escalate` 逻辑，交互厚重 |
| **6. 界面心智与组件复杂度** | **精准减法**：对话流 + 轻量 `Scratch Files` 产物抽屉（无冗余 `Board / Changes Diff / Library` 空壳） | 被迫展示单流 PM 聊天框 + 右侧多线程抽屉，违背 Cursor `No Repo` 直觉 | 线程详情带无意义的 `[Conversation \| Log \| Changes]` 三栏切换 |
| **7. Token 统计与预算可见性** | 独立归入 `__no_workspace__` 聚合桶，计入全局今日脉冲且不撑爆项目排行榜；转正时历史 `session_id` 原地迁入新项目 | 全部混在 `_no_workspace` 项目下，转正单条对话时难以从共享 PM 账本剥离成本 | 同左，需按单 `Task` 拆账迁移 |
| **8. 升级转正（Promote）能力** | **丝滑升维**：单会话独立拥有完整 `work/` 目录与纯粹上下文，1 秒原地升级为独立 `Project`（1:1 Space）或挂载至已有目录 | 多话题混在同一 PM 流与 `memory/` 中，无法干净拆出某一次探索独立立项 | 需把伪 `Task` 逆向拆解提升为 `PM` 注册表 |

### 2.2 架构拓扑示意（方案 A）

```mermaid
flowchart LR
    subgraph Clients["多端统一入口（零前置配置）"]
        IOS_BAR["iOS 收件箱快捷栏\n[◌ 无工作区] + [机器 ⌄] + [档位 ⌄]"]
        IOS_PAGE["iOS 独立无工作区页\n会话列表 + 底部常驻 Composer"]
        DESK_NAV["Desktop / Herdr 左栏\n◌ Quick Agents (+ ⌘⇧N)"]
    end

    subgraph Harness["Layer 0: pmlib QuickSessions 服务（Local 或 hc exec --on remote-a）"]
        QS_SVC["pm.py quick\nstart | send | ls | session | stop | archive | delete | promote"]
        SANDBOX["独立空沙箱\n~/.dudu/quick/<id>/\n├── session.json\n├── prompts.jsonl\n├── attachments/\n└── work/  (cwd)"]
        TYPIST["messaging.typist\n单打字员锁 + 离线自动 --resume"]
        SESSIONS["agents/transcripts.py\nClaude / agy / Codex 统一 Turns + 问题卡"]
        TOKENS["views/tokens.py\n__no_workspace__ 独立归因桶"]
    end

    subgraph Runtime["herdr-core 执行层（零 Space 污染）"]
        HC_TERM["后台直连 Agent 终端 hc:tXX\nlabels: quick=<id>, dudu.role=quick\n(保留 MCP / Web / Shell / 个人记忆)"]
    end

    subgraph Promote["一键升维闭环"]
        PROJ["正式 Project (pms/<slug>.json)\n1:1 Herdr Space + PM 接手沙箱产物与上下文摘要"]
    end

    IOS_BAR --> QS_SVC
    IOS_PAGE --> QS_SVC
    DESK_NAV --> QS_SVC
    QS_SVC --> SANDBOX
    QS_SVC --> TYPIST --> HC_TERM
    HC_TERM -.->|写入原生 transcript| SESSIONS
    SESSIONS --> TOKENS
    QS_SVC -.->|quick promote| PROJ
```

---

## 3. Harness 层全链路详细设计（基于推荐方案 A）

### 3.1 盘上目录结构与跨语言契约

#### 1) 沙箱目录布局（`<PM_HOME>/quick/<id>/`）

`Home`（`pmlib/home.py`）新增 `home.quick`（`~/.dudu/quick`）与 `QuickSessionFiles(home.quick / qid)`：

```text
~/.dudu/
└── quick/
    └── q-20261129-8f3k/
        ├── session.json        # 会话唯一权威状态（Layer 0 原子写 + 锁）
        ├── prompts.jsonl       # 用户发送记录（msg_id 幂等去重、乐观渲染、pi 兜底）
        ├── settings.json       # 按需生成的轻量 Claude/Codex 沙箱权限配置
        ├── attachments/        # 移动端/桌面端随消息上传的截图与附件
        └── work/               # Agent 进程真实启动 cwd（初始为空目录）
```

**为什么必须采用「每会话独立空目录 `quick/<id>/work/`」作为 `cwd`？**
1. **彻底保护 `$HOME`**：若在 `~` 启动 Agent，工具链（文件树扫描、`@` 索引、`CLAUDE.md` 向上探测、`rg` 默认搜索）会扫遍用户的个人目录（桌面、文稿、密钥配置），既慢又有隐私与误改风险；独立空目录 `work/` 天然命中安全隔离边界。
2. **多会话并行零冲突**：两个 Quick Agent 同时生成 `script.py`、`report.md` 或拉取临时参考代码时完全隔离，且用户在对话页的 `Scratch Files` 抽屉里看到的文件 100% 就是本轮会话的干净产出。
3. **O(1) 确定性 Transcript 映射**：Claude Code 按 `claude_folder(cwd)` 分目录存储会话文件；独占 `work/` 意味着无需启发式猜测即可 1:1 锁定该会话的底层 transcript，即便进程被强杀也能瞬间找回会话 ID 进行 `--resume`。

#### 2) `session.json` 记录结构

```json
{
  "id": "q-20261129-8f3k",
  "title": "排查 remote-a 机 Docker overlay2 磁盘占满与日志清理",
  "title_source": "auto",
  "status": "idle",
  "profile": "carbon",
  "kind": "agy",
  "model": "carbon",
  "effort": "high",
  "terminal": "t2",
  "pane": "hc:t2",
  "cwd": "<ledger>/quick/q-20261129-8f3k/work",
  "agent_session": {
    "kind": "agy",
    "id": "00000000-0000-4000-8000-000000000001",
    "path": "<agent-home>/antigravity-cli/brain/00000000-0000-4000-8000-000000000001/.system_generated/logs/transcript.jsonl"
  },
  "prior_sessions": [],
  "turn_count": 3,
  "scratch_files_count": 2,
  "question": null,
  "created_at": "2026-11-29 00:12:04",
  "updated_at": "2026-11-29 00:16:42",
  "last_active_ms": 1795929402000,
  "archived_at": null,
  "promoted_to": null
}
```

#### 3) `pm.py state` 契约扩展（兼容 `contract_version: 1`）

遵循 [`pmlib/contracts/README.md`](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/contracts/README.md) 规范，在 `state.schema.json` 顶层新增**可选数组字段** `"quick_sessions"`（不破坏旧消费方，`contract_version` 保持 `1`）：

- 返回全部未归档（及最近 `N=20` 条已归档供折叠计数）的 `QuickSessionEntry`，并由 `views/state.py` 实时融合：
  - `hc` 终端实时状态（`working` / `blocked` / `idle`）；
  - `sessions.context_tokens(agent_session)` 上下文用量；
  - `work/` 目录非隐藏产物文件数 `scratch_files_count`（O(1) 浅层计数，上限 50）。
- 远端机器（如 `remote-a`）的 `pm.py state` 输出经由现有的 `remote-states.json` 自动同步到本机，`mergeMachineStates` 将远端项归一化为 `id: "remote-a/q-..."`、`machine: "remote-a"`。

---

### 3.2 启动协议、工具权限与无感续接（Start / Send / Auto-Resume）

#### 1) CLI 子命令面（`pm.py quick ...`）

所有端（iOS Gateway、桌面端 Tauri、Herdr GPUI mods）统一经由 Layer 0 CLI / RPC 操作，严禁前端直接写盘：

```bash
# 1. 一步创建沙箱、拉起直连 Agent 并投递首条消息（<150ms 返回 JSON，后台异步打字不阻塞 UI）
pm.py quick start --text "帮我查下 Docker overlay2 为什么满了" \
  [--profile carbon | --kind agy --model carbon --effort high] \
  [--attachment /path/to/img.png ...] [--msg-id <client_msg_id>] [--json]

# 2. 向已有无工作区会话发送追问或问题卡答复（若 PTY 已休眠退出，自动 --resume 原地唤醒）
pm.py quick send <id> --text "把超过 14 天的悬空镜像清掉，保留基础镜像" \
  [--question <ask_key>] [--attachment ...] [--msg-id <client_msg_id>] [--json]

# 3. 读取分页对话转写流（复用 Sessions.turns，合并 prompts.jsonl 乐观消息与沙箱文件列表）
pm.py quick session <id> [--before <offset> | --after <offset>] [--limit 120]

# 4. 会话管理与升维转正
pm.py quick rename <id> "Docker 磁盘清理脚本"
pm.py quick stop <id>                                      # 中断当前轮次或关闭 PTY（保留会话可随时续聊）
pm.py quick archive <id> | pm.py quick unarchive <id>      # 归档（自动停空闲 PTY，保留盘上记录与产物）
pm.py quick delete <id>                                    # 彻底删除 quick/<id>/ 目录（不可逆，UI 二次确认）
pm.py quick promote <id> --name <project_name> [--folder <path> ...] [--keep-quick]
```

#### 2) 直连 Agent 的 Harness 引导与权限边界

与常驻 PM 和研发 Worker 不同，Quick Agent 采用**「全功能交互工具 + 最小沙箱护栏」**策略：
- **不套 `lean_pm`**：保留用户配置的 MCP Servers、Web Search、Python/Bash 执行与图片读取能力，满足调研、写脚本、查日志、画图等开放式需求。
- **不套研发 Git 紧身衣**：不注入 `commits: 1-3` 或 `pm.py update --status review` 要求；Agent 每轮直接自然作答，作答完毕即进入 `idle` 等待下一轮。
- **轻量系统引导前缀（仅首轮注入或通过 `--append-system-prompt` 挂载）**：
  1. 说明当前运行在独立无工作区沙箱 `~/.dudu/quick/<id>/work`（生成脚本、临时数据、报告请直接写在此目录内）；
  2. 未经用户明确指定路径与同意，不要修改现有代码仓库或宿主机系统级配置；
  3. 需要查阅用户个人偏好记忆时可调 `pm.py recall`；需要用户做选择时直接调用原生提问工具（`AskUserQuestion` / `ask_question` / `request_user_input`）。
- **无 Space 后台启动**：调用 `hc spawn` 时传入 `--cwd <work_dir>` 与标签 `--label quick=<id> --label dudu.role=quick`，**不调用 `app_spaces` 创建 Herdr Space**，保持桌面工作区 100% 干净。

#### 3) 休眠回收与多轮无感 `--resume`

- **空闲 PTY 自动回收（防僵尸进程堆积）**：在 `supervisor` / `state` 巡检中，若某条 `QuickSession` 处于 `idle` 状态且距 `last_active_ms` 超过阈值（默认 `12` 小时，可在 `config.json` `quick.idle_ttl_hours` 配置），自动优雅结束其后台 `hc` 终端进程，将内存占用降为 `0`，而 `session.json` 状态仍保持为可续聊的 `idle`（`terminal: ""`）。
- **发消息无感唤醒**：当用户在数小时或数天后打开旧的 `No Workspace` 对话继续发消息时，`pm.py quick send <id>` 检测到终端已不在运行：
  1. 若 `agent_session` 已记录且引擎支持原生恢复（`claude --resume <sid>`、`codex resume <sid>`、`agy --resume <cid>`），直接在原 `work/` 目录拉起恢复会话并投递新消息；
  2. 若引擎不支持原生 resume（如 `pi`），自动从 `prompts.jsonl` 与上次结果拼装紧凑上下文摘要启动新进程续接，并将其旧会话迁入 `prior_sessions` 确保 Token 账本连续。

---

### 3.3 状态流转与收件箱「待拍板」联动

`QuickSession` 仅维护 **4 个清晰生命周期状态**，彻底告别研发流程噪音：

1. **`working`（执行中）**：首条消息发出或追问打入终端后立即置为 `working`；`Stop` 钩子触发或终端状态回到 `idle` 时自动落回 `idle`。
2. **`blocked`（待拍板）**：
   - 当 Agent 调用 `QUESTION_TOOLS`（由 `hooks.py` `hook-pre-tool` 捕获写入 `session.json["question"]`，或由 `Sessions.turns()` 从末尾挂起的 `AskUserQuestion` / `ask_question` 工具调用实时解析），或终端卡在权限确认提示（`classify_stuck_screen`）时，状态置为 `blocked`；
   - **iOS 收件箱一级联动**：处于 `blocked` 的无工作区会话自动浮现在收件箱顶部的 **「待拍板」决策卡组（Triage Deck）** 中，顶部元信息行显示 `● ◌ 无工作区 · remote-a`，用户无需点进二级页面即可在收件箱一键拍板选项！
3. **`idle`（就绪 / 已完成当前轮）**：Agent 已给出回答，随时接受继续追问、预览沙箱产物、归档或转正。
4. **`archived`（已归档）**：从活跃列表收起，若后台仍有存活终端则立即优雅关闭。

---

### 3.4 一键「升级为正式项目 / 绑定文件夹」闭环（Promote & Bind Folder）

当一次随手的 `No Workspace` 探索演变为需要多线程并行开发、长期沉淀 `Library` 与 `Memory` 的正式工程时，`pm.py quick promote <id>` 提供无损升维路径：

1. **输入参数**：项目名称 `--name`（默认预填当前会话标题）+ 可选关联目录 `--folder <path>`（`0..N` 个，支持：
   - **模式 1 · 将沙箱产出迁入新目录立项**：如在沙箱里搭好了原型代码，指定新路径 `<workspace>/new-tool`，自动迁移 `work/*` 并可选 `git init`，随后将其作为关联文件夹创建 Project；
   - **模式 2 · 绑定已有仓库立项**：将已有代码仓关联至新建 Project；
   - **模式 3 · 纯 0 文件夹立项**：直接转为 0 文件夹正式 Project，把 `work/` 下的文档迁入 `~/.dudu/projects/<slug>/docs/`）。
2. **原子交接**：
   - 调用 `ManagerSessions.start` 创建 `pms/<slug>.json` 与 1:1 专属 Herdr Space；
   - 将原无工作区对话的首尾关键轮次与沙箱产物清单写入 `~/.dudu/projects/<slug>/conversation.jsonl` 首条交接摘要（`type: "event", subtype: "promoted_from_quick"`），使新上任的 PM 第一时间掌握完整前情；
   - 将 `session.json` 的 `agent_session` 与 `prior_sessions` 登记进新项目的历史会话集（`taken-in.json` / `retired_sessions`），并在原 `session.json` 标记 `"promoted_to": "<slug>"` + 自动归档。

---

### 3.5 Token 统计唯一归属与零双算保证

在 [`views/tokens.py`](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/views/tokens.py) 中扩展归因索引：

1. **扫描范围（`scopes`）补齐**：将 `<PM_HOME>/quick` 加入默认扫描根，并将所有 `quick/*/session.json` 中记录的 `agy` 会话 ID 注入 `agy_cids`，消除当前散落会话漏计问题。
2. **虚拟聚合桶 `__no_workspace__`**：
   - 未转正的无工作区会话统一归属至 `slug = "__no_workspace__"`（`pm_name = "__no_workspace__"`，展示名根据语言显示 `No Workspace` / `无工作区`）；
   - 在 **iOS 顶栏今日脉冲胶囊（`3.4M · $0.80`）** 与 **Desktop Board Token 分析舱** 中，`__no_workspace__` 自然计入全局总和；在 `By Project` 排行条中作为单独一行展示，点进去即可按单条 `QuickSession`（映射至 `by_task` 视图行）查看每条随手提问各花了多少 Token 与费用。
3. **转正后成本无缝随迁**：一旦某条 `QuickSession` 执行了 `promote` 升级为正式项目 `<slug>`，其会话 ID 在优先级漏斗中自动命中新项目的已登记会话集，历史与后续开销自动划归新项目，**全局严格维持「1 个 transcript 文件最多归属 1 个主体」不变量**。

---

## 4. 跨端交互与高质感视觉规范

### 4.1 iOS 端（`dudu-app` Mobile）：三层渐进零摩擦体验

对照真机现状（`IMG_6527` 收件箱底部快捷栏）与 Cursor `No Repo`（`IMG_6528`），我们在保持 dudu **Calm Monochrome（克制单色微表面 + `paper` 暖白 / `graphite` 深色双主题）** 气质的前提下，打通以下四个核心切面：

#### 1) 收件箱底部快捷栏（Quick Composer Sheet）原位升级
- **收起态常驻**：去掉 `activeRows.length > 0` 门禁——即便主机上还没有创建任何 Project，底部毛玻璃胶囊依然常驻，让新用户配对后第一秒就能发消息跑 Agent。
- **展开态顶部目标胶囊栏**：
  - **首项固定为 `[ ◌ 无工作区 ]`（`No Workspace`）**，右侧紧跟 `1px` 细分割线，再横向排列活跃项目胶囊 `[dudu] [project-b · remote-a] [project-c] [project-d · remote-a]`；
  - 胶囊内使用 `1.5px` 精细虚线圆环图标（象征“未绑定物理目录的自由沙箱”），选中态采用与现有架构一致的高对比实心胶囊（`var(--m-cta-bg)` / `var(--m-cta-ink)`）。
- **展开态底部轻量环境栏（随目标智能变形）**：
  - 当选中**正式项目**（如 `dudu`）时：保持现状极简——左侧 `+` 附件钮与只读主机标签 `本机`，右侧 `[ ↑ ]` 发送；
  - 当选中 **`◌ 无工作区`** 时：底部左区优雅展开两枚无边框微表面胶囊（`height: 30px, borderRadius: 999, background: var(--m-surface-2)`）：
    1. **机器选择胶囊**：如 `[ 🖥 本机 ⌄ ]` 或 `[ ⇄ ssh:remote-a ⌄ ]`（点击弹出紧凑主机单选：本机及所有 `connected` 的 `hc` 远端机器，离线机器灰显说明原因）；
    2. **模型/引擎档位胶囊**：如 `[ ⚡ Auto · Neon ⌄ ]`、`[ A Carbon ⌄ ]`、`[ C Opus ⌄ ]`、`[ X Codex ⌄ ]`（默认记住上次所选，点击弹出轻量档位面板）；
    - 右侧依然是熟悉的 `[ ↑ ]` 实心圆钮，**选完即打字、打完即开跑，全程 0 弹窗跳转**。

#### 2) 收件箱「无工作区」固定聚合入口
- 在收件箱筛选胶囊下方、`项目` 列表上方，设置一行 `52px` 呼吸感聚合入口行（不把零散会话塞进 `项目` 列表造成刷屏）：
  - 左：`◌` 沙箱图标 + 实时状态点（有 `working` 亮绿点，有 `blocked` 亮琥珀点）；
  - 中：**`无工作区`** + 计数微标（如 `3`）；
  - 右：最新动态摘要（如 `1 运行中 · 刚刚 >`，无活跃会话时淡显 `随手开 Agent >`）。
- 同时筛选胶囊栏保持克制：`全部` 视图同时展示待拍板卡组、`无工作区` 聚合行与 `项目` 列表；`远端` 筛选下自动过滤出远端机器（如 `remote-a`）的无工作区会话数。

#### 3) 独立 `无工作区 / No Workspace` 聚合页（对标 `IMG_6528`）
- 点击收件箱 `无工作区` 聚合行滑入：
  - **顶栏**：左 `<` 返回收件箱，右 `🔍` 搜索会话与 `⋯`（一键归档全部空闲会话）；大标题 `无工作区`；
  - **会话列表**：按最近活跃倒序排列每条独立会话，展示状态点、标题、远端机器标（`remote-a`）、引擎微标（`agy · Carbon` / `Claude · Opus` / `Codex`）、上下文用量与相对时间（`24k · 3 分钟`）；支持 iOS 原生左滑 `归档` / `删除`；空状态采用平静留白引导；
  - **底部常驻悬浮 Composer**：左上角内联 `[ ◌ 无工作区 ⌄ ]`（可随时切去别的项目）与 `[ ⇄ ssh:remote-a ⌄ ]`，底部左 `[ + ]` + `[ A Carbon ⌄ ]`，底部右 `[ ↑ ]`——在此页直接输入发送即新开一条独立无工作区会话。

#### 4) 无工作区直连对话页（Direct Agent Conversation View）
- 复用 `MobileConversationView` 的边缘右滑返回、消息气泡滑动引用、代码块高亮与内联 **Question Card 一键拍板**；
- **专属顶栏与轻量产物抽屉**：
  - 顶栏主标题为会话名（点击可重命名），副标题精炼展示 `◌ 无工作区 · ssh:remote-a · agy Carbon · 24k`；
  - 右上角移除项目专属的多线程看板按钮，换为 **`[ 📄 2 ]` 沙箱产物按钮**（当 `work/` 内生成了脚本/报告/图表时浮现数字，点击拉起半屏 `Scratch Files` 预览与导出抽屉）+ **`[ ⋯ ]` 菜单**（内含 **`转为正式项目…`**、**`绑定文件夹…`**、`查看实时终端`、`停止轮次`、`归档`、`彻底删除`）。

---

### 4.2 桌面端（`dudu-app` Desktop + Herdr `dudu` Mods）统一呈现

严格对齐 `#370` 顶栏与左栏克制设计规范（禁止左侧弯弧高亮竖条 AI slop，选中态统一采用微表面柔和填充）：

1. **左栏入口（`Sidebar.tsx` & `mods/pm-nav` + `pm-list`）**：
   - 在顶栏 `Projects` 导航行正下方、`PM` 列表标题上方，新增一行 `32px` 紧凑导航项 **`◌ Quick Agents`**（中文 `◌ 无工作区`）：
     - 右侧默认显示运行中徽章（如绿点 + `2`），鼠标悬停时右侧浮现 `+` 快速新建图标按钮；
     - 支持全局快捷键 **`⌘⇧N`**（Windows `Ctrl+Shift+N`）：无论当前停留在哪个页面，一键切入 `No Workspace` 新建输入框并自动聚焦。
2. **主舞台 `No Workspace` 工作台与直连对话视图**：
   - **新建 / 概览态**：上方为居中宽幅 Composer 卡片（内嵌 `[ 🖥 Local / remote-a ▾ ]` + `[ ⚡ Auto / Profile ▾ ]` + 附件拖拽支持），下方为近期无工作区会话清爽列表（支持状态过滤、归档折叠与搜索）；
   - **单会话对话态**：左侧为主对话流（直接渲染 `Turns` 富文本、工具调用折叠行、`hc:tXXX` 标签与内联问题卡），顶栏右侧提供：
     - `[ 🗂+ Promote to Project… ]` 一键转正按钮；
     - `[ 📄 Files (2) ]` 切换右侧分栏查看/复制 `work/` 沙箱文件；
     - `[ >_ ]` 按需弹出轻量终端小窗查看底层 `hc` 实时屏幕（不切走当前视图，也不创建 Herdr Space）。

---

### 4.3 新增双语文案规范（`STRINGS.en` / `STRINGS.zh`）

| Key | English (`lang = "en"`) | 中文 (`lang = "zh"`) |
| :--- | :--- | :--- |
| `noWorkspace` | `No Workspace` | `无工作区` |
| `quickAgents` | `Quick Agents` | `无工作区` |
| `quickComposerPlaceholder` | `Ask, inspect a host, or write scripts (no folder needed)…` | `直接提问、排查机器或写脚本（无需绑定目录）…` |
| `quickInboxSubtitle` | `n => n > 0 ? \`${n} running\` : 'Start an agent anywhere'` | `n => n > 0 ? \`${n} 运行中\` : '随手开独立 Agent'` |
| `quickEmptyTitle` | `No Quick Agents Yet` | `暂无无工作区会话` |
| `quickEmptyHint` | `Pick a machine and model below, then type to start an isolated agent.` | `选好机器与模型，在下方直接输入即可启动独立沙箱 Agent。` |
| `autoProfile` | `m => \`Auto (${m})\`` | `m => \`自动 (${m})\`` |
| `scratchFiles` | `n => \`Scratch files (${n})\`` | `n => \`沙箱文件 (${n})\`` |
| `promoteToProject` | `Promote to Project…` | `转为正式项目…` |
| `bindExistingFolder` | `Link Folder & Promote…` | `关联文件夹并立项…` |
| `deleteQuickConfirm` | `Delete this session and all files in its scratch folder?` | `确定彻底删除该会话及其沙箱目录内的全部文件？` |

---

## 5. 待拍板决策清单（供用户确认）

在进入代码实施前，以下 **3 项关键架构与交互取舍** 请拍板（每项第一条均为第一性原理推荐方案）：

### D1 · 底层领域模型与执行拓扑
- **[推荐] 方案 A：独立一等公民 `QuickSession`（存于 `~/.dudu/quick/<id>/`，直连单 Agent 无 PM 中转）**
  - 每条无工作区对话独占空沙箱 `work/`，直接对话编码 Agent（保留完整 MCP/搜索/脚本能力，单跳低延迟），支持空闲休眠后无感 `--resume`、不污染 `Projects` 与 Herdr `Spaces`，需要时一键 `Promote to Project` 转正。
- **备选 方案 B：系统内置隐式 0 文件夹 `General / No Workspace` 项目，每条对话作为其下属线程**
  - 复用现有 `pms/` + `tasks/` 表，但需为跳过 PM 或豁免 `Task` 研发状态机（`review` / `commit` / `StallWatcher`）增加大量特判分支，且多话题同处一项目易串味。

### D2 · 沙箱目录（`work/`）生命周期与清理策略
- **[推荐] 方案 A：进程空闲自动休眠（12h 回收后台 PTY），归档保留文件，仅手动「彻底删除」才删盘上沙箱**
  - 后台空闲超过 12 小时自动退出终端释放内存（再次发消息自动 `--resume` 续接），但盘上 `work/` 产出的脚本、CSV、图表默认长期保留，杜绝误删用户临时成果。
- **备选 方案 B：归档满 30 天自动清理 `work/` 沙箱文件（仅保留对话转写记录）**
  - 更省磁盘空间，但若用户回头找一个月前随手生成的脚本或导出数据可能已被回收。

### D3 · 桌面端（`dudu-app` & Herdr `dudu` layout）左栏入口形态
- **[推荐] 方案 A：左栏 `Projects` 正下方固定单行紧凑入口 `◌ Quick Agents / 无工作区`（默认不展开子会话列表，点入右侧主舞台查看或点 `+` / `⌘⇧N` 快开）**
  - 仅占固定 `32px` 高度（右侧显示运行中计数微标），严格遵循 `#370` 左栏极简克制原则，不挤压下方核心 `PM` 项目列表。
- **备选 方案 B：左栏 `Quick Agents` 下方默认内联展开最近活跃的 3 条无工作区会话**
  - 少一次点击切换单条会话，但会占用左栏纵向空间并与 `PM` 列表形成双列表视觉竞争。

---

## 6. 拍板后实施切片建议（Implementation Slices）

用户确认 D1–D3 后，可拆分为 4 个边界清晰、可并行推进的工程切片：

1. **Slice 1 · Layer 0 `QuickSessions` 核心服务、契约与 Token 归因（`dudu` 仓 `pmlib` + 镜像同步）**：
   - 落地 `home.quick`、`QuickSessions`（`start / send / session / stop / archive / delete / promote`）、`hooks.py` 问题卡捕获、空闲 PTY 回收与 `--resume` 唤醒；
   - 扩展 `state.schema.json`（可选 `quick_sessions[]`）与 `views/tokens.py`（`__no_workspace__` 归因桶 + 转正迁移防双算），刷新 golden 夹具并同步 `pmlib` 仓。
2. **Slice 2 · iOS 端无工作区全链路体验（`dudu-app` Mobile）**：
   - 升级 `MobileHomeView` 底部快捷栏（常驻化 + 首项 `◌ 无工作区` + 机器/模型轻量选择）与收件箱 `无工作区` 聚合入口 + 待拍板卡组联动；
   - 新增独立 `MobileQuickSessionsView`（列表 + 底部常驻 Composer）与直连对话模式（含 `Scratch Files` 抽屉与一键 `转为正式项目`）。
3. **Slice 3 · `dudu-app` 桌面端入口与工作台（`dudu-app` Desktop）**：
   - 左栏 `Sidebar.tsx` 新增 `Quick Agents` 入口与 `⌘⇧N` 快捷键，落地主舞台 `No Workspace` Composer、会话对话流与 `Scratch Files` 分栏。
4. **Slice 4 · Herdr 桌面端 Mods 对齐（`mods/pm-nav` + `pm-list` + `pm-project`）**：
   - 同步左栏 `Quick Agents` 入口与主舞台直连会话视图、`>_` 终端小窗联动，通过 `tests/run_checks.py` 与 `render_check` 门禁。
