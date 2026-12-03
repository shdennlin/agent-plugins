# `.agentic-reviewer/` records folder + `/reviewer:retro` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move reviewer's record files into one tool-named folder, `.agentic-reviewer/`, that is the same in every repository. Then add `/reviewer:retro`, which reads those records (plus `/insights` session facets) and suggests which instructions to improve, citing evidence for each suggestion.

**Architecture:**
- `read-rules.cjs#resolvePaths` stays the one place that knows where records live. It gains a records-folder rule:
  - `AGENTIC_REVIEWER_DIR` env, else `.agentic-reviewer/`.
  - A project that still has records in the legacy folder keeps writing there until `/reviewer:init --migrate-records` moves them, so the data never splits.
- Retro is a thin command:
  1. A deterministic inventory script (no tokens) proposes a plan of facets.
  2. The user picks facets.
  3. A per-facet extract script writes a small JSON file, and one `retro-analyst` agent per picked facet reads it.
  4. `record-retro.cjs` validates the agents' output and appends one row to `retros.jsonl`.
- Suggestions go to the chat only. Nothing edits project files.

**Tech Stack:** Node (CommonJS `.cjs`, `node:test`), bash (setup scripts), Claude Code command/agent markdown.

**Spec:** the design agreed in conversation on 2026-12-03, recorded in the user's private status page (section 6, "規劃中:回顧指令"). It is not in the repo. Every decision the implementer needs is copied into Global Constraints below.

## Global Constraints

- **Folder name:** `.agentic-reviewer/` at the git root (the folder Claude Code was started in), even when the rules file is in a nested repository (D1 = b, decided 2026-12-03). Override with env `AGENTIC_REVIEWER_DIR` (absolute, or relative to the git root).
- **Legacy folders stay where they were:** `<git root>/openspec/reviews/` (which may sit in a nested repository) and `<git root>/.claude/reviewer/`. Migrating out of a nested repository is a deletion there and an addition in the outer repository; the migration reports both repositories.
- **Legacy folders:** `openspec/reviews/` (when `openspec/` exists) and `.claude/reviewer/` (otherwise). Read them; keep writing there while they hold records and the new folder holds none.
- **Rules files do not move:** `openspec/config.yaml` and `.claude/reviewer/rules.yaml` stay where they are. Rules live with their reader; records live with their writer.
- **Marker file:** `.agentic-reviewer/README.md`, whose first line is exactly `<!-- agentic-reviewer records -->`. If the folder exists, is not empty and has no marker, refuse to write and say so.
- **Record files moved by migration (names unchanged):**
  - `history.jsonl`, `runs.jsonl`, `launches.jsonl`, `questions.jsonl`, `labels.jsonl`
  - `rule-candidates.jsonl`, `harness-changes.jsonl`
  - the `runs/` scratch folder
- **New file:** `retros.jsonl`, one row per retro (not per review run). It holds no session text. Each suggestion summary is at most 200 characters, and fields outside the schema are rejected.
- **No `changes.jsonl`:** instruction changes are derived from `git log` (Ruling R1 below).
- **Retro window:** from the last `retros.jsonl` row to now; with no earlier row, the last 30 days. `--days N` overrides.
- **Facets** (ids are fixed):
  1. `instructions`: questions that should have been asked before the spec, and rules that keep being violated.
  2. `reviewer`: false positives, duplicates, decided things re-asked, cost.
  3. `friction`: `/insights` facets.
  4. `entry-points`: per typed slash command, how many sessions and how many with friction.
  5. `last-retro`: whether the previous suggestions were acted on, and what moved since.
