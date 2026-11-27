---
allowed-tools:
  - Read
  - Task
  - AskUserQuestion
  - Workflow
  - Bash
description: Dual-engine (Claude + Codex) spec review, looped until both engines are MEDIUM-clean
argument-hint: "[path...] [-n N] [--no-explore] [--help/-h]"
---

# Dual-Engine Spec Review Command

Review a change with **two independent engines** (Claude + Codex) in parallel and drive
fixes off the **union** of their findings. This is coverage-by-union, not corroboration: a
finding only one engine sees is signal, and the engines agree on almost nothing (expect
`intersection` near zero). The rule is **a blocker needs only one engine; clearing needs both**
— MEDIUM or above in EITHER engine is a blocker. Do not read a 17-blocker union as 17
corroborated defects.

This command dispatches a **Workflow** that owns the fan-out, the cross-engine union, the
pure-code blocker count, and the fix loop — so there is no per-turn Stop hook to burn and
no completion string to fake.

## Dependencies

- **`reviewer:spec-fixer`** — ships with this plugin (applies fixes).
- **`codex:codex-rescue`** — from the external `openai-codex` plugin (the Codex engine).
  Without it, the Codex engine is reported DOWN every round: the run ends `ready: false`
  with `degraded: true` rows, and the Claude findings are still returned. Tell the user to
  install `openai-codex` for a review that can clear.

## Instructions

### Step 1: Parse Arguments

From `$ARGUMENTS`, extract:
1. **help**: if `--help` or `-h` is present, show the Help Output below and stop. Do NOT dispatch.
2. **paths**: collect all positional arguments (not flags or flag values). Join multiple paths into one space-separated string as `change`.
3. **max_rounds**: integer after `-n` or `--max-rounds`, default `3`.
4. **no_explore**: true if `--no-explore` is present.

### Help Output

If `--help` or `-h` is present, display this and stop:

```
Usage: /reviewer:spec-dual [path...] [options]

Dual-engine (Claude + Codex) spec review. Both engines review the same change in
parallel; fixes loop until BOTH engines report zero MEDIUM+ findings, then LOW is cleared.

Positional arguments:
  path...                       One or more change folders or spec files to review

Options:
  -h, --help                    Show this help message
  -n, --max-rounds <N>          Maximum fix rounds (default: 3, hard cap). Every fix is
                                followed by a review, so N fixes = N+1 reviews; the last
                                review is verification-only and its findings are reported
  --no-explore                  Skip the shared codebase-context scan

Requires the openai-codex plugin for the Codex engine. Without it, the run cannot clear (Codex is DOWN).

Examples:
  /reviewer:spec-dual openspec/changes/my-change/
  /reviewer:spec-dual proposal.md spec.md tasks.md -n 5
  /reviewer:spec-dual openspec/changes/my-change/ --no-explore
```

### Step 2: Resolve Paths

- If paths were provided: use them directly.
- If no paths provided: use AskUserQuestion to ask which change/spec files to review.

Then `cd` to the git root so the change path resolves consistently (the Workflow agents
run in this working directory).

### Step 3: Explore Codebase

**If `no_explore` is NOT set** (default): dispatch the `feature-dev:code-explorer` agent
once to summarize codebase context relevant to the change (relevant files, architecture
patterns, existing interfaces). If that agent type is not available in this session (the
`feature-dev` plugin is not installed), use the built-in `Explore` agent with the same brief
instead. Capture its output as `CODEBASE_CONTEXT`. This is shared by BOTH engines, so
exploration happens once, not twice.

**If `no_explore` IS set:** set `CODEBASE_CONTEXT` to empty.

### Step 3b: Load the review angles
Read `${CLAUDE_PLUGIN_ROOT}/templates/review-angles.yaml`. From its `spec:` section take
`scope`, `completeness`, `tasks`, `platform`, `design`, `consistency` in that order, each as
`{ key, label, focus }` with `focus` as the full text of the block. Add `composition` only when
the review scope holds multiple independent spec units.

**Composition judgment** — read the paths and any quick file listing first, then decide whether composition adds value. Multiple independent units are indicated by signals like multiple folders, multiple spec-bearing subfolders or files inside one folder, multiple capability sections within a single file, or several files passed explicitly. Use your judgment — a single tightly scoped feature spec doesn't need composition; a batch of proposals or a multi-capability epic does.

If the file cannot be read, pass no `angles` (the Workflow then runs one Claude reviewer per
round) and say so in one line. With angles, the Claude engine runs one reviewer per angle in
round 1 and three grouped reviewers (scope+design, completeness+consistency+composition,
tasks+platform) in later rounds; the Codex engine keeps one reviewer per round and sees the
same angle labels. This is the same angle source `/reviewer:spec` uses.

