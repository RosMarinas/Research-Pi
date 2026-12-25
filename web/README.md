# Research Pi Web Hub

Unified Web interface for managing local Research Pi Runtime Hosts, worktrees, subagents, experiment ledgers, and artifacts.

## Two-Layer Architecture

1. **Per-Workspace Runtime Host**: Each workspace runs one resident Runtime Host (`native-runtime-process.mjs`) owning execution, tools, subagents, and session files. Detaching the TUI (`Ctrl+]`) or stopping/restarting the Web Hub never interrupts background Runtime Hosts.
2. **Global Web Hub**: One `web/server.mjs` process connects directly to every active Runtime Host over Unix sockets and serves the browser UI + optional Tailscale HTTPS gateway.

## CLI Entrypoints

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

### Tailscale access

Use `pi web restart --tailscale` to switch the shared Hub to private remote access. Retrieve the URL with `pi web status`. Use `pi web restart --local` to switch back.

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
- The system folder picker is local-only. **Reveal in Finder** also works when the Hub Mac visits its own Tailscale URL. The authenticated request must come from that Mac's Tailscale IP. Other devices get **Reveal in Files**, which selects the file in the Web UI's worktree tree.
