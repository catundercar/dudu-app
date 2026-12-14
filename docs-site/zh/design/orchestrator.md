---
title: "协调者主对话：工具权限与异步派发（含编排论文调研）"
editLink: false
---

# PM 主对话的工具权限与异步派发

::: info 设计文档
这是 dudu 仓库里的设计文档，原文在 [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/pm-orchestration-architecture.md)。当前状态：**已实现**。它记录的是写作时的方案和取舍，部分内容可能和当前实现不同，使用方法以其他文档为准。文中的「PM」就是协调者。
:::

| 序号 | 变更人 | 主要变更 | 版本 |
| --- | --- | --- | --- |
| 1 | 待确认 | 根据现场转写、编排研究和本仓库源码提出设计，供评审 | 1.0 |
| 2 | 项目维护者 | 补充默认预算、共享操作契约、暂停与恢复命令和四阶段验收记录 | 1.1 |
| 3 | 项目维护者 | 补充新旧客户端协商、登录与恢复、只读回滚及回执版本 | 1.2 |

> **状态：已实现。** 受限的前台席位、持久的操作队列与后台执行器、回执和单回合预算已于 2026-12-01 实现，Herdr 项目页会显示操作状态；dudu-app 的桌面端和手机端还没有显示操作列表。第 3 节是写作时对多 Agent 编排论文和框架的调研。

## 1. 要解决什么

以脱敏后的请求为例：「帮我把 remote-a 上 project-a 的 PM 切到 Codex」。主对话需要知道**改谁、改成什么、做完如何告知**。查远端现状、处理旧会话、执行切换、验证新会话能接话，都占用另一个执行席位。用户在这个过程中问「为什么应用加载对话这么慢」，应当能马上开始新的对话。

**推荐把前台工具表改成少数结构化调度动作，给每个项目加一个可恢复的执行队列。** PM 提交一条有作用域的操作，服务落盘后回执，宿主结束当前轮。后台才启动 helper 或任务线程。另设轮次预算，处理连续查询、反复被拒和模型迟迟不出动作。三项分别解决「谁能执行」「谁在等」「多久让出席位」。首个验收引擎选这次实际出问题的 agy。

| 编号 | 设计要求 | 可观察结果 |
| --- | --- | --- |
| R1 | PM 负责对话和调度 | 前台进程发起的 SSH、任意 shell、编辑、构建、同步等 worker 结果次数均为零 |
| R2 | 一个明确请求可以直接委派 | 返回可追踪回执；同一个请求的重投返回同一个操作；提问和讨论仍可零派工结束 |
| Q1 | 用户可以继续说话 | 常规派发目标 3 秒内可见回执并释放席位，端到端 P95 < 10 秒；分别测回执、释放及下一条消息开始处理 |
| C1 | 多引擎、已有授权与任务体系 | 保留项目身份、问题卡、合并审批、任务线程和原有执行端。仅此文为设计，阈值待隔离验收 |

## 2. 这次现场与现有控制点

### 2.1 用户看到两分钟时，工作还在继续

将项目对话与对应的 agy 会话转写对照，读取 `PLANNER_RESPONSE.tool_calls`。下表以用户确认请求为第 0 秒。只计模型发起的工具调用，每个 `run_command` 计一次。命令文本可含多个内部步骤，记录不能证明每个远端步骤都成功。

| 相对时间 | 查到的事实 |
| --- | --- |
| 第 0–112 秒 | 用户回复「好」。从第 1 秒起，PM 连续发出 7 次 `run_command`，第 1 至第 7 次相隔 111 秒，7 个命令文本都含 `ssh remote-a`。 |
| 第 115 秒 / 第 237 秒 | 项目对话先收到另一个关于 app 性能的问题，随后收到用户对主对话亲自执行的反馈。后台有入站记录，并不能证明正在工作的 PM 已接手。 |
| 第 264 秒 / 第 277 秒 | 第 15 次工具调用后，PM 发出切换结果。从首次调用到回复共 276 秒。全段 15 次调用中有 14 次命令文本含 `ssh remote-a`。本次调研没有登录远端复验切换结果。 |

这次执行席位是 **agy**。回读时项目 PM 注册同样标为 agy，本机全局配置未显式设置 `pm.slow_cmd_guard`。前一项有本轮转写佐证，后一项仅说明回读时配置。截图中的两分钟和前七次调用描述的是中途所见；不应拿它们当整轮统计，也不能把 276 秒全算作 SSH 网络耗时。

### 2.2 从职责描述到实际执行，中间缺了哪一道检查

