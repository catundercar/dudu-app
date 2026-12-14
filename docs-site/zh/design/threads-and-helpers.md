---
title: "线程 worker 与 helper：怎么显示、活多久"
editLink: false
---

# 子 agent：Herdr 中线程 worker 与临时 helper 的呈现和生命周期

::: info 调研报告（译文）
这是 dudu 仓库里一篇调研报告的中文译文，英文原文在 [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/research/agents-helpers.md)。当前状态：**已实现**。它记录的是写作时的调研和结论，部分内容可能和当前实现不同，使用方法以其他文档为准。文中的「PM」就是协调者。
:::

> **背景**：本报告研究 dudu 的两类子 agent——返回提交的线程 worker，和返回书面结论的临时 helper——在 Herdr 中如何显示、如何挂到父级下、如何管理生命周期；同时分析协调者会话轮换后，worker 为什么会从 Herdr 的 Agents 列表里「消失」。写于 2026 年 11 月。
> **状态**：**已实现。** helper 命令（`pm.py helper start|done|wait`）和协调者席位（`pm.py seat`，让 worker 和 helper 在轮换后仍挂在父级下）都是在本报告之后实现的。下文的证据和分析保留撰写时的原貌。
> 任何编码 agent（Claude Code、Codex、pi、agy……）都可以担任协调者、worker 或 helper；下文只在讨论某个 agent 特有的行为时才点名具体 agent。

## 摘要

### 一、worker 为什么会消失（实测）

1. **按设计，worker 就没有面板。** 早期每个 worker 都作为普通标签页打开在协调者的 Space 里，没有父子层级；后来 dispatch 改为通过 `--parent <manager> --outlive-parent --no-notify` 把 worker 作为协调者终端的子 agent 启动。在 Herdr 中，子 agent 不占窗格：它只以缩进子行的形式出现在侧边栏 Agents 列表里、位于协调者下方，点击后打开的是 `peek` 浮层，而不是面板。
   - dispatch 借用 Herdr 的子 agent 机制，纯粹是为了在视觉上把 worker 嵌套到协调者下面，同时关掉了子 agent 作为 helper 时的两个默认行为：随父级一起结束（由 `--outlive-parent` 关闭），以及把完成通知输入到父终端（由 `--no-notify` 关闭）。
   - 「打开一个真正的面板，同时仍标记为子 agent」，在 Herdr 里叫 *kept sub-agent*（被保留的子 agent）：它有自己的标签页，同时仍嵌套在父级的树里。dudu 已经支持这种方式，只需在 `config.json` 中设置 `"tabs": {"new_tab": true}`（默认关闭）。
2. **协调者轮换后，之前的 worker 在树里无处可挂。** Herdr 的 Agents 树只会在当前拥有窗格的 agent 下面生长。
   - `pm.py rotate` 会把协调者迁到一个新终端。旧终端先经 `terminal.park` 收起（这一步会去掉它的 `herdr.space` 和 `herdr.tab` 标签），然后被结束。
   - 轮换前派发的 worker，其 `parent` 仍指向那个已退役的终端，而 `hc` 不支持在创建后修改终端的父级。结果是这些 worker 从 Agents 侧边栏和 `herdr-app ls` 里都消失了——尽管它们仍在正常运行。受控复现确认了这一行为。
3. **`pm-list` 的一次功能倒退。** `pm-list` 曾短暂带有一段逻辑，把轮换前的 worker 重新显示在当前协调者下面；后来又整个去掉了 worker 行，理由是 Herdr 自带的 Agents 列表已经把 worker 嵌套在协调者下面——这个假设在轮换之后就不成立了。因此，轮换前的 worker 在侧边栏里哪儿都找不到，只能在项目视图和看板中通过台账记录看到；根据代码阅读，在那里点击它们会 peek 到当前协调者的标签页上（未在实际环境中验证；见 §5）。
4. **把侧边栏收窄成细条时，Agents 列表中的所有子行都会被隐藏**（实测 Herdr 自带的 `agents` mod 在窄模式下的行为）。正常宽度的侧边栏不受影响。

