# Subagent conversations

New Pi subagents run the same `AgentSessionRuntime` and `InteractiveMode` as the Leader, in their existing owned child process. `/watch` attaches to that process's private terminal socket. It does not create a second model session or replay a task. Native history, tools, streaming output, thinking visibility, editor, token/context footer and model menus therefore come from the original Pi UI.

## Use

- `/watch` on the Leader: search conversations by name, role or model. Choose the same terminal or a new terminal. With the Mac SSH integration, open a native Ghostty right split automatically; `/watch --here` stays in this terminal.
- `/agents` inside a native subagent: search and switch conversations. Leader is a fixed entry.
- `/leader` or `Ctrl+]`: return/detach. The subagent continues, retaining its editor draft and transcript position. A standalone watch terminal exits back to its shell.
- User-started discussion turns stay in the subagent conversation: completion, failure, cancellation and input requests do not automatically enqueue Leader messages. A User steering a still-running Leader task does not remove that original task’s completion notification. An explicit new Leader instruction restores reporting.
- `/leader <message>`: queue a message from **you** to the Leader. Its receipt identifies delivery; this does not impersonate the subagent.
- `/model`: the native model picker. History remains in the same session. An already running model call keeps its original model; subsequent calls use the new selection.
- In the selected Web or terminal conversation, plain text and `/squeue <message>` start work when idle and wait for the current task to finish when busy. Plain text also answers a pending user question.
- `/steer <message>` redirects the current task. Pi interrupts active model sampling and uses the new input in its next request. A tool batch already executing can finish. Codex uses native turn steering. A busy Antigravity worker reports that steering is unavailable and keeps running. Use `/squeue` to explicitly schedule a later message.
- The subagent's `message_leader` tool sends its own questions/progress through the existing Runtime mailbox. Leader follow-ups enter the same live session.

The native footer reports the selected session's own usage and model. The conversation status identifies the target and provides return/switch shortcuts. Other agents' completion, failure and input requests appear as notifications/status. Host-capability requests, including an advisor's external-file reads, go to the owning Leader's permission policy and UI. Existing grants and explicitly enabled Leader full access are honored; otherwise the approval appears in the Leader session with the requesting agent's identity. Approval or denial resumes the same tool call. Cancellation dismisses its pending review. The advisor retains its read-only role. Other native input dialogs remain in the owning conversation and can be answered with `/watch`.

## Existing sessions and boundaries

Already-running legacy RPC agents and non-Pi backends retain the journal view. They cannot be retrofitted with a native terminal without restarting their process; no automatic restart is performed. The journal now renders recorded tool names, arguments and results instead of synthetic `activity {}` cards. Historical details that were never recorded cannot be reconstructed.

Multiple terminal clients mirror one native viewport, matching the existing Leader host. They do not have independent viewport sizes. The Leader still owns subagent lifetime and mailbox delivery; closing the Leader process ends its owned children as before. Terminal detachment alone does not do so.

Native advisors share the Leader's project-local artifact handling. Temporary scripts, caches and full tool output use the active project's `tmp/pi` directory; the shell receives this path through `TMPDIR`, `TMP` and `TEMP`. Reading these output references needs no host-capability grant. Advisor and Analysis source access stays read-only, with disposable scratch allowed in the designated temp directory.

## Project continuity and mailbox delivery

Subagents belong to the **Project** (and workspace), not a single Leader Session:

- **Session switches**: Switching, resuming, or starting a new Leader Session detaches the prior session's UI context without cancelling running or idle subagents. Warm Pi subagents keep their child process and `/watch` native terminal intact, hibernated (`cold`) Pi jobs persist durable metadata (`job.json`) for rehydration across sessions or host restarts, and workspace jobs rebind to the newly attached Leader Session. Only stopping the resident Host process tears down live children.
- **Coalesced and tiered Leader mailbox**: `ask`, `result`, `steer`, and `analysis_handoff` notifications are *waking* updates; ordinary `notify` progress/mid-discussion updates and `reply` messages are *passive* and do not wake an idle Leader turn on their own (waiting until the next genuine user turn or session boundary). Older `notify` updates from the same actor are superseded by newer ones or by a terminal `result`, terminal results already seen via a `subagent` tool call are auto-consumed, and multiple queued updates are combined into a single `RUNTIME MAILBOX DIGEST` triggering at most one Leader turn (preserving unanswered `ask` items with `requestId` until answered). Analysis handoffs retain their full text in the digest, including multiline reasoning and code. The standard Runtime limit of 16,000 characters applies to each message.

## Performance monitoring

