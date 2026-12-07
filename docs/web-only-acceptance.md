# Research Pi 仅浏览器工作流验收

验收时启动独立的 Native Host 和 Web Hub，使用临时项目和新的浏览器上下文。用户从打开项目到检查产物的全过程只操作浏览器。Host 可以使用 Core 的 InteractiveMode；测试记录有没有实际连接终端客户端。每一项分别记录输入、Core 或 Runtime 的状态、浏览器可见结果、失败或取消后的恢复。命令出现在菜单中只算发现入口。

## 可重复盘点

运行 `node scripts/audit-web-surface.mjs` 查看安装版本的 Core 内置命令及 Web 路由分类。加 `--json` 可获取每个默认键位、Core 扩展 UI 方法、仓库中的工具与字面命令注册，以及选定 UI 调用的位置。更新 Core 后，新增且未经分类的内置命令会使扫描返回非零。注册位置可能属于不同执行角色或 vendored 插件。具体工作树实际加载的扩展、模板、skills 和名称冲突后的调用名，以该 Host 的 `commands` 返回为准。

## 工作流矩阵

| 工作流 | 当前可走的路径 | 必须补的验收或实现 |
|---|---|---|
| 安装、信任与登录 | Hub 有本机打开项目、启动 Host、停止和重启入口 | 从干净配置打开需信任的项目；OAuth 跳转、返回、取消；失效凭据重登。全部使用隔离的凭据目录。 |
| 项目、工作树、会话 | 切工作树、自由分屏、草稿、历史树、new、resume、fork、clone | 验证旧 Host 与新 Hub 的版本组合、分支切换时另一窗格的未发输入；验证 import/export 的完整工作流。 |
| 写入与输入 | 引用、附件、图片、Markdown、模型与 thinking、按角色配置 | 多行粘贴、IME、空输入、只附文件、路径补全、模板/skill 实参；窄分屏与键盘独立操作。 |
| 正在执行的回合 | Core started/queued/handled 回执、steer/follow-up 队列、停止当前回复、压缩与重试状态 | 对照 Ctrl+C、Esc、队列提取和自定义键位；执行中换窗格；区分同一 Host、同一会话内有界回执缓存的重试，以及 Host 已重启、执行结果未知的情况。 |
| 模型、配置、用量 | 模型设置与角色面板；/session 可读 Core 汇总；/name | scoped-models、持久默认值、热重载和模型目录刷新；与 TUI 按模型统计和 cache 细项对照。 |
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
- `node --test web/*.test.mjs`：当前 Web 服务、文件权限、渲染、桥接、Runtime 投影和工作树文件。
- `node --test tests/web-security.test.mjs`：用临时状态目录和随机端口启动当前 Web Hub，验证本机登录、跨来源拒绝和静态资源；Tailnet 身份检查使用本地测试数据。