**另一项影响设计的实测发现：** 在 Herdr 应用里关闭协调者的窗格或标签页，会结束它下面的所有 worker——`--outlive-parent` 拦不住，因为应用层的 `pane.close` / `terminal.kill` 会明确地把终端连同它的子 agent 一起结束。关闭 worker 自己的标签页也一样：不弹确认，worker 和它的 helper 都会被结束。只有 core 层的结束（`hc kill`，`rotate` 用的就是它）会让 `--outlive-parent` 的子级继续存活。

### 二、推荐设计（一句话版）

只用一套底层机制：每个子 agent 都是启动它的那个 agent 的 `hc` 子终端，并带有身份标签。两种角色在行为上的所有差异，都直接取决于**它交回什么**：

- **线程**交回的是**提交**：它拥有一个 worktree 和一个台账任务，要经过审查和合并，一直存活到 `retire`。
- **helper** 交回的是**一份书面结论**：它没有分支，以只读方式运行，不创建台账任务，把笔记交给启动它的 agent，并在父 agent 结束时随之结束。

层级完全依靠 `hc` 的 `parent` 关系——这要求**协调者的终端保持不变**：轮换只替换终端里的进程，从不替换终端本身（下文称为**协调者席位**）。受控实验确认：在同一个终端里，一个程序退出、下一个程序启动时，`--outlive-parent` 的 worker 和普通 helper 都会继续存活，并仍挂在它下面。

### 三、迁移：三个线程

1. **线程 1——协调者席位（Python）：** 轮换不再让 worker 在 Agents 树中成为孤儿。
2. **线程 2——`pm.py helper`（Python）：** 协调者和 worker 都能启动有数量上限、有时限的 helper。
3. **线程 3——UI（mods）：** `pm-toast` 能识别 helper；看板上的线程卡片显示折叠后的 `"N helpers"` 计数；如果选择按需打开标签页，再加上「以标签页打开」和「收起」图标。

线程 1 和线程 2 可以并行；线程 3 在线程 2 之后。详见 §3。

### 四、待拍板的决定

1. **worker 面板如何打开**（选项见 §4.1）。推荐 **(b)**：默认只是树中的一行，在项目视图或看板中点击时升级为标签页，并提供「收起」图标把它折回成一行。选项 **(a)** 今天就能试用：在 `~/.claude/pm/config.json` 中设置 `"tabs": {"new_tab": true}`（派发时立即打开标签页，同时保持嵌套在协调者下面）。
2. **把轮换改为席位模式。** 新旧会话不再重叠，会有几秒钟没有活跃的协调者；如果新会话启动失败，就回退到恢复上一个会话（Claude Code 和 Codex 支持）。
3. **worker 启动 helper 前是否需要协调者批准。** 推荐：不需要批准，每个 worker 最多同时运行 3 个 helper，默认使用 `light` 档位。

---

## 1. 证据

实验环境：一个隔离的 `hc` core（`HC_SESSION`）搭配一个隔离的 Herdr 应用实例（与 `tests/render_check.py` 中的 `Check` 一致），在一份复制出来的台账上运行仓库里的 mods 和 `pm` 布局。替身 agent 是通过 OSC 7501 上报状态的 shell 脚本（`ESC]7501;state=<s>:app=<a>BEL`——冒号分隔的键值对；`hc` 会忽略分号分隔或只有状态词的写法）。所有测试进程和状态目录事后都已清理。