### Step 3c: Load project rules
Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/read-rules.cjs"` from the git root; it reads the rules file
that `node "${CLAUDE_PLUGIN_ROOT}/scripts/read-rules.cjs" --paths` names as `rules_target` (the same
file `reviewer:init` writes) and prints `{ source, proposal, specs, design, tasks }`. Pass the
object (minus `source`) as `args.projectRules`; omit the key when every array is empty. The
Workflow injects each area into the Claude reviewers whose angle maps to it
(scope→proposal, completeness→specs, design→design, tasks→tasks) and all areas into the Codex
prompt, so both engines review against the same rules `/reviewer:spec` applies.

### Step 4: Dispatch the Workflow

Call the Workflow tool by plugin workflow name (do NOT use `scriptPath` — plugin-cache paths are outside the session's readable directories and get rejected):

```
Workflow({
  name: "reviewer:spec-dual-loop",
  args: {
    change: "<change path string>",
    maxRounds: <max_rounds>,
    codebaseContext: "<CODEBASE_CONTEXT, or empty>",
    angles: <the array from Step 3b, or omit the key>,
    projectRules: <the object from Step 3c, or omit the key>
  }
})
```

Optional `args`: `gateCommands` (string[]) — project gates the fixer must leave clean, run from the
git root before and after each fix pass. Default when `change` is a single `openspec/changes/<name>/`
folder: `spectra analyze <name> --json` and `spectra validate <name> --json`; pass `[]` to disable.
A gate regression is escalated to `needsHuman` (disposition `gate-regression`), never auto-reverted.

Calling Workflow here is sanctioned: this command's instructions direct you to call it.

### Step 5: Report and resolve escalations

The Workflow returns `{ ready, enginesClean, reason?, change, rounds, fixRounds, lowsFixed?, needsHuman, intersection, gateRan, history, findings }`.
`enginesClean` means both engines were MEDIUM-clean on the last review. `ready` additionally requires
that no MEDIUM+ item is waiting in `needsHuman` — an escalated blocker is still a blocker — so
`ready: false` with `enginesClean: true` means "clean except for what the human must decide".
`gateRan: false` means a fix pass could not run the project gates (tool missing); `null` = no gates.
Each `history` row carries `claudeAgents` (the Claude reviewer labels used that round: one per angle in round 1, three groups afterwards, or `['claude:N']` without angles); `enginesDown` may name a single angle (`claude:scope`). `rounds` counts reviews (one per `history` row), `fixRounds` counts fix passes; `findings` always
come from the LAST review, i.e. they describe the post-fix artifacts, never a pre-fix snapshot.
`intersection` is `{ both, claudeOnly, codexOnly, anyRound, rounds }` — how many findings BOTH engines
reported. Near-zero is normal for independent engines; report it so the user knows every blocker was
single-engine and the strict either-engine rule is doing the work. Each `history` row also carries
`intersection`, `linked` (findings the reviewer tied to a prior-round id), `enginesDown`, and after a fix pass
`gate`, `fixerDown`, `fixerReportMismatch` (and `lowGate` on the clearing row).
Retain `history` for Step 6 (history logging).
- If `ready: true`, report that both engines are MEDIUM-clean after `fixRounds` fix round(s) and `rounds` reviews, note
  `lowsFixed`, and summarize `history` (per-round `REVIEW_RESULT` counts).
- If `ready: false`, report it is NOT ready, show `reason` and `history`, and point out
  which rounds still had blockers. The last `history` row is the verification review.

If `needsHuman` is non-empty (then `ready` is false unless every entry is LOW), these are blockers the fixer would not or could not resolve on its own —
they need the user's judgement. The Workflow runs autonomously in the background and cannot
pause to ask, so resolve them HERE: present them with AskUserQuestion (one per finding, or
grouped if few), each showing its `id`, severity, location, which engine(s) saw it (`seenBy`), the rationale, and the fixer's `disposition` + `reason` (out-of-scope / contradicts-spec / new-mechanism / bogus / gate-regression / stale), then ask how to handle each (fix a specific way / accept as-is / defer). Record every answer as
`{ "id": <the needsHuman id>, "answer": <fix | accept | defer> }`: the id is the finding's root, which every `history` row of that issue
also carries. The answer is `fix`, `accept` or `defer`:
- `fix`: apply the chosen fix, and record `fix` only for a fix you actually applied (otherwise record `defer`). It logs as `fixed`.
- `accept`: a real issue the user chose to live with. It logs as `accepted`, never as `residual` (`residual` only means "still open when the loop ended").
- `defer`: the finding stays `escalated`, because it is still waiting for the user.

If the user gives a reason in their own words, add it as `"note"` (one line, at most 200 characters); never ask a second question just for a note.
If changes were made, offer to re-run `/reviewer:spec-dual` to confirm.

Retain `history` and `answers` for Step 6. When nothing was in `needsHuman`, `answers` is `[]`.

### Step 6: Log findings history (best-effort)

Persist EVERY review round for the rules-harvest loop (`/reviewer:init --from-history`): the
problems found and fixed in round 1 are the ones most worth turning into rules, so logging only
the post-fix residue would lose them. The Workflow result's `history[]` has one row per review
round, each with `round` and `findings` (that round's union: `title`, `location`, `severity`,
`category`, `engine`, `engines`, `pattern` when a reviewer gave one, `outcome`, and `root`).
Every finding names one file in a parseable form (the logging script turns it into structured locations) and already carries its `outcome` from the workflow (`fixed`: the fixer applied it that
round; `escalated`: rejected by the fixer or stale, in the human's hands until the user answers at Step 5; `residual`: still open when
the loop ended; `open`: not sent to that round's fixer).

The workflow stamps `escalated` on a finding before it can ask anyone, and the logging script keeps a row's own outcome, so the user's
answers must be applied BEFORE folding and logging. Without this step the answer given at Step 5 never reaches the log.

1. **Settle the answers.** `apply-answers.cjs` takes the whole `history` and the `answers` and settles every `escalated` or `open` row
   of an answered root, in every round (a re-reported issue leaves one row per round): `fix` becomes `fixed`, `accept` becomes `accepted`,
   `defer` stays `escalated`, and a `note` goes onto the settled rows. Rows already settled are left alone. It prints `{ history, settled, left }`;
   report `settled` in one line. Put the Workflow's `history` and your `answers` in one JSON object, `{ "history": ..., "answers": ... }`:

```bash
RUN_ID="<the Workflow's runId, e.g. wf_8d18b064-e5c>"
RUN_ID="${RUN_ID:-sd-$(date -u +%Y%m%dT%H%M%SZ)-$(LC_ALL=C tr -dc a-z0-9 </dev/urandom | head -c 6)}"
APPLIED="$(mktemp)"
node "${CLAUDE_PLUGIN_ROOT}/scripts/apply-answers.cjs" <<'ANSWERS_JSON' > "$APPLIED"
<history and answers as one JSON object>
ANSWERS_JSON
```

   `RUN_ID` is the `runId` in the Workflow tool's result (it starts with `wf_`). It ties together the history rows, the `runs.jsonl` row and the
   runtime's own record of the run (tokens, duration, agents), and it differs on every re-run of the same change. If the result shows no
   `runId`, leave the first line empty and the second line makes one.

   If it exits non-zero, say so in one line with its message, then run it again with `"answers": []` so the rows are still logged with the
   Workflow's outcomes, and say the answers were not applied.

2. **Fold, then log, one round at a time.** For each `history` row whose `findings` is non-empty, take that round's findings from the settled
   history, fold the union (one entry per defect: two engines naming one issue at one location, or sharing a `pattern`, become one row with
   both engines), then log it with that row's round:

```bash
node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify(o.history[Number(process.argv[2])-1].findings))' "$APPLIED" <n> | node "${CLAUDE_PLUGIN_ROOT}/scripts/fold-findings.cjs" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(JSON.stringify(o.findings))' | node "${CLAUDE_PLUGIN_ROOT}/scripts/log-findings.cjs" --change "<change>" --source spec-dual --round <n> --run-id "$RUN_ID"
```

3. **Record the run.** One row in `runs.jsonl`, next to `history.jsonl`: the rounds, whether it was ready, why it stopped, how many answers
   of each kind, which engines were down, and the cost the runtime recorded for this run id. Give it the Workflow result without its `history`:
   `{ "ready", "enginesClean", "reason", "rounds", "fixRounds", "needsHuman" (a count), "answers" }`.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/record-run.cjs" --change "<change>" --run-id "$RUN_ID" --applied "$APPLIED" <<'RUN_JSON'
<result summary as one JSON object>
RUN_JSON
```

The script auto-detects the target file (`openspec/reviews/history.jsonl` in Spectra repos,
`.claude/reviewer/history.jsonl` otherwise). Logging is best-effort: if the script fails,
mention it in one line and continue — a logging failure MUST NOT fail
or repeat the review.

Findings include `category`, `engine` (`claude` or `codex`), `engines` (both engines when both raised it),
`pattern` and `outcome` — pass them through unchanged; `root` is workflow data and is dropped when logging, a `note` is kept. The fold unions
`engines` (a member still `escalated` keeps the whole row escalated) and the logging script persists the rows.
