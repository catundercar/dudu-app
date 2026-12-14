---
title: "项目 Library 与记忆的设计"
editLink: false
---

# 项目 Library 与 Memory 设计：借鉴 Cursor Projects 和 Claude Projects

::: info 调研报告（译文）
这是 dudu 仓库里一篇调研报告的中文译文，英文原文在 [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/research/library-design.md)。当前状态：**已实现**。它记录的是写作时的调研和结论，部分内容可能和当前实现不同，使用方法以其他文档为准。文中的「PM」就是协调者。
:::

> **背景**：本报告研究 dudu 项目的 `Library` 里应该放什么、不该放什么，以及独立的 `Memory` 视图该如何组织，参考对象是 Cursor Projects 和 Claude Code Projects（beta）。写于 2026 年 11 月。
> **状态**：**已实现。** `Library` 只放项目文档和研究报告，记忆放在单独的 `Memory` 页面；研究报告只读，项目文档和记忆可以在面板里编辑。第 4 节也已落地：记忆按主题分组，`pitfall` 成为一种记忆类型，已有记忆由后台整理负责清理（[`auto-dream.md`](./memory-consolidation)）。
> 文中对两款第三方产品的描述，只涉及已发布版本中公开可见的行为，主要依据它们的官方文档和工程博客（见第 6 节）。

---

## 摘要

1. **从第一性原理出发，把项目数据分成四个互不相交的层面**：
   - **（1）`Library`（项目参考资料与交付物）**：用户添加的规格说明和参考文档，以及线程产出的持久成果（研究报告、设计文档）。**只放文档和研究报告，不放记忆，也不放临时的运行时状态。**
   - **（2）`Memory`（长期规则与踩坑得来的经验）**：产品 / 架构决策、协作约定、外部参考指引、个人偏好，以及面向 worker 的工程陷阱。**放在独立页面上，按主题分组、按信噪比分层，而不是全部堆进一个扁平列表。**
   - **（3）调度与会话的运行时状态**：活跃线程、对话日志、协调者交接说明（`handover.md`）、投递游标（`delivered.json`）。**归调度器、看板和对话视图管，绝不进 Library。**
   - **（4）合并关卡与原始调试草稿**：`verify` 脚本、手动编辑留下的备份文件、渲染检查截图、一次性探测脚本。**归合并验证或临时排查管，绝不进 Library。**

2. **Cursor Projects 如何划分存储树**（`project/{docs, internal, inbox}`、`user/{…, canvases}`）：
   - `docs/` 以正常对比度显示：协调者或子 agent 为项目负责人撰写的正式分析和设计文档，会出现在顶部的「Recent files」栏里。
   - `internal/` 变暗显示：子 agent 和协调者写下的排查草稿和原始证据。
   - `inbox/` 变暗显示：外部事件订阅（GitHub PR、Slack、Linear、定时触发）的持久收件箱。事件先落盘，再唤醒协调者按需读取，这样庞大的 webhook 载荷就不会进入对话上下文。
   - `internal` 和 `inbox` **是变暗而不是隐藏**——很像 IDE 文件树里的 `.gitignore` 条目——频繁写入的草稿不会淹没 `docs/`，用户想查看原始证据时也只需点一下。

3. **dudu 当前记忆库的问题及修复建议**：
   - 工程陷阱大面积被错标为「决定」（Decision）：worker 简报模板让 worker 用 `--type project` 记录发现的陷阱，而本地化界面把通用的 `project` 类型徽标显示成「决定」，而不是「项目」。
   - 组织方式：**顶层按作用域拆成项目记忆 / 个人记忆，项目记忆分成 6 个可折叠的主题文件夹，每一行带 5 种类型徽标之一**；借鉴 Cursor 的变暗加折叠做法，`Engineering pitfalls` 和非空的 `Pending candidates` 默认变暗并折叠。
   - 磁盘布局：Anthropic 官方文档把 Claude Code 自动记忆描述为一个扁平目录，里面有 `MEMORY.md` 和若干主题 `.md` 文件，没有子目录的概念；实际观察中，Claude 自己创建的记忆也都落在该目录的顶层。**磁盘上保持扁平的 `memory/<slug>.md`，在 YAML frontmatter 里加 `topic` 字段**，在界面上渲染分组树，在 `MEMORY.md` 里输出分节标题。
   - 对当时 dudu 线上记忆库（84 条项目记忆、9 条个人记忆）的审计发现：22 条工程陷阱被错标为决策，5 组重复或重叠的条目，1 条与较新决策相矛盾的过时条目，以及 2 条被当作永久记忆保存的一次性任务日志。

