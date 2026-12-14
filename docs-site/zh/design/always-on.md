---
title: "长时间值守的协调者（Always-on PM）"
editLink: false
---

# Always-on PM：Anthropic《Building always-on agents》调研与 Dudu PM 演进方案

::: info 设计文档
这是 dudu 仓库里的设计文档，原文在 [GitHub](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/docs/design/always-on-pm-research.md)。它记录的是写作时的方案和取舍，部分内容可能和当前实现不同，使用方法以其他文档为准。文中的「PM」就是协调者。
:::

| 序号 | 日期 | 作者 | 变更 | 版本 |
| --- | --- | --- | --- | --- |
| 1 | 2026-12-05 | 待确认 | 初版：原文拆解、源码对照、根因映射、分阶段蓝图，供产品和研发评审 | 1.0 |

**结论先行。** 原文最重要的一句是：「always-on agent 其实并不 always on，这只是对用户体验的描述」。Dudu 的事件总线已经和原文的 Event Inbox 对齐：有每端点邮箱、Deliverer 合批、幂等键、唯一打字者和崩溃恢复。缺口在另一面：**项目 PM 的运行态仍是一个长期存活的 PTY 进程**，原文的「run 结束即睡」没有落到 PM 上。由此带来四个现象，各有代码依据：上下文越滚越大，只能靠压缩兜底；PM 子树里的长驻服务卡住轮转退休；等待类需求没有持久的计时器可用，只能事后拦截；人工审批和提醒没有节流发件箱。

建议分五步演进，每步都能独立上线，也能独立回滚：

| 阶段 | 做什么 | 主要复用 | 是否改变 PM 运行态 |
| --- | --- | --- | --- |
| **P0 子进程归属与轮转** | PM 不再直接持有长驻子进程；退休时区分「服务」与「工作」 | `procs.background_work`、`helpers`、`hc run --no-parent` | 否 |
| **P1 Timers** | 持久计时器表（`follow_up` 和 `schedule` 两种），到期只投一条 Inbox 事件 | Deliverer 的 `change_waiter` 循环、`Operations` 的 SQLite 写法 | 否 |
| **P2 Outbox** | 统一发件箱，负责去重、合并、每日上限和静默时段；24h 搁置提醒是第一个使用者 | `pending_occupation_hint` 冷却、问题卡、通知 | 否 |
| **P3 延迟放行** | 人工审批从「活终端停在对话框上」改为「写盘、结束回合、答复作为事件续接」 | 问题卡、`QuestionCard`、Swarm 的 `question()` | 否 |
| **P4 PM 休眠与冷唤醒** | 席位终端保留，Agent 进程空闲后退出，事件到达时原生 resume | Swarm `lifecycle.stop / can_cold_wake / save_checkpoint`、Quick 的 12h 回收、seat | **是（按项目开启，需用户拍板）** |

> 本文为只读调研。基线是 dudu `main` `d660dcf`，以及分支 `dev/swarm-p4-monitor-ui`（含 Swarm P1–P4）。原文抓取于 2026-12-05，文章日期 2026-11-13，作者 William Hu。机器名和项目名已脱敏为 host-a / project-a / repo-a。

---

## 1. 原文拆解

### 1.1 核心范式：always-on 是体验，不是进程状态

原文的定义：always-on agent 有状态、会主动行动，跨会话管理上下文，无人看着也能干活。它和普通 Agent **用的是同一个循环**，区别只在外围原语。关键论断是 always-on 只描述用户感受。Agent 大部分时间在睡，被事件唤醒后跑一次 run，再睡回去。**睡着时不花 token。**

原文还解释了为什么现在做得起来：模型判断力更好，智能也更便宜了。文中举例，在某个长程编码基准上，Opus 5.5 单个任务的解题成本比 Opus 5 低 78%，常规负载低约 40%。

| 原文术语 | 含义 | Dudu 对应 |
| --- | --- | --- |
| **run** | 收到事件、完成任务、把发生了什么写回存储 | PM 的一个回合（turn） |
| **session** | 消息和工具调用的转写 | PM 的原生会话（Claude、Codex 等各自的 transcript） |
| 新 session | 启动时带上下文开销和触发事件 | 新 PM 会话加 `handover` |
| 续接 session | 重新载入之前的消息和工具调用 | 原生 `--resume` |

**一个 run 有三种结束方式：** (1) 往发件箱发消息；(2) 判断没什么要发；(3) 发起一个**延迟工具调用**，此时 session 停在调用中途并落盘。

### 1.2 五个原语

