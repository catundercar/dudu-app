---
title: "跨模型 Advisor：配置、咨询与会话复用"
editLink: false
---

# 跨模型 Advisor 的配置、咨询与会话复用

::: info 设计文档
这是 dudu 仓库里的设计文档，原文在 [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/cross-model-advisor.md)。当前状态：**已实现**。它记录的是写作时的方案和取舍，部分内容可能和当前实现不同，使用方法以其他文档为准。文中的「PM」就是协调者。
:::

| 序号 | 日期 | 变更人 | 变更 | 版本 |
| --- | --- | --- | --- | --- |
| 1 | 2026-12-01 | 待确认 | 整理 CLI、项目输入框、配置优先级与咨询生命周期 | 1.0 |

> **状态：已实现。** `pm.py advise` 与 `advise config`、会话复用与预算，以及项目输入框里的 `/advisor` 和 `/advise`，Herdr mod 和 dudu-app 都已提供。

## 1. 谁发起咨询

任务线程或项目 PM 遇到需要第二意见的问题，可以把具体问题和有限的代码上下文交给一个只读 helper。调用者等待这一轮建议，保留对修改、提交与后续执行的责任。顾问档位由配置选择，可以与调用者使用不同引擎。选择跨模型组合时要看档位实际解析出的引擎与模型。

```mermaid
flowchart TD
    UI["项目输入框"] -->|/advisor| Settings["顾问配置面板"]
    Settings --> Config["advise config"]
    UI -->|/advise 加问题| Chat["项目 PM 消息入口"]
    Chat --> PM["PM 席位"]
    PM --> Ask["pm.py advise"]
    Worker["任务线程"] --> Ask
    Config --> Store["全局配置与项目登记"]
    Store --> Ask
    Ask --> Advisor["Advisor · owner 锁、预算与轮次"]
    Advisor --> Seat["只读 advisor helper"]
    Seat -->|本轮建议| Advisor
```

| 概念 | 对应对象 | 用途 |
| --- | --- | --- |
| 所有者 | task 或项目 PM | 归属 helper、咨询计数和结果 |
| 咨询档位 | profile → WorkerSpec | 决定启动 helper 的引擎、模型和 effort |
| 轮次 | 同一所有者的第 N 次咨询 | 区分追问、旧结果与当前回复 |

## 2. 读取和写入配置

`pm.py advise config --show --json` 读取全局设置。加 `--project project-a` 读取该项目的覆盖和最终值；也可用 `--pm` 指定 PM。返回的 `global`、`project`、`effective` 和 `available_profiles` 让客户端能区分继承、显式关闭和已选档位。下面是分别设置和恢复的示例，档位须在当前可用清单中。

```bash
pm.py advise config --profile standard --max-calls 3
pm.py advise config --project project-a --max-calls 4
pm.py advise config --project project-a --show --json
pm.py advise config --project project-a --profile off
pm.py advise config --project project-a --clear
```

| 输入 | 配置与读回 |
| --- | --- |
| 只写全局档位 | 写 `config.json` 的 `advisor.profile`；旧的 `advisor_profile` 是兼容读入口。未配置档位时，咨询需要显式选择档位 |
| 只写项目次数 | 写项目登记中的 `advisor.max_calls`，档位继续从全局继承。调用次数缺省为 2，CLI 要求正整数 |
| 项目关闭 / 清除 | `--profile off` 将项目档位显式置空；`--clear` 删除项目覆盖，重新继承全局。全局清除会移除全局顾问配置和旧档位键 |
| 单次选择 | 咨询的 `--profile` 优先于项目档位、全局档位；不改变持久配置。配置命令的 `--force` 允许保存未知档位，真正使用时仍须解析成功 |
| 历史数据 | 旧项目登记中混放的顾问使用记录由配置代码区分，更新项目配置时保留在 `advisor_usage`。UI 编辑次数范围是 1–20，只改档位时保留已有的更大正整数 |

