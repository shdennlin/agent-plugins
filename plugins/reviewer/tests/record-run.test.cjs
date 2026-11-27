// node --test plugins/reviewer/tests/record-run.test.cjs — scripts/record-run.cjs (one runs.jsonl row per spec-dual run)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const SCRIPT = path.join(__dirname, '..', 'scripts', 'record-run.cjs')

function repo(openspec = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runrec-'))
  spawnSync('git', ['init', '-q'], { cwd: dir })
  if (openspec) fs.mkdirSync(path.join(dir, 'openspec', 'reviews'), { recursive: true })
  return { dir, runs: path.join(dir, openspec ? 'openspec/reviews/runs.jsonl' : '.claude/reviewer/runs.jsonl') }
}
// a fake runtime record store: <projects>/<project>/<session>/workflows/<runId>.json
function projects(records = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runrec-proj-'))
  const wf = path.join(root, '-proj', 'session-1', 'workflows'); fs.mkdirSync(wf, { recursive: true })
  for (const [id, rec] of Object.entries(records)) fs.writeFileSync(path.join(wf, id + '.json'), JSON.stringify(rec))
  return root
}
const applied = (extra = {}) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'runrec-app-')), 'applied.json')
  fs.writeFileSync(f, JSON.stringify({ history: [{ round: 1, findings: [], degraded: false, enginesDown: [] }, { round: 2, findings: [], degraded: true, enginesDown: ['codex'] }, { round: 3, findings: [], degraded: true, enginesDown: ['codex', 'claude:scope'] }], settled: 5, left: 1, ...extra }))
  return f
}
const result = (extra = {}) => ({ ready: false, enginesClean: true, reason: '36 blockers need human judgement', rounds: 3, fixRounds: 2, needsHuman: 6, answers: [{ id: 'R1-1', answer: 'accept' }, { id: 'R1-2', answer: 'fix' }, { id: 'R1-3', answer: 'defer' }, { id: 'R1-4', answer: 'accept' }], ...extra })
const run = (args, input, cwd, env = {}) => spawnSync('node', [SCRIPT, ...args], { input: typeof input === 'string' ? input : JSON.stringify(input), cwd, encoding: 'utf8', env: { ...process.env, ...env } })
const rows = (p) => fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l))

test('appends one row next to history.jsonl, with the result, the answer counts and the engines that were down', () => {
  const { dir, runs } = repo()
  const r = run(['--change', 'openspec/changes/x/', '--run-id', 'wf_abc-123', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const [row] = rows(runs)
  assert.equal(row.v, 1); assert.equal(row.command, 'spec-dual'); assert.equal(row.change, 'openspec/changes/x'); assert.equal(row.run_id, 'wf_abc-123')
  assert.match(row.ts, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(row.rounds, 3); assert.equal(row.fix_rounds, 2); assert.equal(row.ready, false); assert.equal(row.engines_clean, true)
  assert.equal(row.stop_reason, '36 blockers need human judgement'); assert.equal(row.needs_human, 6)
  assert.deepEqual(row.answers, { fix: 1, accept: 2, defer: 1 }); assert.equal(row.settled, 5)
  assert.deepEqual(row.engines_down, ['claude:scope', 'codex']); assert.equal(row.degraded_rounds, 2)
  const again = run(['--change', 'x', '--run-id', 'wf_second', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(again.status, 0, again.stderr); assert.equal(rows(runs).length, 2, 'a second run appends, never rewrites')
})

test('an openspec repo records under openspec/reviews/ like history.jsonl', () => {
  const { dir, runs } = repo(true)
  const r = run(['--change', 'x', '--run-id', 'wf_o', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr); assert.equal(rows(runs).length, 1)
})

test('a wf_ run id is looked up in the runtime record: tokens, duration, agents and model come from it; a missing record writes null and says so', () => {
  const { dir, runs } = repo()
  const P = projects({ 'wf_known-1': { runId: 'wf_known-1', totalTokens: 1516332, durationMs: 1274592, agentCount: 12, defaultModel: 'claude-opus-5-5' } })
  const hit = run(['--change', 'x', '--run-id', 'wf_known-1', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: P })
  assert.equal(hit.status, 0, hit.stderr)
  const row = rows(runs)[0]
  assert.equal(row.tokens, 1516332); assert.equal(row.duration_ms, 1274592); assert.equal(row.agents, 12); assert.equal(row.model, 'claude-opus-5-5')
  const miss = run(['--change', 'x', '--run-id', 'wf_unknown', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: P })
  assert.equal(miss.status, 0, 'a missing runtime record must not fail the run'); assert.match(miss.stderr, /wf_unknown/)
  const m = rows(runs)[1]
  assert.equal(m.tokens, null); assert.equal(m.duration_ms, null); assert.equal(m.agents, null); assert.equal(m.model, null)
  const plain = run(['--change', 'x', '--run-id', 'sd-20261127T010203Z-abc123', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: P })
  assert.equal(plain.status, 0, plain.stderr); assert.equal(rows(runs)[2].tokens, null, 'only wf_ ids are looked up')
})

test('a run id cannot reach outside the runtime record store: a traversal id is not looked up', () => {
  const { dir, runs } = repo()
  const P = projects()
  fs.writeFileSync(path.join(P, '-proj', 'escape.json'), JSON.stringify({ totalTokens: 999, durationMs: 1, agentCount: 1, defaultModel: 'leak' }))
  const r = run(['--change', 'x', '--run-id', 'wf_a/../../../escape', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: P })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(rows(runs)[0].tokens, null, 'a file outside <project>/<session>/workflows/ must never be read')
  assert.equal(rows(runs)[0].model, null)
})

test('without --applied the history-derived fields are null, not guessed; the answers counts still come from the input', () => {
  const { dir, runs } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_n'], result(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const row = rows(runs)[0]
  assert.equal(row.engines_down, null); assert.equal(row.degraded_rounds, null); assert.equal(row.settled, null)
  assert.deepEqual(row.answers, { fix: 1, accept: 2, defer: 1 })
})

test('bad input is an error and writes nothing: missing flags, unreadable JSON, a non-integer round count, an unknown answer', () => {
  const { dir, runs } = repo()
  const P = { RV_PROJECTS_DIR: projects() }
  assert.equal(run(['--run-id', 'wf_a'], result(), dir, P).status, 1)
  assert.equal(run(['--change', 'x'], result(), dir, P).status, 1)
  assert.equal(run(['--change', 'x', '--run-id', 'wf_a'], 'not json', dir, P).status, 1)
  const rounds = run(['--change', 'x', '--run-id', 'wf_a'], result({ rounds: 'two' }), dir, P)
  assert.equal(rounds.status, 1); assert.match(rounds.stderr, /rounds/)
  const ans = run(['--change', 'x', '--run-id', 'wf_a'], result({ answers: [{ id: 'R1-1', answer: 'maybe' }] }), dir, P)
  assert.equal(ans.status, 1); assert.match(ans.stderr, /answer/)
  assert.ok(!fs.existsSync(runs), 'nothing was written')
})