| 原语 | 原文给出的工程要点 |
| --- | --- |
| **Event Inbox** | 触发源包括 webhook、定时任务和后台作业。**不要直接调用 Agent**，否则会出现并发 run 和事件丢失。结构是一张持久表加 handler（HTTP 入口）和 worker。按来源唯一 ID 去重，每条事件有状态，起步时每个用户一个 inbox。接续旧工作的事件续接原 session，其他事件开新 session。handler **要快速确认**，注入检测之类的深度检查放进 run 里做。**inbox 是唯一真相源**，worker 崩溃后由新 worker 重试。**每个 inbox 只有一个活跃 worker**：run 进行中到达的事件，可以留给下一次 run、并入当前 run，或打断后重启。待处理事件**合批进同一次 run**。 |
| **Timers** | 分两类：`follow-up` 是 Agent 自己设的截止点；`schedule` 是周期任务，需要记录重复规则。计时器和 inbox **分开存**。调度器（独立服务或持久执行引擎）按固定间隔轮询：follow-up 到期后标记完成，schedule 推进到下一次，然后**往 inbox 加一条事件**。**计时器不直接启动 run。** 原文没给轮询间隔。 |
| **Memory** | 独立的持久存储（数据库或对象存储），按目录组织文件，与 Claude Code auto memory、Messages API memory tool 同一模式。原则是「**memory 只存 Agent 无法再次查到的东西**」，其余存指针。分四类：用户指令（单独文件，每次 run 加载）、用户笔记（每次加载索引，文件按需取）、已发过的消息（避免重复）、任务进度（每个任务一个进度文件）。示例布局：`instructions.md`、`index.md`、`reported.md` 每次加载，`notes/` 和 `progress/` 按需读。由「做梦」回看历史 session、整理记忆。上下文方面，系统提示、工具和必载记忆每次都要付费，所以要精简并用 prompt caching；session 过长就压缩或开新 session，**之前先把关键事实写进 memory**。 |
| **Permissions** | 风险最高的一项，因为 run 持有用户的访问权限。**凭据代理**：在 Agent 环境外设代理，往出站请求里注入凭据，Agent 自己拿不到凭据。Claude Code 的 auto mode 用分类器审查危险动作，关键决定仍需用户。**延迟工具调用**：hook 可以把一次调用延后，run 随即结束，session 停在调用中途；请求展示给用户（例如经 MCP Apps 的交互卡片）；答复作为 inbox 事件回来，续接 session。**等待期间 worker 继续处理别的事件。** 原文没讲审批超时和审批人规则。 |
| **Outbox** | 后台投递，不走流式。多数场景一个 `send` 工具就够；需要控制节奏或从错误中恢复时，用正式发件箱（一张表加 dispatcher），由 dispatcher 决定发什么。延迟请求可以走 outbox，也可以走 UI。要用评测来平衡噪音与遗漏：「Agent 最好**先安静**，再慢慢赢得用户更多的注意力」。原文**没给**限流数值、静默时段和摘要合并的具体规则。 |

各部分如何串起来：inbox 里的事件（用户消息、webhook、计时器）启动 run；run 读取 memory，在权限范围内行动，更新 memory，再写 outbox，由 dispatcher 投递。run 可以设计时器，用户的答复以事件形式回来。

**托管选项（Claude Managed Agents，beta）**：Anthropic 托管 memory store（可只读、有版本，「做梦」为研究预览），把「大脑和手」解耦，harness、沙箱和 session log 三者分离，任何一层坏了都能从 log 恢复。Vault 存凭据，权限策略可以延后工具调用。定时部署负责 schedule 类计时器并**绕过 inbox 直接起 session**。follow-up 计时器、inbox 和 outbox 仍需自建。

### 1.3 反模式：原文写了什么，没写什么

**需要更正一个常见误读：原文没有独立的「反模式」章节。** 无限错误重试、无界 token 消耗、活进程死等，这三条是从原文范式反推出来的。下表区分原文的明确表述和本文的推论：

| 反模式 | 原文明确写的 | 本文推论（Dudu 采用的约束） |
| --- | --- | --- |
| 活进程死等 | 睡眠时零 token；审批用延迟调用，不阻塞；每个 inbox 只有一个 worker | 任何「等」都改写成计时器或事件，**不允许进程或回合停在原地等**（§3.3、§3.5） |
| 无界 token 消耗 | 精简常驻上下文、用 prompt caching、session 过长就压缩或换新 | 每次唤醒设 token 和时长预算；空闲时**结束进程**，不只是压缩（§3.1） |
| 无限错误重试 | inbox 是真相源，worker 崩溃后重试；正式 outbox 能「从错误中恢复」 | 重试必须**有上限、退避、落死信并升级成卡片**，原文没给数值（§5.5） |
| 直接调用 Agent | 明确反对，会造成并发 run 和事件丢失 | Dudu 已有唯一打字者，对齐 |
| webhook 慢确认 | 明确反对 | `queue.accept` 先给回执，对齐 |
| 刷屏 | 先安静，再挣注意力 | 合并、每日上限、静默时段（§5.3） |
| 凭据进 Agent 环境 | 明确反对，用代理注入 | 列为长期项（§5.4） |

---

## 2. Dudu 已经做好的部分（源码实证）