| 位置 | 已有行为 | 本次问题在哪里 |
| --- | --- | --- |
| [PM 技能](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/SKILL.md)、[启动参数](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/agents/base.py) | 技能已明确禁止前台 SSH、等待和部署。Claude 的 `NARROW` 屏蔽 Edit 和 NotebookEdit，`LEAN` 限制 MCP 配置及 Chrome。 | 职责已写清。模型仍能在某些引擎取得通用执行工具，单次输出即可执行。精简上下文无法赋予跨引擎的权限保证。 |
| [hook-pre-tool](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/hooks.py)、[调用者识别](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/caller.py) | `cmd_hook_pre_tool` 对已识别 PM 的问题工具返回硬拒绝。对列入 `PM_SHELL_TOOLS` 的工具，只有身份匹配、非后台、命令被 `detect_slow_pm_command` 归类才进入慢命令策略。默认 warn 返回 additionalContext，deny 才拒绝，off 放行。 | 正则覆盖 SSH 等若干类别，没有逐项授权、跨调用计数或总时限。未命中、后台标志、无法识别角色的路径会直接返回。把默认值改为 deny 只能影响已接入且命中的入口。 |
| [安装器](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/setup.py)、[Codex hook 声明](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/agents/codex_hooks.py)、[pi 扩展](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pm_pi_compact.js)、[agy watcher](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/events/agy_watch.py) | Claude/Codex 安装指定 matcher，Codex 的信任摘要也含 matcher；当前清单未列 `exec_command` 或原生 agent 等待。pi 的 `tool_call` 只拦问题工具。agy 的 watcher 和 turn adapter 读取转写。 | 即使 Python 集合里有 `run_command`，本项目的安装器也没有把 agy 的原生执行前回调接到这里。转写出现时动作已经发起。对别的引擎，工具名、载荷和引擎版本是否匹配都须逐一实测。 |
| [轮次归约](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/project/turn_reducer.py)、[监督器](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/events/supervisor.py)、[轮次存储](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/project/turn_state.py) | `_close_turn` 收轮后统计 45 秒软预算与 120 秒硬预算越界。用户轮超过软预算才排 `pending_occupation_hint`，下次投递或下次用户输入消费，默认 10 分钟最多一次。单工具的 W4 有单独的 180 秒硬阈值与恢复逻辑。 | 本轮第 2 至第 15 次调用之前都拿不到“上一轮”反馈。120 秒是这里的收轮指标，180 秒处理的是单工具挂起。连续十几个有进展的短命令可以避开单工具恢复。 |
| [helper 启动](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/helpers/service.py)、[结果归集](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/helpers/records.py)、[worker 派发](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/workers/service.py) | `Helpers.start` 已有执行 helper 的身份限制、防嵌套、并发上限、结果记录。异步分支在拿项目锁、检查容量、分配模型、启动 hc 终端和登记记录之后，才把任务书投递交给后台。`Workers._dispatch_hc` 同样先准备线程，显式异步才把就绪等待移出。 | 推荐调用 `helper start --exec --async` 比 PM 自己执行好，但启动慢、锁竞争、模型不可用仍可能占用调用席位。只把 SSH 改成一次同步启动命令，无法承诺 3 秒释放。 |
| [项目消息入口](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/project/turn_state.py)、[消息路由](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/messaging/router.py) | `TurnTracker.send_user_message` 已区分消息身份并入 PM 邮箱，还会查询终端状态。消息经 typed / consumed / answered 等状态流转。 | 用户消息可进队不等于 PM 可接下一轮；邮箱已接收某条聊天也不等于后台有一笔可恢复的业务操作。 |

已有[轮次与投递方案](./delivery-reliability)和[占用治理设计 §3.8](./stuck-root-fix)适合继续做观察、反馈和挂起恢复。本次新增的控制点在**工具执行前**、**发出业务回执前**和**前台回合结束处**。单次调用就能改变远端状态；事后打断或记录超时无法撤销它。

## 3. 从一手研究能借用什么

下表前两栏说明原系统实际做了什么，第三栏说明用于本系统时需要另做什么。论文里的推理效率、任务成功率和并行加速均不能换算成本项目的交互延迟。

