# Research Pi

English · [简体中文](README.zh-CN.md)

[![Node.js](https://img.shields.io/badge/node-%3E%3D22.19-339933)](docs/installation.md)
[![Pi Core](https://img.shields.io/badge/Pi%20Core-1.10.0-0f766e)](#)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20WSL2-475569)](docs/installation.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Session is not enough for research. Project is.**

A research-first multi-agent workbench for AI, robotics, communications, optimization, and simulation. It cares about more than whether code compiles—it tracks whether an experiment tested your hypothesis, what conclusions the evidence supports, and what to run next.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/web-hub-dark.webp">
  <img alt="Research Pi Web Hub with the Leader’s wind power forecast table and the Analysis error chart side by side" src="docs/assets/web-hub.webp">
</picture>

*In the Wind Atlas demo, Leader delegates the forecast comparison while Analysis reviews the results using simulated data.*

For this Windows WSL2 branch, follow the [WSL2 setup and isolation guide](docs/windows-wsl-guide.md).

## Why Research Pi?

In real research, work spans days, branches, and dozens of runs—an ordinary chat session forgets your hypotheses, mixes up evidence, and dies the moment you close your terminal. **Research Pi** moves goals, experiment ledgers, and multi-agent coordination to the **project level**, while keeping every workspace's **Runtime Host** alive in the background so you can switch seamlessly between terminal TUI, desktop browser, and phone.

## Highlights

- **Project Memory, Not Endless Chat**: Goals, hypotheses, experiment ledgers, and key decisions live in the project. Rotate sessions or switch models without re-explaining your research thread.
- **One Leader, A Mixed Specialist Team**: Delegate implementation and code review to **Codex**, environment setup to **Antigravity**, and general tasks to any **Pi** model—then inspect or `/steer` any subagent directly.
- **Close the Terminal, Keep Research Running**: Each workspace runs its own resident Runtime Host (`Ctrl+]` detaches TUI safely). A single shared **Web Hub** connects to all live workspaces on desktop or mobile via **Tailscale**.
- **Lightweight Experiment Ledger**: Capture hypothesis, intervention, observation, and next step in one structured record—preserved across context compaction with full provenance.
- **Dual-Session Workbench**: Keep one terminal driving execution while a separate read-only `pi --analysis` session inspects results and sends concise syntheses back to the Leader.
- **Flexible Isolation**: Full access by default for research velocity, or switch any launch to the project sandbox with `--no-full-access`.

## Visual Showcase

| Dual-Session Workbench | Architecture Overview |
|---|---|
| ![Dual-Session Workbench](docs/assets/dual-session-workbench.webp) | ![Research Pi Architecture](docs/assets/research-pi-architecture.webp) |

## Quick Start

Requires **Node.js `>=22.19`** and **Git** ([Linux/WSL2 prerequisites](docs/installation.md#linux--wsl2-sandbox-dependencies)).

```sh
# 1. Install and initialize
npm install -g 'git+https://github.com/RosMarinas/Research-Pi.git#windows-wsl-research-pi'
pi setup

# 2. Add your API key (DeepSeek / OpenCode Go / Z.AI) or use /login inside Pi
#    See docs/configuration.md for paths and provider options

# 3. Start in your research project (TUI + Web Hub) or open directly in browser
cd /path/to/your-research-project
pi          # interactive TUI (or `pi open` for background Host + browser)
```

Pi Core 1.10.0 adds `gpt-6.3-astra` for `openai` and `openai-codex`. After upgrading, restart the Host to load the new Core, then use `/model` to select it. Existing model defaults stay unchanged.

The model panel uses Pi Core’s live thinking levels and previews [Adaptive and Fixed research compaction](docs/configuration.md#research-compact-and-projectview) for each Pi model.

<details>
<summary>Linux / WSL2 dependencies & running from source</summary>

- **Ubuntu / Debian**: `sudo apt-get update && sudo apt-get install -y ripgrep bubblewrap socat`
- **Source checkout**:
  ```sh
  git clone https://github.com/RosMarinas/Research-Pi.git && cd Research-Pi
  npm ci && ./run-pi.sh setup
  ./run-pi.sh --workspace /path/to/your-research-project
  ```
- See [Installation](docs/installation.md) and [Troubleshooting](docs/troubleshooting.md) if you also have native Pi installed.

</details>

## How It Works

```mermaid
flowchart LR
    T["TUI Client (pi)"] --> H1["Workspace A Host"]
    W["Shared Web Hub (pi web)"] <-->|"Unix Sockets"| H1
    W <-->|"Unix Sockets"| H2["Workspace B Host"]
    M["Phone / Remote (Tailscale HTTPS)"] <--> W
    H1 --> L["Pi Leader"]
    L <--> R["Runtime Mailbox & Ledger"]
    R <--> C["Codex"]
    R <--> A["Antigravity"]
    R <--> P["Pi Runners"]
    D["Analysis Session (pi --analysis)"] -.->|"synthesis"| R
```

- **Stopping or restarting the Web Hub (`pi web restart`)** reloads the UI without interrupting any running Runtime Host.
- **Detaching the TUI (`Ctrl+]`)** leaves the workspace Host and all active subagents running in the background.

## Common Commands

| Command | Purpose |
|---|---|
| `pi` / `pi open` | Start or attach workspace Host (`open` launches in background + browser) |
| `pi ps` / `pi status` | List all running Runtime Hosts and Web Hub status |
| `pi stop` / `pi restart` | Stop or restart current workspace Host (add `--all` for all Hosts) |
| `pi web start [--tailscale]` | Start the shared Web Hub locally or over Tailscale Serve HTTPS |
| `pi web autostart enable` | Enable macOS LaunchAgent autostart for the Web Hub |
| `/models` · `/config` | Configure Leader and per-role subagent models and thinking levels |
| `/actors` · `/watch @actor` | Inspect live subagent transcripts, tool activity, or send `/steer` |
| `/memory <query>` · `/runtime-memory` | Search project history and experiment ledger records (`/runtime-memory` inspects Host RSS/cache stats) |
| `pi companion` | [V4 Personal Research Digital Twin](docs/pi-basic-guide.md#个人科研数字孪生git-markdown-思维库--dots-对等接入): Git-backed YAML+Markdown Vault (`MIND.md`, `THREADS.md`, `notes/`), local SQLite trigram FTS5 index, two-stage Dreamer (3m) + Deep Synthesis Routines (10m), Action Cards, Leader ambient recall, and a 15-tool Dots stdio MCP server |
| `pi --analysis` · `/analysis send` | Open an isolated read-only discussion session alongside main work |
| `/boundary doctor` | Verify Git, Python, sandbox, and Codex environment health |

## Documentation

- **Getting Started**: [Installation & Prerequisites](docs/installation.md) · [Basic Guide](docs/pi-basic-guide.md) · [Configuration & API Keys](docs/configuration.md) · [Troubleshooting](docs/troubleshooting.md)
- **Architecture & Workflows**: [Subagent Collaboration](docs/subagent-conversations.md) · [Shared Web Hub](web/README.md) · [Mobile Access (Tailscale)](docs/mobile-web.md) · [Security Model](docs/security-model.md)
- **Integrations & Reference**: [Ghostty SSH Split Integration](integrations/ghostty-ssh/README.md) · [Changelog](CHANGELOG.md)

## License

Original code and documentation are released under the [MIT License](LICENSE). Third-party components retain their respective licenses in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