- **Attribution targets** (enum): `reviewer` | `project-instructions` | `entry-point` | `none`.
- **No tool-specific words** in `commands/retro.md`, `agents/retro-analyst.md` or `templates/retro-criteria.md`: no `openspec`, `spectra`, or `discuss`/`propose` as tool names. No private project names anywhere in this repository's new files. Describe stages instead ("before the spec is written", "spec review").
- **`/insights` data:** read-only, at `~/.claude/usage-data/session-meta/*.json` and `~/.claude/usage-data/facets/*.json`. Retro reminds the user to run it and never runs it unasked.
- **Session counts:** count only rows with `type: "user"`, not `isSidechain`, whose string `message.content` contains `<command-name>/…</command-name>`. Dedupe by `uuid`. Other row types repeat the text; measured 169 real rows against 580 regex hits in 30 sessions.
- **Process:** TDD, one task per commit, explicit `git add` paths, commit format `<type>(reviewer): …`, no push.
- **Version:** 1.25.0 in both `plugins/reviewer/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`. The README changelog entry says "(unreleased)" until merge.
- **Test gate:** both must exit 0, and the exit code is checked directly, never piped through grep:
  - `node --test plugins/reviewer/tests/*.test.cjs`
  - `node plugins/reviewer/tests/two-engine.harness.mjs`

  The `.sh` tests that are touched must also pass.

## Decided

- **D1 = (b), decided by the user 2026-12-03:** records go to `.agentic-reviewer/` at the outer git root, even when the rules file and the legacy records are in a nested repository.
- **R1 and R2: accepted by the user 2026-12-03.**

## Rulings made while planning

- **R1, no `changes.jsonl`:** what changed and when is already in git, so it can be rebuilt and is not recorded. `retro-inventory` lists commits since the window start that touch these files:
  - `CLAUDE.md`, `AGENTS.md`
  - `.claude/**`, except `settings.local.json`
  - the rules target, using `git -C <dirname>` so a rules file inside a sub-repository is found.

  Cost if wrong: a later `changes.jsonl` writer, plus readers for both sources.
- **R2, legacy wins until migrated:** without this, a user who creates `.agentic-reviewer/` by hand would split history between two folders. Cost if wrong: projects keep writing to the legacy folder until someone runs the migration.
- **R3, migration is explicit:** some legacy files are tracked by git, so moving them leaves changes to commit in that repository. Migration therefore runs only from `/reviewer:init --migrate-records`, never as a side effect of a review.
- **R4, analyst model is `sonnet`:** chosen for token cost. The acceptance step measures agreement on the 52-question baseline. Below 80% agreement on the A/B/C class, switch the agent to `opus` and re-measure before release.
- **R5, five facets but at most 4 options per question:** the plan question offers 3 fixed bundles plus the automatic "Other": as planned (Recommended); review records only (1, 2, 5); sessions only (3, 4).

## Review Focus

1. A legacy folder with records and an empty, hand-made `.agentic-reviewer/`: writes must still go to the legacy folder (R2). Test in Task 1.
2. Migration stopped halfway, so some files are in each folder: a rerun moves the rest. Only a file present in both folders stops it, and that file is named. Test in Task 4.
3. A session `.jsonl` with a malformed line or a very large file: skip the line and stream line by line, never load the whole file. Test in Task 6.
4. A facets file missing expected keys (it is an internal format): facet 3 reports `unreadable: <n>` and goes on. Test in Task 6.
5. A window with no data: the inventory plan includes no facet, the command says there is nothing to review, no agent is dispatched and no `retros.jsonl` row is written. Test in Task 6 (plan) and Task 9 (no row).

---

## Part A: records folder

### Task 1: records-folder resolution

**Files:**
- Modify: `plugins/reviewer/scripts/read-rules.cjs:104-121` (resolvePaths, header comment lines 1-14)
- Test: `plugins/reviewer/tests/read-rules.test.cjs`

**Interfaces:**
- Produces:
  - `resolvePaths(root) -> { git_root, rules_kind, rules_target, rules_exists, records_dir, records_kind: 'agentic'|'legacy'|'custom', legacy_dir, history_path }`, where `history_path === path.join(records_dir, 'history.jsonl')`.
  - `ensureRecordsDir(paths) -> void`: creates the folder. For `agentic`/`custom` it writes the marker README when missing, and throws `Error('<dir> exists and is not an agentic-reviewer folder (no README marker); set AGENTIC_REVIEWER_DIR or empty it')` when the folder is non-empty and has no marker.
  - Exported `RECORD_FILES` (the list in Global Constraints) and `MARKER_LINE`.