| 步骤 | 操作 | 观察结果 |
| --- | --- | --- |
| A | 协调者在一个标签页中；按 `dispatch` 的方式启动两个 worker（`--parent <manager> --outlive-parent --no-notify`）；在一个 worker 下启动两个普通 helper | Agents 侧边栏中出现三级树：`manager → worker → helper`。`herdr-app ls` 只在协调者的 `sub_agents` 下列出 worker；helper 不出现在 `ls` 中，但会画在 Agents 树里 |
| A2 | 用 `herdr.space` + 一个新的 `herdr.tab` 启动一个 worker（`tabs.new_tab` 路径）；对另一个运行 `terminal.keep {place:"tab"}` | 两者都成为完整的标签页，同时仍在协调者的 `sub_agents` 中（有窗格的子 agent） |
| B | 把侧边栏宽度缩到细条（`76`） | 只有拥有窗格的 agent 仍然可见；所有子行都消失 |
| C | 对一个 worker 执行 `terminal.peek` | 在当前标签页上方打开一个浮动的 peek 浮层 |
| D | 复现 `rotate`：用旧终端的 space/tab 标签启动新终端，`pane.swap`，对旧终端 `terminal.park`，然后 `hc kill` | `park` 之后，旧终端只剩 `pm.retired` 和 `where`；轮换前的 worker 和 helper 在 `hc` 中仍然存活，但从 `herdr-app ls` 和 Agents 侧边栏中消失；轮换后的 worker 正常嵌套在新协调者下面 |
| E | 通过 `terminal.keep right` 并加上协调者标签页的标签，把一个孤儿 worker 显示出来，然后 `terminal.park` | `keep` 和标签页标签都会把它变成协调者标签页里的一个分屏窗格（它的 helper 也一并回来），但两个以上的分屏会把标签页挤满，并在 Agents 中出现重名行；`park` 会去掉 `herdr.*` 标签，再次把它隐藏 |
| G | 在一个终端里第一个程序退出、第二个程序启动（`sh -c 'A; exec B'`，与协调者当前的 `zsh` 包装方式一致） | 终端 ID 不变；`--outlive-parent` 的 worker 和普通 helper 仍然存活，并嵌套在它下面 |
| F | 用 `--rm` 启动 helper；父级运行 `hc wait --children all` | `wait` 返回 `{"terminal":"<terminal>","status":"done","ended":true}`；helper 终端已被移除（`not_found`）；父终端里没有被输入任何内容——结论必须通过文件而不是 `hc` 传递 |
| F | 对一个 worker 执行 `hc kill` | 它的普通 helper 随之结束 |
| F1 | 关闭协调者的窗格（`pane.close`） | 协调者下的 `--outlive-parent` worker 及其 helper 全部结束 |
| F2 | 对协调者运行 `terminal.kill` | 与 F1 相同 |
| H | 关闭一个 worker 的标签页（`tab.close`，不带 `confirmed`） | 立即关闭，没有确认浮层（`overlays` 为空）；worker 和它的 helper 都结束 |

对一个在用工作区做的只读快照（`hc ls`、`hc get`、`herdr-app ls`）与受控实验结果一致：轮换后的 worker 作为子行出现在当前协调者下面，而轮换前的 worker 仍指向已死亡的 `pm.retired` 终端，在 Herdr 中哪儿都看不到。在另一个活跃项目里，一个协调者下面有十几个 worker——其中好几个同时占着子行和标签页，它们自己的子 agent 也同时占着子行和标签页——标签栏的膨胀一目了然。

代码和文档依据：
- Herdr 自带的 Agents 列表（观察到的行为）：树只会在拥有窗格的 agent 下面生长；侧边栏收窄成细条时，不绘制子行。
- Herdr 的 mod 文档（`herdr-app` 自带的 `AGENTS.md`；见 <https://herdr.dev>）指出：子 agent 属于其父终端所在的标签页，自己不占窗格；结束一个终端（`terminal.kill`）会同时结束它的子 agent。
- `hc schema` 没有提供修改终端父级的方法；core 文档说明 `parent` 只在启动时设置一次。

## 2. 设计

### 2.1 从需求出发

- 用户需要看到谁在干活、谁卡住了，好奇时能点进去看——但不必给每个 agent 都常驻一块屏幕。
- 协调者需要 worker 的报告（目前写入台账，并通过 `deliver` 推送）。
- 谁启动了 helper，谁就需要拿到它的结论。用户很少需要读 helper 的原始输出，但应该能看到 `"2 helpers running"`，并能在日志中审计过去的 helper。
- 两种子 agent 角色的根本区别在于**它们返回什么**——提交还是文字——下表的每一行都由这一点推出：