`/perf on` enables the built-in lightweight monitor; `/perf status` shows the current window and counters, and `/perf off` disables it. The footer updates every two seconds while locally enabled. Use it on the Leader to see that Node process plus samples from its live Pi subagents, or inside a subagent to inspect that process directly. Child samples include their age; allow roughly 4 seconds for the first child sample. Old processes without the plugin must be restarted normally before they can expose it; do not interrupt an existing experiment just to upgrade monitoring.

CPU is interval CPU time divided by wall time, with **100% meaning one fully used CPU core**. RSS/heap are current Node-process memory; event-loop p99 is measured with a 20ms histogram resolution. These values include model streaming, parsing, extensions and UI in that process. They do **not** include shell subprocesses, remote servers or GPU usage, and they do not isolate the harness's causal overhead.

Instrumented counters/rates:

- `ownerEvents`, `ownerBytes`: child-to-owner event IPC (including monitoring replies).
- `journalWrites`, `journalBytes`: successful display-journal appends only, not total OS disk I/O or native session/ledger writes.
- `toolSnapshotsCoalesced`: replaced intermediate tool snapshots in the journal batch.
- `renderRequests`, `rendersSuppressed`: requested redraws versus redraws skipped when no terminal is attached; not actual frame counts.
- `terminalWrites`, `terminalBytes`: bytes submitted to the headless terminal, not multiplied by client count.

Counters start when monitoring is enabled. Missing counters mean no instrumented events in that monitoring period; a missing child sample is unknown, not zero. The monitor has no automatic files, hashes or per-token disk writes. Disabled monitoring has no sampling timer/histogram; instrumented call sites only check an enabled flag. Enabled child sampling travels over the existing owner pipe and does not update the Runtime ledger.

To check a real workload, enable monitoring before it starts, inspect `/perf status` while watching a subagent, then detach with `Ctrl+]` and inspect again from the Leader. Compare CPU and terminal traffic at similar workload phases; these observational samples alone do not establish an exact UI overhead percentage. Turn monitoring off when finished. Leader-controlled sampling turns monitoring on/off in its children; a standalone child `/perf on` remains local until the Leader next changes its monitoring setting.

The optimized transport strips cumulative assistant snapshots and coalesces replaceable tool output over 100ms. Journal batches keep only the latest intermediate/final result per tool call per 400ms batch, retaining start arguments and final results. Native sessions still own the complete conversation. Hidden subagents retain conversation components but skip terminal redraws, progress animation and peer-state disk polling; attachment redraws their current state.

## Follow the requesting terminal

**Open a new terminal** runs on the physical client that requested it. Each attached client captures its own terminal environment; the resident Host and nested watch sessions forward requests to that client. The Host also binds the open action to its initiating client before asynchronous launch setup, so another client's input cannot retarget that action.

Terminal selection and application launching are separate steps in `terminal-launcher.mjs`. Inside tmux, Pi uses the exact socket and the session belonging to the current pane. Otherwise, `TERM_PROGRAM` identifies the current application and takes precedence over inherited variables from other applications. If it is absent, Pi accepts only an unambiguous application-specific marker. Unknown, conflicting or unsupported environments receive an error and a manual watch command. A failed launcher does not switch to Terminal.app or an OS default terminal.

| Requesting environment | New-terminal mechanism |
| --- | --- |
| Ghostty on macOS | Native right split in the requesting pane, matched by the physical client's TTY; verified with Ghostty 1.4 |
| Mac Ghostty → SSH → Linux | [Mac SSH integration](../integrations/ghostty-ssh/README.md): private reverse socket, native right split, automatic SSH and exact watch target |
| Ghostty on Linux | `ghostty +new-window` in the running application |
| VS Code, Antigravity and compatible IDEs | Window-local Research Pi Terminal bridge |
| iTerm2 | Native window creation with a command |
| macOS Terminal.app | Native `do script`, selected only for an Apple Terminal client |
| WezTerm | `wezterm cli spawn`, retaining the client pane/mux context |
| kitty | Remote-control launch through the client's `KITTY_LISTEN_ON` endpoint |
| tmux | `new-window` on the initiating pane's session and socket |

The IDE bridge registers terminal PIDs so existing IDE terminals can discover it after installation or an IDE reload. If missing, Pi identifies that IDE and installs the bundled extension through its own CLI. Automatic installation needs Python 3 for the bundled VSIX packager. A Ghostty or other standalone terminal client never selects this bridge merely because it inherited IDE variables.

On macOS Ghostty, the watch view opens beside the requesting pane, matching the default `Command+D` layout. Pi calls the native split API and locates the source by TTY, so a change of window focus cannot move the split elsewhere. If the source pane cannot be identified, Pi reports the problem instead of splitting an arbitrary front window. This requires a Ghostty scripting dictionary exposing terminal TTYs, as in Ghostty 1.4; no keyboard event is generated.