| 原语 | Dudu 现有实现 | 证据 | 对齐程度 |
| --- | --- | --- | --- |
| **Inbox：持久化与状态** | 每个端点一个追加写的分段 `MailboxStore`，`seq` 单调递增。状态有 accepted、typed、consumed、answered、failed、expired、superseded，带 attempts 计数，支持崩溃恢复 | [mailbox.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/messaging/mailbox.py) | ✅ |
| **Inbox：唯一 worker** | 每个端点一把 `typist.lock` 租约，只有一个打字者；Swarm 成员也不许往别人的终端打字 | [typist.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/messaging/typist.py)、`docs/design/cross-vendor-swarm.md`（Swarm 分支） | ✅ |
| **Inbox：合批与幂等** | Deliverer 等 PM 空闲后合批，幂等键为 `batch:{slug}:{start}-{end}`；正在发送或结果未定的批次既不被取代也不被叠加（「否则事件会被打两遍」）；更宽的批次取代旧批次 | [deliverer.py:306](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/events/deliverer.py)、`look()` 第 517–518 行 | ✅ 对应原文的「合批进一次 run」 |
| **Inbox：事件驱动唤醒** | `run()` 监听 `conversation.jsonl`、注册、tasks/ 目录和 urgent 唤醒文件（`deliver_wake`，即入队就唤醒），另有定期对账兜底漏掉的通知；空闲时只刷新心跳，不轮询 `hc get` | deliverer.py:223–304、[home.py:458](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/home.py) | ✅ |
| **Inbox：快速回执** | 操作队列 `Operations.accept` 先落 SQLite、给回执，再由后台执行；`PROJECT_CONCURRENCY = 1`，`QUEUE_LIMIT = 128` | [operations.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/project/operations.py)、[编排设计 §5.2](./orchestrator) | ✅ 对应「handler 快速确认」 |
| **Memory** | 项目对话 `conversation.jsonl`、台账 `tasks/`、`decisions.md`、记忆分层（类型和主题）、Library、引导式压缩（PreCompact 加 `SessionStart[compact]` 注入磁盘真值）、auto-dream | [轮换与压缩调研](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/docs/research/rotation-vs-compaction.md)、[auto-dream](./memory-consolidation)、[launch.py:29–31](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/manager/launch.py) | ✅ 原文的「压缩前先写 memory」已做到 |
| **Permissions：硬护栏** | `hook-pre-tool` 对已注册 PM 的等待、sleep、编辑、后台和越界执行直接拒绝（#592）；Agy 原生钩子已接入（#630） | [hooks.py:432、532](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/hooks.py)、`evidence/pm-rotation-monitor-exit`（轮转监控证据） | ⚠️ 这是**拦截**，还不是**延迟放行** |
| **Permissions：问题卡** | `update --status blocked --option` 生成卡片，用户的答复回到项目对话、触发投递 | `ledger/question.py` | ⚠️ 用于 PM 问用户；worker 自己的原生权限对话框仍停在活终端上 |
| **休眠与唤醒（Swarm P2）** | 成员运行态分 `working / waiting / stopped / killed`。回合结束时 `save_checkpoint` 记下 `checkpoint_seq`；空闲超过 `idle_ttl_s`（默认 600）、没有待办、原生会话可 resume 时，`stop()` 只结束进程，会话、工作树和检查点都保留；`can_cold_wake` 校验检查点代次；`wake` 用 `wake_attempt` 去重，「调度器再看到同一条未读帖子时，不能再起一个进程」 | `dev/swarm-p4-monitor-ui:swarm/lifecycle.py` 中 `stop` 第 327 行、`reconcile` 第 509 行、`can_cold_wake` 第 624 行；`swarm/handoff.py:save_checkpoint` | ✅ **这就是原文的 sleep/wake，只是对象是 worker** |
| **休眠（Quick）** | QuickSession 的 PTY 空闲超过 `quick.idle_ttl_hours`（默认 12h）就被 kill 并标 `hibernated_at`；发消息时自动续接 | [quick/service.py:1143](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/quick/service.py)、`quick/store.py:21` | ✅ |
| **节流（雏形）** | 占用提示 `OCCUPATION_HINT_COOLDOWN_MS = 10 min`，每 10 分钟最多一次；投递积压 15 分钟后只记一次 `deliver-stall` | [turn_reducer.py:43](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/project/turn_reducer.py)、deliverer.py:37 | ⚠️ 节流规则散落在各处，没有统一的 outbox |

**一句话评价：** Dudu 的**消息面**（Inbox 和 Memory）比原文要求的更细，有四态投递、代次 epoch 和超前提交防护。**运行面**（PM 何时结束进程、何时被唤醒）只在 worker 层（Swarm、Quick）做到了，还没推广到 PM。

---

## 3. 痛点根因映射

### 3.1 长驻 PTY 导致上下文膨胀

- **现状。** 废除 200k 轮换以后，PM 是「固定席位加原生压缩」：`COMPACT_TOKENS = 200000`，Claude 空闲到 `150_000` 时预压缩（[launch.py:29–31](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/manager/launch.py)）。席位进程一直活着，现场证据中会话已经运行超过一天、仍是同一代次（`evidence/pm-rotation-monitor-exit`（轮转监控证据））。
- **根因。** 压缩回收的是**工作集**，不是**运行态**。进程不退，每次唤醒都带着「上一次压缩摘要加之后所有轮次」。上下文增长取决于墙钟时间，与要处理的事件数无关。原文模型里，每次 run 的输入是「必载 memory 加触发事件」（新 session），或「续接的 session」，而且有界。另外 Agy 不支持配置压缩阈值和 PreCompact（见轮换与压缩调研），对 Agy PM 来说更没有上界。
- **差距。** PM 缺少「空闲后结束进程、事件到达再续接」的路径。席位只在轮转时换进程，见 [seat.py](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/manager/seat.py) 模块说明：它在固定终端里一个接一个托管 PM 会话。

### 3.2 PM 子树里的服务 PTY 卡住轮转