---

## 1. Cursor Projects：存储树与 Library 机制

### 1.1 三种作用域

Cursor Projects 把项目存储挂载为一棵显式的文件树，在云端 VM 和本地机器之间双向同步：

- **项目作用域（界面中为 `project`）**：项目协调者、它启动的所有子 agent，以及多人项目中协作者的 agent 共享读写，并发写入时有冲突检测。
- **个人作用域（界面中为 `user`）**：只挂载给该用户自己的 agent，协作者看不到。项目开启多人协作时，协调者会询问是否把与项目相关的个人偏好复制到 `project`。
- **仓库规则（提交到 Git，而不是放在 Store 里）**：`.cursor/rules/*.mdc`（支持始终生效、按路径 glob 自动附加、按描述由 agent 选用，以及手动 `@rule` 调用），外加 `AGENTS.md`。Cursor 已经弃用早先不透明的自动 Memories，改用显式文件。

### 1.2 各目录存放的内容与写入者

| 树节点 | 内容 | 写入者 | 界面呈现 |
| :--- | :--- | :--- | :--- |
| `project/docs` | 写给项目负责人的正式研究报告、架构分析和设计规格 | 协调者、产出文档的子 agent，或用户手动创建 / 编辑 | 正常对比度；可以进入顶部的「Recent files」预览栏 |
| `project/internal` | 排查草稿、根因探测、原始证据、子 agent 交接说明 | 主要是子 agent，另有协调者的调试笔记。官方建议把给人看的文档放进 `docs/`，把工作笔记 / 证据放进 `internal/` | 变暗，默认折叠，不进入 Recent files |
| `project/inbox` | 外部事件订阅投递来的原始载荷 | 只有 Cursor 的事件投递服务。公开的 Projects API 把 `inbox/` 列为保留路径，拒绝外部写入 | 变暗，默认折叠，不进入 Recent files |
| `user/canvases` | 个人的交互式可视化画布 | 通过 Agent 画布工具生成，或手动创建 | 显示在 `user` 下，可跨项目复用，不进入项目的 Recent files |
| `user/<integration>` | 每个集成各自的个人机器人 / 连接器状态，与个人偏好文件和技能放在一起 | 由对应的集成自动写入 | 显示在 `user` 下 |

#### `inbox/` 的工作流程

根据 Cursor 的官方文档和博客，外部订阅（GitHub PR、Slack、Linear、定时运行）的内容从不直接灌进协调者的对话流：传入的载荷先写进项目存储中的 `inbox/`（公开的 Projects API 把它列为保留路径），然后唤醒协调者；协调者按需读取，再决定是忽略该事件、更新任务看板，还是派发一个子 agent。这样，大体积的 webhook 载荷就不会撑大主对话的上下文。

#### 为什么 `internal/` 和 `inbox/` 是变暗而不是隐藏

界面做了两级过滤：

- **不进入重点区域**：顶部的 Recent files 栏不显示 `internal/` 和 `inbox/`（任务看板的元数据也不显示），所以一波 webhook 或草稿笔记不会把设计文档挤出视野；
- **在 All Files 中弱化显示**：在下方的完整文件树里，这两个文件夹仍可浏览，只是透明度降低、默认折叠。
- **背后的原则**：日常使用中，运维草稿数据不应该争夺注意力，但系统也不能变成黑盒。用户想确认某个 PR webhook 是否到了，或想查看某份报告背后的原始探测数据时，点开变暗的文件夹就能看到全部内容。**dudu 的 `Memory` 页面可以把完全相同的做法用在 worker 工程陷阱和未审查的记忆候选上。**

