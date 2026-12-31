# Research Pi Configuration

On the `windows-wsl-research-pi` branch, WSL2 retains strict Windows-host isolation. Host commands and project scripts require one-shot approval; opaque SSH targets may be trusted per project. `--full-access` and `RESEARCH_PI_FULL_ACCESS=1` are rejected under WSL. See the [Windows / WSL2 guide](windows-wsl-guide.md) for installation and upgrade steps.

Research Pi has one non-secret configuration for the research runtime. Leader model discovery, provider authentication, model scope and thinking controls belong to Pi Core rather than a second Research Pi profile system.

## Locations

| Runtime | Research Pi config | Optional environment credentials |
|---|---|---|
| Source checkout via `run-pi.sh` | `<harness>/.pi/config.json` | `<harness>/.env` |
| Stable package | `~/.config/research-pi/config.json` | `~/.config/research-pi/credentials.env` |

Separate source checkouts of the Research Pi application have separate config and state. Within one installation, linked worktrees of a research project share its subagent defaults. `.pi/config.defaults.json` is the reviewed template. The local `config.json` is ignored by Git and written with mode `0600`.

Inspect the effective paths and Research Pi settings with:

```sh
pi paths
pi config path
pi config show
```

API keys, passwords, private keys and other credentials do not belong in `config.json`; credential-like field names are rejected. Safety boundaries and recovery invariants are code policy rather than convenience toggles.

## Launch permissions

Outside WSL, `pi` and `pi restart` enable full access by default for the Leader and newly started execution subagents. Analysis and advisors retain their read-only role. This launch policy is separate from `config.json`.

To use the project sandbox for a launch:

```sh
pi --no-full-access
pi restart --no-full-access
```

The shell environment variable `RESEARCH_PI_FULL_ACCESS=0` also selects the sandbox; `--full-access` overrides it. When both access flags occur, the last one wins. Flags are consumed by the launcher and are not forwarded to Pi Core.

Reattaching to an existing resident Host retains that Host's launch permissions. Run `pi restart` after updating or changing access policy; use `/boundary` in the Session to verify effective access (`🔓 full access` in the TUI for a full-access Leader). Existing running subagents retain their own launch permissions.

## Optional remote-workspace skill

The default skill paths include `~/.codex/skills/remote-workspace`. It provides optional source synchronization and remote workspace mapping; direct SSH, SCP, rsync and existing project scripts remain valid ways to work remotely. A remote task alone does not require bootstrapping its runtime or moving an existing project into a mapped workspace. Each method uses the current task authorization and execution permissions.

Reload the skill list with `/reload` or start a new Host after installing or editing a skill. Use `pi restart` when applying launcher permission changes at the same time.

## API keys: one file for all three providers

For DeepSeek, OpenCode Go, and Z.AI, use the same sequence:

1. Run `pi setup`, then `pi paths`.
2. Edit the file shown as `credentialsPath`; fill the key for each provider you use.
3. Start Pi in your research project and select the provider/model with `/model`.

The installed package defaults to `~/.config/research-pi/credentials.env`. Source launches through `run-pi.sh` use `.env` at the **Research Pi checkout root**, even when `--workspace` points to another project. For source setup, run `./run-pi.sh setup` and `./run-pi.sh paths` from that checkout. XDG and Research Pi directory overrides can change package paths; `pi paths` is authoritative.

```dotenv
DEEPSEEK_API_KEY=
OPENCODE_API_KEY=
ZAI_API_KEY=
```

Replace the empty value with your actual key, such as `OPENCODE_API_KEY=your-actual-key`. Leave unused providers empty. Put comments on separate lines: the credential parser does **not** strip inline comments from values. The launcher loads this file at process start; restart the relevant Pi Host after edits. Terminal reattachment and `/reload` do not refresh its environment.

