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
file `reviewer:init` writes) and prints `{ source, proposal, specs, design, tasks, ids }`. Pass the
object (minus `source`, keeping `ids`) as `args.projectRules`; omit the key when every array is empty. `ids` gives each
rule a stable id (`tasks-3f2a1c`); the reviewers report a violated rule by it, so the log can count one rule's violations. The
Workflow injects each area into the Claude reviewers whose angle maps to it
(scope→proposal, completeness→specs, design→design, tasks→tasks) and all areas into the Codex
prompt, so both engines review against the same rules `/reviewer:spec` applies.

### Step 3d: Record the launch
Before dispatching, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/start-run.cjs" --change "<path>"` from the git root, with one
`--change` per path from Step 1 (each its own quoted argument) and `--angles` set to the comma-separated angle keys from Step 3b.
It appends one row per change to `launches.jsonl`, next to `history.jsonl`: the size of each `.md` file as it is before any fix,
which attempt this is for the change, the angles, the project rule ids, the plugin version and the starting commit. It prints
`{ launch_id, changes }`; keep `launch_id` for Step 6. This row is written now because Step 6 never runs for a killed run: a
launch with no run row is how a killed or abandoned run stays visible. If the script fails, say so in one line and go on
without a `launch_id` (Step 6 then omits `--launch-id`); it never stops the review.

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

Decide before you dispatch: one Workflow call per change is the default. A run over several changes at once (only when the
user asks for it) asks every reviewer to name each finding's `change`, and Step 6 files each finding under the change it names,
with one run row per change. Never start a run and then stop it: it has already spent tokens (about 0.5M per change, and a
stopped run is not in `runs.jsonl`; only its launch row is).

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
grouped if few), each showing its `id`, severity, location, which engine(s) saw it (`seenBy`), the rationale, and the fixer's `disposition` + `reason` (out-of-scope / contradicts-spec / new-mechanism / bogus / gate-regression / stale), then ask how to handle each (fix a specific way / accept as-is / not a real issue / defer). Put your own recommendation first and end its label with `(Recommended)`, spelled exactly like that, on one option per question; mark none when you have no recommendation. The label is how the stance is read later, so describe the options the same way: give every option the same number of sentences and say what it costs, the recommended one too. The reason you recommend it goes in the last sentence of its description, not in extra sentences; a longer or more favourable description is a nudge, not information (in the real runs the recommended option averaged 128 characters against 65 for the others).

