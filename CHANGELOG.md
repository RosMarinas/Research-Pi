# Changelog

## Recent Updates

- **Unified Two-Layer Architecture & `pi web` Hub**:
  - Consolidated the per-project web gateway into a single global **Web Hub** (`web/server.mjs`) that connects directly to every active workspace Runtime Host over Unix sockets.
  - Unified CLI entrypoints: `pi` / `pi open` / `pi ps` / `pi status` / `pi stop [--all]` / `pi restart [--all]` / `pi runtime` manage workspace Runtime Hosts; `pi web [start|status|stop|restart|autostart]` manages the global Web Hub and macOS LaunchAgent (`com.research-pi.web`) without interrupting running Hosts.
  - Added Tailscale Serve remote access with dual authentication (`tailscale-user-login` + persisted token + `HttpOnly; Secure; SameSite=Strict` cookies) and sidebar Host controls (`Restart Host` / `Stop Host`).
- **Workstreams & Project-Management Skill**:
  - Experiments and writing can keep separate progress per workstream within a branch, retaining subagent command continuity across session switches and preserving provenance for cross-branch adopted evidence.
  - Subagents start and resume in the background by default (up to 10 Codex executors per workspace).
- **Pi Core 1.4.0 & Prompt-Prefix Stability**:
  - Fixed prompt-prefix changes after tool continuations in Runtime-triggered runs.
  - When upgrading from an older version, restart active Research Pi Runtime Hosts (`pi restart --all`) and resume your existing session; `/reload` only reloads extensions and does not upgrade Core in a running process. Keep existing session and Runtime records.