| Provider | Environment variable | Example Pi model | Key setup |
|---|---|---|---|
| Official DeepSeek | `DEEPSEEK_API_KEY` | `deepseek/deepseek-flash` | [DeepSeek API guide](https://api-docs.deepseek.com/) |
| OpenCode Go | `OPENCODE_API_KEY` | `opencode-go/deepseek-v4.1-flash` | [OpenCode Console](https://opencode.ai/console/) |
| Z.AI Coding Plan | `ZAI_API_KEY` | `zai/glm-5.3-flash` | [Coding Plan key setup](https://docs.z.ai/devpack/quick-start) |

OpenCode Go and OpenCode's other route share the variable name `OPENCODE_API_KEY`; Go subscribers should choose `opencode-go` models. Built-in `zai` uses `https://api.z.ai/api/coding/paas/v4`, the international Coding Plan endpoint. For a different Z.AI endpoint or account type, configure the matching endpoint through Pi's native `<agentDir>/models.json` rather than assuming the built-in route applies.

### Alternative: store a key through native login

Instead of a credential file, start Pi and run `/login deepseek`, `/login opencode-go`, or `/login zai`, then enter your key in the authentication prompt. Pi saves it in `<agentDir>/auth.json`; `agentDir` is also shown by `pi paths`. By default this is `~/.local/state/research-pi/agent/auth.json` for package installs and `<harness>/.pi/agent/auth.json` for source launches. This alternative uses the same built-in providers and model catalog.

For these providers, a key stored through `/login` takes precedence over environment credentials. If changing the file appears to have no effect, use `/logout` to remove the provider's stored credential when you want to switch to the file. Shell environment variables also take precedence over values loaded from the credential file; clear an old exported variable before restarting. Custom `models.json` authentication and explicit CLI API-key overrides can add other credential sources.

If a provider is missing from `/model`, check the file path and exact variable name, restart after edits, then inspect `/scoped-models` and refresh catalogs with `pi update --models`. Provider presence in the picker confirms local credential discovery; a successful response confirms the selected key/model works with that account. `DEEPSEEK_API_KEY` is also required when Research Pi's native DeepSeek search is enabled; a key stored only in Pi's `auth.json` does not supply that environment variable.

## Leader models and providers: use Pi directly

Research Pi does not keep `activeProfile`, a curated provider catalog, generated model definitions, or a second `/model` implementation. Use the native Pi commands:

| Need | Command |
|---|---|
| Authenticate a provider/subscription | `/login` and `/logout` |
| Select the active model | `/model` or `Ctrl+L` |
| Choose which models enter cycling | `/scoped-models` |
| Adjust thinking and other Core settings | `/settings` |
| Refresh Pi's model catalog after an update | `pi update --models` |

This has two practical consequences:

- a newly available subscription model can be selected as soon as Pi Core/provider metadata exposes it; Research Pi need not add another profile;
- native `settings.json`, authentication state and `models.json` remain authoritative and are not reconstructed on every Research Pi launch.

Run `pi paths` to find the effective `agentDir` that owns those Pi-native files. Research Pi merges only its runtime-owned `pi.settings` defaults into native settings and preserves native provider/model/thinking/model-scope choices. An existing v1 Research Pi profile config is migrated once: its selected model seeds missing Pi defaults, the old generated `enabledModels` scope is removed, and the v3 config no longer contains profiles. Existing v2 Codex advisor/executor settings are also migrated into the unified subagent roles.

Explicit Pi CLI model/provider/thinking flags remain native Pi options and flow through unchanged.

For GPT subscription use, `/login openai-codex` keeps the existing Codex route. Pi 1.0's newer `/login openai` offers Sign in with ChatGPT; the Codex provider is now labelled legacy upstream. Choose the matching provider in `/model`. Delegated workers still use the independently authenticated Codex CLI (`codex login`), not Pi's `auth.json`. Never copy OAuth tokens between stores. See [Pi 1.0 migration](pi-1-migration.md).

## Pi Core defaults owned by Research Pi

`pi.settings` contains the small set of Core defaults Research Pi intentionally supplies, such as theme, TUI mode, retry policy and fallback compaction:

```json
{
  "pi": {
    "settings": {
      "theme": "research-pi",
      "tuiMode": "regular",
      "defaultTools": ["+codemode"],
      "tokenSpeed": {
        "display": "ttft",
        "useProviderTokens": true
      },
      "retry": {
        "enabled": true,
        "maxRetries": 6,
        "baseDelayMs": 2000,
        "maxAgentDelayMs": 30000,
        "provider": {
          "maxRetries": 0,
          "maxRetryDelayMs": 30000
        }
      },
      "compaction": {
        "enabled": true,
        "reserveTokens": 16384,
        "keepRecentTokens": 32768
      }
    }
  }
}
```

These values do not define or filter models. Research Pi preserves native `models.json`; explicit context edits merge only the selected model's `contextWindow` override.

Research Pi bundles and explicitly loads `pi-token-speed` 0.11.0 by default. The footer shows TPS and time to first token (TTFT); `/tps` opens its settings menu. Provider token counting is enabled: live counts use increasing provider-reported output usage when available, otherwise the upstream counter is used; the final total is reconciled with reported usage. The extension uses Research Pi's effective `agentDir`, not the separate native Pi profile. These defaults take effect on the next Host/process start. Updating the checkout does not add the extension to an already-running Host; reconnecting or `/reload` cannot add a path absent from its original explicit loadout.

In the terminal UI, TPS and TTFT occupy a separate performance row below the editor. Narrow terminals wrap the measurements instead of clipping TTFT. This row does not share the native extension-status line with task descriptions. Runtime status omits the project ID, and worker status shows counts, waiting/cancelling state, heartbeat and the latest failure or incomplete outcome. Job IDs, task names, models and activity details remain in the Runtime Dock and `/watch`. Local tool status keeps the tool name, count, duration and failure state; the tool card retains its arguments and result.

Research Pi registers Pi’s native `codemode` through `research-runtime` so model access follows the current session role. Pi child runners load `builtin:codemode` directly. Research Pi also loads `builtin:tool-search` and `builtin:mcp`. The Leader and Pi child runners keep installed extensions enabled, including provider packages such as `pi-antigravity-acp-provider`; neither adds `--no-extensions` by default. Codemode is enabled by default; the `on` mode retains direct tool calls as well. MCP connects servers configured in `<agentDir>/mcp.json` and trusted project `.pi/mcp.json`; use `--no-mcp` to disable it for one run. See [Oracle browser consultations](oracle-mcp.md) for GPT-6 Pro through ChatGPT. llama.cpp remains opt-in (`-e builtin:llama.cpp`). Analysis Sessions can use codemode by default. Each nested tool call follows the same read-only policy as a direct call. The sandbox omits `models.*` while the session is in Analysis mode.

Retryable failures such as `fetch failed` use Pi Core's existing capped exponential backoff: up to six retries after the initial attempt, waiting 2, 4, 8, 16, 30 and 30 seconds (90 seconds total). Request execution time is additional, so this is not a 90-second overall deadline. Provider-level retries remain disabled to avoid multiplying attempts. This policy applies to Pi Core sessions, not the separate Codex or Antigravity backends. Restart the Runtime after changing it.

For Pi's OpenAI Codex provider, Research Pi applies a WebSocket recovery patch during installation. After a transport failure the session uses HTTP streaming (SSE) for 60 seconds. The next eligible request tries WebSocket again. Consecutive failures extend the cooldown to 2, 4 and then 5 minutes. One request per session can probe at a time. A successful WebSocket response resets the delay. Explicit SSE mode stays on SSE. Idle sessions send no probes, and the provider does not replay a response after streaming starts. Existing Hosts need a restart to load the patch. Run `node scripts/check-codex-recovery.mjs` in the source checkout for an offline loopback test.

With Antigravity ACP provider 0.1.22, a one-shot timer can keep a prompt open while the ACP stream is quiet. At the 10-minute idle deadline Research Pi checks the current ACP session's native timer logs. Each recorded countdown or firing gives the prompt up to 10 minutes from that event to make further progress. Run `pi restart` in the project when it is safe to interrupt the resident Host to load this change.

## Subagent runners

All delegated workers enter through one `subagent` tool and one Runtime Actor model. A role provides the default routing policy; each Action still records the concrete backend, model, and thinking level so the user can supervise what actually ran.

```json
{
  "subagents": {
    "advisor": { "backend": "codex", "model": "gpt-6.1-sol", "thinking": "high", "speed": "inherit" },
    "executor": { "backend": "codex", "model": "gpt-6.1-sol", "thinking": "high", "speed": "inherit" },
    "systems-optimizer": { "backend": "codex", "model": "gpt-6.1-sol", "thinking": "high", "speed": "inherit" },
    "environment": { "backend": "antigravity", "model": "gemini-3.1-pro-high", "thinking": "high" },
    "general": { "backend": "pi", "model": "inherit", "thinking": "inherit" }
  },
  "codex": {
    "maxExecutors": 10,
    "internalSubagent": { "model": "gpt-6.1-sol", "thinking": "high" },
    "retention": { "terminalDays": 30, "keepTerminalJobs": 200 }
  }
}
```

The defaults deliberately make Codex advisor/executor the main design, implementation, and verification routes; Antigravity is the environment/toolchain specialist; Pi is the general alternate runner. These are defaults, not separate tool types. The Leader may select another backend for an Action by supplying `role`, `backend`, `model`, and `thinking`, and the user can change each role's defaults with `/models`.

`systems-optimizer` (Systems Optimizer) is a peer role for experiment performance, with independent backend/model/thinking/speed settings. It uses executor permissions, write ownership, external-run tools and the same Codex executor concurrency pool; it does not gain new host or resource authority. Existing v3 configs acquire its bundled defaults on load without changing executor settings. Its packaged optimization skill is included in the role prompt for Codex (including resume), Pi and Antigravity, so a bounded worker need not read the harness installation. The skill starts with available resources and whole-system analysis and encourages searching primary sources; Codex native Web Search remains enabled. Other backends use their available search capabilities.

The Pi runner launches Pi Core in a separate RPC Session. It reuses the same Pi provider catalog and authentication directory as the Leader, while retaining an independent model, thinking level, conversation, and Runtime Actor. Installed provider extensions remain enabled, and the runner explicitly loads the project boundary and research identity. Startup failures include the redacted stderr cause rather than only an exit code. Any approval dialog that cannot be represented in the isolated RPC channel is declined and reported rather than hanging or silently widening authority. The Antigravity runner uses its documented [bidirectional streaming JSON protocol](https://antigravity.google/docs/cli/headless/) and keeps the same process for follow-up messages; launch `agy` interactively once for [first-time authentication](https://antigravity.google/docs/cli/install/). Because headless mode cannot display permission prompts, non-advisor Antigravity Actions auto-approve tools inside the CLI's explicit `--sandbox`; advisor remains plan mode without that override. Neither runner creates a handoff file; task context and later steering travel through their live message stream and the Runtime mailbox.

### Project subagent defaults

In **Model settings**, choose a subagent role. **This project** edits the role for every linked worktree in the same Runtime project. **Global defaults** edits the fallback for all projects. **Use global** removes the selected role’s override. Saving a subagent keeps the panel open for the next role.

For a new job, explicit dispatch options take priority over the project role, then the global role in `config.json`. Existing installations keep their global defaults without migration. Each override saves the whole role together (backend, model, thinking and applicable Codex speed). The Codex `internal` role stores only model and thinking. Changing global defaults still updates every role without an override. Setting a model or effort to `inherit` uses the backend’s inheritance rules and leaves the project override in place.

```text
/models show
/models project executor set codex gpt-6.1-sol high
/models global executor thinking high
/models project executor reset
```

Omitting the scope on a subagent command selects the project. `/models show` labels the source of each role. The Runtime stores overrides in `<runtimeDir>/projects/<projectKey>/subagent-defaults.json`, outside the research worktree. Independent clones normally have different project keys even if their remote URL matches. Hosts read the settings again on new dispatches. Running jobs and continuations retain their captured settings.

Leader selection stays in Pi’s native settings. Context windows and compaction thresholds are shared by all Pi roles and projects using that provider/model. Edit them under Leader or **Global defaults**.

### Unified model settings

Model choices use a searchable, scrolling list, including the full Pi provider catalog. Type a model name or provider to filter; use arrows and Enter to select, and Esc to return. The same picker works in the shared mobile terminal.

Pi Core takes each model's context length from provider/catalog metadata. Users can override it in `<agentDir>/models.json` through `providers.<provider>.modelOverrides.<model>.contextWindow`. Research Pi exposes this native field in the Leader and Pi-runner settings menus:

```text
/models leader context 872k
/models global general context 1m
/models leader context inherit
```

The field belongs to the selected **provider/model**, so every Pi role using that model shares the override. `inherit` removes this field and restores catalog metadata. An idle Leader applies its edit immediately; new Pi runners load it at startup. Existing running Actions keep their captured settings. Codex CLI and Antigravity runners use their own context configuration.

Outside a session, use `pi config context openai-codex/gpt-6.1-sol 872k`, then refresh model selection or start Pi again. Values accept positive token counts, decimal `k`/`m`, or `inherit`. Existing provider authentication and other overrides are preserved.

This changes Pi's context accounting, not the provider's server limit. OpenAI's public API documents [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol) and [GPT-6 Sol](https://developers.openai.com/api/docs/models/gpt-6-sol) with 1,050,000 context tokens and 128,000 maximum output tokens; this does not establish the corresponding Codex subscription route's accepted request length. Adaptive research compaction scales with the selected window. See [Research compact and ProjectView](#research-compact-and-projectview).

Codex jobs are durable and may recover across Leader Sessions. Pi and Antigravity runners currently belong to the Pi process that started them: follow-up messages reuse their live backend Session, shutdown closes them, and a new Pi process does not automatically restore them. Runtime records remain inspectable. The shared interface does not extend Codex's scoped concurrency, resource scheduler, or host broker to the other backends.

`/config` is the main menu: Models and roles / Appearance / Current configuration / Configuration path. Models and roles contains Leader / Subagents / Codex internal subagents; under Subagents, choose a role and then a setting. Edits leave the current menu open, and Esc goes back one level. `/models` (also `/config models`) is a shortcut into this hierarchy; `/models show` displays current settings. Leader and Pi-runner choices use Pi's authenticated catalog, Codex choices use `model/list`, and Antigravity choices use `agy models`; catalog reads do not create a model turn. Native `/model`, `/thinking`, `/scoped-models` and `/login` remain available.

```text
/models leader model openai-codex/gpt-6-astra
/models executor model gpt-6-astra
/models systems-optimizer model gpt-6.1-sol
/models systems-optimizer thinking high
/models advisor thinking high
/models environment model gemini-3.1-pro-high
/models general model opencode-go/kimi-k2.5
/models general thinking high
/models internal model gpt-6-luna
/models executor speed fast
/fast on
/fast off
```

Leader model/thinking choices apply immediately and persist in native Pi `settings.json`; no duplicate model profile is created. Native Pi menus reload their saved-default indicators after `/reload` or restart. An individual `subagent` call can override backend, model, thinking, or Codex speed. Continuations retain captured settings; a completed Codex thread accepts explicit model/thinking overrides, while live Pi/Antigravity processes require a fresh context for such changes. Running Actions are never changed by the settings panel.

`inherit` leaves native Codex/Pi configuration untouched; `standard` explicitly requests normal speed, and `fast` requests `priority`. Enabling Fast asks for confirmation because it consumes extra quota; it does not lower reasoning effort. `/fast` without arguments toggles the current GPT Leader; `status` inspects and `inherit` removes its override. Leader speed is stored per `provider/model` under `pi.modelServiceTiers`, and applies only to native GPT Responses/Codex requests, not unrelated providers. Account/model eligibility still applies; this is a request, not a guarantee of latency. See [Codex speed and current quota rates](https://learn.chatgpt.com/docs/agent-configuration/speed).

The `/models internal` role is intentionally separate: it configures agents spawned **inside a Codex worker**, not a top-level Research Pi subagent. The worker passes native `agents.default_subagent_model` and `agents.default_subagent_reasoning_effort` overrides to its own Codex process, never edits global `~/.codex/config.toml`, and leaves permissions unchanged. Internal-agent speed inherits its parent; explicit spawn settings and custom agent files retain native precedence. See [Codex subagent configuration](https://learn.chatgpt.com/docs/agent-configuration/subagents).

Every top-level subagent appears in `/actors`, the Runtime Dock, and `/watch` with `backend · role · model · thinking`. The user may bypass the Leader for operational control with `/message notify @actor ...`, `/message reply @actor ...`, or `/steer @actor ...`; the same Runtime message protocol routes the input to the owning backend.

### Reuse, participant messages, and terminal views

Runtime owns continuation for every backend. For `start`, the same mission, backend, role, workspace, and research track selects an existing context; an active context receives the new task text, a settled context continues. `reuse=never` or a distinct mission starts a separate Actor. `resume` with an exact `jobId` expresses an explicit continuation. The Leader judges whether tasks are related; these are simple selection rules, not a semantic router. A backend change starts a new context and needs no handoff file.

Only participant communication is unified: User ↔ Leader / Analysis / Subagent, Leader ↔ Subagent, and supported peer messages. Questions, replies, results, and steering use Runtime envelopes. Lifecycle calls, status inspection, tools, resource bookkeeping, and host-capability execution remain their own APIs. Backend protocols carry the messages; they are not replaced by mailbox-driven tool execution. Analysis retains its read-only restrictions and cannot use a message to acquire operational authority.

`/watch` offers a full-terminal view in the current terminal or a new terminal (tmux window, macOS Terminal, or a Linux terminal launcher). The manual entry point is `pi watch [@actor] --workspace /path/to/project`. It uses Pi's message renderer/editor and queues input as User. Enter sends when idle, queues when busy, and answers a pending question. Use `/squeue <message>` to explicitly queue and `/steer <message>` to guide the active task. Tab switches agents, PgUp/PgDn scroll, and Esc/Ctrl+D returns. It shows bounded recent public events, not every native transcript detail. The viewer does not start models, take over the Leader, or write heartbeats. The owning Leader process drains messages without requiring a Leader model turn; if disconnected, messages remain queued. Busy Antigravity actors accept queued messages and reject immediate steering with an explanation.

The display journal is distinct from the canonical mailbox: Pi/Antigravity display fragments are batched, and only lifecycle/configuration changes update the Runtime Actor/Action projection. The viewer caches unchanged projections and tails new journal bytes. This avoids per-token ledger writes and repeated full-log reads.

### Codex-specific execution controls

`/mailbox` lists open Runtime messages; `/mailbox all` includes settled history (`/inbox` remains available). `/mailbox clear` dismisses queued/delivered non-ask messages addressed to the current project's Leader in one ledger append. Only the attached Leader can clear. Waiting questions, messages to other Actors, running jobs and historical records remain intact. It cannot recall content already injected into a model turn or rewrite the existing conversation prefix.

Mailbox messages have no time-based expiry. Ordinary Leader messages become consumed after the receiving turn settles; Codex blocking requests remain open until answered or superseded by task settlement. Delivered but unconsumed Leader messages can be recovered after session rotation. Job retention below is separate from mailbox history.

`maxExecutors` caps concurrent Codex executors in each exact workspace (default 10), including jobs paused for input. It is not a shared limit across Pi, Antigravity and advisors; Pi and Antigravity currently have no numerical concurrency cap. Start independent background jobs with different missions and literal workspace-relative `writeScope` paths. Disjoint paths may run together; identical or ancestor/descendant paths conflict. Omitted scope means `["."]`, an exclusive whole-workspace writer. Resume inherits the prior scope unless the caller explicitly supplies a new one. A capacity error returns immediately: dispatch remaining work after a result instead of polling.

Subagent start and resume default to background execution for every role and backend. The call returns a job receipt and results arrive through the Runtime mailbox. Set `background: false` explicitly to wait for a result in the calling turn.

Permission inheritance is project-independent. Pi execution subagents inherit the Leader's explicit full-access mode and capability session, so existing session grants remain usable; missing grants are requested through the Leader UI rather than automatically cancelled. Codex executors likewise use their job's full-access authority in the host bridge without requesting a second grant, while bounded jobs pause the same tool call for approval. Antigravity execution subagents omit its CLI sandbox only in full-access mode; bounded Antigravity keeps its native sandbox, and native `WAITING` results go to the Leader mailbox (its CLI does not expose Pi's interactive approval-response protocol). Advisors never acquire full access from this inheritance.

In bounded mode, trust a project's exact command entry point (for example `python3 remote_run.py` or `bash sync.sh`) with project scope to reuse it across sessions. Trust is bound to the project and working directory, not a global script filename allowlist. Full-access mode needs no per-project script allowlist. Do not grant an unrestricted `env` or interpreter prefix to authorize one project script.

Codex executors and advisors have `research_pi_collaborate`: `peers` discovers active same-workspace/same-track collaborators, `send` queues a directed message (at most 1,200 characters), and `inbox` reads recent messages/receipts. A send records a Runtime participant envelope while the native worker command queue performs delivery and records the receipt; discovery and inspection remain tool calls. Delivery uses the recipient's existing active turn; it does not restart a finished worker. `queued` is not delivered; `applied` means submitted to the turn, not acknowledged or acted upon. Peer input cannot change task authority or write ownership. The Leader can inspect receipts with `subagent action=messages, jobId=...`; conversations are not broadcast into Leader context. Advisors cannot send executor messages. Old dynamic-tool threads refresh once on their next explicit resume; running jobs are not interrupted by this upgrade.

For shared compute or run directories, optionally supply `resourceClaims`, such as `["gpu:server-a:0", "run:server-a:/runs/ablation"]`. Keys must match exactly across dispatchers using the same Research Pi state store, including different workspaces. Conflicts return immediately; this is coordination, not an OS/cluster lock. An optional `experiment` brief contains `question`, `distinguishingOutcomes`, `validityChecks`, and `budgetAndStop`; omit it for ordinary code tasks. The budget is worker guidance, not automatic remote cancellation.

`research_pi_run` registers a real external run ID, target, and existing log/manifest references. Its state is independent of worker completion and scientific validity. Registered live runs keep their resource claims after the worker ends. Workers can settle their own runs after inspecting terminal evidence; the Leader uses `subagent action=settle_run` with `jobId`, `runId`, `outcome`, and `note`. Failed/cancelled workers that entered execution conservatively retain resources; after inspecting external state and settling registered runs, use `action=release_resources` with an evidence `note`. Neither operation kills processes. To resume only to inspect an earlier still-running experiment, pass `resourceClaims: []`; the same Actor can use `ownerJobId` to inspect/settle its earlier same-track run. Active runs and held resources are exempt from terminal-job retention.

Scopes coordinate the declared ownership of writes; the OS sandbox still covers the whole project. Workers must not write outside their assigned paths. The Leader coordinates shared GPU/run resources and integration; scoped workers must not commit or modify shared Git state. `outcome_unknown` blocks overlapping scopes until explicit reconciliation; legacy jobs with no scope conservatively block the whole workspace. Restart old Research Pi Leaders before using the new scheduler: older schedulers cannot see the new per-job claims.

Once per day at launch, Research Pi archives a terminal job only when it is both older than `terminalDays` and outside the newest `keepTerminalJobs`. Active, input-required and `outcome_unknown` jobs are never archived. The structured job/result remains readable by exact job ID from one `codex/archive/jobs.jsonl`; per-job token events, stderr and worker files are removed. Codex thread/context SQLite is not changed.

## Project-local experiment records

`record_experiment` appends one canonical memo to `<project>/.pi/research/experiments.jsonl`; it does not create Markdown or copy artifacts. On first Git-backed launch Research Pi adds `/.pi/` to the repository's local `.git/info/exclude` when no existing ignore rule covers it. This leaves shared `.gitignore` and the working tree unchanged, including in linked worktrees.

Ordinary questions, fixes, probes, and successful commands need no permanent memo or new document. Decision-changing results use one short ledger record (normally 5–8 statements plus evidence references), not duplicate Markdown. Workers return concise structured results; the Leader decides whether to record them. Documents are created only for an actual document deliverable, preferably updating its existing canonical path. A protocol/settlement pair is not mandatory for each batch. Existing documents and raw evidence are preserved; summary length limits never truncate the original artifacts.

## Research compact and ProjectView

The Web model panel and `/models` use Pi Core’s live per-model thinking levels, including those registered by Antigravity ACP. Independent Codex and Antigravity runners use their own catalogs.

Choose **Adaptive** or **Fixed** in a Pi model’s compaction settings. Both express soft pressure as a percentage of the effective hard threshold. The panel previews both counts. For example, choose one of these commands for the current Leader model.

```sh
/models leader compaction adaptive:90:90
/models leader compaction fixed:400000:90
```

- **Adaptive** sets hard to a percentage of the context window, up to 100%. At 272,000 tokens, the first example gives 244,800 hard and 220,320 soft.
- **Fixed** sets hard in tokens, capped at the current window. The second example gives 400,000 hard and 360,000 soft on a 512,000-token model.
- Saved policies use `provider/model` keys in `research.compaction.modelOverrides` and take priority over the existing model and family settings. Pi roles sharing that model share the policy. The scheduler reads it at the next check.
- Both thresholds schedule the same research summary at an idle boundary. Hard raises the warning level and prioritizes compaction in runtime advice. Neither interrupts an active run. Core’s independent reserve can trigger earlier, especially with hard at 100%. Summary budget and retained history are separate settings.

Existing token pairs keep their safety margin until explicitly edited. Gemini model IDs beginning with `gemini-` use soft/hard thresholds of **480k/540k** (491,520/552,960 tokens, using 1k = 1,024). GPT-6 Sol, GPT-5.6 Sol, GPT-6.1 Sol and GPT-6 Astra use **480k/512k** (491,520/524,288 tokens). These are `research.compaction.modelOverrides` entries. An exact model ID takes precedence over a family prefix ending in `*`; otherwise the longest matching prefix wins. Other models retain the global defaults below. A smaller model window still caps both thresholds before the window is exhausted. Runtime health and automatic scheduling use the same resolved thresholds. This scheduling policy does not change the independently managed Codex CLI policy or Pi RPC runners that do not load the research compaction extension.

```json
{
  "research": {
    "compaction": {
      "softTokens": 368640,
      "hardTokens": 393216,
      "summaryTargetTokens": 8192,
      "summaryMaxTokens": 16384,
      "modelOverrides": {
        "gemini-*": { "softTokens": 491520, "hardTokens": 552960 }
      }
    }
  }
}
```

Research compaction now produces two deliberately different forms of project memory:

ProjectView adds a user-owned layer before those compact-generated forms:

1. **Project Anchor** is the optional regular file `<project>/RESEARCH.md`. Research Pi injects it only when the complete file is at most 3600 characters. It does not inject a partial prefix. It never generates or rewrites the file. Edits appear in the next snapshot, not by rewriting the current Session prefix; explicitly read the file or communicate urgent changes in conversation.
2. **Project Brief** is captured only at a successful compact boundary. It contains a short project overview, final goal, overall approach, durable user priorities, and concise closed phases in `goal -> approach -> result` form. It excludes the active run, current claim, newest route, Git state and next experiment. Its compact-generated portion remains stable until the next successful compact.
3. **Project frontier** contains current route/freshness, latest handoff, newest evidence, Actions, structured current frontier and candidate next experiment. Together with Anchor and Brief it forms one persisted snapshot at project-context initialization and after successful local compaction. Explicit role/context changes establish a new snapshot. Ordinary user turns, tool continuations, UI refreshes, and Session resume retain the exact snapshot; there is no automatic request-tail Delta. Later progress travels through ordinary conversation, tool results, and directed messages.

The append-only Session and project Runtime remain the audit record, but they are not a transcript dump. Runtime messages are concise source cards with a message ID, job or request ID, state, decision evidence, required action, and detail reference. Consumption stops redelivery; it does not remove a card that the model has already seen. Model-visible history stays byte-stable until an explicit compaction. Later cards record request resolution, supersession, or reconciliation.

Research Pi does not shorten generic tool results with character cuts or head/tail excerpts. A tool or plugin must control its default output before the output first enters context. It can keep full detail in Session or an artifact and expose a concise, traceable receipt to the model. Once a tool result, Runtime card, or thinking block has entered model context, later turns do not rewrite or delete it. Explicit compaction is the only normal history-rewrite boundary. The default result states the outcome, important evidence, uncertainty, next action, and stable references. Detailed subagent data is read one section at a time with `subagent action=result ... resultSection=<section>`. Available sections include `summary`, `request`, `scope`, `evidence`, `checks`, `effects`, `changes`, `analysis`, `uncertainties`, `remaining`, and `runs`.

Raw logs and large command output belong in an artifact or an explicit detail request. `host_capability` returns complete output only when it meets the model-output limit. Otherwise it omits the complete output from model text and returns the byte or character count, the reason, and a detail reference. It never inserts a cut prefix or tail as evidence. When Pi Core reports a partial `bash`, `PowerShell`, `read`, `grep`, `find`, or `ls` result, Research Pi also removes the partial text. Shell output is copied to a state artifact. File and search tools return the exact target and a range or narrowing action. Process capture limits remain resource-safety limits; when one is reached, no partial capture enters model context. `details`, Runtime records, `/runtime`, `/inbox`, `/watch`, and Session history remain inspection surfaces.

Model-facing and user-facing Research Pi messages use a practical plain-technical-language profile based on [ASD-STE100](https://www.asd-ste100.org/STE_faq.html) and [ISO 24495-1:2023](https://www.iso.org/standard/78907.html). Messages state the result first, use short sentences, put one topic or action in each sentence, prefer active voice, use one term for one concept, and keep exact provenance. This is a project writing policy, not a claim of certified standards compliance.

Model-visible channels follow one contract:

| Channel | Default model content | Exact detail path |
|---|---|---|
| ProjectView | Complete selected fields and record IDs; no cut sentences | `/runtime view`, evidence refs, memory read |
| Runtime mailbox | Message/job/request ID, state, evidence, required action | Runtime ledger and exact job ID |
| `subagent` | Concise result card | One explicit `resultSection` per call |
| Agent-to-agent message | Source job, authority, scope, concise content | Message ID and peer inbox |
| Research memory | Search snippets with exact refs; whole entries on read | Exact project/session/entry ref |
| Web search | Concise synthesis and source URLs | Open the cited source |
| `codemode` | Decision-relevant fields emitted by the script | Oversized complete output is stored under the Research Pi state root and replaced by an artifact receipt |
| Shell or host capability | Command output requested by the caller | Filter at the command source or save a raw artifact |
| Side analysis | No main-context injection by default | Explicit `/side use` promotion |

Research Pi does not use a generic post-processing truncator for these channels. Count-based record selection is allowed when the message states the count and provides a stable retrieval path. A UI-only collapsed preview can be shorter than its expandable record; that preview is never the model-context representation.

`amend_project_state`, research transitions, evidence records and completed work update the stored records and inspectable live view, not the injected snapshot. Retrieve current records when needed. The next successful compact may update the Brief and move a genuinely closed phase into its short history. The compaction schema requires the complete `projectBrief`; live state-amendment tooling cannot edit it. Analysis compaction refreshes its local snapshot without writing shared Project State. Prefix stability is client-side behavior, not a guarantee of provider cache retention or routing.

There is deliberately no global ProjectView-clear command. `/runtime new clean` creates a clean Session without deleting Project data; `/runtime context off` pauses injection for an Analysis Session. Removing `RESEARCH.md` removes only the Anchor. Canonical Project State changes remain explicit amendments, transitions, or compaction rather than hidden context deletion.

Global defaults are 360k soft / 384k hard (368,640 / 393,216 tokens, using 1k = 1,024); model overrides above take precedence. Automatic research compaction runs when the current agent run settles, without interrupting tool calls. It rechecks current usage and model settings at that boundary, discarding a pending request if context pressure has fallen. For a short-context Leader, both thresholds scale down with the same configured ratio to stay within its window. `pi.settings.compaction` remains the Pi Core fallback policy; it is not the structured research-state schema or ProjectView policy.

ACP reports current context separately from cumulative input/output/cache usage across internal inferences. Research Pi retains those process statistics. For pinned Pi AI 1.10.0, `scripts/prepare-pi.mjs` corrects the native silent-overflow and zero-output length-overflow checks to bound cumulative input by a positive, finite `totalTokens`, matching Core's context accounting. Explicit overflow errors retain native recovery. Installation and `npm run check` apply this idempotent correction and reject unexpected dependency versions or source changes. Restart Research Pi after installing it; `/reload` alone cannot replace Core modules already loaded in a running Host.

On Pi 1.0, Core also owns the retained history boundary through `pi.settings.compaction.keepRecentTokens`. Research Pi uses the native preparation so context edits and nested tool operations survive correctly. The unused v2 `research.compaction.recentTailTokens` schedule is removed from resolved and persisted configuration during migration. Historical compaction records remain readable; no raw history is re-sliced.

The bundled defaults retain that retired field solely for already-running pre-cleanup processes, whose loaded validator still requires it when reading the file. Current readers strip it and capture bundled defaults once with the loaded module, preventing later requests from mixing old code with freshly updated default data. User configuration remains live-read. Restart Pi at a safe point after an upgrade to load the new code; this compatibility data does not upgrade a running process.

## Prompt-cache diagnostics

For intermittent cache warnings, enable `/cache-audit on` or launch with `pi --cache-audit`. This opt-in observer records redacted request-prefix comparisons and reported usage in local Session metadata; it does not rewrite the request. See [cache diagnostics](cache-diagnostics.md) for interpretation and synthetic probes.

## Optional DeepSeek search

```json
{
  "research": {
    "search": {
      "enabled": "off",
      "model": "deepseek-v4-flash",
      "thinkingBudgetTokens": 1024,
      "maxSources": 12,
      "defaultMaxUses": 3
    }
  }
}
```

This setting controls only Research Pi's optional DeepSeek-backed `web_search` tool. It is independent of the Leader provider/model and defaults to `off`: `auto` loads it only when `DEEPSEEK_API_KEY` exists, `on` fails early when that key is absent, and `off` never loads it. Codex subagents are separate and always receive [native live web search](https://learn.chatgpt.com/docs/config-file/config-basic); there is no Research Pi search router or per-task search policy to configure. Pi and Antigravity retain their own backend-native capabilities, and an explicitly configured MCP search server remains available.

The DeepSeek V4 Pro anchor is no longer in the default extension loadout. Its existing opt-in experiment remains available with `pi --v4-pro-anchor`, or load its command with `RESEARCH_PI_DEEPSEEK_ANCHOR=1 pi`. It still requires the exact supported provider/model and a fresh Session; it does not modify GPT requests.

## Skills, UI and diagnostics

`resources.providerExtensions` lists trusted provider extension files loaded by both the Leader and new Pi subagents. The default is an empty list. To opt in, add the installed extension path, for example `~/.local/share/research-pi/acp-provider/npm/node_modules/pi-antigravity-acp-provider/extensions/index.ts`; missing paths are skipped, and an empty list disables them. Install the provider separately, restart the project Runtime with `pi restart`, then use `/login` and select Google Antigravity (ACP). Choose backend `pi` for a subagent using an `antigravity-acp/` model. Provider-native tools follow the provider's own permission policy; `/antigravity-acp permissions default` enables prompts.

Research Pi uses Pi's `--no-skills`, loads the packaged `research-briefing`, `research-project-management`, `experiment-systems-optimization`, and `research-html` skills, and then loads the external allowlist in `resources.skills`. Missing external paths are skipped. One-off `--skill` and explicitly trusted `--extension` paths remain available.

To add a skill to an existing session, install its directory containing `SKILL.md`, add that directory to `resources.skills` in the effective Research Pi config, then run `/reload` while the Leader is idle. The configuration extension re-reads this allowlist during resource discovery, so newly added paths do not require a Host restart. Skills already passed as startup `--skill` arguments remain in that Host's loadout; restart the Host to remove those paths. Invoke a loaded skill with `/skill:<name>` or ask for it by name, for example `/skill:humanizer-zh` followed by the Chinese text to edit.

Three Research Pi palettes are bundled:

- `research-pi` (`Ocean`);
- `research-graphite` (`Graphite`);
- `research-ember` (`Ember`).

Pi Core's `dark` and `light` remain available. Persist a Research Pi theme with `/config theme <name>` or `pi config theme <name>`. `/config themes` lists choices.

```json
{
  "ui": {
    "density": "balanced",
    "runtimeStrip": "auto",
    "configPanelRows": 8,
    "web": { "mode": "local", "persistent": true, "port": 0, "httpsPort": 8443 }
  },
  "diagnostics": {
    "trace": false,
    "codexSqliteLogs": false
  }
}
```

`runtimeStrip=auto` shows the Project/Actor dock only while work is active or Runtime state needs attention; `always` keeps an idle view and `off` removes it. `density` is `compact` or `balanced`.

The Runtime Dock updates only when its semantic state changes. A separate one-line footer pulse updates once per second while a worker can run. The pulse uses the worker lease, not elapsed wall time. `live` means the lease is fresh; `stale` means no fresh heartbeat was observed. An `input_required` job stops the pulse and shows a waiting state. Heartbeat samples are UI-only. They are not written to the Runtime ledger or model context.

Outside WSL, ordinary `pi` launches default to full access, a resident Native Runtime and local Web access. Running `pi` again attaches to the existing Runtime without changing its permissions. `pi restart` stops the workspace's Runtime, waits for it to exit, then starts the updated code and restores its current Session. It interrupts current model/subagent work; it does not replay unfinished tasks automatically. `pi restart --background` restarts without attaching a terminal. `pi stop` stops the selected workspace Runtime; the shared Web Hub and other workspaces continue running. Closing a terminal only detaches it.

Use `--no-full-access` for project-bound permissions, `--no-web` to disable Web for a launch, or `--no-resident-runtime --no-web` for a standalone terminal. Analysis remains read-only. Print/RPC, help and version invocations do not start a resident host by default. Existing explicit Web configuration is respected; `pi config web local` enables the new local default on an older installation. `pi config web tailscale` enables private mobile access; no Tailscale exposure is enabled by default. `pi web stop` stops the shared Hub. Use `pi stop --workspace "/path/to/project"` to stop a workspace Host. The default local Hub port is 8174; HTTPS starts at `httpsPort` and skips occupied Serve/Funnel ports unless explicitly pinned. See [mobile access](mobile-web.md).

`diagnostics.trace` enables sensitive prompt/tool tracing. `diagnostics.codexSqliteLogs` restores Codex App Server TRACE/DEBUG SQLite logging. Both default to false because they can cause substantial disk writes and should only be enabled briefly for diagnosis.

## Precedence and migration

For Research Pi-owned fields:

1. `.pi/config.defaults.json`;
2. user `config.json`;
3. explicit diagnostic/operational environment variables.

For Leader model/auth/thinking, Pi Core's native precedence applies; Research Pi adds no profile layer and no forced startup model arguments.

Manual Research Pi edits are re-read on launch and whenever `/config` opens. Invalid JSON, unknown top-level keys, impossible compact thresholds or credential-like fields fail clearly. A v1 or v2 config is rewritten to v3 on first launch; removed keys are not retained as compatibility behavior.

## Minimal smoke test

After an update:

```sh
pi setup
pi paths
pi
```

In the TUI:

1. run `/login` if the desired provider is not authenticated;
2. select any available model with `/model`;
3. optionally adjust `/scoped-models` and `/settings`;
4. ask for one short response, exit, relaunch, and confirm Pi retained the native selection;
5. run `/runtime view` to inspect the current ProjectView; the model's automatic snapshot stays fixed until compaction or an explicit context/role change.

This is sufficient for an ordinary route check. Long-context continuation, compact quality and cache behavior are best judged during real project use.

### Ending Actor participation

Codex worker heartbeat freshness is separate from process liveness. A stale heartbeat with a live local process retains the active job and its write claims; mailbox delivery waits for the heartbeat to recover. A confirmed exit without a final record still requires reconciliation if execution may have produced side effects. Only disappearance outcomes can recover automatically, and only when a newer heartbeat carries the same worker-instance identity; explicit cancellation, reconciled outcomes and completed results are not reopened. This does not restart a worker or replay an experiment. Network reconnection remains the backend's responsibility.

A completed turn leaves its Actor available for follow-up. `cancel` stops execution; `release_resources` manages Codex resource claims. Neither retires an Actor.

Use `subagent` with `action: "retire"` and the current `jobId`, or `/actors retire <actor-id-or-job-id>`, to retire a settled participant. The attached Leader owns this operation. Outstanding actions, unresolved outcomes and live registered external runs must be settled first. Pi and Antigravity close their idle processes; Codex retains its completed thread as history. Retirement does not erase results, messages or session records.

Retired Actors cannot receive new messages, resume or be selected for mission reuse. Pending messages to them are superseded. They disappear from the work board and `/watch` selection; `/actors all` retains them with a `retired` label. Starting the same mission after retirement creates a new Actor. Creating another Actor with the same role does not automatically retire existing participants.

### Research HTML

`/skill:research-html` creates an offline research document with Chinese prose by default, English technical labels, interactive diagrams, and LaTeX math. It is a bundled skill, with one authoring specification and an on-demand component reference; it does not chain other design skills. Existing Hosts using this checkout can discover it on `/reload` while idle.

The package ships Inter, JetBrains Mono, and shared KaTeX assets with their licenses. Ordinary builds require only Node. Chinese text uses PingFang SC on macOS or Noto Sans CJK SC on Ubuntu. For consistent typography across devices, supply optional Research Han Sans shards through `RESEARCH_PI_FONT_CACHE_DIR` or `~/.cache/research-pi/fonts`. The packer embeds only the available shards needed by the document. The result is a standalone HTML file, opened in a browser; there is no additional viewer service or automatic feedback transport.

When delegating HTML creation, provide the skill path and the required resources within the worker's existing filesystem permissions. Leader skill discovery does not automatically inject the full instructions into every worker.

### Host memory and idle subagents

New Native Hosts capture these optional environment overrides at startup. Updating source files does not activate them in an already running Host. Deploy at a suitable checkpoint; do not restart a busy Host merely to reclaim memory.

| Variable | Default | Meaning |
| --- | --- | --- |
| `RESEARCH_PI_SUBAGENT_IDLE_MS` | `900000` | Hibernate eligible Pi child processes after 15 minutes idle; `0` disables automatic hibernation. |
| `RESEARCH_PI_WARM_SUBAGENTS` | `4` | Target four eligible settled Pi children in the warm pool; overflow becomes eligible after a one-minute grace period. Active, observed and protected children can exceed this target. |
| `RESEARCH_PI_PROVIDER_IDLE_MS` | `60000` | Release an idle, unobserved Session's ACP connection through the installed provider's `closeSession` API; `0` disables this. |
| `RESEARCH_PI_EVENT_CACHE_BYTES` | `262144` | Serialized-byte budget for each job's recent owner-event ring. Full tool output stays in its Session/journal. |
| `RESEARCH_PI_LEDGER_CACHE_BYTES` | `16777216` | Aggregate estimated-byte budget for each process's Runtime ledger cache, alongside its existing entry limit. |
| `RESEARCH_PI_SESSION_CACHE_BYTES` | `8388608` | Byte budget for lazily loaded historical Session bodies. Active model context remains materialized. |
| `RESEARCH_PI_HISTORY_WINDOW` | `200` | Recent entries shown in Native TUI history; `0` shows all history. |

Hibernation preserves the Actor, job identity, Pi Session ID, original transcript and latest full result. It changes process residency (`warm`/`cold`), not the recorded task outcome. A later explicit task, mission continuation or participant message restores the saved Pi Session. It does not replay the original task or start a model merely to load history. A cold Actor's journal remains readable in `/watch`; send a message or resume its job to restore the live conversation.

Only settled Pi children are eligible. Running, cancelling, input-required or approval-blocked jobs, queued participant messages and registered unsettled external work are excluded. The child rechecks idle state, compaction, dialogs and connected observers before preparation and again before committing to exit. The owner validates the saved Session and persists its result between those checks. A newly attached observer or new task can refuse hibernation. Direct Antigravity CLI jobs are not automatically hibernated because that backend does not currently offer the same verified Session restore path; ACP used as a Pi provider is covered.

ACP release is feature-detected against the installed provider and closes only the current Pi Session's connection. It retains saved ACP conversation/account records, and a new model run waits for any in-flight release. Providers without that session-close API continue normally. Closing/hibernating a child also executes its provider shutdown path, which releases remaining child-owned bindings.

Current-version Session history uses an on-disk body index and a bounded cache while Core retains ownership of compaction, context edits, branching and append-only writes. Older formats and unterminated files use Core's normal loader. Historical bodies are loaded for explicit inspection/export; model-facing messages remain ordinary cloneable objects. The optimization targets the pinned Core API and is covered by projection, export, clone and native-resume regression tests. Re-run those checks when upgrading Core.

`/memory` inspects the current Host's RSS, JavaScript heap and cache policy without forcing collection. `/history-window <count>` changes the display window; `/history-window all` loads the full display. Neither changes the model context or removes research records. Memory limits bound retained cache payloads, not the entire JavaScript heap or active task concurrency. Disk retention is a separate policy.

### Research branch identity and history

Use a separate Session ID for Analysis while a Leader Session is running. Reopening the same Session ID as Analysis can still replace its role policy and detach its Leader; branch isolation does not yet prevent this within-branch Session collision.

A new workspace receives an immutable research branch binding on Runtime initialization. Linked worktrees share a Project while keeping separate Leaders, state, evidence, mailboxes and task ownership. Use `pi branch init <name> --workspace <path>` before startup to choose a name; `pi branch status`, `pi branch list` and TUI `/runtime branches` inspect existing bindings without taking over a Leader. CLI commands support `--json`.

Bindings live under `runtime/projects/workspaces/<workspaceKey>.json`; branch ledgers live under `runtime/projects/<projectKey>/branches/<branchId>/events.jsonl`. `RESEARCH_PI_RUNTIME_DIR` overrides the `runtime/projects` root. Branch IDs persist independently of Git branch names and repaired Git metadata. Existing workspaces with legacy Runtime history keep their original ledger and running jobs; live migration and branch switching are not part of this phase.

Memory defaults to the current research branch. Explicit `current_project` or `all_projects` scopes broaden retrieval without changing ownership. The generation-aware derived index is `memory/memory-v5.sqlite`, separate from indexes used by older running versions.

### Checkpoints, forks, archive and maintenance

`pi branch checkpoint <label>` freezes a research event boundary and tracked code. `history` and `inspect <checkpoint>` read it; `fork <name> --at <checkpoint> --to <new-worktree>` creates an independent research branch and Git worktree without inheriting live tasks or Leader leases. `rewind <checkpoint>` restores only research state after work is settled and Sessions are detached; code and actual execution outcomes stay intact.

`pi branch import <source-branch> <evidence-id> --reason <reason>` explicitly adopts evidence with provenance, without replacing current claims. The Leader tool is `import_research_evidence`; `research_branch_history` is read-only and available to Analysis Sessions.

`archive [branch]` compresses an inactive branch's history and makes every Runtime write entry read-only. `restore [branch]` expands it; archived evidence and checkpoints remain readable and usable by forks. `doctor` diagnoses stale bindings and locks. `prune` previews repairs; `prune --apply` rechecks and repairs only confirmed stale indexes and dead-owner Runtime locks, retaining research history and Git worktrees. It also prunes shared Memory cache rows whose original backing files disappeared, never the shared SQLite database itself.

Generation-aware Memory now uses `memory/memory-v5.sqlite`, separate from v4 indexes used by older processes. Default retrieval is limited to the current branch generation; explicit project/history retrieval preserves access to older material. Permanent history deletion, automatic research-state merging, workspace relocation and live legacy migration remain outside these commands.

### Offline legacy handoff

`pi branch migrate --keep <name> --fresh-workspace <path> --fresh-name <name> --session <id>` previews adoption of legacy research history by the current workspace and a clean start for its sibling. Add `--apply` only after the relevant Native Hosts have stopped and all Runtime work and ownership have settled. The migration records immutable backups and a source checksum, preserves the retained Session ID, seals the old ledger, and gives each workspace its own branch. Other historical/Analysis transcripts are admitted lazily rather than rewritten while open. See the Runtime guide for recovery and provenance details.

### Antigravity ACP context accounting

ACP prompt token usage may aggregate several internal model calls. Research Pi preserves that usage for accounting but uses the retained Pi transcript estimate for the context footer, native automatic threshold checks and Research compaction scheduling. `ACP context: estimated` identifies this source; it is not a server-measured context occupancy and does not include hidden ACP state. Cache-read tokens remain part of usage accounting; they are not simply subtracted to estimate context.

Below the context threshold, native automatic compaction is filtered before `compaction_start`, rather than cancelled in `session_before_compact`. Above the threshold, automatic compaction remains enabled. Explicit overflow/length recovery with retry and manual `/compact` remain available. ACP compaction `tokensBefore` uses the same retained-transcript estimate. Other providers keep the native accounting behavior.

The adapter uses the compaction entry points when available in the pinned Pi Core. Server-measured occupancy remains unavailable until the ACP provider exposes an independent, current context measurement; cumulative prompt usage must not be substituted for it.

## Expose Research Pi to a local MCP client

For a source checkout, register the absolute path to `run-pi.sh` as the command with one argument, `mcp`. The launcher uses the checkout’s `.pi/` state. For an installed package, use the installed `pi` executable with the same argument to query the installed state. Both commands use stdio. Node must be on the client process’s PATH.

In the Gemini desktop app, open **Connectors → Custom → Local MCP**. Enter a name and the full command on one line, for example `/Users/polaris/Documents/Utils/Pi/run-pi.sh mcp`. The connector needs access to its launcher, state directory and the workspace it queries. Gemini’s **View logs** shows startup errors.

Every tool requires an absolute `workspace`. Use `research_memory_search` followed by `research_memory_read` with the returned identifiers. Use `research_leader_sessions` and `research_leader_session_tail` for recent messages, or `research_analysis_context` for the current project view. Only call `research_analysis_send` when the user explicitly requests delivery to the Leader mailbox.