- [ ] **Step 1: Write the failing tests.** Replace the two existing `resolvePaths` deepEqual tests with:
  - `resolvePaths: new project -> .agentic-reviewer`: plain repo, `records_kind === 'agentic'`, `records_dir === <root>/.agentic-reviewer`, `legacy_dir === <root>/.claude/reviewer`.
  - `resolvePaths: openspec repo with legacy history -> legacy`: `openspec/reviews/history.jsonl` exists, so `records_kind === 'legacy'` and `records_dir === <root>/openspec/reviews`.
  - `resolvePaths: hand-made empty .agentic-reviewer does not split legacy history` (Review Focus 1): legacy has `runs.jsonl`, `.agentic-reviewer/` exists and is empty, so the result is `legacy`.
  - `resolvePaths: .agentic-reviewer with a record file wins`: both folders hold `history.jsonl`, so the result is `agentic`.
  - `resolvePaths: rules file in a nested repository -> records still at the outer root` (D1 b): the outer repo holds a nested `git init`ed `openspec/` with no legacy records, so `records_dir === <root>/.agentic-reviewer` and `legacy_dir === <root>/openspec/reviews`.
  - `resolvePaths: AGENTIC_REVIEWER_DIR relative and absolute -> custom`: set and restore the env var inside the test.
  - `ensureRecordsDir writes the marker once`: the README's first line equals `MARKER_LINE`, and a second call leaves the file's mtime unchanged.
  - `ensureRecordsDir refuses a foreign folder`: `.agentic-reviewer/notes.txt` exists without a README, so it throws with message matching `/not an agentic-reviewer folder/`.
  - Keep `rules_kind`/`rules_target` assertions as they are; rules do not move.
- [ ] **Step 2:** Run `node --test plugins/reviewer/tests/read-rules.test.cjs`. Expected: FAIL (no `records_kind`, no `ensureRecordsDir`).
- [ ] **Step 3: Implement** in `read-rules.cjs`. Decision order:
  1. env → `custom`.
  2. A file from `RECORD_FILES` in `.agentic-reviewer/` → `agentic`.
  3. A file from `RECORD_FILES` in the legacy dir → `legacy`.
  4. Otherwise `agentic`.

  The marker README body is 3 short lines: what the folder is, that `/reviewer:retro` reads it, and that it is meant to be committed except `runs/`. `--paths` CLI prints the new object.
- [ ] **Step 4:** Run the same test. Expected: PASS.
- [ ] **Step 5: Commit**
```bash
git add plugins/reviewer/scripts/read-rules.cjs plugins/reviewer/tests/read-rules.test.cjs
git commit -m "feat(reviewer): resolve the records folder (.agentic-reviewer, legacy until migrated, env override)"
```

### Task 2: every record reader and writer goes through resolvePaths

**Files:**
- Modify: `scripts/log-findings.cjs:39-41` (delete its own `historyPath`, use `resolvePaths(root).history_path` + `ensureRecordsDir`)
- Modify: `scripts/start-run.cjs:79-81`
- Modify: `scripts/record-run.cjs:90,219`
- Modify: `scripts/finish-spec-dual.cjs:59,81,212`
- Modify: `scripts/record-labels.cjs:47`
- Modify: `scripts/rule-candidates.cjs:20`
- Modify: `scripts/quality-report.cjs:127`
- Modify: `scripts/history-report.cjs:132`
- Modify: `scripts/settle-findings.cjs:43`

All paths are under `plugins/reviewer/`.

- Test: `plugins/reviewer/tests/commands.test.cjs`, `plugins/reviewer/tests/start-run.test.cjs`, `plugins/reviewer/tests/log-findings.test.cjs`

**Interfaces:**
- Consumes: `resolvePaths`, `ensureRecordsDir`, `RECORD_FILES` (Task 1).
- Produces: every writer calls `ensureRecordsDir(paths)` before its first append. Readers only call `resolvePaths`.

