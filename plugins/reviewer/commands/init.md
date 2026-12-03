---
allowed-tools:
  - Read
  - Task
  - AskUserQuestion
  - Bash
  - Edit
description: Inject reviewer-aligned rules into openspec/config.yaml to reduce review round-trips
argument-hint: "[--dry-run/-n] [--from-history] [--migrate-records] [--help/-h]"
---

# Init Command

Inject reviewer rules into your project's `openspec/config.yaml` so that specs generated
by OpenSpec tooling already satisfy the reviewer's criteria.

## Arguments

Parse the following from `$ARGUMENTS`:

- `--dry-run` or `-n` — Preview rules that would be added without writing
- `--from-history` — Harvest recurring review findings into candidate rules
- `--migrate-records` — Move this project's review records from the legacy folder into `.agentic-reviewer/` (with `--dry-run`: list only)
- `--help` or `-h` — Show usage information and exit

## Instructions

### Step 1: Parse Arguments

From `$ARGUMENTS`, extract:
1. **help**: if `--help` or `-h` is present, show the usage information below and stop. Do NOT delegate to the agent.
2. **dry_run**: if `--dry-run` or `-n` is present, set dry_run = true
3. **from_history**: if `--from-history` is present, set from_history = true
4. **migrate_records**: if `--migrate-records` is present, go to Step 1b and stop there

### Help Output

If `--help` or `-h` is present, display this and stop:

```
Usage: /reviewer:init [options]

Inject reviewer rules into openspec/config.yaml so specs pass review on first attempt.

Options:
  -n, --dry-run         Preview what would be added without writing
  --from-history        Harvest recurring review findings into candidate rules
  --migrate-records     Move review records into .agentic-reviewer/ (add -n to only list)
  -h, --help            Show this help message

What it does:
  Reads your project's openspec/config.yaml and appends rules for each artifact
  (proposal, specs, design, tasks) based on the reviewer's focus areas.
  Existing rules are preserved — only new rules are appended (dedup by exact match).

  With --from-history, summarises the review findings history (history.jsonl in the records
  folder, .agentic-reviewer/ or a legacy folder) with scripts/history-report.cjs, groups findings that recur across 2+ changes into
  candidate rules, asks you to confirm each, and injects only the confirmed ones.
  Rows whose outcome is dismissed or accepted were already decided by you (refuted by
  verification or by you, or a real issue you chose to live with) and never become rules;
  rows still escalated are decisions waiting on a human, listed separately.
  The same pass flags existing rules for retirement (finding class never seen in history,
  or superseded by a new rule) — removals are confirmed separately before applying.

Examples:
  /reviewer:init                     # inject rules into openspec/config.yaml
  /reviewer:init --dry-run           # preview without writing
  /reviewer:init -n                  # same as --dry-run
  /reviewer:init --from-history      # cluster review history into new rules
  /reviewer:init --migrate-records -n  # list the records that would move
```

### Step 1b: Migrate Records (only when --migrate-records)

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/migrate-records.cjs"` (Bash), adding `--dry-run` when dry_run is true. It prints one
JSON line `{ from, to, dry_run, moved, skipped, conflicts, tracked, repo, to_repo }`.

- Exit 0: say what moved (or would move) from `from` to `to`. Name any `skipped` entry: a symlink or a file of the wrong
  kind, left where it is. When `tracked` is not empty, say that `repo` now shows those files as deleted and
  `to_repo` has the new folder to add; when the two differ, both repositories have changes to commit.
- Exit 3: name the `conflicts` (present in both folders) and that nothing moved; the user resolves them by hand.
- Any other exit: show stderr.

This step does not commit, and it never runs during a review. Stop after reporting; do not dispatch the agent.

### Step 2: Read the Rules Template

Read the reviewer rules template from the plugin:
`${CLAUDE_PLUGIN_ROOT}/templates/reviewer-rules.yaml`

Note its path — the agent receives it as `template_path` and reads it itself (only `--from-history` passes an inline block).

### Step 2b: From-History Mode (only when --from-history)

When from_history is true, do NOT use the static template. Instead:

1. **Summarise the history**: run `node "${CLAUDE_PLUGIN_ROOT}/scripts/history-report.cjs"` (Bash). It finds `history.jsonl` the
   way `read-rules.cjs --paths` does (from the git root, never the cwd) and prints one JSON report. If it exits 1 with "no review
   history", tell the user "No review history found — run /reviewer:spec, /reviewer:result, or /reviewer:spec-dual first"
   and STOP. Do not read `history.jsonl` itself: it grows by about 100 KB a run and no longer fits in a session, so the report is
   the whole input.
2. **Set rows aside**: rows whose outcome is `dismissed` or `accepted` (refuted by verification or by you, or a real issue the
   user chose to live with) are only counted in `settled_by_outcome` and never become rules, because the user already decided
   them, and a rule saying "must fix" would contradict that. Rows still `escalated` are decisions waiting on a human: show
   `escalated` (and `escalated_dropped`) in the report separately. The candidates are `groups`: each is already one pattern, or one
   category plus title words; merge two groups only when their titles describe the same recurring problem (use judgment).
