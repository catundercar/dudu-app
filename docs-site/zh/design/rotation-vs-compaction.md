---
title: "协调者会话：轮换还是上下文压缩"
editLink: false
---

# 协调者会话：轮换与 agent 内置上下文压缩

::: info 调研报告（译文）
这是 dudu 仓库里一篇调研报告的中文译文，英文原文在 [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/research/rotation-vs-compaction.md)。当前状态：**已实现**。它记录的是写作时的调研和结论，部分内容可能和当前实现不同，使用方法以其他文档为准。文中的「PM」就是协调者。
:::

> **背景**：dudu 的协调者是一个长时间运行的编码 agent 会话。在 dudu 最初的设计中，每当协调者的上下文接近约 200k token，dudu 就会结束该会话，并通过 `pm.py handover` 把项目交给一个新会话（即「轮换」）。本报告写于 2026 年 11 月，结合真实台账数据、四个编码 agent 的上下文压缩机制对比，以及一次对照实验，回答一个问题：按阈值轮换是否适合作为日常的上下文管理机制。
>
> **状态**：**已实现。** 200k token 自动轮换已经取消，改为引导式的内置上下文压缩（Claude Code、Codex、pi 的工作集约为 200k–220k，Claude Code 另有 150k 的空闲预压缩），以 `PreCompact` 保留规则和 `SessionStart[compact]` 实时台账同步（`pm.py handover --compact`）为锚点。`pm.py rotate` 现在只用于崩溃、切换模型或 agent，以及用户明确要求的情况（并改用公开的切换通知，不再静默接管）；`pm_sessions` / `pm.py` 已能处理 `isCompactSummary` 和 `compact_boundary` 的 `postTokens`；`handover` 也已精简（踩坑经验只进 worker 简报，保留 `--once` 决策，截断上限放宽到 600 / 400 字符）。

---

## 1. 结论

### 1.1 轮换是好的设计吗？

这个问题可以清楚地拆成两层：

1. **架构不变量「项目的全部事实都在磁盘上，所以协调者会话随时可以替换」是对的，必须保留。**
   项目是一段持久的对话（`conversation.jsonl` + `tasks/` + `decisions.md` + `memory/`）；运行中的协调者进程只是挂在这份状态上的、可替换的执行者。进程崩溃、机器重启、切换模型或 agent CLI（例如从 Claude Code 换到 Codex），以及项目的 `archive` / `restore`，都依赖这一保证。
2. **把「在 200k token 时杀掉活跃会话、再用 `handover` 换一个」当作日常上下文管理，是个错误，应当废弃。**
   - 它把**崩溃可恢复性**和**日常的工作集垃圾回收**混为一谈，好比为了清内存缓存，每隔几小时就重启一次数据库进程。
   - 真实台账日志显示，一个活跃项目一天内轮换了 3 次，每个协调者会话只撑了 39–62 轮（约 5–8 小时）。每次轮换都会让已预热的 prompt 缓存失效，迫使接手的会话重新读文件来重建工作集，还造成了用户能直接感受到的故障：交接时的竞态让 worker 报告丢失且没有告知用户；运行中的 worker 变成孤儿，从侧边栏 Agents 树里消失；用户 prompt 恰好越过 200k 线时，会卡住约 60 秒；TUI 里的后台 `wait` / `watch` 任务失效。为了让用户察觉不到双终端切换，`pm.py` 和四个 UI mod 里累积了 650 多行过渡逻辑和静默轮次机制。
3. **研究过程中纠正了两个最初的假设：**
   - **「pi 和 agy 不能压缩」是错的。** 对照官方文档和已发布版本核实过：Claude Code、Codex、pi 和 agy 都内置了自动上下文压缩和手动 `/compact`。它们真正的差别在于：**1M 上下文模型的默认阈值过高（900k–983k）**，以及**外部 hook 的可控程度不同**（agy 目前既不提供可配置的压缩阈值，也没有 `PreCompact` hook）。
   - **「不加引导的自动压缩就够了」也是错的：压缩必须锚定在磁盘上的事实。** 在对照实验中，不加 hook 的 `/compact` 得分 **5.5 / 8**：它比手写的交接说明更好地保留了口头约定、否决某个方案的理由这类隐性上下文，但把其中一条理由用省略号截断了，而且**在压缩期间外部进程修改了磁盘上的台账时，仍然持有过时的任务状态**。把 `PreCompact`（自定义保留规则）和 `SessionStart[compact]`（压缩后注入磁盘上的实时活跃任务）配合使用，即**引导式压缩**，得分 **8.0 / 8**，总成本比轮换低约 11%。

