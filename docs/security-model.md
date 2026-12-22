# Security model and local research data

For vulnerability reporting and supported branches, see the repository-level
[security policy](../SECURITY.md).

This repository contains executable agent configuration. Treat its local runtime data as sensitive.

The source checkout is a fast-iteration development harness. Stable npm installs keep immutable package files separate from user configuration (`~/.config/research-pi` by default) and runtime state (`~/.local/state/research-pi` by default). Neither directory belongs in this repository or in a release tarball.

Never commit:

- `.env` or any real API key;
- local `.pi/config.json` or stable-install `credentials.env`; `config.json` is designed to be non-secret but remains a user-local preference file;
- `.npmrc`, private keys or credential files;
- `.pi/agent/*`, which contains generated Pi Core adapter settings, trust state, and traces for the current worktree;
- Pi sessions or traces, which contain prompts, reasoning, tool arguments and outputs;
- `.pi/memory/`, which is a rebuildable local search index derived from sensitive sessions and experiment records;
- `.pi/research/*.jsonl`, which may contain absolute paths, run IDs and project-sensitive observations;
- `.pi/codex/`, which contains delegated prompts, Codex JSON events, local process metadata and structured results;
- `.pi/subagents/`, which contains isolated Pi runner Sessions and their prompts/tool history;
- `.pi/runtime/`, which contains project Actor, Action and mailbox events and may include user or agent message text;
- model checkpoints, datasets or experiment artifacts unless deliberately versioned elsewhere.

`/watch` and the independent `pi watch` terminal read the same bounded public activity projection. Codex uses its existing audit stream; Pi and Antigravity batch normalized public Session events into a private display journal under the state directory. Viewing does not start a model, reconcile a job, claim the Leader, or write a heartbeat. Input explicitly queues a User message in Runtime; the owning process delivers it. The UI can shorten an expandable activity preview, but that preview is not used as a model-context summary. Common credential patterns are replaced wholesale where available, but redaction is best-effort; do not print credentials merely because the panel is local. Neither display journals nor the participant mailbox replace tool authorization.

Outside WSL, `pi` and `pi restart` enable full access by default. In a Leader Session it bypasses Pi's project sandbox and outside-path approval hook; newly started Pi execution runners inherit that access flag, Codex executors receive a root-write/full-network permission profile, and Antigravity execution runners omit `--sandbox`. The TUI shows `🔓 full access`. Analysis Sessions and advisors retain their read-only role. Full access can expose host files, sockets and credentials to model-generated commands, so task scope, secret handling and exact destructive-target checks still apply even though the OS boundary is removed. Full access grants the authority of the host account, not automatic root privileges.

Under WSL, `windows-wsl-research-pi` rejects `pi --full-access` and `RESEARCH_PI_FULL_ACCESS=1`. Leaders and Codex executors keep the project sandbox; Analysis Sessions and advisors remain read-only. Windows host mounts and executable interop remain excluded. Pi, Codex and Antigravity child environments remove the Windows interop bridge and Windows-mounted PATH entries.

`--no-full-access` or the shell environment variable `RESEARCH_PI_FULL_ACCESS=0` selects the project sandbox. Outside WSL, `--full-access` explicitly enables full access regardless of that environment variable; the last access flag wins. Existing resident Hosts and already running subagents keep their launch permissions. After updating the launcher or changing access policy, use `pi restart` (with `--no-full-access` if desired) to apply it to the Host and new jobs.

In sandbox mode, model-generated Pi shell commands use an OS sandbox runtime (Seatbelt on macOS, bubblewrap/seccomp on Linux). Codex subagents use Research Pi's Codex permission profiles; Pi runners load the same project-boundary extension in an isolated RPC Session; Antigravity runners use the CLI's `--sandbox`, with non-advisor tools pre-approved only inside that sandbox because headless mode cannot prompt. The current project is writable, including Git objects, refs, index and config; `.git/hooks` remains read-only. Proxy-aware Web traffic is allowed without a domain allowlist, but raw TCP clients such as OpenSSH do not receive implicit host access. Other user directories, Unix sockets, SSH agent access and secret-named environment variables are unavailable to ordinary model tool subprocesses. Pi shell has no general system-temp write access; macOS retains only the narrow `xcrun_db` cache paths Apple Git requires. Direct Pi file tools require human approval for outside or protected paths. Human-entered `!` / `!!` commands intentionally bypass the agent sandbox and run with the user's normal account permissions.