---

## 2. Claude Code Projects（beta）：Library 与 Memory 机制

主要依据 Anthropic 官方的 *Claude Code Projects (beta)* 和 *How Claude remembers your project* 文档，并与已发布的桌面端和 CLI 版本相互核对。

1. **界面清晰地分成三块**（dudu 也采用了这种划分）：
   - **Overview › Threads**：只负责并发执行。协调者依据最近的对话轮次、最近的线程摘要和项目记忆工作，子线程在隔离的克隆或 worktree 中运行。
   - **Overview › Library**：**只放用户上传的参考资料**（在沙箱中以只读方式挂载，上传时去掉 dotfile 和 `node_modules`）和**线程交付物**（研究报告、生成的文件、Artifacts、PR）。每个交付物都标明出自 Claude，并链接回产出它的线程；支持置顶、列表 / 网格切换和类型筛选。
   - **Project settings › Memory**：管理 *Project instructions*（有字符上限，注入每个新线程）和 *Auto memory*（`MEMORY.md` 加主题 `.md` 文件），提供创建 / 编辑 / 删除操作和乐观并发检查——与 Library 完全分开。

2. **Claude 记忆层的两条结构约束**（直接决定了 dudu 的磁盘设计）：
   - **约束 A——自动记忆目录是扁平的**：官方文档描述的是单个目录，里面有一个 `MEMORY.md` 索引和若干主题 `.md` 文件，没有提到子目录；实际观察中，Claude 自己写的记忆总是落在该目录的顶层。会话启动时只预加载 `MEMORY.md` 的开头部分（官方文档说是前 200 行），各个主题文件按需读取。
   - **约束 B——与路径相关的工程规则应放进 `.claude/rules/*.md`，而不是 Auto memory**：官方文档建议，能从代码推导出的事实和模块内的局部规则不要放进 Auto memory；路径相关的规则放进 `.claude/rules/<topic>.md`，用 YAML `paths:` glob 限定范围，这样在 agent 碰到匹配文件之前不占用任何 token。

---

## 3. dudu 的 `Library` 面板：哪些留下，哪些移出

之前，`pm.py project context <slug>` 返回的文件五花八门。在「`Library` 只放文档和研究报告」这一决策下，各类内容的去向如下：

| 内容类别 | 示例 | 去向 | 理由 |
| :--- | :--- | :--- | :--- |
| 合并关卡脚本与编辑器备份 | `verify` 和手动编辑遗留的备份文件 | **移出 Library**（删除零散备份；`verify` 留在台账内部，或日后放到项目设置下展示） | 属于关卡配置，不是项目知识 |
| 协调者交接说明 | `handover.md` | **移出 Library** | 记录轮换时哪个 pane 在跑什么的临时快照，写完很快就过时 |
| 生成的记忆索引 | `memory/MEMORY.md`、个人 `MEMORY.md` | **在界面中隐藏**（磁盘上保留，供 agent 启动时注入） | 100% 由各条记忆文件机器生成；显示出来等于每条记忆都重复一遍 |
| 未审查的候选文件夹与空目录 | `memory/candidates/**` | **移出 Library**（自动清理空目录；非空的候选在 `Memory` 底部以变暗的分区显示） | 未经核实的暂存区；空目录只是预先创建留下的痕迹 |
| 项目记忆与个人记忆 | `projects/<slug>/memory/*.md`、`~/.claude/pm/memory/*.md` | **从 Library 移到专门的 `Memory` 页面** | 仿照 Claude Projects，免得几十条短小的规则淹没设计规格和报告 |
| 正式项目文档 | 规格说明和用户拖入的参考文档 | **留在 Library**（白名单根目录 `docs`：`projects/<slug>/docs/`） | 可在面板内编辑和删除（可通过 `.history/` 恢复），支持拖放导入 |
| 研究报告 | 线程的研究 README；逐步迁移到 `projects/<slug>/docs/research/` | **留在 Library**（白名单根目录 `research`，只读） | 不含截图和探测脚本；用 H1 作标题，链接回来源线程，在 worker 完成 / 合并时从其 worktree 复制回来 |
| 仓库级 agent 指令 | `CLAUDE.md`、`AGENTS.md`、`.claude/coordination.md` | **纳入 Library**（白名单根目录 `instructions`，只读） | 把仓库级的长期指令集中起来方便查看 |
| 按时间记录的决策日志 | `decisions.md` | **取消置顶，降级为 Docs 底部折叠的历史归档** | 剩下约 16 条未迁移的历史决策转成结构化记忆之后，就从默认列表中隐藏 |

