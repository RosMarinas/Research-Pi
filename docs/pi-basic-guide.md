# Research Pi 基本使用指南

这份指南面向基于 Pi Core 的 Research Pi。Leader 与 Pi runner 使用 Pi 原生支持的供应商/模型；Codex、Antigravity 与 Pi runner 通过统一 subagent 层协作。源码 checkout 用于开发，安装版本作为 npm CLI 使用，两种形态的日常入口都是 `pi`。

## 1. 启动

首次使用先按 [中文 README 的快速开始](../README.zh-CN.md#快速开始) 与 [配置说明](configuration.md#api-keys-one-file-for-all-three-providers) 安装、填入 API key 并选择模型。

```bash
cd /path/to/research-project
pi
```

Research Pi 有两个直观的项目角色：

- **Leader Session**：默认入口 `pi`。可以修改项目、运行实验、调度 subagent、更新 Project State，并独占 durable Leader mailbox。
- **Analysis Session**：入口 `pi --analysis`。读取同一 ProjectView 并讨论问题，但不抢占 Leader、不接收 Codex ASK/result，也不能修改代码、启动实验或更新 Project State。可以在 OS 强制的项目只读沙箱中运行本地 shell；只有项目内 Runtime 临时目录可写。

Analysis 默认可以使用 `codemode` 编写 JavaScript，批量读取实验记录、计算统计量、对比结果。可以用 `store()` 和 `load()` 在当前会话分支中保存和复用中间结果。脚本里的每次工具调用都遵守 Analysis 的权限限制，不能通过 `models.*` 调用其他模型。

Analysis Session 可以使用项目内只读工具和本地只读 shell，也可以通过 `host_capability` 读取已批准的外部文件或执行 SSH 检查。`cat/head/tail/grep/rg/find/ls/stat`、只读 Git、调度器和 `nvidia-smi` 查询等保守语法可在受信 SSH target 上直接执行；其他远端命令会向用户展示完整命令并申请一次性或当前 Session 的精确授权，不会把该授权泛化成整个 SSH target 的信任。凭据路径始终禁止进入模型上下文。

讨论形成可操作结论后，有两条路：

```text
/analysis send 这里写给当前 Leader 的观察、解释和建议
/runtime promote 因为用户决定由本 Session 执行已讨论的诊断
```

Analysis 消息与其他 Runtime 消息共用每条 16,000 字符的上限。建议把结论放在开头，按需要附上推导、证据、反例和不确定性。多条消息合并投递时，Leader 仍能读到每条分析的完整内容。终端里按 Ctrl+O 可展开预览。

`/analysis send` 只把“候选分析”放进 Leader mailbox，不会自动成为科研事实；当前 attached Leader 空闲时会由 Runtime 自动唤醒处理，正在运行时则等该轮 settled 后安全投递，不需要用户再发一条消息来刷新 inbox。`/runtime promote` 显式接管 Leader 角色并恢复执行工具。需要同时保留原 Leader 并行工作时，应从另一个终端运行 `pi --analysis`；同一 TUI 内的 `/runtime analysis` 适合把当前 Session 原地降为只读讨论。

也可以把第二个终端留给原生 Codex Session，不把它纳入 `subagent` job。先在同一个科研项目目录启动 `codex`，给它一次明确约定：

```text
先运行 pi analysis context 读取 Research Pi 的当前 ProjectView；只和我讨论，不接管 Leader。只有我明确说“投递”时，才把判断、相关依据和建议下一步交给 Research Pi。
```

Codex 投递时调用：

```sh
pi analysis send '判断：...；依据：...；建议：...'
# 多行分析可以通过 stdin 发送
printf '%s\n' '判断：...' '依据：...' '建议：...' | pi analysis send
```

这个入口直接复用 Analysis Session 的 durable Leader mailbox。它只保存最终 handoff，不复制 Codex transcript，不写 Project State，也不创建 Codex executor Action；超出单条上限时会拒绝入队，可以按主题分条投递。

第一次交互式启动若出现 project trust 提示，确认信任本项目的 `.pi` 配置。进入界面后直接输入自然语言任务并按 Enter。

源码开发时，可以从 harness 目录显式启动：

```bash
cd /path/to/research-pi-harness
./run-pi.sh --workspace /path/to/research-project
```

只有在任务确实需要不受项目边界限制的宿主操作时，才为本次启动显式加上：

```bash
pi --full-access
# 源码入口：./run-pi.sh --full-access --workspace /path/to/research-project
```

此模式不会写入配置；状态栏显示 `🔓 full access`。Leader 与它新派出的 Codex executor 获得宿主读写/网络权限，Analysis Session 与 Codex advisor 仍保持只读。

需要原始官方行为或本地 trace 时：

```bash
pi-raw
pi-traced
```

科研 prompt、DeepSeek 配置、研究工具、Codex executor 和 session 由 harness 提供；文件操作、Git checkpoint、Codex 委派和实验账本作用在启动 `pi` 时所在的研究仓库。所有项目的 Research Pi session 集中保存在当前运行形态的状态目录，每个 session header 仍记录其原始工作目录。

稳定包首次安装后运行 `pi setup`，再用 `pi paths` 找到 `credentialsPath`。DeepSeek、OpenCode Go、Z.AI 的 API key 统一填入该文件，默认是 `~/.config/research-pi/credentials.env`；变量名依次为 `DEEPSEEK_API_KEY`、`OPENCODE_API_KEY`、`ZAI_API_KEY`。随后启动 Pi，用 `/model` 选择对应 provider 的模型。订阅登录或通过交互保存 API key 可用原生 `/login`；`/scoped-models` 控制模型轮换范围，`/settings` 调节 thinking 等 Pi 设置。Research Pi 自己的 Runtime/compact/Codex/search/UI 配置位于 `~/.config/research-pi/config.json`；session、Project Runtime、memory、Codex job、grant 和 trace 默认集中在 `~/.local/state/research-pi/`。源码开发入口 `run-pi.sh` 使用 Research Pi checkout 根目录的 `.env`、`.pi/config.json` 与 `.pi/` 状态；每个开发 worktree 的配置和运行状态彼此隔离。目标科研项目的 `.env` 不作为 Harness 凭据文件。实际目录以 `pi paths` 为准。

查看 Research Pi 配置：

```sh
pi config show
```

Leader 的模型选择保存在 Pi 原生设置中：进入 TUI 后输入 `/model` 或按 `Ctrl+L`，使用 Pi 的完整原生模型选择器。`/models` 统一展示 Leader 与各 subagent 的 backend、model、thinking；subagent 默认编辑当前项目的设置，未覆盖的角色使用 Research Pi `config.json` 中的全局默认值。新增 Pi 供应商或订阅模型后，按 Pi 的方式 `/login`，必要时运行 `pi update --models`，无需等待 Research Pi 更新 profile。API key 不进入 `config.json`。

所有字段、示例和覆盖优先级见 [Research Pi Configuration](configuration.md)。

### 远端源码安装如何更新 Pi Core

在远端 Research Pi 的源码目录执行 `./run-pi.sh ps`，并确认各项目的 Leader、Analysis 和 subagent 都可以中断。选一个无人使用的维护时段，等任务结束后再执行下面的命令。安装依赖会重建 `node_modules`，重启 Host 会断开客户端，进程内的任务可能丢失。

```sh
git pull --ff-only &&
  npm ci &&
  ./run-pi.sh restart --all &&
  ./run-pi.sh web restart
./run-pi.sh ps
```

`npm ci` 按仓库的 `package-lock.json` 安装依赖，并通过 `postinstall` 应用 Research Pi 的适配和准备 Web 资源。无需重复运行 `setup`。只有 Research Pi 已更新锁定版本，拉取后才会安装新版 Core。`pi update --models` 只刷新模型目录。

`restart --all` 会重启正在运行的项目 Host，尝试恢复其原会话。各项目使用不同启动参数时，按项目执行 `./run-pi.sh restart --workspace /path/to/project`，带上原有的权限参数（如 `--no-full-access`）和需要的 `--analysis`。`web restart` 只重启共享网页服务，沿用之前的端口和访问模式。没有使用 Web Hub 时跳过这一步。

Research Pi 默认关闭 Pi 的 skill 和 executable extension 自动发现，只加载内置 `research-briefing`、经过检查的外部研究白名单与 harness extensions。某次任务需要额外 skill 时可显式添加：

```sh
pi --skill /path/to/skill
```

显式路径仍遵循 Pi 的原生 skill 加载与渐进披露机制。

目标项目自己的 extension 也必须由你显式授权加载：

```sh
pi --extension /path/to/project/.pi/extensions/example.ts
```

Extension 在 Pi 宿主进程内运行，不属于模型 shell，因此只加载你信任的代码。

推荐先给会话命名，便于以后查找：

```text
/name 排查训练不稳定
```

退出使用 `/quit`，也可以连续按两次 `Ctrl+C`。

### 个人科研数字孪生（V4 Vault：SQLite FTS5 + 两阶段做梦 + Action Cards + Dots 对等接入）

定位：
- **V4 Agent 原生数字孪生**：细节留在各项目工作区，孪生聚焦**抽象涌现、跨项目结构映射、失效类比边界、外信息独立性与研究者品味演化**。
- **双脑对等**：本地 **Companion Host + 调度器** 与 **OpenAI Dots（stdio MCP v4.0.0 + `SKILL.md`）** 共享完全相同的 15 个工具。
- **Web Hub 双栏 Companion**（侧边栏 Compass 入口）提供左栏持久对话工作台与右栏四标签页（`Inbox & Cards`、`Memory Vault`、`Routines & Scope`、`Settings & Dots`），支持 SQLite trigram FTS5 实时检索、`MIND.md` 审批保护、Git Diff 与回滚、手动触发快速做梦 / 深度综合，以及按项目设置 `full | read_only | excluded` 范围权限。
- **项目 Leader** 自动获得紧凑且只读的 `<research_twin_ambient_recall>` 环境召回（`<15ms`、`<=1400` 字符）；独立形成 `preliminaryHypothesis` 后可调用 `ask_research_twin(depth="quick"|"deep")` 挑战盲区，或使用 `/twin [recall|cards|approve|dismiss|dream|mute|scope|forget|<想法>]`。

**本地文件布局**（位于 `pi companion status` 显示的独立 Git Vault）

- `MIND.md`：研究者的母问题、研究哲学与硬性护栏（受写入锁保护：后台代理不可直接改写，须经 `mind_proposal` Action Card 或用户明确指令审批更新）
- `THREADS.md`：跨项目活跃前沿、假说与待解张力
- `notes/<slug>.md`：带 YAML frontmatter 的结构化笔记（记录 `origin_refs` 独立信源根哈希以落实 LDPC 外信息原则；纯模型猜测未获独立用户/实验信源前有效置信度封顶 `0.50`）
- 本地状态：`twin-index-v4.sqlite`、`twin-settings.json`、`routines.json`、`signals.jsonl`、`briefings.jsonl`、`episode-cursors.json`

**两阶段算力与可配置后台例行任务（Routines）**

- **Stage 1 快速做梦（Fast Dreamer）**：低思考快筛（默认超时 `180s` / 3 分钟），执行 5 条噪声过滤后消化待处理信号与多项目会话增量，高张力时唤醒 Stage 2。
- **Stage 2 深度综合（Deep Synthesis & Routines）**：高思考多步巡检（默认预算 `600s` / 10 分钟、上限 `20` 步），内置 5 套例行技能（`episodic-dream`、`cross-project-patrol`、`staleness-and-calibration`、`memory-defrag`、`taste-and-mind-review`）。
- 环境变量 `RESEARCH_PI_DISABLE_AUTO_TWIN=1` 可完全禁用后台自动调度。

**接入 dots 与常用命令**

使用源码时可把 `pi` 换成 `./run-pi.sh`。

```bash
pi companion status                                            # 初始化/清理旧版遗留文件并同步 SQLite 索引
pi companion overview                                          # 查看 MIND/THREADS、笔记索引、Action Cards 与例行任务
pi companion search "LDPC"                                     # 使用本地 SQLite trigram FTS5 检索记忆
pi companion doc notes/ldpc-kv.md                              # 读取完整 YAML+Markdown 笔记（含 sha256）
pi companion signal --proposer user '一条研究直觉'              # 追加高张力信号（保留原话 quote）
pi companion dream [--deep]                                    # 手动运行 Stage 1 快速做梦（加 --deep 运行 Stage 2 深度综合）
pi companion cards [list|approve <id>|dismiss <id>]            # 审批或驳回 Action Cards（驳回理由记入品味校准）
pi companion routines [list|enable <id>|disable <id>]          # 查看或开关后台例行任务
pi companion scope set /path/to/project full|read_only|excluded
pi companion mute 2h                                           # 临时开启隐身暂停（2h / 24h / off）
pi companion history [--diff <hash>] && pi companion revert <hash>
pi companion ask '问题' --hypothesis '我当前的独立判断' --depth deep
pi companion peer [status|token|set-role|add|remove|sync]        # 多设备联邦（Hub-and-Spoke over Tailscale HTTPS）
pi companion dots                                              # 查看 Dots / Claude / Codex MCP 配置与启动说明
```

MCP 服务 `pi companion mcp`（v4.0.0）提供 15 个对等工具：`twin_overview`、`twin_search`、`twin_read_doc`、`twin_patch_doc`、`twin_write_doc`、`twin_delete_note`、`twin_signal`、`twin_pending_signals`、`twin_cards`、`twin_routines`、`twin_settings`、`twin_history`、`project_pulse`、`project_inspect`、`project_consult`。

普通项目 Leader 可以通过审批读取本机和另一台已配对设备上的项目。权限管理、跨项目咨询、历史记录和迁移反馈见 [Leader 跨项目访问](project-access.md)。

## 2. 怎样描述科研任务

不需要写成固定表单。至少让 Pi 知道研究目标、现象或已有证据，以及什么结果会改变判断。例如：

```text
阅读当前项目。我们观察到验证损失在第 3 个 epoch 后突然上升。
请先形成几个有实质差异的竞争假设，再选择信息增益最高的探针。
可以写一次性代码和运行小实验，但在根据结果更新判断前检查实验是否真的表达了预期介入。
```

需要指定文件时，在编辑器输入 `@`，模糊搜索并插入项目文件：

```text
比较 @configs/baseline.yaml 和 @configs/new.yaml，判断哪些差异最可能解释性能下降。
```

比较有效的科研任务写法：

- “区分这些竞争假设”，而不只是“修复当前实现”；
- “先做一个能证伪路线的探针”，而不只是“写完整功能”；
- “判断这个负结果是否有效”，避免把实现错误当成研究反证；
- “如果现有抽象限制了实验，可以写旁路或 throwaway prototype”。

项目的 `.pi/APPEND_SYSTEM.md` 已经提供默认科研原则，所以不必每次重复全部工作约定。

## 3. Pi 能做什么

当前 Pi 可以直接使用这些内置工具：

- `read`、`grep`、`find`、`ls`：阅读和搜索项目；
- `edit`、`write`：修改或创建文件；
- `bash`：运行脚本、测试和实验命令。

Pi 会自行选择工具。若想明确控制，可以直接说：

```text
先只读分析，不修改文件，也不启动训练。
```

或者：

```text
允许修改和运行一个低成本探针；不要进行完整训练。
```

在输入框中用 `!command` 可由你直接运行 shell 命令，并把输出发送给模型：

```text
!git status --short
```

`!!command` 会运行命令但不把输出加入模型上下文。`!` / `!!` 是人工直执行通道，会以你的系统权限运行并在首次使用时警告。在原生 Windows 以外的平台，`pi` 与 `pi restart` 默认开启 full access，Leader 模型的 `bash` 也使用宿主用户权限；使用 `--no-full-access` 可切回项目沙箱。输入 `/boundary` 可查看生效根目录和权限。

安装、升级或权限异常后先运行 `pi doctor`；交互会话内可运行 `/boundary doctor`。它们不调用模型，会分别验证 Pi Analysis／读写沙箱、临时目录和 Codex advisor／executor 的真实权限，包括 Codex self-reexec、Git 与 Python。交互诊断在独立进程中运行，不重置当前会话的沙箱；沙箱初始化失败时也可调用。每个 Codex job 会在模型启动前自动执行 Codex preflight。Ubuntu 的 bwrap／AppArmor 兼容性说明见 [安全模型](security-model.md)。

Full access 下，Leader 与新建的执行型 subagent 可直接使用宿主文件、网络和系统 SSH。Analysis 模型 shell 仍只读取同一项目，写入只限项目内 Runtime 临时目录；它与沙箱内 Leader 一样可以访问公网 Web，不设域名白名单，也可使用 `web_search`，需要宿主凭据的 SSH 检查使用 `host_capability`。项目内的 `uv`、Python、shell、Node、Git 和测试命令不会仅因 `sh -c` 或 `python3 -c` 之类的语法形式被拒绝；Analysis 仍不得借只读 shell 启动实验或产生外部副作用。使用 `--no-full-access` 时，Leader 和执行型 subagent 恢复项目沙箱，其他项目、宿主凭据和 Unix socket 保持在 sandbox 外；需要 SSH 或宿主权限时，Pi 会通过 `host_capability` 请求一次/session 授权，或复用当前项目已信任的 SSH target/command prefix。

项目沙箱模式的常用预授权示例：

```text
/boundary trust-ssh 931server
/boundary trust-command uv run remote_run.py
/boundary trust-command python3 remote_run.py
/boundary trust-command ./sync.sh
/boundary grants
```

`trust-*` 按项目持久保存，`grant-*` 只在当前 Pi session 生效。持久规则保存在用户状态目录而不是仓库中；源码开发模式下位于 Git 忽略的 `.pi/capabilities/`。`host-command` 会在授权界面显示 cwd、完整 argv 和建议前缀，授权后的 `/boundary grants` 会显示 grant ID；它以宿主用户权限运行，所以只信任你认可的项目入口。Pi/Codex 后续使用 grant ID 时自动恢复原 cwd；不带 cwd 的调用只有在唯一匹配时才自动恢复，多个 worktree 同时匹配会要求明确选择，不会创建 `bash -lc "cd ..."` 的重复授权。不透明 `ssh-target` 的凭据内容不会进入模型。

Codex executor 缺少 grant 时不再先失败后咨询 Leader。`research_pi_host` 会把精确操作保存为结构化 `input_required`，attached Pi TUI 自动弹出相同的授权框；你的选择自动恢复原 Codex tool call。没有可用 TUI 时请求继续保存在 Runtime inbox。权限 ask 只有在批准/拒绝或显式回复已送回 Codex 后才结算，Leader 仅仅读到它不会让请求从 inbox 消失。

所有模型工具调用都会在底部状态栏显示工具名、经过截断和凭据遮蔽的目标摘要以及已运行时间；成功或失败终态保留 5 秒。多个工具并行时显示数量和稳定摘要。Codex 后台 job 使用独立的持久状态，不受这个 5 秒终态影响；多个 Codex Action 或一个 Action 内的并发活动在单行 footer 中聚合，在 editor 上方 Runtime Dock 中按稳定顺序逐行展示。

Pi 现在提供这些低摩擦研究工具：

- `record_experiment`：当结果真正改变研究判断时，Pi 向唯一的 `.pi/research/experiments.jsonl` 追加一条 canonical 备忘录，并区分 confirmatory、exploratory、diagnostic 与 validity_failure。它不会创建 Markdown、Run 目录或复制 artifact；普通 probe 和执行日志不应重复文档化。只有 confirmatory 要求假设和观察前预测；不存在的 hypothesis、prediction、validityChecks、nextStep 不能事后补写。preregistered prediction 需要 `registrationRef`；未知 `trackRef` 会在写盘前拒绝。重试会去重，artifact 最多保留 12 个简洁引用。

Git 项目首次启动时，Research Pi 会通过本地 `.git/info/exclude` 隐藏 `/.pi/`，不修改共享 `.gitignore`，也不产生项目 diff。一个 coherent batch 默认最多保留一份冻结 protocol 和一份简洁 settlement；原始 panel、checkpoint、shard、rollout、批量 ledger 和生成 payload 应由项目 artifact store 管理。
- `record_research_transition`：当用户明确改变研究问题，或有效证据使旧路线成为 archived/superseded/parallel 时，记录一次 project-level 换轨。普通 next step、代码重构或 Codex completed 不触发；parallel 分支可用精确 `fromTrackRef` 指定从哪条 live route 继续。
- `amend_project_state`：当当前 ProjectView 只有局部字段需要依据明确用户决策、实验、run 或文档进行纠正时，提交带 Project revision 的 append-only patch。初始状态用 `/compact`，换轨用 `record_research_transition`；数组字段是整组替换，省略字段保持不变。
- `research_checkpoint`：在大步替换、回滚或废弃路线前，把当前 tracked Git 状态保存到 `refs/pi-research/checkpoints/...`。它不会切分支或清理工作树，也不会捕获 untracked 文件。
- `research_memory_search`：在旧 session 和实验记录中进行本地全文检索；默认仅限当前 Git 项目，并排除当前 session 和废弃分支。
- `research_memory_read`：根据搜索结果中的 session/entry ID 读取精确原文和小范围上下文。
- `/side <问题>`：用当前上下文做一次隔离追问并持久保存；默认不进入主上下文。
- `web_search`：通过 DeepSeek 原生搜索做简单、直接、带来源的网页查找。
- `subagent`：把工具密集或长程执行交给独立 Codex 上下文，或请求一个只读第二意见。进度使用自然语言 `phase=commentary`，结构化结果由一次性的 `submit_research_pi_result` 提交，最后只保留简短 `phase=final_answer` acknowledgement；executor 用 `outcome=succeeded|partial|blocked|failed` 与 `goal_satisfied` 表达委派结果，不把 turn 的 `completed` 当作任务成功。Pi 仍负责研究规划与证据判断。
- `/watch`：按需打开 Codex 客观执行面板；左右切换 Action，Tab 或上下切换 overview/activity/agents，`q`/`Esc` 关闭。观察内容不进入模型上下文。
- `/actors`（等同 `/actors active`）、`/inbox`：查看当前 active/waiting 的 project Runtime Actors 与 durable mailbox；`/actors all` 查看历史注册和 suspended Actors。
- `/message`、`/steer`：面向 Actor 通信；任务运行中，Enter 默认以 Steer 引导当前任务。选择 Queue 或输入 `/squeue 内容` 可等任务结束后发送。展开 Web 的 Queued 面板即可编辑、删除或把单条排队消息转为 Steer。终端输入 `/squeue` 可管理当前会话的排队消息。忙碌的 Antigravity 仅支持排队。
- `/runtime`（或 `/runtime board`）：打开 Project 控制面；左右或 Tab 切换 overview/actors/messages/sessions，`r` 手动刷新，`v` 查看完整 ProjectView。Actors 页用上下键选择，Enter 或 `w` 直接打开对应 Codex Watch。面板不进入模型上下文，也不后台轮询。需要注意的 Runtime 状态会通过 editor 上方的自折叠 Dock 显示。
- `/runtime health|recommend|view`：查看 Project Runtime 健康度、只读生命周期建议或当前 ProjectView。
- `/runtime analysis [reason]`：把当前 Session 原地切为 Analysis Session；释放 Leader attachment，但保留 ProjectView 供只读讨论。
- `/runtime context <on|off>`：只在 Analysis Session 中切换 ProjectView 自动注入；Analysis 角色和权限不变。重新开启时恢复 ProjectView 上下文，不改写旧 transcript。
- `/analysis send <message>`：将 Analysis Session 的讨论摘要作为 proposal 投递给当前 Leader，不更新 Project State。
- `/runtime promote <reason>`：将当前 Analysis Session 显式晋升为 Leader Session；接管执行权并接收未消费 mailbox。
- `/runtime takeover <reason>`：让已有 Leader／clean Session 显式接管或恢复当前项目的 Leader attachment，包括 `Leader elsewhere` 或 `Leader detached` 的情况；另一 Leader 的旧运行会在下一模型边界停止。它与仅供 Analysis 使用的 `promote` 不同。
- `/runtime rotate [reason]`：在 Project State 可恢复且没有未知副作用时，人工创建一个不复制旧 transcript、但自动继承 ProjectView/mailbox 的新 Leader Session；Runtime 会记录交接和 receipt。不会自动触发。
- `/runtime new clean [reason]`：创建不复制 transcript、也不自动继承 ProjectView/mailbox 的 clean Session；Project 数据不删除，clean compact 不回写 Project State，Codex mission 的 `reuse=auto` 会降为新 thread。
- `/runtime inherit [reason]`：让当前 clean Session 从下一轮开始恢复 ProjectView、未消费 mailbox 与 project-aware 操作；旧 transcript 仍不会恢复。后续 compact 以 canonical Project State 为 previous state，已有 clean summary 只作为非权威候选综合。
- `/model`：唯一的日常 Leader 模型选择器；选择后持久化匹配 profile 和默认 thinking。
- `/config`：显示 Research Pi 配置摘要；`/config show|path|themes|theme <name>` 管理非模型设置，`use <profile>` 仅保留兼容。

可以直接提出：

```text
如果这个结果足以改变研究判断，先检查有效性，再调用 record_experiment 记录一次。
```

```text
下一步要整体替换当前实现；先用 research_checkpoint 保存这个研究决策点。不要自动提交当前分支。
```

当任务依赖过去的实验或旧会话时可以直接说：

```text
先用 research_memory_search 查找之前关于梯度爆炸和 run-184 的实验；读取精确 entry 后再判断，不要把旧 assistant summary 当成实验事实。
```

人类也可使用 `/memory 梯度爆炸` 查看少量检索结果。`/memory` 不会把结果加入模型上下文；Research Pi 也不会自动在每一轮注入历史。

临时追问但不希望扩大主上下文时：

```text
/side 如果当前异常其实来自评价协议，而不是模型结构，会出现哪些可区分现象？
```

side 问答会以卡片保存在 session 中。`Ctrl+O` 在展开/收起之间切换；如果终端状态异常，也可用 `/side collapse` 强制恢复紧凑视图。`/side show <id>` 打开可滚动 overlay，使用方向键/PgUp/PgDn 浏览并以 `q` 或 Esc 返回；`/side use <id>` 才把它提升到主上下文。之后也能通过 Research Memory 找回，但它仍属于 assistant synthesis，不是实验事实。

需要当天信息或官方资料时，可以让 Codex advisor 直接使用其默认开启的原生 web search 检索并交叉核验，也可以使用显式配置的 MCP 搜索。`research.search` 只控制额外的 DeepSeek `web_search` 工具，默认关闭且完全可选；需要这条独立通道时再设置 `research.search.enabled=auto` 或 `on`。

需要 Codex 实际完成一项较长任务时，可以直接对 Pi 说：

```text
把数据加载重构和完整回归测试交给 Codex executor。目标是消除当前内存峰值，允许它在项目内修改、删除、提交和运行实验。Codex 使用 gpt-5.6-sol/max；你负责给出成功标准，并在它返回后审查证据。若远程运行需要项目外 SSH 凭据，让它返回准确命令给我批准或直接执行。
```

如果问题尚未成熟，希望 Pi 与 Codex 共同讨论而不是让 Codex 评审，可以说：

```text
把这个问题交给 Codex advisor 继续讨论，mission=representation-semantics。现在不要下结论：先确认我们对问题的共同理解，必要时向你提出一个聚焦问题，再展开几个竞争解释并形成可继续修改的 working synthesis。
```

advisor 保持项目只读，但不再默认采取反驳姿态。它可通过 Runtime mailbox 向 Pi 提出会显著改善讨论的问题；Pi 用 `respond` 回答后，同一 Codex turn 继续。后续使用同一 mission 会恢复原 Codex thread，使咨询内容不随 Pi Session 轮换丢失。

Pi 1.0 版本默认允许同工作区最多 4 个 executor。给每个独立子任务分配不同 mission 和不重叠的 `writeScope`，例如实现负责 `["src/model"]`、测试负责 `["tests/model"]`；Leader 先派发所有独立任务，收到各自结果后整合。省略范围代表独占整个工作区，仍会阻止其他 writer。范围是调度约定，不能隔离 GPU、共享运行目录或 Git index；这些资源须由 Leader 协调。见 [迁移说明与调用示例](pi-1-migration.md)。

同步 advisor 遇到问题时不会继续占住当前 tool call：它以 `input_required` 把控制权交还 Leader，Leader 使用返回的精确 `jobId/requestId` 回复，随后沿用同一个 worker、thread 和 turn 继续。此状态不是失败，不应 cancel 或重新启动 advisor。完全异步咨询仍可显式使用 `background=true`。

Pi 会获得带 backend 前缀的 job ID，例如 `codex-...`、`antigravity-...` 或 `pi-...`。单个 job 时，底部状态栏和 Runtime Dock 显示 backend/role、所选 model/thinking，以及明确的 `starting/running/completed/failed/cancelled/outcome_unknown` transport lifecycle；`now:` 表示当前叶子活动，`last:` 表示最近结束的命令或工具。两个以上 Action 或并发叶子活动出现时，footer 只显示不会跳动的聚合计数，Runtime Dock 为每个 Action/活动保留固定多行；超过可见上限时使用 `/watch`。`research_pi_host · completed` 只表示一次工具调用完成，job `completed` 只表示对应 backend 的 turn 正常结算；Codex executor 是否完成委派目标仍由 final result 的 `outcome=succeeded` 且 `goal_satisfied=true` 决定。后台任务未结束时，Leader 不应为了发现完成而反复调用 `status/result`：人类观察进度用 `/watch`，模型等待 Runtime mailbox 的下一条 blocking/terminal 事件；只有显式用户查询、故障恢复或手动管理 `autoNotify=false` 的 job 才需要主动读取同一 job。纯 `status/result/missions` 查询不会把 ProjectView 标成已变更，也不会凭空制造新的 `<research_project_delta>`；真实的 Action 或 mailbox 状态变化仍按原机制刷新。重复启动任务仍然不允许。状态、阻塞问题和完成事件先进入项目 Runtime mailbox，再交给最近 attached 的 Research Leader session。默认 advisor/executor 使用 Codex，environment 使用 Antigravity，general 使用 Pi；各自的 backend/model/thinking 位于 `config.json` 的 `subagents.<role>`，也可以在具体委派时覆盖。

Codex 终态任务不会无限保留碎片文件：每天启动时至多检查一次，默认仅将“超过 30 天且不在最近 200 个终态任务中”的 completed/failed/cancelled job 归档到一个中央 JSONL；结构化结果仍能按 job ID 读取。活跃、等待输入和 `outcome_unknown` 任务永不自动归档，Codex thread/context 状态也不受影响。阈值由 `codex.retention` 配置。

`outcome_unknown` 表示 executor 可能已产生文件、Git、远程 run 等副作用，但 worker 没有留下可靠终态。此时不要重跑或猜测：先检查相关外部状态，再让 Pi 调用 `subagent action=reconcile`，提供 `completed|failed|cancelled` 和简短证据说明。同一 workspace 在结案前不会启动另一写入型 Codex；advisor 仍可用于只读排查。

Codex 中间更新使用自然语言 `phase=commentary`，不再受终态 schema 约束；结束时调用 `submit_research_pi_result` 写入严格结构化结果，再发简短 `phase=final_answer` acknowledgement。结果卡默认折叠为状态、摘要预览和结构化计数；展开后额外显示 delegation outcome、completion basis 与 remaining work。用户可随时运行 `/watch` 查看最近的 active Action，也可用 `/watch <job后缀>`、`/watch <mission>` 或 `/watch @codex:<Actor短码>` 定位。内部 subagent 只是本次 Action 的临时子节点，不会污染 Project Actor 列表。

Pi 在连续处理同一研究子任务时应使用稳定、简短的 `mission` 标签。Codex backend 的带 mission 新派遣默认 `reuse=auto`：运行中的同 mission/role/track job 会直接重新挂接，已完成的会通过 App Server `thread/resume` 续接历史；同一精确 workspace、role、mission 和 research track 可跨 Pi session 复用。同一个 advisor mission 用于持续澄清同一问题；换轨后默认开启新 thread，只有用户或 Leader 显式恢复旧 job 才跨 track 续接，并会收到 route-change 警告。续接时 Runtime 也会比较 Git snapshot，工作区变化则要求 Codex 重新检查当前文件。使用 `/subagents missions` 查看 Codex 的持久任务链，使用 `/actors` 找当前活跃 Actor，或用 `/actors all` 找 suspended Actor 的稳定 `@backend:<Actor短码>`；若要切换研究路线或主动清除旧假设，使用新的 mission。Pi 与 Antigravity runner 的连续对话保留在各自的 live Session 中，不写额外 handoff 文件。

App Server 的动态工具在 thread 创建时固定。Research Pi 为这组工具记录协议版本；升级结构化结果、Leader 咨询或宿主能力工具后，旧 thread 会在下一次续接时自动刷新一次。mission 与 Actor 身份保留，但旧对话不强行迁移；新 thread 从当前任务、上一轮简短 handoff 和权威工作区重建状态，之后继续正常复用。

用户发现某个 Actor 跑偏时可以直接输入；同一入口也适用于 `@antigravity:...` 和 `@pi:...`：

```text
/steer @codex:12ab34cd 先停止继续补丁；回到 H1/H2 的可区分预测，检查当前实验是否真的介入了目标变量。
```

Pi 的即时引导会中止正在生成的模型回复，下一次模型请求带上新指令；已开始执行的工具可继续完成。Codex 使用原生 turn steering，忙碌的 Antigravity 会提示使用 `/squeue`。只有错误删除目标、明显错误的昂贵实验或其他继续运行具有实质代价的场景，才使用 `/steer --preempt ...`。`/message reply @codex:12ab34cd ...` 会优先回答该 Actor 当前的 blocking request。消息状态保存在用户状态目录的 project Runtime ledger；它不是科研结论，也不会永久重复注入模型上下文。

### 等待实验与定时检查

Leader 和 subagent 可以根据任务自行决定何时检查、检查什么。使用 `watch_run` 时，省略 `kind` 默认创建定时器。用 `label` 写下届时要做的事，用 `afterMs` 或带时区的 `at` 指定首次唤醒时间，也可以用 `everyMs` 周期唤醒。结果回到发起监控的会话。Host 停止期间不会执行检查，恢复后会合并错过的周期。

当实验状态可以用脚本判断时，Agent 可以选择 `kind=command`，用 `intervalMs` 安排检查间隔。Host 在工作区执行命令，指定 `sshTarget` 则在对应的远端执行。命令正常退出并输出 `running` 时继续等待，输出 `completed`、`failed` 或 `changed` 时结束监控并唤醒发起者。还可选用 `file`、`pid`、`slurm` 专用检查。可在 Web 时钟面板查看下次检查、错误和待投递消息。详见[参数与权限](subagent-conversations.md#monitoring-an-experiment)。

## 4. 会话、分支和恢复

普通会话会自动保存到 Research Pi 的集中状态目录，而不是散落在每个科研仓库中。源码开发模式使用 harness 的 `.pi/sessions/`；稳定包使用 `~/.local/state/research-pi/sessions/`。历史检索依据 session header 中的 cwd/Git 根目录区分项目。

会话正文始终保留为可继续追加的 JSONL。新写入的 PNG、JPEG、WebP 和 GIF 图片按实际字节去重。同一台设备、同一个状态目录内，Leader、Analysis 和 Pi 子代理可以复用同一份图片。每次出现的位置、类型和尺寸仍记在各自的会话中。去重过程不会缩放或重新编码图片。

图片保存在状态目录的 `media-blobs/`。恢复或迁移原始会话文件时，请一并保留这个目录。已有内嵌图片仍可读取，启动和升级不会批量重写历史。

| 操作 | 用法 |
|---|---|
| 查看当前会话、token 和费用 | `/session` |
| 给会话命名 | `/name 名称` |
| 浏览并恢复旧会话 | `/resume` |
| 新建空会话 | `/new` |
| 查看或切换当前会话树 | `/tree` |
| 从较早的用户消息创建独立会话 | `/fork` |
| 将当前分支复制为新会话 | `/clone` |
| 压缩较早上下文 | `/compact` |
| 检索历史会话但不注入模型 | `/memory 查询` |
| 隔离追问并持久保存 | `/side 问题` |
| 查看/提升 side 内容 | `/side show <id>`、`/side use <id>` |
| 查看最近结构化科研状态 | `/research-state` |
| 查看 Project Runtime/ProjectView | `/runtime`、`/runtime health`、`/runtime view` |
| 用 Project State 交接到空白 Session | `/runtime rotate [reason]` |
| 启动并行只读讨论 | Web 的 Leader 窗格点击「打开 Analysis」，或在新终端运行 `pi --analysis` |
| 将分析交给 Leader / 转为执行 | `/analysis send <message>` / `/runtime promote <reason>` |
| 新建不带 Project 记忆的 Session | `/runtime new clean [reason]` |
| 让 clean Session 恢复 Project 继承 | `/runtime inherit [reason]` |
| 窄幅纠正当前 Project State | 说明修订依据，让 Leader 调用 `amend_project_state` |
| 登录或切换 Leader 模型 | Pi 原生 `/login`、`/model`、`Ctrl+L`、`/scoped-models`、`/settings` |

科研中推荐这样区分：

- 竞争假设 A/B 仍属于同一问题：使用 `/tree`，保留在同一会话树中；
- 已经切换成新的研究问题或正式实验阶段：使用 `/fork` 或 `/new`；
- 会话很长但仍在解决同一问题：可手动使用 `/compact`。默认在约 272K/384K 总上下文处标记自动压缩，但会等当前 agent run 及其工具调用链完整 settled 后才执行，不会中断正在进行的任务。默认按当前分支第 1/2/3 次 compact 保留约 24K/32K/40K recent tail，结构化摘要目标 8K、生成硬上限 16K，compact 后通常约为 32K/40K/48K；这些数值统一在 `config.json` 的 `research.compaction` 调节。竞争假设、有效性、evidence refs 与下一实验写入结构化 compact，完整 JSONL 历史仍保留。
- 新会话需要恢复旧证据：使用 memory search/read，不必先恢复整个旧 session。
- 普通新 Session 自动载入固定 ProjectView 快照：可选的 `RESEARCH.md` Project Anchor、最近成功 compact 生成的 Project Brief，以及当前路线、最新 handoff、实验记录、Git 和 Runtime 状态。Project Brief 保留项目介绍、最终目标、总体思路、用户优先级和已结束阶段的“目标—思路—结果”。完成过项目工具工作的 Leader turn 仍会保存本地 handoff，不推进科学 Project revision。用 `/runtime view` 检查实时视图，`/runtime recommend` 查看 compact 或轮换建议；交接用 `/runtime rotate`，排除项目记忆用 `/runtime new clean`，之后显式 `/runtime inherit` 恢复。
- 快照只在项目上下文初始化、成功 compact 或显式角色/上下文切换时建立。普通输入、工具续跑、实时视图刷新和 Session 恢复均不重写快照。`amend_project_state`、实验记录、任务完成和路线变化继续更新持久记录；会话通过用户消息、工具结果和 mailbox 接收新信息，必要时主动检索当前记录。修改 `RESEARCH.md` 也不会自动改写前缀，急需生效的变化请直接说明或读取文件。
- 不再自动注入或移动请求尾部 Delta。Runtime 消息在产生时就写成简洁、明确、可溯源的决策卡，包含 message/job/request ID、状态、关键依据、所需动作和详细结果入口。消费回执只停止重投，已经进入模型上下文的消息保持不变，直到显式 compact。后续卡片记录 ASK 的解决或替代状态，以及 `outcome_unknown` 对应 Action 的结算依据。Research Pi 不再对普通工具结果做字符截断或 head/tail 摘录；工具默认只返回当前决定需要的信息，详细 subagent 结果用 `resultSection` 按类别读取，原始日志保存在文件、Runtime 或工具详情中。超量 `host_capability` 输出整项不进入模型，只返回规模、原因和详情引用；进程捕获上限触发时也不把部分前缀或尾部当作证据。消息和用户反馈采用接近 ASD-STE100 / ISO 24495-1:2023 的简明技术语言，但不宣称正式认证。实时视图仍显示 `current/unconfirmed/stale/transitioning/missing` freshness；旧 claim 和 next experiment 必须结合更新后的证据判断。
- `RESEARCH.md` 是独立于 compact 的用户权威锚点。Research Pi 只自动读取项目根目录中的普通文件，不跟随符号链接；完整文件不超过 3600 个字符时才注入。过长文件会整体拒绝注入并提示缩短，不会只取前半段。适合写项目问题、最终目标、总体路线、non-goals、术语和长期判断原则，不适合写最新实验、临时结论或 TODO。文件变化会随下一次真正的用户请求生成新的 Brief receipt，并过滤旧 Anchor 版本；compact 不会修改此文件。

推荐模板：

```md
# Project North Star

## Problem and final goal
项目最终希望建立或验证什么？成功的最低标准是什么？

## Overall approach
总体研究思路和阶段关系，不写当前 run 细节。

## Non-goals and decision principles
明确不做什么，以及用户最在意的证据边界、风险和收敛标准。
```

### “清空 ProjectView”是什么意思

ProjectView 是由 Anchor、Project State、实验账本和 Runtime 派生出来的，不是一份应该整体删除的数据库，因此没有全局 `/runtime clear`：

- 想做不受项目记忆影响的独立试验：`/runtime new clean [reason]`；Project 数据保留，之后可 `/runtime inherit`。
- 只想让 Analysis Session 暂停查看项目上下文：`/runtime context off`，恢复时用 `on`。
- 想移除顶层锚点：删除 `RESEARCH.md`；下一轮不再注入 Anchor，但 compact 形成的 Brief 仍保留。
- 想纠正项目状态：局部用 `amend_project_state`，换方向用 `record_research_transition`，阶段重写用 `/compact`。

真正删除 Runtime、实验记录和 Session 历史属于数据清理，不与“清空模型上下文”混为一个命令。
- 长委派结束、重大实验结果、冲突证据、阶段交接或需要恢复上下文时，Leader 会按需加载 `research-briefing`，说明“做了什么—看到什么—是否有效—意味着什么—下一步为何如此”。如果你已经理解当前阶段并继续追问，它不会机械重复整段背景。

方向实质变化时可以直接告诉 Pi：

```text
旧离散契约路线保留为 contract-bound 负结果，但不再是当前默认路线。当前转向参数化连续契约；请记录 research transition，依据是用户决策、对应实验和框架文档，下一决策是 family3 后冻结正式 test 判定线。
```

Transition 会立即影响后续 Session 的 ProjectView，不必等待 `/compact`。下一次 compact 基于 Project revision 形成新的 active state；旧 Session 随后提交的陈旧 compact 不会覆盖它。

从终端恢复最近会话：

```bash
./run-pi.sh -c
```

浏览选择历史会话：

```bash
./run-pi.sh -r
```

## 5. 常用界面操作

输入 `/` 会打开 slash command 补全。原生 `/login`、`/model`、`/scoped-models` 和 `/settings` 保持可用。Harness 设置统一从 `/config` 的多级菜单进入；`/models` 是模型分工的快捷入口，修改后继续留在菜单，`Esc` 返回上一级。

`/watch` 选择 subagent 后可切换当前终端或新开终端；也可在另一个 shell 执行 `pi watch --workspace /path/to/project`。监看界面顶部标注 backend、角色、模型和思考强度，直接输入即以 User 身份发消息；`Tab` 切换 agent、`PgUp/PgDn` 翻阅、空输入时 `Esc` 返回。它只观察已有 Actor，不会新开模型或接管 Leader。`/subagents`、`/message` 和 `/steer` 快捷入口仍保留。下面的按键表描述 Leader 主界面，不是监看视图。

| 按键 | 作用 |
|---|---|
| `Escape` | 中止当前生成或工具执行 |
| 连按两次 `Escape` | 打开会话树 |
| `Shift+Enter` | 输入多行文本 |
| `Shift+Tab` | 切换 thinking level |
| `Ctrl+L` | 打开模型选择器 |
| `Ctrl+O` | 展开或折叠工具输出 |
| `Ctrl+T` | 展开或折叠 thinking 内容 |
| `Ctrl+X` | 复制上一条模型回复 |
| `/hotkeys` | 查看完整快捷键 |

注意：单次 `Ctrl+C` 是清空编辑器；连续两次才退出。中止运行应使用 `Escape`。`Ctrl+L` 与 `/model` 的已知 profile 选择会持久保存；Shift+Tab 修改的 thinking 也会写回当前 profile。

### 按项目配置 subagent

Web 的 **Model settings** 默认选中 **This project**。选择角色、后端、模型和思考强度后点 **Save**，可以接着配置下一个角色。同一 Research Pi 安装下，同一 Git 仓库的关联 worktree 共享配置，独立 clone 通常分开。切到 **Global defaults** 可修改全局默认值。点 **Use global** 让当前项目的这个角色重新跟随全局。

```text
/models show
/models executor thinking high
/models global executor thinking high
/models executor reset
```

新任务优先使用单次派发参数，其次是项目中该角色的完整设置，最后是全局默认值。修改 executor 不会固定其他角色。已运行的任务和续跑保留原设置。模型或思考强度的 `inherit` 按后端规则继承，恢复整个角色的全局默认值用 `reset`。上下文窗口和压缩阈值仍按模型在各项目间共享，请从 Leader 或 **Global defaults** 编辑。

## 6. 一次性任务和自动化入口

不进入交互界面，执行一次任务后退出：

```bash
./run-pi.sh --approve -p "阅读 README.md，概括项目目标和当前未验证边界"
```

不保存会话的一次性探针：

```bash
./run-pi.sh config show
```

供脚本解析的 JSON event stream：

```bash
./run-pi.sh --approve --no-session --mode json -p "检查当前配置"
```

`--approve` 在非交互运行中明确允许加载当前项目的 `.pi` 资源；交互模式保存过 trust 决定后通常不需要它。

需要诊断模型实际请求、reasoning 回放、工具调用和延迟时，显式启用本地 trace：

```bash
./run-pi-traced.sh
```

真实仓库同样支持 `--workspace`。源码开发模式的 trace 写入 harness 的 `.pi/agent/traces/`，稳定包写入用户状态目录的 `agent/traces/`；输入 `/trace` 可生成并打开 HTML。trace 保存完整 prompt、工具参数和输出，不要在包含未脱敏秘密的任务中随意启用或分享。

## 7. 三个可直接使用的示例

### 阅读一个陌生科研项目

```text
先只读探索这个项目。概括研究问题、数据流、模型、训练入口和评价指标。
指出当前实现隐含的关键假设，以及最值得先验证的三个不确定点。不要修改代码。
```

### 诊断实验结果异常

```text
这次运行的指标比 baseline 低 8%。请区分环境/配置问题、实现错误、实验无效和研究假设被反证这四类解释。
先检查 run identity 和最低有效性条件，再选择一个最能区分解释的低成本实验。
```

### 探索替代方向

```text
当前方案已经连续两次只修补同一症状。请停止局部打补丁，回到问题定义。
提出至少一个跳出现有抽象的替代方向，并设计能快速比较当前路线和替代路线的实验。
```

## 8. 当前边界

- API key 放在 `pi paths` 的 `credentialsPath` 或 Pi 原生登录存储中；安装版默认使用 `~/.config/research-pi/credentials.env`，源码版使用 Research Pi 仓库根目录的 `.env`。不要粘贴进 prompt、日志或实验文档；
- DeepSeek Web Search 会额外产生模型和搜索相关 token 开销；简单检索也应保持有界；
- 在原生 Windows 以外的平台，`pi` 和 `pi restart` 默认开启 full access：Leader 和新建的执行型 subagent 使用宿主用户权限，状态栏显示 `🔓 full access`；Analysis/advisor 仍只读，full access 不会自动授予 root 权限。旧常驻 Host 需要 `pi restart` 才能应用新默认值；
- 使用 `--no-full-access` 或 shell 环境变量 `RESEARCH_PI_FULL_ACCESS=0` 可恢复项目沙箱。Pi 的模型 shell 受 OS 级 sandbox runtime 约束，Codex executor 使用 project-only permission profile：项目可写、Git commit 可用、公网开放，项目外用户文件和 Unix sockets 不可用；Pi shell 的通用系统 temp 写入被关闭，仅保留 Apple Git 所需的窄 `xcrun_db` 系统缓存例外；Codex CLI 0.146 仍自带系统 temp 兼容路径，Harness 已将 `TMPDIR` 指向项目内并禁止主动越界，但这一处目前是纵深防御，不与 Pi shell 等强；
- 项目沙箱中的 `.git/hooks` 是项目内唯一默认只读的 Git 子路径，防止实验任务植入后续持久执行；`.git/config`、objects、index 和 refs 可写；
- 项目沙箱中的任意 `uv`、Python 和 shell 命令由 sandbox 约束效果，而不是由命令字符串白名单约束；需要宿主 SSH/config/agent 的入口通过一次/session/project 三档 host capability 授权；
- 项目持久 `trust-ssh` 绑定精确 target，`trust-command` 绑定界面显示的 argv 前缀；代码字符串默认绑定完整 argv。它们可被 Pi 与 Codex executor 自动复用，也可用 `/boundary revoke` 撤销；
- `!` / `!!` 与人工批准的直接文件工具仍是最终越界通道，但 broker 能表达的操作应由 agent 申请授权后继续执行，不应常态化退回用户手动运行；
- memory SQLite 是派生缓存，不进入 Git；它会脱敏常见凭证形式，但原始 session、实验账本和不常见秘密格式仍是敏感数据；
- Research Pi 在约 272K 总上下文时标记 compact，384K 作为硬触发线；当前 agent run settled 后再执行，避免压缩 abort 尚未完成的工具链；原始 recent tail 按当前分支第 1/2/3 次 compact 取约 24K/32K/40K，结构化状态目标 8K，compact 后通常约 32K/40K/48K；
- 当前适合科研探索；极限上下文、长期多分支召回和 Codex 无人值守远程执行仍需在真实任务中继续验证；
- 先让真实任务暴露摩擦，再加入 extension 或工作流，不预先安装全家桶。
