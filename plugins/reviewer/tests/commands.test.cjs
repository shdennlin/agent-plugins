// node --test plugins/reviewer/tests/commands.test.cjs — contracts the command/skill/doc files must keep
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const CMDS = fs.readdirSync(path.join(ROOT, 'commands')).filter((f) => f.endsWith('.md'))
const body = (cmd) => read(path.join('commands', cmd))

function frontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---/)
  const fm = m ? m[1] : ''
  const tools = []
  let inTools = false
  for (const line of fm.split('\n')) {
    if (/^allowed-tools:/.test(line)) { inTools = true; continue }
    if (inTools && /^\s+-\s+/.test(line)) tools.push(line.replace(/^\s+-\s+/, '').trim())
    else if (inTools && /^\S/.test(line)) inTools = false
  }
  return { allowedTools: tools }
}

// 2-space keys under a top-level section of templates/review-angles.yaml (same rule read-rules.cjs uses)
function angleKeys(section) {
  const lines = read('templates/review-angles.yaml').split('\n')
  const keys = []
  let inSection = false
  for (const line of lines) {
    if (/^[a-z]+:\s*$/.test(line)) { inSection = line.startsWith(section + ':'); continue }
    const m = inSection && line.match(/^  ([a-z-]+):\s*$/)
    if (m) keys.push(m[1])
  }
  return keys
}
const specAngleKeys = () => angleKeys('spec')

test('every command that runs node or a script lists Bash in allowed-tools', () => {
  for (const f of CMDS) {
    const text = body(f)
    const runsShell = /node "\$\{CLAUDE_PLUGIN_ROOT\}|\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\//.test(text)
    if (runsShell) assert.ok(frontmatter(text).allowedTools.includes('Bash'), `${f} runs a script but has no Bash`)
  }
})

test('spec.md default-angle sentence lists every spec angle except composition', () => {
  const keys = specAngleKeys()
  assert.ok(keys.length >= 6, 'template parse found the spec angles')
  const sentence = body('spec.md').match(/built-in angles \(([^)]*)\)/)[1]
  for (const k of keys.filter((k) => k !== 'composition')) assert.match(sentence, new RegExp(`\\b${k}\\b`), `spec.md default sentence lacks ${k}`)
})

test('spec.md explorer step has the Explore fallback spec-dual has', () => {
  assert.match(body('spec.md'), /built-in `Explore` agent/)
})

const resultAngleKeys = () => angleKeys('result')

test('no doc advertises an angle the template lacks', () => {
  const keys = new Set([...specAngleKeys(), ...resultAngleKeys()])
  const docs = [...CMDS.map((c) => 'commands/' + c), 'skills/result/SKILL.md', 'skills/spec/SKILL.md', 'README.md']
  for (const f of docs) {
    // only example lists (two or more comma-joined keys); prose like `--angles flag` or `--angles list` is not an example
    for (const m of read(f).matchAll(/--angles ([a-z-]+(?:,[a-z-]+)+)/g)) {
      for (const k of m[1].split(',')) assert.ok(keys.has(k), `${f} advertises --angles ${k}`)
    }
  }
})

test('the -c route takes the base from the Run dir line, not a second auto-detect', () => {
  assert.ok(!read('commands/result.md').includes('git rev-parse --verify develop'), 'result.md still re-derives the base')
  assert.match(read('commands/result.md'), /--manifest "<run_dir>\/manifest\.json"/, 'the -c route reads the base from the run manifest via resolve-engine')
  assert.match(read('agents/result-fix-orchestrator.md'), /Run dir: \{run_dir\} \(angles: [^)]*; base: /)
  assert.match(read('skills/result/result-reviewer.md'), /Run dir: \{run_dir\} \(angles: [^)]*; base: /)
})

// --- batch C: one source for each prompt
const SHARED = {
  batching: 'read it in slices of 10–15 files',
  neverSkip: 'Do NOT skip files as "unrelated to the spec"',
  submodule: 'belongs to that sub-repository',
  patternRule: 'smallest literal substring that identifies the construct',
}
test('the angle brief lives only in templates/result-angle-prompt.md', () => {
  const tpl = read('templates/result-angle-prompt.md')
  for (const s of Object.values(SHARED)) assert.ok(tpl.includes(s), `template lacks: ${s}`)
  for (const f of ['agents/result-fix-orchestrator.md', 'agents/result-reviewer.md', 'skills/result/result-reviewer.md'])
    for (const [k, s] of Object.entries(SHARED)) assert.ok(!read(f).includes(s), `${f} still carries the ${k} sentence`)
  for (const p of ['{angle_label}', '{angle_focus}', '{angle_key}', '{spec_summary}', '{run_dir}', '{size_class}', '{working_directory}', '{file_list}'])
    assert.ok(tpl.includes(p), `template lacks ${p}`)
})
test('orchestrators dispatch plugin agents by type and fill the template', () => {
  assert.match(read('agents/result-fix-orchestrator.md'), /subagent_type: "reviewer:result-reviewer"/)
  assert.match(read('agents/result-fix-orchestrator.md'), /subagent_type: "reviewer:result-fixer"/)
  assert.match(read('agents/spec-orchestrator.md'), /subagent_type: "reviewer:spec-fixer"/)
  assert.match(read('agents/result-fix-orchestrator.md'), /templates\/result-angle-prompt\.md/)
  assert.match(read('skills/result/result-reviewer.md'), /templates\/result-angle-prompt\.md/)
})

test('INSTALL.md states per-command Codex support', () => {
  const t = read('.codex/INSTALL.md')
  for (const row of ['| `init` |', '| `result` |', '| `spec` |', '| `spec-dual` |']) assert.ok(t.includes(row), `INSTALL lacks ${row}`)
  assert.match(t, /spec-dual.*Workflow tool/)
})

test('SKILL.md files are pointer stubs, not flag copies', () => {
  for (const n of ['init', 'result', 'spec', 'spec-dual']) {
    const t = read(`skills/${n}/SKILL.md`).replace(/^---[\s\S]*?---\n/, '')
    const lines = t.split('\n').filter((l) => l.trim())
    assert.ok(lines.length <= 15, `${n}/SKILL.md body has ${lines.length} lines`)
    assert.ok(t.includes(`commands/${n}.md`), `${n}/SKILL.md does not point at commands/${n}.md`)
    assert.ok(!/^\s*--[a-z]/m.test(t), `${n}/SKILL.md restates flags`)
  }
})

test('the spec-dual workflow carries the command name', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'workflows', 'spec-dual.workflow.js')), 'workflows/spec-dual.workflow.js missing')
  const wf = read('workflows/spec-dual.workflow.js').match(/name: '([a-z-]+)'/)[1]
  assert.notEqual(wf, 'spec-dual', 'a workflow named like the command shadows the slash command')
  assert.ok(read('commands/spec-dual.md').includes(`name: "reviewer:${wf}"`), 'command calls the workflow by its meta.name')
  for (const f of ['commands/spec-dual.md', 'skills/spec-dual/SKILL.md', 'README.md']) assert.ok(!read(f).includes('two-engine-spec-review'), `${f} still names two-engine-spec-review`)
})

