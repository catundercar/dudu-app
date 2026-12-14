---
title: "看板上的 Token 统计"
editLink: false
---

# 看板 Token 用量分析：多运行时 Schema、增量汇总与纯色填充 UI

::: info 设计文档（译文）
这是 dudu 仓库里一篇设计文档的中文译文，英文原文在 [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/board-token-analytics.md)。当前状态：**已实现**。它记录的是写作时的方案和取舍，部分内容可能和当前实现不同，使用方法以其他文档为准。文中的「PM」就是协调者。
:::

> **状态：已实现。** `pm.py tokens` 以增量方式把四种运行时的对话记录读入 SQLite 汇总缓存，看板上显示用量胶囊（pulse pill）和 Token 分析舱（2026 年 11 月）。dudu-app 在桌面端和移动端都有同样的分析舱。

## 目标

在 dudu 的**看板**（`mods/pm-dash`）里直接展示多维度的 token 用量分析，覆盖所有支持的编码 agent 运行时（`Claude Code`、`agy`、`Codex`、`pi`），同时不拖慢 `pm.py state` 的刷新，也不缩小实时的 PM 到任务的拓扑图（`fitBoard`）。

---

## 1. 可观测的本地对话记录 Token Schema

每种运行时都在用户主目录下写只追加的 JSONL 会话日志，token 计数规则各不相同：

| 字段 / 语义 | Claude Code（`~/.claude/projects`） | agy（`~/.gemini/antigravity-cli`） | Codex（`~/.codex/sessions`） | pi（`~/.pi/agent/sessions`） |
| :--- | :--- | :--- | :--- | :--- |
| **会话文件** | `<folder>/<sid>.jsonl` + `<sid>/subagents/agent-*.jsonl` | `brain/<cid>/.system_generated/logs/transcript.jsonl` + `conversation_summaries.db` | `YYYY/MM/DD/rollout-<ts>-<sid>.jsonl` | `--<cwd>--/<ts>_<sid>.jsonl` |
| **用量事件行** | `type == "assistant"` 且带 `message.usage` | `type == "PLANNER_RESPONSE"`（`status == "DONE"`） | `type == "token_usage_record"`（回退：`event_msg` `token_count`） | `type == "message"`，`message.role == "assistant"` |
| **去重键** | `message.id \|\| requestId`（多块轮次会输出多行 `usage` 完全相同的记录） | `step_index` | `payload.response_id`（避免重复的 `token_count` 快照） | 行号 / `id` |
| **未缓存 `input`** | `usage.input_tokens`（不含缓存） | `input_tokens`（不含 `cache_read_tokens`） | `max(0, input_tokens - cached_input_tokens - cache_write_input_tokens)`（`input_tokens` 含缓存） | `usage.input`（不含缓存） |
| **`output`（含推理）** | `usage.output_tokens`（含 `thinking_tokens`） | `output_tokens` | `output_tokens`（`last_usage_includes_reasoning: true`） | `usage.output` |
| **`cache_read`** | `usage.cache_read_input_tokens` | `cache_read_tokens` | `cached_input_tokens` | `usage.cacheRead` |
| **`cache_write`** | `usage.cache_creation_input_tokens`（`ephemeral_5m` / `ephemeral_1h`） | 不输出（`0`） | `cache_write_input_tokens` | `usage.cacheWrite` |
| **`model` 与 Advisor 拆分** | `usage.iterations` 非空时将其展开，使 `advisor_message` 调用（`iter.model`）与 `message.model` 分开归属 | `model` | 最近一条 `turn_context.payload.model` | `message.model`（`message.provider`） |
| **错误** | `type == "system"`，`subtype in ("api_error", "error")` | `type == "ERROR_MESSAGE"` | `event_msg` `error` / `stream_error` | `bool(message.errorMessage)` |
| **成本（USD）** | 按模型标价表估算 | 按模型标价表估算 | 按模型标价表估算 | `usage.cost.total` 大于 0 时取该值，否则查价格表 |

### 可得、估算与略去的维度

- **可从本地对话记录精确获得**：未缓存输入、输出、缓存读取、缓存写入（`agy` 除外，它没有缓存写入）、模型 ID（含 Fable advisor 拆分）、UTC 时间戳（按本地时区分桶）、请求数、API 错误数，以及项目 / 线程（`#N`）/ 角色（`PM`、`Worker`、`Reviewer`、`Helper`、`Subagent`）归属。
- **估算**：按 API 价格折算的美元成本，以及提示缓存节省的费用（`cache_read * (input_rate - cache_read_rate)`）。二者在查询时根据 `config.json` 中可配置的 `token_pricing` 表计算，表有内置默认值。由于订阅套餐不按调用计费，界面上明确标注为「API 等效单价估算」。
- **略去（本地对话记录中没有保存）**：流式吞吐量（`tok/s`）和首 token 延迟（`TTFT`）。分项行改为展示 harness 自身的维度（`Worker` 编码与 `Review` 的拆分、跳转到线程编号、缓存命中率）。