For Mac Ghostty over SSH, install the [Mac integration](../integrations/ghostty-ssh/README.md) once and keep using normal `ssh` commands. The SSH client captures its own bridge endpoint, so the Host forwards watch requests back to the exact requesting Mac pane. Other SSH clients need an IDE bridge or tmux for automatic opening; otherwise Pi supplies a manual command. Same-terminal switching needs no application automation. To load new client launch code, detach with `Ctrl+]` and run `pi` again in the intended terminal; the resident Host and its agents continue. The Host-side action binding loads at the next normal Host restart.

Direct User instructions in a subagent conversation can authorize work and
revise the Leader assignment without a second Leader approval. Host capability
checks still apply. New capability requests use the subagent's local approval
UI when its terminal is attached; otherwise they use the owning Leader's UI.
Requests already displayed stay in their original UI.

Explicit `/leader` and `message_leader` messages retain their body and include
the source job identity. They are directed discussion, not legacy job-status
requests. Busy Leaders receive them as follow-ups without aborting active work.
Unsolicited private user discussion is still not forwarded automatically.

## Monitoring an experiment

The Leader and workers choose how and when to check. With `watch_run`, `action=start` defaults to a timer. The Host wakes the registering conversation with the task in `label`. Use `afterMs` for a delay, `at` for a timestamp with a time zone, and optionally `everyMs` for recurrence. A recurring timer with only `everyMs` fires first after one interval.

```json
{"action":"start","label":"Review validation metrics and decide whether to continue","afterMs":1200000}
```

The Host runs checks while resident, normally on a five-second tick. Missed intervals coalesce on restart. A busy worker receives the result after its turn. Use `action=list` or `action=cancel` with the watch ID. Workers manage their own watches. Analysis sessions can only list.

Pi and new Codex worker threads expose `watch_run` as a function. Existing Codex threads keep their original tool catalog. Antigravity stream-json workers return a single JSON object such as `{"watch_run":{"action":"list"}}`.

### Command checks

For a custom condition, supply a short, repeatable inspection command and choose `intervalMs`. The first check runs on the next Host tick. With SSH, use a remote path or set the remote working directory in the command. Omit `sshTarget` for local checks in the workspace.

```json
{"action":"start","kind":"command","label":"Validation run","sshTarget":"gpu-box","command":"python3 ~/runs/check.py","intervalMs":600000,"maxRuns":24}
```

Exit zero and print one status on the last stdout line, either plain text or JSON such as `{"status":"changed","summary":"Validation accuracy crossed 90%"}`. The Host continues on `running` without invoking a model. It sends one result and stops on `completed`, `failed` or `changed`. A nonzero exit, malformed output or a 15-second probe timeout records a check error. Optional `maxRuns` counts attempts including errors. Optional `timeoutMs` limits the total wait. Reaching either limit ends the watch with `timed_out`. Cancelling a watch leaves the experiment alone.

Commands are persisted. Keep credentials out of commands and summaries. Use inspection-only commands, since a shell can perform any action its authorization permits. Local strings require full access and run in PowerShell 7 on native Windows or `/bin/sh -c` on Unix. A local argv array such as `["python3","check.py"]` runs without a shell. Restricted access requires a reusable session or project grant for the local argv or SSH target. The Host rechecks the grant before each probe. Read-only advisors can use timers and dedicated checks.

For dedicated checks, use `kind=file` with `path`, `kind=pid` with `pid`, or `kind=slurm` with `jobId`. These retain their existing cadence unless you supply `intervalMs`.

### Remote Slurm and watch delivery

For a remote job, both the Leader and a worker can register a watch like this.

```json
{"action":"start","kind":"slurm","sshTarget":"cluster-login","jobId":"12674","label":"Check training metrics","timeoutMs":3600000}
```

Use the SSH alias of a machine with access to the scheduler. Only the fixed `squeue` and `sacct` queries run there. A label alone never selects a host. SSH uses noninteractive authentication and strict host-key verification. With project-bound access, use a session or project SSH target grant. An optional `grantId` pins the grant. One-time and command-specific approvals cannot authorize repeated queries. The Host rechecks authority during monitoring.

A registered watch has not necessarily reached its target. Check `watch_run` with `action=list` or open the Web clock to see probe failures, last checks and pending deliveries. A probe error does not establish that the job failed. The Web clock flags queued deliveries after one minute and missing probe updates two minutes after the expected check. A terminal draft pauses automatic wake while an interactive terminal is attached. A Web observer does not keep a detached editor draft blocking the mailbox.