- [ ] **Step 1: Write the failing tests.**
  - commands.test `only read-rules.cjs names a records folder`: no file under `scripts/` except `read-rules.cjs` matches `/openspec\/reviews|\.claude\/reviewer\/(history|runs)|\.agentic-reviewer/`. The two setup `.sh` files are allowed until Task 3, which removes the exemption.
  - start-run.test `a plain repo writes launches.jsonl under .agentic-reviewer with the marker`.
  - log-findings.test `legacy openspec history keeps receiving rows`.
- [ ] **Step 2:** Run `node --test plugins/reviewer/tests/commands.test.cjs plugins/reviewer/tests/start-run.test.cjs plugins/reviewer/tests/log-findings.test.cjs`. Expected: FAIL.
- [ ] **Step 3:** Replace each `path.dirname(resolvePaths().history_path)` with `resolvePaths().records_dir`, and add `ensureRecordsDir` before writes. In existing tests, update path expectations that assumed `.claude/reviewer/` for plain repos to `.agentic-reviewer/`.
- [ ] **Step 4:** Run the full gate (Global Constraints). Expected: all PASS.
- [ ] **Step 5: Commit** with the explicit list of changed scripts and tests: `refactor(reviewer): read and write records only through resolvePaths`.

### Task 3: setup scripts put `runs/` in the records folder

**Files:**
- Modify: `plugins/reviewer/scripts/setup-spec-review.sh:18-19,62`
- Modify: `plugins/reviewer/scripts/setup-result-review.sh:19-20,196`
- Test: `plugins/reviewer/tests/setup-spec-review.test.sh`, `plugins/reviewer/tests/setup-result-review.test.sh`, `plugins/reviewer/tests/commands.test.cjs` (drop the `.sh` exemption)

**Interfaces:**
- Consumes: `node read-rules.cjs --paths --root "$TOP"` → `records_dir`.
- Produces: `ROOT="$records_dir/runs"`, still with a `.gitignore` containing `*`.

- [ ] **Step 1:** In both `.sh` tests, add the case "plain repo → runs root is `<top>/.agentic-reviewer/runs`", keep the openspec-legacy case, and remove the exemption in commands.test.
- [ ] **Step 2:** Run `bash plugins/reviewer/tests/setup-spec-review.test.sh; echo $?` and the same for the result test. Expected: non-zero.
- [ ] **Step 3:** Read `records_dir` with `node -e` over `read-rules.cjs --paths` and stop with a clear message if node fails. Do not duplicate the precedence rule in bash.
- [ ] **Step 4:** Both `.sh` tests and the full gate pass.
- [ ] **Step 5: Commit:** `refactor(reviewer): review scratch runs live in the records folder`.

### Task 4: migration command

**Files:**
- Create: `plugins/reviewer/scripts/migrate-records.cjs`
- Modify: `plugins/reviewer/commands/init.md` (flag, help, a Step 1b that runs the script and stops)
- Modify: `plugins/reviewer/skills/init/init-reviewer.md` (Codex: same flag)
- Test: `plugins/reviewer/tests/migrate-records.test.cjs`

**Interfaces:**
- Consumes: `resolvePaths`, `ensureRecordsDir`, `RECORD_FILES`.
- Produces: `node migrate-records.cjs [--root <abs>] [--dry-run]` prints one JSON line `{ from, to, moved: [names], skipped: [names], conflicts: [names], tracked: [names] }`.
  - Exit 0 when there are no conflicts.
  - Exit 3 on any conflict; nothing is moved in that case.
  - `tracked` lists the moved files that `git -C <legacy_dir> ls-files` knew, plus `repo`: the top of the repository they belong to, and `to_repo`: the top of the repository holding the new folder. The command tells the user that both repositories have changes to commit when they differ.

- [ ] **Step 1: Write the failing tests.**
  - `dry run moves nothing and lists what would move`
  - `moves every record file and runs/, writes the marker, resolvePaths then says agentic`
  - `half-done migration resumes`: Review Focus 2.
  - `a file present in both folders is a conflict: exit 3, nothing moved`
  - `nothing to migrate: moved [] and exit 0`
  - `tracked files are reported`: init a git repo in the tmp dir and add `history.jsonl`.
  - `nested repository: tracked and repo name the nested repository, to names the outer one`: outer repo plus a nested `git init`ed `openspec/` that tracks `reviews/history.jsonl`; the output has `repo` = the nested top and `to_repo` = the outer top.
