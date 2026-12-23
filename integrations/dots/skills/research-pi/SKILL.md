---
name: research-pi
description: Research Pi V4 Personal Digital Twin — cross-project cognitive memory (MIND.md, THREADS.md, SQLite-indexed YAML notes), Action Cards, configurable Dream/Patrol routines, and read-only project inspection via MCP.
---

# Research Pi Digital Twin (V4)

Research Pi maintains a personal cognitive vault ("Digital Twin") for the researcher alongside autonomous per-project execution:

- **`MIND.md`**: User-approved cognitive identity, domain abstractions, research philosophy (first principles, Bitter Lesson, Occam, control/information theory), and explicit methodology guardrails. Never edited directly by background agents—changes require user approval via `mind_proposal` Action Cards or direct user instruction.
- **`THREADS.md`**: Compact active frontier across projects, hypotheses, unresolved tensions, and open questions.
- **`notes/<slug>.md`**: Structured YAML+Markdown notes (`structural_motif`, `cross_project_transfer`, `failed_analogy`, `philosophy_principle`, `methodological_lesson`, `frontier_watch`) indexed in local SQLite WAL + trigram FTS5 (`twin-index-v4.sqlite`). Each note tracks `origin_refs` (`root_hash` for LDPC extrinsic independence) and `confidence` (model-only guesses capped at `0.50` until backed by independent user/experiment roots).

## Symmetric MCP Tools

1. **Search & Inspect**:
   - `twin_overview`: Read `MIND.md`, `THREADS.md`, note/card/signal stats, routines, and settings.
   - `twin_search`: Hybrid SQLite trigram FTS5 + motif/domain/status/origin-diversity search.
   - `twin_read_doc`: Read `MIND.md`, `THREADS.md`, or `notes/<slug>.md` with `sha256` lock digest.
   - `project_pulse` / `project_inspect` / `project_consult`: Inspect active Research Pi projects (respecting `full | read_only | excluded` scope policies).

2. **Capture & Curate**:
   - `twin_signal`: Capture immediate researcher thoughts, taste rules, corrections, transfers, or hypotheses into `signals.jsonl`. Include verbatim `quote` for user taste/correction attribution.
   - `twin_patch_doc` / `twin_write_doc` / `twin_delete_note`: Optimistic-locked YAML/Markdown mutations with automatic git commits and SQLite index sync.
   - `twin_cards`: List pending Action Cards / briefings (`insight`, `mind_proposal`, `leader_proposal`, `stale_warning`, `briefing`, `taste_calibration`), approve/dismiss with reason, or inspect taste calibration logs.

3. **Routines, Scope & History**:
   - `twin_routines`: List, configure cron/idle schedules, or toggle background routines (`episodic-dream`, `cross-project-patrol`, `staleness-and-calibration`, `memory-defrag`, `taste-and-mind-review`).
   - `twin_settings`: Read/update compute budgets, quiet hours, incognito pause, project scope policies, or rebuild SQLite FTS5 index.
   - `twin_history`: Inspect Twin git log, diffs, or revert commits.

## Working Agreement for External Agents (Dots / Claude / Codex)

1. Always search before creating: run `twin_search` before authoring a new note so structural motifs merge cleanly instead of fragmenting.
2. Respect the extrinsic information invariant: cite concrete `origin_refs` (distinct `user:` / `exp:` / `file:` / `proj:` roots). Do not cite repeated LLM summaries as independent evidence.
3. Preserve failed analogies (`kind: failed_analogy`): keep boundary conditions and disconfirmed predictions visible so future projects avoid repeating dead ends.
4. Route proposed `MIND.md` principle edits or cross-project Leader interventions through `twin_cards(action="create")` when acting autonomously, unless explicitly directed by the researcher.
