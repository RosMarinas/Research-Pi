> From: https://chatgpt.com/c/6a7be3f0-5acc-83e8-80ec-af1212671302

# you asked

message time: 2026-08-12 12:10:36

ROS的通信机制想法是否适用于agent Harness的改进？比如Pi harness？有没有相关实验？

---

# chatgpt response

这个类比是成立的，而且我觉得**最值得借鉴的不是 ROS 的“消息格式”，而是它把复杂系统拆成节点、Topic、Service、Action、参数服务器和可观测通信图的那套运行时抽象**。我会先确认一下你说的 Pi harness 当前架构，再看有没有已经做过“事件总线/ROS-like agent runtime”这类实验。

已经找到一个很直接的证据：**Pi 本身其实已经在往“ROS-like”方向长了**。它现在的 Extension API 有生命周期事件订阅，SDK 里还有共享 `EventBus`；更直接的是，Pi 仓库里已经有人提了 **cross-session Agent Event Bus** 的 RFC，用注册、事件流、cursor、session identity 来协调多个 agent session。

所以这不是只停留在类比层面。我更倾向于把你的想法定义成：**把 coding harness 从“一个大 agent loop + 一堆 hooks”改造成一个 ROS 式的 agent runtime。**

可以，而且我认为这个方向**比简单模仿 Codex/Claude Code 的 planner-worker 模式更有潜力**。更准确地说，不是“让 Agent 用 ROS 通信”，而是：

> **把 ROS 的分布式运行时思想移植到 Agent Harness：Agent/Tool/Observer 是 Node，执行过程通过 typed Topic / Service / Action 协作，而不是所有东西都塞进一个 LLM loop。**

这并不是空想。**Pi 已经具备不少 ROS-like 原语，而 AutoGen Core 甚至已经做出了很接近 ROS Topic 的 agent runtime。**

### 1. ROS → Agent Harness 的映射其实非常自然