3. **Filter**: `groups` hold only findings that span **2 or more distinct `change` values** (`changes` of 2 or more) —
   a finding seen in one change is an incident; seen across changes it is systemic. Tell the user what the report did not
   group: `rows.incident` (seen in one change only; check `incident_by_category` and `incident_sample` for one problem worded
   differently each time), `dropped` (what `--top` left out: rerun with a larger `--top` when the widest dropped `changes` equals
   the narrowest listed), and `rows.invalid` or `truncated_last_line` when they are not 0 or false. `rows.superseded` is not a
   loss: those are earlier rows of a finding the same run logged again, already counted by its last row.
4. **Already a rule?** A group with a `rule_id` (or, for rows logged before 1.24, a `pattern` equal to the first eight words of a
   rule in the rules target) is a rule that keeps being violated, not a new rule: list it under **Rules still violated** with how many
   changes it recurred in, and draft nothing for it. Repeating a rule that is already there does not make it work.
   When you judge whether a group is one recurring problem and worth a rule, keep to these guards (adapted from Harness²,
   arXiv 2610.14224, Apache 2.0): Length and polish are not merits in themselves (a long, well-argued finding is not a more real
   one); Agreement is support, not independent proof (two engines naming it is not two changes having it);
   a problem seen once is noise until it recurs in another change; Judge the downside as heavily as the upside (a rule every spec must pay for has to
   be worth that cost).
   **Draft rules**: for each other kept group, write ONE imperative one-line rule in the style of
   the reviewer rules template, and assign it to an artifact key by category:
   scope → `proposal`, completeness/spec → `specs`, platform → `specs`, consistency → `specs`,
   design → `design`, codebase → `design`, cross-cutting → `design`, tasks → `tasks`
   (default `specs` when unclear).
5. **Confirm**: present all candidates with AskUserQuestion (multiSelect: true), each option
   showing the drafted rule and how many changes it recurred in. A selected rule does NOT go into the rules file yet: pipe the
   selected rules as `[{ "area", "text", "changes" }]` into `node "${CLAUDE_PLUGIN_ROOT}/scripts/rule-candidates.cjs" --add`, which
   records them as `pending` candidates (and skips one that is already a rule or a candidate). Tell the user a candidate is
   adopted only after a paired probe shows it changes first drafts: the same past request written with and without the rule,
   its own violations counted in both (`tests/rule-probe`); the verdict is recorded with
   `rule-candidates.cjs --set <id> --status adopted --evidence "<what the probe showed>"` (or `--status rejected`). An unprobed
   rule can make drafts worse. If the user selects none, skip to step 6 (retirement may still apply); if there is also nothing
   to retire, report "no rules confirmed" and STOP.
6. **Retire**: the flywheel must prune as well as add — rules are a per-spec compliance tax.
   Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/read-rules.cjs" --paths` (Bash), read the file at its `rules_target`, and flag
   retirement candidates: existing rules whose
   finding class was not seen in the report (guarding against a problem this project
   has never had). The report lists only part of the history (`rows.incident` and `dropped` are not
   listed row by row), so say "not seen in the report", never "never in the history", and rules duplicated or superseded by a newly confirmed candidate.
   Do NOT flag a rule merely because its finding class stopped after injection — silence
   after injection means the rule is working. If there are candidates, present them in a
   SEPARATE AskUserQuestion (multiSelect: true) clearly labeled as removals, and delete
   only user-selected ones from the rules target with Edit in this conversation — never
   via the init-reviewer agent, which is append-only by design. With dry_run, preview
   removal candidates instead of editing. No existing rules or no candidates: skip silently.
7. **Build the template**: the rules to write are the adopted candidates not yet in the rules file
   (`rule-candidates.cjs --list --status adopted`); format them as a YAML fragment keyed by artifact
   (same shape as reviewer-rules.yaml) and pass THAT as the template content in Step 3.
   If there is no adopted candidate to write (only pending ones, or only retirements), skip Step 3 and report directly, naming
   the pending candidates.

### Step 2c: Confirm Portable Fallback (before dispatch)

Before delegating: run `node "${CLAUDE_PLUGIN_ROOT}/scripts/read-rules.cjs" --paths` (Bash). If `rules_kind` is
`portable`, tell the user the injection will target the portable fallback `rules_target`
(consumed by /reviewer:spec via project_rules, not by OpenSpec generation) and confirm with
AskUserQuestion before dispatching. If the user declines, stop.

### Step 3: Delegate to Agent

Launch the `init-reviewer` agent:

```
Task tool:
- subagent_type: "reviewer:init-reviewer"
- description: "Inject reviewer rules into openspec/config.yaml"
- prompt: |
    Inject reviewer rules into the project's rules target (openspec/config.yaml, or the portable fallback per your instructions).

    Options:
    - dry_run: <true or false>

    Working directory: <current directory>
    - plugin_root: <absolute path of ${CLAUDE_PLUGIN_ROOT}>
    - template_path: ${CLAUDE_PLUGIN_ROOT}/templates/reviewer-rules.yaml   (omit this line and append the block below only in --from-history mode)

    ## Reviewer Rules Template   (only in --from-history mode)

    <the confirmed candidate rules as YAML keyed by artifact>
```

Report the agent's results back to the user.

## Examples

```bash
# Inject reviewer rules
/reviewer:init

# Preview without writing
/reviewer:init --dry-run
```
