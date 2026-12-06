# Research Pi 手机网页访问

手机和桌面共用 Web Hub。先在已登录 Tailscale 的电脑上启动目标项目，再开启共享网页的远程访问：

```sh
pi runtime start --workspace "/path/to/project-a"
pi web restart --tailscale
pi web status
```

从同一 tailnet 的手机打开状态输出中的私有链接，保留 `#token=…`。再启动另一个工作树时，使用同一网页的项目侧栏切换。源码版将 `pi` 替换为同一份仓库的 `run-pi.sh`。

- 网页更新后执行 `pi web restart`，再刷新浏览器。切回本机访问用 `pi web restart --local`。
- 只重启项目 A 用 `pi restart --workspace "/path/to/project-a" --background --no-web`。当前轮次会中断，启动器会尝试恢复原 Session。
- `pi web stop` 关闭共享网页入口，项目 Host 继续工作。`pi stop --workspace "/path/to/project-a"` 停止指定的 Host。

端口、登录自启、令牌和远程访问选项见 [Web Hub 说明](../web/README.md)。

## 历史验证记录（旧版项目 Gateway，2026-10-03）

- macOS 本地运行，锁定 Pi Core 1.0.0；syntax checks、255 个 Node tests 和 npm package manifest 检查通过。
- 常驻模式使用真实 Pi Core 与离线 provider 验证：网页发送后收到回复，电脑重新连接能看到同一段历史；Ctrl+] 断开后进程与 Session ID 保持不变，再次启动复用同一进程。另有测试覆盖端口避让、自动开启与 RPC/print 隔离，以及显式停止后的清理。
- WebKit 手机模式：普通对话、中文输入、图片上传与历史显示、模型/思考强度修改、连续 confirm/select/input、完整 Runtime TUI、终端缩放、/reload 与 /new 已验证。离开网页后 Pi 保持运行，返回时恢复已配对的会话与图片历史。原生页隐藏内部 ProjectView，轮询不重建未变化的 Actor 元素。
- 离线 runner 经实际 Runtime mailbox 收到网页 User 消息，回执从 queued 更新到 delivered；不把这视为真实 Codex/Pi/Antigravity 模型质量或远程实验执行的验证。
- 当前已登录 Tailscale 网络上创建过独立前台测试端点：未配对 API 返回 401，配对后返回 200；TLS 证书校验与当前 Tailscale 用户身份校验均保留。
- 本机系统 DNS 对 MagicDNS 主机名返回 ENOTFOUND。测试只在客户端把该主机名解析到当前设备的 Tailscale IP，再保持正确 SNI/证书校验访问成功；未修改系统 DNS、tailnet 设置或登录状态。手机实际的 DNS、蜂窝网络、锁屏恢复还需在真机确认。
- Tailscale 测试进程退出后 Serve 配置恢复为空。生产 Pi 进程、认证、项目 Runtime 未接入测试。
- npm audit 仍报告继承自原基线的 3 个 high 项：sandbox-runtime / node-forge 链及 brace-expansion。新增 Web 依赖没有增加报告项。本次未盲目降级 sandbox-runtime 或更改其权限实现；这些已有依赖问题仍需单独处理。
- 一般 OAuth 登录能从完整终端入口开始，但某些供应商要求电脑浏览器或本机回调；未宣称所有供应商都能仅靠手机完成首次登录。已经登录的 Provider 继续沿用 Pi 的现有认证目录。