| 维度 | 线程 worker | helper |
| --- | --- | --- |
| 交付物 | 分支上的提交 | 写在文件里的结论 |
| worktree / 分支 | 专属的 worktree 和分支 | 无；在调用方的目录中以只读方式运行 |
| 台账足迹 | 完整的任务 JSON（与现在相同） | 不创建任务；在调用方的任务（或协调者的登记记录）里追加一条记录：名称、终端、开始/结束时间戳、输出文件、状态 |
| 审查 / 合并 | 由协调者审查并合并 | 不审查，也不进合并队列；由启动它的 agent 直接评估结论 |
| 谁能启动 | 协调者（`pm.py dispatch`） | 协调者或线程 worker（`pm.py helper start`）；helper 不能再启动嵌套的 helper |
| `hc` 父级 | 协调者席位终端（`--outlive-parent --no-notify`） | 启动它的终端（默认生命周期：随父级结束） |
| 存活时间 | 直到 `retire` | 以下情况先到者为准：结论已收取、父 agent 退出、超时 |
| 交付物接收方 | 协调者（`pm.py update` → 事件日志 → `deliver`） | 启动它的 agent（§2.4） |
| 标签 | `task=<id>` | `helper.of=<task-id or pm-<project>>`、`helper=<name>` |
| 桌面通知 | 屏蔽（`notifications-pm-only`） | 屏蔽 |
| 在 Herdr 中 | Agents 树中协调者下的子行；标签页策略见 §4.1 | 位于调用方下一级的子行；点击打开 `peek`；从不打开标签页 |
| 在看板上 | 线程卡片（与现在相同） | 调用方卡片上的折叠徽标：`"2 helpers running"` |

- **如果 helper 需要改代码怎么办？** 那它的交付物就是提交，也就成了线程：具体来说是一个子线程（`--parent <task>`），从父线程的分支切出、再合并回父线程的分支，并且只能由协调者派发（合并队列归协调者管）。worker 想要并行改代码时，通过台账向协调者提出。
- **为什么 helper 不进任务列表**：它们不产出需要审查或合并的东西；把它们列成任务只会让看板变乱，并虚增等待计数。
- **为什么 helper 仍要记入台账**：为了可审计。谁跑过、用的什么档位、结论落在哪里，都应该能在线程日志中看到；文件是事实来源，`hc` 只回答某个终端当前是否还活着。

### 2.2 统一了什么

`dispatch` 和 `helper start` 共用一个启动终端的函数，参数为角色、父终端、档位、brief 和标签。档位和 agent 可执行文件复用 `worker_argv`，所以 Claude Code、Codex、pi 和 agy 都能作为 helper 运行；brief 注入复用 `send_when_ready`。角色只决定三件事：`hc run` 的生命周期标志（`--outlive-parent` 和 `--no-notify`）、终端标签，以及台账条目写到哪里。

整个设计只依赖 `hc`（`run`、`parent`、`label`、`wait`、`send`）、OSC 7501 状态上报、普通文件，以及任何 agent 都能运行的 shell 命令。

只有会话恢复（席位回退、`adopt`、`reattach`）依赖特定 agent 的能力：`find_session` 目前能定位 Claude Code 和 Codex 的会话记录，对其他种类的 agent 则平滑降级为根据 `handover` 或任务 brief 启动一个新会话（功能不受影响，只是会丢失没有写入日志的会话内上下文）。没有任何部分依赖某个 agent 私有的内部子 agent 工具（比如 Claude Code 的 `Task` 工具）；agent 仍可以自由地用它做 dudu 看不到的快速本地查询。`pm.py helper` 用于需要可见性、需要显式收取结果或需要不同模型档位的工作。

### 2.3 协调者席位：在轮换中保住父子层级

由于 `hc` 只在创建时设置一次 `parent`，而 Herdr 只从拥有窗格的终端开始生长 Agents 树，要保住层级，就必须**永不替换协调者终端**。

**机制**