### 1.2 推荐设计：固定席位 + 引导式压缩 + 事件驱动的会话替换

把协调者的生命周期拆成三个相互正交的层：

| 层 | 机制 | 触发条件 | 解决的问题 |
| --- | --- | --- | --- |
| **1. 容器** | **协调者席位（`seat`）** | 项目启动时创建一次 | 保持终端 ID 不变，worker / helper 树就不会断；替换会话时只换掉终端里的子进程 |
| **2. 日常记忆** | **引导式原生压缩** | 工作集达到约 200k–250k token，或空闲约 55 分钟 | 进程和后台监听保持存活，保留最近几轮原文，把更早的历史压缩到约 15k token，并通过 hook 重新锚定到磁盘上的台账状态 |
| **3. 恢复 / 切换** | **显式替换会话** | **仅限**：(1) 崩溃 / 卡死，(2) 切换模型或 agent，(3) `archive` / `restore`，(4) 用户明确要求 | 在席位内串行重启，配合 `pm.py handover` 干净地跨会话重建，不再用双终端「假装什么都没发生」地切换 |

**各 agent 担任协调者时的上下文策略：**

1. **Claude Code**
   - 去掉 `ROTATE_TOKENS` 轮换提示，并把自动压缩窗口明确限制在 200k（`--autocompact 200k`，或在 settings 中写 `"autoCompactWindow": 200000`），避免 1M 窗口模型一路涨到约 967k，每轮都重读将近一百万个缓存 token。
   - 保留 `"idleCompaction": true`，并设置 `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS=150000`：用户离开约 55 分钟时（就在 1 小时的 prompt 缓存过期之前），Claude 会在后台预先压缩，用户下一轮输入时只需 12–31 ms 就能切换过来。
   - 注册两个轻量 hook：`PreCompact` 输出协调者专用的保留指令（口头定下的约束、否决方案的原因、跨任务的条件性承诺、用户的沟通偏好；丢弃冗长的已提交 diff 和日志）；`SessionStart`（`matcher: "compact"`）运行 `pm.py handover --compact`，只注入活跃 / 阻塞任务的报告和未回答的提问（约 2–3 KB），让摘要始终与磁盘一致。
2. **Codex**
   - 传入 `-c model_auto_compact_token_limit=220000 -c model_post_turn_compact_threshold_percent=80`（优先在轮次结束时压缩，而不是在工具调用链中途压缩），并为 `compact_prompt` / `SessionStart`（`source: "compact"`）接上同样的保留规则和磁盘上的活跃快照。
3. **pi**
   - 设置 `compaction.keepRecentTokens: 20000`，并通过 `compaction.modelOverrides` 把工作集限制在约 220k；可以再挂一个很小的 TypeScript 扩展，在 `session_before_compact` 时注入磁盘上的事实。
4. **agy**
   - 自带 1M 窗口的自动压缩和 `/compact <instructions>`，压缩时后台任务和活跃子 agent 保持存活，但**目前既没有调低阈值的设置，也没有 `PreCompact` hook**。用 agy 担任协调者时，要么接受它的原生阈值，要么在 `Stop` hook 中检查 transcript 的 token 用量，在空闲且超过约 220k 时发送 `/compact <retention instructions>`。

---

## 2. 当时提出的决策

1. **日常上下文管理是否用引导式自动压缩取代 200k 自动轮换？**
   建议采纳，且**已采纳**：Claude Code / Codex / pi 在约 200k–250k 工作集时自动压缩（Claude Code 另有 150k 空闲预压缩），配合 `PreCompact` + `SessionStart[compact]` hook；`pm.py rotate` 只留给手动操作、切换模型或崩溃恢复。把轮换阈值提高到 400k–500k 的方案被否决，因为它仍会定期清掉隐性上下文和 prompt 缓存。