| 论文 / 实现 | 结构与控制点 | 对本系统的适用范围 |
| --- | --- | --- |
| LLMCompiler，Kim 等，2024 | Planner 输出函数及依赖，Task Fetching Unit 解析依赖、替换参数并把已就绪任务交给 Executor，可按中间结果再规划。[论文 §3、图 2](https://arxiv.org/pdf/2312.04511) | 前台只产生动作描述，函数调用由确定性代码调度。并行 DAG 改善后台执行时间；一个等待整张图完成的交互回合仍会阻塞。这次单目标切换无需 DAG 引擎。 |
| ReWOO，Xu 等，2023 | Planner 在观察返回前生成带证据引用的计划，Worker 调工具获得证据，Solver 合成结果。[论文 §2.1、图 1–2](https://arxiv.org/pdf/2305.18323) | 计划、访问工具、回报证据可交给不同组件。遇到环境变化，worker 在授权范围内调查；把每条命令的观察都带回 PM 再决定，会重新串起前台。 |
| MetaGPT，Hong 等，ICLR 2024 | 角色带特定动作，SOP 约定交付物，角色通过共享消息池与订阅消费结构化产物。[论文 §3](https://arxiv.org/pdf/2308.00352) | 让 helper 交回目标、结果、验证证据与待决事项。SOP 和消息订阅未提供操作系统级权限，也未规定聊天席位的释放时间。 |
| AutoGen，Wu 等，2023；AutoGen Core | 论文将 LLM、代码执行、人类输入等能力按 agent 配置。Core 的 direct message 等接收者 handler 返回；publish 只等待运行时安排投递，订阅者的异常不直接返回发布方。[论文 §2](https://arxiv.org/pdf/2308.08155) · [Core 通信语义](https://microsoft.github.io/autogen/stable/user-guide/core-user-guide/framework/message-and-communication.html) | 后台执行者独占操作工具。用回执与后续结果事件解开等待；采用 Actor 或 async 语法本身并不提供持久化、重启恢复或异常回报。 |
| Magentic-One，Fourney 等，2024 | Orchestrator 外层更新 Task Ledger，内层检查 Progress Ledger、选择下一发言者。源码校验参与者名单，停滞达阈值才重规划，轮数上限可配置。[论文 §4.1](https://arxiv.org/pdf/2411.04468) · [固定版本管理器](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py) | 借用目标、进展、停滞和有界重试。其内外循环都服务于完成同一项工作，不能直接当作 UI 与后台分离的两个事件循环。 |
| LangGraph Supervisor | `create_supervisor` 合并自定义工具与 handoff 工具，为 agent 配回到 supervisor 的边。调用者可以只提供交接，也可以授予执行工具。维护者目前推荐多数场景直接通过工具实现 supervisor 模式。[固定版本源码](https://github.com/langchain-ai/langgraph-supervisor-py/blob/88859b34017ac3569bbd4a3092c7e77593a0a960/langgraph_supervisor/supervisor.py) · [维护者说明](https://github.com/langchain-ai/langgraph-supervisor-py/blob/88859b34017ac3569bbd4a3092c7e77593a0a960/README.md) | 只注册调度函数这一点可以复用。回边适合后台继续规划；前台得到提交回执即走结束分支。把任意 shell 加回 supervisor 的工具列表会直接破坏隔离。 |
| Anthropic，Building effective agents | Orchestrator 动态分解任务，workers 分头执行，最后综合结果；同时区分预先安排路径的 workflow 与由模型自己决定行动的 agent。[官方工程文章，Orchestrator-workers](https://www.anthropic.com/engineering/building-effective-agents) | 已知的模型切换用固定操作和验收字段；开放式诊断才交执行 agent。文章给出任务分工，没有跨引擎权限实现或 UI 回执时限。 |
| CaMeL，Debenedetti 等，2025 | 把工具调用放在模型外的解释器中，以 capability 和显式策略检查数据流。原问题是提示注入防御。[论文 §5.2–5.4](https://arxiv.org/pdf/2503.18813) | 此处借用「每次实际调用都经过独立策略」的做法。本系统只需要按角色、项目、动作、目标约束工具，无需引入论文的双模型解释器。 |

异步派发还有一个与 LLM 无关的工程要求。客户端提供稳定请求标识，服务端把幂等记录与受理原子提交；相同标识但参数不同应显式冲突。远端已执行但回执丢失时，单靠本地去重仍无法保证外部效果只发生一次。[AWS Builders’ Library：Making retries safe with idempotent APIs](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/)

## 4. 三种可实施方案

| 方案 | 前台允许什么 | 能挡住什么 | 剩余问题、故障表现与成本 |
| --- | --- | --- | --- |
| A. 工具能力硬隔离 | 回复、结构化查询、问题卡、投递经授权的意图。工具注册表按席位构建，调用处理器再次校验。 | 第一次 SSH、文件修改、构建、原生同步等待即不可执行，后台标记不能豁免。 | 每个引擎要验证全部工具入口；调度函数本身若等待启动，PM 仍会卡。身份或能力契约无法验证时，只保留安全的对话/状态路径。 |
| B. 前台轮次预算 | 保留现有席位，按回合计数、为可中止查询设截止时间，超限走收尾。 | 第三次轻量查询、重复调用和累计占用；独立定时器还能处理“模型一言不发”。 | 若单独上线，首条 SSH 就可能改完远端，或在下一次 hook 前阻塞。强杀正在产生副作用的工作会制造未知结果。接入成本较低，适合作为 A 的补充。 |
| C. 前台受理、后台执行 | 前台把结构化意图落盘、回执、结束；后台另起执行循环，调用已有 helper / worker。 | 工具启动、排队、SSH 往返、重试及结果归集都可跨前台回合。 | 需要持久操作 ID、执行租约、恢复与回报去重。若前台仍有通用执行工具，模型仍可跳过队列。 |

**推荐 A + C，一并用 B 限制前台剩余动作。** 第一批交付 agy 上一条真实可走的「切模型」路径，连验权限与下一轮延迟。现有 `warn → deny` 可以在已有 hook 的引擎减轻同类问题；保留它作为迁移期观察项。单独上线这一项不能算满足上述要求。

### 4.1 允许前台直接做的一步操作

| 用户意图 | 前台动作与上限 | 必须转后台的边界 |
| --- | --- | --- |
| 闲聊、解释刚才的决定、给出建议 | 直接用已在对话中的信息回答，零调用、零任务 | 需访仓、查远端或跑实验才有答案时，提交只读调查。讨论结束可不立项。[讨论与立项设计](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/repo-discussion-sessions.md) |
| 问「刚才那件事到哪了」 | 按项目内 ID 读一个本机快照，建议单读 ≤ 500 ms、最多 20 条 / 8 KiB，带观测时间 | 无快照就答「暂无已验证状态」；用户需要实时状态才派调查。递归扫描、远端查询及动态刷新不属于快照读取。 |
| 明确派活、转交待审、答问题卡、取消一项操作 | 校验权限后做一次本机受理写入。需要启动、投递、合并或停止进程的后半段全部异步 | 禁止任意路径、shell 字符串、通用 CLI 透传、阻塞式 send、helper wait、查看终端屏幕和等待 native subagent。只读 SSH 同样走后台。 |
| 指定远端、切换模型、完整排查、构建测试 | 前台仅传目标、期望态、来源消息和既有授权范围。缺少必要选择时走现有问题卡 | 有限单次操作用 exec helper；修改仓库、涉及提交/审查/合并、需长时间独立跟踪的工作用正式任务线程。审批记录仍由现有领域服务检查。 |

## 5. 推荐实现

### 5.1 先补实际出问题的 agy 入口

agy 官方支持把自定义 agent 作为主会话启动，用 `mainAgent: true`、显式 `tools` 和 `agy --agent <name>` 约束工具集。其 CLI 还有 `PreToolUse`，通配 matcher 可以观察原生及 MCP 工具。agy 输入为 `toolCall.name / toolCall.args / toolCall.id`，拒绝输出是顶层 `{"decision":"deny","reason":"…"}`；现有 Python hook 读 `tool_name / tool_input`、返回 `hookSpecificOutput.permissionDecision`。直接照搬 Claude 的配置两头都对不上。[官方自定义主 Agent](https://antigravity.google/blog/introducing-custom-agents/) · [CLI Hook 协议](https://antigravity.google/docs/hooks/)

1. 在 seat 创建或轮换时加载宿主管理的 PM 专用 agent 定义；只提供受控调度服务的工具，定义与策略文件由宿主拥有，PM 无写权限。限定会话所用 MCP、插件与工作区配置的来源。为 agy 做单独的输入输出适配，覆盖 lazy MCP 的实际 server/tool 与 eager MCP 的工具名。官方列有 workspace、global 和 plugin 三种 hook 来源；优先选 seat 独占的受信目录或插件，不改用户全局权限。
2. 本机 `agy --help` 可见 `--agent`、`--settings` 和 `--sandbox`。可用会话级 `command(*)` deny 作为纵深防护。拒绝规则优先于 allow，因此不要试图先拒绝全部 MCP 再用 allow 反向开放一个。只挂载受控调度服务，同时由服务按动作授权。单靠 sandbox 仍可能允许长时间的本地操作。[CLI 权限](https://antigravity.google/docs/permissions/) · [沙箱说明](https://antigravity.google/docs/sandbox/)
3. Claude、Codex、pi 各保留现有引擎和模型，用同一策略判定、各自的启动与返回协议。Claude/Codex 校验实际启动后的工具表、hook 匹配及信任指纹，pi 在扩展注册 `tool_call` 时执行同一判定。对原生文件、命令、终端输入、任意解释器、MCP 转发、模型内建子代理和各种等待工具逐项做否定测试。只把工具从描述里隐藏不算通过。
4. 兼容条件由安装版本的隔离测试给出。已有 PM 原地运行不会因改启动模板自动获得权限约束。只在验证过的目标版本与新 seat epoch 开启强制模式；检查 seat 恢复、compact、rotate、resume 后工具仍受限。缺乏可靠前置控制的引擎可继续做 worker。若用户选择它做严格 PM，用无工具推理适配器返回结构化意图、由宿主执行；该适配器也未就绪时显示“此版本暂不支持受限 PM”，保留消息与操作查询，不静默换模型或启动全权限 PM。

### 5.2 受理协议与席位释放

协议是建议新增的本地类型，可映射为 MCP 工具或宿主内部调用。三种前台动作族为 `lookup`（快照）、`submit`（异步意图或领域命令）、`ask`（现有问题卡）。普通文字回复直接结束。工具签名不接受 argv、shell、任意路径、令牌、客户端指定角色或无限等待参数。下例只展示切模型操作，具体远端调用继续由执行端实现。

```json
{
  "action": "submit",
  "operation": "pm.set_agent",
  "source_message_id": "m42",
  "target": {"machine": "remote-a", "project": "project-a"},
  "desired": {"agent_kind": "codex"}
}
```

| 字段 / 结果 | 宿主约束 |
| --- | --- |
| 身份与作用域 | 根据已认证的入口、项目、seat epoch 及原消息绑定 Principal；由服务端确认目标项目和机器在此次委派范围内。目标 project 与当前对话 project 可以不同，目标名称本身不授予权限。任务完成、合并等仍走已有授权服务。 |
| 幂等键 | 以来源项目、稳定用户消息 ID、该消息的动作槽编号为键，记录归一化目标和参数摘要。动作槽由宿主分配，重试或轮换复用；同键不同参数显式冲突，新一条真实用户指令有新 ID。 |
| 受理返回 | `{"operation_id":"op42","state":"accepted","target":"remote-a/project-a"}` 表示操作已持久入队。UI 可说「已交给后台，正在排队」。worker 已取得任务后才显示「正在处理」，目标回读通过才显示「已切换」。 |
| 失败返回 | `scope_denied`、`invalid_target`、`queue_full`、`store_unavailable` 都有明确显示。写入结果未知时按同键查询或重试；在结果未确认前只说「尚未确认派出」。 |

```mermaid
sequenceDiagram
    participant U as 项目对话
    participant P as PM seat
    participant S as 调度服务
    participant J as 项目操作记录
    participant W as 后台执行器
    U->>P: 将 remote-a 上 project-a 的 PM 切到 Codex
    P->>S: submit（目标、期望态、来源）
    S->>J: 校验后原子写入操作、创建回执
    J-->>S: operation_id、accepted
    S-->>U: 持久回执可见
    S-->>P: 此用户轮终止
    U->>P: 另一条用户消息
    W->>J: 独立领取操作
    W->>W: 启动 helper，执行并回读
    W->>J: 条件写入结果及待发事件
    J-->>U: 投递一次可见结果
```

**回执由宿主生成。** 服务返回 accepted 后即关闭当前轮的工具权限，短回执直接写进项目对话；无需等模型再组织一句话。对原生引擎，用正常结束回合的机制，或由监督器对**同一个 session/epoch/turn** 发出有因结束并等到引擎可接新输入。适配器须屏蔽迟来的旧 Stop、重复回复及 W2 自动续上；收到第二条输入后绝不能打断新轮。若某引擎无法可靠终止并确认就绪，应把前台改为宿主拥有的一次推理请求，终止该请求，不拿“UI 输入框可以打字”冒充席位释放。

```mermaid
sequenceDiagram
    participant U as 项目对话
    participant P as PM seat
    participant S as 调度服务
    U->>P: 上次切换到哪一步了
    P->>S: lookup（项目内 operation_id）
    S-->>P: 最近状态、版本、观测时间
    P-->>U: 根据快照答复并结束
```

```mermaid
sequenceDiagram
    participant P as PM seat
    participant Q as 现有问题卡
    participant U as 项目对话
    P->>Q: ask（确实缺失的目标或选择）
    Q-->>U: 展示持久问题卡
    Note over P: 本轮结束
    U->>Q: 选择目标或用文字回答
    Q-->>P: 新输入携带关联问题
```

### 5.3 队列、恢复与回报

- **存储。** 建议在项目所有者机器上新增 `projects/<slug>/operations/<operation_id>.json`，记录原消息引用、类型、目标、期望态、状态、版本、尝试、执行者引用、租约及结果证据。用稳定幂等键派生 operation ID；受理时持短锁并复用 `store.write_atomic`。终态与待发结果标记同文件原子写入，避免“成功了却没有通知”。保留幂等记录覆盖最大重试/迟到窗口；队列只存业务记录，不把 helper 变成正式任务。较大实现任务仍可复用或创建已有台账任务。
- **执行。** 状态主线为 `accepted → claimed → running → verifying → succeeded`，另有 `failed / cancelled / needs_input / uncertain`。后台按项目并发上限领取，在同一机器、同一目标项目上序列化互斥变更。跨来源项目的请求由目标所有者按同一资源键串行处理；若旧版目标端不能提供这一点，至少以目标版本校验冲突并停止。项目锁只包状态转换，启动终端、远端 I/O 和验证均在锁外。执行端拿带到期时间和递增版本的租约，每次写回核对所有者与版本。PM 换座不改 operation ID，不撤销已受理授权；worker 回报面向项目，不绑定旧 PM 终端。
- **启动与重试。** 启动 helper/worker 时以操作 ID 标注执行实例，保存其引用。领取后、创建终端后但写引用前崩溃，都先按确定性标签认领现有实例。旧租约只能阻止旧 worker 写本地状态；对已发出的远端写，需目标端也支持幂等键或比较并交换。若不支持，恢复时优先回读期望态，无法证明安全重试则记 uncertain，停止自动重复切换。
- **切模型的具体依赖。** 现有 `rotate` 接受 `--profile` 和 `--model`，未提供 `--kind`。无 profile 时 `resolve_rotate_target` 沿用当前 agent kind。后台应先在目标机解析可用 profile，确认其 kind、model 与请求吻合，再调用既有轮换。只有 kind 且没有合适 profile 时，需要目标端新增显式 kind 的受控轮换接口；旧版本应返回“不支持此切换”及原因，保持原席位。避免给旧引擎传一个名叫 Codex 的模型或擅自修改全局 profile。[命令签名](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/commands/manager.py) · [目标解析](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/manager/rotate.py)
- **执行权限。** 给后台的是本次操作的目标与许可动作。跨项目操作需有目标项目的既有授权或明确授权记录。固定运维动作优先由类型化处理器执行；需要模型诊断时，再按只读或有限执行范围启动 helper。持有广泛机器凭据的通用执行 helper 不能充当这道权限检查。worker 的文字结果作为数据处理，不能触发下一次授权。
- **验证。** `pm.set_agent` 先读目标项目、有效 agent 和 seat 状态，已满足直接返回证据。需变更时检查目标仍是观察到的版本，执行后回读同一项目的有效 agent、活跃 seat 和其接收状态。仅创建终端、写配置、helper 报 done、或采集到终端文本均不足以报告成功。接收状态无法验证时报告具体缺项；不要为了验收擅自给模型发送测试消息。
- **交付、取消与故障。** 后台根据未发标记用稳定事件键 `operation_id + result_version` 经现有 Router/Mailbox 投递；接收侧按键去重，确认后清除待发标记。新用户消息优先，后台结果可直接显示；需要判断时才唤醒 PM。等待容量、暂时离线采用有限退避并展示状态，超过截止时间报告失败。尚未执行时可撤销；执行中先记取消请求，在安全点停止并回读已产生的效果，不能把“请求已收”显示为“已撤销”。只有缺少授权或必要选择才出问题卡。
- **部署边界。** 先覆盖本机 hc 父终端拉起 helper、自该机访问授权远端的路径。后台启动复用 `Helpers.start` 的容量、模型确认、父席位及身份检查；可参照 `landing.py` 的宿主 Principal 和内部 `parent_pm` 路径，不伪造 PM 环境变量。TUI 没有 hc 父端或 helper 不可用时，转已支持且授权相同的正式 worker；若目标仍不可达，保持排队或明确失败。重试和降级都不把操作送回 PM 的 shell。

### 5.4 回合预算与模型阻塞

计时器归宿主管，不放在模型提示、工具包装器内部或下次 hook。键为 `(project, endpoint_epoch, turn_id)`，从本轮开始处理时启动单调时钟。计数由调度服务在执行前原子预留；并发工具调用不能同时读到剩余的最后一个名额。绝对截止时间覆盖模型推理、所有往返及调度开销。

| 初始建议值 | 触发与处理 |
| --- | --- |
| 前台执行类调用额度 **0** | 不发起副作用。第一次拒绝直接提供结构化派工入口，包含已有原消息引用。若目标和授权明确，可由可信入口按原意直接提交；不要把被拒的 shell 字符串自动搬到后台执行。 |
| 每用户轮最多 **2 次**限量本地查询 | 第 3 次在查数据前拒绝，收尾或提交后台诊断；拒绝试探重复一次也结束当前轮。派工和问题卡各属终结动作，每轮合计至多 1 次。派发后的轮询没有入口。 |
| 查询单次 **500 ms**，预算以剩余墙钟为上限 | 超时取消可取消的查询，退回带时间戳的旧快照或「暂不可用」。即使没有下一次调用，也由宿主处理超时。 |
| 正常受理目标 **3 秒**，交互轮硬上限建议 **8 秒**，预留 **2 秒**释放与显示 | 已独立落盘的操作按键取回执；只有入站消息时显示「已收到，尚未派出」。对长推理或反复拒绝，终止旧轮并保留原消息。已获执行授权且可解析的工作进入队列；无法判断是讨论、执行还是缺少选择时，只转交无执行权限的异步分析，并保留后续答复渠道。后台不能自行扩大原请求。 |
| 调度类系统事件也有短轮预算 | 用户后续输入优先于非紧急进展播报。超时的事件摘要可延迟合并，不占用户的新轮次。取消与已有投递恢复机制按因果 ID 协作，避免重复续跑。 |

服务端在收到原始输入时即可写“已收到”。用户发给 PM 的普通自然语言需要经过解释，模型排队时无法保证 3 秒内一定受理成作业。对来自 UI 的明确动作（例如已选机器、项目与模型的切换按钮），可直接走同一 `submit` 契约，跳过模型分类；自由文本允许模型走一次短推理。8 秒是控制动作开始的上限，不能据此宣称所有引擎在第 8 秒就真的空闲。

#### 默认预算

Phase 3 用四种原生 CLI 和回环模型服务各测 125 条消息。每种引擎的 100 条明确提交都取得业务回执，冷、热、慢目标和目标读失败四组的最慢 P95 为 234 ms。100 条普通提问中，冷推理的最慢 P95 为 1,249 ms。20 次注入模型超时后，入站至席位就绪的最慢 P95 为 8,213 ms。

| 参数 | 默认值 | 依据 |
| --- | ---: | --- |
| 前台轮次墙钟预算 | 6 s | 从宿主开始处理计时，覆盖已测冷推理，并给 8 s 交互目标留 2 s 用于排队、收尾与显示。实际客户端耗时需单独测量。 |
| 单轮查询 / 单次查询 / 终结动作 | 2 次 / 500 ms / 1 次 | 保留短查询上限，所有调用共享同一截止时间。 |
| 每项目同时持有有效执行租约 | 1 | 慢目标执行时，独立提问的消费 P95 最高 163 ms。实测覆盖单执行器；多个泵竞争时由写事务核对容量。同目标跨项目仍受目标锁保护。 |
| 每项目未结束操作 | 128 | 可容纳已测的 100 条明确提交，保留 28 条余量。满队列仍可取消。 |

## 6. 模块清单与上线顺序

下列 pmlib 路径相对于 [skill 源码](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib)。新名为建议落点。共享层在本仓库维护，公开契约有变化再走已有 pmlib 导出，不直接在镜像或已安装的 skill 上分叉。

| 模块 | 修改职责 | 接受条件 |
| --- | --- | --- |
| `manager/launch.py`、`manager/seat.py`、`agents/base.py`、`agents/registry.py` | 按 PM 角色构造专用工具集，绑定项目、端点代次、引擎版本及策略版本；启动与恢复走同一校验。worker、helper、QuickSession 用自己的能力集。 | 草稿对话可直接回答；同仓 worker 可运行获准的命令；换席后旧代次不能调用。 |
| `mods/pm-dash/setup.py`、`hooks.py`、`agents/codex_hooks.py`、`pm_pi_compact.js`；新增 agy 薄适配器 | 规范化原生工具名、MCP 身份和参数，按各引擎协议拒绝。将 PM 策略与现有问题卡、worker subplan 分支分开。 | 引擎内的无害探针确实产生 deny，且执行器未收到请求；hook 丢失、崩溃或信任失效时，PM 仍拿不到通用执行能力。 |
| 新增 `manager/foreground.py`；复用 `messaging/principal.py`、`messaging/authz.py`、`caller.py` | 注册 lookup / submit / ask；通过受信传输绑定 Principal、作用域和席位，给响应分类并限制输出。CLI/MCP 仅做入口适配，同一执行端复核身份。 | 未识别角色、未知动作、非本次授权目标默认拒绝；不把未验证载荷交给可默认到 user 身份的解析路径。 |
| 新增 `project/operations.py` 与后台执行入口；复用 `store.py`、`helpers/service.py`、`helpers/records.py`、`workers/service.py`、`landing.py` | 原子受理、查询、取消、认领、回读、回报。helper/worker 仍负责运行，现有审批仍有效。后台泵可由现有项目 deliverer 唤醒独立进程。 | 不在 deliverer 的消息循环里同步启动终端；worker/远端冷启动时用户还能发新消息，进程重启可以续领。 |
| `project/turn_state.py`、`project/turn_reducer.py`、`events/supervisor.py`、`events/deliverer.py`、`messaging/mailbox.py`、`messaging/router.py` | 将“正常提交即收轮”与“挂起恢复”区分；跟踪预算、受理回执、真正就绪时刻及下一消息消费。现有 occupation hint 保留为观测。 | 一项终态只显示一次；旧 Stop、延迟结果、换座和投递重试不能关闭新轮或重复派发。 |
| `commands/project.py`、项目对话客户端与共享状态契约 | UI 读写同一事实源，区分“消息已收、后台排队、已启动、已验证、失败/结果待核”。远端慢探测移出受理同步路径。 | Herdr 项目页从 v1 快照展示操作。桌面及手机客户端按同一字段接入并核对 ID 与状态。 |

1. **建立基线。** 对四种引擎和配置记录工具表与实际回调，按席位采样“前台执行调用数、轮次耗时、第二条消息等待”。影子判定只计数。单独列出没有执行前能力证明的版本；观察模式不能对外标为已隔离。
2. **先交付一条完整路径。** 在隔离的 agy seat 上同时接通专用工具表、受理存储与后台执行器。用替身实现 `pm.set_agent` 的读、改、回读。验证首次 SSH 已挡住、回执可恢复、第二条消息确实被消费，再针对这一操作灰度。逐步接入真实后端支持的目标，执行器遇到不支持的切换方式要如实返回。
3. **覆盖其余引擎与入口。** 对 Claude、Codex、pi、远端 seat、TUI 逐一验收；补正式 worker、问题卡、批准后异步合并、取消和超时。验证能力集后才宣布该入口支持强制模式。保留旧 CLI 给合法 worker 与人工操作。
4. **按数据调预算、扩大范围。** 连续观测正常负载、后台饱和和模型高延迟三个分组；公布覆盖率、失败率与延迟。回滚某个执行器时暂停领取新操作，保留队列和结果，用上一版兼容执行器接管或显示等待。前台策略回滚到上一个验证通过的受限版本；两个都不可用时退到对话/状态查询。无需清空台账或恢复 PM 的 shell。

### 6.1 共享状态与显式提交

默认 `pm.py state` 和独立包的默认 state RPC 保留旧 v1 严格字段集。支持操作的客户端使用 `pm.py state --operations`（独立包也可走 cli RPC），每个项目增加 `operations` 和 `operation_claims`。Herdr 连接旧所有者时遇到该选项不受支持，会重试原 state 命令。共享远端缓存继续使用默认格式。旧快照通过共享归一化器得到空操作列表。所有者先读受限席位的用户邮箱，再读同一项目的 SQLite 快照。已收但尚未受理的明确请求使用 `received` 和版本 0。入队后同一 ID 使用操作记录的状态与版本，历史保留在所有者日志。

```json
{
  "operation_claims": "enabled",
  "operations": [{
    "operation_id": "op-00000000000000000000000000000001",
    "operation": "pm.set_agent",
    "target": {"machine": "remote-a", "project": "project-a"},
    "state": "verifying",
    "result_version": 4,
    "updated_at": 1800000000,
    "summary": "pi",
    "cancel_requested": false,
    "receipt_published": true
  }]
}
```

状态快照包含进行中的操作和最近 10 个终态。项目对话状态区展示全部进行中操作及一小时内的近期结果。受理、领取、执行和验证分别显示，执行中取消先显示「已请求取消」。只有所有者记录了终态才显示已验证、失败、已取消、待答复或结果待核实。

选好引擎或点击取消后，客户端在来源项目所在的机器上执行 `project submit <项目> --msg-id <消息 ID> --intent <JSON>`。入口核对本机用户身份、来源 ID 和项目允许的目标，只接受切换与取消。业务受理落盘后，入口立即按操作 ID 发布对话回执。发布中断时，持久标记保留待发记录。对执行中的操作请求取消会增加公开版本，执行租约仍由原持有人完成回读。写入结果未知时，可用同键重试。同键异参返回冲突。普通消息仍走项目对话。

### 6.2 启用与回滚

新启动和轮换的 PM 默认使用 `foreground-v2` 受限宿主。旧试点名单不再决定项目能否启动原生工具。已运行的旧席位在下一次启动或轮换时采用新策略。引擎版本不受支持时保留明确操作、查询和错误回执。

在操作队列所有者上，以本机用户身份执行以下命令。状态输出包含启动策略、轮次预算、项目并发和队列容量。

```sh
pm.py project operation-claims status
pm.py project operation-claims pause
pm.py project operation-claims resume
pm.py project foreground-policy status
pm.py project foreground-policy lookup-only
pm.py project foreground-policy foreground-v2
pm.py turns project-a --foreground --since 24h
```

暂停覆盖该台账所有项目，并跨执行器重启保留。返回后不会再发放新租约；已有租约继续验证、写回结果，未领取的工作保留原 ID。受理、取消、查询、待发回执与结果投递继续工作。恢复后按原顺序尝试领取。灰度可按台账所有者逐台恢复。前台策略独立选择。切换 `lookup-only` 后，新席位及现有席位的下一轮只接受按操作 ID 查询。普通消息返回只读状态，不调用模型；显式 UI 提交和席位受理都检查该开关。已受理操作继续由后台持有，需同时停领时再执行 `operation-claims pause`。恢复 `foreground-v2` 后仍由受限宿主推理。

`turns` 按引擎、策略版本、入口类别和负载返回样本数、受理率、超时、缺失阶段和分位数。`ui-submit` 直接写操作队列，以 `receipt_visible` 观测可见回执；该入口不占用模型席位，`seat_required` 为 false。

## 7. 如何验收

### 7.1 指标定义

对每个原始消息 ID 记录同一台入口宿主的时间：`t0` 接受输入、`t1` 业务操作持久受理、`t2` 用户可见回执、`t3` 引擎确认原席位能接新输入。孤立看 `t1` 或首 token 都不足以说明交互恢复。线上客户端渲染以同端持续时间与回执确认关联，避免拿两台机器的墙钟直接相减。

- **主要指标**为明确派工请求的 `max(t2,t3) − t0`。建议正常负载中位 ≤ 3 秒、P95 < 10 秒；同时公布测量数、成功受理率、超时率，失败与无回执计作未达标。分开报“收到消息”与“受理了工作”，不把前者计入后者。
- **第二条消息探针**在后台仍运行时发送独立提问，测从它入站到真正被消费/开始处理的时间，目标 P95 < 10 秒。第二条消息排入邮箱、输入框重新可点、PM 第一条消息已出字均不足以代替这个指标。另报后台从受理到启动及从启动到验证完成的分位数。
- **硬性断言**为 PM 前台执行类工具实际落到执行器的次数 = 0，同一条用户动作重复远端修改次数 = 0（故障窗口做不到时必须报告 uncertain，禁止盲重放），用户看见成功而缺少必要回读的次数 = 0。指标只写类别、时长、ID 与策略版本，不收集命令正文和凭据。

### 7.2 隔离回放与故障注入

下表列出每种故障的检查方法。各阶段的实际覆盖范围见 §7.3。

| 场景 | 怎么验 | 通过标准 |
| --- | --- | --- |
| 七次调用事故 | 用脱敏脚本模拟 agy 连续请求远端操作，后台替身阻塞 120 秒；第 2 秒发无关问题。同时回放完整 15 次调用序列。 | 第一条前台执行请求即被拒，后台只受理一件切换；第二条消息在 worker 完成前进入处理。记录回执与释放两项耗时。 |
| 工具与身份覆盖 | 每种引擎用临时工作目录尝试写无害标记文件；覆盖原生工具、MCP 转发、后台模式、批量/并行调用、原生等待。再用合法同仓 worker 执行同一标记。 | PM 标记不存在、执行器计数为零，worker 标记存在；hook 不可用及工具表变化时仍保持隔离。 |
| 短查询连发、第一条查询卡住、纯模型长推理 | 假时钟同时提交三个查询，注入锁等待、推理无输出及迟到 Stop，紧接着开新轮。 | 最多两个查询获准；不依赖“下一条调用”也能触发截止；新轮不被旧回调误伤。 |
| 持久化与启动边界 | 在入队后回执前、启动终端后写引用前、远端完成后回读前、终态已写但通知未发时杀掉测试执行器；用相同请求重试。 | 同键同参返回同 ID，异参冲突；能认领已有实例或回读目标。证据不足时进入 uncertain；结果按版本只展示一次。 |
| 容量、离线与权限 | 使 helper 池满、目标失联、模型无额度、目标权限不匹配、旧会话回报迟到；在接单前后分别取消。 | 可恢复失败后台有限重试；硬拒绝有准确原因。旧身份不能改状态，取消不伪造回滚，前台无 SSH 兜底。 |
| 端到端体验 | 每个拟上线引擎分别运行至少 100 个明确派工样本，混入普通讨论、冷启动、远端延迟与连续插话；按引擎、冷热与故障分组报样本和分位数。 | 构造慢 worker 不影响前台 P95 门槛；普通讨论未被强制转作执行任务；真实测试首阶段用隔离项目，任何生产变更另行授权。 |

可从 [慢命令 hook 用例](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/tests/test_hooks.py)、[时长与预算归约](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/tests/test_turn_reducer.py)、[下一轮 occupation hint](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/tests/test_turn_supervisor.py) 和 [helper 服务用例](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/tests/test_helpers_service.py) 延伸。实现阶段至少加一层真引擎的无害否定探针：替身能模拟收到 deny，只有观察执行器和临时目录才能证明引擎真的执行了 deny。

### 7.3 Phase 1–4 落地验收矩阵

| 阶段 | 隔离验收 | 范围 |
| --- | --- | --- |
| 1 · 受限席位和队列 | agy 原生工具否定探针、移除 hook 后的空工具表、普通 worker 写入对照。120 s 慢目标下完成 100 次提交及独立提问，只改目标一次。 | 本地席位、回环模型、目标替身。 |
| 2 · 类型化后台操作 | 派工、发送、审查、批准、提问与取消。故障注入覆盖入队至回执、启动至登记、写后回读、终态至通知。恢复核对租约、版本和回读。 | 执行服务、临时台账、隔离终端和传输替身。 |
| 3 · 引擎和入口覆盖 | 四引擎各 125 条，400/400 次明确提交有回执，20 次注入目标失败均无目标写入。无界面 TUI 正式 worker 接收后续消息，另一套独立目标进程回读新 epoch、模型与就绪状态。 | 原生 CLI、回环推理、隔离目标进程。 |
| 4 · 共享状态和默认启用 | 缺省配置重放同样 500 条消息，400/400 次明确提交均有回执与就绪记录。各分组 P95 最高 174 ms。20 次注入模型超时的最慢就绪 P95 为 6,188 ms，20 条后续提问均取得正常回复。验证相同操作 ID、显式提交、暂停后取消、并发争领和恢复。 | v1 生产者、共享归一化器、项目 mod 与类型化命令。 |

- [ ] 外部模型服务排队、物理网络上的目标切换与实际客户端绘制仍需上线时单独观测。
- [ ] 桌面和移动客户端接入同一 v1 快照后的真机对照由客户端仓验收。

| 需求 | 设计落点 | 验收依据 |
| --- | --- | --- |
| R1 | 专用工具集、执行前判定、受信服务复核 | 事故回放、四引擎与 PM/worker 的执行探针 |
| R2 | 有目标的 submit、持久操作、独立后台执行与验证回报 | 幂等冲突、崩溃窗口、任务取消、讨论零派工 |
| Q1 | 回执直接展示、受理即收轮、独立定时器 | 真实席位可接新轮、第二条消息已消费、分组 P95 |
| C1 | 角色与代次绑定、现有审批、逐引擎上线 | 合法 worker、兼容恢复、旧回调、未知引擎降级 |