- 在协调者终端里把 `pm.py seat <project>` 作为前台包装程序运行——它占据的正是目前 `zsh -lic '"$@"; exec "$0" -li'` 所在的位置，而不是一个后台守护进程。
- 这个循环负责运行 agent 会话；进程退出时，如果存在 `projects/<slug>/next-session.json`，就在同一个终端里用交接提示启动下一个会话；否则和现在一样，落回交互式 shell。
- `pm.py rotate` 写入 `handover.md` 和 `next-session.json`，然后在后台启动 `end-session`（仿照现在的 `end-retired`：等当前轮次和所有后台 shell 任务结束，再结束 agent 进程——从不结束终端）。
- 如果新会话在 `N` 秒内退出，或始终没有进入活跃状态，可恢复的 agent 会自动恢复上一个会话（`claude --resume <id>`、`codex resume <id>`）；不可恢复的 agent 则根据 `handover.md` 启动新会话，并在项目对话中追加一条通知。

**好处**

- 每个 worker 和 helper 在轮换前后都保持完全相同的 `parent` 终端（已在步骤 G 中于 `hc` 层验证）。
- 协调者的终端 ID 成为项目在本机上的稳定地址，通知、焦点跳转和 peek 不再出现目标漂移。
- 可以删掉约数百行双终端机制（`start_in_place`、`take_place`、`pane.swap`、`terminal.park`、`pm.retired`、`never_started`），以及 `pm-list`、`pm-dash`、`pm-project` 和 `pm-toast` 中 `focusPlan` 里针对已退役协调者的变通处理（读取侧的兼容会短期保留，直到旧终端自然淘汰）。

**代价**

- 新旧会话不再重叠，轮换期间会有几秒钟没有活跃的协调者；这段间隙里在协调者标签页中敲下的按键会落到席位包装程序里，要么缓存给下一个会话，要么丢弃。
- Herdr TUI 的轮换（`rotate_herdr`）不在本文范围内。

**考虑过但否决的方案**

- 在 `pm-list` 里根据台账数据自己画一棵 worker 树：重复了 Herdr 的 Agents 列表（`pm-list` 是有意缩减为只显示协调者的），而 Herdr 自己的 Agents 列表仍然不完整。
- 轮换时把每个活跃 worker 结束掉，再在新协调者下恢复：会打断正在执行轮次的 worker；只适合一次性迁移时处理空闲的孤儿 worker（`adopt`）。
- 让每个线程都在自己的标签页中打开：worker 能保持可见，但轮换后层级仍会被拍平成顶层行（见步骤 D 的观察）。

### 2.4 把 helper 的结果交回调用方

- `helper start` 预先分配一个确定的输出路径：`<ledger>/projects/<slug>/helpers/<caller-task-or-pm>/<name>.md`。
- 生成的 brief 以一条固定指令结尾：把结论写进该文件，然后运行 `pm.py helper done`；这个命令会把台账条目标为完成，并按角色通知调用方：
  - **由协调者启动**：向 `conversation.jsonl` 追加一个事件，走和 worker 报告完全相同的 `deliver` 管道，协调者在下一个空闲轮次就能收到，既不会被阻塞，也不用学习第二种通知渠道。
  - **由 worker 启动**：通过 `hc send` 发送 `"helper X finished; findings at <path>"`，或者让 worker 在 `pm.py helper wait` 上同步阻塞等待。
- `pm.py helper wait [--all|--any]` 封装了 `hc wait --children`，同时核对台账状态和输出文件、执行超时，并通过 `hc kill` 结束已完成的 helper 进程（缓冲区历史仍可通过 `hc read` 读取）。因为 `hc wait` 只报告 `done`/`ended`，不带正文，结论始终通过输出文件传递。
- 如果 helper 结束了自己的轮次却没有运行 `done`（`hc` 把它从 `working` 状态切出），`wait` 仍会收取结果——有输出文件就读文件，没有就退而读取终端的最后几十行。

### 2.5 资源限制与防失控

- **并发上限**：每个调用方最多同时运行 3 个 helper（`helpers.max`），整个项目最多同时运行 10 个线程 + helper（`helpers.project_max`）；超出的启动请求会被拒绝，并列出当前正在运行的项。
- **超时**：默认 30 分钟（`helpers.timeout`）。由于没有后台守护进程，清理工作顺带在 `helper start`（先回收已过期的同级 helper）、`helper wait` 以及日常的 `pm.py status` / `wait` 调用中进行，把过期的运行标为 `timeout`。
- **孤儿**：
  - helper 是普通的子终端，不可能比父终端活得更久（已验证：结束 worker 或关闭它的标签页，都会结束它的 helper）。
  - 席位终端固定后，worker 不会再因轮换变成孤儿。如果用户关闭了席位标签页本身，Herdr 也会结束它下面的 worker（步骤 F1/F2），台账会把这些任务标为「已关闭，可重连」，供 `pm.py reattach` 使用。
