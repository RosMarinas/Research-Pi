# Codex 原生 TUI 与 Research Pi 控制端：隔离探测

- 日期：2026-10-28，Codex CLI 0.159.0；独立临时工作区、CODEX_HOME、Unix socket、tmux server 和测试 thread。
- 当前 Research Pi worker 的实际传输为 stdio；本试验使用 Unix socket/WebSocket，控制端为独立的模拟客户端，未修改或连接正在运行的研究任务。
- 新 thread 尚未开始任何 turn 时，原生 CLI resume 报 no rollout found；已有首个 turn 后可以连接。
- 控制端发起的 turn 在测试动态工具等待时，原生 TUI 成功附着并显示正在运行。控制端收到并回复该工具；TUI 发出追加消息后，模型再次调用同一动态工具，控制端收到并回复，原 turn 完成，TUI 显示最终文本。对应 result.json 与 tui-final.txt。
- 控制端的首轮完成后，原生 TUI 在同一 thread 发起第二轮；模拟控制端收到同一动态工具并回复，两轮均完成。对应 idle-result.json 与 idle-final.txt。
- 此探测没有使用实际 Research Pi worker、实际 Pi 动态工具、资源锁、授权对话和恢复流程。不能据此声称产品集成已经完成或真实任务可热附着。
- Research Pi 当前 worker 在单个 turn 结束后关闭 app-server 并收尾锁和结果；要支持结束后的原生 TUI 新轮次，需要明确生命周期与所有权设计。活动中 TUI 用户消息也需要接入 Pi 的消息和回执记录。
- 程序和 TUI 两种客户端的审批、断线恢复、重启、多个 TUI、调度和高并发未验证。Unix socket 的鉴权和访问范围应在实施时评估。官方文档将 WebSocket 传输标为 experimental/unsupported。