ROS 2 本身把通信明确区分为三类：Topic 是异步 pub/sub 数据流；Service 是短时 request/response；Action 是长期执行任务，带 goal、feedback、result 和 cancellation。([ROS Documentation](https://docs.ros.org/en/ros2_documentation/rolling/Concepts/Basic/Interfaces-Topics-Services-Actions.html?utm_source=chatgpt.com))

放到 coding/research harness 里，大概可以这样映射：

| ROS | Agent Harness |
|---|---|
| Node | coder / researcher / debugger / critic / test runner / memory 等独立 agent |
| Topic | `test/result`、`experiment/result`、`failure`、`hypothesis/new` 等事件 |
| Service | `search_symbol()`、`get_git_diff()`、`query_memory()` 这种短调用 |
| Action | `implement_feature`、`reproduce_bug`、`run_experiment` 这种长任务 |
| Action feedback | 当前假设、实验进展、阻塞原因 |
| cancel/preempt | 中止路线、切换 hypothesis |
| Parameter | Research/Dev mode、budget、权限、并发度 |
| Executor | agent scheduler / resource arbiter |
| Namespace | repo / branch / worktree / experiment |
| rosbag | 完整 agent trajectory/event log，用于 replay/debug/eval |
| QoS | 哪些消息必须持久化、哪些可以丢、哪些只保留最新值 |

这里我尤其看好 **Action**。现在 coding agent 往往把：

> “修掉这个 bug”

处理成一个巨大、模糊的 agent loop。

但它更应该像一个 ROS Action：

```text
Goal
  reproduce_and_fix(issue_123)

Feedback
  reproduced = true
  current_hypothesis = H2
  experiment = E4
  confidence = 0.63

Result
  patch = ...
  regression_tests = ...
  status = SUCCESS

Cancel / Preempt
  H2 falsified → terminate branch
```

这会比 `TODO.md + prompt + tool calls` 干净得多。

---

## 2. 更有意思的是：Pi 已经“半只脚踏进来了”

Pi 当前的 Extension API 已经是**明显的事件驱动架构**。Extension 可以订阅：

`session_start`、`agent_start`、`turn_start/end`、`message_*`、`tool_call`、`tool_execution_*` 等事件，并且可以拦截、修改甚至阻止 tool call。([GitHub](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/extensions.md?utm_source=chatgpt.com))

而且 Pi SDK 已经明确暴露了共享的：

> `pi.events` / `createEventBus()`

用于 extension 之间通信。([GitHub](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/sdk.md?utm_source=chatgpt.com))

所以 Pi 现在大概是：

```text
                    Agent Loop
                        │
      ┌─────────────────┼──────────────────┐
      ↓                 ↓                  ↓
   Extension         Extension          Extension
      ↑                 ↑                  ↑
      └──────── lifecycle event bus ───────┘
```

这已经很像：

```text
ROS Node
  ↓
Executor
  ↓
Callbacks
```

但是 Pi 当前的 event system 更主要还是**harness lifecycle hooks**，还没有把**任务本身的语义通信**提升为 first-class primitive。

例如它有：

```text
tool_execution_end
turn_end
agent_end
```

但没有原生的：

```text
/hypothesis/proposed
/hypothesis/falsified
/experiment/result
/implementation/failure
/route/change
/artifact/updated
```

我认为这一步才是真正值得做的。

---

## 3. 更直接：已经有人在 Pi 上提出了 cross-session Agent Event Bus

Pi 仓库里已经有人提出过一个非常接近你这个想法的 RFC：让不同 Pi session 注册到一个 **Agent Event Bus**，通过 session identity、event cursor 和后台 polling 完成跨 session 协调。([GitHub](https://github.com/badlogic/pi-mono/issues/2714?utm_source=chatgpt.com))

里面甚至设计了：

```text
session_start
   ↓
register(session_id)

event bus
   ↓
cursor-based events

session_shutdown
   ↓
unregister
```

所以至少“**多个 Pi Agent 不应该只能通过父 Agent 显式调用，而应该存在独立通信总线**”这个方向，已经有人在探索。

不过要注意：这是 **RFC/proposal**，不能把它当成已经经过充分 benchmark 的成熟方案。([GitHub](https://github.com/badlogic/pi-mono/issues/2714?utm_source=chatgpt.com))

---

# 4. 其实 AutoGen Core 已经做过一个非常接近 ROS Topic 的实验

这可能是我找到的**最直接 precedent**。

AutoGen Core 的 runtime 明确实现了：

```text
Agent
   │ publish
   ↓
 Topic
   ↓
Subscription
 ┌─┼─────────┐
 ↓ ↓         ↓
A1 A2        A3
```

它把 Topic 定义成：

```text
Topic = (Topic Type, Topic Source)
```

然后用 `TypeSubscription` 把：

```text
topic_type → agent_type
```

绑定起来。Agent 不需要知道消息最终由谁处理。([Microsoft](https://microsoft.github.io/autogen/0.4.6/user-guide/core-user-guide/core-concepts/topic-and-subscription.html?utm_source=chatgpt.com))

比如：

```text
topic_type = "coding"
source     = issue_137

               ┌→ coder
issue → coding ┼→ reviewer
               └→ telemetry
```

甚至可以：

```text
triage/* → triage_agent
coding/* → coding_agent
```

这已经与 ROS：

```text
publisher
   ↓
/camera/image
   ↓
subscriber
```

在抽象上高度相似。AutoGen 官方文档也专门展示了 single/multi-tenant、single/multiple-topic 的 subscription routing。([Microsoft](https://microsoft.github.io/autogen/stable/user-guide/core-user-guide/cookbook/topic-subscription-scenarios.html?utm_source=chatgpt.com))

所以如果你问：

> **“有没有人把 ROS 的通信思想搬到 Agent 里？”**

答案基本可以说：

**有，而且 AutoGen Core 已经实现了 Pub/Sub Agent Runtime，只不过没有叫 ROS。**

---

# 5. 但我认为你真正值得研究的是 ROS 的下一层：不是 Pub/Sub，而是“系统解耦”

这和你之前对 Codex 的抱怨其实非常吻合。

Codex 现在容易形成：

```text
LLM
 ↓
plan
 ↓
edit
 ↓
test failed
 ↓
LLM重新思考
 ↓
edit
 ↓
...
```

**所有状态都耦合在同一个 Agent 的上下文里。**

于是：

```text
implementation error
route error
environment error
test error
```

最后都会坍缩成一句：

> command failed

这就是你之前那个：

> same fix failed twice → change hypothesis

不好处理的根本原因。

ROS-like architecture 可以把它拆掉：

```text
                  ┌── Test Node
                  │
Coder ──patch──→ Event Bus ──→ Failure Classifier
                  │
                  ├── Critic
                  │
                  ├── Experiment Manager
                  │
                  └── Trajectory Recorder
```

例如：

```text
/test/result
{
    test_id,
    commit,
    status,
    stderr_ref
}
```

Classifier 读取后发布：

```text
/failure/classified
{
    type: IMPLEMENTATION_ERROR,
    confidence: 0.86,
    hypothesis_id: H3
}
```

或者：

```text
{
    type: HYPOTHESIS_FALSIFIED,
    confidence: 0.91,
    hypothesis_id: H3
}
```

然后只有：

```text
/hypothesis/falsified
```

才触发 Research Planner 切换路线。

这样：

> same fix failed twice

就不再是一个 crude heuristic。

而变成：

> **同一 hypothesis 收到两个独立的 falsification evidence → Action preempt → 请求新的 hypothesis。**

这非常像 robotics control 中：

```text
sensor observation
→ state estimation
→ fault classification
→ controller decision
```

而不是：

```text
error → controller乱猜
```



---

# 6. 我甚至不建议做“Multi-Agent Chat”，而应该做“Agent ROS”

这是两种完全不同的设计哲学。

传统 Multi-Agent 很容易变成：

```text
Planner:
Coder你去写代码

Coder:
好的，这是代码

Reviewer:
我觉得这里有问题

Coder:
我修改一下
```

本质还是**人类会议模型**。

我觉得对于 coding/research harness，更合理的是：

```text
             Artifact Store
                   ↑
                   │ reference
                   │
Researcher → /hypothesis
                   ↓
               Experiment
                   ↓
             /experiment/result
              ↙          ↘
         Critic          Coder
           ↓               ↓
 /hypothesis/status     /patch
            \             /
             \           /
                Verifier
                   ↓
               /evidence
```

Agent 不需要一直“聊天”。

它们只处理**自己订阅的 typed state transition**。

这才真正继承 ROS 的设计哲学。

---

# 7. 另一个非常强的信号来自最近的 Harness 研究

2026 年的 *Agentic Harness Engineering* 做了一件很相关的事情：不只是优化 system prompt，而是把 harness 中的工具、middleware、长期记忆、trajectory observability 本身作为可进化对象。

论文报告其自动 harness 演化把 Terminal-Bench 2 的 pass@1 从 69.7% 提高到 77.0%；更关键的是 ablation 显示改进主要来自 **tools、middleware 和 long-term memory，而不是 system prompt**。([arXiv](https://arxiv.org/abs/2604.25850?utm_source=chatgpt.com))

这对我们的讨论其实很关键：

> Harness 的下一阶段，很可能不是写出一个更复杂的 `AGENTS.md`，而是设计一个更好的 **runtime architecture**。

微软现在的新 Agent Framework 也已经把 Harness、Workflow、middleware、state management、observability 分成独立的系统组件，而不是把它们都塞在 prompt 中。([Microsoft Learn](https://learn.microsoft.com/en-us/agent-framework/agents/harness?utm_source=chatgpt.com))

---

# 8. 如果让我基于 Pi 做，我会先实现一个很小的 **PiROS prototype**

不要一开始搞 DDS、真正 ROS2 或复杂的分布式系统。

Pi 自己已经有 EventBus，所以第一版只做：

```text
              Pi Agent Runtime
                    │
              Semantic Bus
        ┌───────────┼────────────┐
        ↓           ↓            ↓
    Researcher    Coder        Critic
        │           │            │
        └──────── Artifact Store ┘
```

第一阶段只定义 **6 个 Topic**：

```text
/task/state
/hypothesis
/experiment/request
/experiment/result
/failure
/artifact
```

加两个 Service：

```text
artifact.get()
state.query()
```

和两个 Action：

```text
run_experiment()
implement_change()
```

然后给每条消息统一加：

```text
event_id
task_id
parent_event
producer
timestamp

hypothesis_id
artifact_refs
evidence_refs

confidence
status
```

这里的 **`parent_event` / `hypothesis_id` 极其重要**。

这样你第一次真正能构造：

```text
H1
├── E1 → failed: implementation
├── E2 → passed
└── E3 → falsified H1
       ↓
      H2
      ├── E4
      └── E5
```

也就是说，agent trajectory 第一次从：

> 一坨 conversation

变成：

> **一个可以查询、重放、分析、归因的执行 DAG。**

我觉得这才是 ROS 思想移植到 Harness 后**最大的价值**。

---

## 所以我的判断

这个方向可以分成三层：

**第一层已经有人做了：**

```text
Agent Pub/Sub
```

AutoGen Core 是非常明确的案例。([Microsoft](https://microsoft.github.io/autogen/0.4.6/user-guide/core-user-guide/core-concepts/topic-and-subscription.html?utm_source=chatgpt.com))

**第二层 Pi 已经开始具备基础设施：**

```text
Lifecycle events
Extension EventBus
Cross-session event-bus RFC
```

([GitHub](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/extensions.md?utm_source=chatgpt.com))

**第三层反而基本还是空白：**

```text
ROS-like semantic runtime for coding/research agents

Node
Topic
Service
Action
QoS
Executor
Trace/replay
Typed state
Failure isolation
```

我认为**第三层才值得你真正做实验**。

尤其是你的研究场景里，我不会拿 SWE-bench 作为第一个实验；第一组实验应该专门测：

> **同一个科研/开发任务发生连续失败时，ROS-like harness 能否比 monolithic agent 更准确地区分 implementation failure、experiment failure 和 hypothesis failure，并减少无意义回退/重复尝试。**

这个实验与我们之前讨论的“Codex 太像乌龟”“实现失败和路线失败需要分开”正好形成一个非常干净的研究问题。

---

# you asked

message time: 2026-08-12 12:20:21

我们先讨论什么能够拿过来用，ROS的通信架构设计固然不错，我也很欣赏Agent-ROS这个观点。但是有一个很重要的问题，harness主要在做context工程，那么我们必须得考虑上下文组织，以及考虑效率，我们还需要重点考虑缓存命中的问题，这些对harness提出了比较高的要求。甚至我觉得这个是有希望做出一篇论文成果的？是否有相关论文呢？

---

# chatgpt response

是的，这里要把“Agent-ROS”再往前推一步：**通信只是骨架，真正决定 harness 性能的是 context routing + state materialization + cache locality**。如果只做 pub/sub，很容易得到一个结构漂亮但 token 开销更大的多 Agent 系统；论文价值反而可能就在“如何让分布式 Agent runtime 保持上下文语义，同时最大化 prefix/KV cache 复用”这一层。

我现在看到的文献脉络很清楚：**“上下文怎么组织”和“KV cache 怎么复用”两边都有大量工作，但基本是两拨人在做。** 前者把 context 当 agent memory/workspace，后者把 prompt 当 serving workload；真正把 **harness 的语义结构直接设计成 cache-friendly execution graph** 的工作，我暂时还没有看到成熟范式。这恰恰可能是论文切口。

我觉得这里确实出现了一个**比“Agent-ROS”更有研究价值的核心问题**：ROS 给我们的主要是 *runtime decomposition*，但 LLM harness 还有一个机器人系统里不存在的特殊约束——**通信内容最终要被重新 materialize 成 Transformer context，而 context 的排列方式本身直接决定推理成本、KV cache 命中率甚至模型行为。**

所以不能简单做成：

```text
Agent A --message--> Agent B
Agent B 把 message 塞进 prompt
```

那只是“ROS + LLM”，甚至可能因为多 Agent 重复拼上下文而比单 Agent 更贵。

更合理的问题应该是：

> **如何设计一个 context-native agent runtime，使状态、事件、memory、artifact 和 agent specialization 解耦，同时让不同推理调用最大化上下文复用和 KV-cache locality？**

我认为这确实已经接近一个可以做论文的问题。现有研究覆盖了它的各个局部，但我目前没有找到一个已经把这几层完整统一起来的成熟工作。

---

## 一、先把 ROS 类比修正一下：Agent Harness 其实需要四个平面

ROS 的一个核心思想是：

> 通信对象独立于节点内部状态。

但 LLM Agent 不能完全这么做，因为“收到什么”与“以什么顺序放进 context”会直接影响模型。

所以我现在会把架构拆成四层：

```text
                         Agent Runtime
                             │
        ┌────────────────────┼─────────────────────┐
        │                    │                     │
   Control Plane        State Plane          Context Plane
        │                    │                     │
 Topic / Action       Artifact / Memory      Materializer
 Event / Service       Hypothesis DAG       Context Router
        │                    │                     │
        └────────────────────┼─────────────────────┘
                             │
                       Execution Plane
                             │
                 KV Cache / Scheduler / LLM
```

### 1. Control Plane：从 ROS 拿

这里完全可以借鉴 ROS：

```text
Topic
Service
Action
Node
Namespace
Lifecycle
QoS
```

例如：

```text
/hypothesis/proposed
/test/result
/artifact/changed
/task/blocked
```

但这些事件**不是 prompt**。

这是非常关键的区别。

---

### 2. State Plane：Agent 共享“世界状态”

例如：

```text
Task T
├── requirements
├── repo state
├── H1 hypothesis
│   ├── E1
│   └── E2
├── H2 hypothesis
├── patch P3
└── test result R7
```

这里应该是一个结构化、可寻址、版本化的状态空间，而不是 conversation history。

换句话说：

> Agent 之间共享的应该首先是 **state reference**，其次才是自然语言。

比如 event：

```text
{
  type: "experiment.completed",
  experiment: "E17",
  artifact: "sha256:...",
  hypothesis: "H4"
}
```

而不是直接广播 5000 token 的实验日志。

---

### 3. Context Plane：这是 Harness 真正独特的地方

收到：

```text
experiment.completed(E17)
```

之后，Coder、Critic、Planner 需要看到的内容完全不同。

所以需要：

```text
state
   ↓
Context Router
   ↓
select relevant objects
   ↓
Context Materializer
   ↓
linearize into tokens
```

例如：

```text
Coder:
SYSTEM
shared repository rules
coding role
task invariant
current patch
relevant error

Critic:
SYSTEM
shared repository rules
critic role
task invariant
H4
E15
E16
E17
```

这里已经出现一个重要优化问题：

> **Context selection 是语义问题，Context ordering 是系统问题。**

而今天大部分 Harness 基本把这两个混在一起了。

---

# 二、cache 会反过来约束 Context Engineering

这里是我认为非常有论文味道的地方。

传统 context engineering 问：

> “哪些信息应该给模型？”

但如果考虑 KV cache，问题变成：

> **给什么、放在哪里、什么时候 materialize、不同 Agent 之间哪些部分共享？**

例如两个 Agent：

```text
Agent A:
[SYSTEM]
[repository]
[task]
[role=A]
[state A]

Agent B:
[SYSTEM]
[repository]
[task]
[role=B]
[state B]
```

这非常 cache-friendly，因为前三块是公共 prefix：

```text
                   ┌─ role A ─ state A
SYSTEM-repo-task ──┤
                   └─ role B ─ state B
```

但如果我们写成：

```text
Agent A:
role A
system
task
repo
state A

Agent B:
role B
system
task
repo
state B
```

语义信息几乎一样，但**prefix sharing 从一开始就断了**。

这不是 prompt engineering 的小技巧，而是：

> **Context layout 已经变成一个 systems optimization problem。**

SGLang 的 RadixAttention 正是利用不同请求之间共享 prefix 的树状结构保存和复用 KV cache；论文在 agent control、multi-turn chat、RAG 等 workload 上展示了最高 6.4× throughput improvement。([arXiv](https://arxiv.org/abs/2312.07104?utm_source=chatgpt.com))

Hydragen 更进一步专门针对 shared-prefix batch，把 shared prefix 与 unique suffix 的 attention 分开计算；它还明确讨论了 tree-shaped prompt sharing。([arXiv](https://arxiv.org/abs/2402.05099?utm_source=chatgpt.com))

所以我们可以说：

**Harness 输出的其实不是 prompt，而是一棵 prompt tree。**

---

# 三、这时候 ROS 的 Topic 思维甚至需要稍微“反过来”

ROS 倾向：

```text
Publisher → message → subscribers
```

Agent runtime 更适合：

```text
Publisher
   ↓
State mutation / event
   ↓
Subscribers awakened
   ↓
subscriber independently materializes context
```

注意区别。

不是：

```text
Planner:
"我发现 xxx..."  → 给所有人
```

而是：

```text
/hypothesis/H7 updated

                ↓
          Context Runtime
          ↙           ↘
       Coder          Critic
        ↓               ↓
 materialize A     materialize B
```

这会让通信开销和 prompt context 解耦。

我认为这是 **Agent-ROS 最应该修改的地方**：

> ROS 的 Message 是 data plane；  
> Agent runtime 的 Event 更应该只是 **state invalidation / dependency notification**。

有点类似：

```text
cache coherence protocol
```

而不是把整个 cache line 的所有上层语义都塞进广播消息。

---

# 四、现有研究其实已经把这个问题的四块拼图分别做出来了

## 第一块：Context = virtual memory

最经典的就是 **MemGPT**。

它直接把有限 context window 类比为 OS 的 memory hierarchy，并提出 virtual context management，在 fast/slow memory 之间移动信息。([arXiv](https://arxiv.org/abs/2310.08560?utm_source=chatgpt.com))

最近甚至有工作进一步明确地把 context window 类比为一种昂贵的 working set，并探索 demand paging、eviction、page fault 和 pinning。([arXiv](https://arxiv.org/abs/2603.09023?utm_source=chatgpt.com))

所以：

```text
Context ↔ working memory
External Memory ↔ backing store
```

这条线已经有人做。

但它主要关心的是：

> **什么该进 context。**

还不太关心：

> **怎么组织 context 才能让多个 agent/cache 高效复用。**

---

## 第二块：Context = Agent 自己管理的 workspace

2025 年的 **ACE — Agentic Context Engineering** 把 context 看成会持续演化的 playbook，不再只是固定 prompt；它通过 generation/reflection/curation 累积和修改上下文。([arXiv](https://arxiv.org/abs/2510.04618?utm_source=chatgpt.com))

更接近 coding harness 的是 2025 年底的 **CAT — Context as a Tool**。它把 SWE agent 的 context 分成 stable task semantics、condensed long-term memory 和 high-fidelity short-term interaction，并让 agent 主动调用 context-management action。([arXiv](https://arxiv.org/abs/2512.22087?utm_source=chatgpt.com))

这已经和我们想法非常接近：

```text
stable context
dynamic context
ephemeral context
```

但还是主要从：

> reasoning quality / bounded context

出发。

没有真正把 KV cache locality 当作一等优化目标。

---

# 五、第三块：Context = 可缓存模块

这条线其实非常重要。

2023 年的 **Prompt Cache** 就已经提出：

> 不应该把 prompt 看成不可分割字符串，而应该把经常重复的上下文显式定义成 reusable prompt modules，并预计算 attention states。

它报告在长 prompt workload 上显著降低 TTFT。([arXiv](https://arxiv.org/abs/2311.04934?utm_source=chatgpt.com))

这已经非常像我们想要的：

```text
ContextObject
{
    content
    hash
    dependencies
    cache_state
}
```

而不是：

```text
prompt = gigantic_string
```

再往后，**CacheBlend** 解决了一个尤其重要的问题：

> 如果 reusable context chunk 不处于 prefix，还能不能复用 KV？

因为 Transformer KV 并不是完全 context-independent：一个 chunk 的 KV 会受到它之前 token 的影响。CacheBlend 通过选择性重新计算部分 token 来组合预计算 KV，在 RAG workload 中做到接近 full recomputation 的生成质量，同时降低 TTFT。([arXiv](https://arxiv.org/abs/2405.16444?utm_source=chatgpt.com))

这其实直接影响我们的 architecture。

因为最理想状态是：

```text
context = [
    task,
    repo,
    hypothesis,
    experiment,
    tool-result
]
```

每一块都是 immutable context object：

```text
hash(task)
hash(repo)
hash(H7)
hash(E18)
```

然后 runtime 不是重新 tokenize + prefill 全部东西，而是尽量：

```text
reuse(task)
reuse(repo)
reuse(H7)
reuse(E18)
```

这实际上就是：

> **content-addressable context store + KV cache store。**

---

# 六、第四块：Cache-aware Scheduling

如果 harness 有很多 Agent，那么不仅 context layout 要考虑 cache，**调度顺序也要考虑 cache**。

Preble 就专门研究：

> 分布式 serving 中，如何同时优化 prompt/KV reuse 和 load balancing。

它利用 prompt sharing 进行 cache-aware request scheduling。([arXiv](https://arxiv.org/abs/2407.00023?utm_source=chatgpt.com))

因此 Agent runtime 的 scheduler 不应该只是：

```text
哪个 Agent ready → 就执行哪个
```

而可能应该：

```text
score(agent_i) =
    urgency
  + dependency_ready
  + expected_information_gain
  + cache_affinity
```

比如：

```text
A context:
P ─ T ─ H1 ─ E1

B context:
P ─ T ─ H1 ─ E2

C context:
P ─ T ─ H9
```

如果刚运行完 A：

```text
run B
```

可能比：

```text
run C
```

便宜很多，因为：

```text
P-T-H1
```

整个 prefix cache 都是 hot 的。

这就出现了一个非常有意思的问题：

> **Agent scheduling 与 inference scheduling 本来是两个层次，现在可以 co-design。**

---

# 七、2026 年甚至已经开始出现 Multi-Agent KV cache 工作

这说明我们的方向并不离谱，反而很 timely。

今年的 **TokenDance** 明确针对 multi-agent workload：多个 Agent 每一轮会重新接收大量共同上下文，由此产生严重 KV redundancy。它设计 collective KV cache sharing，在 GenerativeAgents 和 AgentSociety workload 中报告最高约 17.5× per-agent KV storage reduction 和最高约 1.9× prefill speedup。([arXiv](https://arxiv.org/abs/2604.03143?utm_source=chatgpt.com))

另外还有 **LRAgent**，针对不同角色使用不同 LoRA、但共享 backbone 的 Multi-Agent，研究 Agent 间共享 KV cache。([arXiv](https://arxiv.org/abs/2602.01053?utm_source=chatgpt.com))

所以“Multi-Agent + KV sharing”已经明确成为研究问题。

但 TokenDance 更像：

```text
已知 Agent communication pattern
          ↓
优化 serving
```

而我们的方向可能是：

```text
重新设计 Agent communication
重新设计 Context representation
重新设计 Context ordering
重新设计 Agent scheduling
          ↓
天然形成 cache-friendly workload
```

这个区别很重要。

---

# 八、我认为真正能形成论文的核心是 **Context DAG**

这是我现在最看好的抽象。

不要维护：

```text
messages = [
 message1,
 message2,
 message3,
 ...
]
```

而是维护：

```text
Context DAG

                  Task
                /      \
             Repo      Spec
               \       /
                  H1
                /    \
              E1      E2
                \    /
                Patch
                  |
                Tests
```

每个节点：

```text
ContextBlock {
    id
    content_hash

    semantic_type
    producer
    dependencies

    immutable_content

    token_length
    kv_cache_handle

    validity
    provenance
}
```

然后一次 LLM call 不再是：

```text
messages → LLM
```

而是：

```text
Context DAG
     ↓
Selector
     ↓
Working Set
     ↓
Linearizer
     ↓
Cache-aware layout
     ↓
LLM
```

这里出现了三个完全不同的优化问题：

### Semantic selection

哪些 block 对当前 Agent 有用？

$$
S_t\subseteq G
$$

---

### Context layout

选择出来以后，以什么顺序排列？

$$
\pi(S_t)
$$

---

### Execution scheduling

多个 ready Agent 谁先运行？

$$
a_t=\arg\min_a
\operatorname{Cost}
(C_a,\mathcal K_t)
$$

其中 $\mathcal K_t$ 是当前 cache state。

最终可以做成一个联合目标：

$$
\max
\left[
Q(C)
-\lambda_1 N_{\text{uncached}}
-\lambda_2 L_{\text{prefill}}
-\lambda_3 |C|
-\lambda_4 N_{\text{retrieval}}
\right]
$$

这里：

- $Q(C)$：任务质量；
- $N_{\text{uncached}}$：必须重新 prefill 的 token；
- $L_{\text{prefill}}$：TTFT/prefill latency；
- $|C|$：context 长度；
- retrieval：外部 context fetch 成本。

**这已经不是 prompt engineering 了，而是 context compiler / context runtime。**

---

# 九、甚至可以借鉴编译器，而不仅是 ROS

我现在反而觉得完整类比应该是：

```text
ROS                 Compiler                 Agent Harness

Node                                        Agent
Topic                                       Event
Action                                      Task

                     IR                     Context DAG
                     optimizer              Context optimizer
                     linker                 Context assembler
                     register allocation    Context budget
                     codegen                 Prompt materialization

runtime                                     Agent runtime
                                            ↓
                                            LLM
```

这可能比单纯 Agent-ROS 更准确。

尤其：

> **Context DAG 就像 IR。**

上层 Agent 不应该自己负责：

```text
"把这段总结一下放进 prompt 第三段"
```

就像程序员一般不负责寄存器分配。

Agent 应该声明：

```text
need:
  task-spec
  current-hypothesis
  failed-experiments
  relevant-code
```

由 context runtime 决定怎么 materialize。

---

# 十、Harness Engineering 本身现在也已经是论文主题

2026 年的 **Agentic Harness Engineering** 非常值得看。

它明确把 coding-agent harness 本身作为优化对象，而不是只调 model/system prompt；其自动演化 harness 的实验中，Terminal-Bench 2 pass@1 从 69.7% 提升到 77.0%，并且 ablation 指向 **tools、middleware、long-term memory** 是主要贡献，而不是 system prompt。([arXiv](https://arxiv.org/abs/2604.25850?utm_source=chatgpt.com))

这一点对我们非常关键：

> **Harness 本身已经从“工程技巧”进入了可以系统研究和 benchmark 的对象。**

因此，如果我们把：

```text
Harness Engineering
+
Context Engineering
+
KV Cache Systems
+
Agent Runtime
```

统一起来，我认为论文定位是站得住的。

---

# 十一、我目前看到的真正 research gap

经过这轮检索，我会把现状概括成：

| 方向 | 已有代表工作 | 解决什么 |
|---|---|---|
| Agent context management | MemGPT / ACE / CAT | 哪些上下文应该保留 |
| Harness engineering | AHE | 如何优化 agent runtime |
| Prefix reuse | Prompt Cache / SGLang / Hydragen | 如何复用相同 prefix |
| Non-prefix reuse | CacheBlend | 如何组合 reusable KV |
| Cache-aware scheduling | Preble | 如何按 cache locality 调度 |
| Multi-agent KV | TokenDance / LRAgent | Agent 间共享 KV |

而我**暂时没有找到**一个比较完整的工作同时解决：

> **typed agent runtime → structured state → context DAG → context selection → deterministic layout → KV-aware scheduling。**

这是基于我当前检索结果得出的判断，不等于绝对不存在相关工作；但至少现有主流脉络明显是分开的。([arXiv](https://arxiv.org/abs/2604.25850?utm_source=chatgpt.com))

---

# 十二、如果真做论文，我会把题目从“Agent-ROS”稍微改掉

Agent-ROS 可以作为设计思想，但**论文的核心 novelty 不应该是 pub/sub**，因为 AutoGen 等已经有类似机制。

真正有价值的名字可能是：

> **Cache-Aware Context Runtime for LLM Agents**

或者：

> **ContextOS: A Structured and Cache-Aware Runtime for Long-Horizon LLM Agents**

核心 claim 可以非常清晰：

> Current agent harnesses treat context construction and LLM serving as separate layers.  
> We argue that they should be co-designed.

然后贡献变成：

1. **Context DAG**
   把 conversation prompt 重构成 immutable、typed、content-addressed context objects。

2. **Context compiler**
   根据 Agent 的 dependency 和任务状态选择、排序、materialize context。

3. **Cache-aware runtime**
   根据 KV cache locality 调度 Agent execution。

4. **Agent communication protocol**
   Agent 之间传播 state reference/event，而不是重复自然语言 context。

这四个东西组合起来，我觉得就明显不再是“小工程优化”。

---

而且我觉得这里还有一个特别漂亮的研究命题：

> **Harness 的 context organization 不应该只优化“模型看到什么”，还应该同时优化“模型已经计算过什么”。**

前一个是传统 **context engineering**。

后一个是 **cache engineering**。

我们真正想研究的可能就是二者的 **co-design**。

这比单独讨论 Agent-ROS，我认为已经更接近一个值得认真推进的论文方向了。

---

# you asked

message time: 2026-08-12 12:47:47

这些问题，现在的主流harness框架解决的如何呢？比如claude code，codex之类的？我们引入这种ROS类似的设计是否会是过度设计呢？特别的，现在的常见harness对于解决多agent协作有什么方法呢？我的目的是要做出一个面向科研的，多agent协作的，能够进行产出的框架（看着有点像auto research agent）。目前来看我希望以Pi harness为核心

---

# chatgpt response

我建议把问题拆成两个判断：第一，**现有 coding harness 到底已经解决了多少“上下文/缓存/多 Agent”问题**；第二，**哪些问题必须引入新的 runtime 抽象，哪些其实用 Pi 的 extension + session + worktree 就够了**。如果第二类很多，那么一上来做完整 ROS-like middleware 确实会过度设计。

目前主流实现其实给了一个很强的信号：**它们普遍没有选择“Agent 之间自由互发消息”的分布式系统路线，而是选择“隔离上下文 + 中央调度 + 共享外部状态/代码库”**。Claude 的 subagent 是独立上下文、由 Task 调用并返回结果；Pi 官方示例也几乎一模一样：单独进程、隔离 context，支持 single/parallel/chain。

是的。把 Claude Code、Codex、Pi 以及近两年的 autonomous-research 系统放在一起看以后，我会把之前的判断稍微收敛一下：

> **完整的“Agent-ROS”现在大概率是过度设计；但 ROS 背后的几个原则非常值得拿来。**
>
> 对你要做的“面向科研、能够真正产出结果的多 Agent harness”，第一版更合适的架构不是 DDS/Topic everywhere，而是  
> **Supervisor + isolated sessions + shared blackboard/artifact store + typed task/event ledger**。
>
> 然后把 Pi 当作 **Agent execution kernel**，在它上面再长出 research runtime。

这其实和 Claude Code、Codex 目前逐渐收敛出来的设计很接近，只是它们主要面向软件工程，而不是科研。

---

## 1. 现在主流 coding harness 怎么做多 Agent？

一个很明显的趋势是：

**不是让多个 Agent 像 ROS node 一样持续自由通信。**

而是：

```text
                 Supervisor
                     │
          ┌──────────┼──────────┐
          ↓          ↓          ↓
       Agent A     Agent B     Agent C
       context A   context B   context C
          │          │          │
          └────── shared state ─┘
```

其中 Agent context 尽量隔离，而真正共享的是：

- repo / filesystem
- task
- artifact
- test/experiment result
- 少量 summary

这点 Claude、Codex、Pi 都非常明显。

---

# 2. Claude Code：典型的「父 Agent → isolated subagent」

Claude Agent SDK 公开的 `Task` abstraction 本质就是：

```text
parent agent
     │
     │ Task(prompt, subagent_type)
     ↓
 isolated subagent
     │
     ↓
   result
     │
     └────→ parent context
```

Subagent 有自己独立的 prompt、tool set、model；SDK 还专门暴露 `SubagentStop` hook。([Claude Platform Docs](https://docs.claude.com/it/api/agent-sdk/python?utm_source=chatgpt.com))

这意味着 Anthropic 当前公开架构的重点并不是：

```text
Agent A ↔ Agent B ↔ Agent C
```

而更像：

```text
             Orchestrator
             /    |    \
            /     |     \
         search  coder  critic
```

这实际上非常合理。

因为如果三个 Agent 全部共享 conversation：

```text
A说5000 token
B说5000 token
C说5000 token
```

很快就会出现严重的：

- context pollution
- token duplication
- role contamination
- cache destruction

隔离 subagent 则天然解决了一部分问题。

Claude SDK 同时把 continuous conversation 和 one-shot session 区分开，也提供了 resume/fork、PreCompact hook、项目配置等上下文控制手段。([Claude Platform Docs](https://docs.claude.com/it/api/agent-sdk/python?utm_source=chatgpt.com))

所以 Claude 的哲学基本可以概括为：

> **不要共享脑子；共享任务和结果。**

我认为这个原则值得我们直接拿过来。

---

# 3. Pi 更极端：它甚至故意不替你设计 Multi-Agent

这也是为什么我现在越来越觉得 **Pi 很适合你这个项目**。

Pi 的核心 `AgentSession` 管：

- message history
- model state
- compaction
- event streaming
- session tree / fork
- tools
- extensions

而不是给你一个复杂的 workflow DSL。Pi session 本身还是树结构，可以 fork 和 navigate。([GitHub](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/sdk.md?utm_source=chatgpt.com))

更有意思的是 Pi 官方提供的 `subagent` extension。

它的设计非常简单：

> 每一个 subagent 都启动一个独立 Pi process，因此拥有独立 context window。

然后只提供三种组合：

```text
single

parent → agent
```

```text
parallel

          ┌→ agent A
parent ───┼→ agent B
          └→ agent C
```

```text
chain

parent → A → B → C
```

官方示例默认最多并发 4 个 Agent。([GitHub](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/examples/extensions/subagent/index.ts?utm_source=chatgpt.com))

它没有：

```text
topic broker
distributed state machine
consensus
agent discovery
complex scheduler
```

这是**刻意保持简单**。

Pi SDK 又恰好允许你：

```text
createAgentSession()
session.prompt()
session.subscribe()
session.compact()
session.fork()
```

并且 Extension 之间已经有一个轻量 `EventBus`。([GitHub](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/sdk.md?utm_source=chatgpt.com))

这意味着我们基本不需要 fork Pi 本体。

可以直接把：

> **Pi = process / execution kernel**

然后在上面写：

> **Research Harness = orchestration runtime**

我觉得这是目前最舒服的切入方式。

---

# 4. Codex 更有意思：OpenAI 实际上也没有走 ROS 路线

Codex App 已经明确支持**多个 Agent 并行**。

但是它的做法仍然是：

```text
Project
 ├── Thread A → Agent A → Worktree A
 ├── Thread B → Agent B → Worktree B
 └── Thread C → Agent C → Worktree C
```

不同 Agent 使用独立 thread 和 Git worktree，避免同时修改同一个工作副本。([OpenAI](https://openai.com/index/introducing-the-codex-app/?utm_source=chatgpt.com))

这仍然属于：

> isolation + external state

而不是 peer-to-peer communication。

更值得注意的是 2026 年 OpenAI 自己公开的 **Symphony**。

Symphony 是他们在大量并行 Codex 使用之后搞出来的 orchestrator。

他们发现工程师同时管理大约 3–5 个 agent session 后，真正的瓶颈开始变成人类的 context switching。于是他们没有设计 Agent 间复杂通信协议，而是：

```text
                 Linear / Task Board
                       │
                 Symphony
                  supervisor
                 /    |     \
                ↓     ↓      ↓
            workspace workspace workspace
              agent     agent    agent
```

**issue tracker 变成 control plane。**

每个 task 对应一个 dedicated agent workspace。([OpenAI](https://openai.com/index/open-source-codex-orchestration-symphony/?utm_source=chatgpt.com))

这个例子其实对我们非常重要。

---

# 5. 所以主流系统实际上已经做出了一个集体选择

大概可以概括为：

| Harness | Multi-Agent 基本单元 | Context | 协作 |
|---|---|---|---|
| Claude Code | Subagent | 独立 | parent/task/result |
| Codex | Thread / workspace | 独立 | task/worktree/PR |
| Symphony | Task → Agent | 独立 | task board |
| Pi | AgentSession/process | 独立 | single/parallel/chain |
| AutoGen 类 | Agent | 独立 | message/topic |

这里非常值得注意：

### 真正生产力导向的 coding harness

Claude / Codex / Pi

更倾向于：

> **hierarchical orchestration**

而不是：

> **general multi-agent society**。

这不是偶然。

---

# 6. 原因就在你上一条说的 Context Engineering

假设我们真做 ROS：

```text
A → /idea
B → /criticism
C → /experiment
D → /result
```

如果每条 Topic 都进入所有订阅 Agent 的 prompt：

很快就完蛋了。

因为 Agent 系统里的通信成本不是：

$$
O(\text{message bytes})
$$

而近似是：

$$
O(\text{messages materialized into context})
$$

更麻烦的是它还会破坏 prefix locality。

因此 agent communication 和 robot communication 有一个根本不同：

### ROS

```text
message ≈ communication payload
```

### LLM Agent

```text
message
   ↓
potential context mutation
   ↓
future inference cost
```

所以：

> **在 Agent Harness 中，“让 Agent 能通信”并不是好事；“让 Agent 尽量少通信”反而可能才是正确目标。**

这也是为什么我现在不推荐第一版做完整 Agent-ROS。

---

# 7. 更适合我们的其实是经典 AI 的 Blackboard Architecture

这个概念可能比 ROS 更贴近我们的问题。

不是：

```text
Agent A → Agent B
Agent B → Agent C
```

而是：

```text
                    Research State
                    /     |      \
                   /      |       \
              Hypothesis Experiments Papers
                   ↑      ↑        ↑
                   │      │        │
              ┌────┴──────┴────────┴────┐
              │       Blackboard         │
              └────┬──────┬────────┬────┘
                   │      │        │
             Researcher Engineer Reviewer
```

Agent 不互相传大段 context。

Agent：

1. 读取 Blackboard；
2. 完成工作；
3. 写回 artifact；
4. 发一个非常小的 event；
5. 下一个 Agent 被 scheduler 唤醒。

例如：

```text
Researcher

write:
hypotheses/H17.md

emit:
{
  type: "hypothesis.created",
  id: "H17"
}
```

Engineer 收到的并不是 Researcher 的整个 reasoning trajectory。

而只是：

```text
H17
+
必要的相关 artifacts
```

这就漂亮很多。

---

# 8. 其实最新的 AI Scientist 系统也开始朝这个方向收敛

例如今年 Nature 的 **Robin**。

它不是让一大群 Agent 随意聊天，而是把科研过程拆成：

```text
literature search
      ↓
hypothesis generation
      ↓
experiment proposal
      ↓
data analysis
      ↓
hypothesis update
```

不同 specialized agents 承担不同阶段。([Nature](https://www.nature.com/articles/s41586-026-10652-y?utm_source=chatgpt.com))

**EvoScientist** 更接近我们讨论的目标，它明确拆成：

```text
Researcher Agent
       │
Engineer Agent
       │
Evolution Manager
```

并维护两类 persistent memory：

- ideation memory
- experimentation memory

专门记录可行方向、失败方向以及有效实验策略。([arXiv](https://arxiv.org/abs/2603.08127?utm_source=chatgpt.com))

这个设计与你之前说的：

> 不要因为“代码写错”就判断“研究路线错了”

高度相关。

它实际上已经在尝试区分：

```text
research knowledge

vs

experimental execution knowledge
```

---

# 9. 但现在 AutoResearch 最大的问题恰好不是「Agent 不够多」

这一点尤其重要。

2026 年一篇独立实验比较了：

- Agent Laboratory
- AutoGen
- BabyAGI
- GPT Researcher
- MOOSE-Chem2
- SciAgents
- SciMON
- Virtual Lab

共八套开源系统，让它们复现真实的 uncertainty quantification / protein interaction 研究。

结果：

> 没有一个系统完整走通“理解文献 → computational implementation → validated result → paper”全过程。

主要问题集中在：

- implementation 不可靠；
- 实验闭环做不实；
- hallucination；
- 人工 debugging 成本高。([bioRxiv](https://www.biorxiv.org/content/10.64898/2026.01.05.697809v1.full?utm_source=chatgpt.com))

这个结果反而很支持你的方向。

因为今天很多 AutoResearch 系统花大量精力在：

```text
Scientist
Critic
Reviewer
PhD
Professor
Engineer
Postdoc
```

这种**角色拟人化**。

但真正缺的是：

```text
research state
experiment state
artifact provenance
failure classification
reproducibility
context management
execution runtime
```

---

# 10. 所以我会重新定义我们的项目

不是：

> 做一个 Multi-Agent research chatbot。

也不是：

> 做一个 Agent-ROS。

而是：

# **Research Harness**

其核心对象不是 Agent。

而是：

> **Research Project State**

Agent 只是 state transition operator。

可以抽象成：

$$
S_{t+1}=F(S_t,a_t,o_t)
$$

其中：

- $S_t$：整个研究项目状态；
- $a_t$：某个 Agent 执行的 research action；
- $o_t$：实验/代码/文献产生的 observation。

于是：

```text
                         Research Project
                               │
                     Research State Store
                               │
             ┌─────────────────┼─────────────────┐
             ↓                 ↓                 ↓
        Hypothesis         Experiment         Evidence
          Graph              Graph              Store
             │                 │                 │
             └─────────────────┼─────────────────┘
                               ↓
                         Supervisor
                    ┌──────────┼─────────┐
                    ↓          ↓         ↓
                Scientist   Engineer   Critic
                    │          │         │
                 Pi Session Pi Session Pi Session
```

这就非常符合 Pi。

---

# 11. 第一版其实只需要四个核心组件

我会非常克制。

**不要做 ROS。**

先做：

```text
┌─────────────────────────────────────┐
│           Research Supervisor       │
└─────────────────┬───────────────────┘
                  │
                  ↓
        ┌─────────────────┐
        │    Task Graph    │
        └─────────────────┘
                  │
        ┌─────────┼──────────┐
        ↓         ↓          ↓
    Scientist  Engineer   Reviewer
      Pi         Pi          Pi
    Session    Session     Session
        │         │          │
        └─────────┼──────────┘
                  ↓
        ┌──────────────────┐
        │ Artifact Store   │
        ├──────────────────┤
        │ papers           │
        │ hypotheses       │
        │ code             │
        │ experiments      │
        │ results          │
        │ evidence         │
        └──────────────────┘
```

再加一个：

```text
event.log
```

就够了。

例如：

```text
E103 hypothesis.created H17
E104 experiment.requested X22
E105 implementation.failed X22
E106 implementation.fixed X22
E107 experiment.completed X22
E108 hypothesis.supported H17
```

这实际上已经保留了 ROS 最有用的部分：

**事件解耦。**

但完全没有引入 ROS 的复杂度。

---

# 12. Context 应该采用「shared prefix + private working set」

这是我觉得第一版就必须认真设计的地方。

比如每个 Pi Agent：

```text
┌──────────────────────────────┐
│ stable research harness      │
│ project constitution         │
│ research objective           │
│ artifact protocol            │
├──────────────────────────────┤
│ agent role                   │
├──────────────────────────────┤
│ selected project state       │
├──────────────────────────────┤
│ current task                 │
└──────────────────────────────┘
```

其中前面尽量稳定：

```text
stable prefix
```

后面动态：

```text
working set
```

这样至少从架构上天然有利于 provider prompt cache。

Anthropic API 本身支持 prompt caching；OpenAI 最新 API 同样已经提供显式 prompt caching 和 persisted reasoning/context reuse。([Claude Platform Docs](https://docs.claude.com/en/docs/build-with-claude/pdf-support?utm_source=chatgpt.com))

但需要区分：

> **provider 提供 cache ≠ harness 做好了 cache-aware context engineering。**

目前我看到的 Claude Code / Codex / Pi 公共接口，都没有把：

```text
Context DAG
cache affinity
KV-aware agent scheduling
```

提升成面向 harness 开发者的一等 runtime primitive。

这仍然有研究空间。

---

# 13. 而多 Agent 最重要的规则应该是：不要默认共享上下文

我会甚至把它定成我们架构的基本原则：

> **Share state, not context.**

例如 Researcher 找到了 20 篇论文。

不要给 Engineer：

```text
Researcher全部聊天记录
+ 20篇论文
+ reasoning
```

而给：

```text
Task:
implement H7

Required context:
H7
method M3
paper P5 §3.2
paper P11 Appendix B
artifact code/base.py

Evidence:
E1 E4
```

这就是：

```text
project state
      ↓
context selector
      ↓
Agent-specific working set
```

这一步比 Agent communication protocol 重要得多。

---

# 14. ROS 应该什么时候重新出现？

我觉得可以明确设一个门槛。

第一版：

```text
Supervisor
+
Task DAG
+
Pi Sessions
+
Artifact Store
+
Event Log
```

如果以后真的出现：

- 10+ concurrent agents；
- 长时间运行；
- Agent 动态加入退出；
- 异步实验；
- GPU job 几小时后返回；
- 文献检索与实验同时持续运行；
- 多 project；
- distributed machines；

这时候：

```text
event.log
```

自然会演化成：

```text
Event Bus
```

再出现：

```text
topic subscription
QoS
lifecycle
service/action
```

到那时候 ROS-like abstraction 就不是过度设计，而是**自然长出来的**。

Pi 社区今年已经有人提出 cross-session Agent Event Bus RFC，目标就是协调多个 Pi / Claude Code session，但目前仍是 extension/RFC 路线，而不是 Pi core 的基本抽象。([GitHub](https://github.com/badlogic/pi-mono/issues/2715?utm_source=chatgpt.com))

这个状态其实很符合我们的判断。

---

# 15. 所以我现在对 Pi 的定位非常明确

我不会：

> fork Pi → 重写成科研 multi-agent framework。

而会：

```text
                    Our Research Harness
                          │
          ┌───────────────┼────────────────┐
          │               │                │
      Scheduler      Context Manager   State Store
          │               │                │
          └───────────────┼────────────────┘
                          ↓
                       Pi SDK
                          ↓
                    AgentSession
                          ↓
                 Model / Tool / Bash
```

这样 Pi 负责：

> **怎么让一个 Agent 很好地工作。**

我们负责：

> **什么时候启动哪个 Agent、给它什么上下文、它产生什么 artifact、结果如何进入整个研究状态。**

这个边界非常漂亮。

---

## 我认为现在最值得锁死的一个设计原则

我们的第一版**不要做 Multi-Agent communication framework**。

做：

> **Multi-Agent research state management framework。**

Agent A 和 Agent B 是否能聊天，其实不重要。

真正重要的是：

```text
A 做了什么？
为什么做？
基于什么证据？
产生了什么 artifact？
实验成功还是实现失败？
影响哪个 hypothesis？
B 接下来真正需要知道什么？
```

如果这些东西管理好了，多 Agent 协作几乎会自然出现。

如果这些东西没有管理好，再漂亮的 Agent-ROS 也只会得到一群互相发消息的 LLM。

而从论文角度看，我现在反而觉得一个很强的核心命题已经逐渐出来了：

> **Research Harness = state-centric multi-agent orchestration + context-efficient execution。**

这比“又一个 AutoResearch Agent”更有辨识度，也比直接做 ROS-style messaging 更有技术实质。现有 autonomous-research 系统已经证明“增加角色”不等于真正完成科研闭环，而 coding harness 又已经证明“隔离 session + task-oriented orchestration + artifact-centric execution”是很强的工程范式。([bioRxiv](https://www.biorxiv.org/content/10.64898/2026.01.05.697809v1.full?utm_source=chatgpt.com))

下一步我认为应该直接把 **Pi-based Research Harness 的最小架构**画出来：具体定义 `ProjectState / Task / Artifact / Evidence / Hypothesis / Experiment / AgentSession` 七八个核心对象，以及一次完整的“提出假设→实现→跑实验→判断实现失败还是假设失败→继续”的信息流。这样就能开始判断哪些东西是工程、哪些东西是真正可能形成论文 novelty 的部分。

---

# you asked

message time: 2026-08-12 12:58:06

我不太同意，至少从我的使用体验来看，目前的主流coding harness有很大的问题，这也是我为什么想要拿Pi做改进，做出一个属于自己的agent system：
agent不知道什么时候应该派遣subagent，即使显示放在prompt里，agent很多时候也会忘记，因为上下文有限，这就导致有时候做着做着忘了，产生了大量的工具调用，然后compact与记忆优化的又一般，导致上下文污染；多agent协作是必然的，我也不想使用单一的模型，这必然会带来通信问题。所以我才想到了ROS。然后上下文污染还会带来一个新问题，需要新开session，但是session还需要重建agent对于当前项目的认知，使用docs、相关skill、branch能够解决，但是解决的不够好。
不必拘泥于现有的主流Harness，我是觉得有痛点才说的。

---

# chatgpt response

你这个纠正是关键的。前面我把“现有 harness 的收敛选择”说得太像“已经找到合理答案”了；实际上你指出的是更底层的问题：**它们把 delegation、context maintenance、session renewal 都交给了同一个会遗忘的 LLM policy，本身就是架构缺陷。**

如果从这个痛点出发，ROS-like 设计就不再只是“多 Agent 通信”，而是要把 **调度、通信、项目状态、上下文构造** 从单个 Agent 的认知负担里剥离出来。

我同意你的修正，而且这样一来问题的性质其实发生了变化：

**我们不是因为“多 Agent 很酷”才想设计一套新 Harness，而是单 Agent harness 的控制闭环本身就有结构性缺陷。**

你描述的几个现象——忘记派遣 subagent、工具调用滚雪球、compact 后能力骤降、新 session 需要重新理解项目、多模型之间无法自然协作——其实都可以归结成同一个问题：

> **今天的 harness 把太多本应由 runtime 负责的事情，委托给了正在被 context 污染的那个 LLM。**

这句话我认为可以成为整个项目的出发点。

而且最新系统其实已经在暴露这个问题。Claude Code 现在已经有 experimental Agent Teams：独立 context、共享 task list、agent mailbox、直接 agent-to-agent messaging；但它仍然让 team lead LLM 负责创建团队、分配任务和协调，并且官方明确承认 session resume、task coordination、shutdown 仍有已知限制，同时 token 成本显著增加。([Claude](https://code.claude.com/docs/en/agent-teams?utm_source=chatgpt.com)) Pi 的官方 subagent 也仍然是 LLM 主动调用工具，虽然每个 child 是独立 Pi process/context。([GitHub](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/examples/extensions/subagent/index.ts?utm_source=chatgpt.com))

所以你的体验并不是“prompt 没写好”，而是值得作为 **systems problem** 来处理。

---

# 1. 我现在会彻底推翻一个前提：不应该让 Main Agent 决定什么时候用 Subagent

现在常见模式是：

```text
LLM context
    │
    ├─ thinking
    ├─ read
    ├─ bash
    ├─ edit
    ├─ read
    ├─ bash
    │
    └─ “哦，我是不是该调用 subagent？”
```

这非常奇怪。

因为决定是否 delegation 本身是一个**元控制问题**：

$$
\text{delegate?}
=
f(\text{task topology},
  \text{context pressure},
  \text{parallelism},
  \text{capabilities},
  \text{cost},
  \text{uncertainty})
$$

但我们却让：

> 正在执行 task 的模型，依靠 system prompt 记住自己还需要进行元控制。

于是 context 越长，它恰恰越需要 subagent；但 context 越长，它又越容易忘记使用 subagent。

形成一个非常糟糕的正反馈：

```text
不 delegation
      ↓
context 增长
      ↓
模型控制能力下降
      ↓
更不容易正确 delegation
      ↓
更多 tool call
      ↓
context 更脏
```

这个问题**不应该继续靠 prompt 修**。

应该直接把 delegation 从 Agent cognitive loop 中拿出来。

这和最近一些 orchestration 研究的方向是一致的。比如 Uno-Orchestra 把 task decomposition 和 worker/model selection 作为独立 orchestration policy 联合优化，而不是假定主 Agent 自然会正确委派；它报告选择性 delegation 相比固定 workflow 在多个 benchmark 上有明显的准确率—成本优势。([arXiv](https://arxiv.org/abs/2605.05007?utm_source=chatgpt.com))

---

# 2. 所以我现在真正认可的不是「ROS 式多 Agent」，而是「ROS 式控制权外部化」

ROS 最值得拿过来的不是 Topic。

而是这个思想：

> **节点不负责管理整个系统。**

一个摄像头节点不会想：

> “现在 SLAM 好像需要我的图像，我是不是应该主动启动一个 SLAM node？”

它只是：

```text
Camera
   ↓
/camera/image
```

系统 topology、lifecycle、subscription、scheduler 是另一层。

但现在 coding agent 却在做：

```text
Coder
 ├─ 理解问题
 ├─ 写代码
 ├─ 调工具
 ├─ 管理自己的 context
 ├─ 判断 context 是否污染
 ├─ 判断该不该 compact
 ├─ 判断该不该开 session
 ├─ 判断该不该 spawn agent
 ├─ 判断 spawn 哪个 agent
 ├─ 给 child 构造 context
 └─ 回收结果
```

这其实是一个**God Agent**。

你遇到的问题很大程度上就是这个设计导致的。

---

# 3. 我认为我们需要把 Pi Agent 降级成一个「计算节点」

这反而让 Pi 非常合适。

Pi SDK 已经给了我们很多底层能力：

- `AgentSession`
- model switching
- session history
- `compact()`
- tree navigation
- lifecycle events
- extensions
- shared `EventBus`
- context file override

这些意味着完全可以把 Pi 从“完整 harness”重新解释为：

> **LLM execution node/runtime kernel。**

Pi 自己不需要知道整个科研项目。

整个系统变成：

```text
                    Research Runtime
                          │
       ┌──────────────────┼──────────────────┐
       │                  │                  │
   Scheduler         State Manager      Context Runtime
       │                  │                  │
       └──────────────────┼──────────────────┘
                          │
                       Agent Bus
       ┌──────────────────┼──────────────────┐
       │                  │                  │
       ↓                  ↓                  ↓
   Pi Session         Pi Session         Pi Session
   GPT-5.6            Claude             Gemini
   Engineer            Scientist          Reviewer
```

这样你“不想使用单一模型”也自然解决了。

Agent 根本没必要相同。

甚至：

```text
NodeType:
  literature-search
    model = Gemini

  deep-theory
    model = Claude

  coding
    model = GPT

  cheap-scan
    model = small-model
```

**model routing 是 runtime concern，而不是 Agent 自己记住的事情。**

---

# 4. 这样一来，ROS 的 Node 抽象就真的有价值了

例如不要把“Agent”定义成一段 prompt：

```text
agents/researcher.md
```

而定义成一个真正的 Node：

```text
ResearchNode

capabilities:
    literature_search
    synthesis

model:
    claude-xxx

subscriptions:
    hypothesis.requested
    literature.requested

produces:
    evidence.created
    hypothesis.proposed

context_profile:
    research

max_context_pressure:
    0.65
```

另一个：

```text
ExperimentNode

capabilities:
    python
    bash
    gpu

subscriptions:
    experiment.requested

produces:
    experiment.completed
    experiment.failed

model:
    gpt-xxx
```

关键来了：

### 它什么时候执行，不由它自己决定。

由 Runtime：

```text
event
   ↓
subscription / scheduler
   ↓
activate Node
```

这一步就把你说的：

> “Agent 做着做着忘了派 subagent”

从根上消灭了。

因为根本**不存在“记得派 subagent”这件事**。

---

# 5. Claude Agent Teams 已经证明「mailbox + task list」有价值，但还差一层

这里我反而建议仔细研究 Claude Code 的新 Agent Teams，因为它现在已经很像一个轻量 Agent-ROS。

官方架构就是：

```text
Team Lead
Teammates
Shared Task List
Mailbox
```

teammates 有独立 context，可以直接相互发消息，task dependency 解除时 blocked task 会自动 unblock。([Claude](https://code.claude.com/docs/en/agent-teams?utm_source=chatgpt.com))

这其实已经不是过去简单的：

```text
parent → subagent → parent
```

了。

但它仍有一个关键问题：

```text
              Team Lead LLM
                  │
            “应该怎么组队？”
                  │
            “派谁做什么？”
                  ↓
                Team
```

也就是：

**control policy 仍然很大程度存在于一个 LLM context 里。**

而我们的系统可以进一步：

```text
             ┌──────── Runtime ────────┐
             │                         │
        Task Scheduler           Agent Registry
             │                         │
             └──────────┬──────────────┘
                        ↓
                  dispatch task
                        ↓
                     Agent
```

LLM 可以**建议**：

```text
proposal:
  split task X into X1 / X2
```

但 runtime 才负责决定：

```text
accept
reject
parallelize
assign model
allocate budget
```

这就是非常重要的一层分离：

> **Agent proposes; Runtime disposes.**

---

# 6. 这时候你的 Session 问题也会得到一个完全不同的答案

你说的这个问题我认为甚至比 Multi-Agent 更核心：

> context 污染以后需要开新 session，但是开新 session 就需要重新获得当前项目认知。

现在通常靠：

```text
CLAUDE.md
AGENTS.md
skills
README
git diff
summary
```

重新 bootstrap。

这是一种非常 crude 的方式。

本质上：

> **Session 被错误地当成了 Project State 的载体。**

所以 session 一死：

```text
project cognition ≈ 丢了
```

然后我们不得不 compact、summary、重新读 repo。

正确设计应该完全反过来：

```text
Project State
      │
      ├── Research goal
      ├── Current hypotheses
      ├── Decisions
      ├── Evidence
      ├── Experiments
      ├── Artifacts
      ├── Open questions
      ├── Failed routes
      └── Current task graph

         ↓ materialize

     Agent Session
```

因此：

> **Session 是 Project State 的临时视图。**

而不是：

> Project State 是 Session history 的总结。

这两个设计哲学差异巨大。

---

# 7. 我甚至想把「Session」定义成 disposable

这是我觉得可以成为我们系统一个非常有辨识度的设计原则。

现在大家拼命：

```text
maintain session
compact session
resume session
repair session
```

我们可以反过来：

> **Don't preserve sessions. Preserve cognition.**

Session 可以随时杀掉：

```text
Session A
context pressure = 82%
       ↓
terminate
       ↓
Context Runtime
       ↓
materialize project view
       ↓
Session B
```

B 不需要“读 A 的聊天记录”。

它只需要：

```text
ProjectView {
  objective
  current_task
  relevant_decisions
  relevant_evidence
  current_artifacts
  open_failures
}
```

因此 context reconstruction 不再是：

```text
summarize(old_session)
```

而是：

```text
compile(ProjectState, Task, AgentProfile)
```

这就是我们上一轮讨论的 **Context Compiler** 真正发挥作用的地方。

---

# 8. 这时候 context pollution 甚至可以被 runtime 定量监控

比如 runtime 可以观察：

```text
context_usage
tool_output_tokens
repeated_file_reads
failed_tool_calls
topic drift
compaction_count
cache_hit
task_progress
```

得到：

$$
P_{\text{context}}
=
f(
T_{\text{used}},
T_{\text{tool}},
R_{\text{repeat}},
N_{\text{failure}},
D_{\text{task}}
)
$$

超过 threshold：

```text
pressure > 0.7
```

runtime 自动：

```text
checkpoint project cognition
        ↓
close / fork session
        ↓
recompile context
        ↓
continue
```

不需要 Agent 自己说：

> “我的上下文好像太长了。”

这非常重要。

因为让 LLM 自己判断：

> “我现在的 cognitive state 是否已经劣化？”

本身就非常不可靠。

---

# 9. 同样，compact 也不应该只是「把聊天记录摘要」

Pi 现在提供 `compact()`，并允许 custom compaction instructions。([GitHub](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/sdk.md?utm_source=chatgpt.com))

这是很好的 primitive。

但 Research Harness 可以完全重写 compact 的语义。

不是：

```text
100k conversation
       ↓
LLM summary
       ↓
10k conversation
```

而是：

```text
trajectory
    │
    ├─ decisions ──────→ Decision Store
    ├─ observations ───→ Evidence Store
    ├─ artifacts ──────→ Artifact Store
    ├─ failed routes ──→ Experiment Memory
    ├─ task state ─────→ Task Graph
    └─ chatter ────────→ discard
```

也就是说：

> **Compaction 应该是一种 state commit，而不是 text summarization。**

这个我认为特别关键。

---

# 10. 这里 ROS 又给了一个非常漂亮的启示：Message ≠ State

ROS 系统不会说：

> “我要重启导航节点，所以我要把它过去收到过的每一条 `/scan` 消息重新播放一遍才能理解环境。”

通常有：

```text
current map
current pose
parameters
world state
```

节点启动之后读取**当前状态**。

Agent 也应该一样。

新 Session 不应该 replay：

```text
2000条 tool call
300条 assistant reasoning
150个 bash output
```

而应该读取：

```text
current research state
```

只有在需要 provenance 时才回溯历史 event。

这就自然得到：

```text
               Event Log
                   │
                   │ history
                   ↓
State Store ← Projector
    │
    │ current state
    ↓
Context Compiler
    │
    ↓
New Agent Session
```

这其实开始有点像：

> **Event Sourcing + ROS + Actor Model + LLM Harness**

而我认为这比单独 Blackboard 强很多。

---

# 11. 所以我现在甚至不主张简单的 Blackboard

Blackboard 有个问题：

```text
大家往一个共享池里写东西
```

久而久之 Blackboard 本身又会变成污染源。

更合理的可能是：

```text
                     Event Log
                         │
          ┌──────────────┼───────────────┐
          ↓              ↓               ↓
      Task View      Research View   Artifact View
          │              │               │
          └──────────────┼───────────────┘
                         ↓
                   Context Compiler
```

也就是：

> **one truth, multiple views。**

不同 Agent 根本看不到所有东西。

Scientist：

```text
goal
hypotheses
evidence
papers
```

Engineer：

```text
goal
experiment contract
code
test
failure
```

Reviewer：

```text
claim
evidence
artifact
reproducibility
```

这就从结构上限制 context pollution。

---

# 12. Agent 通信也应该分两种：Signal 和 Payload

这也是 ROS 思路真正有用的地方。

Agent A 发现实验结束：

不应该：

```text
A → B:
"我刚刚进行了如下长达7000 token的实验……
首先我打开……
然后……
最后……"
```

应该：

```text
experiment.completed {
    experiment_id: E42
    result: artifact://E42/result
    hypothesis: H7
}
```

这叫 **Signal**。

B 如果真的需要内容：

```text
artifact.get(E42/result)
```

这才获得 Payload。

因此：

$$
Communication
=
Signal + Lazy\ Payload
$$

而不是：

$$
Communication
=
Context\ Dump
$$

这一点对多模型尤其重要。

---

# 13. 我认为 QoS 甚至真的可以借鉴，但改成 Context QoS

ROS 里的 QoS 有 durability、reliability、history 等概念。

Agent Harness 可以重新解释：

```text
event: test.stdout
retention = ephemeral
priority = low
context = never-by-default

event: architectural.decision
retention = project
priority = critical
context = always

event: hypothesis.rejected
retention = project
priority = high
context = task-dependent

event: heartbeat
retention = none
context = never
```

这就很有意思了。

也就是说不是：

> 所有 Agent 消息都进入 history。

而是每类信息都有自己的：

```text
Persistence QoS
Context QoS
Delivery QoS
```

这其实可能成为一个真正新的抽象。

---

# 14. 多模型之后，Agent Registry 也会变成必需组件

你的“我不想使用单一模型”非常重要。

这意味着 runtime 必须知道：

```text
GPT
  coding        0.94
  long-context  0.85
  cost          ...
  latency       ...

Claude
  review        ...
  theory        ...

Gemini
  retrieval     ...
  multimodal    ...
```

当然实际不能这么粗暴静态打分，但 conceptual model 是：

$$
a^*,m^*
=
\arg\max_{a,m}
U(task,a,m\mid budget,state)
$$

所以：

```text
task.created
     ↓
Task Classifier
     ↓
Router
 ┌───┼──────┐
 ↓   ↓      ↓
GPT Claude Gemini
```

这不是 subagent。

这是**heterogeneous agent runtime**。

而 AdaptOrch 等近期工作也在把 orchestration topology 本身作为独立优化变量，区分 parallel、sequential、hierarchical、hybrid，而不是固定一种 Agent workflow。([arXiv](https://arxiv.org/abs/2602.16873?utm_source=chatgpt.com))

---

# 15. 我现在认为最重要的架构边界已经出来了

我们不要：

```text
User
 ↓
Super Agent
 ├─ tool
 ├─ tool
 ├─ tool
 └─ sometimes subagent
```

而应该：

```text
                        USER
                         │
                         ↓
                  Research Runtime
                         │
        ┌────────────────┼────────────────┐
        │                │                │
   Task Engine      State Engine      Context Engine
        │                │                │
        ├──────── Event / Action Bus ─────┤
        │                │                │
        ↓                ↓                ↓
     Router          Scheduler      Cache Manager
        │                │
        └─────────┬──────┘
                  │
       ┌──────────┼──────────┐
       ↓          ↓          ↓
     Node A     Node B     Node C
      Pi          Pi         Pi
     GPT        Claude     Gemini
       │          │          │
       └──────────┼──────────┘
                  ↓
            Artifact Store
```

注意：

### LLM 不再是最外层 loop。

**Runtime 才是最外层 loop。**

我认为这才是你真正想做的东西。

---

# 16. ROS 哪些要拿，哪些不要拿？

这一点现在反而可以很明确。

| ROS 思想 | 是否拿 | Agent Harness 对应 |
|---|---:|---|
| Node | **拿** | Pi AgentSession / model worker |
| Topic/pub-sub | **拿** | typed event |
| Service | **拿** | artifact/query/state request |
| Action | **强烈拿** | long-running research task |
| Action cancel/preempt | **强烈拿** | 停止错误路线 |
| Lifecycle | **强烈拿** | spawn/warm/suspend/restart |
| Namespace | **拿** | project/branch/experiment |
| introspection graph | **强烈拿** | 谁在干什么、依赖什么 |
| QoS 思想 | **拿，但重定义** | context/persistence/delivery QoS |
| DDS | 不拿 | 完全没必要 |
| realtime transport | 不拿 | 不是核心问题 |
| discovery protocol | 暂时不拿 | registry 足够 |
| binary serialization | 不重要 | JSON/schema 足够 |

因此我现在不会说：

> “做 ROS 会过度设计。”

我会说：

> **复制 ROS 是过度设计；提取 ROS 的 runtime semantics 完全不是。**

---

# 17. 而且已经有研究开始接近你说的痛点，但还没有把它统一起来

有几个方向非常值得我们盯：

**MemFlow** 的核心论点就是：不要让有限能力模型自己在开放 loop 里管理 memory operations，而是把 memory planning 外部化成 router + deterministic context preparation；论文称这种 route-then-compile 能显著减少 noisy context 和 tool-selection failure。([arXiv](https://arxiv.org/abs/2605.03312?utm_source=chatgpt.com))

**Governed Shared Memory** 更直接研究 multi-agent shared memory，指出 stale propagation、contradiction persistence、provenance collapse 等系统问题，并主张 scoped retrieval、temporal supersession、provenance tracking 等显式 primitives。([arXiv](https://arxiv.org/abs/2606.24535?utm_source=chatgpt.com))

而 2026 年关于 agent infrastructure 的综述已经明确用 **externalization** 描述这个趋势：memory externalize state，skills externalize procedure，protocol externalize interaction structure，harness 负责把这些东西组合起来。([arXiv](https://arxiv.org/abs/2604.08224?utm_source=chatgpt.com))

你的思路可以比这些再往前一步：

> **externalize not only memory, but control.**

也就是：

```text
Delegation
Scheduling
Session lifecycle
Context reconstruction
Model routing
Communication
```

全部从 LLM cognitive responsibility 中拿出来。

我认为这才是最大的东西。

---

# 18. 所以现在这个项目的核心命题，我会改成一句非常明确的话

不是：

> Build a multi-agent system for scientific research.

而是：

> **Build an externalized cognitive runtime in which LLM agents are disposable compute nodes, while research state, delegation, communication and context are managed outside model context.**

中文就是：

> **把 Agent 从“整个系统”降级为可替换的认知计算节点，把长期认知、调度、通信与上下文管理提升为 Harness Runtime 的一等公民。**

这一下，你刚才列出来的几个痛点全部落到了同一套架构里：

```text
忘记 subagent
→ delegation externalization

工具调用越来越多
→ context pressure + runtime preemption

compact 差
→ semantic state commit

session 污染
→ disposable session

新 session 不理解项目
→ project cognition persistence

多模型
→ heterogeneous node registry

多 Agent 通信
→ typed event/action bus

通信污染 context
→ signal/payload separation

cache 命中
→ context compiler + stable views
```

我现在反而觉得，**这比“做一个面向科研的 Pi 插件”大得多，也更有意思**。Pi 最适合成为最底下的 agent kernel，而不是架构本身。([GitHub](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/sdk.md?utm_source=chatgpt.com))

而且从论文角度，真正可能形成贡献的也不是“我们用了多个 Agent”，而是这套 **externalized control + persistent cognition + context-compiled heterogeneous agent runtime**。这和你最初从 ROS 得到的直觉实际上是一致的，只是现在已经能说清楚：我们真正要借 ROS 的，不是通信协议，而是**把系统控制权从单个智能节点手里拿走**。

---
Powered by [AI Exporter](https://saveai.net)