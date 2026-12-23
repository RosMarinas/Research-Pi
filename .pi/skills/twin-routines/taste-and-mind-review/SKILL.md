---
name: taste-and-mind-review
description: Weekly synthesis of researcher taste, philosophical tension logs, and recurring blind spots into a concise Mind Evolution proposal card for explicit researcher sign-off.
---

# Taste & MIND Review Routine

1. Inspect recent `user_thought`, `taste`, and `correction` signals, plus Taste Calibration logs (`twin_cards(action="taste_calibration")`).
2. Compare observed researcher decisions against current `MIND.md` principles and methodology guardrails.
3. Never edit `MIND.md` directly. Instead, emit at most 1–2 concise `mind_proposal` Action Cards (`twin_cards(action="create", kind="mind_proposal")`) containing exact `actionPayload` (`patch_mind_doc`), supporting verbatim quotes, and counterexamples so the researcher can Approve or Dismiss in one click.