For a Git-backed research project, Research Pi locally excludes `/.pi/` through `.git/info/exclude`; it does not edit the shared `.gitignore`. Experiment records remain local and must not be committed. Codex retention runs at most once per day and archives only completed/failed/cancelled jobs that satisfy both configured age and count thresholds. The exact structured job/result remains in `codex/archive/jobs.jsonl`; active, input-required and `outcome_unknown` jobs plus Codex thread/context SQLite are never removed by this policy.

In sandbox mode, user-approved host capabilities are the escalation path shared by Pi and its Codex jobs. External reads resolve symlinks and reject known credential material. SSH grants bind one exact target and invoke the system SSH client with `BatchMode=yes` and strict known-host checking; credentials stay opaque. Host-command grants use structured argv with `shell:false`, require an in-project working directory, and may run any project entrypoint with the user's host authority. Once/session grants match the complete argv and session grants expire after 24 hours. Project grants persist by canonical project root: SSH grants match one exact target, while command grants match the explicitly displayed argv prefix and approved cwd. Supplying a grant ID restores that existing cwd but cannot change its argv authority; an omitted cwd is inferred only when all matching active grants identify one cwd, otherwise execution fails as ambiguous. Code-string forms such as `sh -c`, `python3 -c`, and `node -e` default to an exact full-argv project rule rather than a broad interpreter prefix. The older project-script mode remains available when exact SHA-256 plus exact argv pinning is desired.

Host-command is intentionally broader than opaque SSH: the process receives operational host environment such as `HOME`, `SSH_AUTH_SOCK`, virtual-environment and `UV_*` settings, while API-key/token-named variables are removed. Code run through an approved command can still read files and use credentials available to the user's account, so approve only reviewed project entrypoints and narrow prefixes. Persistent grants live in the user runtime-state capability ledger (or the Git-ignored `.pi/capabilities/` in source development mode), never in repository policy files, and can be revoked with `/boundary revoke`. A project cannot grant itself host authority by editing tracked files.

Under WSL, host-command and project-script grants are one-shot; older session/project command grants are ignored. Only opaque SSH-target trust may persist. Windows executables and host-mount references are rejected. The session and command-prefix rules above apply outside WSL. See the [Windows / WSL2 guide](windows-wsl-guide.md).

This broker does not make a remote account itself safe: after trusting an SSH target, remote commands have the authority of that account. It also does not make a trusted command intrinsically safe: changed project code behind a trusted prefix executes with host authority. Project trust is a user assertion about that project and entrypoint, not a content hash.

An Analysis Session adds a role-level read-only boundary above those project capabilities. CodeMode runs JavaScript with the same permission checks on nested tool calls as on direct calls. Analysis scripts can store intermediate values on the current session branch. They have no `models.*` access, including after a Leader switches to Analysis. It cannot claim the Leader attachment, consume the Leader mailbox, mutate Project State, use project write tools, or start or steer subagent work. It may run local shell commands inside an OS-enforced read-only project profile; only the project-local Runtime temp remains writable for ordinary tool compatibility. Its shell has the same public Web access as the sandboxed Leader, without a domain allowlist; structured Web tools are also available. Host credentials and raw SSH remain subject to host-capability authorization. It may also read approved external files. Conservative SSH inspection commands are accepted automatically on a trusted target; a broader remote command can request an exact once/session grant from the user without promoting the Session, and that grant cannot broaden into target-wide trust. Credential-reading commands remain forbidden. Analysis may disable ProjectView injection with `/runtime context off` without changing its role.