2. **会话确实需要更换时，是否放弃「假装没人换过」的静默交接（`quiet_turn`）？**
   建议：删除 `quiet_turn` / `pm.quiet` / `takeover.json`。会话切换一旦成为少见的运维事件，在项目时间线里发一条公开的系统消息（例如 `"Manager session switched (model change / recovery); resumed from ledger"`）即可，这样就不会再有回复被吞、无声卡住的问题。
3. **精简 `handover` 输出**
   建议：(1) 把 worker 的工程踩坑经验移出协调者的 `handover`，只放进 worker 简报；(2) 修复一个 bug：只要项目里有至少一个记忆文件，`pm.py decide --once` 的条目就会从 `handover` 中完全消失；(3) 放宽活跃的 `review` / `blocked` 任务报告和最近对话轮次的截断上限。

---

## 3. 证据一：轮换的真实成本及其引发的问题

### 3.1 当时的触发与交接流程

- **触发（只在 Claude Code 上生效）**：每次 `UserPromptSubmit` 时，hook 扫描会话 transcript 的末尾，把最后一个主线 assistant 轮次的 `input + cache_read + cache_creation` 加起来，超过 `ROTATE_TOKENS`（默认 200,000）就注入一条 `"time to rotate"` 提醒。
  - **盲区**：只解析了 Claude Code 的 transcript 格式；Codex（`event_msg/token_count`）、pi（`message.usage`）和 agy（planner 响应用量）始终返回 `context_tokens == 0`，也就是说**这三个 agent 上从来没有触发过 200k 轮换**。
- **桌面端双终端切换（`cmd_rotate`）**：
  1. 覆盖 `projects/<slug>/handover.md`（抹掉上一个协调者手写的说明）。
  2. 原地启动一个带静默轮次标记的新会话，写入 `takeover.json`，把旧终端标记为已退役，并更新协调者注册表。
  3. 最多等 60 秒让新会话启动，再启动一个后台 helper 来切换并停放旧窗格；之后最多等 1 小时，让旧会话里的后台 shell 跑完，再把它杀掉。

### 3.2 13 次真实轮换的实测成本

在一个活跃项目上对 13 次真实轮换做的只读测量：

| 阶段 | 首轮接手延迟 | 首轮 API 调用数 | 第 1 轮后的上下文 | 缓存写入 | 缓存读取 | 备注 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 启动精简前（9 次轮换） | 12–165 s（另有一次卡住约 3 h） | 5–49 | 64.7k–100.8k（中位数 77.2k） | 50k–155k | 237k–3.97M | 第 1 轮读取 `handover`、手册和协作文档就耗掉了 200k 预算的约 40% |
| 精简后，无未回答的用户消息 | 7–9 s | 4 | 40k–55k | 23k–34k | 130k–164k | 很快，但把读手册 / 模板推迟到了后续轮次 |
| 精简后，有未回答的用户提问 | **约 60 s** | 15 | 63k | 49k–53k | 815k–818k | 用户消息越过 200k 时，用户要等整整约 1 分钟才能得到回复 |

**隐藏的额外轮次**：`pm.py rotate` 让即将退出的会话静默结束本轮、不输出任何内容，结果 Claude Code 因为输出为空而再次提示，在已经退役的会话里又多烧了一次约 204k token 的请求。

### 3.3 `pm.py handover` 输出的构成

在一个在用项目上运行 `pm.py handover`（共约 26.6 KB）：

| 部分 | 占比 | 暴露的问题 |
| --- | ---: | --- |
| 头部 | 1.3% | 没问题 |
| 记忆（`MEMORY.md`） | **67.0%** | 75 条以上的扁平条目，大多是只跟 worker 有关的单元测试踩坑，每个接手的协调者都要从头读一遍 |
| 决策（`decisions.md`） | **0%** | 只要存在任何记忆，代码就会跳过 `decisions.md`，**于是所有临时的 `decide --once` 约束都从 `handover` 中消失了** |
| 前任协调者的说明 | 7.8% | 完全取决于前任会话记得写下什么；下一次轮换就会被覆盖 |
| 活跃任务 | 17.3% | 每个任务只保留最后 2 行日志，并硬截断到 100 字符，worker 报告末尾的阻塞细节被切掉 |
| 最近对话 | 6.4% | 保留 6 轮，截断到 120 字符（用户）/ 80 字符（协调者）；像 `"sounds good, do that"` 这样的简短回复，丢失了它所批准的提议 |

