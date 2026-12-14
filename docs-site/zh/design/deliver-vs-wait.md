---
title: "worker 的汇报怎么送到协调者：推送还是等待"
editLink: false
---

# 把 worker 报告送达协调者：推送（`deliver`）与等待（`wait` / `watch`）

::: info 调研报告（译文）
这是 dudu 仓库里一篇调研报告的中文译文，英文原文在 [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/research/deliver-vs-wait.md)。当前状态：**已在桌面 app 实现**。它记录的是写作时的调研和结论，部分内容可能和当前实现不同，使用方法以其他文档为准。文中的「PM」就是协调者。
:::

> **背景**：worker 提交报告，或者卡住、退出之后，dudu 需要让协调者知道这个变化。代码库里有两种机制：由协调者主动等待（`wait` / `watch`），以及后台推送投递（`deliver`）。本文比较二者在可靠性、token 成本和运行环境上的取舍，并记录最终的建议。写于 2026 年 11 月。
> **状态：已在桌面 app 中实现。** 在 `mods/pm-dash/skill/scripts/pm.py` 中，运行在 Herdr 桌面 app 里的协调者现在使用 `deliver`（`pm.py wait` 会提示在这里无需显式等待）；`deliver_batches` 会一直运行到协调者退出，并通过 `ChangeWaiter` 在对话日志、注册信息、任务文件和终端状态发生变化时唤醒。下文第 3 节保留了当时写下的建议。

## 1. 两种机制

**等待（`wait` / `watch`）。** 协调者为每个派发出去的任务启动一条 `pm.py wait` 命令（`cmd_wait` → `wait_for_report`）；在 Herdr TUI 中，还可以对自己的收件箱运行 `pm.py watch`（`cmd_watch`）。两者都阻塞在 `pm_events.py` 的 `ChangeWaiter` 上，它同时监听两路信号：

- `DirectoryEvents`：操作系统的文件系统通知，配合文件签名比对（`inode`、大小、`mtime`），因此原子替换文件或通知队列溢出时都不会漏掉；
- `hc events`：Herdr 的终端事件流，约 5 秒内就能发现卡住的 worker，另有每 60 秒一次的对账扫描兜底，以防事件丢失。

**推送（`deliver`）。** 项目的对话日志（`conversation.jsonl`）同时充当事件流：

- 写台账时，`wake_fields` 检查这条记录是否应当唤醒协调者（例如有人把任务改成 `review`、`blocked`、`done` 或 `proposed`，或者被指派的 worker 提交了报告），如果是，就给事件打上 `wake` 标记；
- `deliver_later` 确保该项目有一个后台 `pm.py deliver` 进程（`cmd_deliver`）在运行，这样调用方可以立即返回，不必阻塞等协调者；
- `deliver_batches` 等到协调者终端空闲，把所有未投递的唤醒事件合成一批，发送到协调者终端，然后推进「已投递」游标；
- 协调者的轮次 hook 因这批投递而触发时，`took_delivery` 对消息去重，并把这一轮标记为在响应投递，而不是用户新发来的提示。

## 2. 取舍

**可靠性与延迟。**

- `wait` 直接监视任务文件和终端事件，不依赖写入方的 `pm.py` 版本或 agent hook，这是它最大的优点。worker 崩溃约 5 秒内就能发现。它的弱点在操作层面：协调者必须记得为每个任务启动一个后台 `wait`，很容易漏掉。
- `deliver` 不会忘掉任何任务，并以几乎为零的延迟把更新合并进协调者下一个空闲轮次。撰写本文时它的弱点有：依赖写入方设置 `wake`（旧版 `pm.py` 不会设置，曾因此丢过报告）；对于没有 hook 的 agent（如 pi 或 agy），worker 卡住无人察觉；worker 崩溃要等下一次 `sweep_exited` 扫描才能发现；后台 `deliver` 守护进程空闲 600 秒后就会退出，之后不再推送，直到有东西重新拉起它。

**Token 成本与轮换。**

- `deliver` 明显胜出：协调者等待时不花任何工具调用，同时到达的多份报告合并成一个轮次，而不是分散在好几个轮次里陆续进来；会话轮换对投递循环也是透明的。
- `wait` 要消耗工具调用的 token，每个 wait 退出时都会单独唤醒协调者一次，而且每次协调者轮换后都得重新启动。

**运行环境。**

- 在 Herdr 桌面 app（`hc`）中，优先用 `deliver`：只要用户在终端里还有未发送的草稿，`hc send` 就会暂缓投递。
- 在 Herdr TUI 中，向终端注入内容没有草稿保护，所以保留 `wait` + `watch`。
- pi 作为 worker 运行时（没有 stop hook），`deliver` 要配合 `wait` 作为卡住检测的兜底；pi 作为协调者运行时，`deliver` 让它不必依赖后台 shell 任务工具。
- 在 Windows 上，`deliver` 可以避开 `watch` 出现过的收件箱锁残留问题。

## 3. 建议与最小改动

在 Herdr 桌面 app 中使用 `deliver`，并以一个长期运行的 `ChangeWaiter` 循环作为支撑；在 Herdr TUI 中保留 `wait` + `watch`。补上 `deliver` 的可靠性缺口只需四处最小改动：

1. 让 `deliver_batches` 在协调者会话的整个生命周期内持续运行，同时监视任务文件、`conversation.jsonl` 和 `hc events`，而不是空闲 600 秒后超时退出；
2. 让 `pending_batch` 直接纳入会唤醒协调者的任务变更，并兼容没有写 `wake` 标记的旧记录；
3. 让 `sweep_exited` 把无 hook worker 的卡住和退出实时转成 `stalled` 通知；
4. 确保 `cmd_claim`、`cmd_rotate` 和 `cmd_dispatch` 期间 `deliver` 进程处于存活状态（保活）。