- **证据链。**
  1. 退休循环（[rotation.py:544–595](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/project/rotation.py)）的条件是 `busy = not verified or not idle or (not force and background_work(...))`，非 force 时要**连续两次空闲（`quiet >= 2`）**才能停掉旧 PM。
  2. `procs.background_work`（[procs.py:277](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/procs.py)）把以下进程都算作「后台工作」：Claude 子树里所有 `shell-snapshots/snapshot-` 的 Bash shell，以及 agy、codex、pi 直接起的、不在同一进程组的子命令（只排除 MCP、LSP、watchdog 这类 sidecar 和 `pm.py wait`）。它**分不清「会结束的工作」和「永远不会结束的服务」**。
  3. 退休等待上限是 `RETIRE_WAIT = MAX_AGE = 3600` 秒（[seat.py:80](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/manager/seat.py)、`rotation_marker.py:6`）。
  4. 现场：旧 PM（agy，席位启动早于 #592 合入）下面有 **3 个后台 HTTP 服务**，修复「没有强制终止这些服务」，「普通轮转仍需看到后台工作结束」（`evidence/pm-rotation-monitor-exit`（轮转监控证据））。那两次快速取消的直接原因是 monitor 收到 SIGHUP，已由 `b7d4e4f` 修复。但只要服务还挂在 PM 子树里，非 force 轮转**最终会以 `end-session deadline expired` 失败**。
- **根因。** PM 进程**同时承担了「对话大脑」和「进程宿主」两个角色**。原文的「大脑与手分离」在这里没有落地。#592 之后，新的 PM 回合不能再自己起后台任务（`deny_pm_selfwork("background")`），但旧席位、非钩子引擎和规则覆盖不到的命令仍会留下子进程，而退休逻辑只能被动地等它们结束。

### 3.3 前台 clock.sleep 死等

需要区分两件事：

| 对象 | 现状 | 判断 |
| --- | --- | --- |
| **PM 模型发起的等待**（`sleep N`、`pm.py wait`、轮询） | #592 在 PreToolUse 阶段对等待类工具硬拒绝（`deny_pm_selfwork("wait")`）；慢命令（`sleep ≥ 10s`、SSH、安装、全量测试）默认只警告 | **只是拦住了，替代品还没有。** 模型的真实需求是「过 15 分钟看看 worker 有没有动静」或「明早提醒我」，拒绝后只能结束回合寄望于别的事件，不能**设计时器**。这正是原文 Timers 原语要补的位置。 |
| **harness 内部的 `ctx.clock.sleep`** | Deliverer 用 `change_waiter` 加心跳分块等待，属于事件驱动；`rotation.retire`、`seat` 和 `workers/send` 的轮询在**后台进程**里，有上限（如 `SEAT_POLL = 0.2`、`RETIRE_WAIT = 3600`） | 不占 PM 回合，属于原文意义上的「调度器轮询」，可以接受。但 `retire` 这类一小时级的进程内轮询本质上是**活进程死等**，应改成「到期事件加对账」（P0、P1）。 |

**根因：** Dudu 只有「事件到达就唤醒」，没有「到某个时间就唤醒」。所有带时间语义的需求（跟进、复查、搁置提醒、日报）要么被禁，要么只能由某个活进程替它数秒。

### 3.4 缺少 24h 搁置讨论轻提醒和防刷屏节流

- 讨论会话设计稿（[repo-discussion-sessions.md](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/docs/design/repo-discussion-sessions.md) §4）里有 `last_active_at`、按最后活动计算的自动归档（D3 建议 7 天），以及「到期检查在所属机执行并持锁复核」。但**没有执行这类检查的调度器**，也**没有提醒的投递通道和节流规则**。
- 24h 搁置提醒的设计（项目对话中 #625/#626 的设计稿 D3/M4：「PM 主对话搁置 ≥24h 合并提醒卡」）还留着两个产品问题：**每个项目每天最多提醒 1 次**，以及**「别再提醒」的粒度**。
- 现有节流只有两个硬编码冷却：占用提示 10 分钟，投递积压 15 分钟。没有统一的去重键、合并窗口、每日上限和静默时段。
- **根因：** 缺 Timers 和 Outbox 两个原语。如果拿 PM 模型来定时巡检，既要一个活进程，每次还要付上下文的钱，这正是原文反对的做法。

### 3.5 人工审批时活终端干等

- **现状。** Deliverer 把 `trust / update / hook_review / mcp / permission / quota / auth` 类对话框识别为**阻塞性对话框**（[deliverer.py:40](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/events/deliverer.py) `_BLOCKING_DIALOG_KINDS`），此时不投递、不打字。worker 停在原生权限对话框上，PTY 和进程一直占着。PM 用问题卡问用户时，PM 自己能结束回合，但被问的 worker 仍活着在等。
- **根因。** 没有「延迟工具调用」：审批请求还不是一个**落盘的对象**，进程状态就是唯一真相。原文的做法是 hook 把调用延后，run 结束，session 停在调用中途落盘，答复作为 inbox 事件回来续接。等待期间不花 token、不占进程。

### 3.6 根因汇总

