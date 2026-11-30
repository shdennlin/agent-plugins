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
  return { dir, history: path.join(d, 'history.jsonl'), runs: path.join(d, 'runs.jsonl') }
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
  answers: [{ id: 'R1-1', answer: 'accept', decided_by: 'human', followed_recommendation: false, note: 'owned by platform' }, { id: GATE, answer: 'defer', decided_by: 'human' }],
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
  assert.equal(o.run_id, 'wf_fin-1'); assert.equal(o.settled, 2); assert.deepEqual(o.unmatched, [GATE]); assert.equal(o.recorded, true)
  assert.deepEqual(o.rounds.map((x) => [x.round, x.ok]), [[1, true], [2, true]])
  const rows = lines(history)
  assert.ok(rows.every((x) => x.run_id === 'wf_fin-1'), 'every history row carries the run id')
  const owner = rows.filter((x) => /rollback owner/i.test(x.title))
  assert.equal(owner.length, 2); assert.ok(owner.every((x) => x.outcome === 'accepted' && x.note === 'owned by platform' && x.decided_by === 'human' && x.followed_recommendation === false), 'the decision reaches every row of the answered root')
  assert.equal(rows.find((x) => /Typo/.test(x.title)).outcome, 'fixed')
  const [rr] = lines(runs)
  assert.equal(rr.run_id, 'wf_fin-1'); assert.equal(rr.tokens, 4242); assert.equal(rr.agents, 13); assert.equal(rr.settled, 2)
  assert.deepEqual(rr.answers, { fix: 0, accept: 1, defer: 1 }); assert.deepEqual(rr.engines_down, ['codex']); assert.equal(rr.degraded_rounds, 1)
})

test('a blank or missing run id is replaced by a generated one that is the same on every row, and differs between runs', () => {
  const { dir, history, runs } = repo()
  const P = { RV_PROJECTS_DIR: projects() }
  const a = out(run(['--change', 'x', '--run-id', ''], payload(), dir, P)), b = out(run(['--change', 'x'], payload(), dir, P))
  assert.match(a.run_id, /^sd-\d{8}T\d{6}Z-[a-z0-9]{6}$/); assert.match(b.run_id, /^sd-\d{8}T\d{6}Z-[a-z0-9]{6}$/); assert.notEqual(a.run_id, b.run_id)
  const ids = new Set(lines(history).map((x) => x.run_id)); assert.deepEqual([...ids].sort(), [a.run_id, b.run_id].sort())
  assert.deepEqual(lines(runs).map((x) => x.run_id), [a.run_id, b.run_id])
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

test('a malformed answer does not stop the logging: the rows go in with the workflow outcomes, and the output says the answers were not applied', () => {
  const { dir, history } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_bad'], payload({ answers: [{ id: 'R1-1', answer: 'maybe', decided_by: 'human' }] }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 1)
  const o = out(r)
  assert.ok(o.warnings.some((w) => /answers were not applied/.test(w)), JSON.stringify(o.warnings))
  assert.ok(lines(history).filter((x) => /rollback owner/i.test(x.title)).every((x) => x.outcome === 'escalated'), 'the workflow outcome is kept')
})

test('an answer that apply-answers rejects but record-run accepts (a non-string note) still fails the run on its own', () => {
  const { dir } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_note'], payload({ answers: [{ id: 'R1-1', answer: 'accept', decided_by: 'human', note: 42 }] }), dir, { RV_PROJECTS_DIR: projects() })
  const o = out(r)
  assert.equal(o.recorded, true, 'the run row itself is fine')
  assert.ok(o.warnings.some((w) => /answers were not applied/.test(w)))
  assert.equal(r.status, 1, 'an answer that was not applied must not exit 0')
})

test('an answer that forgets decided_by is the likely mistake: it fails loudly (exit 1, named in the warning), no answer is applied, and nothing is lost: every row is still logged and the run still recorded', () => {
  const { dir, history, runs } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_nodec'], payload({ answers: [{ id: 'R1-1', answer: 'accept', note: 'owned by platform' }] }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 1)
  const o = out(r)
  assert.ok(o.warnings.some((w) => /answers were not applied.*decided_by/.test(w)), JSON.stringify(o.warnings))
  assert.equal(lines(history).length, 3, 'all rows logged'); assert.ok(lines(history).every((x) => !('decided_by' in x)), 'and none claims a decision')
  assert.equal(o.recorded, true); assert.equal(lines(runs).length, 1)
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
  assert.equal(junk.status, 1); assert.ok(!fs.existsSync(fresh.history))
  const noChange = run([], payload(), fresh.dir)
  assert.equal(noChange.status, 1); assert.match(noChange.stderr, /--change/)
})