- [ ] **Step 2:** Run `node --test plugins/reviewer/tests/migrate-records.test.cjs`. Expected: FAIL (no script).
- [ ] **Step 3: Implement.**
  - Check for conflicts across all files first, then use `fs.renameSync` per file.
  - When the legacy folder is left empty, remove it.
  - `init.md` documents `--migrate-records [--dry-run]`: it runs the script, prints the result, and says which repository has changes to commit. It does not commit.
- [ ] **Step 4:** Test and full gate pass.
- [ ] **Step 5: Commit:** `feat(reviewer): /reviewer:init --migrate-records moves records into .agentic-reviewer`.

### Task 5: docs for the move

**Files:**
- Modify: `plugins/reviewer/README.md` (a "Where records live" section; replace the folder sentences at lines 336-345)
- Modify: `plugins/reviewer/commands/spec-dual.md:117,286-288,305-306`
- Modify: `plugins/reviewer/commands/init.md:53-54`
- Modify: `plugins/reviewer/.codex/INSTALL.md:47`
- Test: `plugins/reviewer/tests/commands.test.cjs`

- [ ] **Step 1:** Add the commands.test `docs name .agentic-reviewer and no command hard-codes a legacy history path`: no `commands/*.md` matches `/openspec\/reviews\/history|\.claude\/reviewer\/history/`, and the README matches `/\.agentic-reviewer\//`.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Edit the docs. The README states:
  - the resolution order;
  - the marker;
  - the env override;
  - that rules do not move;
  - that the folder is meant to be committed (except `runs/`, which is ignored);
  - why "agentic": plain `.reviewer/` would not say it belongs to an AI tool.
- [ ] **Step 4:** Full gate passes.
- [ ] **Step 5: Commit:** `docs(reviewer): records live in .agentic-reviewer`.

## Part B: `/reviewer:retro`

### Task 6: inventory and plan (no tokens)

**Files:**
- Create: `plugins/reviewer/scripts/retro-sources.cjs` (session and `/insights` readers)
- Create: `plugins/reviewer/scripts/retro-inventory.cjs`
- Test: `plugins/reviewer/tests/retro-inventory.test.cjs`, with fixtures written into tmp dirs by the test itself (no real user data in the repo)

**Interfaces:**
- Produces (`retro-sources.cjs`):
  - `sessionDir(gitRoot, home = os.homedir()) -> string|null`: `~/.claude/projects/<gitRoot with every non-alphanumeric char replaced by '-'>`, or null when the folder is missing.
  - `readSessions(dir, fromIso, toIso) -> [{ session_id, branch, commands: {name: count}, asked: n }]`: streams line by line. Counts per Global Constraints. `asked` counts `tool_use` blocks named `AskUserQuestion`. `branch` is the last `gitBranch` seen.
  - `readInsights(gitRoot, sessionIds, fromIso, toIso, home) -> { state: 'missing'|'stale'|'ok', newest: iso|null, project_sessions: n, covered: n, unreadable: n, sessions: [{session_id, friction_counts, friction_detail, brief_summary}] }`.
    - `project_sessions` is the number of session files on disk in the window (`sessionIds`, from `readSessions`), not the number of `session-meta` rows. On this machine `session-meta` stops at 2026-10-03, so a meta-based count would read 0 of 0 and never warn.
    - `covered` counts those session ids that have a facets file.
    - `newest` is the latest `start_time` among all of this project's `session-meta` rows, in or out of the window. A project row has `project_path === gitRoot` or `project_path` starting with `gitRoot + '/'`.
    - The state is `missing` when there is no `usage-data` folder, and `stale` when `covered / project_sessions < 0.5` or `newest < fromIso`.