```mermaid
flowchart LR
  A[PM 等于长驻 PTY 进程] --> B[上下文随墙钟增长<br/>只能压缩兜底]
  A --> C[PM 同时是进程宿主<br/>服务挂在子树里]
  C --> D[退休等后台工作结束<br/>最长 1h 后失败]
  E[没有 Timers 原语] --> F[等待只能被拦截<br/>没有替代品]
  E --> G[24h 搁置检查<br/>没有执行者]
  H[没有 Outbox 原语] --> I[提醒无去重、合并、上限<br/>只有零散冷却]
  J[没有延迟放行] --> K[审批时活终端干等]
  G --> I
```

---

## 4. 原语逐项差距矩阵

| 原语 | 原文要求 | Dudu 现状 | 差距 | 阶段 |
| --- | --- | --- | --- | --- |
| Inbox | 持久化、去重、状态、单 worker、合批、快速确认 | 全部具备 | 冷唤醒：PM 不在时 Deliverer 等 `DELIVER_GONE = 30s` 后就退出，**事件不会拉起 PM** | P4 |
| Timers | 持久计时器表，调度器轮询，到期写 inbox，不直接起 run | 无 | 整个原语缺失 | P1 |
| Memory | 只存查不到的东西，必载部分精简，压缩前先落盘 | 台账、记忆、Library、引导式压缩 | 「已发过的消息」（reported.md）没有显式化，提醒去重要靠它 | P2（并入 outbox 台账） |
| Permissions：拦截 | auto mode 分类器 | #592 加 Agy 钩子 | 基本对齐 | — |
| Permissions：延迟放行 | hook 延后调用，session 落盘，答复作为事件续接 | 问题卡只覆盖 PM | worker 原生审批停在活终端上 | P3 |
| Permissions：凭据代理 | 环境外代理注入凭据 | worker 继承宿主环境变量和凭据 | 整项缺失 | 长期 |
| Outbox | dispatcher 控节奏、可恢复，先安静 | 直接写对话和通知，零散冷却 | 整个原语缺失 | P2 |
| 运行态 | 睡眠零 token，按事件跑短 run | worker 已具备（Swarm、Quick），PM 没有 | PM 侧缺失 | P4 |

---

## 5. 分阶段落地蓝图

总原则：**先补原语，再改运行态。** P0 到 P3 都不改变「PM 是长驻席位」这一事实，任何一步都可以单独上线。P4 是唯一触及 PM 运行态的一步，按项目开关逐步放开。

### 5.1 P0：PM 不持有长驻子进程，轮转区分服务和工作

| 项 | 内容 |
| --- | --- |
| 架构改动 | (1) **把服务从 PM 子树移出。** 凡是会长驻的命令（dev server、HTTP 服务、`watch`），一律由 `helper start --exec --async` 或 `hc run --bg --no-parent` 在独立终端里起，登记为 `service` 记录，挂在项目而不是 PM 进程下面。`start_hc_retirement` 已证明 `--no-parent` 的托管方式可行。(2) **`background_work` 分类。** 已登记为 `service` 的进程不算工作；未登记但运行超过阈值、而且在监听端口的进程，归为「疑似服务」，写进退休结果里，不再静默等满一小时。(3) **退休预算。** 非 force 轮转等疑似服务时，改为**出问题卡**：「旧 PM 下有 N 个服务：迁移 / 结束 / 强制轮转」，不再等满 `RETIRE_WAIT`。 |
| 最小 MVP | 只做 (2) 和 (3)：分类加问题卡。前台行为不变，只把「静默等一小时后失败」改成「立刻可见、可选择」。 |
| 复用 | `procs.background_work`、`_BG_SIDECAR_RE`、`rotation.retire` 的 `result(observed=…)`、`QuestionCard`、`helpers/service.py` |
| 风险与取舍 | 判断端口监听需要 `lsof` 或平台 API，各平台行为不同（Windows 尤其如此），可以先只看「运行时长加非 sidecar」。迁移服务会改变服务的父进程，Herdr 的 Agents 树显示要跟着改。 |
| 验收 | 在隔离台账中让 PM 子树带一个 HTTP 服务后发起轮转：10 秒内出卡；选「迁移」后服务 PID 不变、父终端变成项目服务终端，轮转成功，epoch 只加一。 |

### 5.2 P1：Timers 原语

**数据模型**，放在 `<PM_HOME>/projects/<slug>/timers.sqlite`，写法参照 `operations.py`，由 SQLite 串行化：

```text
timers(id, kind ∈ {follow_up, schedule, system},
       owner ∈ {pm, task:<id>, discussion:<id>, system:<name>},
       due_ms, rrule|interval_s|null, tz,
       payload_json, idempotency_key UNIQUE,
       state ∈ {armed, fired, cancelled, failed}, fired_through_ms, attempts, created_ms, updated_ms)
```

**调度器不另起进程。** Deliverer 的 `run()` 本身就是一个对文件变化敏感的长循环。每一轮把 `min(next_due - now, 原 timeout)` 作为等待上限即可，用原有的 `_wait_with_heartbeat` 和 `change_waiter`。到期时，在**同一个事务**里把计时器标为 `fired`（schedule 则推进到下一次），然后往 PM 邮箱 `enqueue` 一条 `event.timer`，幂等键为 `timer:{id}:{occurrence_ms}`，由现有的合批逻辑带进下一次 run。**计时器从不直接起 run**，与原文一致。

**错过的触发如何处理：** Deliverer 不在（PM 已离开、机器休眠）时，下次启动时补发。follow-up 只补发一次；schedule 只补发最近一次，跳过的期数写进 payload（`missed: n`），不逐期补发刷屏。

