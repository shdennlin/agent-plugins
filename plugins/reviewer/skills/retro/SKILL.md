---
name: reviewer:retro
description: "Look back over the project's review records and session facets, and suggest which agent instructions, reviewer behaviour or entry points to improve, with evidence. Proposes only; never edits files."
---

# reviewer:retro

Claude Code runs `commands/retro.md`; this file is the Codex entry.

**Under Codex:** run the steps of `../../commands/retro.md` yourself. The scripts run as written (`node ../../scripts/retro-inventory.cjs`, `retro-extract.cjs`, `record-retro.cjs`). There is no Task tool: do each facet's analysis yourself, one facet at a time, following `../../agents/retro-analyst.md` and `../../templates/retro-criteria.md`. There is no `/insights` either: skip the friction and entry-points facets. Full Codex capability table: `../../.codex/INSTALL.md`.
