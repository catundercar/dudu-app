# 设计文档

这里收录 dudu 核心功能的设计文档，原文都在 [catundercar/dudu](https://github.com/catundercar/dudu/tree/main/docs/design) 仓库。设计文档写的是当时的方案、取舍和验收标准，适合想了解 dudu 为什么这样做、或想参与开发的人。部分内容可能和当前实现不同，使用方法以其他文档为准。

## [协调者主对话：工具权限与异步派发](./orchestrator)

协调者在主对话里能直接做什么、什么要派给 worker，派出去以后怎么异步回报、暂停和恢复。

## [派活时的模型选择与多模型组合](./model-selection)（译自英文）

light / standard / hard / deep 四档配置，审查用另一个模型，返工时升档。

## [跨模型 Advisor：配置、咨询与会话复用](./advisor)

worker 或协调者卡住时，把问题交给另一个模型的只读 helper 征求意见，并复用它的会话。

## [后台记忆整理](./memory-consolidation)

项目记忆写进去以后怎么定期合并、去重和清理过时条目，以及每一步的安全闸门。设计已定稿，尚未实现。

## [消息投递与轮次状态的可靠性](./delivery-reliability)

为什么协调者会「卡住」、消息和状态会对不上，以及以台账为唯一事实源的修正方案。已实现。

## [长时间值守的协调者（Always-on PM）](./always-on)

对照 Anthropic 的《Building always-on agents》，看协调者怎么做到长时间值守：计时器、发件箱、延迟放行，以及空闲时休眠、有事件再唤醒。分五步演进的方案。

## [任务级多仓改动查看](./multi-repo-diff)

一个任务改了多个仓库时，怎么记录它们的归属，分层显示已提交和未提交的改动，并在桌面和手机上查看。

## [远程机器上的项目与多文件夹](./remote-projects)

在远程机器上创建项目，一个项目关联零个、一个或多个平级的文件夹。