**CLI 和护栏：** 新增 `pm.py timer set --in 15m|--at <iso>|--every 1d --note "…" [--task <id>]`、`timer ls`、`timer cancel`。`deny_pm_selfwork("wait")` 的拒绝提示里加一句引导：「需要稍后再看，用 `pm.py timer set --in …`」。这样 #592 的拦截就有了替代品。

| 项 | 内容 |
| --- | --- |
| 最小 MVP | 只做 `follow_up`，挂在 Deliverer 上，到期投 `event.timer`；护栏提示引导模型改用计时器。 |
| 复用 | Deliverer 的 `change_waiter`、`Envelope` 和 `idempotency_key`、`Operations` 的 SQLite 写法、`Clock`（测试可控时钟） |
| 风险与取舍 | Deliverer 是**每个项目一个**，PM 不在时它会退出（30s）。所以 P1 的计时器只在「PM 席位活着」时准时；PM 不在时由下次启动补发。真正的「PM 不在也能被计时器唤醒」要到 P4，或者把调度器上移到 dudu 常驻服务（见 §7 D2）。另一点：schedule 需要时区和夏令时语义，MVP 不做 rrule，只做固定间隔。 |
| 验收 | 可控时钟下，到期事件**只投一次**（Deliverer 重启、两个进程竞争都不重复）；取消后不投；错过的触发只补发一次；PM 回合里调用 `sleep 900` 被拒，提示里有 timer 用法。 |

### 5.3 P2：Outbox 原语（第一个使用者是 24h 搁置提醒）

**为什么需要独立的 outbox：** 提醒、日报、阻塞汇总这类「主动发给用户」的消息，和 PM 回合里的回复是两种东西。后者是对话，前者需要**去重、合并、上限、静默**。原文的建议是「先安静，再挣注意力」。

```text
outbox(id, project, channel ∈ {conversation_card, notification, discord, push},
       topic_key,            -- 合并键，如 "stale-discussions:project-a"
       dedupe_key UNIQUE,    -- 如 "stale:d-42:2026-12-05"
       priority ∈ {urgent, normal, digest},
       body_json, not_before_ms, state ∈ {queued, merged, sent, suppressed, failed}, attempts, sent_ms)
outbox_policy(project, daily_cap, quiet_hours, digest_at, muted_topics[], muted_items[])
```

**Dispatcher 规则：**

1. `urgent`（blocked 卡、用户问题的答复、合并失败）**不受上限约束，只去重**。
2. `normal` 和 `digest` 先按 `topic_key` 合并成一张卡，再检查每日上限和静默时段。超限的顺延到下一个窗口，状态标为 `suppressed`，并留下原因，供界面「为什么没提醒我」查询。
3. 投递失败：退避重试 3 次，之后标 `failed`，在下一张 digest 里汇报，**不无限重试**。
4. 已发过的提醒按 `dedupe_key` 记账，对应原文 memory 里的 `reported.md`。

**24h 搁置提醒的完整链路（零模型 token）：**

```mermaid
sequenceDiagram
  participant T as Timers（system 类：每日扫描）
  participant S as 讨论服务（所属机）
  participant O as Outbox dispatcher
  participant U as 项目对话（卡片）
  participant P as PM
  T->>S: 到期：扫描 project-a 的讨论
  S->>S: 持锁复核 last_active_at ≥ 24h、无待答、无未定交接、未静音
  S->>O: enqueue(topic=stale-discussions:project-a, dedupe=stale:d-42:日期)
  O->>O: 合并同 topic，检查每日上限 1 次和静默时段
  O->>U: 一张合并提醒卡（继续 / 整理结论 / 立项 / 归档 / 别再提醒）
  U-->>P: 只有用户点了需要 PM 处理的出口，才作为 inbox 事件唤醒 PM
```

关键取舍：**提醒卡由 harness 直接生成，不唤醒 PM 模型。** 原文的计时器会写 inbox 并启动 run，因为它的提醒内容需要模型判断。搁置提醒的内容是确定的（标题、搁置时长、出口按钮），用模型生成只会花钱，还可能刷屏。只有当用户选择「立项」或「发摘要给 PM」时，才通过 inbox 唤醒 PM。这样也天然满足原文「先安静」的要求。

| 项 | 内容 |
| --- | --- |
| 最小 MVP | outbox 表加 dispatcher（先只做 `conversation_card` 渠道），落地搁置提醒：每个项目每天合并 1 次，可以静音。现有的 `pending_occupation_hint` 冷却迁移成 outbox 的一条 policy。 |
| 复用 | 问题卡渲染（选项、自由文本）、讨论设计 §4 的空闲判定和持锁复核、`notifications-pm-only` 的通知通道 |
| 风险与取舍 | 用户对「为什么这次没提醒」不敏感，但对「刷屏」很敏感，所以默认值要保守（每日 1 次，静默时段 22:00–09:00）。跨端（桌面和手机）由 outbox 统一发送，各端只做展示，避免重复推送。 |
| 验收 | 可控时钟下：同一项目 3 条讨论同时搁置，只出 1 张卡；第二天才出下一张；静音的条目不出现；静默时段内顺延；投递失败 3 次后标 `failed`，出现在 digest 里。 |