- **嵌套深度**：上限为 `manager → thread → helper` 或 `manager → helper`；`helper start` 会拒绝带有 `helper.of` 标签的调用方。
- **成本**：helper 默认使用 `light` 档位，档位和运行时长都记入台账。

### 2.6 用户如何看到它们

- **Herdr 侧边栏 Agents 列表**：渲染原生的三级 `manager → thread → helper` 树（步骤 A）；`seat` 上线后，不会再被轮换打断。窄侧边栏隐藏子行是上游 Herdr 的行为，保持不变。
- **标签页（面板）**：见 §4.1。
- **dudu 看板和项目视图**：
  - 线程卡片显示折叠后的 helper 数量和优先级最高的状态（`"2 helpers running"`），悬停时列出名称和结果文件，点击时 peek。
  - 中央的协调者卡片显示由协调者直接启动的 helper。
  - helper 从不增加「等你」或未结线程的计数。
- **通知**：`pm-toast` 目前只在终端带有 `task` 标签、或其直接父级带有 `pm` 标签时屏蔽通知（`mods/pm-toast/model.js` 中的 `isWorkerNotice`）。由 worker 启动的 helper 两个条件都不满足。
  - Herdr 会为没有窗格的子 agent 发出完成通知（`pm-toast` 当初加上 worker 屏蔽正是为此），所以除非 `isWorkerNotice` 也检查 `helper.of` 并沿 `parent` 链向上查找，否则由 worker 启动的 helper 很可能会弹出桌面通知。

## 3. 从现状出发的路径

**步骤 0——改代码之前的手动恢复。**
- 目前，仍在运行的轮换前 worker 只能从项目视图的线程行打开（peek 到协调者的标签页上）。
- 如果放着不管，它们在 `retire` 之前都不会回到 Agents 树里。
- 协调者空闲时，可以先 `hc kill`，再运行 `pm.py reattach <task>`，把其中一个恢复到树里（这要求旧终端已经不存在；它会在当前协调者下的一个新子终端中恢复 Claude Code / Codex 会话）。

**线程 1——协调者席位（Python，`hard`）。**
- 范围：`pm.py seat`、`next-session`、`end-session`、启动失败回退；`claim` 和 `start` 在席位中启动协调者；升级一个现有的非席位协调者时，`rotate` 执行最后一次旧式切换；`pm.py adopt <task>` 把空闲的孤儿 worker 挪到席位下（恢复 Claude Code / Codex 会话，对不可恢复的 agent 则先提示）；保留读取侧对 `pm.retired` 的处理；补充 `test_pm` 覆盖。
- 验证：在隔离的 core 上实际运行，复现步骤 G。
- 结果：worker 在轮换前后都嵌套在协调者下面，协调者标签页里也不再短暂闪出分屏窗格。

**线程 2——`pm.py helper`（Python，`standard` 或 `hard`）。**
- 范围：`start`、`done`、`wait`、`ls`、`stop`；台账条目；并发上限和顺带执行的超时；终端标签；更新 `SKILL.md` 和参考文档，说明何时用 helper、何时用子线程；补充 `test_pm` 覆盖。
- 需要和台账写入安全那项工作配合：helper 记录存放在任务 JSON 上，`change_task` 可用后应改走它。
- 结果：helper 出现在 Agents 树中的 worker 下面，并在线程日志中留下结构化条目。

**线程 3——UI（mods；需要 `render_check.py`）。**
- 范围：让 `pm-toast` 认识 `helper.of`；在 `pm-project` 和 `pm-dash` 的线程卡片上显示折叠的 helper 徽标；如果 §4.1 选 (b)，在线程上加「以标签页打开」（`terminal.keep {place:"tab"}`）和「收起」（`terminal.park`）图标。
- 排期：和「已关闭，可重连」那一块 UI 搭配起来做很自然。
- 结果：卡片上出现 `"2 helpers running"` 徽标，任何线程都能一键升级为真正的标签页，再一键收回。