// --- batch C review fixes
test('result-reviewer is an internal brief-receiver, not a self-contained reviewer', () => {
  const t = read('agents/result-reviewer.md')
  assert.match(t, /Not directly invocable/)
  for (const bad of ['log_script_path', '## Log Findings', '## Input Parameters']) assert.ok(!t.includes(bad), `result-reviewer.md still has ${bad}`)
})
test('result-fixer keeps the Write tool it had as an untyped agent', () => {
  assert.match(read('agents/result-fixer.md'), /^tools:\n(?:  - .*\n)*  - Write\n/m)
})
test('the Codex companion continues past the brief and resolves the template from the plugin root', () => {
  const t = read('skills/result/result-reviewer.md')
  assert.match(t, /do not apply[^.]*continue to Step 5d/)
  assert.ok(!t.includes('<physical>/../../templates'), 'template path must use the plugin root variable')
  assert.match(t, /Which functions\/classes were changed/)
})
test('the template keeps the spec-silent defect examples and the test-file rule', () => {
  const t = read('templates/result-angle-prompt.md')
  assert.match(t, /I\/O in a constructor/)
  assert.match(t, /do not triage them by grep/)
})
test('INSTALL.md does not overclaim spec under Codex', () => {
  assert.match(read('.codex/INSTALL.md'), /\| `spec` \| untested/)
})

