# Installation & System Prerequisites

## Requirements

- **Node.js** `>=22.19`
- **Git**
- **OS**: macOS, Linux, or Windows via **WSL2** (store projects inside the WSL2 Linux filesystem, not `/mnt/c` mounts).

## Linux / WSL2 Sandbox Dependencies

The Linux/WSL2 project sandbox requires `ripgrep` (`rg`), `bubblewrap`, and `socat`:

- **Ubuntu / Debian**:
  ```sh
  sudo apt-get update
  sudo apt-get install -y ripgrep bubblewrap socat
  ```
- **Fedora**:
  ```sh
  sudo dnf install ripgrep bubblewrap socat
  ```
- **Arch Linux**:
  ```sh
  sudo pacman -S ripgrep bubblewrap socat
  ```

Pi reuses or downloads `rg` into its user tool directory; pre-install these packages for offline environments. If you encounter `ripgrep (rg) not found`, confirm `rg --version` works in your shell and run `pi restart` in the project directory to reinitialize the resident Host (reattaching a terminal alone reconnects to the existing Host).

## Install & Initialize

```sh
npm install -g 'git+https://github.com/RosMarinas/Research-Pi.git#main'
pi setup
pi paths
```

`pi setup` creates `config.json` and an empty `credentials.env` at the `credentialsPath` printed by `pi paths`. See [Configuration & Models](configuration.md#api-keys-one-file-for-all-three-providers) for API key setup and `/login` alternatives.

## Optional Subagent Backends

Install only the backends you plan to use:

| Backend | Setup | Auth & Model Catalog |
|---|---|---|
| **Pi** | Reuses configured API keys or `/login` inside Pi | Shared with the Leader |
| **Codex** | Install Codex CLI and run `codex login` | Independent Codex CLI login & catalog |
| **Antigravity** | Install `agy` CLI and run `agy` interactively once | Local Antigravity session & catalog |

## Metric curves

The Web Hub reads W&B and SwanLab run links on demand. From the Research Pi checkout, install the SDK for each provider you use:

```sh
uv venv --python 3.12 web/.local/metrics-python
uv pip install --python web/.local/metrics-python/bin/python wandb swanlab
```

The Hub discovers this environment on the next **Load curve** click. If you already have the SDKs installed elsewhere, set `RESEARCH_PI_METRICS_PYTHON` to that Python executable in the Hub's environment and restart the Hub. Private runs require the corresponding provider credentials on the Hub machine. Enter the exact logged metric key, for example `train/loss`.
