# Research Pi Web Workspace

Web interface for managing local Research Pi Hosts, worktrees, subagents, experiment ledgers, and artifacts.

## Starting the Web UI

Run from the repository root:

```sh
# Local-only mode (http://127.0.0.1:8174)
./run-pi.sh ui start

# Local + Tailscale Serve HTTPS remote access
./run-pi.sh ui start --tailscale

# Check status and print the #token=... remote URL
./run-pi.sh ui status

# Stop or restart
./run-pi.sh ui stop
./run-pi.sh ui restart --tailscale
```

Options:
- `--port <n>`: Local HTTP port (default `8174`)
- `--tailscale`: Expose via `tailscale serve --https=<port>` with dual authentication (`tailscale-user-login` + persisted access token)
- `--https-port <n>`: Tailscale Serve HTTPS port (default `8443`)
- `--auto-https-port`: Pick the next free HTTPS port if `8443` is occupied
- `--open`: Open the local URL in the default browser on macOS
- `--foreground`: Run attached in the current terminal

## macOS Autostart (LaunchAgent)

```sh
# Enable login autostart (with optional --tailscale)
./run-pi.sh ui autostart enable --tailscale

# Check status or disable
./run-pi.sh ui autostart status
./run-pi.sh ui autostart disable
```

## Remote Access Security

- The server always binds strictly to `127.0.0.1` and never listens on `0.0.0.0`.
- When `--tailscale` is enabled, remote requests must match the local Tailscale identity (`tailscale-user-login`) and authenticate with the persisted token in `.pi/web-ui/token` (via the `#token=...` URL or login prompt), issuing an `HttpOnly; Secure; SameSite=Strict` cookie.
- macOS-local UI capabilities (system folder picker and Reveal in Finder) are disabled automatically for remote sessions; use path input to open projects remotely.