---

## 4. dudu 的 `Memory` 页面与记忆组织（方案）

### 4.1 现有问题诊断

审计当时 dudu 的线上记忆库（`memory/` 中 84 条扁平的项目记忆、9 条个人记忆、1 条未审查的候选），发现了四个结构性问题：

1. **类型分类过粗、本地化徽标误导：工程陷阱被标成「决定」（Decision）**
   - `pm.py` 只有四种类型：`user`、`feedback`、`project` 和 `reference`。`pm.py decide` 把用户批准的产品 / 架构 / 界面决策（约 53 条，带用户原话）写成 `type: project`；与此同时，worker 简报模板让 worker 用 `pm.py remember … --type project --verified …` 记录实测发现的坑（约 22 条，带验证说明、没有用户原话），同样落成 `type: project`。
   - 英文界面把 `project` 通用地显示为 `"Project"`，本地化标签却显示为 `"Decision"`。
   - 结果，记忆列表顶部挤满了刚记下的测试 / harness 怪癖，全都挂着 `"Decision"` 徽标，真正的产品和工作流决策反而被淹没了。

2. **按时间排列的扁平列表，没有层级**：界面和 `MEMORY.md` 都按 `mtime` 倒序排列全部内容。`MEMORY.md` 已有约 16.5 KB，较早的条目有可能超出启动时 200 行的预加载窗口而被截掉。

3. **只按一句话做字面去重**：`alike()` 只用 `SequenceMatcher` 比较一行的 `description`（阈值 0.75）。两个 worker 用不同措辞描述同一个坑，相似度只有 0.15–0.41，于是写出了两个重复文件，slug 只差一个连字符——新决策取代旧决策时也没有任何检查。

4. **`MEMORY.md` 重复注入，受众角色没有区分**：Claude Code 作为协调者运行时，它原生的自动记忆在启动时已经加载了 `projects/<slug>/memory/MEMORY.md`，而 `cmd_handover()` 又调用 `memory_block()`，把整个索引再打印一遍。更糟的是，只要只给 worker 看的陷阱还留在 `MEMORY.md` 里，即使把陷阱从 `handover` 中删掉，协调者仍会通过原生自动记忆读到每一条陷阱。

### 4.2 分组结构

- **按作者分组（用户 / 协调者 / worker / 迁移）**：不适合作为主轴——查找看板样式规则的人关心的是主题，而不是文件是谁写的（只有未审查的候选需要区分来源）。
- **只按类型分组**：太粗——光是 `"Decision + Feedback"` 就有约 60 条。
- **建议的结构**：**两个作用域（项目 / 个人）× 主题文件夹（主分组）+ 行尾类型徽标 + Cursor 式的变暗 / 折叠分区**。

把 dudu 现有记忆聚类后，正好对应六个固定的项目主题（括号内为条目数）：

```text
▾ 项目记忆（84 → 清理后约 76）
  ▾ 产品与架构（architecture · 11）
  ▾ 界面与交互（ui · 28；可再细分为看板 / 项目视图 / 全局）
  ▾ 协作与派活（workflow · 9）
  ▸ 环境与发版（ops · 7）
  ▸ 参考（reference · 3）
  ▸ 工程踩坑（pitfalls · ~20）      [变暗 · 默认折叠]
  ▸ 待审候选（candidates · 仅在非空时显示） [变暗 · 默认折叠，可收编 / 丢弃]

▾ 个人记忆（9，跨项目生效）
  ▾ 协作与沟通规则（5）
  ▸ 机器与环境（4）
```

把类型徽标扩展为 5 种：

