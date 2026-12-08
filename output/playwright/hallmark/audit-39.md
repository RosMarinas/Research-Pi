# Research Pi 工作台 Hallmark 逐项核对

对应上次针对 web/index.html 与 web/material.css 的 app 范围报告。位置为原报告的 material.css 行号。

| 序号 | 规则 | 原行 | 对象 | 处理 |
|---:|---|---:|---|---|
| 1 | 10a | 1828 | 模型、推理强度选中标记的宽度动画 | 移除 width 过渡，位置继续用 transform。 |
| 2 | 10a | 1873 | 侧栏当前 Agent 标记的高度动画 | 移除 height 过渡，位置继续用 transform。 |
| 3 | 34 | 709 | 窄屏侧栏的视口宽度 | 采用包含块百分比，保留 48px 关闭区域。320px 视口验证宽度为 272px。 |
| 4 | 39a | 336 | 发送及应用按钮的禁用态 | 原有填充、边框和原生 disabled 已生效。文字改用 muted，指针改为 not-allowed。 |
| 5 | 48 | 67 | 工作台正文字体栈 | 集中声明为 --body-font。 |
| 6 | 48 | 351 | 全局弹窗遮罩 | 集中声明为 --dialog-scrim。 |
| 7 | 48 | 559 | 上下文环的 #000 遮罩 | 保留。在 CSS 渐变遮罩中它提供不透明区域，实际显示色由背景渐变提供。 |
| 8 | 48 | 783 | Host 菜单阴影 | 复用 --elevation；菜单边框同时改用已声明的 --line。 |
| 9 | 48 | 799 | 危险操作文字 | 采用主题 --error。 |
| 10 | 48 | 802 | 危险操作悬停背景 | 采用 --error 与 --surface 混色。 |
| 11 | 48 | 975 | 历史记录 user（浅色） | 收拢为 --history-user 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 12 | 48 | 975 | 历史记录 user（深色） | 收拢为 --history-user 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 13 | 48 | 978 | 历史记录 assistant（浅色） | 收拢为 --history-assistant 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 14 | 48 | 978 | 历史记录 assistant（深色） | 收拢为 --history-assistant 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 15 | 48 | 981 | 历史记录 tool（浅色） | 收拢为 --history-tool 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 16 | 48 | 981 | 历史记录 tool（深色） | 收拢为 --history-tool 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 17 | 48 | 984 | 历史记录 command（浅色） | 收拢为 --history-command 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 18 | 48 | 984 | 历史记录 command（深色） | 收拢为 --history-command 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 19 | 48 | 987 | 历史记录 activity（浅色） | 收拢为 --history-activity 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 20 | 48 | 987 | 历史记录 activity（深色） | 收拢为 --history-activity 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 21 | 48 | 990 | 历史记录 compaction（浅色） | 收拢为 --history-compaction 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 22 | 48 | 990 | 历史记录 compaction（深色） | 收拢为 --history-compaction 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 23 | 48 | 993 | 历史记录 branch_summary（浅色） | 收拢为 --history-branch-summary 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 24 | 48 | 993 | 历史记录 branch_summary（深色） | 收拢为 --history-branch-summary 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 25 | 48 | 996 | 历史记录 thinking（浅色） | 收拢为 --history-thinking 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 26 | 48 | 996 | 历史记录 thinking（深色） | 收拢为 --history-thinking 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 27 | 48 | 999 | 历史记录 runtime（浅色） | 收拢为 --history-runtime 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 28 | 48 | 999 | 历史记录 runtime（深色） | 收拢为 --history-runtime 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 29 | 48 | 1002 | 历史记录 setting（浅色） | 收拢为 --history-setting 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 30 | 48 | 1002 | 历史记录 setting（深色） | 收拢为 --history-setting 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 31 | 48 | 1005 | 历史记录 internal（浅色） | 收拢为 --history-internal 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 32 | 48 | 1005 | 历史记录 internal（深色） | 收拢为 --history-internal 的 light-dark 色对，浏览器计算值与修改前一致。 |
| 33 | 48 | 1452 | 分屏弹窗遮罩 | 保留原透明度，集中声明为 --pane-scrim。 |
| 34 | 48 | 1772 | diff 新增行（浅色） | 保留原色，采用 --success-ink。 |
| 35 | 48 | 1772 | diff 新增行（深色） | 保留原色，采用 --success-ink。 |
| 36 | 48 | 2023 | 工具完成标记（浅色） | 与 diff 新增行共用成功语义色。 |
| 37 | 48 | 2023 | 工具完成标记（深色） | 与 diff 新增行共用成功语义色。 |
| 38 | 48 | 2633 | 回复一级、二级标题字体 | 集中声明为 --reading-heading-font，保留中文宋体回退。 |
| 39 | 56 | 2718 | 两个吸顶标题均使用 top: 0 | 保留。模型列表的供应商标题和通信目录的标题分属不同滚动容器，彼此无需错位。 |
