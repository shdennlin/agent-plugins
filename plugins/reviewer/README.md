# Reviewer Plugin

Structured spec and implementation review with iterative fix loops and parallel multi-angle review.

Architecture overview (plain-language, mechanism and evidence views, as of 1.22.1): open `docs/architecture.html` in a browser.

## Commands

| Command | Purpose |
|---------|---------|
| `/reviewer:spec [path...] [--fix]` | Review specs before implementation |
| `/reviewer:spec-dual [path...] [-n N] [--no-explore]` | Dual-engine (Claude + Codex) spec review, looped to MEDIUM-clean |
| `/reviewer:result [path...] [--base branch] [--angles list] [-c level\|skill] [--fix [all]]` | Review implementation against specs, multi-angle by default; add a second engine (built-in `/code-review` or any review skill) with `-c` |
| `/reviewer:init [--dry-run/-n] [--migrate-records]` | Inject reviewer rules into openspec/config.yaml; move old records into `.agentic-reviewer/` |
| `/reviewer:retro [--days N] [--no-record]` | Look back over the review records and session facets; suggest which instructions to improve, with evidence |

## Usage

### Spec Review

```bash
# Review a spec folder
/reviewer:spec docs/plans/auth-flow/

# Review specific files
/reviewer:spec proposal.md spec.md tasks.md

# Interactive (asks which files)
/reviewer:spec
```

### Dual-Engine Spec Review

Cross-check a high-stakes spec with **two independent models** before implementation.
Claude and Codex review the same change in parallel; a Workflow takes the **union** of
their findings and counts blockers in pure code. This is coverage-by-union, not
corroboration — the engines agree on almost nothing, so **a blocker needs only one engine;
clearing needs both**. Fixes loop until both engines are MEDIUM-clean, then any remaining
LOW issues are cleared. The Claude engine runs one reviewer per angle in round 1 and three
grouped reviewers in later rounds, with the angle list taken from `templates/review-angles.yaml`
and the harvested rules (from `openspec/config.yaml`'s `rules:` section in Spectra/OpenSpec repos, else `.claude/reviewer/rules.yaml`) injected per angle (and into the Codex
prompt), so editing the template or harvesting rules changes `/reviewer:spec` and
`/reviewer:spec-dual` together.

```bash
# Dual-engine review of a change folder (default 3 fix rounds, each followed by a review)
/reviewer:spec-dual openspec/changes/my-change/

# Cap rounds and skip the shared codebase scan
/reviewer:spec-dual proposal.md spec.md tasks.md -n 5 --no-explore
```

Unlike a per-turn loop wrapper (a `/goal` or Stop-hook loop), this owns its own fan-out
and loop inside a Workflow — there is no per-turn Stop hook to burn iterations and no
completion string to fake; the stop condition is a pure-code `blockers === 0`.

> **Requires the `openai-codex` plugin** for the Codex engine (`codex:codex-rescue`).
> Without it, the Codex side is reported DOWN every round and the run cannot clear
> (`ready: false`, `degraded: true`); Claude's findings are still returned. The Claude engine
> and the fixer (`reviewer:spec-fixer`) ship with this plugin.

How the loop stays honest (1.9.0):

- **Findings have identity across rounds.** Every finding gets a script-assigned id; the
  previous round's findings are shown to the reviewers with their status, and a re-raised
  concern links to its prior id (`priorId`). Titles are never used for identity — a measured
  run showed the same concern never gets the same title twice.
- **The fixer can say no.** Every finding gets a disposition — `applied`, or rejected as
  `out-of-scope`, `contradicts-spec`, `new-mechanism`, `bogus`, `already-escalated`. Rejected
  items go to `needsHuman`, stay visible in the ledger, and are not re-fixed. "Findings → 0 by
  adding more SHALLs" is explicitly a rejection reason. `ready` is false while any MEDIUM+
  item waits on the human; `enginesClean` reports the engine-only view.
- **Project gates are a hard post-condition.** In a Spectra repo the fixer runs
  `spectra analyze` / `spectra validate` before and after each pass; a regression is escalated
  as `gate-regression`, never auto-reverted or patched over. Override with `gateCommands`.
- **A delivery failure is never a finding.** A Codex wrapper that got no output reports
  `engineStatus: withheld|error`; placeholder entries are stripped and the round is marked
  `degraded` with `enginesDown`.
- **The final fix is always verified.** `-n N` bounds fix passes; N+1 reviews run and the
  reported `findings` describe the post-fix artifacts.
- **Cross-engine intersection is surfaced** per round and in the result. Near-zero is normal.

Regression test (no Claude, no network): `node plugins/reviewer/tests/two-engine.harness.mjs`
stubs the Workflow runtime and asserts each of these behaviours against the script.

### Result Review

