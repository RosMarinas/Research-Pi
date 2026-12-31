# Leader 跨项目访问

Leader 可以从当前会话发起跨项目查阅。两端都运行新版 Web Hub 时，已经配对的 Hub 与 Spoke 可以双向查询。目标项目的 Leader 可以离线。使用本机项目不需要网络。

## 向 Leader 提问

> 查一下其他项目是否做过类似的判别实验。先列出可能相关的项目，再申请读取有价值的记录。保留失败实验和不确定结果，解释哪些条件不适用于这里，标明原始出处。

`research_portfolio_pulse` 返回项目与分支标识、节点、共享领域标签、离线节点和 Twin 线索。它不返回实验结论、工作目录或聊天正文。若项目同名，复制结果中的 `ref`。授权按节点、项目、研究分支、工作区和方向绑定。旧工作区还绑定目录身份。项目名仅用于展示和精确检索。选中目标后，离线或重新绑定不会自动切换到其他副本。

## 审批和撤销

申请显示在发起方的 Web 对话和 TUI，首个回答生效。每次申请对应一类数据或操作，另一个方向需独立批准。取消和无交互界面时的未授权请求均拒绝。已有授权可供同范围请求复用。

| 选择 | 生效范围 |
|---|---|
| Allow once | 当前一次操作 |
| Allow this session (24h) | 当前 Leader 的同一 Session，最长 24 小时 |
| Always allow this direction | 同一来源和目标以及同一权限类别，直到撤销 |
| Deny | 拒绝本次请求 |

在**发起设备**打开 Companion → Access，可查看和撤销本机签发的权限，并查看两端的访问记录及迁移结果。TUI 使用 `/project-access` 和 `/project-access revoke <id>`。撤销阻止后续请求，已经返回的资料仍会留在原会话里。

## 读取范围

`project_inspect` 需要 `project`、`reason` 和 `op`，可补充 `branch`。

| 操作 | 说明 |
|---|---|
| state | 查看 ProjectView 的状态、研究问题、当前方向和新鲜度 |
| recent_evidence | 查看实验、指标、有效性和研究转向。可用 evidenceId 精确定位 |
| memory_search / memory_read | 用 query 查找目标 Leader 对话。凭同一会话命中的 sessionId、entryId、generation 和 contentHash 验证原文 |
| sessions / session_read | sessions 属于记忆权限。读取正文需对指定 sessionId 单独授权，不能长期授权。用返回的 next 作为下一页 cursor。只返回活跃路径的用户及助手正文 |
| list_dir / search_text / read_file | 按相对路径批准。目录授权包含子路径，点号表示目标工作区。排除符号链接、嵌套仓库、Pi 内部目录和常见敏感文件 |

普通项目 Leader 的本地记忆工具保留当前分支和同项目检索。跨项目使用上述入口。正式查阅中 CodeMode 嵌套调用也要审批。`excluded` 隐藏目标，隐身期间暂停跨项目请求。未注册的工作区使用发现策略，默认 read_only。

## 咨询和反馈

- `consult_project_leader` 独立授权目标设备上的影子咨询。目标模型可以检查该分支的状态、实验和文件，最多四步，可能产生模型费用。核对引用后再采用结论。
- `propose_to_project_leader` 单独授权非抢占式邮箱投递。回复时用原发件方的 ref 和收到的消息 ID 作为 replyTo。读取不授予投递或派工权限。咨询和投递均要求目标为 full。
- `record_project_transfer` 关联已批准读取的 accessId、原始 reference、本地 localEvidenceId、迁移假设 hypothesis、适用边界 boundary 和 outcome。成功和失败需要有效的本地原始实验，未定结果用 inconclusive。相同出处和本地实验只计一次。full 项目把结论摘要及引用写为 Twin 信号，read_only 项目只在本机记录。
- Twin 在背景召回中使用已共享的笔记关联、结构特征、领域标签和既往结果提出线索。线索不授予权限。读取目标时会重新确认在线项目身份，目标设备向来源设备一次性核验请求。

## 部署边界

这是项目工具层的审批。已启用的 Full Access、用户自己的 Shell、独立的 Companion 管理界面、外部 MCP 客户端和已有的数字孪生同步策略仍有各自的权限。需要严格的进程隔离时，必须另外限制底层文件、网络和凭据访问。更新 Web Hub 不会重载常驻项目 Host 中的扩展，新启动的 Leader Host 才加载新版。

离线验证可执行 `node scripts/check-project-access.mjs` 和 `node scripts/check-project-access.mjs --paired`。测试使用临时项目、模拟咨询和独立的 Web Hub，不向真实项目发信。