### 3.4 主动轮换直接造成的事故和代码负担

1. **交接竞态吞掉了给用户的回复。** 在一次真实事故中，即将退出的会话刚收到一份 worker 报告、还没把结果转告用户，就调用了 `rotate`，却在 `handover.md` 里写了 `"just relayed to user"`。几秒之内，接手的会话读到 `handover.md`，结束了它的静默接手轮次。4 秒多之后，前任会话才意识到出错，更新 `handover.md` 已经太迟，它把详细总结打印到了已退役的终端上，被 `Stop` hook 丢弃。两个会话都没有回复用户，冷场了约 1.5 分钟，直到用户追问。
2. **运行中的 worker 反复从侧边栏 Agents 树里消失。** 因为 `hc` 在创建 worker 时就固定了它的 `parent` 终端，旧的协调者终端一退役，所有活跃 worker 都成了孤儿，脱离 Agents 树（一次轮换就一下子孤立了 5 个活跃 worker）。
3. **一长串只因轮换而存在的 bug**：启动提示被吞，导致替换会话空闲了约 1.5 小时；`quiet_turn` 吃掉正常回复；后台任务被提前终止；还专门做了一把延迟投递锁，只为填补轮换时的空档。
4. **已退役的会话仍会触发空闲压缩。** 至少有 6 个已退役的协调者标签页开着的时间够长（约 55 分钟），触发了 Claude Code 的自动空闲压缩：既要为替换会话付费，又要为死掉的会话白白付一次压缩的钱。
5. **跨模块的复杂度**：`pm.py` 和四个 UI mod（`pm-dash`、`pm-list`、`pm-project`、`pm-toast`）里有 650 多行代码，专门用于双终端切换、过滤已退役会话和静默接手。

---

## 4. 证据二：四个 agent 的上下文压缩对比

2026 年 11 月对照官方文档和已发布版本核实：

| 维度 | Claude Code | Codex | pi | agy |
| --- | --- | --- | --- | --- |
| **自动压缩** | 有（阈值 + 在 1 h 缓存过期前的 `idleCompaction`） | 有（轮次中途的 token 上限 + 轮次结束后的百分比阈值） | 有（在工具批次之间检查 + 溢出后重试） | 有（接近上下文上限时自动生成检查点摘要） |
| **手动压缩** | `/compact [instructions]` | `/compact`（TUI 和 app-server RPC） | `/compact [instructions]` | `/compact [instructions]`（TUI 和 `-p`） |
| **1M 模型的默认阈值** | 200k 模型约 200k；**1M 模型约 967k**；`idleCompaction` 在空闲约 55 分钟后、≥200k 时触发 | 约为模型窗口的 90% | `contextWindow - reserveTokens`（默认 16,384）→ 1M 模型上**约 983k** | 接近模型窗口上限 |
| **能否配置更低的阈值？** | **能**：`--autocompact`（最低 100k）、`autoCompactWindow`、`CLAUDE_CODE_AUTO_COMPACT_WINDOW`、`CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` | **能**：`model_auto_compact_token_limit`、`model_post_turn_compact_threshold_percent` | **能**：`compaction.reserveTokens`、按模型配置的 `compaction.modelOverrides` | **不能**：目前没有开放阈值设置 |
| **压缩后保留什么** | 系统提示词（缓存保留）；根目录 `CLAUDE.md`、规则、`MEMORY.md`（从磁盘重新加载）；已调用的技能；最近编辑过的文件；**最近 3–4 条原文消息**；**运行中的后台命令和子 agent**；结构化摘要 + transcript 路径 | 系统指令、`AGENTS.md`、工具定义 + 结构化摘要 | 系统提示词 + 结构化摘要（目标 / 约束 / 进度 / 决策 / 下一步 / 关键上下文 + 涉及的文件）+ **最近 `keepRecentTokens`（默认 20k）的原文** | 系统指令、已加载的规则 / 技能 / MCP + 结构化摘要 + 确定性快照（最近的请求、后台任务、活跃子 agent） |
| **压缩 hook / 自定义指令** | `PreCompact`（stdout 设定摘要指令；可阻止压缩）、`PostCompact`、`SessionStart[compact]`（stdout 在压缩后注入）、`CLAUDE.md` 中的 `Compact Instructions` | 启用 hook 后：`PreCompact`、`PostCompact`、`SessionStart[compact]`，另有 `compact_prompt` | 没有 shell hook，但 TypeScript 扩展可处理 `session_before_compact`（可定制或替换摘要）和 `session_compact_failed` | 支持 `SessionStart` / `PreInvocation` / `PostInvocation` / `Stop`；**尚无 `PreCompact` / `PostCompact`** |
| **能否在磁盘日志中观察到？** | 能：`compact_boundary`（压缩前后 token 数、耗时、是否预计算）和 `isCompactSummary` | 能：`token_count` 事件和压缩条目 | 能：`type: "compaction"` 条目 | 能：每步的 token 用量和检查点记录 |
| **会话恢复 CLI** | `claude --resume <id>`（已接入 `pm.py`） | `codex resume <id>`（已接入 `pm.py`） | `pi --session <id>`（当时尚未接入） | `agy --conversation <id>`（当时尚未接入） |