```bash
# Review implementation against spec (multi-angle by default, auto-detect base branch)
/reviewer:result docs/plans/auth-flow/

# Compare against specific branch
/reviewer:result docs/plans/auth-flow/ --base develop

# Review specific spec files, one angle only (cheapest run)
/reviewer:result spec.md tasks.md -b main --angles coverage

# Add the built-in /code-review as a second, spec-blind engine (Claude Code only)
/reviewer:result openspec/changes/my-change/ --base develop -c medium

# Or any review skill as the engine — here Spectra's own, with coverage left to /spectra-verify
/reviewer:result openspec/changes/my-change/ --angles robustness,correctness -c spectra-review
```

#### Structured review pipeline

Requires `node` and `jq` on PATH.

Result reviewers no longer hand back prose for the orchestrator to parse. `scripts/setup-result-review.sh`
computes the diff once (for a branch strategy, from the merge base to the working tree, so
uncommitted edits are included) and creates a run directory — `<records folder>/runs/<run_id>/`, git-ignored (see [Where records live](#where-records-live)) — holding
`manifest.json` (diff strategy, every changed path, staged/unstaged split) and `diff.patch`.
The slash commands are `commands/*.md`; `skills/*/SKILL.md` are Codex pointer stubs (see `.codex/INSTALL.md` for what works there).
History rows (`history.jsonl`) are schema v3, written only by `scripts/log-findings.cjs`: `engine` is one of `claude`, `codex`, `code-review`, `spectra-review` or `other:<skill>` (never empty), `engines` lists every engine that raised the finding, `round` is an integer, `change` has no trailing slash, `locations` are objects (`{path, line?, endLine?, symbol?, section?, raw?}` parsed from `path:12`, `path:12-20`, `path:name`, `path §heading`), `outcome` says what became of the finding (`open`, `fixed`, `escalated`, `dismissed`, `accepted`, `residual`, `unknown` — the fix loops write `fixed`/`escalated` from the fixer's `FIXER-RESULT` block through `<run_dir>/outcomes.json`), an optional `note` (one line, at most 200 characters) records why a decision was made, a row that a Step 5 answer settled (`fixed`, `accepted`, `dismissed`) may also carry `decided_by` (`human` or `assistant`: who chose the outcome; an `accepted` row is always `human`, the assistant cannot accept for the user) and, for a human, `stance` (how they met the assistant's recommendation: `agreed` when they picked the option marked `(Recommended)`, `deferred` when they picked the fixed "I can't judge this, go with your recommendation" option, which says nothing about whether the recommendation was sound, or `overrode`, which needs a `note`), and `pattern`, `run_id` and `v: 3` travel with each row. Older rows (v1 and v2) migrate in place with `scripts/migrate-history.cjs`: run it with `--dry-run` first, read the summary (rows that cannot validate are kept verbatim and listed on stderr), then run it for real; it writes `<file>.pre-v3.bak` before rewriting and refuses to run when that backup exists (a `.v1.bak` from the 1.20.0 migration does not block it). Rows that recorded agreement with the retired both tag need `--second-engine <name>` to record which second engine agreed (otherwise `engines` is `[claude]`):

```bash
node "$PLUGIN/scripts/migrate-history.cjs" .agentic-reviewer/history.jsonl --dry-run --second-engine spectra-review
node "$PLUGIN/scripts/migrate-history.cjs" .agentic-reviewer/history.jsonl --second-engine spectra-review
```
In a git superproject the setup script expands each changed, checked-out submodule into its own
diff (paths prefixed `<sub>/`, recorded under `submodules` with the base commit and how it was
chosen; uncommitted edits inside a sub count), so a review run from the superproject sees the
code, not the pointers. Un-checked-out submodules are listed in `manifest.skipped_submodules` and make the review `complete: false` (a `not_reviewed` entry names them); a submodule removed in the change has nothing left to review and is only noted in `manifest.notes`. `runs/` keeps the newest 10 run directories (`REVIEWER_KEEP_RUNS` overrides); files in it are never touched.
Each angle reports through the `report_review` tool of the plugin's stdio MCP server
(`.mcp.json` → `mcp/server.cjs`), which rejects a report unless every manifest path carries a
verdict, and writes `<angle>.json`. `scripts/merge-findings.cjs` then deterministically merges
the angle reports into `merged.json` (per-file verdicts, issues worst-first with `locations`; issues that share a `pattern` fold into one entry whose `rationale` lists the other angles' wording
found from each issue's `pattern`, coverage, `invalid_reports`, verdict, `complete`, counts) and logs the
merged issues once. `via` records per angle whether the report came through `report_review` or
the fallback of writing `<angle>.json` directly (Codex has no plugin MCP server); a fallback
report is flagged in the review because schema enforcement did not apply there.

Regression tests (no Claude, no network):
`node --test plugins/reviewer/tests/schema.test.cjs plugins/reviewer/tests/server.test.cjs plugins/reviewer/tests/merge-findings.test.cjs`
and `bash plugins/reviewer/tests/setup-result-review.test.sh`.

Recall harness (calls Claude, costs tokens): `node plugins/reviewer/tests/recall/run.mjs --runs 3`
builds a scratch repo with four seeded bugs (type, boundary, data flow, cross-file), runs
`/reviewer:result` headlessly, and prints recall per run and per seed; unit tests for it:
`node --test plugins/reviewer/tests/recall/*.test.cjs`.

#### Why a second engine on result review

The spec review asks "does the diff do what the spec says". It takes the spec as truth, so a
behaviour the spec sanctions is ticked, never questioned, and a defect that violates no spec
sentence (a manifest value silently overriding a caller's config, one config tree with two
roots, a constructor doing CWD-relative I/O) is not in its question set. `/code-review` asks
"will this code break" and never reads the spec. On one 264-file refactor (2026-10-13) five
spec-review passes — including two that read every source file — produced 2 LOW findings and
overlapped with none of `/code-review`'s 9; all five judged a spec-mandated allowlist exemption
"correct" that `/code-review` flagged as a bypass. Reading more does not close that gap; a
second question does.

With `-c <engine>` (long `--with-code-review`):
- the value is required: a `/code-review` level (`low|medium|high|xhigh|max`) selects the
  built-in `/code-review` at that level (it otherwise reuses whatever level you typed last;
  `medium` is the recommended default, `high` took over ten minutes per PR on ~180 files);
  any other token is a review skill name, e.g. `spectra-review` in a Spectra repo;
- engines are data, not code: `templates/review-engines.yaml` holds each engine's Skill
  invocation, where its findings are, and its label → severity table (`code-review`:
  `CONFIRMED` → medium, `PLAUSIBLE` → low; `spectra-review`: Critical → high, Warning → medium,
  Suggestion → low; unknown skills get a generic `_default` table). Adding an engine is adding
  an entry; the merge, report and log steps never read the engine's name; when the second
  engine is skipped or returns nothing, the log comes from `merged.json` via the merge script,
  not from a hand-built list;
- the base branch is passed to `/code-review` as its target so both engines review the same
  `<base>...HEAD` diff (with no target it diffs against the default branch and may narrow a
  large diff to the last few commits); an engine that resolves its own scope (`spectra-review`
  via `spectra scope`) says so in the scope note;
- engine findings get a mapped severity (raised only for data loss / security bypass / startup
  crash), an `engine` tag, and are merged with the spec findings — same file and same root
  cause collapse to one entry whose `engines` lists both;
- a behaviour the spec sanctions and the engine flags is reported as a `spec-conflict`
  entry for a human decision, never dropped;
- the report shows both verdict lines; the merged list is logged once to `history.jsonl` with
  `engine` and `locations` per finding;
- `--fix`, `--comment` and anything else that edits or posts are never passed to the engine;
  the flag is not available with `--fix` in this version; if the engine skill is unavailable or
  fails (`/code-review` under Codex, `spectra-review` outside a Spectra repo) the report says so
  in one line and the spec findings are still reported and logged;
- `/code-review` is given `--max-findings all`, which it remembers for your own later runs
  until you pass `--max-findings default`; each engine's such side effects are listed under
  `notes` in the template and printed at the end of the report.

Why a skill name and not only `/code-review`: `spectra-review` (generated by the Spectra CLI)
asks the same spec-blind question with a stricter recipe — every finding is re-checked against
nearby tests and helpers before it is reported — and `/spectra-verify` already covers the
coverage angle with execution evidence. In a Spectra repo the cheapest complete run is
therefore `--angles robustness,correctness -c spectra-review` after `/spectra-verify`.

### Init (Pre-Review Setup)

Inject reviewer-aligned rules into your project's `openspec/config.yaml` so specs generated by `/opsx:ff` or `spectra-propose` already satisfy the reviewer's criteria — reducing review round-trips.

```bash
# Inject reviewer rules into config.yaml
/reviewer:init

# Preview what would be added without writing
/reviewer:init --dry-run
```

Rules are appended per artifact ID (`proposal`, `specs`, `design`, `tasks`). Existing rules are preserved — only new rules are added (dedup by exact match). Run from any project root with an `openspec/config.yaml`.

From the third `/reviewer:spec-dual` run of one change with findings still unsettled, Step 6's `checkpoint.prompt` is true and the assistant tells you the cost so far and asks whether to run again; it is a prompt, never a block.

`/reviewer:init --from-history` does not read `history.jsonl` (about 100 KB more per run); it runs `scripts/history-report.cjs`, which prints a summary: every row in exactly one bucket (invalid, superseded, settled, escalated, systemic, incident), the recurring groups widest first under `--top`, and what the cap and the single-change rows left out.

### Multi-Angle Review and Iterative Fix

`/reviewer:spec` runs multi-angle parallel review on every invocation — first pass extracts maximum signal across all built-in angles. Add `--fix` to layer an iterative review → fix loop on top.

`/reviewer:result` is multi-angle on every invocation too (since 1.12.0); `--angles <list>` narrows it, `--fix` layers the review → fix loop, `--fix all` also auto-fixes critical/high. Since 1.11.0 large diffs are read in full, in batches of 10–15 files, in every result route — the old "skip files unrelated to the spec" rule is gone, because the defects it skipped were exactly the ones a spec-blind reviewer finds.

The spec fix loop:
1. Runs the multi-angle review
2. Merges findings into a unified report
3. Decides per-issue whether the fix needs your judgment — auto-fixes the rest, escalates the design calls
4. Repeats until PASS or max iterations reached

```bash
# Spec: multi-angle review (no fix loop) — bound engineering default
/reviewer:spec docs/plan/

# Spec: multi-angle review + iterative fix (default: 3 rounds)
/reviewer:spec docs/plan/ --fix

# Spec: narrow to specific angles
/reviewer:spec docs/plan/ --angles "scope,tasks"

# Spec: fix loop, 5 rounds
/reviewer:spec docs/plan/ --fix -n 5

# Result: iterative review + auto-fix with base branch
/reviewer:result docs/plan/ --fix --base main

# Result: custom angles
/reviewer:result docs/plan/ --fix --angles robustness,coverage
```

#### Spec Flags

| Flag | Default | Description |
|------|---------|-------------|
| `--fix` | off | Layer an iterative review → fix loop. The orchestrator decides per-issue whether to auto-fix or escalate to you |
| `--angles <list>` | all | Narrow to a custom subset of angles (comma-separated) |
| `-n, --max-iterations <N>` | 3 | Maximum review-fix rounds (only meaningful with `--fix`) |
| `--no-explore` | off | Skip the code-explorer step |

Composition (cross-cutting) angle auto-runs when the orchestrator judges multiple independent spec units are in scope.

#### Result Flags

| Flag | Default | Description |
|------|---------|-------------|
| `--angles <list>` | all | Narrow to these angles (comma-separated); one angle = single reviewer |
| `-c, --with-code-review <engine>` | off | Second engine on the same diff, merged: a level (`low\|medium\|high\|xhigh\|max`) runs the built-in `/code-review`, any other token is a review skill name (e.g. `spectra-review`); engines defined in `templates/review-engines.yaml`; not with `--fix` |
| `--fix [all]` | off | Iterative review → fix loop; `all` also auto-fixes critical/high instead of asking |
| `-n, --max-iterations <N>` | 3 | Maximum iteration rounds (with `--fix`) |

#### Default Review Angles

| Command | Angles | Focus |
|---------|--------|-------|
| `spec` | scope | Problem clarity, goals, boundaries |
| | completeness | Edge cases, error handling, security, observability |
| | tasks | Task coverage, done criteria |
| | platform | Platform, runtime, and third-party tool feasibility |
| | design | Design soundness, coupling, assumptions, API coherence |
| | consistency | Internal contradictions across docs and milestones; PASS sign-off gate |
| | composition | Cross-spec contradictions (auto-runs when ≥2 spec units are in scope) |
| `result` | coverage | Spec requirements vs implementation |
| | robustness | Error handling, validation, security |
| | correctness | Logic matching spec intent |

#### Iteration Flow

```
Round N:
  ┌─── Review (parallel) ───┐
  │ Angle A  Angle B  Angle C│
  └──────────┬───────────────┘
             ↓
       Merge Reports
             ↓
     ┌─── Verdict? ───┐
     │                 │
    PASS             FAIL
     │                 │
    Done         Triage Issues
                       │
              ┌────────┴────────┐
              │                 │
         MEDIUM/LOW        CRITICAL/HIGH
         (auto-fix)        (ask user)
              │                 │
              └────────┬────────┘
                       ↓
                  Fix Agent
                       ↓
                  Next Round
```

### Two-Engine Spec Review (Claude + Codex)

For high-stakes specs where missed perspectives are costly, two independent engines — one local Claude, one Codex — review the same change in parallel and completion is gated on the **union** of their findings. This ships as the **`/reviewer:spec-dual`** skill (see [Dual-Engine Spec Review](#dual-engine-spec-review) above for usage and options); the reviewer plugin stays model-agnostic and composes with the external `openai-codex` plugin's `codex:codex-rescue` agent.

**When to use:**
- Architectural specs (foundation for downstream implementation)
- Security/compliance-sensitive specs
- Any spec where you suspect single-model blind spots

**When NOT to use:**
- Routine result review (one engine is usually enough — see [philosophy note](#why-spec-only) below)
- Low-stakes spec changes
- When the `openai-codex` plugin is not installed

#### Why spec-only?

Multi-model review's value scales with **error propagation cost** and inversely with **review frequency**:

| | Spec | Result |
|---|---|---|
| Error propagates to | All downstream implementation | One file/function |
| Error type | Missed perspectives (security, future maintainability) | Implementation bugs |
| Review frequency | 1-3× per change | 10+× via fix-loop iterations |
| Multi-model ROI | High | Low |

Result review is usually fine with one engine + TDD + verification. Use Codex on result review only for **specific high-risk implementations** (auth/crypto, concurrency, performance hotpaths) — invoke `/codex:review` manually rather than baking it into a loop.

The exception is a different *question*, not a different model: `/reviewer:result -c` adds a spec-blind bug hunt (the built-in `/code-review` or a review skill such as `spectra-review`) for large refactors where "matches the spec" and "will not break" diverge (see [Why a second engine on result review](#why-a-second-engine-on-result-review)).

#### First-draft quality ruler

The goal is better changes as the agent first writes them; `/reviewer:spec-dual` is the ruler, so it records what a fair comparison needs:
- **At launch** (Step 3d), `scripts/start-run.cjs` appends one row per change to `launches.jsonl`: the size of each `.md` file before any fix, the attempt, the angles, the project rule ids, the plugin version, the starting commit, and what each task of `tasks.md` says it is verified by. A launch with no run row is a run that was killed.
- **Project rules have ids** (`tasks-3f2a1c`, from `read-rules.cjs`). A reviewer names a violated rule by its id (`rule`, logged as `rule_id`) instead of folding every violation on the rule's text, so three tasks breaking one rule are three rows.
- **The run row** (`runs.jsonl`) carries that ruler (`angles`, `rule_ids`, `start_bytes`), `rounds_detail` per round, `round1` (`{ complete, findings, high_plus, by_rule }`, written even when round 1 found nothing), `run_changes` when one run covered several changes (each finding is filed under the change it names), and `verification_changes`: every task whose verification text the run changed, for a person to read.
- **History grows by changes, not by rounds**: a finding re-reported unchanged in a later round writes no row; `history-report.cjs` counts each finding of a run once and calls the earlier rows superseded.
- **Questions are checked before they are asked** (`scripts/check-questions.cjs`: equal sentence counts, the two fixed options, at most 3 findings a question unless they share a rule or pattern), and a kept question records the checks it failed.
- **Labels**: on a change's first run the user labels up to 5 round-1 HIGH+ findings real, minor, not a problem or can't tell, with no recommended option; `scripts/record-labels.cjs` keeps them in `labels.jsonl`, apart from history.
- **The report**: `scripts/quality-report.cjs` prints each change's first-run round-1 HIGH+ count by size band, grouped by ruler key with median and n, violations per rule and the rules no first run violated, label precision with a 95% Wilson interval, the verification changes, and `harness-changes.jsonl` as markers. It is a ruler, not a verdict: compare batches under one ruler key, never one run against another.
- **Rules are probed before they are adopted**: `/reviewer:init --from-history` lists a rule that keeps being violated instead of drafting it again, and parks a new draft in `rule-candidates.jsonl` (`scripts/rule-candidates.cjs`) as pending until a paired probe (the same past request written with and without the rule, checked with `templates/rule-probe-checker.md`) backs it.

In `/reviewer:spec-dual` the answers given at Step 5 (fix, accept, dismiss or defer, keyed by the `needsHuman` id, each saying who decided with `decided_by` and, for a human, a `stance` toward the assistant's recommendation) settle their rows at Step 6, in one call to `scripts/finish-spec-dual.cjs` (the Bash tool keeps no shell variable between calls): `apply-answers.cjs`, then `fold-findings.cjs` and `log-findings.cjs` for every round, then `record-run.cjs`. So a decided finding is no longer left `escalated`. Every question about a finding carries a fixed option, `This isn't a real issue`, and picking it logs the rows as `dismissed` with `decided_by: human` (an assistant cannot dismiss, as it cannot accept), so how often the reviewer was wrong can be counted; a dismissal folded with a worse-severity sibling that has another outcome is lost from `history.jsonl` and stays only in `questions.jsonl`. The run record counts `dismiss` next to `fix`, `accept` and `defer` (older rows have no `dismiss` key). The cost: with a recommendation, this option and "I can't judge this", a question keeps one other alternative; the user's own "Other" covers the rest. An answer without `decided_by` (or otherwise malformed) is rejected on its own: its row stays `escalated`, every other answer is applied, `rejected` in the output names it with its reason, and the command exits 1. Each spec-dual run also appends one row to `runs.jsonl`, next to `history.jsonl` (`scripts/record-run.cjs`): rounds, whether it was ready, why it stopped, how many answers of each kind, which engines were down, the plugin version that ran, how the tokens split by role (`tokens_by_role`: claude, codex, fixer) and the run's `status`, and the HEAD commit the run started from (so a change in the numbers can be pinned on a change in the plugin; rows written before this have neither), and the tokens, duration and agent count the runtime recorded for the run (read from `~/.claude/projects/*/*/workflows/<runId>.json`; the workflow script cannot see its own usage, and a missing record writes `null`). The `stance` is checked against what the user actually picked, read off the question that covers the answer: the `(Recommended)` option is `agreed`, the fixed "I can't judge this" option `deferred`, anything else (another option, or their own words) `overrode`; an answer whose stance says otherwise is rejected on its own (its rows stay `escalated`, exit 1), a stance on a question that marked no recommendation is rejected too, and a missing stance under a recommendation is a warning. The two spellings of the fixed option (Chinese and English) are the ones the script recognises. A row the Workflow escalated also carries its `disposition` (`out-of-scope`, `contradicts-spec`, `new-mechanism`, `bogus`, `already-escalated`, `gate-regression` or `stale`), stamped by `workflows/spec-dual.workflow.js` and kept after the user decides, so "the fixer called it bogus and the user dismissed it" can be counted; a folded row keeps it only when its members agree (rows written before this have none; a gate regression is stamped only when its finding is re-reported in a later round). Each history row also keeps the workflow's finding id(s) as `roots` (a sorted list; a row folded from two engines' findings lists every member's id, rows written before this have none), which is how a question's `ids` is joined to the rows it settled, by `run_id` and `roots`. Each question asked at Step 5 is also appended to `questions.jsonl`, in the same folder, one row per question (`scripts/finish-spec-dual.cjs`, last, so nothing above can lose it): its id, its position in the run (`seq`) and the AskUserQuestion call it came from (`call`, numbered by the assistant; a missing one is a warning), the text and the options as shown, the label the user picked (their own words with `typed: true`), the finding `ids` it covered and `settled_rows`, how many history rows its answers settled, so one question that settled six rows is one row to count; a malformed question is rejected on its own (`rejected_questions`, exit 1) and never costs an answer. The Workflow's `runId` (`wf_…`) is the `run_id` on that row and on every history row of the run, so rows from different runs of one change no longer share a null `run_id`. Rows logged before that, and rows from the other commands, are settled after the human decides: `node "$PLUGIN/scripts/settle-findings.cjs" --run-id <run id> --list` shows a run's rows, and `--title "<substring>" --set fixed|dismissed|accepted|residual` rewrites the matching escalated or open rows' `outcome` in place (`--dry-run` first; a title matching several rows needs `--all-matching`). Nothing else in a row changes.

Two seeded harnesses measure the pipeline rather than trust it: `tests/recall/run.mjs` reviews a scratch repo with seven known code bugs through `/reviewer:result`, `tests/spec-recall/run.mjs` reviews a scratch Spectra change with eight known spec defects (six from the first measurement, plus a platform one and a composition one added 2026-12-01, so the old 0.94 recall is not comparable) through `/reviewer:spec`; both report recall per seed, extra findings, and what verification refuted (a refuted seed hit fails the run). Run them against a renamed copy of the plugin (`.claude-plugin/plugin.json` name `reviewer-dev`, typed agent names rewritten to `reviewer-dev:`, MCP tool prefix `mcp__plugin_reviewer_review__` rewritten to `mcp__plugin_reviewer-dev_review__` in templates and agents), because an installed plugin named `reviewer` shadows both the typed agents and the MCP tools of a `--plugin-dir`.

### Retro

`/reviewer:retro` reads what the reviewer recorded and suggests where the project's agent instructions, the reviewer
itself or an entry point keep falling short. It proposes; it never edits a file.

1. **Inventory** (`scripts/retro-inventory.cjs`, no tokens): the window (since the last retro, else 30 days, or
   `--days N`), what the records hold in it, cheap signals (rules violated, decided findings, labels, findings settled
   in an earlier run), typed slash commands per session, whether `/insights` has covered the window, and a plan of
   facets worth reading. Instruction changes come from `git log` (agent instructions files, `.claude/`, the rules file).
2. **`/insights`**: when its facets are missing or old, retro asks before running it; it never runs it unasked.
3. **Plan**: one question to confirm the facets: `instructions`, `reviewer`, `friction`, `entry-points`, `last-retro`.
4. **Analyse**: `scripts/retro-extract.cjs` writes a small JSON per facet, and one `retro-analyst` agent (Sonnet) reads
   it with `templates/retro-criteria.md`: question classes (A scope or design decision, B defect a careful author could
   find alone, C process or reviewer error, with premises as a subset of A) and an attribution to `reviewer`,
   `project-instructions`, `entry-point` or `none`.
5. **Record**: `scripts/record-retro.cjs` appends one row to `retros.jsonl` (the suggestions, their targets and evidence
   ids, and numeric signals; no observation text). `--no-record` skips it.
6. **Report**: suggestions grouped by target and ranked by evidence, counted numbers kept apart from judgements.

`last-retro` compares the previous row's suggestions and signals with what changed since, so a later retro can say
whether a suggestion was acted on and whether anything moved.

## Where records live

Every record the reviewer writes goes to one folder, **`.agentic-reviewer/`** at the git root, the same in every
repository whatever spec tool it uses. The name says whose folder it is: a plain `.reviewer/` would not tell a reader
that it belongs to an AI tool rather than to human code review. What each file holds is in its name:

```
.agentic-reviewer/
  README.md              marker: written once, never overwritten; a non-empty folder without it is not written into
  history.jsonl          every finding, by round
  launches.jsonl         every spec-dual run as it starts
  runs.jsonl             every finished spec-dual run: cost, ruler, round-1 counts
  questions.jsonl        every question asked and the option picked
  labels.jsonl           the user's real-or-not labels
  rule-candidates.jsonl  drafted rules waiting for a paired probe
  retros.jsonl           every /reviewer:retro: its suggestions
  runs/                  scratch run directories, git-ignored
```

- **Commit the folder** (except `runs/`, which ignores itself): the before-and-after comparisons read it.
- **Older projects** kept records in `openspec/reviews/` (when `openspec/` exists) or `.claude/reviewer/`. While that
  folder holds records and `.agentic-reviewer/` holds none, the reviewer keeps reading and writing there, so history
  never splits. `/reviewer:init --migrate-records` moves them (add `-n` to list first). It stops before moving
  anything when a name exists in both folders, never follows a symlink, and does not commit; when the old folder is in
  a nested repository, both repositories have changes to commit.
- **Linked worktrees** (`git worktree add`) write to the main checkout's records folder, not their own: a worktree is
  removed when its branch lands, and an older records folder that was never committed cannot be seen from it. Rules
  are still read from the worktree. A submodule is its own repository and keeps its own records; to gather several
  repositories in one folder, set `AGENTIC_REVIEWER_DIR` to an absolute path.
- **Another place**: set `AGENTIC_REVIEWER_DIR` (absolute, or relative to the git root; in a linked worktree, to the
  main checkout).
- **Rules do not move**: they stay in `openspec/config.yaml` or `.claude/reviewer/rules.yaml`, with the tools that read them.
- `scripts/read-rules.cjs` (`--paths`) is the one place that decides all of this; every record write goes through its
  `appendRecord`, which refuses a record file that is a symlink.

## Verification

Every finding the Claude angles merge is checked by a verifier it did not come from before it reaches the report (second-engine findings on the `-c` route and spec-dual's workflow findings are not verified). After the merge, the orchestrator sends batches of at most eight issues to `reviewer:verifier` agents (`templates/verify-prompt.md`); each opens the cited location and returns, through the `verify_review` tool, one status per finding: `confirmed` (the defect is there, quoted), `refuted` (the cited text or code disproves it, quoted) or `unverified` (the location cannot be found or the claim cannot be decided from the files). `merge-findings.cjs --apply-verify` folds the verdicts into `merged.json`: refuted findings move to `refuted[]` and log to history as `dismissed`, unverified ones drop one severity level, and `counts`, `verdict` and a `verification` summary are recomputed (`merged.pre-verify.json` keeps the unverified merge). The report lists the refuted findings with their evidence under "Refuted by verification". Verification never adds a finding and never edits a file.

## Checkpoint reviews for long implementations

`/reviewer:result` already reviews partial diffs via `--base`. For long changes, don't wait
until the end: after each milestone (or ~5 tasks), run

```
/reviewer:result <change-dir> --base <branch>
```

and clear CRITICAL findings before continuing. In Spectra repos, `/reviewer:init` injects a
tasks rule so generated `tasks.md` includes these checkpoint tasks automatically for changes
with more than 10 tasks — `spectra-apply` then executes the checkpoints as ordinary tasks.

## Agent-Loop Workflow

The plugin outputs a **Handoff block** designed for copy-pasting between agents:

1. Write spec → `/reviewer:spec` → fix gaps
2. Implement → `/reviewer:result` → get review
3. Copy Handoff block → paste into other agent (e.g., Codex)
4. Other agent fixes issues
5. `/reviewer:result` → re-review
6. Repeat until Verdict = PASS

Or use `--fix` to automate steps 3-6.

## Installation

### Claude Code

Install as a Claude Code plugin following the main project README.

### Codex

See [`.codex/INSTALL.md`](.codex/INSTALL.md) for Codex-native installation via symlinked skill discovery.

## Agents

| Agent | Model | Purpose |
|-------|-------|---------|
| result-reviewer | sonnet | Compares git diffs against spec requirements |
| init-reviewer | haiku | Injects reviewer rules into openspec/config.yaml |
| spec-orchestrator | sonnet | Orchestrates multi-angle spec review (optionally with iterative fix loop) |
| result-fix-orchestrator | sonnet | Orchestrates iterative result review + fix loops |
| spec-fixer | sonnet | Applies fixes to spec/design documents |
| result-fixer | sonnet | Applies fixes to implementation code |

## Changelog

- **1.25.0** (unreleased) — records move to `.agentic-reviewer/` at the git root (of the main checkout, when run in a linked worktree; legacy folders are read and written until `/reviewer:init --migrate-records` moves them; `AGENTIC_REVIEWER_DIR` overrides; every record write refuses a symlinked file); new `/reviewer:retro` (inventory, per-facet extracts, a Sonnet analyst per facet, `retros.jsonl`).
- **1.24.0** — the first-draft quality ruler: launch rows, rule ids, per-change filing of several-change runs, the ruler and `round1` on the run row, history by changes, question checks before asking, labels, `quality-report.cjs`, verification changes, and rule candidates that wait for a paired probe; plus the per-role token split, the third-run checkpoint and `history-report.cjs` from earlier on the branch.
- **1.23.0** — a human answer reaches the log: the Step 5 answers of `/reviewer:spec-dual` (fix, accept or defer, with an optional one-line `note`) settle the `escalated` rows of their root before the rounds are folded and logged, in one call to `scripts/finish-spec-dual.cjs` (`apply-answers.cjs`, then `fold-findings.cjs` and `log-findings.cjs`, then `record-run.cjs`); new outcome `accepted` (kept out of `--from-history` rule candidates); history findings carry `root` in the workflow output; spec-dual rows carry the Workflow `runId` as `run_id` and every run appends a `runs.jsonl` row (tokens, duration and agents read from the runtime's `wf_*.json`, null when absent); `settle-findings.cjs` exits 1 and names the filter when nothing matches; `log-findings.cjs` rejects an empty `--run-id`.
- **1.22.1** — `verify_review` refuses a symlinked `verify/` directory (a pre-placed link would have let a verifier batch be written outside the run dir); the verify directory is lstat-checked and realpath-confirmed before the write.
- **1.22.0** — batch G: a Verify stage after every merge (`reviewer:verifier` agents in batches of eight, `verify_review` tool, `merge-findings.cjs --apply-verify`: refuted findings leave the report and log `dismissed`, unverified ones drop one level); merged issues carry stable ids; the recall harness reports what verification did and fails on a false refutation (7-seed result recall 0.86 unchanged, 0 false refutations); `tests/spec-recall/` is a seeded spec harness (first baseline: recall 0.94 over 6 seeds, 3 runs); rule violations carry the rule text as `pattern` so angles fold; `settle-findings.cjs` settles escalated history rows; spec-dual findings name one parseable location and a pattern; `merged.pre-verify.json` and `outcomes.json` are never read as angle reports.
- **1.21.0** — refactor batch F: `/reviewer:spec` runs on the structured pipeline — `scripts/setup-spec-review.sh` writes a spec run (`manifest.mode: spec`, the `.md` files under the given paths), `report_review` has a spec mode (no coverage, `<file> §<section>` locations), the angle brief lives in `templates/spec-angle-prompt.md` and is dispatched to typed `reviewer:spec-reviewer` agents, and `merge-findings.cjs` merges and logs the round (`--source spec`); the spec fix loop runs on `merged.json`; both fixers end with a `FIXER-RESULT` block that `merge-findings.cjs --parse-fixer` turns into `outcomes.json`; spec-dual rounds fold through `scripts/fold-findings.cjs` before logging; history rows are schema v3 (`outcome`, structured `locations`), `migrate-history.cjs` rewrites v1 and v2 rows; the shell wrapper around the logging script is removed (every prompt names `log-findings.cjs`).
- **1.20.0** — refactor batches A–E: `/reviewer:spec` can run its rules step (Bash) and has an Explore fallback; `check-angles.cjs` rejects unknown angle keys; `report_review` rejects contradictory verdicts, empty strings and `..` in `run_dir`; base auto-detect honours `origin/HEAD` and `master`; run dirs via `mktemp`; the result angle brief lives in `templates/result-angle-prompt.md` and is dispatched to typed `reviewer:result-reviewer` / `result-fixer` / `spec-fixer` agents; `skills/*/SKILL.md` are Codex pointer stubs; the spec-dual workflow is `workflows/spec-dual.workflow.js` (`spec-dual-loop`); history rows are schema v2 through `log-findings.cjs` with one engine vocabulary, `engines[]`, integer rounds, `pattern`, `run_id` and `migrate-history.cjs`; spec-dual logs every round; `read-rules.cjs --paths`, `apply-rules.cjs` and `resolve-engine.cjs` take the mechanical work out of the prompts; the merge sweeps by construct head and folds on a normalized key (recall harness 0.75 → 1.0 on the original seeds, 0.86 over all 7); the harness has 7 seeds and a severity-match rate; fold keys ignore keyword calls, `==` and receivers, and a head found in more than 5 files folds per file only; a removed submodule is a note, not a skip; `runs/` keeps the newest 10; skipped submodules make a review incomplete.