| `type` | 徽标 | 写入者与验证规则 | 注入给 |
| :--- | :--- | :--- | :--- |
| `project` | 决定 | 用户或协调者（`pm.py decide` / `remember --quote`） | 协调者 + 所有 worker |
| `feedback` | 做法 | 用户纠正或确认过的工作约定（带 `--quote`，项目或个人作用域） | 协调者 + 所有 worker |
| `reference` | 参考 | 指向关键文档、设计链接或外部系统的指引 | 协调者；worker 按需 `recall` |
| `pitfall`（*新增*） | 踩坑 | 由 worker、审查者或协调者验证过的、不显而易见的实测陷阱（`--verified`） | **只进 worker 简报——不进协调者的 `handover` 和面向协调者的 `MEMORY.md`**；在 `Memory` 页面的 `Engineering pitfalls` 下变暗、折叠显示 |
| `user` | 关于你 | 跨项目的个人背景与偏好（仅限个人作用域） | 协调者（个人 `feedback` 条目也会给 worker） |

> **毕业规则（受 `.claude/rules/` 启发）**：`pitfall` 条目不应无限累积。由仓库 bug 引起的坑（例如某个测试里的正则缺少单词边界）修复后应通过 `forget` 退役；与特定源码路径绑定的长期规则（例如在 `skill/scripts/` 下新增 `test_*.py` 时必须同时更新两份排除列表）可以毕业到 `.claude/rules/<topic>.md`，用 YAML `paths:` glob 限定范围，这样在没有编辑匹配文件时不占用任何 token。

### 4.3 磁盘上用真实子目录，还是扁平文件加 frontmatter `topic`

| 维度 | **方案 A（推荐）：扁平 `memory/<slug>.md` + frontmatter `topic`** | **方案 B：真实子目录 `memory/<topic>/<slug>.md`** | **方案 C（混合）：核心记忆扁平存放，`pitfalls/` 和 `candidates/` 用真实子目录** |
| :--- | :--- | :--- | :--- |
| 与 Claude Code 自动记忆的兼容性 | 完全兼容：与官方文档中的扁平布局一致，Claude 直接写入的记忆也落在同一目录（在指定 `topic` 之前默认为未分类） | 不兼容：官方文档没有定义子目录，嵌套文件可能被忽略；除非关闭原生自动记忆，Claude 自己写的记忆仍会落在根目录 | 兼容，还能做物理隔离：原生的根目录扫描能看到核心记忆，自然跳过 `pitfalls/` |
| `MEMORY.md` 索引 | `write_index()` 输出 `### <Topic>` 分节并跳过 `pitfall`；`memory_block(worker=True)` 为 worker 简报追加陷阱 | 链接变成 `topic/slug.md`，每次改主题都要重写 | 与方案 A 相同 |
| `remember / recall / forget` 的使用体验 | 最简单：`<slug>` 全局唯一，不需要目录前缀；改主题只改 frontmatter，不用移动文件或 `.history/` | 重新分类要移动文件；查找必须递归，同时排除 `candidates/` 和 `.history/` | `<slug>` 在两个已知目录间保持唯一；`--type pitfall` 自动路由到 `pitfalls/` |
| 在 Finder / shell 中浏览 | 扁平的 `.md` 列表 | 与界面的文件夹树一致 | 在磁盘上把核心记忆和陷阱分开 |

**结论：优先选方案 A（方案 C 也可行）；避免方案 B。** 项目记忆只有几十条而不是几千条，主要使用者是 `pm.py` 和编码 agent 的自动记忆加载器。一个扁平的 `topic` frontmatter 字段就能做出与物理文件夹完全相同的可折叠界面树、计数、时间戳和变暗样式，同时让 `recall <slug>` 不需要前缀，改主题时链接不会断，并且与 Claude Code 的扁平加载器 100% 兼容。

配套改动：