### 5.4 P3：延迟放行（Deferred Approval）

| 项 | 内容 |
| --- | --- |
| 架构改动 | 审批变成**落盘对象**，`approval` 记录包含请求方、工具、参数摘要、风险等级和 `expires_ms`。请求方的回合**立即结束**；Outbox 渲染成卡片；用户的答复作为 `event.approval` 投回请求方的邮箱。请求方如果已经休眠（Swarm 或 P4），由这条事件把它唤醒。 |
| 两条实现路径 | (A) **harness 级**：worker 遇到需要人工决定的事情，统一走 `pm.py update --status blocked`（问题卡），覆盖所有引擎，今天就能用，Swarm 的 `question()` 已是这个模式。(B) **引擎原生**：原文提到 Claude Code 的 hook 可以延后一次工具调用并保存 session。可行性、字段和各引擎的支持程度**本次没有实测**，需要逐个引擎验证后再接。 |
| 最小 MVP | 走路径 A：Deliverer 识别到 `permission` 类阻塞对话框、而且持续超过 N 分钟时，生成「worker X 在等权限：批准 / 拒绝 / 交给 PM」卡片，**不再让它静默占着终端**。 |
| 复用 | `classify_stuck_screen`、`_BLOCKING_DIALOG_KINDS`、`unblock_endpoint`、`QuestionCard`、Swarm 的 `question / finish_question` |
| 风险与取舍 | 代用户点「批准」本身就是放行，必须在卡片上写清楚工具和参数，而且只能由已认证的客户端用户触发，不能交给 PM 代答。需要明确审批超时的默认值（原文没给），建议超时视为拒绝并通知。 |
| 长期 | 凭据代理：worker 不再继承宿主凭据，出站请求经 dudu 服务侧代理注入凭据。需要单独做威胁建模，不在本文范围内。 |

### 5.5 P4：PM 休眠与冷唤醒（运行态改造）

**目标形态：** 席位终端（地址、`hc parent` 树、Herdr 中的位置）**保留**；席位里的 Agent 进程在空闲后**退出**；事件到达时由席位**原生 resume**。这与[废除轮换、改用压缩](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/docs/research/rotation-vs-compaction.md)的结论不冲突。那份调研反对的是「为回收工作集而杀进程并换新会话」，本方案是「空闲时停进程、**续接同一个会话**」，会话的连续性不变。

**状态机：** 照搬 Swarm 成员生命周期，PM 专用。

```mermaid
stateDiagram-v2
  [*] --> working: 事件投递
  working --> waiting: 回合结束 / save_checkpoint
  waiting --> working: 新事件（进程仍在）
  waiting --> dormant: 空闲 ≥ idle_ttl 且无待办、无后台工作、可 resume
  dormant --> starting: inbox 或 timer 事件 / 用户打开项目
  starting --> working: 原生 resume 成功，投递合批
  starting --> waiting_user: resume 失败（出卡：新会话加 handover / 重试）
```

**休眠的前提条件**（全部满足，持锁复核，与 `swarm.lifecycle.stop` 相同）：没有未结束回合；邮箱没有 accepted 或 typed 状态的项；PM 子树里没有后台工作（这一点依赖 P0）；没有未决的轮转事务；原生会话可以 resume；没有设 `keep_warm`。

**唤醒路径：** Deliverer 看到 PM 处于 `dormant`、而且有待投递的批次时，不再等 30 秒后退出，而是向席位提交 `seat.wake` 操作。走 `Operations` 并带幂等键，复用 Swarm 的 `wake_attempt` 防重启。席位用 `--resume <native_session_id>` 拉起进程，就绪后由原有投递逻辑打字。

| 项 | 内容 |
| --- | --- |
| 最小 MVP | 只支持 Claude 席位（`launch_command` 目前只允许 Claude resume，见 [service.py:279](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/mods/pm-dash/skill/scripts/pmlib/manager/service.py)）；按项目 opt-in；`idle_ttl` 默认 **55 分钟**（理由见下方第 1 条风险）；Herdr 和 dudu-app 显示「PM 休眠中 · 来消息自动唤醒」。 |
| 复用 | `swarm/lifecycle.py`（`stop`、`reconcile`、`can_cold_wake`、`enqueue` 中的 wake 去重）、`swarm/handoff.py:save_checkpoint`、`quick/service.py` 的回收逻辑、`seat.py` 的启动校验（`SEAT_START_WAIT`）、`Operations` |
| 风险 1：缓存冷启动成本 | prompt cache 的 TTL 是 1 小时，超过以后 resume 需要重新付全量上下文的输入费。建议把休眠和 Claude 的空闲预压缩（`idleCompaction`，约 55 分钟）**放在同一时机**：先压缩、再停进程，resume 时载入的是压缩后的约 15k 摘要，冷启动成本有上限。 |
| 风险 2：首响延迟 | 编排设计 Q1 的目标是 3 秒内给回执、P95 < 10 秒。冷启动加 resume 可能超过 10 秒。`queue.accept` 的回执可以立刻给，但 PM 的第一句回复会变慢，需要实测。用户正在看项目页时，可以由客户端发 `keep_warm` 心跳暂缓休眠。 |
| 风险 3：多引擎 | Codex、pi、Agy 的 resume 能力要用 `capabilities(kind)["resume"]` 逐个探测；不支持的引擎**不开启休眠**，不要退化成「新会话加 handover」，因为那等于重新引入轮换。 |
| 风险 4：外部依赖 | Discord 宿主、MCP 连接和压缩钩子在 resume 后都要重新挂上，必须进入回归测试。 |
| 验收 | 隔离台账中：空闲到 TTL 后进程退出，终端地址不变，worker 的 `hc parent` 不变；之后来一条 worker 汇报，PM 被唤醒并只处理一次；两个事件同时到达只唤醒一次；resume 失败时出卡，不丢事件；全天 token 统计与常驻对照组比较。 |

