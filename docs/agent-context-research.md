# Agent 工具历史与上下文管理：快速资料核查

研究日期：2026-09-06

## 结论先行

Harness 通常把 `assistant.tool_call` 与对应的 `tool_result` 追加到下一次请求，是因为模型本身不执行工具，必须看到“动作—观察”才能决定下一步；如果保留这些 tool-call 消息，活动链中的对应结果必须满足协议配对。这不是“所有旧工具输出永远必须原样重放”的要求：若以一个连贯的 state/summary 重新开始，也可以不带旧的原始轨迹。

如果 API 是无状态的，客户端需要发送完整的**逻辑状态**，或者发送能让服务端恢复该状态的引用。DeepSeek [Responses API 文档](https://api-docs.deepseek.com/guides/responses_api/) 当前明确不支持 `previous_response_id`、`conversation` 和 `store`，所以 OpenAI 兼容的 harness 往往只能在请求中重建 `messages`。这解释了为什么会“全量打包”，但不证明全量原文是唯一方案。

工具结果会膨胀上下文，而且可能降低注意力质量。缓存只能复用重复前缀的预填充/KV 计算或降低相应输入成本；它不删除上下文中的 token，也不替模型筛除噪声。因而应把三件事分开：

1. **可恢复记录**：完整 transcript、命令、结果、工件和 provenance，持久保存；
2. **活动上下文**：当前决策所需的短状态、最近工具交互和必要证据；
3. **按需检索**：模型需要旧细节时，再用 ID/关键词/语义查询取回原文。

要区分三种收益：服务端 conversation ID/previous-response 引用主要可能减少网络传输；masking、摘要和检索才会减少模型实际可见 token；prompt/KV cache 主要减少重复前缀的预填充成本。三者互不自动等价，尤其“缓存命中”不代表上下文窗口变小。

## 已有证据与替代路线

| 路线 | 模型当前看到什么 | 主要节省 | 代价/边界 | 是否需要训练 |
|---|---|---|---|---|
| 原始 replay | 全部动作与观察 | 无 | 最忠实，但 token、prefill 和噪声随轮数增长 | 否 |
| Observation masking | 保留最近观察；较旧结果替换为短占位符；动作/推理可保留 | 直接减少模型可见 token | 会改写旧消息，编辑点之后的缓存前缀可能失效；旧细节需要可检索回源；窗口大小需按任务验证 | 否 |
| 结构化 state + retrieval | 固定的 goal/state/frontier/decisions，加最新证据；旧结果留在事件库 | 活动 prompt 有固定预算 | 状态抽取或索引错误会丢信息；检索可能漏召回 | 否（可先规则化） |
| 程序化工具调用/worker | 模型看到最终过滤结果；中间工具结果留在执行器 | 去掉多次模型 round-trip 和中间结果 | 适合批量、循环、聚合；需要安全执行环境和可表达的脚本接口 | 否，但需模型支持该调用模式 |
| compaction / ReSum | 一段历史被摘要后的 restartable state | 将长期轨迹压成有限状态 | 摘要有损，且摘要调用本身耗时/耗 token；ReSum-GRPO 还训练了模型 | 基础摘要否；稳定使用通常需适配/训练 |
| virtual memory（MemGPT/Letta 类） | 小型 core memory + 最近对话；archive 按需取回 | 跨 session 记忆不占满活动上下文 | 需要显式记忆写入、索引和召回策略；不是自动保真 | 主要可由 harness 实现 |

### 1. 最小且值得先做：在 episode/compact 边界 mask 旧 observation

JetBrains/TUM 的 *The Complexity Trap* 在 SWE-agent + SWE-bench Verified 的五种模型配置中比较 raw、LLM summary 和 observation masking。论文报告环境 observation 约占平均 SWE-agent turn 的 84%；其 masking 策略在该设置下相对 raw agent 将实例成本大幅降低（多数配置超过 50%），solve rate 与摘要策略相当，有时略高。作者还观察到摘要可能掩盖失败轨迹，使 agent 继续无效循环；摘要调用也限制了缓存复用。

这不是对所有任务的普适保证：实验主要是软件工程，窗口大小和工具分布会影响结论。还要注意，masking 不是“追加一条消息”，而是重写旧消息；在 DeepSeek 一类前缀缓存中，编辑点之后的 prefix 可能因此失效。故不应在每个普通请求中滚动重写并同时承诺前缀稳定。更稳妥的两种策略是：

- 在明确的 episode/compact 边界一次性 masking，并把新状态作为新的缓存 epoch；
- 若必须使用较短的滚动窗口，则把失去旧 prefix 命中视为已接受的代价，并以实际成本/延迟/成功率评测窗口大小。

它给 Pi 的启发仍然是把旧的大型 stdout/搜索结果变为“已隐藏、字节数、artifact/session ID、可检索入口”，但不能只 mask observation：本地 session 中 reasoning、角色/控制指令和工具调用本身也可能占很大比例。需要保留角色和决策语义时，应采用角色保持的 episode summary 或 finished-episode consolidation；只有对已确认不再需要的环境输出，mask 才是语义损失相对可控的第一步。不要先为每个工具增加 LLM 摘要调用。

来源：[论文（arXiv:2508.21433）](https://arxiv.org/abs/2508.21433)，[作者发布的复现实验仓库](https://github.com/JetBrains-Research/the-complexity-trap)。

### 2. 把连续 transcript 改成“状态 + 事件库”

MemGPT 将上下文管理类比操作系统的分层内存：小而快的上下文作为 working/core memory，较大的历史放到慢速外部 memory，需要时搬入。论文在超出基础窗口的文档分析和多 session 对话上评估了这一设计。Letta 的公开实现继续采用 core memory、recall/conversation history 和 archival memory 的分层概念；关键不是把 archive 自动塞回 prompt，而是通过显式搜索/读取按需召回。

对研究型 harness，建议让 `Project State` 只保存当前可执行状态（目标、决策、假设、frontier、失败门槛、最新工件指针），让全量工具事件只进入 append-only ledger。模型需要旧日志时调用 `session_search`/`experiment_search`，返回小段带 ID 和位置的证据；这样既保留跨 session 可恢复性，又不把全局实验记录全部常驻上下文。

来源：[MemGPT 论文（arXiv:2310.08560）](https://arxiv.org/abs/2310.08560)，[Letta memory architecture（官方仓库文档）](https://github.com/letta-ai/skills/blob/main/letta/letta-api-client/memory-architecture.md)。后者是产品实现文档，不等同于独立实验结论。

### 3. 多工具链路：让 worker 在模型外部聚合

Anthropic 的 programmatic tool calling 让模型写一段代码，由 code-execution worker 在沙箱中调用多个工具、过滤/聚合结果；中间 `tool_result` 不加载进模型上下文，只有最终输出返回。其官方文档在 BrowseComp/DeepSearchQA 上报告叠加该机制平均少 24% input tokens、性能提升约 11%，但这是 Anthropic 的特定工具/模型/benchmark 结果；单个顺序调用未必受益。

这类方案最适合“搜索 N 个页面、逐项查数据库、批量跑检查再汇总”。对于需要模型在每一步观察后决定下一步的交互式 shell 调试，仍需把关键观察返回；可以把中间步骤留在 worker，最终只返回失败样本、统计量和 artifact 引用。

来源：[Anthropic programmatic tool calling](https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling)，[Anthropic tool-context management](https://platform.claude.com/docs/en/agents-and-tools/tool-use/manage-tool-context)。

### 4. 摘要、折叠是有损状态转换，不应与缓存混为一谈

ReSum 周期性调用 summary tool，把增长的交互历史变成紧凑 reasoning state 后继续探索；论文报告 ReSum 相对 ReAct 平均绝对提升 4.5%，经过 ReSum-GRPO 训练后最高额外提升 8.2%，但其训练/推理设置是 web search agent，且摘要会引入额外计算。AgentFold 进一步让经过监督微调的 agent 主动选择 granular folding 或 deep consolidation；论文展示其 AgentFold-30B-A3B 在 100 turns 后约 7k tokens 的上下文，但这不是对现有通用模型的 harness-only 插件。

因此 Pi 的优先级应是：规则化 state/ledger + episode/compact 边界的 observation masking + 按需检索；对占比很高的 reasoning/role 历史，再加入角色保持的 finished-episode summary。只有当评测显示“模型必须理解长链路的语义关系”时，才考虑更复杂的摘要或训练 folding policy。摘要/折叠/masking 发生时都是**内容边界变化**，会破坏之后的原始前缀连续性；应作为明确的 compact epoch，而不是每次工具返回都重写前缀。

来源：[ReSum（arXiv:2509.13313）](https://arxiv.org/abs/2509.13313)，[AgentFold（arXiv:2510.24699）](https://arxiv.org/abs/2510.24699)。

## 与前缀缓存的关系

DeepSeek 文档明确说明：后续请求只有在完整复用已持久化的 cache prefix unit 时才命中；输入 `A+B` 后改成 `A+C`，`A+B` 不能作为完整前缀复用，但系统可能把共同前缀 `A` 单独持久化。多轮对话中，稳定的 system + 历史前缀可被复用；每次在前部插入动态 Delta、重新排序旧消息或重写历史，会让修改点之后的 token 失去原有前缀连续性。

所以推荐的“前缀友好”布局是：

```text
稳定 system / tool schema
稳定 project brief（仅在 session start 或 compact epoch 更新）
当前 session 的不可变历史尾部（tool call ↔ result，按协议成对追加）
本轮 user request / 最新 observation / 输出空间
```

不要把“命中缓存”理解为“上下文没有膨胀”：DeepSeek 的命中字段只表示输入中多少 token 从缓存读取；上下文窗口仍由 system、消息、工具定义和新输出共同决定。Anthropic 也明确区分 prompt caching（降低重复输入成本）与 context editing/compaction（清理或替换旧结果）。

来源：[DeepSeek Context Caching](https://api-docs.deepseek.com/guides/kv_cache/)，[Anthropic Context Editing](https://platform.claude.com/docs/en/build-with-claude/context-editing)，[Anthropic Compaction](https://platform.claude.com/docs/en/build-with-claude/compaction)。

## 对 Pi 的可检验设计建议

1. **协议层**：活动尾部保留完整、严格配对的 tool call/result；旧消息若继续保留则满足配对，若被 episode state 替换则整体重启为连贯状态，不把原始轨迹和新摘要混成半截协议链。
2. **状态层**：固定 project brief；compact 时原子地产生新的 state snapshot，并记录 `epoch`、来源事件区间和 artifact IDs。
3. **检索层**：提供 exact `session_search` 和按项目/全局实验范围的结构化检索；返回有限证据片段，不直接把整个 ledger 注入上下文。
4. **执行层**：对批量工具链引入 worker-side filtering/aggregation；对交互调试保留最新少量观测和错误上下文。
5. **缓存层**：只在 session start/compact/model-role switch 允许前缀边界变化；普通工具追加只能发生在尾部。若采用滚动 masking，则明确记录该策略会牺牲编辑点之后的 prefix hit。

最小验证应同时记录每轮：`wire_input_tokens`、工具结果 token、brief/state token、用户/assistant token、masked token、cache hit/miss token、是否发生 compact，以及任务成功/恢复/检索正确性。只有这样才能区分“少发了网络字节”“少了模型可见 token”“命中了 KV 前缀”三种不同收益。
