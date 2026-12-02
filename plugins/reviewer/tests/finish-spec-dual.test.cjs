// node --test plugins/reviewer/tests/finish-spec-dual.test.cjs — scripts/finish-spec-dual.cjs (Step 6 of /reviewer:spec-dual in one call)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const SCRIPT = path.join(__dirname, '..', 'scripts', 'finish-spec-dual.cjs')

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-'))
  spawnSync('git', ['init', '-q'], { cwd: dir })
  const d = path.join(dir, '.claude', 'reviewer')
  return { dir, history: path.join(d, 'history.jsonl'), runs: path.join(d, 'runs.jsonl'), questions: path.join(d, 'questions.jsonl') }
}
function projects(records = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-proj-'))
  const wf = path.join(root, '-proj', 'session-1', 'workflows'); fs.mkdirSync(wf, { recursive: true })
  for (const [id, rec] of Object.entries(records)) fs.writeFileSync(path.join(wf, id + '.json'), JSON.stringify(rec))
  return root
}
const F = (title, root, outcome, extra = {}) => ({ title, location: 'design.md §3', severity: 'HIGH', category: 'design', engine: 'claude', engines: ['claude'], outcome, root, ...extra })
const GATE = 'gate:validate: invalid frontmatter'
const payload = (extra = {}) => ({
  history: [
    { round: 1, findings: [F('No rollback owner named', 'R1-1', 'escalated'), F('Typo in heading', 'R1-2', 'fixed', { location: 'proposal.md §1' })] },
    { round: 2, findings: [F('Rollback owner undefined in tasks', 'R1-1', 'escalated', { location: 'tasks.md §2' })], degraded: true, enginesDown: ['codex'] },
  ],
  answers: [{ id: 'R1-1', answer: 'accept', decided_by: 'human', stance: 'overrode', note: 'owned by platform' }, { id: GATE, answer: 'defer', decided_by: 'human' }],
  result: { ready: false, enginesClean: true, reason: '2 blockers need human judgement', rounds: 2, fixRounds: 1, needsHuman: 2 },
  ...extra,
})
const run = (args, input, cwd, env = {}) => spawnSync('node', [SCRIPT, ...args], { input: typeof input === 'string' ? input : JSON.stringify(input), cwd, encoding: 'utf8', env: { ...process.env, ...env } })
const lines = (p) => fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const out = (r) => JSON.parse(r.stdout)

test('one call settles the answers, folds and logs every round, and records the run: apply, fold, log, then the runs.jsonl row', () => {
  const { dir, history, runs } = repo()
  const P = projects({ 'wf_fin-1': { runId: 'wf_fin-1', totalTokens: 4242, durationMs: 60000, agentCount: 13, defaultModel: 'm' } })
  const r = run(['--change', 'openspec/changes/x', '--run-id', 'wf_fin-1'], payload(), dir, { RV_PROJECTS_DIR: P })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  assert.equal(o.run_id, 'wf_fin-1'); assert.equal(o.settled, 2); assert.deepEqual(o.unmatched, [GATE]); assert.equal(o.recorded, true); assert.deepEqual(o.rejected, [])
  assert.deepEqual(o.rounds.map((x) => [x.round, x.ok]), [[1, true], [2, true]])
  const rows = lines(history)
  assert.ok(rows.every((x) => x.run_id === 'wf_fin-1'), 'every history row carries the run id')
  const owner = rows.filter((x) => /rollback owner/i.test(x.title))
  assert.equal(owner.length, 2); assert.ok(owner.every((x) => x.outcome === 'accepted' && x.note === 'owned by platform' && x.decided_by === 'human' && x.stance === 'overrode'), 'the decision reaches every row of the answered root')
  assert.equal(rows.find((x) => /Typo/.test(x.title)).outcome, 'fixed')
  const [rr] = lines(runs)
  assert.equal(rr.run_id, 'wf_fin-1'); assert.equal(rr.tokens, 4242); assert.equal(rr.agents, 13); assert.equal(rr.settled, 2)
  assert.deepEqual(rr.answers, { fix: 0, accept: 1, defer: 1, dismiss: 0 }); assert.deepEqual(rr.engines_down, ['codex']); assert.equal(rr.degraded_rounds, 1)
})

test('a blank or missing run id is replaced by a generated one that is the same on every row, and differs between runs', () => {
  const { dir, history, runs } = repo()
  const P = { RV_PROJECTS_DIR: projects() }
  const a = out(run(['--change', 'x', '--run-id', ''], payload(), dir, P)), b = out(run(['--change', 'x'], payload(), dir, P))
  assert.match(a.run_id, /^sd-\d{8}T\d{6}Z-[a-z0-9]{6}$/); assert.match(b.run_id, /^sd-\d{8}T\d{6}Z-[a-z0-9]{6}$/); assert.notEqual(a.run_id, b.run_id)
  const ids = new Set(lines(history).map((x) => x.run_id)); assert.deepEqual([...ids].sort(), [a.run_id, b.run_id].sort())
  assert.deepEqual(lines(runs).map((x) => x.run_id), [a.run_id, b.run_id])
})

