# Research Pi 仅浏览器工作流验收

验收时启动独立的 Native Host 和 Web Hub，使用临时项目和新的浏览器上下文。用户从打开项目到检查产物的全过程只操作浏览器。Host 可以使用 Core 的 InteractiveMode；测试记录有没有实际连接终端客户端。每一项分别记录输入、Core 或 Runtime 的状态、浏览器可见结果、失败或取消后的恢复。命令出现在菜单中只算发现入口。

## 可重复盘点

运行 `node scripts/audit-web-surface.mjs` 查看安装版本的 Core 内置命令及 Web 路由分类。加 `--json` 可获取每个默认键位、Core 扩展 UI 方法、仓库中的工具与字面命令注册，以及选定 UI 调用的位置。更新 Core 后，新增且未经分类的内置命令会使扫描返回非零。注册位置可能属于不同执行角色或 vendored 插件。具体工作树实际加载的扩展、模板、skills 和名称冲突后的调用名，以该 Host 的 `commands` 返回为准。

## Leader 与 subagent 窗格验收清单

使用同一仓库的两个临时 worktree、独立 Host 和一个 Web Hub。在 A 中打开 Leader 和两个正在执行的 Actor。B 使用自己的会话和消息。浏览器用 Chromium，原生 Pi 子进程用可控模型。下表中的“协议”指真实适配器连接受控的外部进程；生产账号、外部模型输出和 Safari 不在本轮覆盖范围内。

| 交互 | 验收动作和通过条件 | 本轮证据 |
| --- | --- | --- |
| 命令与历史 | 在 Actor 中输入 `/tree`，用搜索定位自己的消息，引用后回到原输入框。`/copy` 复制该窗格的回复。空输入双 Esc 打开历史，运行时单 Esc 优先停止。 | 浏览器操作；扫描脚本另行列出安装版本可用的共享命令。 |
| 引用与草稿 | 引用两条消息，各写一条评价，保留未发送正文。切到 B 再返回 A，检查正文和两条评价逐项一致。 | 浏览器往返两个 worktree。 |
| 排队与纠偏 | 执行中连续发送两条相同的 Queue，再发一条 Steer。检查队列数量、目标 Actor、三个回执及另一窗格的队列。结束原执行后重新投递同一回执，确认只处理一次。 | 浏览器与 Runtime 账本；Pi 和 Codex 可选择 Queue/Steer，Antigravity 按后端能力等待下一轮。 |
| 执行、停止与状态 | 在两个 Actor 分屏分别用 ■ 和 Esc。核对侧栏状态、另一个 Actor 和 Leader；过期的 Action ID 应被拒绝。 | 浏览器、真实 Pi 子进程、Codex 与 Antigravity 协议测试。 |
| 模型、thinking、用量 | Actor 中输入 `/model`，检查选中的角色；打开上下文环及 `/usage`。`/session` 在 Actor 中显示该 Actor 用量。新建任务的角色默认值与当前执行所用模型分别显示。 | 浏览器核对 Pi 角色和 ring；Codex 协议测试分别注入当前线程与外部线程的用量，检查归属。 |
| 图片与文件输入 | 通过 Actor 输入框上传 PNG 和普通文件，随 `/ask` 提交。检查收件回执和子会话中的原生图片块，再按图片引用读取并核对字节。 | 原生 Pi 浏览器至子会话端到端；Codex 测试核对 turn/start、turn/steer 的图片输入。Antigravity 使用工作树文件路径。 |
| 渲染、预览与产物 | 从 Actor 打开工作树文件树，点击 Markdown 文件预览；查看自己的会话产物，检查图片和文件归属以及跨工作树拒绝。 | 浏览器和产物接口；原生 Pi 可检索保存的会话文件。其他后端的产物抽屉收集当前对话中已呈现的链接。 |
| 工具、消息与错误 | 区分自己的右侧气泡、定向通信、工具活动和失败回合。Leader 的增量、工具和提示按会话路由。 | 消息投影、工具合并和渲染测试；Actor 读取自己的执行快照。 |
| 审批、重连与分屏 | 只留下 Actor 窗格，从 Review in Leader 返回审批；多窗同时批准只结算一次。断网、刷新、Hub 重启和跨树返回后核对队列、等待状态及布局。 | 真实 Hub、两个 Host 和浏览器；权限审批通过后同一子进程继续原轮次。 |
| 工作树级入口 | 各对话窗格可打开当前工作树的 Runtime；Leader 归属条只出现在主对话中。分隔线、关闭、草稿、文件树和预览共用窗格控件。 | 浏览器验证 Runtime 入口、拆分和恢复；本轮未重新压测拖动性能。 |