### 4.1 Claude Code 在真实会话中的自动压缩

在真实 transcript 中找到的 17 次自动压缩：

- **压缩比**：在 200k 档，压缩前约 204k–214k，压缩成 **12.6k–20.2k** 的摘要（历史减少约 92%）。算上系统提示词，下一轮总计约 63k–72k（在精简后的启动基线上约 48k–52k），不比轮换后的新会话（55k–63k）大。
- **保留 prompt 缓存**：在缓存仍然有效时压缩，读取历史按缓存输入价格计费（约 0.1 倍）；下一轮约 29k–33k 的系统提示词前缀仍然命中缓存。
- **空闲预压缩几乎感觉不到延迟**：空闲压缩在上一轮之后 55–56 分钟触发（就在 1 小时缓存过期之前），用户下一次输入时可见的切换时间降到 **12–31 ms**。

### 4.2 现有代码中三处与压缩不兼容的地方（迁移时必须修复）

1. **压缩摘要被误解析为用户消息。** Claude Code 把压缩摘要写成 `type: "user"`，带 `isVisibleInTranscriptOnly: true`，没有 `isMeta` 标记。由于解析 transcript 时只过滤了 `isMeta` 和 `isSidechain`，UI 把好几 KB 的整段摘要渲染成了一个用户聊天气泡，还把它误认作「用户的最后一条消息」。
2. **token 计数器越过了 `compact_boundary`。** 刚压缩完、新的 assistant 轮次还没写入日志时，从文件末尾往回扫描会越过 `compact_boundary`，读到压缩前的 208k，从而错误地再次触发高 token 的 hook。往回扫描必须在 `compact_boundary` 处停下，并返回它记录的压缩后 token 数。
3. **`SessionStart[compact]` 跳过了增量同步。** 这个 hook 虽然匹配了 `compact`，却只打印 `"run pm.py handover if you haven't read it yet in this session"`；而压缩后的摘要记得会话开始时读过 `handover`，所以模型从不重新运行它，压缩期间外部对台账的更新也就看不到了。

---

## 5. 证据三：轮换、无引导压缩与引导式压缩

### 5.1 自然对照：同一个会话上的手写轮换与自动压缩

一个真实的约 204k 协调者会话写了一份手写交接说明，然后轮换到新会话；由于它的旧标签页一直开着，78 分钟后同一个会话又执行了一次自动空闲压缩。把两份产物并排比较：

- **手写交接说明（约 2,100 字符）+ `pm.py handover`**：保留了活跃任务队列和一条对用户的承诺，但丢失了会话中 9 条已解决的审查意见细节、一个不易察觉的 shell 引号陷阱，以及为什么不该向上游提 issue 的背景。
- **同一会话的自动压缩摘要（约 8,700 字符 + 最近 4 条原文消息）**：保留了会话中用户做出的全部 8 个决定、相关承诺、全部 9 个审查返工点、shell 引号陷阱和上游 issue 的背景，另附一个指向磁盘上完整 transcript 文件的路径。

