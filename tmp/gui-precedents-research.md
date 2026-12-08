# Research Pi GUI 参考调研

检查日期：2026-12-05。以下优先看官方仓库和产品文档。**产品存在并支持 Pi** 与 **已经接入 Research Pi 完整 Harness** 是两回事。Research Pi 仓库的 launcher 支持 Pi RPC 参数，但显式走 `--mode rpc` 时会跳过 resident Runtime；因此现成 RPC 客户端可以作为会话界面的参考，是否保留 Research Pi 的 Runtime、handoff 和扩展能力，需要单独验证。

## 值得重点看的前端

| 项目 | UI 与 Pi 接入 | 对 Research Pi 的启发 | 主要限制 |
| --- | --- | --- | --- |
| [Paseo](https://paseo.sh/pi) | Pi 是一等支持的 provider。桌面、原生移动端和 Web 客户端连到本机或远端 daemon。会话列表包含工作状态、历史、待审 diff 等信息。Pi 后端通过 `pi --mode rpc` 子进程接入。 | 最值得作为成品 GUI 体验。可以重点看侧栏层级、活跃/等待/已完成状态、不中断工作的 session resume、diff review，以及手机端如何压缩状态信息。Paseo 文档也允许用自定义命令替换 Pi provider 的启动命令。 | 产品面向多 agent 编排，功能面宽于 Research Pi 的轻量目标。Research Pi launcher 当前支持 RPC，但以 RPC 启动会绕过 resident Runtime。Paseo 换用 Research Pi launcher 的命令覆盖方案只是文档支持的可行推断，尚未实测，不能据此认为项目级 Runtime 能力已打通。([Paseo 产品页](https://paseo.sh/pi), [Paseo Pi provider](https://github.com/getpaseo/paseo/blob/main/docs/providers.md), [Paseo 自定义 provider](https://github.com/getpaseo/paseo/blob/main/docs/custom-providers.md)) |
| [Pi Web UI](https://github.com/kkkiio/pi-web-ui) | 一个社区维护的 Pi extension，在 Pi 进程内开 HTTP + WebSocket 服务。支持浏览器与 Pi TUI 双向同步、diff 面板、编辑消息后回滚重发、把内容加进对话、diff 评论、DIL 生成式 UI、侧聊。 | 很贴合“前端陪伴现有 Pi 工作流”的轻量定位。可借它观察浏览器 chat 与 runtime 的最短连接方式，也可看主聊天之外的侧聊、diff 和结构化结果怎样组合。 | 它是第三方 Pi extension，不是 Research Pi 官方界面；依赖 Pi extension API。Research Pi 已有自己的 Web UI 和 Web 服务实现，参考其交互比直接替换后端更稳妥。([Pi Web UI README](https://github.com/kkkiio/pi-web-ui)) |
| [Zed Agent Panel + ACP](https://zed.dev/docs/ai/agents) | Zed 有 Agent Panel、Threads Sidebar、External Agents 和并行线程；Pi 可通过 ACP Registry 作为外部 agent 使用。外部 agent 保留自己的 provider 认证和配置。 | 借鉴 session 导航、可并列查看多个线程、工具活动流、编辑器上下文与 diff review。它的 ACP 集成也说明把 agent 与 host UI 解耦有实际生态价值。 | Zed 是 IDE，整体承载面比一个 Research Pi GUI 更大。常见 `pi-acp` adapter 会启动上游 Pi RPC，并且不同 adapter 对 extension、MCP、命令、session 及 permissions 的映射有差异；默认 adapter 文档特别提到扩展默认关闭。([Zed Agents](https://zed.dev/docs/ai/agents), [Zed External Agents](https://zed.dev/docs/ai/external-agents), [Zed Pi ACP 页面](https://zed.dev/acp/agent/pi), [pi-acp README](https://github.com/Attamusc/pi-acp)) |
| [Toad](https://github.com/batrachianai/toad) | Textual 终端界面，可通过 ACP 使用多个 agent，也能以 Web 应用方式运行。包含 shell、Markdown prompt editor、文件选择器、diff、并发会话和 session resume。 | 适合观察“agent 与真实终端并置”的取舍、提示编辑器、清晰的流式 Markdown、键盘快捷操作以及 diff 作为一级对象。它的轻 UI 原则也适合参考。 | Toad 本体是 TUI，网页模式是 TUI 的服务化呈现，不是原生桌面 chat UI。ACP client 不会自动理解 Research Pi 的 runtime ledger、Actor/handoff 和实验记录语义。源码为 AGPL-3.0。([Toad README](https://github.com/batrachianai/toad)) |

## Pi 与 Research Pi 的集成边界

Pi 上游的 `--mode rpc` 是长期运行子进程，通过 JSONL stdin/stdout 收发命令、会话事件和扩展 UI 请求，是官方支持的自定义客户端入口。Paseo 对 Pi 的原生支持也沿用这一入口。([Pi RPC 文档](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md), [Paseo provider 文档](https://github.com/getpaseo/paseo/blob/main/docs/providers.md))

Research Pi 的 `bin/pi.mjs` 在收到 `--mode rpc` 时仍执行自己的配置、session directory、system prompt、research extensions 和 provider extensions 准备，然后将调用转给锁定版本的 Pi core。与此同时 `usesResidentRuntime()` 会因为 `--mode` 返回 direct mode，从而绕开 resident Runtime Host；Research Pi 自己也明确在这个模式下拒绝 resident presentation。也就是说，RPC 适合先验证 chat、模型/工具流、消息历史等界面通道，不能把它当成完整 Harness GUI 接口。([Research Pi launcher](../bin/pi.mjs), [Research Pi README](../README.md))

Pi Web UI 通过 extension API 操作同一个 Pi 进程，Paseo 通过 RPC 子进程做标准 agent host，Zed 与 Toad 通过 ACP 组织通用线程。这三种连接方式分别覆盖“同进程伴随 UI”“远程 daemon/桌面客户端”“标准 agent/editor 协议”。若 Research Pi 的主诉是 Runtime 状态、handoff 和实验生命周期，最自然的长期接口是让 GUI 消费 Research Pi Runtime 自身的状态与动作 API，并把 Pi RPC 作为会话流通道。这里是根据本仓库 Runtime/launcher 边界和上述产品架构得出的设计推断。([Pi Web UI](https://github.com/kkkiio/pi-web-ui), [Paseo Pi provider](https://github.com/getpaseo/paseo/blob/main/docs/providers.md), [ACP external agents](https://zed.dev/docs/ai/external-agents))

## 对 Research Pi 的建议

1. **先以 Paseo 确认桌面与移动端信息层级。** 从它的活跃工作区、历史、任务状态、文件变更、session resume 这几种视图入手，判断哪些会降低 Research Pi 的日常认知负担。
2. **以 Pi Web UI 对比最轻连接方式。** 关注它如何在不重做 agent UI 的情况下暴露对话、扩展动作、diff 和侧聊。Research Pi 现有 Web UI 可以借这些交互进行针对性评估。
3. **把 Research Pi 的独有价值放在项目侧栏与会话时间线。** 与通用 coding agent 相比，更值得在界面上表达的是 Leader/Analysis 会话关系、Actor 状态、handoff 待处理、实验/Project State 变更、证据出处和 Runtime/Run 状态。外观可以沿用熟悉的 chat 布局，差异应来自这些可操作且可追溯的研究状态。
4. **把 ACP 当作可选互操作层。** 它适合让 Research Pi 出现在 Zed 或 Toad 这类 host 里，但宿主面板默认的线程、工具、权限抽象无法替代 Research Pi 自己的项目/实验语义。

建议的研究顺序是先上手 Paseo、Pi Web UI、Zed ACP 三者，记录开新会话、恢复旧会话、打断/继续、查看工具活动、查看 diff、看多个 session 的负载；然后对照 Research Pi 现有 Web UI 与 Runtime 接口，找最明显的断层。该顺序是基于产品能力的判断，不是用户测试结论。
