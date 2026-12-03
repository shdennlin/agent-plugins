---
allowed-tools:
  - Read
  - Bash
  - Task
  - AskUserQuestion
  - Skill
description: Look back over this project's review records and sessions, and suggest which instructions to improve, with evidence
argument-hint: "[--days N] [--no-record] [--help/-h]"
---

# Retro Command

Read what the reviewer recorded (and what `/insights` left about the sessions), find where the project's agent
instructions, the reviewer itself or an entry point keep falling short, and suggest changes with evidence.
It proposes only: **do not edit any file** of the project.

## Arguments

From `$ARGUMENTS`:
- `--days N` — look back N days instead of "since the last retro" (default; 30 days when there is none)
- `--no-record` — do not append to `retros.jsonl` (a trial run that does not move the next window's start)
- `--help` or `-h` — show the help below and stop

### Help Output

```
Usage: /reviewer:retro [--days N] [--no-record]

Looks back over the review records (.agentic-reviewer/) and, when /insights has run, the session facets.
Plans which facets are worth reading, asks you, has one analyst per facet read a small extract, and
suggests changes ranked by evidence. It never edits a file.

Facets: instructions, reviewer, friction, entry-points, last-retro.

Options:
  --days N       look back N days (default: since the last retro, else 30 days)
  --no-record    do not write this retro to retros.jsonl
  -h, --help     show this help
```

## Steps

### 1. Inventory (no tokens)

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/retro-inventory.cjs"` (add `--days N` when given). It prints one JSON object
with `window`, `counts`, `instruction_commits`, `signals`, `sessions`, `insights` and `plan`. When no `plan` entry has
`include: true`, say there is nothing to review in the window (give the window and the counts) and stop.

### 2. `/insights` (only when it matters)

When `insights.state` is `missing` or `stale` and `friction` or `entry-points` would be useful, ask one
AskUserQuestion. Name the state, `insights.newest` and `covered` of `project_sessions`. Options:
- "Run /insights first" — call the Skill tool with `insights`; if that fails, tell the user to type `/insights`,
  then run `/reviewer:retro` again, and stop.
- "Continue without the session facets" — drop `friction` and `entry-points`.
- "Continue with the data as it is".

Retro never runs `/insights` without that answer: it reads every project's sessions and costs tokens.

### 3. Plan

One AskUserQuestion showing the window (`from` → `to`, `source`) and each planned facet with its `reason`. Options:
- "Run as planned (Recommended)"
- "Review records only (instructions, reviewer, last-retro)"
- "Sessions only (friction, entry-points)"

Keep only the facets that are both picked and planned. A typed answer ("Other") may name facets or a different `--days`;
for a different window, go back to step 1 with it.

### 4. Extract and analyse

For each kept facet run `node "${CLAUDE_PLUGIN_ROOT}/scripts/retro-extract.cjs" --facet <facet> --from <window.from>
--to <window.to>`; it prints `{ facet, path, items }`. Skip a facet with `items: 0`. Then dispatch one Task per facet,
all in one message so they run in parallel:

```
Task tool:
- subagent_type: "reviewer:retro-analyst"
- description: "Retro facet <facet>"
- prompt: |
    facet: <facet>
    extract: <path>
    criteria: ${CLAUDE_PLUGIN_ROOT}/templates/retro-criteria.md
```

Each analyst replies with one JSON object (`agents/retro-analyst.md`). A reply that is not JSON is reported by facet
and left out.

### 5. Record

Unless `--no-record`, pipe `{ "window": <window>, "facets": [<kept facets>], "signals": <inventory signals>,
"replies": [<every reply>] }` to `node "${CLAUDE_PLUGIN_ROOT}/scripts/record-retro.cjs"` (Bash, a quoted heredoc).
It prints `{ written, suggestions, rejected }`; name any rejected finding and its reason.

### 6. Report

Group the findings by `target` (project-instructions, reviewer, entry-point; leave `none` to one closing line), and
within a target rank them by the number of `evidence` ids. For each: the suggestion, the file it would change, then
what was **counted** (`counted`) apart from what was **judged** (`judged: true`). For the instructions facet, add the
class totals (A, B, C, premises, re-asked) from `classes`. End with the instruction commits since the window opened.
Suggest, do not apply: do not edit any file.