1. **在 frontmatter 中加入 `topic`**：受控枚举 `architecture / ui / workflow / ops / reference / pitfalls`。`type == pitfall` 时默认为 `pitfalls`，`type == reference` 时默认为 `reference`；其他情况根据关键词做轻量推断，或在界面中分类之前设为 `general`。
2. **`MEMORY.md` 分节并按受众拆分**：
   - `write_index()` 输出 `### <Topic>` 分节，并把 `pitfall` 从项目 `MEMORY.md` 中去掉，使协调者预加载的索引缩小约 30%；
   - 协调者 agent 已原生加载 `MEMORY.md` 时，`cmd_handover()` 不再重复打印它，只打印目录路径和待审候选的数量；
   - `memory_block(worker=True)` 为 worker 追加 `Engineering pitfalls` 分节。
3. **加强 `remember` 去重和简报指引**：更新 worker 简报模板，建议使用 `--type pitfall --verified "<how verified>"`；在 `alike()` 中，除了比较描述相似度，还对 slug 做归一化（去掉连字符 / 下划线），以捕获几乎相同的文件名。
4. **`recall` 支持按组查询**：`pm.py recall --topic ui` 和 `pm.py recall --type pitfall`，这样即使 `MEMORY.md` 将来超出预加载上限，agent 也能取回整个类别。

### 4.4 现有记忆审计（汇总统计）

逐条审查当时 dudu 台账中的全部项目记忆，找出四类可以清理的内容（都可通过 `.history/` 撤销）：

- **重复与高度重叠——5 组（净减少 6 个文件）**：例如，同一个 OSC 7501 格式有两条记录，slug 只差一个连字符；两个 worker 各自记下了同一个 subparser 正则陷阱；一条记录的后半段与另一条一字不差；一条记录的 slug 与它更新后的正文意思正好相反；还有一个界面结论被拆在两个文件里。
- **与较新决策相矛盾的过时条目——1 个文件**：一条较早的「精简会话」（lean session）记录，其第二个分句仍要求保留 200k 轮换，而自动压缩早已取代了轮换（删掉被取代的分句）。
- **被当作永久记忆保存的一次性任务日志——2 个文件**：已被长期规则覆盖的操作笔记（用 `forget` 归档）。
- **错标的陷阱——22 条 `verified` 记录**（去重后约 20 条），要从 `type: project` 改标为 `type: pitfall` + `topic: pitfalls`；另有 8 个空的候选目录需要清理，1 条待审候选需要审查。

### 4.5 迁移步骤

1. **后端数据模型与白名单根目录（`pm.py`、`pm_store.py`）**
   - 把 `pm_store.py` 中基于黑名单的目录扫描换成显式的白名单根目录：
     - `Library` 只提供 `docs`（`projects/<slug>/docs/`，底部附归档的 `decisions.md`）、`research`（研究 README，不含截图 / 探测脚本，提取 H1 标题和来源任务）和 `instructions`（`CLAUDE.md`、`AGENTS.md`、`.claude/coordination.md`）；
     - `Memory` 单独返回项目记忆、个人记忆和非空的候选，隐藏 `verify*`、`handover.md`、`MEMORY.md` 和空目录。
   - 在 `pm.py` 中增加 `pitfall` 类型和 `topic` 字段；给 `alike()` 增加归一化 slug 匹配；`write_index()` 按主题分节，并把 `pitfall` 从协调者的 `MEMORY.md` 中去掉；在 `memory_block(worker=True)` 中包含 `pitfall`；去掉 handover 中重复打印的索引；自动清理空的候选目录。
2. **一次性的记忆库清理脚本**（保留所有有效的用户原话，旧版本归档到 `.history/`）：填充 `topic`，把实测笔记改标为 `pitfall`，执行 §4.4 中的合并 / 删减 / 归档，删除零散的备份文件和空的候选目录，并把 `decisions.md` 中剩下的约 16 条决策迁移出来。
3. **前端 `Memory` 标签页（`mods/pm-project`）**
   - 把右侧侧边栏的标签页拆成 **Threads · Library · Memory**；
   - `Library` 中只渲染文档、仓库指令和研究报告（带跳转到来源线程的链接）；
   - `Memory` 中渲染可折叠的主题树：5 个正常对比度的主题文件夹，加上变暗、默认折叠的 `Engineering pitfalls` 和非空的 `Pending candidates`，其后是可折叠的个人记忆和更新后的类型徽标。