test('two answers for one id: the last one settles the row and the run record counts only the answers that took effect', () => {
  const { dir, history, runs } = repo()
  const answers = [{ id: 'R1-1', answer: 'fix', decided_by: 'human', stance: 'agreed' }, { id: GATE, answer: 'defer', decided_by: 'human' }, { id: 'R1-1', answer: 'accept', decided_by: 'human', stance: 'overrode', note: 'changed my mind' }]
  const r = run(['--change', 'x', '--run-id', 'wf_twice'], payload({ answers }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  assert.ok(o.warnings.some((w) => /answer #0 for R1-1 \(fix\) was replaced by the later answer #2 \(accept\)/.test(w)), JSON.stringify(o.warnings))
  assert.ok(lines(history).filter((x) => /rollback owner/i.test(x.title)).every((x) => x.outcome === 'accepted' && x.stance === 'overrode'))
  assert.deepEqual(lines(runs)[0].answers, { fix: 0, accept: 1, defer: 1, dismiss: 0 }, 'the replaced fix is not counted')
})

test('a blank run id is said out loud in the warnings (no runtime record, so tokens, duration and agents stay null); a real run id with a record says nothing', () => {
  // real case: four runs were recorded with generated sd- ids and tokens null, and the output showed warnings: []
  const { dir } = repo()
  const P = projects({ 'wf_have': { runId: 'wf_have', totalTokens: 1, durationMs: 1, agentCount: 1, defaultModel: 'm' } })
  const blank = out(run(['--change', 'x', '--run-id', ''], payload(), dir, { RV_PROJECTS_DIR: P })), missing = out(run(['--change', 'x'], payload(), dir, { RV_PROJECTS_DIR: P }))
  for (const o of [blank, missing]) assert.ok(o.warnings.some((w) => /no run id.*generated.*tokens, duration and agents are left null/.test(w)), JSON.stringify(o.warnings))
  const given = out(run(['--change', 'x', '--run-id', 'wf_have'], payload(), dir, { RV_PROJECTS_DIR: P }))
  assert.ok(!given.warnings.some((w) => /no run id/.test(w)), JSON.stringify(given.warnings))
})

test('a --change with whitespace in it is refused before anything is written: it is the sign of a shell variable that was not split', () => {
  // real case: a zsh loop left "openspec/changes/01-x wf_601f…" in one argument and the run id empty; 394 rows were filed under four wrong change keys
  const { dir, history, runs } = repo()
  const r = run(['--change', 'openspec/changes/01-x wf_601f596e-6b8', '--run-id', ''], payload(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 1, r.stdout)
  assert.match(r.stderr, /--change.*whitespace/)
  assert.ok(r.stderr.includes('openspec/changes/01-x wf_601f596e-6b8'), 'the stderr names the value it refused')
  assert.equal(fs.existsSync(history), false, 'no history row written')
  assert.equal(fs.existsSync(runs), false, 'no run recorded')
})

test('a change id with no whitespace, including a trailing slash, is still accepted', () => {
  const { dir } = repo()
  const r = run(['--change', 'openspec/changes/01-x/', '--run-id', 'wf_ok'], payload(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
})

test('a round that cannot be logged is reported and the other rounds still are; the run is still recorded; the exit code says something failed', () => {
  const { dir, history, runs } = repo()
  const p = payload()
  p.history[0].findings = [{ ...F('x', 'R1-1', 'escalated'), title: undefined }]   // every row invalid: log-findings exits 1 for the batch
  const r = run(['--change', 'x', '--run-id', 'wf_part'], p, dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 1)
  const o = out(r)
  assert.equal(o.rounds[0].ok, false); assert.ok(o.rounds[0].error); assert.equal(o.rounds[1].ok, true)
  assert.equal(lines(history).length, 1, 'round 2 was logged'); assert.equal(o.recorded, true); assert.equal(lines(runs).length, 1)
})

const H = (extra = {}) => ({ decided_by: 'human', ...extra })
test('a malformed answer is rejected alone: the other answers still settle, the output names the rejected one with its reason, the exit is 1, every row is logged and the run is recorded with the answers that were kept', () => {
  const { dir, history, runs } = repo()
  const answers = [{ id: 'R1-1', answer: 'accept', ...H({ note: 'owned by platform' }) }, { id: 'R1-2', answer: 'maybe', ...H() }, { id: GATE, answer: 'defer', ...H() }]
  const r = run(['--change', 'x', '--run-id', 'wf_bad'], payload({ answers }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 1, 'a rejected answer must not exit 0')
  const o = out(r)
  assert.equal(o.settled, 2, 'the good answer still settles both rows of its root')
  assert.deepEqual(o.rejected.map((x) => [x.id, x.index]), [['R1-2', 1]]); assert.match(o.rejected[0].reason, /fix, accept, defer/)
  assert.ok(o.warnings.some((w) => /answer for R1-2 rejected and not applied.*fix, accept, defer/.test(w)), JSON.stringify(o.warnings))
  assert.ok(!o.warnings.some((w) => /answers were not applied/.test(w)), 'the all-or-nothing message is gone')
  const rows = lines(history)
  assert.equal(rows.length, 3, 'every row is logged')
  assert.ok(rows.filter((x) => /rollback owner/i.test(x.title)).every((x) => x.outcome === 'accepted' && x.decided_by === 'human'))
  assert.equal(o.recorded, true)
  assert.deepEqual(lines(runs)[0].answers, { fix: 0, accept: 1, defer: 1, dismiss: 0 }, 'the run record counts the answers that were kept, not the rejected one')
})

test('forgetting decided_by on one answer costs that answer only: its row stays escalated, the other answers are applied', () => {
  const { dir, history } = repo()
  const answers = [{ id: 'R1-1', answer: 'accept', note: 'owned by platform' }, { id: 'R1-2', answer: 'fix', ...H({ stance: 'agreed' }) }]
  const r = run(['--change', 'x', '--run-id', 'wf_nodec'], payload({ answers }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 1)
  const o = out(r)
  assert.deepEqual(o.rejected.map((x) => x.id), ['R1-1']); assert.match(o.rejected[0].reason, /decided_by.*required/)
  const rows = lines(history)
  assert.ok(rows.filter((x) => /rollback owner/i.test(x.title)).every((x) => x.outcome === 'escalated' && !('decided_by' in x)), 'the rejected answer settles nothing and claims nothing')
  assert.equal(o.recorded, true)
})

test('an accept the assistant tries to record is rejected: the issue stays escalated for the user, the exit is 1, the other answers settle', () => {
  const { dir, history } = repo()
  const answers = [{ id: 'R1-1', answer: 'accept', decided_by: 'assistant', note: 'low value' }, { id: 'R1-2', answer: 'fix', ...H({ stance: 'agreed' }) }]
  const r = run(['--change', 'x', '--run-id', 'wf_acc'], payload({ answers }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 1)
  const o = out(r)
  assert.deepEqual(o.rejected.map((x) => x.id), ['R1-1']); assert.match(o.rejected[0].reason, /accept.*human/)
  assert.ok(lines(history).filter((x) => /rollback owner/i.test(x.title)).every((x) => x.outcome === 'escalated' && !('decided_by' in x)))
  assert.ok(!lines(history).some((x) => x.outcome === 'accepted'), 'no accepted row without a human')
})
test('a non-string note is rejected as that answer\'s problem and still fails the run (exit 1)', () => {
  const { dir } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_note'], payload({ answers: [{ id: 'R1-1', answer: 'accept', ...H({ note: 42 }) }] }), dir, { RV_PROJECTS_DIR: projects() })
  const o = out(r)
  assert.equal(o.recorded, true, 'the run row itself is fine')
  assert.equal(o.rejected.length, 1); assert.match(o.rejected[0].reason, /note/)
  assert.equal(r.status, 1, 'an answer that was not applied must not exit 0')
})

test('answers that are not a list at all are the one thing that still discards them: said in the warnings, the rows still logged, the exit 1', () => {
  const { dir, history } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_notlist'], payload({ answers: 'accept' }), dir, { RV_PROJECTS_DIR: projects() })
  const o = out(r)
  assert.equal(r.status, 1, 'not a list is not silently an empty list')
  assert.ok(o.warnings.some((w) => /answers.*not a list.*none applied/.test(w)), JSON.stringify(o.warnings))
  assert.equal(lines(history).length, 3); assert.equal(o.recorded, true)
  assert.equal(o.settled, 0); assert.deepEqual(o.rejected, [])
})


test('a round with no findings is skipped: nothing is folded or logged for it', () => {
  const { dir, history } = repo()
  const p = payload(); p.history.splice(1, 0, { round: 2, findings: [] }); p.history[2].round = 3
  const o = out(run(['--change', 'x', '--run-id', 'wf_empty'], p, dir, { RV_PROJECTS_DIR: projects() }))
  assert.deepEqual(o.rounds.map((x) => x.round), [1, 3])
  assert.equal(lines(history).length, 3)
})

test('a bad result summary is reported after the history is already logged; unreadable input writes nothing', () => {
  const { dir, history, runs } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_sum'], payload({ result: { rounds: 'two' } }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 1)
  const o = out(r)
  assert.equal(o.recorded, false); assert.match(o.recordError, /rounds/); assert.ok(fs.existsSync(history)); assert.ok(!fs.existsSync(runs))
  const fresh = repo()
  const junk = run(['--change', 'x'], 'not json', fresh.dir)
  assert.equal(junk.status, 1); assert.ok(!fs.existsSync(fresh.history)); assert.ok(!fs.existsSync(fresh.questions))
  const noChange = run([], payload(), fresh.dir)
  assert.equal(noChange.status, 1); assert.match(noChange.stderr, /--change/)
})

// --- questions.jsonl: what was asked, one row per question, written last
const OPTS = [{ label: 'Do it (Recommended)', description: 'costs a day.' }, { label: 'Skip it', description: 'leaves the gap.' }, { label: '我判斷不了,照你的推薦', description: '交給你決定。' }]
const QS = (extra = {}) => ({ id: 'Q1', header: 'owner', question: 'who owns the rollback?', options: OPTS, chosen: 'Do it (Recommended)', ids: ['R1-1'], ...extra })
const humanAnswers = [{ id: 'R1-1', answer: 'fix', decided_by: 'human', stance: 'agreed' }]

test('each valid question becomes one row of questions.jsonl next to the history, with the run, the change and a time; the output counts them', () => {
  const { dir, questions } = repo()
  const r = run(['--change', 'openspec/changes/x/', '--run-id', 'wf_q1'], payload({ answers: humanAnswers, questions: [QS(), QS({ id: 'Q2', ids: ['R1-1'] })] }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  assert.equal(o.questions_logged, 2); assert.deepEqual(o.rejected_questions, [])
  const rows = lines(questions)
  assert.equal(rows.length, 2)
  const [a] = rows
  assert.equal(a.v, 1); assert.equal(a.run_id, 'wf_q1'); assert.equal(a.change, 'openspec/changes/x'); assert.match(a.ts, /^\d{4}-\d\d-\d\dT/)
  assert.deepEqual([a.id, a.header, a.question, a.chosen, a.ids, a.settled_rows], ['Q1', 'owner', 'who owns the rollback?', 'Do it (Recommended)', ['R1-1'], 2])
  assert.deepEqual(a.options, OPTS)
  assert.deepEqual(rows.map((x) => x.id), ['Q1', 'Q2'], 'asked twice is two rows')
})

test('each question row carries its position in the run and the AskUserQuestion call it came from', () => {
  const { dir, questions } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_seq'], payload({ answers: humanAnswers, questions: [QS({ call: 1 }), QS({ id: 'Q2', call: 1 }), QS({ id: 'Q3', call: 2 })] }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(lines(questions).map((x) => [x.id, x.seq, x.call]), [['Q1', 1, 1], ['Q2', 2, 1], ['Q3', 3, 2]])
})

test('no valid question means no questions.jsonl is created, and the missing record is only a warning', () => {
  const { dir, questions } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_noq'], payload({ answers: humanAnswers }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  assert.equal(o.questions_logged, 0); assert.ok(!fs.existsSync(questions))
  assert.ok(o.warnings.some((w) => /answer for R1-1 was the user's but no question records it/.test(w)), JSON.stringify(o.warnings))
})

test('a malformed question is rejected alone: named in the output, exit 1, the good question is still written, and the history and the run are still recorded', () => {
  const { dir, history, runs, questions } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_badq'], payload({ answers: humanAnswers, questions: [QS(), QS({ id: 'Q2', chosen: 'Do it' })] }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 1)
  const o = out(r)
  assert.deepEqual(o.rejected_questions.map((x) => x.id), ['Q2']); assert.match(o.rejected_questions[0].reason, /none of the option labels/)
  assert.equal(o.questions_logged, 1); assert.deepEqual(lines(questions).map((x) => x.id), ['Q1'])
  assert.ok(fs.existsSync(history) && fs.existsSync(runs)); assert.equal(o.recorded, true)
})

test('questions that is not a list is reported as a rejection (exit 1) and nothing else is lost', () => {
  const { dir, history, questions } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_nl'], payload({ answers: humanAnswers, questions: 'Q1' }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 1)
  const o = out(r)
  assert.equal(o.rejected_questions.length, 1); assert.ok(fs.existsSync(history)); assert.ok(!fs.existsSync(questions)); assert.equal(o.settled, 2)
})

test('a questions.jsonl that cannot be written is reported, not thrown: exit 1, questionsError set, history and run still recorded', () => {
  const { dir, history, runs, questions } = repo()
  fs.mkdirSync(questions, { recursive: true })      // a directory where the file should be
  const r = run(['--change', 'x', '--run-id', 'wf_nowrite'], payload({ answers: humanAnswers, questions: [QS()] }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 1, r.stderr)
  const o = out(r)
  assert.equal(o.questions_logged, 0); assert.ok(typeof o.questionsError === 'string' && o.questionsError.length > 0)
  assert.ok(fs.existsSync(history) && fs.existsSync(runs)); assert.equal(o.recorded, true)
})

test('a failed run record does not stop the questions from being written', () => {
  const { dir, questions } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_sumq'], payload({ answers: humanAnswers, questions: [QS()], result: { rounds: 'two' } }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 1)
  assert.equal(out(r).recorded, false); assert.equal(lines(questions).length, 1)
})

test('a human dismiss goes all the way: the rows are dismissed with the decision, the run record counts it, and the question row says what was picked', () => {
  const { dir, history, runs, questions } = repo()
  const answers = [{ id: 'R1-1', answer: 'dismiss', decided_by: 'human', stance: 'overrode', note: "chose: This isn't a real issue" }]
  const q = QS({ options: [{ label: 'Do it (Recommended)', description: 'costs a day.' }, { label: "This isn't a real issue", description: 'drops the finding.' }, { label: '我判斷不了,照你的推薦', description: '交給你決定。' }], chosen: "This isn't a real issue" })
  const r = run(['--change', 'x', '--run-id', 'wf_dis'], payload({ answers, questions: [q] }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const rows = lines(history).filter((x) => /rollback owner/i.test(x.title))
  assert.ok(rows.length >= 1 && rows.every((x) => x.outcome === 'dismissed' && x.decided_by === 'human' && x.stance === 'overrode'), JSON.stringify(rows))
  assert.deepEqual(lines(runs)[0].answers, { fix: 0, accept: 0, defer: 0, dismiss: 1 })
  assert.equal(lines(questions)[0].chosen, "This isn't a real issue")
})

test('the history rows carry the workflow\'s finding id as roots, so a question\'s ids reach the rows it settled', () => {
  const { dir, history } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_roots'], payload(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const rows = lines(history)
  const owner = rows.filter((x) => /rollback owner/i.test(x.title)); assert.equal(owner.length, 2)
  assert.ok(owner.every((x) => JSON.stringify(x.roots) === '["R1-1"]' && !('root' in x)), JSON.stringify(owner.map((x) => x.roots)))
  assert.deepEqual(rows.find((x) => /Typo/.test(x.title)).roots, ['R1-2'])
})

test('a finding the fixer called bogus and the user dismissed is logged as dismissed with disposition bogus: the pair the outer loop counts', () => {
  const { dir, history } = repo()
  const p = payload({ answers: [{ id: 'R1-1', answer: 'dismiss', decided_by: 'human', stance: 'overrode', note: 'chose: not real' }] })
  for (const h of p.history) for (const f of h.findings) if (f.root === 'R1-1') f.disposition = 'bogus'
  const r = run(['--change', 'x', '--run-id', 'wf_bogus'], p, dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const owner = lines(history).filter((x) => /rollback owner/i.test(x.title))
  assert.ok(owner.length === 2 && owner.every((x) => x.outcome === 'dismissed' && x.disposition === 'bogus' && x.decided_by === 'human'), JSON.stringify(owner))
})

// --- the stance is checked against the pick, so a hand-written Step 6 cannot stamp agreed on a choice the user did not make
test('a stance that contradicts the user\'s pick is rejected as that answer only: exit 1, the rows stay escalated, the question is still recorded, and the run record counts what was kept', () => {
  const { dir, history, runs, questions } = repo()
  const answers = [{ id: 'R1-1', answer: 'fix', decided_by: 'human', stance: 'agreed' }, { id: GATE, answer: 'defer', decided_by: 'human' }]
  const r = run(['--change', 'x', '--run-id', 'wf_mismatch'], payload({ answers, questions: [QS({ chosen: 'Skip it' })] }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 1, r.stderr)
  const o = out(r)
  assert.deepEqual(o.rejected.map((x) => x.id), ['R1-1']); assert.match(o.rejected[0].reason, /stance: agreed does not match question Q1.*"Skip it".*which means overrode/)
  assert.ok(o.warnings.some((w) => /answer for R1-1 rejected and not applied.*which means overrode/.test(w)), JSON.stringify(o.warnings))
  const owner = lines(history).filter((x) => /rollback owner/i.test(x.title)); assert.equal(owner.length, 2)
  assert.ok(owner.every((x) => x.outcome === 'escalated' && x.decided_by === undefined && x.stance === undefined), JSON.stringify(owner))
  assert.equal(o.questions_logged, 1); assert.equal(lines(questions)[0].chosen, 'Skip it', 'what the user actually picked is on record')
  assert.deepEqual(lines(runs)[0].answers, { fix: 0, accept: 0, defer: 1, dismiss: 0 }, 'the rejected answer is not counted')
})

test('a stance that matches the pick goes through; a missing stance under a recommendation is a warning that passes through, with exit 0', () => {
  const { dir, history } = repo()
  const good = run(['--change', 'x', '--run-id', 'wf_match'], payload({ answers: [{ id: 'R1-1', answer: 'fix', decided_by: 'human', stance: 'deferred' }], questions: [QS({ chosen: '我判斷不了,照你的推薦' })] }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(good.status, 0, good.stderr); assert.deepEqual(out(good).rejected, [])
  assert.ok(lines(history).filter((x) => /rollback owner/i.test(x.title)).every((x) => x.outcome === 'fixed' && x.stance === 'deferred'))
  const none = repo()
  const miss = run(['--change', 'x', '--run-id', 'wf_nostance'], payload({ answers: [{ id: 'R1-1', answer: 'fix', decided_by: 'human' }], questions: [QS()] }), none.dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(miss.status, 0, miss.stderr)
  assert.ok(out(miss).warnings.some((w) => /answer for R1-1 has no stance although question Q1 marked a recommendation/.test(w)), JSON.stringify(out(miss).warnings))
})

// --- the checkpoint: on the third run of one change with findings still unsettled, say so (a prompt, never a block)
const priorRun = (runs, o = {}) => { fs.mkdirSync(path.dirname(runs), { recursive: true }); fs.appendFileSync(runs, JSON.stringify({ v: 1, command: 'spec-dual', change: 'openspec/changes/x', tokens: 1000000, ...o }) + '\n') }
const noAnswers = () => payload({ answers: [] })

test('the first run of a change gets a checkpoint that counts it (1 of 3) and does not prompt, even with a finding unsettled', () => {
  const { dir } = repo()
  const r = run(['--change', 'openspec/changes/x', '--run-id', 'wf_c1'], noAnswers(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const c = out(r).checkpoint
  assert.equal(c.runs_on_change, 1); assert.equal(c.threshold, 3); assert.equal(c.unsettled, 1); assert.equal(c.prompt, false)
})

test('the third run of the same change with a finding unsettled prompts: it counts only this change and this command, names the cost of those runs, and still exits 0', () => {
  const { dir, runs } = repo()
  priorRun(runs, { tokens: 900000 }); priorRun(runs, { tokens: null })
  priorRun(runs, { change: 'openspec/changes/other' }); priorRun(runs, { command: 'result' })
  fs.appendFileSync(runs, 'not json\n')
  const P = projects({ wf_c3: { runId: 'wf_c3', totalTokens: 1100000, durationMs: 1, agentCount: 13, defaultModel: 'm' } })
  const r = run(['--change', 'openspec/changes/x/', '--run-id', 'wf_c3'], noAnswers(), dir, { RV_PROJECTS_DIR: P })
  assert.equal(r.status, 0, r.stderr)
  const c = out(r).checkpoint
  assert.equal(c.runs_on_change, 3); assert.equal(c.prompt, true); assert.equal(c.unsettled, 1)
  assert.deepEqual(c.tokens, [900000, null, 1100000], 'oldest first, null kept so a missing count is not mistaken for zero')
  assert.match(c.message, /openspec\/changes\/x\b/); assert.match(c.message, /3 runs/); assert.match(c.message, /1 finding/); assert.match(c.message, /unsettled/)
  assert.match(c.message, /several changes/, 'a combined run is counted under one change only, and the message says so')
  assert.match(c.message, /not a block/i)
})

test('it never prompts when everything was settled, whatever the result says about needsHuman (that count includes the ones the user just answered)', () => {
  const { dir, runs } = repo()
  priorRun(runs); priorRun(runs)
  const p = payload()
  assert.equal(p.result.needsHuman, 2)
  const r = run(['--change', 'openspec/changes/x', '--run-id', 'wf_c3b'], p, dir, { RV_PROJECTS_DIR: projects() })
  const c = out(r).checkpoint
  assert.equal(c.runs_on_change, 3); assert.equal(c.unsettled, 0); assert.equal(c.prompt, false)
})

test('unsettled means a finding whose last row is still escalated or open: no answer, a deferred answer and a rejected answer all count, once per root across rounds, and a root the fixer fixed later does not', () => {
  const { dir, runs } = repo()
  priorRun(runs); priorRun(runs)
  const history = [
    { round: 1, findings: [F('A', 'R1-1', 'escalated'), F('B', 'R1-2', 'escalated'), F('C', 'R1-3', 'escalated'), F('D', 'R1-4', 'escalated'), F('E', 'R1-5', 'open')] },
    { round: 2, findings: [F('A again', 'R1-1', 'escalated', { location: 'tasks.md §2' }), F('D fixed later', 'R1-4', 'fixed')] },
  ]
  const answers = [
    { id: 'R1-2', answer: 'defer', decided_by: 'human' },            // deferred: stays escalated
    { id: 'R1-3', answer: 'accept', decided_by: 'assistant' },        // rejected: accept is human-only, so the row stays escalated
  ]                                                                    // R1-1 has no answer at all; R1-5 is open and unanswered
  const r = run(['--change', 'openspec/changes/x', '--run-id', 'wf_c3c'], payload({ history, answers }), dir, { RV_PROJECTS_DIR: projects() })
  const o = out(r)
  assert.equal(o.rejected.length, 1, 'the assistant accept was rejected')
  assert.equal(o.checkpoint.unsettled, 4, 'R1-1 (once, two rows), R1-2, R1-3 and R1-5; not R1-4')
  assert.equal(o.checkpoint.prompt, true)
})

test('a fourth run prompts as well (the threshold is a floor, not a one-off)', () => {
  const { dir, runs } = repo()
  for (let i = 0; i < 3; i++) priorRun(runs)
  const r = run(['--change', 'openspec/changes/x', '--run-id', 'wf_c4'], noAnswers(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(out(r).checkpoint.runs_on_change, 4); assert.equal(out(r).checkpoint.prompt, true)
})

test('the launch id from start-run reaches the run row, so a launch with no run row is a run that never finished', () => {
  const { dir, runs } = repo()
  const r = run(['--change', 'openspec/changes/x', '--run-id', 'wf_fin-l', '--launch-id', 'ln-20261202T010000Z-abc123'], payload(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(lines(runs)[0].launch_id, 'ln-20261202T010000Z-abc123')
  const none = repo()
  assert.equal(run(['--change', 'openspec/changes/x', '--run-id', 'wf_fin-m'], payload(), none.dir, { RV_PROJECTS_DIR: projects() }).status, 0)
  assert.equal(lines(none.runs)[0].launch_id, null)
})

test('a run over several changes files each finding under its own change, with one run row per change sharing the run id', () => {
  const { dir, history, runs } = repo()
  const A = 'openspec/changes/01-a', B = 'openspec/changes/02-b'
  const input = payload({
    history: [{ round: 1, findings: [F('Port race', 'R1-1', 'fixed', { change: A }), F('Deploy order unclear', 'R1-2', 'fixed', { change: B, location: 'tasks.md:4' }),
      F('No change named', 'R1-3', 'fixed', { location: 'proposal.md:1' }), F('Unknown change', 'R1-4', 'fixed', { change: 'openspec/changes/zz', location: 'design.md §9' })] }],
    answers: [], result: { ready: true, enginesClean: true, rounds: 1, fixRounds: 0, needsHuman: 0 },
  })
  const r = run(['--change', A, '--change', B, '--run-id', 'wf_multi'], input, dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const rows = lines(history)
  const byTitle = Object.fromEntries(rows.map((x) => [x.title, x.change]))
  assert.equal(byTitle['Port race'], A); assert.equal(byTitle['Deploy order unclear'], B)
  assert.equal(byTitle['No change named'], A); assert.equal(byTitle['Unknown change'], A)
  assert.ok(out(r).warnings.some((w) => /2 finding/.test(w) && /first change/.test(w)), out(r).warnings.join(' | '))
  const rr = lines(runs)
  assert.deepEqual(rr.map((x) => x.change), [A, B])
  assert.ok(rr.every((x) => x.run_id === 'wf_multi' && JSON.stringify(x.run_changes) === JSON.stringify([A, B])))
  assert.deepEqual(out(r).checkpoints.map((c) => c.change), [A, B])
})

test('a one-change run row has no run_changes and keeps a single checkpoint', () => {
  const { dir, runs } = repo()
  const r = run(['--change', 'openspec/changes/x', '--run-id', 'wf_one'], payload(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  assert.equal('run_changes' in lines(runs)[0], false)
  assert.equal(out(r).checkpoints, undefined)
  assert.equal(typeof out(r).checkpoint, 'object')
})

test('history keeps a row only when a finding is new or changed: an unchanged re-report in a later round writes nothing', () => {
  const { dir, history } = repo()
  const same = (round, outcome) => F('Owner missing', 'R1-1', outcome)
  const input = payload({
    history: [
      { round: 1, findings: [same(1, 'escalated'), F('Typo', 'R1-2', 'open', { location: 'proposal.md §1', severity: 'LOW' })] },
      { round: 2, findings: [same(2, 'escalated'), F('Typo', 'R1-2', 'fixed', { location: 'proposal.md §1', severity: 'LOW' })] },
      { round: 3, findings: [same(3, 'escalated'), F('Typo', 'R1-2', 'fixed', { location: 'proposal.md §1', severity: 'LOW' }), F('New gap', 'R3-1', 'open', { location: 'tasks.md §4' })] },
    ],
    answers: [], result: { ready: false, enginesClean: true, rounds: 3, fixRounds: 2, needsHuman: 1 },
  })
  const r = run(['--change', 'openspec/changes/x', '--run-id', 'wf_delta'], input, dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const rows = lines(history)
  assert.deepEqual(rows.map((x) => [x.round, x.title, x.outcome]), [
    [1, 'Owner missing', 'escalated'], [1, 'Typo', 'open'],
    [2, 'Typo', 'fixed'],
    [3, 'New gap', 'open'],
  ])
  assert.deepEqual(out(r).rounds.map((x) => [x.round, x.logged, x.unchanged]), [[1, 2, 0], [2, 1, 1], [3, 1, 2]])
})

test('the first run of a change hands back a label sample: up to 5 round-1 HIGH+ findings, the same 5 for the same run id; later runs hand back none', () => {
  const { dir } = repo()
  const r1 = Array.from({ length: 7 }, (_, i) => F(`Gap ${i}`, `R1-${i}`, 'fixed', { location: `design.md §${i}`, severity: i === 6 ? 'MEDIUM' : (i % 2 ? 'CRITICAL' : 'HIGH'), ...(i === 0 ? { rule: 'design-aaaaaa' } : {}) }))
  const input = payload({ history: [{ round: 1, findings: r1 }], answers: [], result: { ready: true, enginesClean: true, rounds: 1, fixRounds: 0, needsHuman: 0 } })
  const P = { RV_PROJECTS_DIR: projects() }
  const a = out(run(['--change', 'openspec/changes/x', '--run-id', 'wf_lab1'], input, dir, P))
  assert.equal(a.label_sample.length, 5)
  assert.ok(a.label_sample.every((s) => ['HIGH', 'CRITICAL'].includes(s.severity) && s.change === 'openspec/changes/x' && Array.isArray(s.roots) && s.title && s.location))
  const again = repo()
  const b = out(run(['--change', 'openspec/changes/x', '--run-id', 'wf_lab1'], input, again.dir, P))
  assert.deepEqual(b.label_sample.map((s) => s.title), a.label_sample.map((s) => s.title), 'the sample is seeded by the run id')
  const second = out(run(['--change', 'openspec/changes/x', '--run-id', 'wf_lab2'], input, dir, P))
  assert.deepEqual(second.label_sample, [])
})

test('a finding that names no change is filed by the change folder at the start of its location', () => {
  const { dir, history } = repo()
  const A = 'openspec/changes/01-a', B = 'openspec/changes/02-b'
  const input = payload({ history: [{ round: 1, findings: [F('Short prefix', 'R1-1', 'fixed', { location: '02-b/tasks.md:4' }),
    F('Full prefix', 'R1-2', 'fixed', { location: 'openspec/changes/02-b/design.md §1' }), F('No prefix', 'R1-3', 'fixed', { location: 'design.md §2' })] }],
    answers: [], result: { ready: true, enginesClean: true, rounds: 1, fixRounds: 0, needsHuman: 0 } })
  const r = run(['--change', A, '--change', B, '--run-id', 'wf_pre'], input, dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const byTitle = Object.fromEntries(lines(history).map((x) => [x.title, x.change]))
  assert.deepEqual(byTitle, { 'Short prefix': B, 'Full prefix': B, 'No prefix': A })
  assert.ok(out(r).warnings.some((w) => /^1 finding named no change/.test(w)), out(r).warnings.join(' | '))
})

test('the label sample carries the reviewer\'s rationale so the user can judge it; history never logs a rationale', () => {
  const { dir, history } = repo()
  const input = payload({ history: [{ round: 1, findings: [F('Gap', 'R1-1', 'fixed', { rationale: 'design.md never names who rolls back.' })] }], answers: [],
    result: { ready: true, enginesClean: true, rounds: 1, fixRounds: 0, needsHuman: 0 } })
  const o = out(run(['--change', 'openspec/changes/x', '--run-id', 'wf_why'], input, dir, { RV_PROJECTS_DIR: projects() }))
  assert.equal(o.label_sample[0].rationale, 'design.md never names who rolls back.')
  assert.ok(lines(history).every((x) => !('rationale' in x)))
})
