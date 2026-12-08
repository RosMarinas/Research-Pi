# **Research-Pi**

If you use AI coding agents for computational research, you probably spend too much time managing context:

- Long chats get noisy, and model output starts to drift
- Starting a fresh chat means re-explaining your hypotheses and setup from scratch
- An SSH drop or a sleeping laptop kills a 3-hour GPU benchmark mid-run

Single chat sessions aren't built for long-running research. You need project-level state.

I built **Research-Pi**: an open-source, project-centric agent runtime. 🧵👇

💻 GitHub: https://github.com/RosMarinas/Research-Pi

**1️⃣ Persistent Project State (Project > Session)**

In Research-Pi, the chat history isn't your source of truth—the project repo, anchor, and state ledger are.

Treat chat sessions as temporary workspaces. When context gets cluttered, run `/runtime rotate` to start a clean session without losing your active hypotheses, verified observations, or code state.

You don't have to keep repeating your research background.

**2️⃣ Isolated Agent Channels**

Multi-agent setups get messy quickly when every agent dumps output into a single shared thread. Research-Pi separates responsibilities:

- **Leader**: Keeps tasks aligned with your research goals and coordinates execution.
- **Analysis Session (`pi --analysis`)**: A parallel, sandboxed read-only session for digging through papers or logs, passing concise summaries back via `/analysis send`.
- **Subagents**: Report back asynchronously via non-blocking mailboxes so they don't clog the main thread.

**3️⃣ Live Subagent Inspection & Steering**

Instead of waiting 20 minutes for a subagent to finish—only to find out it went down the wrong path—you can inspect and course-correct on the fly:

- `/watch @actor`: Attach your terminal directly to any subagent's live token stream and reasoning.
- `Tab`: Switch between active workers.
- `/steer`: Send mid-run course corrections without killing the task.

**4️⃣ Task-Specific Model Routing (Powered by Pi Core)**

Different parts of the research workflow benefit from different models:

- Fast conversational models for task triage and synthesis (**Leader**)

- Heavy reasoning & coding models for CUDA kernels and algorithms (**Executor**)

- Systems-focused models for hardware and GPU memory profiling (**Systems Optimizer**)

  Switch providers or model tiers anytime using `/models`.

**5️⃣ Background Daemon: Detach & Reconnect**

Research runs take days, so the agent engine is decoupled from the UI client:

- A background daemon manages sessions and tools at the project root.
- Close your laptop or detach with `Ctrl+]`—your tasks keep running.
- Reconnect whenever you want via the desktop TUI, a VS Code terminal, or your phone browser over Tailscale.
