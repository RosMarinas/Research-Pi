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
