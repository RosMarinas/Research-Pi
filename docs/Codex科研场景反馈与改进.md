> From: https://chatgpt.com/c/6a7970b7-5238-83ee-b277-59e782458ecd

# you asked

message time: 2026-08-10 14:35:24

感觉codex像乌龟一样，畏畏缩缩，每次只选择小步小步进行迭代，约束太紧，一碰壁就回头。这在开发时固然是好的，但是我使用codex主要是面向科研场景，需要快速迭代，需要快速回头，需要敢迈大步子，需要敢做出大的跃迁。是否有相关用户反馈/吐槽？应该如何改进？

---

# chatgpt response

你描述的不是“性能慢”，而是 **agent 的策略偏保守：局部最优、小步验证、强回滚倾向、遇到不确定性先停**。我会把它拆成两部分查：一是这是不是 Codex 用户里普遍出现的反馈；二是现在能不能通过 Codex 的配置、`AGENTS.md` 和工作流把它调成更适合科研的“高探索性模式”。

我查到的反馈和你的体感非常接近，而且不只是“它爱确认”这么简单：有人直接反馈 **Codex 偏向 workaround 而不是 root-cause fix**、反复 incremental patching；也有人反馈大任务会提前停下、需要手动输入 `continue`，甚至会以并不存在的“session time limit”为理由拒绝大重构。

更关键的是，我觉得你真正要改的不是单纯把 `reasoning effort` 拉高，而是把 **Codex 的优化目标从“低风险完成一次代码修改”改成“单位时间最大化科研信息增益”**。这两种 agent policy 本质上不是一回事。

有，而且和你的描述高度重合。**这更像 Codex 当前 agent policy 与科研开发范式之间的错配，而不是单纯“模型不够聪明”。**

