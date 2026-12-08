# Research Pi：自主目标与继续执行

调研日期：2026-10-29。本文是设计草案，不表示该能力已经实现或经过运行验证。

## 判断

Pi Core 有多轮工具执行和扩展生命周期事件，但在本机 Research Pi 依赖的 Pi 1.2.0 中没有发现内置 `/goal`。上游曾有 goal mode 的提议，未进入核心：[issue #7932](https://github.com/earendil-works/pi/issues/7932)。社区已有可用的第三方扩展，功能和兼容性应以各自实现及实际版本验证为准。

- [pi-codex-goal](https://pi.dev/packages/pi-codex-goal)：持久目标、自动续跑、暂停和预算；适合参考简单目标生命周期。
- [@nicknisi/pi-orchestrate](https://pi.dev/packages/%40nicknisi/pi-orchestrate)：区分目标驱动的 `/goal` 和定时重复的 `/loop`，并参考独立的完成判定。
- [pi-multiloop](https://pi.dev/packages/pi-multiloop)：多 lane 和研究、优化等不同工作模式；可借鉴实验记录与测量思路，但不能假定 lane 隔离物理资源。
- [pi-autoresearch](https://pi.dev/packages/pi-autoresearch)：围绕重复实验和指标进行优化；适用于目标和测量方式稳定的任务，不应成为全部研究任务的默认行为。

Pi 扩展可发消息、存 session 记录，详见 [扩展文档](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)。当前安装的 1.2.0 文档将 `agent_before_settle` 标为可请求一次继续执行的边界；`agent_settled` 为最终通知。不要仅凭其他插件的旧版本实现推断事件语义。上游存在关于自定义排队消息检测的 [issue #8349](https://github.com/earendil-works/pi/issues/8349)，实现时应按固定版本验证。

## Research Pi 的起点

现有 `.pi/lib/research-runtime.mjs` 已有项目事件、actor attachment/epoch、actions 和 mailbox；`.pi/extensions/research-runtime.ts` 将消息在合适时机投递 Leader；`.pi/lib/codex-jobs.mjs` 管理 Codex 任务及外部运行资源。它们可以为目标执行提供上下文和唤醒信号，但这些能力不等于持久目标或目标续跑循环。

## 建议的最小实现

1. 用户明确启用 `/goal <objective>`，或自然语言明确要求以目标模式持续执行；普通对话不自动变成持久目标。记录目标、范围、预期产物/可修订判断标准、活动状态、owner 和必要的最近进展。token、时间、GPU 等预算仅在用户指定或现有资源约束要求时设置。
2. Leader 的单次执行结束时判断：目标已完成、继续有意义、等待某个具体事件、需要用户输入/授权、停止。继续时重新注入精简目标与下一步；等待实验时让 Leader 休眠，借用现有完成消息或受控检查唤醒，不要忙轮询或重复启动。
3. 目标属于项目，但同一目标只有一个 Leader attachment/epoch 执行；交接或重启时读取现有任务、外部运行和占用记录再决定动作，不能根据 worker 结束推断 GPU 已释放。最小版本先支持项目一个活动目标，多个项目独立。
4. `/goal status|pause|resume|stop` 可查看与控制；用户的新消息优先处理。停止自动续跑与取消外部作业是两件不同的操作。目标完成、已暂停、确实受阻、预算到达、结果未知应分别呈现；重复无进展时先重新分析，不把困难当作客观不可能。
5. 完成以用户任务的可核查结果为依据；研究任务允许“假设被可信削弱、原因被定位、实验无法解释但明确下一实验”等有信息量结果。高风险或主观判断再选择独立审核，不强制每轮派出 reviewer。故障、资源占用、验证缺失都不等于负结果。
6. 保存目标和所需唤醒记录以跨 compaction/leader rotation 恢复；进程不在时，状态持久不意味着后台会自动运行。重启是否自动恢复与外部 scheduler 应明确指定并先验证；不偷偷启动新守护进程。

## 验证最小原型

隔离项目中分别验证：两轮工作后完成；已有用户消息优先且不产生重复续跑；异步假任务完成后仅唤醒一次；pause/stop 不取消真实外部实验；会话恢复后不重复启动作业；任务确实无进展时给出可理解状态。不要触碰当前训练作业或占用资源。
