---
name: memory-defrag
description: Weekly vault defragmentation — merge duplicate or fragmented notes, tighten THREADS.md, archive superseded entries, and verify SQLite index & origin integrity.
---

# Memory Defragmentation Routine

1. Scan `notes/*.md` via `twin_overview` and `twin_search(includeStale=true)` for overlapping slugs, stale unverified model hypotheses (> 14 days without independent root), and bloated `THREADS.md` threads.
2. Merge overlapping notes into clean canonical notes using `twin_patch_doc(supersede_note)` or `twin_delete_note(archive_only)`.
3. Tighten `THREADS.md` so each project holds only live frontier questions, key hypotheses, and open tensions.
4. Preserve all `failed_analogy` notes and their disconfirming boundary conditions.