### 5.6 横切：每次唤醒的预算与重试纪律

1. **回合预算。** 编排设计 §5.4 已有 45 秒软预算和 120 秒硬预算。再加 **每次唤醒的 token 上限**，超过就结束回合、写 digest，不再继续推理。
2. **重试纪律。** 邮箱已有 `attempts`、`failed`、`expired`；Timers 和 Outbox 也要有上限（建议 3 次）、指数退避，失败项进入死信，**以卡片形式**升级给用户。任何组件都不允许无限重试。
3. **观测。** 统计每个项目每天的唤醒次数、平均每次唤醒的 token、休眠占比和刷屏抑制次数，作为 P2 和 P4 是否达到预期的依据。

---

## 6. 与「项目讨论会话 + 24h 搁置提醒」的衔接

| 讨论设计里的需求 | 承接它的原语 | 说明 |
| --- | --- | --- |
| 讨论空闲休眠（结束 PTY，保留消息和简报） | P4 同一套生命周期（Swarm 和 Quick 已经验证过） | 讨论 Agent 用与 Swarm 成员相同的 `waiting → stopped`，不再造第三套 |
| D3 闲置 N 天自动归档，「到期检查在所属机执行并持锁复核」 | P1 `system` 类计时器 | 每个所属机一个每日扫描计时器；归档用 Operations 加 `request_id` 保证幂等 |
| 搁置 ≥24h 的合并提醒卡 | P1 加 P2 | 见 §5.3 的时序图；提醒**零模型 token** |
| 「立项 / 发摘要给 PM」之后 PM 才介入 | Inbox | 用户点出口才产生 PM 事件，契合讨论设计里「讨论不污染 PM 上下文」的原则 |
| 讨论里需要人工确认的写操作 | P3 | 讨论 Agent 本身是只读的；需要写入的出口都经客户端确认，与延迟放行同一种模式 |

**结论：** 搁置提醒不该作为讨论功能的一个特例单独实现。它应该是 Timers 和 Outbox 的第一个使用者。先做 P1 和 P2，讨论功能的 P2 阶段（结果与归档）就能直接用上。

---

## 7. 需要用户拍板的事项

建议项放在每题第一位。

- [ ] **D1 · 搁置提醒的默认策略。** 建议每个项目每天最多合并提醒 1 次，静默时段 22:00–09:00；「别再提醒」默认作用于单条讨论，在项目设置里另提供「本项目关闭」。也可以每条讨论单独提醒，更及时，但讨论多时会刷屏。
- [ ] **D2 · 计时器调度器放在哪里。** 建议 P1 先放在每个项目的 Deliverer 上，改动最小，PM 不在时补发；P4 之前再上移到 dudu 常驻服务，做成全局唯一调度器。也可以一开始就放在常驻服务，准时性最好，但要动服务进程和跨机路由。
- [ ] **D3 · PM 休眠是否开启、怎么开启。** 建议做成按项目 opt-in，默认关闭；先在一个低频项目上用 Claude 席位试用两周，再看 token 和首响数据。也可以默认开启，省得多，但首响变慢、多引擎差异的风险会落到所有项目上。
- [ ] **D4 · 人工审批超时的默认处理。** 建议超时视为拒绝并通知；也可以超时后一直挂着，每天在 digest 里提醒一次。

---

## 8. 调研方法与未验证项

**依据：**

- 原文全文（2026-12-05 抓取）。
- dudu `main` `d660dcf` 源码：`events/deliverer.py`、`project/rotation.py`、`procs.py`、`hooks.py`、`manager/seat.py`、`manager/launch.py`、`manager/service.py`、`messaging/mailbox.py`、`project/operations.py`、`project/turn_reducer.py`、`quick/service.py`。
- `dev/swarm-p4-monitor-ui` 上的 `swarm/lifecycle.py`、`swarm/handoff.py`。
- 设计稿：`pm-orchestration-architecture.md`、`repo-discussion-sessions.md`、`cross-vendor-swarm.md`。
- 证据：`evidence/pm-rotation-monitor-exit`、`evidence/rotation-sync-630`、`evidence/rotation-vs-compaction`。
- 项目对话中 #592、#625/#626 的记录。

**未验证项：**

- 没有运行任何代码，没有在业务席位上做实验。
- Claude Code「hook 延后工具调用」的具体字段和语义，以及 Codex、pi、Agy 的 resume 能力，都没有实测。
- P4 的冷启动延迟和 token 节省没有数据，表中写的是预期，需要按 §5.5 的验收步骤测量。
- 原文给出的数字只有成本对比（78% 和约 40%）；文中的轮询间隔、上限和静默时段等数值都是本文的建议，不是原文内容。
