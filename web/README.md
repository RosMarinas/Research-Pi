# Research Pi Web Hub

Unified Web interface for managing local Research Pi Runtime Hosts, worktrees, subagents, experiment ledgers, and artifacts.

## Two-Layer Architecture

1. **Per-Workspace Runtime Host**: Each workspace runs one resident Runtime Host (`native-runtime-process.mjs`) owning execution, tools, subagents, and session files. Detaching the TUI (`Ctrl+]`) or stopping/restarting the Web Hub never interrupts background Runtime Hosts.
2. **Global Web Hub**: One `web/server.mjs` process connects directly to every active Runtime Host over Unix sockets and serves the browser UI + optional Tailscale HTTPS gateway.

## CLI Entrypoints

Run via `./run-pi.sh` (or `pi` when installed):

```sh
# Workspace Host + TUI (also ensures Web Hub if `pi config web` is enabled)
./run-pi.sh

# Open workspace in background Host + Web Hub (no terminal occupied)
./run-pi.sh open [--tailscale] [--no-browser]

# Inspect workspace or all running Runtime Hosts
./run-pi.sh status
./run-pi.sh ps

# Stop or restart Runtime Hosts (only the workspace Host, or --all)
./run-pi.sh stop [--all]
./run-pi.sh restart [--all]
./run-pi.sh runtime [ls|start|attach|status|restart|stop] [--all]
```

### Global Web Hub (`pi web`)

```sh
# Local-only mode (http://127.0.0.1:8174)
./run-pi.sh web start

# Local + Tailscale Serve HTTPS remote access
./run-pi.sh web start --tailscale

# Check status and print the #token=... remote URL
./run-pi.sh web status

# Stop or restart Web Hub (never touches running Runtime Hosts)
./run-pi.sh web stop
./run-pi.sh web restart --tailscale
```

Options:
- `--port <n>`: Local HTTP port (default `8174`)
- `--tailscale` / `--local`: Force Tailscale Serve mode or local-only mode
- `--https-port <n>`: Tailscale Serve HTTPS port (default `8443`)
- `--auto-https-port`: Pick the next free HTTPS port if `8443` is occupied
- `--open`: Open the local URL in the default browser on macOS
- `--foreground`: Run attached in the current terminal

## macOS Autostart (LaunchAgent)

```sh
# Enable login autostart (with optional --tailscale)
./run-pi.sh web autostart enable --tailscale

# Check status or disable
./run-pi.sh web autostart status
./run-pi.sh web autostart disable
```

## Remote Access Security

- The server always binds strictly to `127.0.0.1` and never listens on `0.0.0.0`.
- When `--tailscale` is enabled, remote requests must match the local Tailscale identity (`tailscale-user-login`) and authenticate with the persisted token in `.pi/web-ui/token` (via the `#token=...` URL or login prompt), issuing an `HttpOnly; Secure; SameSite=Strict` cookie.
- macOS-local UI capabilities (system folder picker and Reveal in Finder) are disabled automatically for remote sessions; use path input to open projects remotely.