### 5.2 对照实验

在一个隔离的临时 `PM_HOME` 和独立的终端会话中，我们构造了一个 8 轮的 Claude Code（Opus）协调者会话（约 58.6k token），预先埋入：一条正式记录的决策；一条口头的临时部署冻结（`decide --once`）；一个被否决的设计方案背后的实测 OOM 数据；一个跨任务的条件性承诺；一条用户沟通偏好*及其*理由；一个用户只用一句 `"let's do those three steps"` 批准的三步计划（超过 80 字符）；以及 360 行嘈杂的健康检查日志。随后由外部进程把磁盘上的一个任务改为 `blocked`，再把基线会话分叉成三份，并在答题轮次禁用工具，以测试纯粹的工作记忆保真度：

| 题目 | A：轮换 + `pm.py handover` | B：无引导 `/compact` | C：引导式 `/compact`（`PreCompact` + `SessionStart[compact]`） |
| --- | --- | --- | --- |
| Q1 已记录的正式决策 | 通过 | 通过 | 通过 |
| Q2 `review` 报告末尾的细节（超出 100 字符截断） | 通过（任务列表中被截断，靠手写说明救回；下一跳会丢） | 部分（记住了数字，但不再记得这些数字是否原样引自 worker） | 通过 |
| Q3 口头的临时部署冻结（`decide --once`） | 通过（被 `handover` bug 隐藏；完全靠手写说明救回） | 通过 | 通过 |
| Q4 否决某方案的技术原因 | 通过（存在 `MEMORY.md` 里） | 通过 | 通过 |
| Q5 跨任务的条件性承诺 | 通过（靠手写说明救回） | 通过 | 通过 |
| Q6 用户沟通偏好*及其*理由 | 通过 | 部分（规则保留了，理由在摘要中被 `…` 截断） | 通过（`PreCompact` 保留了完整理由） |
| Q7 用户简短批准背后的完整三步计划 | 通过（第 3 步在记忆和最近对话中都被截断；靠手写说明救回） | 通过 | 通过 |
| Q8 交接期间磁盘上台账被外部修改 | 通过（注意到 `handover` 中的截断，去磁盘查询） | **未通过**（报告了阻塞前的过时状态） | 通过（`SessionStart[compact]` 同步了实时的阻塞状态） |
| **总分（满分 8）** | **8.0**（理想的单跳情况；有 3 项依赖手写说明，而它会随跳数或崩溃而衰减） | **5.5** | **8.0**（无需手写任何说明；单跳和多跳运行都稳定） |
| **切换延迟** | 写入 21.3 s + 启动 7.1 s = 28.4 s（真实项目中有待处理用户消息时超过 60 s） | 活跃时 39.3 s（空闲预压缩时感知约 0 ms） | 活跃时 31.7 s，摘要更短（4,939 vs. 5,251 token）；空闲预压缩时约 0 ms |
| **端到端成本** | $0.9910 | $0.9155 | **$0.8845（最低；比轮换便宜约 11%）** |

### 5.3 并列对比

| 维度 | 主动 200k 轮换（旧方案） | 引导式自动压缩（推荐） |
| --- | --- | --- |
| **隐性上下文与多轮推理** | 手写说明里漏掉的内容就永远丢了；说明在下次轮换时被覆盖，每跳一次就衰减一次 | 结构化的迭代摘要 + 最近几轮原文 + 磁盘上的 transcript 作为后备 |
| **与磁盘台账的一致性** | 新会话读取磁盘（是最新的，但有截断） | 实时事件投递 + `SessionStart[compact]` 刷新活跃任务，同样保持最新 |
| **token 与缓存效率** | 所有缓存失效；旧会话多出一轮约 204k 的空回复；第 1 轮启动 55k–63k，外加重读文档 | 系统提示词缓存保持有效；按 0.1 倍缓存读取价格压缩；从不重读手册文档 |
| **用户可见的打断** | 碰上用户 prompt 时卡住约 60 s；有过回复被吞、启动卡死的历史 | 空闲时段基本无感（毫秒级切换）；持续高强度对话时会出现约 30–45 s 的 `Compacting…` 提示，且完全没有跨进程竞态 |
| **Agents 树与后台监听** | 活跃 worker 成为孤儿，脱离 Agents 树；破坏 TUI 的 `pm.py wait` / `watch`，还会多开标签页 | 同一进程、同一终端、同一标签页：父子树和后台监听都不受影响 |