**会话所有权。** 历史浏览、引用和复用是窗格操作。当前树的 rewind、fork、clone、resume、import 需要操作持有该 Core Session 的 Host。Actor 展示 Runtime 公开对话历史，不会把这些写操作转发到 Leader。审批也由原请求的持有者结算。后端没有报告上下文窗口时，`/usage` 仍可打开，用量环不会用 Leader 的数字代填。

## 工作流矩阵

| 工作流 | 当前可走的路径 | 必须补的验收或实现 |
|---|---|---|
| 安装、信任与登录 | Hub 有本机打开项目、启动 Host、停止和重启入口 | 从干净配置打开需信任的项目；OAuth 跳转、返回、取消；失效凭据重登。全部使用隔离的凭据目录。 |
| 项目、工作树、会话 | 切工作树、自由分屏、草稿、历史树、new、resume、fork、clone、import、export | 验证旧 Host 与新 Hub 的版本组合、分支切换时另一窗格的未发输入；验证 import/export 的完整工作流。 |
| 写入与输入 | 引用、附件、图片、Markdown、模型与 thinking、按角色配置 | 多行粘贴、IME、空输入、只附文件、路径补全、模板/skill 实参；窄分屏与键盘独立操作。 |
| 正在执行的回合 | Core started/queued/handled 回执、steer/follow-up 队列、停止当前回复、压缩与重试状态 | 对照 Ctrl+C、Esc、队列提取和自定义键位；执行中换窗格；区分同一 Host、同一会话内有界回执缓存的重试，以及 Host 已重启、执行结果未知的情况。 |
| 模型、配置、用量 | 模型设置与角色面板、scoped-models、reload；/session 显示用量、缓存与成本；/name | scoped-models、持久默认值、热重载和模型目录刷新；与 TUI 按模型统计和 cache 细项对照。 |
| 扩展与审批 | 运行时目录中的扩展命令、skills、模板；select、confirm、input、editor | 按交互形式测试，不仅按命令名。含倒计时、否决、取消、两窗争答、子代理权限转交、Web 断开后重新看到同一请求。自定义组件逐一找业务等价操作。 |
| 多 Agent 与 Runtime | 工作树 Runtime、活跃/等待计数、Actor 会话和 /watch | 验证谁在等谁；Actor 复用、休眠、退休、跨工作树同名、消息回执、Leader 移交。等待 Leader 与等待用户必须使用真实收件人区分。 |
| 研究工作 | 实验演进、证据卡片、分析交接、结果、文件树与预览 | 从问题→实验→交接→接收 result→打开证据走完；checkpoint、fork/rewind、adopt 和 archive 分别验证操作范围与拒绝条件。 |
| 日志、异常、恢复 | 工具活动折叠、模型故障显示、断线回连、状态快照 | provider 超时、工具失败、Host 崩溃和 Hub 重启分别注入；确认队列、正文、待审批项和草稿的归属。 |
| 工作区管理与长稳 | 自由布局、持久化、按需读取、工具日志合并 | 1/4/8 窗格循环打开关闭和切换工作树，记录浏览器 heap、Host RSS、空闲 CPU、订阅数及落盘字节。与同数据的单窗基线比较。 |
| 对外和桌面操作 | 文件预览、Finder/编辑器入口 | 登录、外部编辑、分享和问题上报分别验收。测试分享时使用可观测的替身服务，确保取消时没有发布。 |

## 优先消除的阻塞

1. **正在工作时只能回终端的交互。** 优先覆盖自定义组件、子代理转交的请求、首次登录/信任。UI 必须能知道谁提出、向谁回答、是否已解决。仓库里的例子包括 Runtime board、side 记录详情和配置选择器。
2. **会话生命周期。** 对文件导入导出、reload、队列恢复和重复请求做跨重连验证；由持有该会话的 Host 执行。区分换分支、复制会话、恢复工作树研究状态三种操作。
3. **可发现性与可替代性。** 为快捷键盘点结果逐项指定浏览器入口、本机浏览器冲突时的替代键、或仅属于物理终端的动作。quit 对应离开页面，停止常驻 Host 是另一项显式动作。
4. **发布验收。** 每次版本变化跑能力盘点和确定性流程；定期在 Chromium、Safari/WebKit、多窗、长历史与少量真实 provider 上重复。每个覆盖项标注它通过的层级：静态盘点、Core、bridge、真实浏览器、真实 provider。

