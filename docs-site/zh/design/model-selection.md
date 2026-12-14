---
title: "派活时的模型选择与多模型组合"
editLink: false
---

# 派发时的模型选择与多模型组合

::: info 设计文档（译文）
这是 dudu 仓库里一篇设计文档的中文译文，英文原文在 [GitHub](https://github.com/catundercar/dudu/blob/c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9/docs/design/model-selection.md)。它记录的是写作时的方案和取舍，部分内容可能和当前实现不同，使用方法以其他文档为准。文中的「PM」就是协调者。
:::

> **背景**：本设计笔记研究 dudu 的协调者在派发任务时如何为 worker 选择模型，以及如何在一个任务的生命周期内组合多个模型。写于 2026 年 11 月。
> **状态：基本已实现。** `mods/pm-dash/skill/scripts/pm.py` 现已内置四个档位：`light` / `standard` / `hard` / `deep`（`dispatch --profile`），并附带按档位划分的审查模型表；两轮审查失败后，`pm.py escalate` 可升一档；派发或升档到 `deep` 之前，会先弹出用户确认的问题卡；任务记录新增 `worker` / `escalations` / `rounds` 字段；`pm-project` 侧边栏显示模型徽标。下文保留了最初的设计分析和权衡；若细节与当前代码不一致，以 `pm.py` 和 `mods/pm-dash/skill/SKILL.md` 为准。
> 模型名称和价格以撰写时 Anthropic 的公开文档为准；任何档位中的 `kind` 都可以换成任意编码 agent（Claude Code、Codex、pi 等）。

参考资料：Anthropic 的 [Choosing the right model](https://platform.claude.com/docs/en/about-claude/models/choosing-a-model) 和 [Optimizing for cost and intelligence](https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence)，以及 Claude Code 的 [advisor](https://code.claude.com/docs/en/advisor) 和 [model-config](https://code.claude.com/docs/en/model-config) 文档。

## 0. 设计时的现状

- `pm.py dispatch` 已经接受 `--kind/--model/--effort`，默认值取自 `config.json` 中的 `worker`。典型配置是 `{"kind": "claude", "model": "opus"}`，所有任务都用同一个模型、同样的推理强度运行。
- **一个已有的 bug：** `AGENT_KINDS["claude"]` 的 `effort` 标志模板为空（并且有一个测试明确断言 Claude 不带 effort 标志）。然而 Claude Code 早已支持 `--effort low|medium|high|xhigh|max`。当手册要求协调者对高风险任务传入 `--effort xhigh` 时，对 Claude worker 来说，这个标志会被**静默丢弃**。（已修复：Claude 的条目现在会传递 `--effort`。）
- 模型选择只记录在自由文本的派发备注里，没有结构化的任务字段。侧边栏和看板都无法显示它，事后也无法按模型统计返工率。
- 协调者启动子 agent 审查任务时，没有指定模型，于是继承了协调者自己的模型。只要编码 worker 也跑 Opus，就会出现同一个模型审查自己所写代码的情况。

## 1. 文档中与 dudu 相关的要点

| 发现 | 对 dudu 的启示 |
|---|---|
| 大多数任务从 Opus 5.5 起步，其默认推理强度为 `medium` | `standard` 档位使用 Opus 5.5 的默认推理强度 |
| 先调推理强度，再换模型，最后才组合多个模型 | 档位主要通过推理强度来区分；升到 Fable 是最后手段 |
| Opus 5.5 编码基准：`medium` 为 86.6% / $0.84，`xhigh` 为 91.1% / $4.11 | `xhigh` 的成本约为 5 倍；留给高风险任务 |
| Fable 5.2（$8/$40）每 token 的价格是 Opus 5.5（$4/$20）的两倍；适合耗时数小时、目标模糊的端到端任务 | Fable 留给 `deep` 任务，或 Opus `xhigh` 已失败的任务 |
| 全部用 `low` 运行、失败后用 `high` 重试，通过率相当，成本约低 40%——**前提是有可靠的失败信号** | dudu 的审查和验证关卡提供了内置的失败信号，因此失败即升档是可行的 |
| Opus 协调者 + Haiku worker 子 agent：便宜 32%，但通过率下降 4.2 个百分点 | 编码 worker 默认不使用廉价模型；廉价模型仅限于易于验证的任务 |
| Advisor（较便宜的执行者在难题决策上咨询更强的模型）：Opus `high` + Fable advisor 得分 90.1% / $2.92，而单独的 Opus `medium` 为 86.6% / $0.84；如果大多数任务都要咨询 advisor，直接使用更强的模型反而更便宜 | 只在 `hard` 档位启用 advisor，不作为默认 |
| 评估从不让模型给自己的输出打分 | 审查必须使用与 worker 不同的模型 |
| 优化目标是每个已完成任务的成本，而不是每 token 的成本 | 在台账中记录档位和返工轮次，以便日后有真实数据可用 |

## 2. 设计

### 2.1 档位：协调者选档位名，而不是模型 ID

在 `config.json` 中增加 `profiles`，并为 `dispatch` 增加 `--profile`：

```json
{"worker": {"profile": "standard"},
 "profiles": {
   "light":    {"kind": "claude", "model": "sonnet", "effort": "medium"},
   "standard": {"kind": "claude", "model": "opus"},
   "hard":     {"kind": "claude", "model": "opus", "effort": "xhigh", "advisor": "fable"},
   "deep":     {"kind": "claude", "model": "fable", "effort": "high"}
 },
 "review": {"standard": "fable", "hard": "fable", "deep": "opus", "light": "opus"}}
```

- 如果 `config.json` 中没有写这些内容，则使用这四个内置档位；显式的 `--kind/--model/--effort` 标志仍会覆盖档位中的值（命令行优先）。
- 档位的好处：成本策略集中在一个归用户所有的文件里；新模型发布时，改一行就能更新全部，无需改动手册；协调者面对的是 `"hard"`，而不是会过时的模型 ID。
- 切换到 Codex 只需把 `kind` 改为 `codex`。不同档位甚至可以使用不同的 agent CLI。

**协调者如何选择档位**（写在手册中）：

| 档位 | 任务特征 | 示例 |
|---|---|---|
| `light`（Sonnet 5.5 · `medium`） | 机械、范围窄、易于验证 | 文案或翻译修改、重命名、新增一个单元测试、只读的事实收集 |
| `standard`（Opus 5.5 · 默认） | 大多数功能开发和 bug 修复 | mod UI 工作、`pm.py` 子命令、普通 bug 修复 |
| `hard`（Opus 5.5 · `xhigh` + Fable advisor） | 影响面大或需要多步推理 | 发布、安全、协议兼容、并发、迁移、跨模块重构；也是第一级升档目标 |
| `deep`（Fable 5.2 · `high`） | 耗时数小时、目标模糊、端到端交付 | 架构设计文档、一直做到出完整报告的根因调查、`hard` 仍然失败的任务 |

派发时，协调者在备注中记录所选档位和一行理由，例如 `hard: touches terminal handover in rotate`。

### 2.2 组合 1：失败即升档（主要的组合模式）

由于 dudu 已经有代码审查作为失败信号，所以先从够用的档位起步、失败后再升档，能得到最好的成本与质量平衡：

1. 任务第一次审查未通过时，把审查发现交还给**同一个 worker**。
2. 如果同一个任务第二次审查仍未通过——或者 worker 报告自己卡在能力上，而不是在等用户做产品决策——就升一档：`light` → `standard` → `hard` → `deep`，一次一档。
3. 升档会在**同一个 worktree、同一个分支**上启动一个全新的 worker：它拿到干净的上下文窗口、原始的任务简报、之前各轮审查的发现，以及一段说明，告诉它前一个 worker 的提交已经在分支上，应在此基础上继续，而不是重新开始。旧终端被关闭，任务 ID 保持不变，并在台账中追加一条记录，例如 `escalated to hard (Opus·xhigh): failed two review rounds`。
   - 为什么不在原 worker 里用 `/model` 就地切换模型？Anthropic 的指导指出，当原有上下文已经陷入死胡同时，重试的收益很大程度上来自一次全新的第二次尝试；此外，跨 agent 类型切换（例如从 Codex 切到 Claude）本来就需要启动新进程。
4. 增加 `pm.py escalate <id> [--profile <tier>]`，省略 `--profile` 时默认升一档。

### 2.3 组合 2：跨模型审查

- 审查者不能与写代码的模型相同。对于 `hard` 和 `deep` 任务，审查者的能力应至少与 worker 相当，通过 `config.json` 中的 `review` 映射来选择（见上文）。
- 协调者把审查委托给子 agent 时，会显式传入审查模型（例如 Claude Code 的 Agent 工具的 `model` 参数）。
- 如果审查以后改为独立的台账线程，则直接用同一张 `review` 表派发一个只读线程。
- 可选：用 Codex 审查 Claude 写的代码（不同厂商的模型盲点的相关性更低）。是否采用留待用户决定；见 §4。

### 2.4 组合 3：Advisor（仅 `hard` 档位）

- 在 `AGENT_KINDS["claude"]` 中增加 `"advisor": ["--advisor", "{}"]`，仅当档位指定了 `advisor` 时才传递；不支持 advisor 的 agent 类型会忽略该字段，并在派发日志中注明。
- 设计时，`--advisor` 尚未在无头模式下验证过，需要先做一次快速探测（spike）：`claude --help` 中没有 `--advisor`，该功能仍是实验性的，首次把 Fable 用作 advisor 需要接受 Fable 计费（这个提示可能让后台 worker 在启动时卡住），并且当 API 拒绝不支持的组合时，Claude Code 会**静默地**不带 advisor 发送请求。这次探测需要确认两件事：非交互式启动不会被计费对话框阻塞，以及 `Advising` 确实出现在会话记录中。如果探测失败，`hard` 将退回到只用 `xhigh`、不带 advisor。
- 当前实现：如果带 advisor 启动的 worker 在启动时立即退出，任务会被标记为 `blocked`，并给出可操作的选项（例如通过 `--advisor none` 不带 advisor 重试 `hard`）。无法使用 Fable 的环境可以在 `config.json` 中设置 `"fable": false`：这会从 `hard` 中去掉 advisor，停用 `deep`，并把本该使用 Fable 的审查转到备用模型，这样 worker 仍然不会给自己的工作打分。

### 2.5 协调者本身运行哪个模型

在「协调者 + 多个并行 worker」这种结构中，协调者就是负责编排的那一方。它跨很多轮运行，上下文窗口很大，但每一轮大多是协调决策和与用户的对话。让协调者保持在 Opus 5.5（`"pm": {"kind": "claude", "model": "opus"}`）而不是 Fable，可以避免在大上下文上让每轮 token 成本翻倍，而 Fable 多出来的深度在这里用不上。任务需要 Fable，协调不需要。

### 2.6 台账与 UI

- 在每个任务上增加结构化字段：`worker: {profile, kind, model, effort, advisor}` 和 `escalations: [{from, to, why, at}]`，每次审查失败时递增 `rounds`。
- 在侧边栏的线程标题中，于现有的 agent 图标旁显示一个不显眼的徽标（例如 `Opus·xhigh`），悬停时显示档位名称和派发理由——不加新按钮，也不加笨重的卡片。已升档的任务在徽标前加一个小的向上箭头（`↑`）。
- 记录了这些字段之后，dudu 日后可以回答「每个档位平均返工几轮？」这类问题，而无需一开始就构建专门的分析命令。

## 3. 我们有意跳过的内容（及原因）

- **所有任务都从 `low` 起步、失败后升档**：基准测试中可节省约 40%，但在 dudu 中每次失败都要花费一整轮审查，并增加用户的等待时间。默认用 `standard`、仅在失败时升档，能让延迟保持可预期。
- **用 Haiku 自动路由任务**：协调者本身就是路由器；在前面再加一层分类器，只会多出一个故障点。
- **快速模式**：每 token 成本为 2 倍，而 worker 在后台异步运行，没有人实时盯着击键。
- **在同一任务上并行运行多个模型并择优**：成本成倍增加。仅在用户明确要求时使用（例如「出三个 UI 方向让我选一个」），协调者本来就可以把它们作为单独的线程手动派发。
- **每一轮都咨询 advisor，或给协调者挂上 advisor**：基准测试显示，过于频繁的 advisor 调用比直接运行更强的模型成本更高。

## 4. 决策与未决问题

1. **谁批准 `deep` 档位**：已决定。在以 `deep`（Fable）派发之前，或把任务升档到 `deep` 之前，协调者会发出一张问题卡（把任务标记为 `blocked` 并附上选项），等待用户批准；`hard` 及以下由协调者自主决定。当 `pm.py escalate` 的目标是 `deep` 时，它会发出问题卡，而不是立即启动 worker，待批准后带 `--confirmed` 重新运行才会继续。用户也可以在 `config.json` 中一次性预先批准 `deep`（见 `references/config.md` 中的 Deep 一节）。
2. **是否用 Codex 审查 Claude worker**：未决。建议暂缓：每多一个 CLI，就多一个需要排查的交互式启动障碍（例如 hook 信任提示）。等审查改为独立派发的线程后再重新考虑。

## 5. 上线顺序

1. 修复 Claude 的 `--effort` bug（不依赖其他任何步骤）。
2. 做 advisor 探测：只产出发现，不修改生产代码。
3. 档位 + 任务字段：`--profile`、四个内置档位、`config.json` 中的 `profiles`/`review`、任务上的 `worker` 元数据，以及单元测试；是否包含 `--advisor` 取决于第 2 步。
4. `pm.py escalate`，以及涵盖档位选择、跨模型审查和升档的手册章节（依赖第 3 步）。
5. `pm-project` 中的侧边栏模型徽标（依赖第 3 步的字段）。

第 1 步和第 2 步可以并行；第 3 步完成后，第 4 步和第 5 步可以并行。对 `pm.py` 的改动必须保持向后兼容，因为已连接的远程机器上可能仍装着旧版本的副本。