// --- batch B: one engine vocabulary
test('no prompt or doc uses the legacy engine names claude-result / both', () => {
  const files = [...CMDS.map((c) => 'commands/' + c), ...fs.readdirSync(path.join(ROOT, 'agents')).map((a) => 'agents/' + a),
    'skills/result/result-reviewer.md', 'skills/init/init-reviewer.md', 'README.md', 'templates/review-engines.yaml']
  for (const f of files) {
    const t = read(f)
    assert.ok(!t.includes('claude-result'), `${f} still says claude-result`)
    assert.ok(!/engine: both|`both`|\(both\/|both\/claude\/codex/.test(t), `${f} still uses the engine value both`)
  }
  assert.match(read('commands/result.md'), /`engines`/)
})

test('spec-dual logs every round from the workflow history; spec rows name the engine', () => {
  const sd = read('commands/spec-dual.md')
  assert.match(sd, /history\[\]/); assert.match(sd, /logs each round with its `round`/); assert.match(sd, /engines/)
  assert.match(read('agents/spec-orchestrator.md'), /`source: spec`, `engine: claude`/)
})

test('spec-dual retains history (not findings) for logging; result -c maps unknown engines to other:', () => {
  const sd = read('commands/spec-dual.md')
  assert.ok(!/Retain `findings` for Step 6/.test(sd), 'spec-dual Step 5 still retains findings for Step 6')
  assert.match(sd, /Retain `history` for Step 6/)
  assert.ok(!/jq missing/.test(sd))
  assert.match(read("commands/result.md"), /other:<engine key>/)
})

// --- batch D: deterministic prep in scripts
test('rules/history paths come from read-rules --paths, not prose', () => {
  for (const f of ['commands/init.md', 'skills/init/init-reviewer.md', 'agents/init-reviewer.md', 'commands/spec-dual.md']) {
    const t = read(f)
    assert.match(t, /read-rules\.cjs" --paths/, `${f} does not call read-rules --paths`)
    assert.ok(!/openspec\/config\.yaml` (if|when) (it )?(exists|present)/.test(t), `${f} still spells out the precedence rule`)
  }
})

test('init prompts delegate the rules delta to apply-rules.cjs', () => {
  for (const f of ['skills/init/init-reviewer.md', 'agents/init-reviewer.md']) {
    const t = read(f)
    assert.match(t, /apply-rules\.cjs/, `${f} does not call apply-rules.cjs`)
    assert.ok(!/Compute Delta|exact string match\)/.test(t), `${f} still describes the delta computation`)
  }
  assert.match(read('commands/init.md'), /template_path/)
})

test('the -c route resolves the engine through resolve-engine.cjs; level words live in the YAML', () => {
  const t = read('commands/result.md')
  assert.match(t, /resolve-engine\.cjs/)
  assert.ok(!t.includes('If it is one of `low`, `medium`, `high`, `xhigh`, `max`'), 'result.md still hardcodes the level words in the parse step')
  assert.ok(!t.includes('auto-detect exactly as the agent does'), 'result.md still re-derives the base in prose')
  assert.match(read('templates/review-engines.yaml'), /^    levels: \[low, medium, high, xhigh, max\]$/m)
})

test('batch D review fixes: -c is checked up front, init passes plugin_root, no stale Step 6', () => {
  const r = read('commands/result.md')
  assert.match(r, /resolve-engine\.cjs" --token "<token>" --check/)
  assert.match(read('commands/init.md'), /plugin_root: /)
  for (const f of ['agents/init-reviewer.md', 'skills/init/init-reviewer.md']) {
    assert.ok(!read(f).includes('${CLAUDE_PLUGIN_ROOT}'), `${f} uses the env var inside an agent body; use {plugin_root}`)
    assert.ok(!/in Step 6/.test(read(f)), `${f} still points at a Step 6`)
  }
  assert.ok(!read('commands/init.md').includes('Store the full content'), 'init.md Step 2 still stores the template inline')
})

// --- batch F: spec on the structured pipeline
test('the spec angle brief is a template with the shared sentences once; spec-reviewer is a typed brief-receiver', () => {
  const t = read('templates/spec-angle-prompt.md')
  for (const ph of ['{angle_label}', '{angle_focus}', '{angle_key}', '{run_dir}', '{file_list}', '{working_directory}', '{codebase_context}', '{project_rules}']) assert.ok(t.includes(ph), `template lacks ${ph}`)
  assert.match(t, /mcp__plugin_reviewer_review__report_review/)
  assert.match(t, /§/)
  assert.ok(!t.includes('`coverage`'), 'spec brief must not ask for a coverage field')
  const a = read('agents/spec-reviewer.md')
  assert.match(a, /Not directly invocable/)
  assert.match(a, /^tools:\n(?:  - .*\n)*  - mcp__plugin_reviewer_review__\*\n/m)
  assert.match(a, /templates\/spec-angle-prompt\.md/)
})
test('spec-orchestrator runs setup, dispatches typed spec-reviewers with the template, and merges with merge-findings.cjs', () => {
  const o = read('agents/spec-orchestrator.md')
  assert.match(o, /setup-spec-review\.sh/)
  assert.match(o, /subagent_type: "reviewer:spec-reviewer"/)
  assert.match(o, /templates\/spec-angle-prompt\.md/)
  assert.match(o, /merge-findings\.cjs/)
  assert.match(o, /--no-log/)
  assert.ok(!o.includes('Deduplicate — if two issues have the same topic'), 'LLM dedup prose must be gone')
  assert.ok(!o.includes('Output EXACTLY this structure'), 'inline brief must be gone')
  assert.ok(!o.includes('log-findings.sh'))
  const c = body('spec.md')
  assert.match(c, /plugin_root/)
  assert.match(c, /log-findings\.cjs/)
  assert.ok(!c.includes('log-findings.sh'))
})
test('both fixers end with the FIXER-RESULT block; the spec fix loop runs on merged.json', () => {
  for (const f of ['agents/spec-fixer.md', 'agents/result-fixer.md']) {
    const t = read(f)
    assert.match(t, /FIXER-RESULT/, f); assert.match(t, /APPLIED: <n>/, f); assert.match(t, /SKIPPED: <n>/, f)
    assert.match(t, /@ <location>/, f)
  }
  const o = read('agents/spec-orchestrator.md')
  assert.match(o, /merged\.verdict/); assert.match(o, /merged\.complete/)
  assert.match(o, /--parse-fixer/)
  assert.match(o, /`locations`/)
  assert.ok(!o.includes('For each issue in the merged report, decide'), 'triage reads merged.issues')
  assert.match(read('agents/result-fix-orchestrator.md'), /--parse-fixer/)
})
test('spec-dual folds each round through fold-findings.cjs before logging with log-findings.cjs', () => {
  const sd = read('commands/spec-dual.md')
  assert.match(sd, /fold-findings\.cjs/); assert.match(sd, /log-findings\.cjs/); assert.ok(!sd.includes('log-findings.sh'))
})
test('spec-dual Step 5 records each human answer as fix|accept|defer keyed by the needsHuman id; Step 6 hands everything to one script that settles, folds, logs and records', () => {
  const sd = read('commands/spec-dual.md')
  const s5 = sd.slice(sd.indexOf('### Step 5'), sd.indexOf('### Step 6'))
  const s6 = sd.slice(sd.indexOf('### Step 6'))
  assert.match(s5, /answers/); assert.match(s5, /`fix`, `accept`, `defer` or `dismiss`/); assert.match(s5, /Retain `history`, `answers` and `questions` for Step 6/)
  assert.match(s5, /gate:/, 'a gate-regression entry can be answered too; it matches no row and is only reported')
  const blocks = [...s6.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1])
  assert.equal(blocks.length, 1, 'one Bash call: the Bash tool keeps no shell variable between calls')
  assert.match(blocks[0], /finish-spec-dual\.cjs/)
  assert.ok(!/\$APPLIED|\$RUN_ID|mktemp/.test(s6), 'nothing in Step 6 depends on a shell variable set by another call')
  const order = ['apply-answers.cjs', 'fold-findings.cjs', 'log-findings.cjs', 'record-run.cjs'].map((x) => s6.indexOf(x))
  assert.ok(order.every((i) => i !== -1) && order.every((x, i) => i === 0 || order[i - 1] < x), 'Step 6 says it runs apply-answers, then fold-findings, then log-findings, then record-run')
  assert.match(s6, /`accepted`/); assert.match(s6, /wf_/)
  assert.ok(!/`open`: not sent to that round's fixer\) — pass it through unchanged/.test(s6), 'the old "pass the outcome through unchanged" instruction is gone: the answer settles it')
})
test('spec-dual Step 5 has the assistant mark its recommendation, record decided_by on every answer, a stance for a human, and a note when the human overrides', () => {
  const sd = read('commands/spec-dual.md')
  const s5 = sd.slice(sd.indexOf('### Step 5'), sd.indexOf('### Step 6'))
  const s6 = sd.slice(sd.indexOf('### Step 6'))
  assert.match(s5, /end its label with `\(Recommended\)`, spelled exactly/, 'the recommended option is labelled the way the stance is later read')
  assert.match(s5, /"decided_by": <human \| assistant>/, 'the answer format names the two deciders')
  assert.match(s5, /^- `human`: /m); assert.match(s5, /^- `assistant`: /m)
  assert.match(s5, /every answer[^.]*`decided_by`|`decided_by`[^.]*every answer|`decided_by`[^.]*required/i, 'it is required on every answer')
  assert.match(s5, /`stance`/)
  for (const w of ['agreed', 'deferred', 'overrode']) assert.match(s5, new RegExp('`' + w + '`'), `${w} is explained`)
  assert.ok(!/followed_recommendation/.test(sd), 'the old yes/no field is gone from the instructions')
  assert.match(s5, /`agreed` when they picked the option you labelled `\(Recommended\)`/, 'agreed means the user picked the recommended option, nothing softer')
  assert.match(s5, /An `overrode` needs a `note`/, 'overriding the recommendation needs a note')
  assert.match(s5, /never invent a reason|not invent a reason/i, 'an override without a stated reason records the choice, not a made-up reason')
  assert.match(s5, /record an `accept` as `human`, and ask the user instead of accepting for them/, 'accepting a real issue is the user\'s call, so it is never recorded as the assistant\'s')
  assert.match(s5, /The script rejects an `accept` recorded as `assistant`/, 'and the text says the script enforces it')
  assert.ok(!/The script does not check this/.test(s5), 'the old disclaimer is gone')
  assert.ok(!/assistant-applied|owner:/.test(sd), 'the owner:/assistant-applied: note prefixes are replaced by decided_by')
  assert.match(s6, /decided_by/, 'Step 6 names the field in what it tells the user about answers that were not applied')
  assert.ok(!/apply none of the answers|none are applied|none of the answers/.test(sd), 'a malformed answer no longer discards the others, and the text must not say it does')
  assert.match(s5, /rejected on its own/, 'Step 5 says a malformed answer costs that answer only')
  assert.match(s6, /`rejected`/, 'Step 6 reads the rejected list from the output')
  assert.match(s6, /its row stays `escalated`/, 'and says what happens to the row of a rejected answer')
  assert.match(s6, /twice|not re-run|do not re-run/i, 'and says not to re-run Step 6 to repair it')
})
test('spec-dual Step 5 says how to keep the options even-handed, concretely, because "similar length" was not followed (recommended 128 characters on average against 65)', () => {
  const sd = read('commands/spec-dual.md')
  const s5 = sd.slice(sd.indexOf('### Step 5'), sd.indexOf('### Step 6'))
  assert.match(s5, /the same number of sentences/, 'a countable rule instead of "similar length"')
  assert.match(s5, /say what it costs, the recommended one too/, 'every option, the recommended one included, states its cost')
  assert.match(s5, /reason you recommend it[^.]*last sentence/i, 'the case for the recommendation is one sentence, not extra sentences')
  assert.match(s5, /a longer or more favourable description is a nudge, not information/)
  assert.ok(!/describe the options at similar length/.test(s5), 'the vague wording is gone')
})
test('spec-dual Step 5 adds one fixed "I can\'t judge this" option to every question that carries a recommendation, so deferring is told apart from agreeing', () => {
  const sd = read('commands/spec-dual.md')
  const s5 = sd.slice(sd.indexOf('### Step 5'), sd.indexOf('### Step 6'))
  assert.match(s5, /add one fixed option as the last option: `I can't judge this, go with your recommendation`/, 'the instruction, with the label in English')
  assert.match(s5, /我判斷不了,照你的推薦/, 'and in the user\'s language, spelled exactly')
  assert.match(s5, /as the last option/, 'it is always the last option')
  assert.match(s5, /no `\(Recommended\)` label/, 'and is never marked recommended')
  assert.match(s5, /at most four options/, 'the option limit is respected: a recommendation, this one, and at most two others')
  assert.match(s5, /mark none[^.]*(do not add|leave out|no such option)|no recommendation[^.]*(do not add|leave out|no such option)/i, 'a question with no recommendation does not get it')
  assert.match(s5, /`deferred`[^.]*(could not judge|cannot judge)/, 'picking it records deferred, meaning the user could not judge')
  assert.match(s5, /says nothing about whether you were right/, 'and the text says why it is not evidence for the recommendation')
})
test('the answer examples in spec-dual Step 5 obey the rules the script enforces', () => {
  const { decisionProblems } = require('../mcp/schema.cjs')
  const sd = read('commands/spec-dual.md')
  const s5 = sd.slice(sd.indexOf('### Step 5'), sd.indexOf('### Step 6'))
  const blocks = [...s5.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1])
  assert.ok(blocks.length >= 1, 'Step 5 shows an example of the answers it records')
  const answers = blocks.flatMap((b) => JSON.parse(b)).filter((x) => 'answer' in x)
  assert.ok(answers.length >= 4 && answers.some((a) => a.decided_by === 'assistant') && ['agreed', 'deferred', 'overrode'].every((s) => answers.some((a) => a.stance === s)), 'the example covers every stance and an assistant decision')
  for (const a of answers) assert.deepEqual(decisionProblems(a, { requireDecider: true }), [], JSON.stringify(a))
})
test('spec-dual Step 5 offers "this is not a real issue" on every question about a finding, pins its label, makes it the user\'s call, and counts the options again', () => {
  const sd = read('commands/spec-dual.md')
  const s5 = sd.slice(sd.indexOf('### Step 5'), sd.indexOf('### Step 6'))
  assert.match(s5, /on every question about a finding[^.]*add one fixed option: `This isn't a real issue`/i, 'the instruction and the English label')
  assert.match(s5, /exactly `這不是真的問題`/, 'and the label in the user\'s language, spelled exactly')
  assert.match(s5, /offered every time, not only when you doubt the finding/, 'always present, or the rate is biased towards what the assistant already doubted')
  assert.match(s5, /does not apply to a gate regression/, 'a gate regression is not a finding')
  assert.match(s5, /may mark it `\(Recommended\)`/, 'it can be the recommendation')
  assert.match(s5, /applies to every id the question covers/, 'a grouped question dismisses them all')
  assert.match(s5, /keep at most one other alternative/, 'the option cap is counted again: the recommendation, this option and the "can\'t judge" option leave one alternative')
  assert.ok(!/keep at most two others/.test(s5), 'the old count is gone')
  assert.match(s5, /A `dismiss` is the same: the script rejects one recorded as `assistant`/, 'a dismissal is human-only like an accept')
  assert.match(sd.slice(sd.indexOf('### Step 6')), /`dismiss` becomes `dismissed`/, 'Step 6 says what a dismiss does')
})
test('spec-dual Step 5 tells the assistant to record every question as asked, with its id, the label picked and the finding ids it covered', () => {
  const sd = read('commands/spec-dual.md')
  const s5 = sd.slice(sd.indexOf('### Step 5'), sd.indexOf('### Step 6'))
  assert.match(s5, /Record every question you ask/, 'the instruction')
  assert.match(s5, /give each question an id[^.]*unique in this run/i, 'each question has an id')
  assert.match(s5, /`question` and every option[^.]*copied verbatim|copied verbatim[^.]*what you sent/i, 'the text and options are copied as shown, not summarised')
  assert.match(s5, /`chosen`[^.]*label[^.]*copied exactly/i, 'chosen is the label exactly as returned')
  assert.match(s5, /own words[^.]*`typed: true`/, 'free text is marked typed')
  assert.match(s5, /`ids`[^.]*every `needsHuman` id/, 'ids lists every finding the question covered')
  assert.match(s5, /asking again[^.]*new question[^.]*new id/i, 'a repeated question is a new row, not an overwrite')
  assert.match(s5, /never changes an answer/, 'a question is only a record')
})
test('the questions example in spec-dual Step 5 is accepted by apply-answers, covers every human answer of the answers example, and its choices agree with the stances', () => {
  const { apply } = require('../scripts/apply-answers.cjs')
  const sd = read('commands/spec-dual.md')
  const s5 = sd.slice(sd.indexOf('### Step 5'), sd.indexOf('### Step 6'))
  const blocks = [...s5.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1])).flat()
  const answers = blocks.filter((x) => 'answer' in x), questions = blocks.filter((x) => 'question' in x)
  assert.ok(questions.length >= 4, 'the example shows several questions')
  const { questionChecks } = require('../scripts/check-questions.cjs')
  for (const q of questions) assert.deepEqual(questionChecks(q), [], `example question ${q.id} passes check-questions`)
  const findings = answers.filter((a) => !a.id.startsWith('gate:')).map((a) => ({ title: a.id, location: 'design.md §1', severity: 'HIGH', category: 'design', engine: 'claude', engines: ['claude'], outcome: 'escalated', root: a.id }))
  const r = apply({ history: [{ round: 1, findings }], answers, questions })
  assert.deepEqual(r.rejected, []); assert.deepEqual(r.rejected_questions, [])
  assert.equal(r.questions.length, questions.length)
  assert.ok(!r.warnings.some((w) => /no question records it|which no answer settled/.test(w)), JSON.stringify(r.warnings))
  const FIXED = /^(我判斷不了|I can't judge this)/
  const DISMISS = /^(這不是真的問題|This isn't a real issue)/
  for (const q of questions) {
    const aboutFinding = q.ids.some((id) => !id.startsWith('gate:'))
    assert.ok(q.options.length <= 4, `${q.id} has more than four options`)
    if (aboutFinding) {
      const at = q.options.findIndex((o) => DISMISS.test(o.label))
      assert.ok(at !== -1, `${q.id} is about a finding and must offer the dismiss option`)
      const fixedAt = q.options.findIndex((o) => /^(我判斷不了|I can't judge this)/.test(o.label))
      if (fixedAt !== -1) assert.equal(fixedAt, q.options.length - 1, `${q.id}: "can't judge" is last`), assert.ok(at === fixedAt - 1 || at === 0, `${q.id}: dismiss sits just before "can't judge", or first when recommended`)
    } else assert.ok(!q.options.some((o) => DISMISS.test(o.label)), `${q.id} is a gate question and gets no dismiss option`)
  }
  assert.ok(answers.some((a) => a.answer === 'dismiss' && a.decided_by === 'human' && a.stance === 'overrode' && a.note), 'the answers example shows a dismissal that overrides the recommendation, with its note')
  for (const q of questions) {
    const recommended = q.options.some((o) => /\(Recommended\)$/.test(o.label))
    for (const id of q.ids) {
      const a = answers.find((x) => x.id === id)
      if (!recommended) { assert.equal(a.stance, undefined, `${q.id} marked no recommendation, so ${id} carries no stance`); continue }
      const picked = q.typed ? 'overrode' : /\(Recommended\)$/.test(q.chosen) ? 'agreed' : FIXED.test(q.chosen) ? 'deferred' : 'overrode'
      assert.equal(a.stance, picked, `${q.id} chose ${JSON.stringify(q.chosen)} but ${id} says ${a.stance}`)
    }
  }
})
test('spec-dual Step 6 says the run record names the plugin version and the starting HEAD, and what HEAD does and does not mean', () => {
  const s6 = read('commands/spec-dual.md').slice(read('commands/spec-dual.md').indexOf('### Step 6'))
  assert.match(s6, /`plugin_version`/); assert.match(s6, /`head` commit the run started from/)
  assert.match(s6, /marks the starting state, not the reviewed text/)
})
test('spec-dual Step 5 asks for the questions in the order asked and for the call number of each, and the example numbers its calls in order; Step 6 names seq and call', () => {
  const sd = read('commands/spec-dual.md')
  const s5 = sd.slice(sd.indexOf('### Step 5'), sd.indexOf('### Step 6'))
  assert.match(s5, /list the questions in the order you asked them/i, 'seq is read off the order')
  assert.match(s5, /`call` is the number of the AskUserQuestion call[^.]*1 for the first/, 'the assistant numbers the calls')
  assert.match(s5, /without it only a warning is raised/i, 'a missing call is a warning, not a rejection')
  const qs = [...s5.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1])).flat().filter((x) => 'question' in x)
  assert.ok(qs.every((q) => Number.isInteger(q.call) && q.call >= 1), 'every example question names its call')
  assert.ok(qs.every((q, i) => i === 0 ? q.call === 1 : q.call === qs[i - 1].call || q.call === qs[i - 1].call + 1), 'calls are numbered 1, 2, ... in the order asked')
  assert.ok(new Set(qs.map((q) => q.call)).size >= 2, 'the example shows more than one call')
  const s6 = sd.slice(sd.indexOf('### Step 6'))
  assert.match(s6, /`seq`/); assert.match(s6, /`call`/)
})
test('spec-dual Step 6 says the history rows keep the finding ids as roots (a list) for joining to the questions, and no longer says root is dropped', () => {
  const sd = read('commands/spec-dual.md')
  const s6 = sd.slice(sd.indexOf('### Step 6'))
  assert.ok(!/`root` is workflow data and is dropped when logging/.test(sd), 'the old sentence is gone')
  assert.match(s6, /`root` becomes `roots`/, 'the row keeps the finding id under a new name')
  assert.match(s6, /a folded row lists every member's root/, 'a folded row stands for all of its members')
  assert.match(s6, /`ids`[^.]*join[^.]*`run_id`[^.]*`roots`|join[^.]*`run_id`[^.]*`roots`/, 'how a question is joined to its rows')
})
test('the answer shape line of spec-dual Step 5 lists every answer kind, dismiss included', () => {
  const s5 = read('commands/spec-dual.md').slice(read('commands/spec-dual.md').indexOf('### Step 5'), read('commands/spec-dual.md').indexOf('### Step 6'))
  assert.match(s5, /"answer": <fix \| accept \| defer \| dismiss>/)
})
test('spec-dual Step 6 says an escalated row keeps the fixer\'s disposition, also after the user decides, and when a folded row keeps it', () => {
  const sd = read('commands/spec-dual.md')
  const s6 = sd.slice(sd.indexOf('### Step 6'))
  assert.match(s6, /`disposition`[^.]*stamped by the Workflow/, 'the Workflow stamps it; the assistant does not write it')
  for (const d of ['out-of-scope', 'contradicts-spec', 'new-mechanism', 'bogus', 'already-escalated', 'gate-regression', 'stale']) assert.ok(s6.includes('`' + d + '`'), `${d} is named`)
  assert.match(s6, /kept after the user (decides|settles)/, 'it survives the answer, so bogus-then-dismissed can be counted')
  assert.match(s6, /a folded row keeps it only when its members agree/, 'the conflict rule')
})
test('spec-dual Step 5 says the script checks the stance against the pick, how each pick reads, and what to do for the edge cases', () => {
  const sd = read('commands/spec-dual.md')
  const s5 = sd.slice(sd.indexOf('### Step 5'), sd.indexOf('### Step 6'))
  assert.match(s5, /The script checks `stance` against the `chosen` of the question that covers the answer's id/, 'the check and what it reads')
  assert.match(s5, /ends in `\(Recommended\)` must be `agreed`, `I can't judge this[^.]*must be `deferred`[^.]*`typed: true`, must be `overrode`/s, 'the three readings, in the order of the check')
  assert.match(s5, /an answer that says otherwise is rejected/, 'a contradiction is rejected, as that answer only')
  assert.match(s5, /derive `stance` from `chosen`, never from `answer`/, 'answer and stance are independent: the not-recommended option is overrode even when the answer is fix')
  assert.match(s5, /marked no recommendation[^.]*leave `stance` out[^.]*is rejected/i, 'no recommendation, no stance')
  assert.match(s5, /no `stance` under a question that marked a recommendation[^.]*only a warning/i, 'a missing stance is a warning')
  assert.match(s5, /spelled exactly as one of these two[^.]*the script recognises it by its text/i, 'the fixed option has two recognised spellings')
  assert.ok(!/in the user's language; for a Chinese-speaking user, exactly `我判斷不了/.test(s5), 'the old "any language" wording is gone')
  const s6 = sd.slice(sd.indexOf('### Step 6'))
  assert.match(s6, /a `stance` that does not match the question's `chosen`/, 'Step 6 lists it among the reasons an answer is rejected')
})
test('spec-dual Step 4 says to settle one run or several before dispatching, and never to start a run and stop it', () => {
  const sd = read('commands/spec-dual.md')
  const s4 = sd.slice(sd.indexOf('### Step 4'), sd.indexOf('### Step 5'))
  assert.match(s4, /Decide before you dispatch/, 'the decision comes before the call')
  assert.match(s4, /never start a run and then stop it/i, 'a stopped run still costs its tokens')
  assert.doesNotMatch(s4, /record(s|ed)? (it )?under one change/, 'a run over several changes is no longer filed under one change')
  assert.match(s4, /files each finding under the change it names/, 'Step 6 splits a several-change run by change')
  const s6 = sd.slice(sd.indexOf('### Step 6'))
  assert.match(s6, /one `--change` per path/, 'Step 6 passes every path')
  assert.match(s6, /`run_changes`/, 'the run rows say which changes shared the run')
})
test('spec-dual Step 6 says the run record splits the tokens by role and keeps the run status, and that a killed run is not in it', () => {
  const sd = read('commands/spec-dual.md')
  const s6 = sd.slice(sd.indexOf('### Step 6'))
  assert.match(s6, /`tokens_by_role`[^.]*`claude`[^.]*`codex`[^.]*`fixer`[^.]*`other`/, 'the roles')
  assert.match(s6, /run's `status`/, 'the status')
  assert.match(s6, /a killed run never reaches Step 6, so it is not in `runs\.jsonl`/i, 'the blind spot, said plainly')
})
test('spec-dual Step 6 names questions in its payload, the questions.jsonl step and the output fields to report', () => {
  const sd = read('commands/spec-dual.md')
  const s6 = sd.slice(sd.indexOf('### Step 6'))
  assert.match(s6, /"questions": <the questions from Step 5>/, 'the payload carries the questions')
  assert.match(s6, /`questions\.jsonl`/, 'the fifth step names the file')
  assert.match(s6, /`questions_logged`/); assert.match(s6, /`rejected_questions`/); assert.match(s6, /`questionsError`/)
  assert.match(s6, /rejected question[^.]*record[^.]*(lost|not recorded)[^.]*do not re-run Step 6/i, 'a rejected question is told to the user, and Step 6 is not re-run')
})
test('replaying the Step 6 command, alone in a fresh shell, logs the answered finding as accepted under one run id and records the run with its runtime cost', () => {
  const { spawnSync } = require('child_process')
  const os = require('os')
  const sd = read('commands/spec-dual.md')
  const blocks = [...sd.slice(sd.indexOf('### Step 6')).matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1])
  assert.equal(blocks.length, 1)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-replay-'))
  spawnSync('git', ['init', '-q'], { cwd: dir })
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-replay-proj-'))
  fs.mkdirSync(path.join(projects, '-proj', 'session-1', 'workflows'), { recursive: true })
  fs.writeFileSync(path.join(projects, '-proj', 'session-1', 'workflows', 'wf_replay-1.json'), JSON.stringify({ runId: 'wf_replay-1', totalTokens: 4242, durationMs: 60000, agentCount: 13, defaultModel: 'm' }))
  const F = (title, root, outcome, extra = {}) => ({ title, location: 'design.md §3', severity: 'HIGH', category: 'design', engine: 'claude', engines: ['claude'], outcome, root, ...extra })
  const answers = [{ id: 'R1-1', answer: 'accept', decided_by: 'human', stance: 'agreed', note: 'owned by platform' }, { id: 'gate:validate: invalid frontmatter', answer: 'defer', decided_by: 'human' }]
  const payload = JSON.stringify({
    history: [
      { round: 1, findings: [F('No rollback owner named', 'R1-1', 'escalated'), F('Typo in heading', 'R1-2', 'fixed', { location: 'proposal.md §1' })] },
      { round: 2, findings: [F('Rollback owner undefined in tasks', 'R1-1', 'escalated', { location: 'tasks.md §2' })], degraded: true, enginesDown: ['codex'] },
    ],
    answers,
    result: { ready: false, enginesClean: true, reason: '2 blockers need human judgement', rounds: 2, fixRounds: 1, needsHuman: 2 },
  })
  const holes = blocks[0].match(/<[^<>\n]+>/g).filter((h) => !/^<<'/.test(h))
  assert.ok(holes.some((h) => /history, answers and result/.test(h)), 'the block says where the one JSON object goes')
  const b = blocks[0].replace(/<change>/g, 'openspec/changes/x').replace(/<the Workflow's runId[^>\n]*>/, 'wf_replay-1').replace(/<history, answers and result[^>\n]*>/, payload)
  const r = spawnSync('bash', ['-c', `set -u\nexport CLAUDE_PLUGIN_ROOT='${ROOT}'\n${b}\n`], { cwd: dir, encoding: 'utf8', env: { ...process.env, RV_PROJECTS_DIR: projects } })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const o = JSON.parse(r.stdout.trim().split('\n').pop())
  assert.equal(o.run_id, 'wf_replay-1'); assert.equal(o.settled, 2); assert.deepEqual(o.unmatched, ['gate:validate: invalid frontmatter']); assert.equal(o.recorded, true)
  const read1 = (f) => fs.readFileSync(path.join(dir, '.agentic-reviewer', f), 'utf8').trim().split('\n').map((x) => JSON.parse(x))
  const written = read1('history.jsonl')
  const owner = written.find((x) => /No rollback owner/.test(x.title))
  assert.equal(owner.outcome, 'accepted'); assert.equal(owner.note, 'owned by platform')
  assert.equal(owner.decided_by, 'human'); assert.equal(owner.stance, 'agreed')
  assert.ok(!('decided_by' in written.find((x) => /Typo/.test(x.title))), 'a row the workflow settled on its own records no decision')
  assert.equal(written.find((x) => /Typo/.test(x.title)).outcome, 'fixed')
  assert.ok(written.every((x) => x.run_id === 'wf_replay-1'), 'every history row carries the run id')
  const [run] = read1('runs.jsonl')
  assert.equal(run.run_id, 'wf_replay-1'); assert.equal(run.tokens, 4242); assert.equal(run.agents, 13)
  assert.deepEqual(run.answers, { fix: 0, accept: 1, defer: 1, dismiss: 0 }); assert.deepEqual(run.engines_down, ['codex'])
})
test('history v3: orchestrators write outcomes.json from the fixer result and log with --outcomes; -c route and spec-dual carry outcome', () => {
  for (const f of ['agents/spec-orchestrator.md', 'agents/result-fix-orchestrator.md']) {
    const t = read(f); assert.match(t, /outcomes\.json/, f); assert.match(t, /--outcomes/, f); assert.match(t, /escalated/, f)
  }
  assert.match(body('result.md'), /`outcome`/)
  const sd = body('spec-dual.md'); assert.match(sd, /`outcome`/); assert.ok(!sd.includes('--outcome '), 'spec-dual rows carry their own outcome from the workflow'); assert.match(sd, /escalated/)
  assert.match(read('README.md'), /schema v3/)
})
test('1.21.0: the log-findings.sh wrapper is gone and no prompt or doc names it', () => {
  assert.ok(!fs.existsSync(path.join(ROOT, 'scripts', 'log-findings.sh')), 'wrapper still on disk')
  const files = ['commands', 'agents', 'skills', 'templates'].flatMap((d) => fs.readdirSync(path.join(ROOT, d), { recursive: true }).map((f) => path.join(d, String(f)))).filter((f) => f.endsWith('.md') || f.endsWith('.yaml'))
  for (const f of [...files, 'README.md', '.codex/INSTALL.md']) assert.ok(!read(f).includes('log-findings.sh'), `${f} still names log-findings.sh`)
})
test('fix loops log every round with that round\'s outcomes, so fixed and escalated reach history', () => {
  for (const f of ['agents/spec-orchestrator.md', 'agents/result-fix-orchestrator.md']) {
    const t = read(f)
    const log = t.slice(t.indexOf('## Log Findings'))
    assert.match(log, /every round/i, f)
    assert.ok(!/Only the FINAL round is logged/.test(log), `${f} still logs only the final round`)
    assert.match(log, /--outcomes/, f)
  }
})

// --- batch G: verify stage
test('the verifier brief is a template and reviewer:verifier is a typed brief-receiver that never edits', () => {
  const t = read('templates/verify-prompt.md')
  for (const ph of ['{run_dir}', '{batch}', '{working_directory}', '{mode}', '{issues_json}']) assert.ok(t.includes(ph), `template lacks ${ph}`)
  assert.match(t, /mcp__plugin_reviewer_review__verify_review/)
  for (const st of ['confirmed', 'refuted', 'unverified']) assert.match(t, new RegExp(`\\b${st}\\b`))
  assert.match(t, /verify\/\{batch\}\.json/)
  const a = read('agents/verifier.md')
  assert.match(a, /Not directly invocable/)
  assert.match(a, /^tools:\n(?:  - .*\n)*  - mcp__plugin_reviewer_review__\*\n/m)
  assert.ok(!/^  - Edit\n/m.test(a) && !/^  - Write\n/m.test(a), 'verifier has no editing tool')
  assert.match(a, /templates\/verify-prompt\.md/)
})
test('both orchestrators verify after the merge: Step 3b, typed verifiers in batches, --apply-verify, refuted section; the -c route applies verification too', () => {
  for (const f of ['agents/result-fix-orchestrator.md', 'agents/spec-orchestrator.md']) {
    const o = read(f)
    assert.match(o, /### Step 3b: Verify/, f)
    assert.match(o, /subagent_type: "reviewer:verifier"/, f)
    assert.match(o, /templates\/verify-prompt\.md/, f)
    assert.match(o, /--apply-verify/, f)
    assert.match(o, /Refuted by verification/, f)
    assert.match(o, /8/, f)
    const log = o.slice(o.indexOf('## Log Findings'))
    assert.match(log, /--apply-verify/, `${f} logging re-run must apply verification so refuted rows log dismissed`)
  }
  assert.match(body('result.md'), /--apply-verify/)
  const r = read('README.md'); for (const st of ['confirmed', 'refuted', 'unverified']) assert.match(r, new RegExp(`\`${st}\``))
})
test('rule violations name the rule by its id, never by folding on the rule text, in every brief', () => {
  for (const f of ['templates/spec-angle-prompt.md', 'templates/result-angle-prompt.md', 'workflows/spec-dual.workflow.js']) {
    assert.doesNotMatch(read(f), /first eight words/, f)
    assert.match(read(f), /two places that break one rule are two (issues|findings)/, f)
  }
  for (const f of ['templates/spec-angle-prompt.md', 'templates/result-angle-prompt.md']) assert.match(read(f), /\*\*rule\*\* \(optional\)/, f)
  assert.match(read('agents/spec-orchestrator.md'), /`- \[<id>\] <rule>`/)
})
test('init --from-history reads dismissed rows as refuted findings and escalated rows as open decisions', () => {
  assert.match(body('init.md'), /dismissed/); assert.match(body('init.md'), /escalated/)
  assert.match(read('README.md'), /settle-findings\.cjs/)
})
test('spec-dual findings name ONE file in a parseable location and carry a pattern', () => {
  const w = read('workflows/spec-dual.workflow.js')
  assert.match(w, /ONE file/)
  assert.match(w, /location:\s*\{ type: 'string', pattern: /)
  assert.match(body('spec-dual.md'), /structured locations/)
})

test('init --from-history reads the history through history-report.cjs, never the whole file, keeps the settled and escalated rules, and says what the report could not group', () => {
  const init = read('commands/init.md')
  const s2b = init.slice(init.indexOf('### Step 2b'), init.indexOf('### Step 2c'))
  assert.match(s2b, /history-report\.cjs/, 'the report script is the way in')
  assert.match(s2b, /do not read `history\.jsonl` itself/i, 'and the file is not read whole')
  assert.ok(!/read the file at its `history_path`/.test(s2b), 'the old instruction is gone')
  assert.match(s2b, /`dismissed` or `accepted`/, 'settled rows still never become rules')
  assert.match(s2b, /`escalated`[^.]*separately|separately[^.]*`escalated`/i, 'escalated rows are still listed on their own')
  assert.match(s2b, /`rows\.incident`/, 'the rows the report could not group are named to the user')
  assert.match(s2b, /`dropped`/, 'and so is what the cap left out')
  assert.match(s2b, /\b2 or more distinct `change` values|`changes` of 2 or more/, 'the 2-change filter stays')
  const s6 = s2b.slice(s2b.indexOf('6. **Retire**'))
  assert.ok(!/from the same `--paths` call/.test(s6), 'step 6 does not point at a call step 1 no longer makes')
  assert.match(s6, /read-rules\.cjs" --paths/, 'step 6 gets rules_target by running --paths itself')
  assert.match(s6, /not seen in the report/i, 'retirement reasons only claim what the report shows')
  assert.match(s6, /`rows\.incident`|`dropped`/, 'and say the report covers only part of the history')
})
test('the Codex init skill points at init.md for from-history, so the report rule lives in one place', () => {
  const sk = read('skills/init/init-reviewer.md') + read('skills/init/SKILL.md')
  assert.ok(!/history-report/.test(sk), 'no second copy of the rule')
  assert.match(sk, /commands\/init\.md/)
})

test('spec-dual Step 6 says what to do with `checkpoint`: tell the user before proposing another run, ask, and never refuse', () => {
  const s6 = read('commands/spec-dual.md')
  const s6b = s6.slice(s6.indexOf('### Step 6'))
  assert.match(s6b, /`checkpoint`/, 'the output field is named')
  assert.match(s6b, /`checkpoint\.prompt`[^.]*true/, 'it says when it matters')
  assert.match(s6b, /`checkpoint\.message`/, 'and what to relay')
  assert.match(s6b, /never (refuse|stop|block)/i, 'a prompt, not a block')
  assert.match(s6b, /third run/i, 'and which run it is about')
})
test('spec-dual records the launch before the Workflow runs and hands its id to Step 6', () => {
  const sd = body('spec-dual.md')
  const s3d = sd.slice(sd.indexOf('### Step 3d'), sd.indexOf('### Step 4'))
  assert.ok(s3d.length > 20, 'Step 3d sits between Step 3c and Step 4')
  assert.match(s3d, /start-run\.cjs/)
  assert.match(s3d, /--change/); assert.match(s3d, /--angles/)
  assert.match(s3d, /launch_id/)
  assert.match(s3d, /killed/i)
  const s6 = sd.slice(sd.indexOf('### Step 6'))
  assert.match(s6, /finish-spec-dual\.cjs" --change "<change>" --run-id "[^"]*" --launch-id "/)
})
test('spec-dual Step 6 names the ruler fields and the round-1 summary the run row now carries', () => {
  const s6 = body('spec-dual.md').slice(body('spec-dual.md').indexOf('### Step 6'))
  for (const f of ['`launch_id`', '`angles`', '`rule_ids`', '`start_bytes`', '`rounds_detail`', '`round1`']) assert.ok(s6.includes(f), f)
  assert.match(s6, /written even when round 1 found nothing/)
})
test('Step 6 says history keeps only what is new or changed, and init reads superseded rows as already counted', () => {
  const s6 = body('spec-dual.md').slice(body('spec-dual.md').indexOf('### Step 6'))
  assert.match(s6, /only what is new or changed/)
  assert.match(s6, /`unchanged`/)
  assert.match(body('init.md'), /`rows\.superseded`/)
})
test('Step 5 runs check-questions before asking and does not ask until it passes; Step 6 says a kept question records its checks', () => {
  const sd = body('spec-dual.md')
  const s5 = sd.slice(sd.indexOf('### Step 5'), sd.indexOf('### Step 6'))
  assert.match(s5, /check-questions\.cjs/)
  assert.match(s5, /do not ask until it (exits 0|passes)/i)
  for (const c of ['sentences', 'dismiss-option', 'cant-judge-option', 'too-many-ids']) assert.ok(s5.includes('`' + c + '`'), c)
  assert.match(s5, /more than 3 findings/)
  const s6 = sd.slice(sd.indexOf('### Step 6'))
  assert.match(s6, /`checks`/)
})
test('Step 6 asks the label sample with four fixed options and no recommendation, and records the labels apart from history', () => {
  const s6 = body('spec-dual.md').slice(body('spec-dual.md').indexOf('### Step 6'))
  assert.match(s6, /`label_sample`/)
  assert.match(s6, /record-labels\.cjs/)
  for (const v of ['`real`', '`minor`', '`not-a-problem`', '`cant-tell`']) assert.ok(s6.includes(v), v)
  assert.match(s6, /no `\(Recommended\)`/)
  assert.match(s6, /`labels\.jsonl`/)
})
test('Step 6 says the run row lists the tasks whose verification the run changed, recorded for a person to judge', () => {
  const s6 = body('spec-dual.md').slice(body('spec-dual.md').indexOf('### Step 6'))
  assert.match(s6, /`verification_changes`/)
  assert.match(s6, /never judged/)
})
test('init --from-history reports rules that keep being violated instead of redrafting them, and parks new drafts as pending candidates until a paired probe', () => {
  const init = read('commands/init.md')
  const s2b = init.slice(init.indexOf('### Step 2b'), init.indexOf('### Step 2c'))
  assert.match(s2b, /Rules still violated/)
  assert.match(s2b, /`rule_id`/)
  assert.match(s2b, /rule-candidates\.cjs" --add/)
  assert.match(s2b, /`pending`/)
  assert.match(s2b, /paired probe/)
  assert.match(s2b, /--status adopted/)
  assert.doesNotMatch(s2b, /Only user-selected rules\s+proceed\./, 'a confirmed draft no longer goes straight to the rules file')
})
test('the judging guards borrowed from Harness² are in the paired-probe checker and the init drafting step, with their source', () => {
  const guards = [/Length and polish are not merits in themselves/, /Agreement is support, not independent proof/, /seen once is noise/, /Judge the downside as heavily as the upside/]
  const checker = read('templates/rule-probe-checker.md')
  for (const g of guards) assert.match(checker, g)
  assert.match(checker, /Harness²/); assert.match(checker, /Apache/)
  assert.match(checker, /\{rule\}/); assert.match(checker, /\{draft\}/)
  const init = read('commands/init.md')
  const s2b = init.slice(init.indexOf('### Step 2b'), init.indexOf('### Step 2c'))
  for (const g of guards) assert.match(s2b, g)
})
test('the README names every file and script of the first-draft quality ruler', () => {
  const r = read('README.md')
  for (const s of ['`launches.jsonl`', '`labels.jsonl`', '`rule-candidates.jsonl`', 'scripts/quality-report.cjs', 'scripts/start-run.cjs', 'scripts/check-questions.cjs',
    'scripts/record-labels.cjs', 'scripts/rule-candidates.cjs', '`verification_changes`', '`round1`', '`rule_id`', 'superseded']) assert.ok(r.includes(s), s)
  assert.match(r, /\*\*1\.24\.0\*\*/)
})

test('only read-rules.cjs names a records folder: every other script asks resolvePaths', () => {
  const EXEMPT = new Set(['read-rules.cjs'])
  const bad = fs.readdirSync(path.join(ROOT, 'scripts')).filter((f) => !EXEMPT.has(f))
    .filter((f) => /openspec\/reviews|'openspec', 'reviews'|\.claude\/reviewer\/(history|runs)|\.agentic-reviewer/.test(read(path.join('scripts', f)).replace(/^\s*\/\/.*$/gm, '')))
  assert.deepEqual(bad, [])
})

test('record files are written only through appendRecord (no direct appendFileSync in scripts)', () => {
  const bad = fs.readdirSync(path.join(ROOT, 'scripts')).filter((f) => f.endsWith('.cjs') && /appendFileSync\(/.test(read(path.join('scripts', f))))
  assert.deepEqual(bad, [])
})

test('init offers --migrate-records: help names it, a step runs migrate-records.cjs and stops, Codex prompt has it too', () => {
  const t = body('init.md')
  assert.match(t, /--migrate-records/); assert.match(t, /node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/migrate-records\.cjs"/)
  assert.match(t, /does not commit|never commits/i)
  assert.match(read('skills/init/init-reviewer.md'), /migrate-records\.cjs/)
})

test('docs name .agentic-reviewer and no command hard-codes a legacy history path', () => {
  for (const f of CMDS) assert.doesNotMatch(body(f), /openspec\/reviews\/history|\.claude\/reviewer\/history/, f)
  assert.match(read('README.md'), /\.agentic-reviewer\//)
  assert.match(read('README.md'), /--migrate-records/)
})

const RETRO_FILES = ['commands/retro.md', 'agents/retro-analyst.md', 'templates/retro-criteria.md']
test('retro files carry no tool-specific words', () => {
  for (const f of RETRO_FILES.filter((f) => fs.existsSync(path.join(ROOT, f)))) assert.doesNotMatch(read(f), /openspec|spectra/i, f)
  for (const f of RETRO_FILES.slice(1)) assert.ok(fs.existsSync(path.join(ROOT, f)), `${f} exists`)
})
test('criteria defines classes A, B, C and the premise subset, and the attribution table', () => {
  const t = read('templates/retro-criteria.md')
  for (const s of ['A — scope or design decision', 'B — defect a careful author could find alone', 'C — process question or reviewer error', 'Premise']) assert.ok(t.includes(s), s)
  for (const target of ['reviewer', 'project-instructions', 'entry-point', 'none']) assert.match(t, new RegExp('`' + target + '`'))
})
test('analyst output schema names every attribution target and keeps counted and judged apart', () => {
  const t = read('agents/retro-analyst.md')
  for (const k of ['observation', 'evidence', 'counted', 'judged', 'target', 'target_path', 'suggestion']) assert.match(t, new RegExp('`' + k + '`'), k)
  for (const target of ['reviewer', 'project-instructions', 'entry-point', 'none']) assert.match(t, new RegExp(target))
  assert.match(t, /never quote|more than one sentence/i)
  assert.match(t, /^model: sonnet$/m)
})

test('retro.md: tools, help flags, never edits, reminds rather than runs /insights unasked', () => {
  const t = body('retro.md')
  for (const tool of ['Bash', 'Task', 'AskUserQuestion', 'Read']) assert.ok(frontmatter(t).allowedTools.includes(tool), tool)
  assert.match(t, /--days/); assert.match(t, /--no-record/)
  assert.match(t, /do not edit|never edits/i)
  assert.match(t, /never runs? `?\/insights`? (unasked|without)/i)
  for (const s of ['retro-inventory.cjs', 'retro-extract.cjs', 'record-retro.cjs', 'reviewer:retro-analyst', 'templates/retro-criteria.md']) assert.ok(t.includes(s), s)
})
test('every command has a Codex skill stub', () => {
  for (const f of CMDS) assert.ok(fs.existsSync(path.join(ROOT, 'skills', f.replace(/\.md$/, ''), 'SKILL.md')), f)
})
