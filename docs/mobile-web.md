# Research Pi 手机网页访问

手机和桌面共用 Web Hub。先在已登录 Tailscale 的电脑上启动目标项目，再开启共享网页的远程访问：

```sh
pi runtime start --workspace "/path/to/project-a"
pi web restart --tailscale
pi web status
```

从同一 tailnet 的手机打开状态输出中的私有链接，保留 `#token=…`。再启动另一个工作树时，使用同一网页的项目侧栏切换。源码版将 `pi` 替换为同一份仓库的 `run-pi.sh`。

- 在 Leader 窗格顶部点击「打开 Analysis」，可在同一工作树分屏讨论。已有的 `pi --analysis` 会话会直接接入；首次打开时会启动一个独立的只读会话。关闭窗格后会话继续运行，再次打开即可回到原对话。
- Leader 和 Analysis 的长会话先显示最近 160 条记录，包括工具调用结果。向上滚动接近顶部时会自动加载当前分支的更早消息，也可以点 **Load earlier messages**。点 **Jump to latest** 回到最新消息，查看其他分支可用 `/tree`。
- 在会话菜单选择 **Resume session** 或输入 `/resume`。**Recent** 按最近活动排序，**Tree** 按父子关系列出可单独恢复的 Fork 和 Clone。会话内部的不同路径仍用 `/tree` 浏览。
- 可搜索当前工作树的标题、ID 或用户和助手的对话正文。**Inherited match** 表示命中来自分叉前的共同历史。手动设置的 `/name` 优先，未命名的历史会话自动从提问中提取标题，分叉优先使用新增内容。首次打开时 Web Hub 在内存中建立索引，不会修改原始会话文件或调用模型。
- 点击聊天中的 HTML 文件默认打开静态预览，支持项目内的样式和图片，不执行页面脚本。用 **View source** 查看源码，带行号的链接会在源码里定位原行。
- 在运行 Web Hub 的 Mac 上，通过本机地址或自己的 Tailscale 地址访问时，可从预览右上角的 **Open with** 菜单选择 **Reveal in Finder**。其他设备的 **Reveal in Files** 会在网页文件树展开目录并选中文件。
- 网页更新后执行 `pi web restart`，再刷新浏览器。切回本机访问用 `pi web restart --local`。
- 只重启项目 A 用 `pi restart --workspace "/path/to/project-a" --background --no-web`。当前轮次会中断，启动器会尝试恢复原 Session。
- `pi web stop` 关闭共享网页入口，项目 Host 继续工作。`pi stop --workspace "/path/to/project-a"` 停止指定的 Host。

端口、登录自启、令牌和远程访问选项见 [Web Hub 说明](../web/README.md)。