- Produces (`retro-inventory.cjs`): `node retro-inventory.cjs [--days N] [--root <abs>]` prints `{ window: {from, to, source: 'last-retro'|'default-30'|'days'}, records_dir, counts: {history, runs, questions, labels, retros}, instruction_commits: [{sha, date, path, subject}], signals: {settled_before: [{change_id, run_id, title, pattern, location}], rules_violated: [{rule_id, count}], dismissed, accepted, labels: {real, minor, not, cant_tell}}, sessions: {n, commands, asked}, insights: {state, newest, project_sessions, covered}, plan: [{facet, include, reason}] }`.
  - **settled_before:** per change id, the rows that got an `accepted` or `dismissed` outcome in an earlier run (title, pattern, location, run). Whether a later run asked one of them again is decided by the facet 2 analyst, not by the script. Checked on 2026-12-03 against the one known re-ask: the earlier run's finding and the later one share no `pattern`, and the runs reword titles, so no exact key finds it.
  - **plan rules:**
    - `instructions` needs ≥ 1 question.
    - `reviewer` needs ≥ 1 run.
    - `friction` needs insights state `ok` or `stale` with covered ≥ 1.
    - `entry-points` needs ≥ 1 session.
    - `last-retro` needs an earlier retro.

    `reason` cites the count that decided it.

- [ ] **Step 1: Write the failing tests.**
  - `window: no retros -> last 30 days, source default-30`
  - `window: last retro row sets from`
  - `--days overrides`
  - `typed commands: user rows only, sidechain and repeated row types ignored, deduped by uuid`: the fixture repeats the same command in `api-request-shape` and `attachment` rows; expected count 1.
  - `malformed session line is skipped` (Review Focus 3)
  - `insights missing / stale / ok`
  - `insights: session-meta older than the window -> stale, project_sessions from session files`
  - `facets without expected keys -> unreadable counted, no throw` (Review Focus 4)
  - `settled_before lists accepted and dismissed rows of earlier runs, per change`
  - `instruction_commits lists CLAUDE.md and rules-target commits, not settings.local.json`: the test makes a git repo with three commits.
  - `empty window -> every plan entry include:false` (Review Focus 5)