4. **面板内编辑与规则毕业**：在 `Library`（`docs`）和 `Memory` 中支持编辑、删除（`forget`，可通过 `.history/` 恢复）、重新指定主题和拖放文件，研究报告保持只读；把与路径绑定的不变量毕业到 `.claude/rules/`。

---

## 5. 待定的设计选项

### 5.1 主题文件夹的磁盘存储方式
- **A（推荐）**：扁平的 `memory/<slug>.md` + frontmatter `topic`，在界面中渲染为可折叠的树，在 `MEMORY.md` 中分节。
- **B（混合）**：核心记忆扁平存放，worker 的 `pitfalls/` 放进一个真实子目录，类似 Cursor 的 `internal/`。
- **C**：每个主题都用真实子目录（需要为协调者关闭原生的根目录自动记忆扫描）。
- 理由：A 和 B 都与 Claude Code 的原生加载器兼容，`recall <slug>` 不需要前缀，重新分类时链接不会断，同时能做出与 C 完全相同的界面树。

### 5.2 固定的主题枚举还是自由命名的主题
- **A（推荐）**：6 个固定主题分组，外加按条件显示的 `Pending candidates`；只有用户或明确的整理线程可以重命名 / 新增分组，worker 不能自行决定。
- **B**：允许任何 agent 传入任意的 `remember --topic <word>` 字符串。
- 理由：现有记忆正好能归入这 6 个主题，而放任 agent 自由命名，很快就会分裂出一堆近义的文件夹。

### 5.3 修复被标成「决定」（Decision）的工程陷阱
- **A（推荐）**：增加 `pitfall` 作为第 5 种类型，`project` 严格只用于产品 / 架构 / 界面决策，并把 worker 简报模板改为 `--type pitfall`。
- **B**：保持 4 种类型，把本地化的 `project` 徽标改回通用的「项目」，再根据是否带 `--quote` 推断是决策还是陷阱。
- 理由：陷阱的路由方式不同（只给 worker，界面中变暗、折叠），把 `pitfall` 直接编码在 `type` 里，后端路由、CLI 筛选和界面徽标都不会有歧义。

### 5.4 一次性清理现有记忆
- **A（推荐）**：现在就执行 §4.4 的完整清理，每个文件的旧版本都自动保存在 `.history/` 中。
- **B**：先补上 `topic` 和 `pitfall` 标记，不合并重复条目，也不删减过时条目。
- 理由：让相互矛盾或 slug 与内容相反的条目继续生效，会持续误导后续的协调者和 worker。

---

## 6. 参考资料

**Cursor 官方**
- Cursor 文档 — Projects：<https://cursor.com/docs/agent/projects>
- Cursor 帮助中心 — Projects（`docs/` 与 `internal/`、User Store）：<https://cursor.com/help/ai-features/projects>
- Cursor 博客 — Projects：<https://cursor.com/blog/projects>
- Cursor 博客 — Multiplayer Projects：<https://cursor.com/blog/projects-multiplayer>
- Cursor Cloud Agent API — Projects 接口（保留路径 `inbox/`、`artifacts/`、`.cursor`）：<https://cursor.com/docs/cloud-agent/api/endpoints>
- Cursor 文档 — Rules（`.cursor/rules/*.mdc` 与 `AGENTS.md`）：<https://cursor.com/docs/rules>

**Claude / Anthropic 官方**
- Claude Code 文档 — Claude Code Projects (beta)：<https://code.claude.com/docs/en/claude-projects.md>
- Claude Code 文档 — How Claude remembers your project（`CLAUDE.md`、`.claude/rules/`、`AGENTS.md`、Auto memory）：<https://code.claude.com/docs/en/memory.md>
- Claude 文章 — Projects, redesigned：<https://claude.com/resources/articles/projects-redesigned>
- Claude Code 文档 — Claude Code Desktop：<https://code.claude.com/docs/en/desktop.md>
- Anthropic Research — Components of agent memory：<https://www.anthropic.com/research/components-of-agent-memory>