On every question about a finding, also add one fixed option: `This isn't a real issue` (in the user's language; for a Chinese-speaking user, exactly `這不是真的問題`), placed just before the last option. It is how the user says the reviewer was wrong, and it is offered every time, not only when you doubt the finding, so the share of findings called not real is not biased by your own doubts. Its description is one sentence that says what dismissing costs (the finding is dropped, and the problem stays if it was real). You may mark it `(Recommended)` when you think the finding is wrong, and then it goes first like any recommendation. It does not apply to a gate regression (an id like `gate:validate: …`), which is not a finding. A dismissal applies to every id the question covers, so group findings into one question only when the user would dismiss them together.

On every question where you recommend an option, also add one fixed option as the last option: `I can't judge this, go with your recommendation` (spelled exactly as one of these two, because the script recognises it by its text: `我判斷不了,照你的推薦` for a Chinese-speaking user, the English one for everyone else). It has no `(Recommended)` label and needs no description beyond one short sentence. It is not an alternative: it lets the user say the detail is too fine, or outside what they know, without having to pretend they agree. A question has at most four options, so with a recommendation, the dismiss option and this one, keep at most one other alternative (a question with no recommendation gets no such option, so it can keep two) and leave the rest to the user's own "Other". A question with no recommendation gets no "can't judge" option.

Before each AskUserQuestion call, check the questions you are about to ask: pipe `{ "questions": [<each question with its
id, question, options and the finding ids it covers>], "findings": [<{ id, rule, pattern } of those findings>] }` into
`node "${CLAUDE_PLUGIN_ROOT}/scripts/check-questions.cjs"`. It exits 1 and names each problem by question: `sentences` (the
options other than the two fixed ones do not have the same number of sentences: shorten or lengthen until they do),
`dismiss-option` or `cant-judge-option` (a fixed option is missing). Fix the questions and run it again; do not ask until it exits 0.
It also warns, without blocking, on `too-many-ids` (one question would settle more than 3 findings and they do not all break one
rule or share one pattern): split such a question when you can, and when you keep it, say in the question how many findings one
answer settles.

Record every answer as
`{ "id": <the needsHuman id>, "answer": <fix | accept | defer | dismiss>, "decided_by": <human | assistant>, "stance": <agreed | deferred | overrode, optional>, "note": <one line, optional> }`: the id is the finding's root, which every `history` row of that issue
also carries. The answer is `fix`, `accept`, `defer` or `dismiss`:
- `fix`: apply the chosen fix, and record `fix` only for a fix you actually applied (otherwise record `defer`). It logs as `fixed`.
- `accept`: a real issue the user chose to live with. It logs as `accepted`, never as `residual` (`residual` only means "still open when the loop ended").
- `dismiss`: the user says it is not a real issue (or not this change's to fix). It logs as `dismissed`, with the user's choice as `decided_by: human`, so a reviewer's mistakes can be counted.
- `defer`: the finding stays `escalated`, because it is still waiting for the user.

A `needsHuman` entry whose id is not a finding root (a gate regression has an id like `gate:validate: …`) can be answered the same way. It has no history row to settle, so Step 6 only reports it as unmatched; the answer still counts in the run record.

`decided_by` is required on every answer and is never filled in for you: an answer without it is rejected on its own (its row stays `escalated`; the other answers are still applied).
- `human`: the user chose it, by picking an option or in their own words.
- `assistant`: you resolved the item yourself without asking (for example you applied a fix on your own judgement). Say so; never record your own decision as the user's. `accept` is the user's call by definition (a real issue the user chose to live with), so record an `accept` as `human`, and ask the user instead of accepting for them. The script rejects an `accept` recorded as `assistant`. A `dismiss` is the same: the script rejects one recorded as `assistant`, because calling a finding not real is the user's call; when the user picks `This isn't a real issue` and you did not recommend it, that is `overrode`, with the note `chose: This isn't a real issue` if they gave no reason.

`stance` is only for a `human` answer and says how the user met your recommendation, so read it off the option they picked: `agreed` when they picked the option you labelled `(Recommended)`; `deferred` when they picked `I can't judge this, go with your recommendation`, meaning they could not judge (the `answer` is then the one you recommended; a `deferred` says nothing about whether you were right, and an `accept` recorded this way is still the user's accept); `overrode` when they picked another option or wrote their own. Leave `stance` out when you marked no option. Never set it on an `assistant` answer.
The script checks `stance` against the `chosen` of the question that covers the answer's id: a `chosen` that ends in `(Recommended)` must be `agreed`, `I can't judge this, go with your recommendation` (or its Chinese spelling) must be `deferred`, and any other label, or words typed with `typed: true`, must be `overrode`; an answer that says otherwise is rejected on its own (its rows stay `escalated`, and you do not re-run Step 6). In short, derive `stance` from `chosen`, never from `answer`: picking the option you did not recommend is `overrode` even though the `answer` is `fix`. When the question marked no recommendation, leave `stance` out (a stance there is rejected, because there is nothing to agree with or override); an answer with no `stance` under a question that marked a recommendation is only a warning.
An `overrode` needs a `note`, one line of at most 200 characters: the user's own reason in their own words if they gave one; if they gave none, the option they chose (`chose: <option>`). Never invent a reason, and never ask a second question just for a note. Any other `note` is optional and belongs to whoever `decided_by` names.

```json
[
  { "id": "R1-4", "answer": "fix", "decided_by": "human", "stance": "agreed" },
  { "id": "R1-7", "answer": "fix", "decided_by": "human", "stance": "overrode", "note": "a total bound is cheaper than per-field caps" },
  { "id": "R1-9", "answer": "accept", "decided_by": "human", "stance": "agreed", "note": "values are already in the L2 raw log" },
  { "id": "R1-10", "answer": "fix", "decided_by": "human", "stance": "deferred" },
  { "id": "R1-11", "answer": "dismiss", "decided_by": "human", "stance": "overrode", "note": "chose: This isn't a real issue" },
  { "id": "R1-12", "answer": "fix", "decided_by": "assistant", "note": "applied the wording fix in tasks.md 3.2" },
  { "id": "gate:validate: invalid frontmatter", "answer": "defer", "decided_by": "human" }
]
```

Record every question you ask, as a second list next to the answers: it is the only record of what the user saw and picked, and it is what lets a rate be counted per question instead of per history row (one question often settles several rows). Give each question an id (`Q1`, `Q2` and so on, unique in this run) and record `{ id, call, header, question, options: [{ label, description }], chosen, typed, ids }`:
- `question`, `header` and every option's `label` and `description` are copied verbatim from what you sent to AskUserQuestion, not summarised, and the fixed `我判斷不了,照你的推薦` option is one of the options.
- `chosen` is the label the tool returned for the user's pick, copied exactly. When the user used Other, `chosen` is their own words and you add `typed: true`; a paraphrased label is rejected.
- `ids` lists every `needsHuman` id this question covered (a question that grouped several findings lists all of them).
- List the questions in the order you asked them: the script reads each question's position in the run off the list (`seq`), which is how a tired user's answers can be told apart later. `call` is the number of the AskUserQuestion call the question was asked in (1 for the first call, 2 for the next, and so on; every question of one call has the same number). The script cannot see the calls, so without it only a warning is raised and the size of the batch is lost.
- Asking again about the same finding is a new question with a new id: do not overwrite the first. The last answer for that id still wins in `answers`. A question is only a record; it never changes an answer.

```json
[
  { "id": "Q1", "call": 1, "header": "R1-4", "question": "R1-4: the rollback has no owner. Who owns it?", "options": [
    { "label": "Platform team (Recommended)", "description": "Name the platform team in tasks.md. It costs one line." },
    { "label": "Release manager", "description": "Name the release manager. That role is not defined yet." },
    { "label": "這不是真的問題", "description": "Drop the finding. The gap stays if it was real." },
    { "label": "我判斷不了,照你的推薦", "description": "交給你決定。" } ], "chosen": "Platform team (Recommended)", "ids": ["R1-4"] },
  { "id": "Q2", "call": 1, "header": "R1-7", "question": "R1-7: how do we bound the payload?", "options": [
    { "label": "Per-field caps (Recommended)", "description": "Cap each field. It needs a cap for every new field." },
    { "label": "Drop the field", "description": "Remove it. Callers lose the detail." },
    { "label": "這不是真的問題", "description": "Drop the finding. The gap stays if it was real." },
    { "label": "我判斷不了,照你的推薦", "description": "交給你決定。" } ], "chosen": "a total bound is cheaper than per-field caps", "typed": true, "ids": ["R1-7"] },
  { "id": "Q3", "call": 1, "header": "R1-9", "question": "R1-9: the values are already in the raw log. Keep them here too?", "options": [
    { "label": "Accept as is (Recommended)", "description": "Leave it. The duplicate costs a few bytes." },
    { "label": "Remove them", "description": "Delete the copy. Reports lose the inline values." },
    { "label": "這不是真的問題", "description": "Drop the finding. The gap stays if it was real." },
    { "label": "我判斷不了,照你的推薦", "description": "交給你決定。" } ], "chosen": "Accept as is (Recommended)", "ids": ["R1-9"] },
  { "id": "Q4", "call": 1, "header": "R1-10", "question": "R1-10: which index does the lookup use?", "options": [
    { "label": "Composite index (Recommended)", "description": "Index (change, root). It costs one migration." },
    { "label": "Scan the table", "description": "No change. It slows down as the table grows." },
    { "label": "這不是真的問題", "description": "Drop the finding. The gap stays if it was real." },
    { "label": "我判斷不了,照你的推薦", "description": "交給你決定。" } ], "chosen": "我判斷不了,照你的推薦", "ids": ["R1-10"] },
  { "id": "Q5", "call": 2, "header": "gate", "question": "The validate gate failed on frontmatter. Fix it now?", "options": [
    { "label": "Fix now", "description": "Edit the frontmatter. It costs a minute." },
    { "label": "Not now", "description": "Leave it for the next run. The gate stays red." } ], "chosen": "Not now", "ids": ["gate:validate: invalid frontmatter"] },
  { "id": "Q6", "call": 2, "header": "R1-11", "question": "R1-11: the heading is spelled differently in two files. Fix it?", "options": [
    { "label": "Align the spelling (Recommended)", "description": "Use one spelling in both files. It costs two edits." },
    { "label": "This isn't a real issue", "description": "Drop the finding. The spellings stay different." },
    { "label": "我判斷不了,照你的推薦", "description": "交給你決定。" } ], "chosen": "This isn't a real issue", "ids": ["R1-11"] }
]
```

If changes were made, offer to re-run `/reviewer:spec-dual` to confirm.

Retain `history`, `answers` and `questions` for Step 6. When nothing was in `needsHuman`, `answers` and `questions` are `[]`.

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

Do all of it in ONE Bash call. The Bash tool keeps no shell variable from one call to the next, so nothing here is split across calls.
`finish-spec-dual.cjs` takes one JSON object, `{ "history": <the Workflow's history>, "answers": <the answers from Step 5>, "questions": <the questions from Step 5>, "result": <the Workflow result without its history:
{ "ready", "enginesClean", "reason", "rounds", "fixRounds", "needsHuman" (a count) }> }`, and runs, in this order:

1. `apply-answers.cjs` settles every `escalated` or `open` row of an answered root, in every round (a re-reported issue leaves one row per round): `fix` becomes `fixed`, `dismiss` becomes `dismissed`,
   `accept` becomes `accepted`, `defer` stays `escalated`, and the answer's `note`, `decided_by` and `stance` go onto the settled rows (a deferred row records none). Rows already settled are left alone. An answer that matches no row
   (a gate regression) is reported as unmatched and does not stop the others. If an answer is malformed (a missing `decided_by`, an override without a note, `stance` on an `assistant` answer, a `stance` that does not match the question's `chosen`), that answer is rejected on its own: its row stays `escalated` with the Workflow's outcome, and every other answer is still applied. If one id has several answers (you asked again and the user changed their mind), the last good one settles the row, the earlier one is named in `warnings` as replaced and is not counted in the run record; put the final answer for each id in `answers` before Step 6, because a late answer cannot be added afterwards.
2. `fold-findings.cjs` folds each round's union (one entry per defect: two engines naming one issue at one location, or sharing a `pattern`, become one row with both engines).
3. `log-findings.cjs` logs each round with its `round` and the run id, but only what is new or changed: a finding re-reported in a later round with the same severity, outcome, location and title writes no row (each entry of `rounds` says how many were `unchanged`), so the history grows by changes, not by rounds. A round that fails does not stop the others.
4. `record-run.cjs` appends one row to `runs.jsonl`, next to `history.jsonl`: the rounds, whether it was ready, why it stopped, how many answers of each kind, which engines
   were down, the tokens, duration and agents the runtime recorded for this run id, the `plugin_version` that ran, how the tokens split by role (`tokens_by_role`: `claude`, `codex`, `fixer`, and `other` for a label it does not know) and the run's `status`, and the `head` commit the run started from (read in the change's own directory, so a change inside a submodule gets the submodule's HEAD; it marks the starting state, not the reviewed text, and either is `null` when it cannot be read). From its launch row (`launch_id`, Step 3d) it also copies the ruler that measured the run: `angles`, `rule_ids` and `start_bytes` (the size before any fix); `rounds_detail` lists, per round, the engines that were down and how many Claude reviewers ran; and `round1` is the first look, folded the way the history is: `{ complete, findings, high_plus, by_rule }`, written even when round 1 found nothing (`complete` is false when an engine or an angle reviewer was missing). `verification_changes` lists every task whose verification text (what `tasks.md` says the task is checked by) changed between the launch and the end of the run, `{ task, before, after }`: a fix must not quietly loosen the check that judges it, so this is recorded for a person to read and never judged by the script (null when the run had no launch row). A killed run never reaches Step 6, so it is not in `runs.jsonl`.
5. `questions.jsonl`, next to the other two, gets one row per valid question from Step 5 (`v`, `ts`, `run_id`, `change`, then `id`, `seq` (its position in the list), `call` (the AskUserQuestion call you numbered), `header`, `question`, `options`, `chosen`, `typed` when the user used their own words,
   `ids`, `settled_rows`, how many of the run's rows (every round's, counted before history keeps only what changed) the answers to that question settled, and `checks`, the question checks it failed, when any: the question is kept anyway, because the user already answered it). It is written last, so a failed round or run record cannot lose it, and no file is made when no question is valid. A malformed question
   (a `chosen` that is none of the option labels without `typed: true`, no `ids`, a repeated id) is rejected on its own: the other questions, every answer and every history row are unaffected. `warnings` also says when an answer the user gave is covered by no question, and when a question names an id nobody answered.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/finish-spec-dual.cjs" --change "<change>" --run-id "<the Workflow's runId, e.g. wf_8d18b064-e5c>" --launch-id "<launch_id from Step 3d>" <<'SPEC_DUAL_JSON'
<history, answers and result summary as one JSON object>
SPEC_DUAL_JSON
```

The run id is the `runId` in the Workflow tool's result (it starts with `wf_`). It ties the history rows, the `runs.jsonl` row and the runtime's own record of the run
together, and it differs on every re-run of the same change. If the result shows no `runId`, pass `--run-id ""` and the script makes one, and says in `warnings` that tokens, duration and agents are then left null. A `--change` that contains whitespace is refused (exit 1, nothing written). For a run over several changes, pass one `--change` per path, each its own quoted argument (zsh does not split an unquoted variable): every finding is filed under the change it names, else under the change folder its `location` starts with (reviewers keep the folder there, `02-b/design.md §Goals`), else under the first change, and `warnings` says how many went there, each change gets its own run row with the same `run_id` and a `run_changes` list naming all of them (so the run's tokens are counted once per `run_id`, not once per row), and the output has a `checkpoints` list, one per change.

It prints one JSON line, `{ run_id, settled, unmatched, rejected, questions_logged, rejected_questions, rounds, recorded, warnings }` (plus `questionsError` when `questions.jsonl` could not be written). Report in one line how many rows the user's answers settled and the
`run_id`; name any `unmatched` ids, any failed round, every entry of `rejected` (its `id` and `reason`, such as a missing `decided_by`), and any other `warnings` (for example that the runtime record was not found). For a rejected answer, tell the user which one and why: its row stays `escalated`, and the answer was not recorded; do not re-run Step 6 to repair it, because that would log every row twice. For a rejected question (an entry of `rejected_questions`: its `id` and `reason`), tell the user which one and why: its record is lost although the answers it covered are not, so do not re-run Step 6 for it either. Say how many rows `questions_logged` wrote, and report `questionsError` if it is set.
On the first spec-dual run of a change the output also has `label_sample`: up to 5 of its round-1 HIGH and CRITICAL findings (later runs give an empty list). When it is not empty, ask the user about each, with AskUserQuestion (at most 4 questions per call, so 5 take two calls): the question shows the finding's title, severity, location and the reviewer's `rationale` (what it saw, before any fix rewrote the text) and asks whether it is a real problem; the four options are fixed, in this order, with no `(Recommended)` and no other option: `真的,值得修` / `Real, worth fixing` (`real`), `是問題但不重要` / `Real but not important` (`minor`), `不是問題(誤判或雜訊)` / `Not a problem (wrong or noise)` (`not-a-problem`), `判斷不了` / `Can't tell` (`cant-tell`), each with a one-sentence description. Then pipe `{ "run_id": "<run_id>", "labels": [<each sampled finding as given, plus its "label">] }` into `node "${CLAUDE_PLUGIN_ROOT}/scripts/record-labels.cjs"`, which appends them to `labels.jsonl` (never to history, whose outcomes mean something else). A label the user skipped is left out. These labels are how the quality report knows whether the reviewer's first look was right.
The output also has `checkpoint`, the cost check: how many spec-dual runs are recorded for this change and how many findings the user left unsettled. When `checkpoint.prompt` is true (the third run or later of this change, with findings still unsettled), tell the user `checkpoint.message` before you propose another run, and ask what they want; never refuse, stop or block anything because of it. A run over several changes counts once for each of them.
The script writes to the records folder (`.agentic-reviewer/`, or a legacy folder until
`/reviewer:init --migrate-records` moves it; see the README). Logging is best-effort: it never fails or repeats the review, but it is never silent either: the exit code is 1 when a step failed,
so say so instead of passing over it.

Findings include `category`, `engine` (`claude` or `codex`), `engines` (both engines when both raised it),
`pattern` and `outcome` — pass them through unchanged; `root` becomes `roots` when logging: a list of the finding ids the row stands for, so a question's `ids` can be joined to the rows it settled by `run_id` and `roots` (a folded row lists every member's root, sorted); `note`, `decided_by` and `stance` are kept. `disposition` is stamped by the Workflow on a row it escalated (`out-of-scope`, `contradicts-spec`, `new-mechanism`, `bogus`, `already-escalated`, `gate-regression` or `stale`: why it reached the user) and you pass it through unchanged like `outcome`; it is kept after the user decides, so the log can pair what the fixer judged with what the user then did (a `bogus` finding that was dismissed, or fixed anyway), and a folded row keeps it only when its members agree. The fold unions
`engines` (a member still `escalated` keeps the whole row escalated) and the logging script persists the rows.