- [ ] **Step 2:** Run `node --test plugins/reviewer/tests/retro-inventory.test.cjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Stream with `readline` over `fs.createReadStream`. `git log --since=<from> --format=%H%x09%cI%x09%s --name-only -- <paths>` runs once per repository.
- [ ] **Step 4:** Test and full gate pass.
- [ ] **Step 5: Commit:** `feat(reviewer): retro inventory: window, signals, sessions, /insights state, facet plan`.

### Task 7: per-facet extracts

**Files:**
- Create: `plugins/reviewer/scripts/retro-extract.cjs`
- Test: `plugins/reviewer/tests/retro-extract.test.cjs`

**Interfaces:**
- Consumes: Task 6 readers.
- Produces: `node retro-extract.cjs --facet <id> --from <iso> --to <iso> [--root <abs>]` writes `<os.tmpdir()>/reviewer-retro-<facet>-<pid>.json` and prints `{ facet, path, items }`. Contents per facet:
  - `instructions`: each question row in the window (`header`, `question`, `options[].label`, `chosen`, `ids`, `change`), plus for each id the matching history row's `severity`, `title` and `outcome`.
  - `reviewer`: `labels`, rows with outcome `dismissed` or `accepted` (`title`, `pattern`, `note`), `settled_before`, per-run `tokens` and `tokens_by_role`.
  - `friction`: the insights `sessions` list.
  - `entry-points`: per command `{ sessions, with_friction }`, joining sessions to facets by `session_id`; `with_friction` means `friction_counts` sums above 0.
  - `last-retro`: the last retro row's suggestions, `instruction_commits` since it, and the inventory `signals` now next to the ones stored in that row.

- [ ] **Step 1:** One test per facet asserting the fields above exist, and `instructions omits history fields not listed`, which checks that `evidence` and `location` text are absent so the extract stays small.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** PASS, plus the full gate.
- [ ] **Step 5: Commit:** `feat(reviewer): retro per-facet extracts`.

### Task 8: classification criteria and the analyst agent

**Files:**
- Create: `plugins/reviewer/templates/retro-criteria.md`
- Create: `plugins/reviewer/agents/retro-analyst.md` (frontmatter `model: sonnet`, tools `Read`)
- Test: `plugins/reviewer/tests/commands.test.cjs`

**Interfaces:**
- Produces: the analyst's reply is one JSON object `{ facet, findings: [{ observation, evidence: [record ids], counted: {<name>: n}, judged: true|false, target: <enum>, target_path: string|null, suggestion }] }`.
  - `counted` holds numbers read from the extract.
  - `judged: true` marks a classification or attribution.
  - The agent body says that it never quotes session or question text longer than one sentence.

- [ ] **Step 1: Write the failing tests** (commands.test).
  - `retro files carry no tool-specific words`: `commands/retro.md`, `agents/retro-analyst.md` and `templates/retro-criteria.md` do not match `/openspec|spectra/i`.
  - `criteria defines classes A, B, C and the premise subset`: each of these strings appears in the file:
    - `A — scope or design decision`
    - `B — defect a careful author could find alone`
    - `C — process question or reviewer error`
    - `Premise`
  - `analyst output schema names every attribution target`.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: Write the criteria** in the generic words of the 2026-12-02 classification:
  - **A:** the answer depends on what the owner wants.
  - **B:** a careful author could find it with no owner input.
  - **C:** a process question, or the reviewer was wrong.
  - **Premise:** a subset of A covering which components may change, Non-goals, which change owns a shared piece, and accepted risks.
  - **Edge rule:** when a question bundles A and B findings, classify by the finding the chosen answer turned on.
  - **Attribution table:** the five rows from the status page.

  Write the agent body as the steps of reading the extract, classifying or judging, and replying in the schema.
- [ ] **Step 4:** PASS.
- [ ] **Step 5: Commit:** `feat(reviewer): retro criteria and analyst agent`.

### Task 9: retros.jsonl writer

**Files:**
- Create: `plugins/reviewer/scripts/record-retro.cjs`
- Test: `plugins/reviewer/tests/record-retro.test.cjs`

**Interfaces:**
- Consumes: analyst replies (Task 8 schema) on stdin as `{ window, facets: [ids], replies: [...], signals }`.
- Produces: appends `{ v: 1, ts, plugin_version, window, facets, signals, suggestions: [{ id: 's1'…, facet, target, target_path, summary, evidence }] }` to `<records_dir>/retros.jsonl`, and prints `{ written: true, suggestions: n, rejected: [{index, reason}] }`.
  - The `summary` is the finding's `suggestion` cut to 200 characters.
  - A finding with an unknown key or an unknown target is rejected alone.
  - With 0 accepted findings, nothing is written and the output is `written: false` (Review Focus 5).

- [ ] **Step 1: Write the failing tests.**
  - `writes one row with ids s1..sn`
  - `summary cut to 200 chars`
  - `unknown target rejected alone`
  - `extra field rejected alone`
  - `no findings -> no row`
  - `uses ensureRecordsDir (marker present)`
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** Implement. Take the version from `plugin.json`, as `record-run.cjs` does.
- [ ] **Step 4:** PASS, plus the full gate.
- [ ] **Step 5: Commit:** `feat(reviewer): retros.jsonl writer with schema and size limits`.

### Task 10: the `/reviewer:retro` command

**Files:**
- Create: `plugins/reviewer/commands/retro.md`
- Create: `plugins/reviewer/skills/retro/SKILL.md` (Codex pointer stub in the style of `skills/spec/SKILL.md`)
- Modify: `plugins/reviewer/.codex/INSTALL.md` (table row)
- Test: `plugins/reviewer/tests/commands.test.cjs`

**Interfaces:**
- Consumes: Tasks 6-9.
- Command steps:
  1. **Parse** `--days N`, `--no-record` (skip step 6, so a trial run does not move the next window's start) and `--help`/`-h` (show help and stop).
  2. **Inventory:** run `retro-inventory.cjs`. With no facet included, say there is nothing to review in the window and stop.
  3. **`/insights`:** when its state is `missing` or `stale` and `friction` or `entry-points` would be planned, ask one AskUserQuestion. Options:
     - run `/insights` first
     - continue without session facets
     - continue with the stale data

     The first option calls the Skill tool with `insights`. When that fails, it tells the user to type `/insights` and rerun retro.
  4. **Plan:** one AskUserQuestion that shows the plan (facets, reasons, window) with R5's options.
  5. **Extract and analyse:** run `retro-extract.cjs` per picked facet, then dispatch one `reviewer:retro-analyst` Task per facet in parallel, passing the extract path and `templates/retro-criteria.md`.
  6. **Record:** pipe the replies to `record-retro.cjs`.
  7. **Report:** print the suggestions ranked by evidence count, grouped by target. Each shows counted numbers and judged conclusions separately. Do not edit any file.

- [ ] **Step 1: Write the failing tests.**
  - `retro.md lists Bash, Task, AskUserQuestion, Read`
  - `retro.md help names --days and --no-record`
  - `retro.md says it never edits project files`: matches `/do not edit|never edits/i`.
  - `retro.md reminds rather than runs /insights unasked`
  - `every command has a skill stub`: existing commands plus retro.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** Write `retro.md` (about 60-90 lines, thin, in the dispatch style of the other commands) and the stub.
- [ ] **Step 4:** PASS, plus the full gate.
- [ ] **Step 5: Commit:** `feat(reviewer): /reviewer:retro command`.

### Task 11: version and changelog

**Files:**
- Modify: `plugins/reviewer/.claude-plugin/plugin.json` (version 1.25.0, add keyword `retro`)
- Modify: `.claude-plugin/marketplace.json` (1.25.0)
- Modify: `plugins/reviewer/README.md` (a `/reviewer:retro` section and a changelog entry `1.25.0 (unreleased)`)
- Modify: root `README.md` catalog line, if it lists commands

- [ ] **Step 1:** Run the full gate. Expected: PASS, and the versions match.
- [ ] **Step 2: Commit:** `chore(reviewer): 1.25.0 (unreleased): .agentic-reviewer and /reviewer:retro`.

## Part C: acceptance (manual, each step needs the user's say)

### Task 12: snapshot, install, small acceptance

- [ ] Build the `1.25.0-dev.1` snapshot from the branch, the same way earlier dev builds were made: a git archive into `~/.claude/local-plugins/shdennlin-dev`, with the version set only in the snapshot's manifests. Back up first. Install at user and project-local scope. A restart is needed.
- [ ] In a project with legacy records, run `/reviewer:init --migrate-records --dry-run`, then run it for real.
  - The moved file list must equal the legacy folder's record files.
  - `quality-report.cjs` must print the same `first_runs` count before and after.
  - Tracked files are committed in their own repository only with the user's explicit approval.
- [ ] In a project not migrated, check that `quality-report.cjs` and `history-report.cjs` still read the legacy folder.
- [ ] Run `retro-inventory.cjs` on the migrated project and check it against numbers already measured by hand:
  - 52 questions in `questions.jsonl`;
  - typed commands in the last 30 sessions (169 counted on 2026-12-03 with the user-row rule);
  - insights state `stale` (facets stop at 2026-10-03);
  - a session folder found for the project. The folder-name encoding is inferred, so this is its first real check.
- [ ] Run `/reviewer:retro --days 30 --no-record` on the migrated project and pick `instructions` only. Compare the analyst's A/B/C classes with the 2026-12-02 hand classification of 52 questions, which is kept outside the repo. Report the agreement, and the disagreements question by question. Below 80%, apply R4.
- [ ] Record what each step measured, including tokens per facet.
- [ ] Two to three weeks later, after a real spec-dual run on the migrated project:
  - check the new rows landed in `.agentic-reviewer/`;
  - run retro again;
  - confirm `last-retro` lists the earlier suggestions and the instruction commits since.

Merging, the version bump to a release and pushing are separate, each on the user's word.