顺序：线程 1 和线程 2 改的是 `pm.py` 中互不相交的函数，可以并行（后合并的那个负责 rebase）；线程 3 在线程 2 之后。如果 §4.1 选 (a)，线程 3 中的「以标签页打开」/「收起」图标就换成：把 `tabs.new_tab` 的默认值改为开启，并在任务进入 `review` 时自动收起标签页。

## 4. 待拍板的决定

### 4.1 worker 面板如何打开

| 选项 | 行为 | 优点 | 缺点 |
| --- | --- | --- | --- |
| (a) 派发时立即打开标签页，嵌套在协调者下 | 相当于现在开启 `tabs.new_tab`，可选在提交 `review` 时自动收起成一行 | 最直接地满足「打开一个标记为子 agent 的面板」 | worker 多了标签栏会很挤；点标签页上的 `×` 会立即结束 worker，没有确认（步骤 H） |
| (b) 默认只是一行，点击时以标签页打开（**推荐**） | 起初在 Agents 和看板上都只是一行；在看板或项目视图中点击线程，会把它升级为获得焦点的标签页；「收起」图标可以把它折回去而不结束它 | 标签栏里只有你正在查看的东西；层级保持完整 | 需要点一下才能得到完整面板；在 Herdr 自带的 Agents 列表里点击子行，打开的仍是 `peek`（它自带一个「保留为标签页」按钮） |
| (c) 维持现状 | 只有一行 + `peek` 浮层 | 不改 UI | 保留现在「worker 好像看不见」的别扭感 |

### 4.2 把轮换改为席位模式

如果采纳：新旧会话不再重叠（留下几秒钟的短暂空档）；如果新会话启动失败，就回退到恢复会话或 `handover`。
关于架构约束：`pm.py seat` 只在协调者终端打开期间运行，占据的正是目前交互式 `zsh` 包装程序所在的进程位置——不监听端口，不管理其他项目，终端一关就退出——因此它符合 dudu「不用后台守护进程」的规则，不过仍值得明确确认一下。
如果否决：保留双终端轮换，并接受轮换前的 worker 会从 Herdr 的 Agents 树中掉出，只能通过项目视图和看板访问。

### 4.3 worker 是否可以不经协调者同意就启动 helper

推荐：无需事先批准即可启动，每个 worker 最多 3 个 helper，使用 `light` 档位，并记入台账。更严格的做法是要求 worker 先通过台账申请 helper，由协调者批准。

附注（不需要拍板）：在 Herdr 中关闭协调者的标签页，会结束它下面的所有 worker。这是 Herdr 中 `pane.close` / `terminal.kill` 的固有语义；dudu 的处理方式是把这些任务在看板上显示为「已关闭，可重连」。

## 5. 未验证事项

- 调查期间没有截取面向用户的实际截图；轮换后 worker 在 Agents 树中的可见性，是根据布局状态、`herdr-app ls` 和隔离复现确定的，对在用工作区的查询严格限定为只读（`herdr-app ls`、`herdr-app status`、`hc ls`、`hc get`）。
  - worker 看起来「不见了」还有一个实际原因：窗口高度较小、其他侧边栏 mod 又占用了纵向空间时，Agents 列表的视口可能缩到只有几百像素，打开的 agent 很多时就需要滚动。
- 在看板或项目视图中点击轮换前的孤儿 worker 会 peek 到当前协调者的标签页上，这一点是从 `focusPlan` 源码推断的，没有实际测试。
- Herdr 是否会为 worker 启动的、没有窗格的 helper 弹出原生通知，是从 `pm-toast` 代码推断的，没有实际触发。
- 席位机制已在 `hc` 层验证（在一个终端里替换前台进程会保留子级层级），但 `pm.py seat` 本身——切换前后的提示投递、各类 agent 的恢复行为——还有待在线程 1 中实际测试。
- 点击标签页上可见的 `×` 按钮，是否与 `herdr-app do tab.close` 走完全相同的路径，是通过命令 API 测试的，而不是模拟鼠标点击。