Pi Analysis sessions and Pi/Codex advisors use `<project>/tmp/pi` for disposable scratch, with `TMPDIR`, `TMP`, and `TEMP` set to that directory. Pi Core output files also use it, and native Pi subagents load the same artifact handling as the Leader: large output references point into `tmp/pi/context-artifacts/<session>/`. Each worktree gets its own temp directory; a symlink escaping the project is rejected. Source files remain read-only for advisors; Codex grants write access only to this temp subtree, following its [permission profile precedence](https://learn.chatgpt.com/docs/permissions#filesystem-permissions). Pi adds `/tmp/pi/` to the local Git exclusion alongside `/.pi/` when necessary. Transport and sandbox-control sockets retain a short system path because Unix socket names cannot accommodate long project paths. These changes do not relocate saved sessions or historical artifact references.

This is a Harness policy, not a remote operating-system sandbox. The same SSH account may have write authority, so an approved exact Analysis command can have the side effects shown in the approval dialog. A hard remote read-only guarantee requires a separate read-only Unix account, forced-command wrapper, filesystem permissions, or an equivalent server-side control. Promotion is required for ongoing project execution ownership, not for a narrowly reviewed remote inspection command.

In sandbox mode, Codex CLI retains internal compatibility paths for system temporary directories even when a permission profile requests that system temp be denied. The Harness redirects `TMPDIR` into the project and instructs delegated work not to use outside temp paths. Other user directories remain OS-denied, but the Codex executor's system-temp boundary is currently defense in depth rather than a boundary as strong as the Pi shell's.

To keep normal commits usable without exposing `~/.gitconfig`, trusted harness startup reads only global `user.name` and `user.email` and injects those four author/committer environment fields. No credential helper, include, alias, signing-key or remote configuration is forwarded.

System runtime access is a separate read-only zone, compiled into both the Pi sandbox and Codex permission profiles. On macOS the trusted launcher resolves the active Developer directory with `xcode-select -p`, canonicalizes it, grants that directory read access, and injects `DEVELOPER_DIR`. Optional additional runtime roots require `RESEARCH_PI_RUNTIME_ROOTS`; roots under the user's home additionally require the explicit high-risk opt-in `RESEARCH_PI_ALLOW_HOME_RUNTIME_ROOTS=1`, because read/execute permission also makes their contents model-readable.

Every Codex job performs a model-free sandbox preflight before App Server startup. The trusted launcher resolves the configured Codex executable through PATH and symlinks once, then uses that canonical path for both preflight and App Server startup. An npm installation receives read access to the Codex package and its native platform package, without exposing the rest of the user's home directory. Preflight verifies that Codex can re-execute itself under the exact advisor/executor profile, then checks `git --version`, repository status, writable scratch, and an available `python3`. Each failed command stops the probe. `pi doctor` also probes both the read-only and writable Pi shells. `/boundary doctor` runs the same diagnosis in a separate process, even if Session sandbox initialization failed, without resetting the active Session's sandbox.

On Ubuntu 24.04+, `kernel.apparmor_restrict_unprivileged_userns=1` can move an unprofiled `bwrap` process into `unprivileged_userns`. Symptoms include `loopback: Failed RTM_NEWADDR`, UID-map denial, and `apply-seccomp` failing to write `setgroups`. Both bwrap and sandbox-runtime's nested seccomp layer need capability-bearing user namespaces. A bwrap-only AppArmor exception keeps the global restriction enabled:

```text
abi <abi/4.0>,
include <tunables/global>
profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
```

An administrator can install that policy as `/etc/apparmor.d/bwrap-userns-restrict` and load it with `sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict`, reviewing any existing policy before replacing it. It permits bwrap and its descendants to create user namespaces; bwrap and the seccomp helper still enforce the configured filesystem, PID, capability and socket boundaries. Ubuntu's alternative profile that denies all child capabilities can still reject sandbox-runtime's nested seccomp helper. Research Pi does not change system policy automatically; rerun `pi doctor` after a system repair.

The Linux wrapper also restores project-local scratch after a read-only project mount, before credential masks, and restores only the generated proxy sockets after hiding system temp. This keeps scratch writable and Web requests functional while preserving source and credential restrictions.

This is a capability boundary, not a guarantee that project-local code is benign. A permitted command may still delete project files, create commits, consume compute, contact public services, or modify scripts that a human later runs. Review the project and delegation objective accordingly.

Before every release or first push, inspect:

```sh
git status --short --ignored
git diff --cached --stat
git diff --cached
```

If a credential is ever staged or committed, remove it from history and revoke or rotate it immediately. Removing the file in a later commit is not sufficient.
