---
name: staleness-and-calibration
description: Audit active Twin notes against watch_targets, new project transitions/failures, and user approve/dismiss calibration feedback.
---

# Staleness & Taste Calibration Routine

1. Review `notes/*.md` with `stale_flag: true`, low `distinct_origins`, or `watch_targets` touching recently changed projects.
2. Inspect live project state (`project_inspect`) to determine whether a hypothesis or transfer note was validated, refuted, or requires updated boundary conditions.
3. Patch note status (`validated` / `refuted` / `active`) with `twin_patch_doc(append_evolution, patch_frontmatter)`.
4. Inspect recent Taste Calibration feedback (`twin_cards(action="taste_calibration")`) so dismissed noise categories or unwanted transfer patterns are pruned.
