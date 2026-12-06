# Research Pi

[简体中文](README.md) · English

> Session is not enough for research. Project is.

Recent updates: a project-management skill gives the Leader ownership of directory layout, Git history and temporary worktrees. Subagents now start and resume in the background by default, with up to 10 Codex executors per workspace. Execution subagents inherit full-access authority; bounded Pi and Codex jobs request additional authorization through the Leader, while advisors remain read-only. Restart the Runtime after updating.

A research-first agent harness for AI, robotics, communications, optimization, and simulation. Built on **Pi Core 1.4.0** for macOS, Linux, and WSL2.

Research Pi keeps research goals, experiment records, decisions, and multi-agent collaboration at the project level. Sessions and models can change without restarting the explanation. Beyond code correctness, it asks: did the experiment test the intended hypothesis, what conclusions does the evidence support, and what would teach us the most next?

## Quick start

Requires Node.js `>=22.19` and Git. On Windows, install and run inside WSL2. Keep projects in its Linux filesystem, not Windows mounts such as `/mnt/c`.

The Linux/WSL2 project sandbox also needs `ripgrep` (the `rg` command), `bubblewrap`, and `socat`. On Ubuntu/Debian, install them first:

```sh
sudo apt-get update
sudo apt-get install -y ripgrep bubblewrap socat
```

On Fedora use `sudo dnf install ripgrep bubblewrap socat`; on Arch use `sudo pacman -S ripgrep bubblewrap socat`. Pi reuses or downloads `rg` into its user tool directory; install dependencies ahead of time for offline use. For `ripgrep (rg) not found`, verify `rg --version` in the shell launching Pi, then run `pi restart` from the project to reinitialize the resident Host. Opening another terminal alone reconnects to the old Host.

DeepSeek, OpenCode Go, and Z.AI follow the same setup: **install → add an API key to the credentials file → start Pi and choose a model**.