```mermaid
sequenceDiagram
    participant U as 用户
    participant UI as 配置面板
    participant C as advise config
    participant S as 配置与项目登记
    U->>UI: 打开 /advisor，选择作用域
    UI->>C: show
    C->>S: 读取全局与项目覆盖
    C-->>UI: global、project、effective、available_profiles
    U->>UI: 选择档位、次数或继承
    UI->>C: 设置指定字段或 clear
    C->>S: 校验档位和次数后更新所选作用域
    C-->>UI: 返回写入后的配置视图
```

## 3. 同步咨询与预算

```bash
pm.py advise --ask "这两种存储方案的恢复行为有什么差异？" --diff --json
pm.py advise --from-file question.md --files README.md --timeout 300
pm.py advise --pm --ask "如何验证这个设计的兼容性？"
```

`--ask` 和 `--from-file` 至少提供一个非空问题，两者同时提供时先读文件再拼接问题。`--diff` 和 `--files` 附加有限长度的差异与文件内容。任务默认以自己的 worktree 为工作目录，可用 `--cwd` 指定。CLI 默认等待 300 秒；显式超时必须为正。选择附加文件前应核对它是否适合交给所选模型。

```mermaid
sequenceDiagram
    participant O as 任务或 PM
    participant A as Advisor
    participant L as 所有者记录
    participant H as 顾问 helper
    O->>A: 问题、上下文与目标所有者
    A->>L: 解析身份、档位并获取所有者锁
    A->>L: 检查预算、清除上一轮结果
    alt 已有可用顾问
        A->>H: 投递追问
    else 首次咨询或旧终端退出
        A->>H: 启动只读席位并投递首问
    end
    A->>L: 问题送达，记录本轮计数
    H-->>A: 当前轮的建议
    A-->>O: 建议、档位、已用次数与复用标记
```

每个所有者的文件锁串行化同席咨询。任务预算与 PM 使用记录分开。达到上限后普通咨询会被拒绝；越过预算需要显式授权使用咨询命令的 `--force`。helper 自身不能嵌套咨询。一次问题已经投递后，等待超时仍可能占用次数。复用的是该所有者仍存活的席位，不能从本次命令里的档位名推断已存活席位已经切换模型。

`--json` 输出 `advice`、`calls_used`、`max_calls`、`helper`、`profile`、`terminal`、`reused`。会话复用可保留上下文；缓存是否命中由引擎决定。超时、目标不存在、未配置档位或预算耗尽都应向调用者显示具体原因。

## 4. 项目输入框的两个斜杠命令

`/advisor` 打开设置。共享的 `buildAdviseConfigArgv` 生成 CLI 参数，项目继承对应 `--clear`。远端项目由宿主选定目标机，再把该机上的项目标识交给 CLI。`/advise <问题>` 经项目消息入口发送咨询请求。输入框显示「已发送」时，顾问还可能没有启动；实际建议随 PM 后续回复出现。只有命令、没有问题时会保留输入框让用户补全。

```mermaid
sequenceDiagram
    participant U as 用户
    participant I as 项目输入框
    participant P as PM
    participant A as Advisor
    U->>I: /advise 加问题
    I->>I: 校验问题并生成项目消息
    I->>P: 发送咨询指令和问题
    I-->>U: 消息投递反馈
    P->>A: pm.py advise --pm --ask
    A-->>P: 返回建议或失败原因
    P-->>U: 在项目对话中回复
```

## 5. 源码与验证

| 检查点 | 源码入口 | 可复核行为 |
| --- | --- | --- |
| CLI 参数与结果 | [命令注册](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/commands/helpers.py) | `advise --help` 与 `advise config --help` 的选项分属不同命令 |
| 配置优先级 | [配置解析与更新](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/helpers/config.py) | 项目只覆盖次数、项目关闭、清除后继承、未知档位拒绝 |
| 所有者与轮次 | [Advisor 服务](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/pmlib/helpers/advisor.py)、[顾问用例](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-dash/skill/scripts/tests/test_advisor.py) | 首问创建、同席追问、终端退出后重建、预算和结果归属 |
| 菜单与消息 | [斜杠命令](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/shared/domain/slash.js)、[配置参数构造](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/shared/domain/advisor.js)、[项目输入入口](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/pm-project/main.js) | 首行缩进、空问题、显式关闭和发送咨询请求 |