## 本地回归入口

- `node --test tests/web-core-parity.test.mjs`：真实 Native Host、Web 扩展与 Unix socket，通过可控模型稳定制造运行中状态，验证普通审批、多行编辑、同文消息排队、真实回执和清空。
- `node tests/web-only-browser.mjs`：真实浏览器、独立 Hub 和 Native Host，检查无终端客户端时发送、排队、刷新和继续处理，重复 HTTP 投递、clone 完整副本、fork 的编辑回填与恢复原会话、工作树计数和 /watch 定向打开待答 Actor。需要可用的 Playwright，可用 `PLAYWRIGHT_MODULE` 指向本机包入口、`BROWSER_CHANNEL` 选择 Chromium 渠道。
- `node tests/web-recovery-browser.mjs`（本地验收脚本，Playwright 环境同上）：在同一仓库的两个工作树各启动独立 Host，建立三窗格。验证同文排队与顺序、跨树审批隔离、只留子代理时返回 Leader 审批，以及浏览器离线、整页刷新、Hub 重启后的状态恢复。子代理的待答提问在后续 81 条通信后仍可见。两个窗格同时确认只结算一次；真实 Pi advisor 的权限请求获批后在原会话原轮次继续。模型响应由本地 fixture 控制，两个 Host 全程运行，无 TUI 客户端。
- `node tests/web-pane-parity-local.mjs`（本地验收脚本，Playwright 环境同上）：执行 Actor 命令、队列、引用、草稿、模型、上下文、文件及原生图像回归。
- `node --test web/*.test.mjs`：当前 Web 服务、文件权限、渲染、桥接、Runtime 投影和工作树文件。
- `node --test tests/web-security.test.mjs`：用临时状态目录和随机端口启动当前 Web Hub，验证本机登录、跨来源拒绝和静态资源；Tailnet 身份检查使用本地测试数据。

## 本轮验收边界

Pi Core 1.4.0 的 24 个内置入口已有浏览器路径或离开页面的等价操作。`/settings` 覆盖模型与 thinking 默认值、队列、重试、压缩、传输、缓存、图片、历史和分享；物理终端的显示选项仍由 TUI 管理。`/session` 可查看模型用量、缓存命中、成本和会话文件。当前 Host 的 new、resume、compact 直接调用 Core；旧 Host 的 resume 仍走兼容路径。

隔离验收使用真实浏览器、Web Hub 和 Host。凭据保存/删除使用测试 provider，分享发布使用本地 gh 替身，问题报告实际导出 ZIP。第三方 OAuth、Radius/Gist 对外发布、真实问题报告上传仍需有意选择测试账号和目的地另行验证。

## 浏览器操作细节

- `/export` 下载当前分支的 HTML 或 JSONL。`/export review.jsonl` 可指定下载名。HTML 适合阅读，JSONL 可用于再次导入。
- `/import` 从浏览器选文件，或用 `/import "notes/session.jsonl"` 选择当前工作树内的文件。确认后，新副本使用当前工作树和新会话 ID。原会话可通过 `/resume` 打开。单次导入上限 64 MiB。
- `/scoped-models` 的 Apply 更新本次会话的范围，Save default 同时保存默认范围。模型面板的 Hide 管理浏览器显示偏好。历史过滤器适用于两类窗格；若双 Esc 配置为 fork，Actor 使用只读历史浏览。
- `/login [provider]` 支持密钥输入、设备码、授权链接和 provider 回调提示。`/logout` 展示可移除的已保存凭据。凭据通过短期操作直接交给 Core。
- `/share` 先展示目的地和将要分享的内容。`/bug` 可选择附件、摘要和交付方式；ZIP 写入 Host 的当前目录。真实账号登录、实际对外发布和真实模型摘要需要单独验收。
- `/reload` 重载当前 Host 的 Core 资源。`/changelog` 读取本机安装版本的发行说明。`/hotkeys` 分别列出浏览器快捷键和当前 Pi 终端绑定。
