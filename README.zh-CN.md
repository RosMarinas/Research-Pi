# Research Pi

[English](README.md) · 简体中文

[![Node.js](https://img.shields.io/badge/node-%3E%3D22.19-339933)](docs/installation.md)
[![Pi Core](https://img.shields.io/badge/Pi%20Core-1.10.0-0f766e)](#)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20WSL2-475569)](docs/installation.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Session is not enough for research. Project is.**

面向科研的多 Agent 工作台（基于 **Pi Core 1.10.0**，支持 macOS、Linux 与 WSL2）。它关心的不只是“代码跑没跑通”，而是：**实验是否检验了预期假设、证据支持什么结论、下一步做什么最有信息量**。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/web-hub-zh-dark.webp">
  <img alt="Research Pi Web Hub 分屏展示 Leader 的风电预测对比表和 Analysis 的误差曲线" src="docs/assets/web-hub-zh.webp">
</picture>

*在 Wind Atlas 演示项目中，Leader 派发预测任务，Analysis 同屏复核结果。图中使用模拟数据。*

## 为什么选择 Research Pi？

真实的科研往往跨越数天、多个分支和几十轮实验——普通对话会在关闭终端时中断，也会在越聊越长的上下文里丢失最初的假设与证据。**Research Pi** 把研究目标、实验账本和多 Agent 协作留在**项目层面**，同时让每个工作区的 **Runtime Host** 在后台常驻，你可以随时在终端 TUI、电脑浏览器和手机之间无缝切换。

## 核心亮点

- **项目记忆，而不是越聊越长的对话**：目标、假设、实验记录和关键决定都留在项目中。轮换 Session 或更换模型，都不必从头解释研究主线。
- **一个 Leader，带一支混合团队**：把代码实现与审查交给 **Codex**，环境配置交给 **Antigravity**，通用任务交给任意 **Pi** 模型——你也可以随时直接查看或 `/steer` 任意子代理。
- **关掉终端，研究照样在跑**：每个工作区拥有独立的后台 Runtime Host（`Ctrl+]` 安全断开终端）。全局共享的 **Web Hub** 通过 **Tailscale** 为电脑与手机提供统一网页入口。
- **轻量实验账本**：用一条结构化记录写下问题、干预、观察和下一步，即使上下文压缩也能完整保留证据来源。
- **双 Session 工作台**：一个终端推进主线执行，另一个独立的只读 `pi --analysis` 会话专门读结果、做讨论，只把有价值的综合结论发回主线。
- **按需隔离**：默认完全访问以保证科研效率；只需 `--no-full-access` 即可切入项目沙箱。

## 界面预览

| 双 Session 工作台 | 架构总览 |
|---|---|
| ![Research Pi 双 Session 工作台](docs/assets/dual-session-workbench.webp) | ![Research Pi 架构图](docs/assets/research-pi-architecture.webp) |

## 快速开始

需要 **Node.js `>=22.19`** 与 **Git**（Linux/WSL2 依赖见 [安装说明](docs/installation.md#linux--wsl2-sandbox-dependencies)）。

```sh
# 1. 安装并初始化配置
npm install -g 'git+https://github.com/RosMarinas/Research-Pi.git#main'
pi setup

# 2. 填入 API key（支持 DeepSeek / OpenCode Go / Z.AI）或进入后使用 /login
#    路径与各家配置说明见 docs/configuration.md

# 3. 在科研项目目录启动（TUI + 网页）或直接后台启动并打开网页
cd /path/to/your-research-project
pi          # 启动交互式 TUI（或执行 `pi open` 后台启动并打开浏览器）
```

Pi Core 1.10.0 在 `openai` 和 `openai-codex` 下新增了 `gpt-6.3-astra`。升级后请重启 Host 以加载新版 Core，再用 `/model` 选择模型。原有默认模型保持不变。

模型面板从 Pi Core 实时读取各模型的推理档位，支持按模型设置[自适应或固定压缩阈值](docs/configuration.md#research-compact-and-projectview)，并预览软、硬阈值对应的 token 数。

<details>
<summary>Linux / WSL2 系统依赖与源码运行方式</summary>

- **Ubuntu / Debian**：`sudo apt-get update && sudo apt-get install -y ripgrep bubblewrap socat`
- **从源码运行**：
  ```sh
  git clone https://github.com/RosMarinas/Research-Pi.git && cd Research-Pi
  npm ci && ./run-pi.sh setup
  ./run-pi.sh --workspace /path/to/your-research-project
  ```
- 若本机同时安装过原生 Pi，入口区分与排查见 [常见问题](docs/troubleshooting.md)。

</details>

## 工作原理

```mermaid
flowchart LR
    T["TUI 客户端 (pi)"] --> H1["工作区 A Runtime Host"]
    W["全局 Web Hub (pi web)"] <-->|"Unix Socket"| H1
    W <-->|"Unix Socket"| H2["工作区 B Runtime Host"]
    M["手机 / 远程访问 (Tailscale HTTPS)"] <--> W
    H1 --> L["Pi Leader"]
    L <--> R["Runtime Mailbox 与实验账本"]
    R <--> C["Codex"]
    R <--> A["Antigravity"]
    R <--> P["Pi Runners"]
    D["独立讨论 (pi --analysis)"] -.->|"短综合"| R
```

- **重启或关闭 Web Hub（`pi web restart`）**：只刷新网页服务，不会中断任何正在后台运行的 Runtime Host。
- **断开终端（`Ctrl+]`）**：只断开当前客户端视图，工作区 Host 与全部子代理继续在后台执行。

### 用研究图跟进多个方向

打开 **Runtime → 研究图**，可以查看当前问题、并行任务、等待条件和判断依据。选择历史截点可以回看当时的研究结构。点“围绕此问题讨论”只会把引用加入 Leader 的输入框。原来的通信图位于 **Subagent → Collaboration**。

- 提出多个方向时，Leader 用 `research_frontier` 的 `plan` 生成方案。暂时没有实验的方向也可以登记等待条件。单独派出的实验简报可以先独立存在，再用 `revise` 归类。
- 派工时使用 `experiment: {ref: "问题 ID"}`，记录结果时使用 `question: {ref: "设计 ID", detail: "本次判别的具体问题"}`。原有的文字问题仍然可用。可以在 **Experiments** 按研究问题筛选，或从单条证据返回相关问题。
- **待复议**表示依赖的问题有了新证据。Leader 还需要判断证据是否充分、该做什么和当前授权范围。等待期间不会自动开启训练。`view` 可查详情，`revise` 可以暂缓、重开、合并、改挂父问题或更新判断依据。
- 同一轮派出的任务默认各自返回，单独填写 `waveId` 只会给任务分组。Leader 需要等齐时，在这一组每个后台任务上填写相同的新 `waveId` 和 `waitForWave`（包括自己在内的任务总数，至少 2）。例如两个任务都填 `{"waveId":"feedback-pair-01","waitForWave":2}`。失败、取消、受阻、部分完成或从首次派工起满 5 分钟会提前放行。其他组的结果和需要答复的消息可随时送达。后续轮次要等待时需重新指定。
- `readOnly:true` 和 `writeScope:[]` 都表示只读探查，权限随进程或会话固定。同名新任务切换权限时使用新上下文。按任务 ID 恢复时继承原权限，不能原地改写。
- `revise` 的 `reviewed` 只确认列出的证据。例如 C 等待 A 和 B，确认 A 后仍会看到 B 的待复议提醒。登记新条件、改写同一依赖的说明或派工都不会代替复议。
- `invariant` 的文本或 `true`（沿用判断理由）仅作当前项目的 Leader 判断。引用用户规则需提供 `{kind:"user_rule",entryId,quote}`，引用实验结论需提供 `{kind:"experiment",evidenceId}`。系统核对来源后，按项目设置决定是否传给 Twin。用 `false` 移除置顶。
- `watch_run` 使用 `ref` 关联问题或实验设计。当前研究图和终端状态栏会跟随监控变化，历史截点不显示实时监控。
- 旧账本和任务保留原文。历史问题与证据之间的关系由 Leader 明确关联，系统不会从相近的标题或时间推定它们属于同一次实验。

## 常用命令

| 命令 | 用途 |
|---|---|
| `pi` / `pi open` | 启动或接入工作区 Host（`open` 后台运行并打开浏览器） |
| `pi ps` / `pi status` | 查看全部运行中的 Runtime Hosts 与 Web Hub 状态 |
| `pi stop` / `pi restart` | 停止或重启当前工作区 Host（加 `--all` 可批量操作全部 Host） |
| `pi web start [--tailscale]` | 启动全局共享 Web Hub（支持本机或 Tailscale HTTPS 远程访问） |
| `pi web autostart enable` | 开启 macOS 登录自启（LaunchAgent） |
| `/models` · `/config` | 配置 Leader 与各角色 subagent 的模型与思考强度 |
| `/actors` · `/watch @actor` | 实时查看 subagent 活动与输出，或发送 `/steer` 调整方向 |
| `/memory <query>` · `/runtime-memory` | 检索项目历史 Session 与实验记录（`/runtime-memory` 查看 Host 内存与缓存限额） |
| `pi companion` | [V4 个人科研数字孪生（Git Vault + SQLite FTS5 + Dots 对等接入）](docs/pi-basic-guide.md#个人科研数字孪生git-markdown-思维库--dots-对等接入)：`MIND.md`/`THREADS.md`/`notes/`、Stage 1 快速做梦（3m）+ Stage 2 深度综合例行任务（10m）、Action Cards 审批、Leader 环境召回与 15 工具 Dots stdio MCP |
| `pi --analysis` · `/analysis send` | 开启独立只读讨论窗口，向主线投递分析与建议 |
| `/boundary doctor` | 检查项目、Git、Python、沙箱与 Codex 环境 |

## 文档导航

- **入门与配置**：[安装与前置依赖](docs/installation.md) · [基本使用指南](docs/pi-basic-guide.md) · [配置与 API Key](docs/configuration.md) · [常见问题排查](docs/troubleshooting.md)
- **架构与进阶**：[Subagent 协作机制](docs/subagent-conversations.md) · [共享 Web Hub 说明](web/README.md) · [手机网页访问](docs/mobile-web.md) · [安全模型](docs/security-model.md)
- **集成与参考**：[Mac Ghostty 远程分屏](integrations/ghostty-ssh/README.md) · [更新日志](CHANGELOG.md)

## License

原创代码与文档采用 [MIT License](LICENSE)。第三方组件保留各自许可证，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