---

## 2. 基于字节偏移的增量汇总缓存

在 Python 里冷扫描超过 1 GB 的历史 JSONL 对话记录大约要 2.5–3.0 秒，因此 token 汇总与 `pm.py state` 解耦：

1. **专用读模型（`pm.py tokens`）**：
   - `mods/pm-dash` 先通过 `readTextFile` 从 `~/.dudu/cache/token-analytics.json` 立即绘制（`0 ms`），然后在打开看板、手动点击刷新，以及一个仅在可见时运行的 `30s` 定时器触发时，通过 `execPython(..., ['pm.py', 'tokens'])` 异步刷新。
   - 一次 `pm.py tokens` 响应（约 25 KB JSON）就包含了预先切好的视图：`today`（24 个小时桶）、`7d`、`30d` 和 `all`（按天分桶）。因此在界面上切换时间窗口、指标（`Tokens / Cost / Requests`）和维度（`Model / Thread / Agent`）都在内存中即时完成（`0 ms`）。
2. **只追加游标 + 按小时汇总的 SQLite 缓存（`~/.dudu/cache/token-usage-v1.db`，WAL）**：
   - `files(path PRIMARY KEY, agent, ino, size, mtime_ns, byte_offset, cwd, sid, opening_role, opening_task_hint, last_model, tail_seen_ids_json)`
   - `hourly_rollups(path, hour_epoch, model, calls, errors, input_tok, output_tok, cache_read_tok, cache_write_5m_tok, cache_write_1h_tok, explicit_usd, PRIMARY KEY (path, hour_epoch, model))`
   - 目录剪枝把扫描范围限定在 `in_scope(cwd, repo_or_worktrees)` 的文件夹内（排除 `/tmp` 下的测试临时目录）。
   - `(ino, size, mtime_ns)` 未变的文件读取 `0` 字节；有追加的文件 `seek(byte_offset)`，只解析新写完、以 `\n` 结尾的行（热态一次刷新不到 8 ms）。
   - 线程归属在查询时把 `files` 与实时的 `tasks/*.json`（`session.id`、`prior_sessions`、`worktree`、`review_of`）做关联，把 `*-review` 线程并入其父任务，无需重新扫描对话记录。

---

## 3. 看板布局、交互与 `gpui-kit` 映射

### 保持 `fitBoard` 缩放的两处布局

1. **标题栏用量胶囊**（右上角摘要行，紧挨 `Running | Review | Blocked`）：
   - `50px` 的纯色填充 `bg(t.surface)` 胶囊（`rounded(12)`，无边框），显示今日 token 总量、估算的 API 成本和缓存命中百分比。点击后滚动到或展开分析舱。
2. **可折叠的分析舱**（位于 `#scroll` 内，拓扑区 + `Recent activity` 下方）：
   - 不计入 `fitBoard` 的 `fixedHeight`（与已展开的 `Ended N` 列表规则相同），所以展开分析舱永远不会缩小 PM 到任务图的 `g.scale`。
   - **折叠状态（`44px`）**：安静的 `bg(t.surface)` 单行条，显示摘要数据、12 小时迷你火花柱和展开箭头。
   - **展开状态**：
     - 控制栏：时间范围（`Today / 7d / 30d / All`）、agent 筛选（`All Agents`），以及仅图标的刷新和折叠控件（`actions-as-icons`）。
     - 4 张纯色填充的 KPI 卡片（`bg(t.surface)`，`rounded(13)`，无 1px 边框）：**总 Token**（带提示词 / 缓存微型条）、**请求与任务**、**估算费用**（带缓存节省徽标）和**缓存命中率**（带仪表条）。
     - 响应式主体（`>= 1100px` 时用 `h_flex`，更窄时用 `v_flex`）：左侧是**堆叠时间序列柱状图**（`Tokens | Cost | Requests`，每根柱子悬停时弹出 `Popup` 卡片），右侧是**分组进度分项**（`Model | Thread | Agent`，其中 `Thread` 把 worker 和审查者的用量合成双段条，点击可打开该线程）。
   - 按 `Esc` 会把打开的悬停卡片或分析舱退回一级（`esc-goes-back-one-level`）。
   - 所有标签都同时提供 `STRINGS.en` 和 `STRINGS.zh`，随 `config.json` 的 `lang` 实时切换。