在 OpenAI 官方 Codex GitHub 里，已经能找到很直接的用户反馈：有人专门开 issue 说 Codex 最近倾向于 **workaround 而不是 root-cause fix**，评论里甚至直接说 incremental patching 经常变成死胡同；也有人反馈 Codex 在长任务中提前停止，明明目标没完成却开始汇报进度，需要用户不断输入 `continue`；还有用户遇到 Codex 拒绝大型重构或训练任务，因为它自行假设存在“session time limitation”。([GitHub](https://github.com/openai/codex/issues/10169?utm_source=chatgpt.com))

所以你说它像“乌龟”，这个抽象其实挺准确：

> **Codex 默认更像一个谨慎的软件工程师，而不是一个高风险容忍度的科研实验员。**

### 为什么科研场景特别容易觉得它“畏畏缩缩”

传统软件工程 agent 的隐式 objective 大概是：

$$
\max \; P(\text{正确完成修改})
-\lambda_1 P(\text{破坏现有系统})
-\lambda_2 \text{diff size}
-\lambda_3 \text{未经验证的假设}
$$

所以它天然喜欢：

`发现问题 → 小修 → test → 小修 → test → 再观察`

但科研开发真正想优化的往往是：

$$
\max \frac{\text{information gain}}{\text{wall-clock time}}
$$

也就是：

`提出假设 → 做足够大的干预 → 快速证伪 → 扔掉 → 换路线`

失败本身并不昂贵。**花 20 分钟沿着错误方向“安全地修补”反而比 3 分钟做一个激进实验然后发现路线完全错误更加昂贵。**

这正是两种工作范式的冲突。

OpenAI 自己最新的 GPT-5.6 prompting guidance 其实也在强调一件很相关的事：要明确告诉模型 **autonomy boundary**；对读取文件、修改 scope 内代码、运行非破坏性测试之类的本地操作，可以授权它自行继续，只把 external write、destructive action、重大 scope expansion 留给用户确认。换句话说，很多“龟缩”行为本来就应该通过 instruction policy 消掉。([OpenAI Developers](https://developers.openai.com/api/docs/guides/latest-model?utm_source=chatgpt.com))

---

## 我建议不要简单告诉 Codex“大胆一点”

这句话太模糊。

真正有效的是修改它的**搜索策略**。

你可以把科研 Codex 定义成三阶段：

$$
\boxed{\text{Explore} \rightarrow \text{Leap} \rightarrow \text{Falsify}}
$$

**Explore** 不是慢慢修，而是快速建立 2–4 个相互竞争的解释。

例如模型 loss 不下降：

传统 Codex：

> 学习率是不是有问题？  
> 改 1e-4 → 5e-5。  
> 跑一下。  
> 还是不好。  
> 再看看 gradient clipping……

科研 Codex：

> H1：数据 pipeline 错。  
> H2：目标函数存在退化解。  
> H3：梯度根本没流进目标模块。  
> H4：representation 本身不可预测。

然后设计**最大区分度实验**。

比如直接：

- 32 个样本强行 overfit；
- 把目标换成 oracle target；
- 去掉 70% 架构；
- 绕过某模块；
- 打印完整 gradient / activation statistics。

实验如果炸了，无所谓。

我们真正得到的是：

$$
H_1,H_2,H_3,H_4
\rightarrow
\cancel{H_1},\cancel{H_3}
\rightarrow
H_2/H_4
$$

这才是科研速度。

---

### 第二个关键变化：允许“大跃迁”，但让回滚极其便宜

这里我会反过来利用 Git。

不是：

> 为了避免破坏，所以每次改 20 行。

而应该是：

> **因为可以廉价 rollback，所以允许一次改 1000 行。**

也就是说把风险隔离放到环境层：

`main / stable branch`

↓

`research worktree / experiment branch`

↓

**随便折腾**

↓

结果好 → 保留

结果坏 → 整个实验扔掉

这样 agent 不需要在每一个局部 decision 上畏手畏脚。

这也是我认为 Codex 最应该改变的一点：

$$
\text{Safety by conservative actions}
$$

转变成

$$
\boxed{\text{Safety by reversible environments}}
$$

前者让 agent 不敢行动；后者让 agent **大胆行动，但损失有界**。

---

## 你可以直接给 Codex 一个“科研模式”的 AGENTS.md

我建议不要把全局 `~/.codex/AGENTS.md` 全部改成这个，因为正常工程项目仍然需要保守策略。

科研 repo 根目录单独放一个。

下面这个版本我会比较推荐：

**Document Title: **

# Research Development Mode

This repository is used primarily for rapid scientific research and experimentation, not conservative production software development.

## Primary objective

Optimize for **information gain, hypothesis elimination, and iteration speed**, not for minimizing diff size or preserving the current implementation.

A failed experiment that clearly falsifies a hypothesis is valuable.

Do not spend excessive time incrementally patching a weak approach merely because it is the smallest or safest change.

## Autonomy

For in-scope local research work, proceed autonomously.

You may without asking:

- inspect arbitrary repository files;
- modify, refactor, replace, or temporarily bypass existing implementations;
- create experimental scripts and prototypes;
- run tests, benchmarks, training/debug runs, and diagnostic programs;
- change multiple related modules when required by the hypothesis;
- discard failed experimental implementations;
- create isolated experiment branches/worktrees when useful.

Ask the user only when:

- an action is destructive or difficult to reverse;
- it affects external systems or data;
- important information cannot be discovered from the repository or experiments;
- two alternatives encode genuinely different research objectives rather than implementation choices.

Do not stop merely to give a progress update when useful work can continue.

## Research strategy

When the cause of a problem is uncertain, do not immediately commit to the first plausible explanation.

Form multiple competing hypotheses when appropriate.

Prefer experiments that maximally distinguish between hypotheses.

Optimize experiments for:

1. information gained;
2. hypotheses eliminated;
3. time to result;

rather than for resemblance to the final production implementation.

Use deliberately simplified, extreme, or diagnostic experiments when they can answer a question faster.

Examples include tiny-set overfitting, oracle inputs, module bypasses, synthetic data, ablations, frozen components, exaggerated parameter settings, and temporary architectural simplifications.

## Large changes

Do not assume that the smallest patch is preferable.

If evidence suggests the abstraction, architecture, training objective, or experimental design is wrong, consider replacing it directly rather than accumulating workarounds.

Large refactors and throwaway prototypes are acceptable when they test an important hypothesis faster.

Prefer one coherent large experiment over many low-information micro-patches.

## Failure policy

A failed command or experiment is evidence, not a reason to retreat automatically.

When something fails:

1. inspect the failure;
2. update the current hypotheses;
3. determine whether the failure falsifies the approach or only the implementation;
4. continue with the highest-information next experiment.

If essentially the same fix has failed twice, do not blindly attempt a third incremental variant. Reconsider the underlying assumption and try a materially different approach.

## Parallel exploration

When several hypotheses can be investigated independently, explore them in parallel when practical.

Do not force independent research questions into a single sequential path.

After parallel exploration, compare the evidence and aggressively prune weak directions.

## Validation

Distinguish between:

- exploratory evidence;
- reproducible experimental evidence;
- production-quality implementation.

During exploration, favor speed and discriminative power.

Once an approach is shown to work, then clean it up, simplify it, add tests, and make it robust.

Do not prematurely productionize an idea whose scientific validity has not yet been established.

## Completion criterion

Do not treat code modification itself as completion.

For research tasks, completion means that the requested question has been materially answered, a hypothesis has been tested, or the experimental result is sufficiently clear to determine the next research decision.

Report negative results and discarded approaches explicitly; they are part of the research output.

这里最重要的其实不是“be bold”，而是其中几个 policy：

**“same fix failed twice → change hypothesis”**

**“prefer discriminative experiments”**

**“large refactor is allowed”**

**“negative result counts as output”**

**“do not productionize before scientific validity”**

这些会明显改变 agent trajectory。

---

## 而且我会把 Codex 配置也分成“工程”和“科研”两套

当前 Codex 的配置 schema 已经支持控制 reasoning effort、approval policy、sandbox、subagent 默认模型和 subagent 并发数量；multi-agent 本身目前也已经进入 Codex 的能力体系。([GitHub](https://github.com/openai/codex/blob/main/codex-rs/core/config.schema.json?utm_source=chatgpt.com))

对于科研，我倾向于：

**主 agent：Sol + xhigh/max**

负责：

$$
\text{提出假设}+\text{实验设计}+\text{结果综合}
$$

**subagents：Terra/Sol，medium/high**

分别去：

$$
H_1,H_2,H_3,H_4
$$

这样就不是一只乌龟顺着一条路径：

```text
H1
 ↓
失败
 ↓
修 H1
 ↓
失败
 ↓
再修 H1
```

而变成：

```text
             ┌─ H1 ─ experiment A ─┐
Question ────┼─ H2 ─ experiment B ─┼─ evidence ─ hypothesis update
             ├─ H3 ─ experiment C ─┤
             └─ H4 ─ experiment D ─┘
```

**这个 topology 本身就比“把 reasoning effort 调高”重要得多。**

GPT-5.6 Sol 现在在 Codex 中已经支持到 `max`，Codex 还提供 `ultra`；OpenAI 将 Sol 定位为 hardest quality-first coding/reasoning workflow 的旗舰模型。([OpenAI](https://openai.com/index/gpt-5-6/?utm_source=chatgpt.com))

但我反而**不建议无脑 Ultra**。近期 Codex GitHub 已经有人反馈 Ultra 会在一些简单任务中过度生成 subagents，导致大量额外计算；所以科研场景更好的方式通常是 **你定义何时 fan-out，以及 fan-out 针对哪些竞争假设**，而不是让 agent 自己无限 swarm。([GitHub](https://github.com/openai/codex/discussions/32065?utm_source=chatgpt.com))

---

## 最终我会把科研 Codex 的行为总结成一句话

普通 Codex 的隐含规则是：

> **先保护已有代码，再尝试解决问题。**

你真正需要的是：

> **先快速判断想法对不对；想法对了，再保护代码。**

也就是把：

$$
\boxed{\text{Code-first}}
$$

变成：

$$
\boxed{\text{Hypothesis-first}}
$$

这会产生非常大的行为差异。

尤其是你这种大量涉及模型架构、world model、VLA、表示学习、实验验证的工作，**“修代码”其实往往根本不是主任务；代码只是用来 interrogate hypothesis 的实验仪器。** 如果 Codex 把“保持代码库稳定”当最高目标，它自然会越来越像乌龟。([GitHub](https://github.com/openai/codex/issues/23481?utm_source=chatgpt.com))

我认为最值得进一步做的是，干脆给你的 `~/.codex/` 做一套完整的 **Research Mode**：不仅有上面的 `AGENTS.md`，再配 `config.toml`、research-specific skills，以及一个 `experiment → evidence → hypothesis update → next experiment` 的工作流。这样不是靠每次 prompt 骂它“大胆一点”，而是从 harness 层把 Codex 从“软件工程 agent”改造成“科研 agent”。

---

# you asked

message time: 2026-08-10 14:45:15

可能还是要做一些平衡，比如“same fix failed twice → change hypothesis”这里需要区分是实现错误还是路线错误，因为Agent有时候会错误的写错代码（像人一样），因为代码写错了导致了错误的结果就得不偿失了，所以我们需要平衡好。此外，我还有如下问题：

1. 如何在codex的整个harness流程中进行约束？是否有相关的建议？
2. 你提到有一个Research Mode，这看起来不错，但是有时候需要排查一些小问题/做开发，需要开发的mode，那么，是否有什么工具可以直接一键在两个模式之间切换呢？（skill显然不行，因为skill在harness的优先级低于system prompt）

---

# chatgpt response

你这个修正很关键：科研模式不能把“失败”直接解释为“假设失败”，而应该显式区分 **implementation failure / experiment invalidity / hypothesis failure**。我先把 Codex 目前官方支持的 harness 控制面、配置层级和可切换机制核实一下，再给你一个能落地的“双模式 + 失败判别”设计。

已经核实到一个很适合你需求的机制：**Codex 现在原生支持 `--profile`，而且新版（0.134.0+）是独立的 `~/.codex/<profile>.config.toml` 文件。** 这比 Skill 合适得多，因为 profile 不只是切模型/权限，也能切 `developer_instructions`；后者在 Codex prompt 里是 **developer role**，而 `AGENTS.md` 是 user-role guidance。

所以“双模式”完全可以做成 `codex --profile research` / `codex --profile dev`，甚至 shell alias 成 `cxr` / `cxd`。关键是怎么把“科研大胆”和“实验有效性门禁”放到正确的 harness 层。

对，我会把之前那条改掉。**真正应该触发路线切换的不是“失败次数”，而是“经过有效性验证后的反证次数”。** 代码写错、实验脚本写错、数据管线错、metric 算错，这些都不能算 hypothesis failure。

从 Codex 现在的 harness 结构看，你其实已经可以做出一个相当干净的 **Research / Dev 双模式系统**，而且不必靠 Skill。Codex 当前把 `model_instructions_file`/内置 base instructions 放在 system 层，把 `developer_instructions` 放在 developer 层，再把 `AGENTS.md`、Skills 等聚合成 user instructions；优先级是 system > developer > user。([OpenAI](https://openai.com/index/unrolling-the-codex-agent-loop/))

## 先解决“实验失败 ≠ 路线失败”

我建议 Research Mode 不使用：

```text
same fix failed twice → change hypothesis
```

而改成：

```text
repeated implementation failure
    → re-audit implementation

validated contradictory evidence
    → reconsider hypothesis
```

更严格一点，可以把一次失败分为四类：

$$
F\in
\{
F_{\text{env}},
F_{\text{impl}},
F_{\text{exp}},
F_{\text{hyp}}
\}
$$

其中：

- `environment failure`：依赖、CUDA、路径、权限、OOM 等；
- `implementation failure`：代码没有实现设计意图；
- `experiment invalidity`：实验本身不能回答问题，例如 baseline 不一致、数据泄漏、metric 错误；
- `hypothesis failure`：实现和实验都通过 validity check，但观测结果仍然与假设预测冲突。

**只有最后一种才应该显著更新研究方向。**

从统计上讲也很自然。你真正希望更新的是：

$$
P(H\mid E,V=1)
$$

其中 $V$ 表示“实验有效”。

如果连 $V=1$ 都无法确认，那么：

$$
E=\text{negative result}
$$

并不构成对 $H$ 的可靠反证。

所以 Research Agent 应该有一个非常重要的原则：

> **Negative result is scientific evidence only after the experiment passes a validity gate.**

这个 gate 不需要搞得特别官僚。对于 ML/世界模型研究，通常检查几个最有信息量的 sanity checks 就够了，例如 tiny-set overfit、baseline reproduction、目标 code path 确实被执行、gradient/parameter 确实更新、metric 已用简单 case 验证。

于是路线就变成：

```text
提出 H
  ↓
实现 experiment
  ↓
运行
  ↓
结果异常
  ↓
Validity Gate
  ├── FAIL → implementation / experiment debugging
  │
  └── PASS → scientific evidence
                  ↓
             update H
```

这比“失败两次就换路线”稳健很多。

---

# 1. 我会怎样约束整个 Codex harness

最重要的一点是：**不要把所有约束都塞进 AGENTS.md。**

Codex 现在实际上已经有相当完整的分层控制面。配置值的优先级目前是：CLI override > project `.codex/config.toml` > profile > `~/.codex/config.toml` > system config > defaults。与此同时，prompt 内部又有 system > developer > user 的角色优先级。([OpenAI Developers](https://developers.openai.com/codex/config-basic))

我会把它组织成下面这一个层级体系：

| 层 | 放什么 | Research / Dev 是否不同 |
|---|---|---|
| Codex base instructions | Codex 自己的 agent loop、安全、工具原则 | **不要动** |
| `developer_instructions` | agent 的总体行为策略 | **不同** |
| Profile config | reasoning、permissions、subagents 等 | **不同** |
| Project `.codex/config.toml` | 项目环境、工具和固定配置 | 通常相同 |
| `AGENTS.md` | repo 的事实、规范、不变量 | **相同为主** |
| Skills | 特定任务 procedure | 按需调用 |
| Hooks | deterministic enforcement / validity gate | 可部分不同 |
| Rules / sandbox | 真正的执行边界 | 通常相同或 Research 略宽 |

这里我特别建议：**Research / Dev 的差异主要放在 `developer_instructions`，不要放在 AGENTS.md。**

因为官方现在明确支持：

```toml
developer_instructions = """
...
"""
```

它作为额外的 developer-role instructions 注入 session；而 AGENTS.md 属于项目 guidance/user instruction。([OpenAI Developers](https://developers.openai.com/codex/config-reference))

这正好解决你说的：

> skill 在 harness 中优先级太低。

是的。

**Skill 应该定义“怎么做一个特定 workflow”，不应该定义“这个 agent 是什么性格/优化目标”。**

---

## Research Mode 最核心的 developer policy

我会把它压缩成几个原则，而不是写几千行 prompt：

```text
Optimize for research information gain and iteration speed,
not minimum diff size.

Distinguish:
- implementation failure
- experimental invalidity
- hypothesis failure

Never reject or substantially revise a hypothesis solely because
an implementation failed.

Before treating a negative result as scientific evidence, establish
that the implementation and experiment are sufficiently valid.

When implementation validity is uncertain, debug or construct
sanity checks before drawing scientific conclusions.

Once validity is established, prefer high-information experiments,
including large architectural changes, ablations, oracle experiments,
and throwaway prototypes.

Do not continue incremental patching when evidence indicates that
the underlying abstraction is wrong.

Do not productionize an approach before establishing that the
research idea itself works.
```

注意其中故意没有：

```text
always make large changes
```

因为那又会从一个极端跑到另一个极端。

真正想实现的是：

$$
\boxed{
\text{step size}
\propto
\text{epistemic confidence}
\times
\text{expected information gain}
}
$$

知道问题在哪里时，大步走。

不知道问题在哪里时，先做诊断实验。

---

# 进一步：把“实验有效性”从 Prompt 变成 Harness 机制

这是我觉得最好玩的部分。

Codex 现在的 **Hooks 已经 Stable**，支持：

`SessionStart / PreToolUse / PostToolUse / UserPromptSubmit / Stop / SubagentStart / SubagentStop ...`

其中 `PreToolUse` 可以阻止或改写 shell/file/MCP 等 tool call；`PostToolUse` 可以检查工具结果并向模型注入 developer context；`Stop` 甚至可以在 Codex 准备结束任务时告诉它“还不能结束，继续做 X”。([OpenAI Developers](https://developers.openai.com/codex/hooks))

所以可以做一个很轻量的 **Research Validity Gate**。

例如 agent 做完一个实验，准备说：

```text
实验说明 JEPA predictor 这条路线不行。
```

`Stop` hook 检查本轮有没有记录：

```text
hypothesis: H3

result:
  loss_not_decreasing

implementation_validity:
  tiny_overfit: PASS
  gradients_present: PASS
  target_alignment: PASS

experiment_validity:
  baseline_reproduced: PASS
  metric_sanity: PASS

evidence_status:
  VALID_NEGATIVE
```

如果没有，就返回：

```text
Do not interpret the negative result as evidence against the hypothesis yet.
Implementation/experiment validity has not been established.
Perform the minimum useful validity checks first.
```

Codex 的 `Stop` hook 官方支持阻止本轮结束并自动生成 continuation prompt。([OpenAI Developers](https://developers.openai.com/codex/hooks))

这就非常有意思了：

**Prompt 告诉 agent 应该严谨。**

**Hook 则阻止它在不严谨的时候下结论。**

这才是真正意义上的 harness engineering。

当然，Hooks 官方也明确提醒：某些特殊工具路径可能绕过默认 hook path，所以它应该被看作 guardrail，而不是绝对安全边界。([OpenAI Developers](https://developers.openai.com/codex/hooks))

---

# 我还会引入一个独立 Verifier Agent

这也能解决你说的：

> Agent 自己代码写错了，却把失败归因于研究思路。

让同一个 agent：

```text
提出 H
→ 写代码
→ 运行
→ 判断自己代码有没有写错
→ 判断 H 是否成立
```

实际上存在非常严重的 **self-confirmation / self-diagnosis coupling**。

可以让另一个 subagent 只负责：

```text
Research Verifier
```

职责非常窄：

```text
Do not redesign the research direction.

Determine whether the current experiment actually implements
the stated hypothesis.

Check:
- implementation fidelity
- execution path
- data flow
- loss/metric correctness
- baseline comparability
- obvious confounders

Return:
VALID
IMPLEMENTATION_INVALID
EXPERIMENT_INVALID
UNCERTAIN
```

现在 Codex 已正式支持自定义 subagents；每个 agent 都可以拥有独立的 `developer_instructions`、模型、reasoning effort、sandbox 等设置。官方也建议 custom agents 应该 narrow and opinionated。([OpenAI Developers](https://developers.openai.com/codex/subagents))

于是科研流程变成：

```text
             ┌──────── Builder ────────┐
Hypothesis ──┤                         ├── Experiment
             └─────────────────────────┘
                              │
                              ▼
                     independent verifier
                              │
               ┌──────────────┴──────────────┐
               │                             │
            INVALID                        VALID
               │                             │
        fix implementation              use result
                                             │
                                             ▼
                                      update hypothesis
```

这个架构我非常推荐。

它相当于把：

> “实验失败了吗？”

和

> “假设失败了吗？”

拆成了两个 inference problem。

---

# 2. Research Mode / Dev Mode 能不能一键切换？

**现在可以，而且官方已经提供了几乎就是为这个问题准备的机制：Profiles。**

截至当前 Codex，运行：

```bash
codex --profile research
```

会首先加载：

```text
~/.codex/config.toml
```

再加载：

```text
~/.codex/research.config.toml
```

新版 Codex `0.134.0+` 已经改成这种独立 profile 文件形式，而不是以前的 `[profiles.research]` 写法。([OpenAI Developers](https://developers.openai.com/codex/config-advanced))

所以可以：

```text
~/.codex/
├── config.toml
├── research.config.toml
├── dev.config.toml
├── agents/
│   └── research-verifier.toml
└── ...
```

然后：

```bash
codex --profile research
codex --profile dev
```

---

## research.config.toml

例如：

```toml
model = "gpt-5.6"
model_reasoning_effort = "xhigh"

approval_policy = "on-request"
sandbox_mode = "workspace-write"

developer_instructions = """
You are operating in RESEARCH MODE.

Optimize for information gain, hypothesis discrimination, and rapid
iteration rather than minimizing diff size.

Treat implementation failure, experimental invalidity, and hypothesis
failure as distinct categories.

Never reject a hypothesis merely because an implementation failed.

Before interpreting a negative result as scientific evidence, establish
reasonable implementation and experimental validity.

Once validity is established, take large experimental steps when they
provide substantially more information than incremental patches.

Throwaway implementations, ablations, architectural replacement,
oracle experiments, and aggressive simplification are acceptable.

Avoid premature productionization.
"""

[agents]
enabled = true
max_concurrent_threads_per_session = 6
```

当前配置确实支持 `model_reasoning_effort`、sandbox/approval 和 multi-agent 并发等这些控制项。([OpenAI Developers](https://developers.openai.com/codex/config-reference))

---

## dev.config.toml

则完全可以变回：

```toml
model = "gpt-5.6"
model_reasoning_effort = "high"

approval_policy = "on-request"
sandbox_mode = "workspace-write"

developer_instructions = """
You are operating in DEVELOPMENT MODE.

Optimize for correctness, maintainability, minimal regression risk,
and compatibility with the existing architecture.

Prefer understanding the root cause before editing.

Prefer focused, reviewable changes unless a larger refactor has a
clear engineering justification.

Preserve existing APIs and behavior unless the task explicitly
requires changing them.

Run relevant tests after changes and do not treat a workaround as a
completed fix when the underlying defect remains.
"""
```

这里 Research 和 Dev **不是“胆大 vs 胆小”**。

而是：

$$
Research:
\quad
\max \frac{\text{information gain}}{\text{time}}
$$

$$
Development:
\quad
\max
\frac{\text{correctness}\times\text{maintainability}}
{\text{regression risk}}
$$

这是两个完全不同的 utility function。

---

# 然后把它真正变成“一键”

如果你用 bash/zsh：

```bash
alias cxr='codex --profile research'
alias cxd='codex --profile dev'
```

之后：

```bash
cxr
```

就是科研。

```bash
cxd
```

就是开发。

甚至可以：

```bash
alias cx='codex --profile research'
```

把科研设成你个人默认。

---

## 一个需要注意的地方：Profile 是“session 启动模式”

Codex 的 instruction chain 是 session 启动时构造的；`AGENTS.md` 等 guidance 也是每次 run/session 启动时发现和合并。Profile 同样通过 `--profile` 在启动时选中。([OpenAI Developers](https://developers.openai.com/codex/guides/agents-md))

所以我**不建议尝试在同一个长 thread 中：**

```text
/research
/dev
/research
```

不停切。

即使自己通过 slash command 模拟，也会存在旧 conversation trajectory 对新策略的污染。

更干净的是：

```text
Research thread
Research thread
Research thread

Dev thread
Dev thread
```

要换优化目标，就开一个新的 session。

---

# 如果你想切得更彻底：双 CODEX_HOME

Profiles 已经足够覆盖 80–90% 的需求。

但如果以后真的发现：

> 不，我希望 Research 和 Dev 连全局 AGENTS、hooks、agent definitions、配置乃至一些本地状态都彻底隔离。

那还有一个更强的办法：

```bash
CODEX_HOME=~/.codex-research codex
```

vs

```bash
CODEX_HOME=~/.codex-dev codex
```

官方文档明确说明 Codex 的默认 `CODEX_HOME` 是 `~/.codex`，配置和其他本地 state 都放在这里；global `AGENTS.md` 的发现也基于 `CODEX_HOME`。([OpenAI Developers](https://developers.openai.com/codex/config-advanced))

于是可以：

```bash
alias cxr='CODEX_HOME="$HOME/.codex-research" codex'
alias cxd='CODEX_HOME="$HOME/.codex-dev" codex'
```

这相当于两个独立的 Codex harness。

我目前反而建议**先不要做到这么重**。

---

# 我认为最终最合理的架构

不是两个完全不同的 Codex，而是：

```text
                    Codex Base Harness
                           │
          ┌────────────────┴────────────────┐
          │                                 │
   Shared invariant                    Shared project
   AGENTS.md / Rules                    knowledge
          │                                 │
          └────────────────┬────────────────┘
                           │
                    Profile Selector
                           │
              ┌────────────┴────────────┐
              │                         │
         Research Mode              Dev Mode
              │                         │
   developer_instructions      developer_instructions
              │                         │
   hypothesis-first            correctness-first
   high information gain       regression-aware
   large experiments           focused changes
   validity gate               full tests
   verifier agent              reviewer agent
```

其中最重要的设计原则是：

> **模式改变的是“如何搜索解空间”，而不是改变基本正确性标准。**

Research Mode 不是：

> 写错代码也无所谓。

而应该是：

> **允许大胆改变假设、架构和实验，但对“实验到底测到了什么”反而要更加严格。**

换句话说：

$$
\boxed{
\text{Research Mode}
=
\text{high exploration}
+
\text{high epistemic rigor}
}
$$

而不是：

$$
\text{high exploration}
+
\text{low engineering rigor}
$$

这两个非常不一样。

实际上，我觉得我们已经可以把前面那个 `Research Development Mode` 重构掉了。下一版最值得做的不是继续堆“大胆一点”的 prompt，而是正式设计成 **Base Contract + Research Policy + Dev Policy + Research Verifier + Validity Gate** 五个部分。这样才真正是在改 Codex harness，而不是 prompt engineering。

---

# you asked

message time: 2026-08-10 14:50:25

帮我查查有没有类似的思路/仓库（面向科研）可供借鉴？是否有其他的harness工具同样适合自定义开发？（我之前听说Pi似乎不错）

---

# chatgpt response

我会分两条线查：一条是**已经把“科研迭代/假设—实验—验证”做进 agent loop 的仓库**，另一条是**像 Codex、Pi 这种可自己改 harness 的通用 coding agent**。重点看它们能不能改 system/developer prompt、工具循环、subagent、hooks/事件和 session 管理，而不只是“支持自定义 prompt”。

目前看，**Pi 确实非常值得你重点看**：它的设计哲学几乎就是“极薄的默认 harness + 把控制权还给用户”。它甚至刻意不内置 plan mode/subagent，而是让你通过 TypeScript extension 自己实现；同时允许项目级直接**替换整个 system prompt**，这比 Codex 的 profile/Skill 更接近你想做的“研究 agent operating system”。

科研侧我也找到一个非常贴近我们刚才讨论的东西：AIDE/AI-Scientist-v2 已经不是线性 `edit → run → fix`，而是把每个代码方案作为搜索树节点，用实验 metric 反馈决定扩展/剪枝；这实际上就是把“敢于分叉、允许失败、快速回头”做成了 harness 的搜索拓扑，而不是靠 prompt 要求模型大胆。

有，而且这次查下来，我觉得你的思路并不孤立。**最值得借鉴的不是某个“Research Mode prompt”，而是已经有一批项目开始把科研开发显式建模成不同于普通 SWE 的 agent loop。**

其中最贴近我们刚才讨论的，反而是 **Microsoft R&D-Agent、AIDE、MLEvolve**；而如果你想自己搭 harness，**Pi 是我目前最推荐你认真试的底座**。

## 一、和我们思路最接近的科研 Agent

| 项目 | 核心思想 | 和你需求的匹配度 | 我建议借鉴什么 |
|---|---|---:|---|
| **Microsoft R&D-Agent** | Research / Development 显式分离 | ★★★★★ | R/D 双角色、hypothesis→experiment→feedback |
| **AIDE** | 在“代码空间”做树搜索 | ★★★★★ | 大胆分叉、失败节点保留、回退而非小修 |
| **MLEvolve** | 多分支搜索 + memory + cross-branch fusion | ★★★★★ | exploration/exploitation、自适应大步/小步 |
| **AI Scientist v2** | Agentic tree search + experiment manager | ★★★★☆ | 实验树、并行研究路线 |
| **Agent Laboratory** | 人类研究者 + 专业 agent workflow | ★★★☆☆ | human-in-the-loop、阶段划分 |
| **MLAgentBench / MLE-bench** | 研究/MLE Agent benchmark | ★★★☆☆ | 将来评价你自己的 Research Harness |

这里有一个让我觉得很有意思的巧合：**R&D-Agent 已经明确把 Research Agent 和 Development Agent 分开了。** 它当前公开的一个配置就是 Research Agent 使用一个 reasoning model，而 Development Agent 使用另一个 coding model；官方描述也是为了缩短 loop，并把研究和实现两类工作结合起来。它的总体框架明确写成“提出 hypothesis → 设计 experiment → 实现代码 → 执行 → 根据 feedback 继续改进”。这基本就是我们刚才在讨论的思想，只不过你的目标更偏“通用科研 coding harness”。([GitHub](https://github.com/microsoft/rd-agent))

### AIDE 特别值得你读

AIDE 的核心非常符合你最开始对 Codex 的不满：

> 不要沿一条 trajectory 一直 incremental patch，而是把不同代码方案作为搜索树里的不同节点。

每个节点包含代码和实验 metric；模型可以 debug 当前节点，也可以从之前较好的节点产生新的分支，然后用 metric 引导搜索。AI Scientist v2 的实验部分实际上也建立在 AIDE 的 tree-search 思路之上。([GitHub](https://github.com/wecoai/aideml?utm_source=chatgpt.com))

所以普通 Coding Agent 是：

```text
code_0
  ↓ patch
code_1
  ↓ patch
code_2
  ↓ patch
code_3
```

而 AIDE 更接近：

```text
                    ┌─ code_1a ─ code_2a
code_0 ─────────────┤
                    ├─ code_1b ─ code_2b
                    │
                    └─ code_1c
```

**这恰恰解决“乌龟问题”的一半。**

失败不再意味着：

> 在当前代码上继续打补丁。

而可能意味着：

> 这个 branch 不行，回到祖先节点，从另一个方向走。

---

## 二、MLEvolve 比 AIDE 又进一步

MLEvolve 是我认为你应该重点读源码的另一个项目。它在 2026 年公开，目前用的是 **Progressive Monte Carlo Graph Search**，不仅保留多条研究路线，还加入了跨 branch 信息交换、全局 retrospective memory，以及从 exploration 逐渐转向 exploitation 的调度。([GitHub](https://github.com/InternScience/MLEvolve?utm_source=chatgpt.com))

这非常接近我们之前写的：

$$
\text{step size}
\propto
\text{information gain}
\times
\text{confidence}
$$

只是它进一步把这个概念实现成 search policy：

```text
Early stage
────────────────────────────────────
高探索

 H1      H2      H3      H4      H5
 │       │       │       │       │
 ▼       ▼       ▼       ▼       ▼


Middle stage
────────────────────────────────────
       H2a ── H2b
      /           \
 H2 ─              ─ H2c

       H4a


Late stage
────────────────────────────────────
低探索 / 高 exploitation

          H2c
           │
          H2d
           │
          H2e
```

而且它有个很值得借鉴的设计：

**stagnation detection → cross-branch fusion**

也就是说一个 branch 长时间没有进展，不一定是：

> 再给我 patch 一次。

而是：

> 把 branch A 学到的东西和 branch B 学到的东西合并，产生一个新的候选。

这比普通 Codex 的单 trajectory agent loop 高一个层级。([GitHub](https://github.com/InternScience/MLEvolve?utm_source=chatgpt.com))

---

# 三、但是如果要自己搭，我现在最看好 Pi

你之前听说 Pi 不错，这个判断是对的。

Pi 自己对自己的定位就是一个 **minimal terminal coding harness**，核心理念是：

> adapt pi to your workflows，而不是 workflow 去适应 pi。

它默认甚至故意不提供完整的 plan mode 和复杂 subagent orchestration，而是让用户通过 extensions 自己构造。Pi 的 agent core、coding CLI、统一 LLM provider API 和 SDK 都是分开的。([GitHub](https://github.com/badlogic/pi-mono?utm_source=chatgpt.com))

而它最吸引我的不是“开源”，而是 **harness 控制面非常低层**。

### Pi 可以真正修改 system prompt

这正好击中你之前说 Skill 优先级不够的问题。

Pi 项目可以直接放：

```text
.pi/SYSTEM.md
```

**替换整个默认 system prompt**，而不是往下面追加一层 Skill。也可以通过 `--system-prompt` 从 CLI 替换。([GitHub](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/usage.md?utm_source=chatgpt.com))

更夸张的是，Extension 可以监听：

```text
before_agent_start
```

然后**每一轮动态修改 system prompt**。它甚至暴露了当前完整 chained system prompt 给 extension。([GitHub](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md?utm_source=chatgpt.com))

因此我们刚刚讨论的 Research / Dev 双模式，在 Pi 里甚至不需要：

```bash
pi --profile research
pi --profile dev
```

完全可以自己实现：

```text
/mode research
/mode dev
```

然后 extension 内维护：

```text
currentMode = "research"
```

下一次 `before_agent_start`：

```text
base system prompt
       +
research policy
```

切换后则：

```text
base system prompt
       +
development policy
```

**这是真正发生在 system prompt 层的 mode switching，不是 Skill。**

---

# 四、Pi 还有一个东西特别适合科研：session 本身就是树

Pi 原生有：

```text
/tree
/fork
/clone
```

可以从历史节点分叉 conversation。([GitHub](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/README.md?utm_source=chatgpt.com))

这个设计和科研其实天然匹配。

比如：

```text
                     experiment A
                    /
Hypothesis ─ baseline
                    \
                     experiment B
                         \
                          experiment B2
```

你发现 B2 完全走错：

不是：

```text
undo
undo
undo
重新解释上下文
```

而是直接回：

```text
experiment B
```

再 fork：

```text
experiment B3
```

这和我们之前聊的“像 Git 一样组织 agent context”其实是同一种思想。

而且 Pi 官方 extension 示例里已经有 **git checkpoint**：每轮创建 Git stash checkpoint，使得 session fork 时可以恢复相应代码状态。也就是说 conversation tree 和 code state tree 已经有人开始关联。([GitHub](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/README.md?utm_source=chatgpt.com))

这一点我认为对科研 harness 极其重要：

$$
\boxed{
\text{conversation branch}
\leftrightarrow
\text{code branch}
\leftrightarrow
\text{experiment branch}
}
$$

三个应该绑定。

---

# 五、Pi 的 Extension API 基本够我们造 Research Harness

它不仅仅是 hook shell command。

目前 extension 可以干预：

```text
input
↓
before_agent_start
↓
agent_start
↓
context
↓
LLM call
↓
tool_call
↓
tool_result
↓
...
↓
agent_end
```

还能在 provider 请求发送前直接看到甚至替换最终 payload。除此之外，还能动态启停 tool、注册 slash command、快捷键、自定义 UI、compaction、session persistent state、custom tools 等。([GitHub](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md?utm_source=chatgpt.com))

这意味着我们之前设想的：

```text
Research Mode
Development Mode
Verifier
Validity Gate
Experiment Registry
Hypothesis Tree
Git checkpoint
```

基本都可以**作为 Pi Extension 实现，而不必 fork Pi core**。

例如：

```text
/research
/dev
```

控制 system policy。

```text
/hypothesis
```

登记 hypothesis。

```text
/experiment
```

创建 experiment branch/worktree。

`tool_result` hook：

```text
训练结束
 ↓
提取 metric
 ↓
更新 experiment DB
```

`agent_end`：

```text
是否准备声称 hypothesis failed?
           │
           ▼
     validity gate
       /        \
   valid       invalid
    │             │
允许结论      继续 debug
```

这已经不是 prompt engineering，而是真正的 agent harness。

---

# 六、另一个很值得看的：OpenCode

如果你想要的是：

> **不要自己先写那么多 extension，我想马上就能切 Research / Dev agent。**

那么 OpenCode 的体验可能比 Pi 更现成。

它原生支持多个 **primary agents**，每个 agent 可以有自己的：

- system prompt；
- model；
- tool permission；
- configuration。

而且可以**在同一个 session 里直接按 Tab 切 primary agent**。它默认就有 Build / Plan 两个 primary agent，你可以自己再定义 `research`、`development`、`debug` 等。([GitHub](https://github.com/anomalyco/opencode/blob/dev/packages/web/src/content/docs/cli.mdx?utm_source=chatgpt.com))

于是你完全可以：

```text
Tab

Research
   ↓
Development
   ↓
Research
```

甚至：

```text
@verifier
```

调用 verifier subagent。

从“你现在马上就想用”的角度，这个 UX 很合适。

不过如果目标是**长期自己研究 agent harness 本身**，我还是更倾向 Pi。OpenCode 虽然也有 plugin hooks，但目前社区 issue 还能看到一些较底层 orchestration 能力缺口，比如 hook 中动态启动分析型 subagent、向 AI context 注入 hook 分析结果等机制仍在演进。([GitHub](https://github.com/anomalyco/opencode/issues/20387?utm_source=chatgpt.com))

所以我大致评价：

$$
\text{OpenCode}
=
\text{ready-made multi-mode coding agent}
$$

而

$$
\text{Pi}
=
\text{agent-harness construction kit}
$$

---

# 七、OpenHands SDK 更像“造完整科研系统”

OpenHands 现在已经把核心抽成独立的 **Software Agent SDK**，可以直接在 Python 里定义：

```text
Agent
LLM
Tools
Workspace
Conversation
```

并支持本地 workspace、Docker/Kubernetes ephemeral workspace、多 agent，以及自定义 tools。官方文档里甚至已经有 experimental **Critic**，用于实时评价 agent action 并迭代。([GitHub](https://github.com/OpenHands/software-agent-sdk/?utm_source=chatgpt.com))

所以如果未来你的目标从：

> 给我一个好用的 terminal research coding agent

升级成：

> 我要实现一整套 autonomous research infrastructure

例如：

```text
Research Manager
      │
 ┌────┼────┐
 ▼    ▼    ▼
H1   H2   H3
 │    │    │
GPU  GPU  GPU
 │    │    │
 └────┼────┘
      ▼
  Verifier
      │
      ▼
 Experiment DB
```

那 OpenHands SDK 会比 Pi 更像一个正式 framework。

但代价也明显：

**重。**

Pi 是：

```text
terminal agent
+ extension
```

OpenHands 更像：

```text
agent runtime platform
```

这两个使用层级不一样。([GitHub](https://github.com/All-Hands-AI/OpenHands/?utm_source=chatgpt.com))

---

# 八、mini-SWE-agent 也值得读，但不是我首选的日常工具

SWE-agent 本来就来自 Princeton/Stanford 的研究项目，而且明确把自己定位为 simple、hackable、research-oriented agent；现在团队主要推荐更简单的 **mini-swe-agent**，目标就是用极少的 agent scaffold 获得很强的 coding performance。([GitHub](https://github.com/princeton-nlp/SWE-agent/blob/main/docs/index.md?utm_source=chatgpt.com))

它最大的研究价值是：

> **告诉你一个 agent loop 到底最少需要什么。**

所以我会把它当成：

```text
教学 / baseline / harness ablation
```

而不是你长期的科研 CLI。

如果以后你研究：

> Research Harness 的提升到底来自哪里？

mini-swe-agent 会是非常好的 control group。

---

# 九、还有一个几乎和你问题一模一样的设计：R&D-Agent

把前面的发现串起来后，我认为最值得借鉴的架构不是直接照搬 AI Scientist，而是：

```text
                 Human Researcher
                       │
                       ▼
                Research Harness
                       │
           ┌───────────┴────────────┐
           │                        │
     Research Policy           Dev Policy
           │                        │
      Hypothesis                 Debug
      Exploration                Implement
      Ablation                   Refactor
      Big leap                   Tests
           │                        │
           └────────────┬───────────┘
                        │
                        ▼
                   Experiment
                        │
                        ▼
                     Result
                        │
                  ┌─────┴─────┐
                  │           │
             Verifier      Evaluator
                  │           │
                  └─────┬─────┘
                        ▼
                  Evidence State
                        │
             ┌──────────┴───────────┐
             ▼                      ▼
     update hypothesis        fix implementation
```

Microsoft R&D-Agent 已经在研究层面明确分开 **Research** 与 **Development**，而你的创新空间则是进一步把它做成一个**面向人类科研 coding 的交互式 harness**，而不是完全 autonomous pipeline。([GitHub](https://github.com/microsoft/rd-agent))

这点非常重要。

因为我其实不认为 AI Scientist 那种：

```text
idea → paper
```

是你最需要的。

你需要的是：

```text
Human
  ↕
Research Agent
  ↕
Code / Experiment
  ↕
Human
```

也就是一个**高带宽科研副驾驶**。

Agent Laboratory 的定位反而与这个方向比较接近：它明确强调辅助 human researcher，并支持不同程度的人类介入以及 copilot mode，而不是只追求完全自主。([GitHub](https://github.com/SamuelSchmidgall/AgentLaboratory))

---

## 所以我现在的推荐排序

如果是**直接拿来做你的科研开发**：

**Pi > OpenCode > Codex > OpenHands**

如果是**阅读源码、设计我们自己的 Research Harness**：

**Pi + R&D-Agent + AIDE + MLEvolve + mini-SWE-agent**

它们分别回答不同问题：

| 项目 | 回答的问题 |
|---|---|
| Pi | **harness 怎么开放给用户改？** |
| R&D-Agent | **Research 和 Development 怎么分工？** |
| AIDE | **怎么摆脱单 trajectory incremental patch？** |
| MLEvolve | **怎么管理多条实验路线与 exploration/exploitation？** |
| mini-SWE-agent | **agent loop 最少需要多少 scaffold？** |
| MLE-bench / MLAgentBench | **怎么知道我们的 harness 真的变好了？** |

OpenAI 的 MLE-bench 本身也很值得留着做评价框架，它提供 75 个真实 Kaggle 风格任务和 agent evaluation infrastructure；MLAgentBench 更早就专门把“读取代码、运行实验、根据结果继续改进”的 ML experimentation 作为 agent benchmark。([GitHub](https://github.com/openai/mle-bench/?utm_source=chatgpt.com))

---

### 我现在最倾向的路线

**不要先魔改 Codex。**

我反而建议做：

```text
Pi
 │
 └── research-harness extension
       │
       ├── /research
       ├── /dev
       ├── /debug
       │
       ├── hypothesis registry
       ├── experiment registry
       ├── validity gate
       ├── verifier agent
       │
       ├── session tree
       ├── git worktree/checkpoint
       │
       └── experiment metric collector
```

然后从 **R&D-Agent 借 R/D decomposition**，从 **AIDE/MLEvolve 借 search policy**。

这比在 Codex 的封闭 base harness 上不断通过 `AGENTS.md` 劝它“科研一点”要干净得多。

尤其 Pi 的 `before_agent_start` 可以**逐轮替换 system prompt**、extension command 可以直接切模式、session 又原生支持 tree/fork，这三点组合在一起，几乎就是为我们刚才讨论的东西准备的。([GitHub](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md?utm_source=chatgpt.com))

如果继续往下做，我觉得下一步已经可以不是继续“调研”，而是我帮你把 **Pi / Codex / OpenCode / OpenHands 的 harness 控制面逐层拆开比较**，然后给出一个 `Research Harness v0.1` 的架构：哪些直接复用 Pi，哪些参考 AIDE/MLEvolve，哪些需要我们自己实现。这个会非常接近一个真正能开工的设计文档。

---
Powered by [AI Exporter](https://saveai.net)