The `pi` commands below refer to Research Pi. If native Pi is also installed, first [check which launcher your shell selects](#distinguish-native-pi-from-research-pi-launchers).

### 1. Install and create configuration

```sh
npm install -g 'git+https://github.com/RosMarinas/Research-Pi.git#main'
pi setup
pi paths
```

`pi setup` creates configuration and an empty credentials file. **`credentialsPath` in the `pi paths` output is the file where your API keys belong**.

### 2. Add your API key

For the installed package, edit this file by default:

```sh
nano ~/.config/research-pi/credentials.env
```

All three providers share one file. Fill only the providers you use; leave the other values empty:

```dotenv
DEEPSEEK_API_KEY=
OPENCODE_API_KEY=
ZAI_API_KEY=
```

| Provider / where to get a key | Credential variable | Pi provider | Example model |
|---|---|---|---|
| [Official DeepSeek API](https://api-docs.deepseek.com/) | `DEEPSEEK_API_KEY` | `deepseek` | `deepseek/deepseek-flash` |
| [OpenCode Console](https://opencode.ai/console/) (subscribe to Go) | `OPENCODE_API_KEY` | `opencode-go` | `opencode-go/deepseek-v4.1-flash` |
| [Z.AI Coding Plan key setup](https://docs.z.ai/devpack/quick-start) | `ZAI_API_KEY` | `zai` | `zai/glm-5.3-flash` |

For OpenCode Go alone, set the second line to `OPENCODE_API_KEY=your-actual-key`. Go uses `OPENCODE_API_KEY`; select models under `opencode-go`. The built-in `zai` provider uses Z.AI's Coding Plan endpoint.

**Source checkouts use a different location**: when launching through `./run-pi.sh` or a `pi` command linked to it, put keys in **`.env` at the Research Pi repository root**, rather than the target research project's `.env`. Run `./run-pi.sh setup` and `./run-pi.sh paths` from the checkout to confirm. For package installs with XDG or Research Pi directory overrides, follow `credentialsPath` too.

Use one `NAME=key` per line and put comments on separate lines. Keep API keys in this private credentials file, away from `config.json`, chats, and Git commits. Pi reads the file when its process starts; after editing it, restart the Pi Host that uses it. Reattaching a terminal or running `/reload` does not reload credentials.

### 3. Start Pi and choose a model

```sh
cd /path/to/research-project
pi
```

Inside Pi, enter `/model`, search for the provider from the table, and select a model. Press `Ctrl+S` in the picker to save a default for new sessions. These three API routes are ready once a key is configured. For subscription sign-in, use Pi's native `/login`. See [authentication alternatives, credential precedence, and troubleshooting](docs/configuration.md#api-keys-one-file-for-all-three-providers).

If a configured provider is missing, check `credentialsPath` and the variable name, then check whether `/scoped-models` restricts the selection. Run `pi update --models` in a terminal to refresh model catalogs.

### Distinguish native Pi from Research Pi launchers

Both can use the command name `pi`. Shell aliases, functions, and PATH order determine which one runs. `pi --version` reports the Core version; it does not identify the Research Pi launcher by itself.

```sh
type -a pi
npm list -g --depth=0
```

| Launch route | Actual entry point | Default configuration and authentication directories |
|---|---|---|
| Native Pi | `pi` from its installer or `@earendil-works/pi-coding-agent` | `~/.pi/agent/` |
| Research Pi npm package | `@rosmarinas/research-pi/bin/pi.mjs` | `~/.config/research-pi/` and `~/.local/state/research-pi/agent/` |
| Research Pi source checkout | This repository's `run-pi.sh`, or a development link to it | This checkout's `.pi/` and `.env` |

When the command is ambiguous, call the npm package's own launcher directly:

```sh
research_pi_cli="$(npm root -g)/@rosmarinas/research-pi/bin/pi.mjs"
node "$research_pi_cli" setup
node "$research_pi_cli" paths
node "$research_pi_cli" --workspace /path/to/research-project
```

For a source checkout, launch from the Research Pi repository:

```sh
cd /path/to/Research-Pi
./run-pi.sh setup
./run-pi.sh paths
./run-pi.sh --workspace /path/to/research-project
```

`node bin/pi.mjs` uses user-level configuration by default; `run-pi.sh` enables source mode. Use the same entry point for setup and launch, then fill the file shown as `credentialsPath`. The Research Pi launcher automatically creates a missing `config.json`; `setup` also creates the credentials file. Native Pi discovering this checkout's `.pi/extensions` loads those extensions, but does not run the Research Pi launcher or apply its full Harness startup configuration.

## One subagent layer, distinct backend capabilities

The Leader delegates through one `subagent` tool. Runtime records actors, tasks, status, and messages. **Role describes the work; backend selects the integration; model and thinking configure execution.** Users set defaults, and the Leader can choose per task.

| Role | Default backend | Main responsibility |
|---|---|---|
| Pi Leader | Native Pi provider | Research direction, evidence interpretation, delegation, and integration |
| advisor | Codex | Design, architecture, competing explanations, and read-only review |
| executor | Codex | Implementation, experiments, tests, and verification |
| systems-optimizer (Systems Optimizer) | Codex | Experiment performance, starting with resources and whole-system analysis; executor authority |
| environment | Antigravity | Dependencies, SDKs, toolchains, and environment setup |
| general | Pi | Independent work using any model connected through Pi |

These preferences are injected into the Leader's instructions, not enforced as separate tools or mandatory routes. Pi runners share the Leader's model catalog and authentication while allowing independent model and thinking settings; they are not restricted to OpenCode Go. Codex native Web Search stays enabled by default. Optional DeepSeek search is not a prerequisite.

```mermaid
flowchart LR
    U[User] <--> L[Pi Leader]
    L <--> R[Project Runtime / mailbox]
    U <-->|Watch · message · steer| R
    R <--> C[Codex runner]
    R <--> A[Antigravity runner]
    R <--> P[Pi runner]
    D[Independent Analysis Session] -->|Short synthesis| R
```

Subagent views display **backend · role · model · thinking**, with inherited settings labelled `inherit`. Users can inspect workers and send instructions without going through the Leader. Switching runners uses an ordinary task/context message, not another handoff file.

Systems Optimizer is a peer of executor with the same execution authority and independent model, thinking and backend settings in `/models`. Its bundled `experiment-systems-optimization` skill starts with available CPU, RAM, GPUs/VRAM and allocations (asking when needed), then analyzes the whole experiment. It prioritizes experiment code, data movement, batching and scheduling, encourages primary-source research, and leaves mature library internals last.

The bundled `/skill:research-html` creates offline research documents with Chinese prose by default, English technical labels, interactive diagrams, and LaTeX. Source Han Sans, Inter, and JetBrains Mono are bundled; Chinese font shards are embedded as needed. One unified skill handles writing and visual design, with no online fonts or extra viewer service.

### Optional: connect other subagent backends

Prepare only the subagent backends you want to use:

| Backend | Setup | Authentication and model source |
|---|---|---|
| Pi | Reuse the API keys above, or complete `/login` inside Pi | Shares the Leader's Pi provider catalog and authentication |
| Codex | Install Codex CLI and run `codex login` | Independent Codex CLI login and model catalog |
| Antigravity | Install the CLI providing `agy`; run `agy` interactively for initial sign-in | Local Antigravity login and model catalog |

Pi's `/login` does not authenticate Codex CLI. Run `codex login` separately for that backend.

For an existing research project, start with:

```text
First recover the research state read-only: identify the goal, competing hypotheses,
existing evidence, failed approaches, and key open questions.
Do not launch a large experiment yet; propose the most informative next action.
```

### Choose models and thinking levels

Start with `/config`: Models and roles → Leader / Subagents / Codex internal subagents → role → backend, model, thinking. Edits keep the menu open; Esc goes back one level. `/models` goes straight to model settings, and `/models show` displays the full configuration. Choices come from each backend's own catalog.

```text
/models
/models show
/models advisor thinking high
/models systems-optimizer model gpt-6.1-sol
/models systems-optimizer thinking high
/models general backend pi
/models general thinking high
```

Choose backend, model, and thinking for each worker role in the panel. The Leader may override them for a single `subagent` call. Changes to role defaults affect new tasks, not tasks already running. Native Pi `/model`, `/settings`, `/scoped-models`, and `/login` remain available.

Agents spawned *inside* a Codex worker belong to its own call tree. Configure them with `/models internal`; they are not additional top-level Runtime Actors. See [unified model settings](docs/configuration.md#unified-model-settings) for Codex Fast and related controls.

### Observe and control subagents directly

```text
/actors
/subagents
/watch @actor
/message notify @actor Report the environment checks before installing new dependencies.
/steer @actor Validate the CPU path first; defer GPU experiments.
```

`/watch` selects an Actor and then offers **Switch in this terminal** or **Open a new terminal**. From another shell, run `pi watch --workspace /path/to/project`. The full-terminal view uses Pi's chat renderer and editor, with backend, role, model, thinking, and status in its header, plus recent responses and tool activity. Observation logs are not injected into the Leader's context.

Type directly as **User** to the selected subagent; `/ask`, `/reply`, and `/steer` are also available. Tab switches agents, PgUp/PgDn scroll, and Esc with an empty editor returns to the Leader. A separate viewer neither starts another model nor takes Leader ownership. If automatic terminal launch fails, it shows a copyable command.

Runtime unifies **messages and receipts between User, Leader, Analysis, and Subagents**, not lifecycle calls or internal tools. `start/status/wait/cancel/reconcile` remain APIs. Codex retains its native transport; Pi receives messages at a safe boundary; Antigravity messages remain in Runtime until its current turn settles. Delivery is not proof of execution.

### Reusing context across related work

The Leader decides whether context is useful: keep the same `mission` to continue, select an exact `jobId`, or choose another mission / `reuse=never` for independent work. Runtime implements this for every backend without semantic task classification or rigid routing. Continuations keep captured model/thinking settings even if role defaults change. Pi/Antigravity require a fresh context to change their model settings.

Codex retains durable jobs, same-workspace concurrency, write-scope coordination, and recovery. Pi and Antigravity runners keep independent processes for follow-up messages. **They are currently operable only while their owning Pi process is alive; shutdown closes them, and restart does not automatically recover them.** A unified entry point does not imply identical recovery or authorization capabilities.

## Workspace Runtimes and the shared Web Hub

Each project directory or Git worktree can run its own Runtime Host for its Leader session and tools. Workspaces using the same installation and state directory share one Web Hub. For browser-first use, run `pi open` in the worktree. It starts or reuses the Host and Hub and opens the browser on macOS. To open two projects from any directory:

```sh
pi open --workspace "/path/to/project-a"
pi open --workspace "/path/to/project-b" --no-browser
pi ps
```

Switch projects in the sidebar of the same browser page. The default local URL is [127.0.0.1:8174](http://127.0.0.1:8174/). For the TUI, run `pi` in the worktree and detach with `Ctrl+]` to leave its Host running.

| Task | Command |
|---|---|
| Start a background Host | `pi runtime start --workspace "/path/to/project-a"` |
| Inspect the workspace and Hub | `pi status --workspace "/path/to/project-a"` |
| Attach to the running Host | `pi runtime attach --workspace "/path/to/project-a"` |
| Restart the workspace Host in the background | `pi restart --workspace "/path/to/project-a" --background --no-web` |
| Stop the workspace Host | `pi stop --workspace "/path/to/project-a"` |
| Start the shared local Hub | `pi web start --local` |
| Show Hub URL and mode | `pi web status` |
| Restart the shared Hub | `pi web restart` |
| Stop the shared Hub | `pi web stop` |

After a GUI update, restart the Hub and refresh the page. Workspace tasks keep running. After a Runtime or startup configuration change, restart the affected Host. This interrupts its current turn and attempts to restore its previous session. Unfinished operations are not automatically replayed.

Omit `--workspace` when running workspace commands in the target directory. For a source checkout, use the absolute path to its `run-pi.sh` in place of `pi`. If an older installation has Web explicitly set to `off`, use `pi config web local` to enable automatic local Web access for interactive launches.

### Mobile browser access

On a signed-in Tailscale host, run `pi web restart --tailscale`, then open the private link from `pi web status` on your phone. Use `pi web restart --local` to switch back to local-only access.

## Project memory, not an ever-growing chat

- **ProjectView:** a fixed snapshot at initialization and compaction. Later progress enters through conversation, tool results, and messages instead of repeatedly rewriting the sent prefix.
- **Experiment ledger:** one lightweight record for the question, intervention, observations, validity, and next step. Ordinary probes and successful commands do not require documentation or copies of raw evidence.
- **Local search and compaction:** retrieve earlier sessions and experiments when needed; preserve structured research state and provenance rather than just a chat summary.
- **Plain messages:** Runtime, subagent, and Research Pi tools return traceable decision cards by default. They do not copy logs or long JSON. Read detail by section or evidence reference. User feedback and agent messages use a practical plain-technical-language profile based on ASD-STE100 and ISO 24495-1:2023; this is not a claim of certified compliance.

Long-running projects can maintain a short `RESEARCH.md` covering the research problem, final goal, overall approach, non-goals, and decision principles. Keep active runs, daily TODOs, and activity logs in Runtime and experiment records. The anchor is read when a snapshot is created; file edits do not rewrite an active Session's context. Communicate urgent changes in conversation.

`/runtime rotate` starts a new Leader Session with project state but no copied transcript. `/runtime new clean` creates a Session without inherited project memory; **it does not delete project records**.

## Two sessions: work continues, discussion stays separate

Run `pi` in one terminal to advance the research and `pi --analysis` in another to read results, ask questions, and discuss ideas.

![Research Pi dual-session workspace](docs/assets/dual-session-workbench.png)

Analysis reads the same project's work view without taking Leader ownership, modifying code, launching experiments, or scheduling subagents. Long discussions stay in their own Session. Send only the synthesis worth bringing to the main effort:

```text
/analysis send Current interpretation, key evidence, remaining uncertainty, and suggested next step
```

This is a proposal, not automatically research evidence. An independent Codex discussion session can use the same channel through `pi analysis context` / `pi analysis send`.

## Common entry points

| Entry point | Purpose |
|---|---|
| `/runtime` | ProjectView, Actors, Actions, mailbox, and Session status |
| `/actors`, `/subagents`, `/watch` | Collaboration members, tasks, and backend activity |
| `/message`, `/steer` | Direct Actor messages and task steering |
| `/models`, `/config` | Model assignments and other harness settings |
| `/memory <query>` | Search project history and experiment records |
| `/side <question>` | Isolated follow-up; promote useful results with `/side use <id>` |
| `/runtime rotate` | Rotate the Leader Session while keeping project state |
| `pi --analysis`, `/analysis send` | Independent read-only discussion and a short note to the Leader |
| `/boundary doctor` | Check project, Git, Python, sandbox, and Codex environment |
| `pi paths` | Find effective configuration, authentication directory, and state paths |

## Permissions and local data

`pi` and `pi restart` enable full access by default. The Leader and newly started execution subagents inherit the host user's filesystem, command, and network authority; Analysis and advisors remain read-only. Pi runners inherit the same access flag, Codex executors use the full filesystem/network profile, and Antigravity execution omits `--sandbox` while advisors retain sandbox and plan mode.

Use `pi --no-full-access`, `pi restart --no-full-access`, or the shell environment variable `RESEARCH_PI_FULL_ACCESS=0` to enable the project sandbox. Host commands, SSH, and external reads then use explicit authorization. `--full-access` overrides the environment; the last access flag wins. Existing resident Hosts keep their launch permissions, so run `pi restart` once after updating and inspect `/boundary` for effective access. Credentials must stay out of model context, logs, and commits. Load only trusted extensions: they execute in the host process.

Default installed-package locations are below. Source checkouts have separate configuration and state; `pi paths` is authoritative.

```text
~/.config/research-pi/        config.json, schema, credentials.env
~/.local/state/research-pi/   sessions, Runtime, memory, subagents, grants, trace
<research-project>/.pi/       local experiment ledger (hidden from Git status automatically)
```

Configuration and authentication do not belong in research repositories. Trace is off by default. `pi-traced` may record full prompts and tool content; use it only for short diagnostics. See the [security model](docs/security-model.md).

## Upgrade and development

Re-run the installation command, then **exit and restart older Pi processes**. `/reload` does not replace an already loaded Core. v1/v2 settings migrate to the unified subagent configuration; existing sessions, experiment records, and Codex jobs do not need deleting. Check role settings with `/models show` afterward.

For source development:

```sh
git clone https://github.com/RosMarinas/Research-Pi.git
cd Research-Pi
npm ci --ignore-scripts
./run-pi.sh setup
./run-pi.sh paths
# Fill .env at the checkout root as described in step 2, then start Pi
./run-pi.sh --workspace /path/to/research-project

npm run check
npm run check:package
```

Use `pi-raw` for comparison against the pinned, unmodified Pi Core. Keep `tests/` and local test fixtures out of version control and npm packages; delete obsolete tests. Release checks use only tracked source and the package manifest, without relying on local tests. Passing these checks does not establish account access to every model or validate research quality.

## Documentation

- [Basic guide (Chinese)](docs/pi-basic-guide.md)
- [Configuration, models, and concurrent execution](docs/configuration.md)
- [Pi 1.0 migration and validation limits](docs/pi-1-migration.md)
- [Runtime testing and recovery](docs/research-runtime-test-guide.md)
- [Security model and local data](docs/security-model.md)
- [Cache diagnostics](docs/cache-diagnostics.md)

## License

Original code and documentation are [MIT licensed](LICENSE). Third-party components retain their own licenses; see [Third-Party Notices](THIRD_PARTY_NOTICES.md).


## Mac Ghostty over SSH

Install the optional [Ghostty SSH integration](integrations/ghostty-ssh/README.md) on the Mac, then keep using ordinary `ssh` commands. `/watch` opens a native right split beside the requesting pane, reconnects to the same host and attaches the selected subagent. `/watch --here` stays in the current pane. Run `sh integrations/ghostty-ssh/install.sh` on the Mac; repeat installation and uninstall are supported.