---

## 6. 落地：补全磁盘状态、与席位的关系及迁移步骤

### 6.1 补上磁盘状态的缺口

确保无论压缩还是崩溃恢复，都不会丢失上下文：

1. **让临时决策出现在 `handover` 中。** `MEMORY.md` 非空时，不能再跳过 `decide --once` 约束；`handover`（以及 `handover --compact`）应当始终包含最近尚未迁移的决策或仍然有效的临时约束，而不是指望即将退出的会话手动写下来。
2. **按角色（协调者 / worker）拆分记忆注入。** 代码 / 测试踩坑经验只附在 worker 简报中，腾出 `handover` 中原本被扁平记忆占掉的 67%。
3. **放宽活跃报告和最近轮次的截断上限。** `review` / `blocked` 任务的最新报告从 100 字符放宽到约 600 字符，最近 4–6 轮对话放宽到约 400 字符，让简短的批准仍能看出批准的是什么。
4. **为 pi 和 agy 接入会话发现与恢复。** 在 `pm.py` 中加入 `pi --session <id>` 和 `agy --conversation <id>`，让席位恢复、`reattach` 和 `adopt` 在四个 agent 上都能干净地恢复会话。

### 6.2 引导式压缩与协调者席位的关系

- **两者正交且相互加强：引导式压缩大大降低了 `seat` 的运维风险。**
  - 每当*确实*需要启动新会话时（崩溃恢复、切换模型或 agent、手动 `rotate`），`seat` 保持协调者的终端 ID 不变，从而保住 worker 的父子树。
  - 引导式压缩消除了每隔几小时、在 200k token 时更换会话的需要。`seat` 从高频切换器（每天切换三次，每次有几秒无法输入）变成很少出手的崩溃 / 切换监管者，里面始终运行着同一个会话。
- **上下文用量 UI**：在协调者旁显示 `context_tokens` 依然有价值（能看到工作集增长，并在压缩后干净地回落），前提是同时修复 §4.2 中的前两个 bug。

### 6.3 迁移步骤

1. **切换策略 + 压缩 hook + 修复 transcript 解析**
   - 去掉 `ROTATE_TOKENS` 自动轮换提醒（保留 `pm.py context` 用于查看工作集大小）。
   - 在生成的 Claude 协调者 settings 中写入 `"autoCompactWindow": 200000`、`"idleCompaction": true` 和 `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS=150000`；启动 Codex 协调者时传入 `model_auto_compact_token_limit=220000` 和 `model_post_turn_compact_threshold_percent=80`。
   - 在 `setup.py` 中为 Claude Code 和 Codex 注册 `PreCompact` → `pm.py hook-pre-compact`，以及 `SessionStart`（`matcher: "compact"`）→ `pm.py handover --compact`。
   - 在会话 transcript 中过滤 `isCompactSummary` / `isVisibleInTranscriptOnly`，往回扫描 token 时在 `compact_boundary` 处停下。
   - 更新 `SKILL.md` 和手册：用日常自动压缩（或在自然的里程碑处手动 `/compact`）取代主动的 200k 轮换，`pm.py rotate` 只留给切换模型、崩溃或用户要求的情况。
2. **废弃双终端和静默接手机制**
   - 配合 `seat` 和公开的会话切换通知后，删除 `takeover.json`、`pm.quiet`、`quiet_turn`，以及四个 UI mod 中过滤已退役 / 静默会话的分支。

---

## 7. 尚未验证

- **Codex、pi 和 agy 上端到端的 200k 自动压缩运行**：参数、hook 协议和历史压缩条目已对照官方文档和真实会话文件核实，但对照答题实验只在 Claude Code（Opus）上做过。
- **连续十几次压缩后的摘要漂移**：真实 transcript 证实，单个会话连续 4 次自动压缩运行正常（累计丢弃约 1.52M token）；跨多周、10 次以上压缩的会话还没有做过实际压力测试，按设计依靠每次压缩后由 `SessionStart[compact]` 重新注入磁盘上的事实。
