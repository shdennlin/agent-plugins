// node --test plugins/reviewer/tests/apply-answers.test.cjs
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { validateHistoryRow } = require('../mcp/schema.cjs')
const SCRIPT = path.join(__dirname, '..', 'scripts', 'apply-answers.cjs')
const FOLD = path.join(__dirname, '..', 'scripts', 'fold-findings.cjs')
const LOG = path.join(__dirname, '..', 'scripts', 'log-findings.cjs')

const F = (title, root, outcome, extra = {}) => ({ title, location: 'design.md §3', severity: 'HIGH', category: 'design', engine: 'claude', engines: ['claude'], outcome, root, ...extra })
// two rounds: R1-1 was escalated in round 1 and carried over (re-reported) in round 2; R1-2 is another issue; R1-3 was already fixed
const history = () => [
  { round: 1, findings: [F('No rollback owner named', 'R1-1', 'escalated'), F('Stale path drift', 'R1-2', 'escalated', { location: 'tasks.md §1' }), F('Typo in heading', 'R1-3', 'fixed', { location: 'proposal.md §1' })] },
  { round: 2, findings: [F('Rollback owner undefined in tasks', 'R1-1', 'escalated', { location: 'tasks.md §2' }), F('Typo in heading', 'R1-3', 'fixed', { location: 'proposal.md §1' })] },
]
const run = (input) => spawnSync('node', [SCRIPT], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8' })
const out = (r) => JSON.parse(r.stdout)

test('accept settles every escalated/open row of that root across rounds; other roots and already-settled rows are left as they are', () => {
  const r = run({ history: history(), answers: [{ id: 'R1-1', answer: 'accept' }] })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  assert.deepEqual(o.history[0].findings.map((f) => f.outcome), ['accepted', 'escalated', 'fixed'])
  assert.deepEqual(o.history[1].findings.map((f) => f.outcome), ['accepted', 'fixed'])
  assert.equal(o.settled, 2)
  // nothing but outcome changed
  assert.deepEqual({ ...o.history[0].findings[0], outcome: 'escalated' }, history()[0].findings[0])
})

test('fix settles to fixed; defer leaves the row escalated (it is still waiting on the human)', () => {
  const o = out(run({ history: history(), answers: [{ id: 'R1-1', answer: 'fix' }, { id: 'R1-2', answer: 'defer' }] }))
  assert.deepEqual(o.history[0].findings.map((f) => f.outcome), ['fixed', 'escalated', 'fixed'])
  assert.deepEqual(o.history[1].findings.map((f) => f.outcome), ['fixed', 'fixed'])
  assert.equal(o.settled, 2)
})

test('a note is attached to the settled rows only', () => {
  const o = out(run({ history: history(), answers: [{ id: 'R1-1', answer: 'accept', note: 'rollback is owned by platform, tracked in ONE-190' }] }))
  assert.equal(o.history[0].findings[0].note, 'rollback is owned by platform, tracked in ONE-190')
  assert.equal(o.history[1].findings[0].note, 'rollback is owned by platform, tracked in ONE-190')
  assert.equal(o.history[0].findings[1].note, undefined)
  assert.equal(o.history[0].findings[2].note, undefined, 'an already-fixed row of the same root is not touched')
})

test('a row of the answered root that is already settled (fixed in an earlier round) keeps its outcome and gets no note', () => {
  const h = [
    { round: 1, findings: [F('No rollback owner named', 'R1-1', 'fixed')] },
    { round: 2, findings: [F('Rollback owner undefined in tasks', 'R1-1', 'escalated', { location: 'tasks.md §2' })] },
  ]
  const o = out(run({ history: h, answers: [{ id: 'R1-1', answer: 'accept', note: 'kept as is' }] }))
  assert.equal(o.history[0].findings[0].outcome, 'fixed')
  assert.equal(o.history[0].findings[0].note, undefined)
  assert.equal(o.history[1].findings[0].outcome, 'accepted')
  assert.equal(o.settled, 1)
})

test('an answer that reaches no row (a gate-regression id is not a finding root) is reported, not fatal: the other answers still settle', () => {
  const r = run({ history: history(), answers: [{ id: 'gate:validate: invalid frontmatter', answer: 'defer' }, { id: 'R1-1', answer: 'accept' }, { id: 'R9-9', answer: 'fix' }] })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  assert.deepEqual(o.unmatched, ['gate:validate: invalid frontmatter', 'R9-9'])
  assert.equal(o.settled, 2); assert.deepEqual(o.history[0].findings.map((f) => f.outcome), ['accepted', 'escalated', 'fixed'])
  assert.match(r.stderr, /gate:validate: invalid frontmatter/); assert.match(r.stderr, /R9-9/)
  const none = out(run({ history: history(), answers: [] }))
  assert.deepEqual(none.unmatched, [], 'no answers, nothing unmatched')
})

test('a history without any root (an older workflow) settles nothing and reports every answer as unmatched instead of failing', () => {
  const r = run({ history: [{ round: 1, findings: [{ ...F('x', 'R1-1', 'escalated'), root: undefined }] }], answers: [{ id: 'R1-1', answer: 'accept' }] })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  assert.deepEqual(o.unmatched, ['R1-1']); assert.equal(o.settled, 0); assert.equal(o.history[0].findings[0].outcome, 'escalated')
})

test('a note over 200 characters is cut to 200 (ending in an ellipsis) and reported, so one long note cannot discard the answers', () => {
  const r = run({ history: history(), answers: [{ id: 'R1-1', answer: 'accept', note: 'x'.repeat(300) }] })
  assert.equal(r.status, 0, r.stderr)
  const n = out(r).history[0].findings[0].note
  assert.equal(n.length, 200); assert.ok(n.endsWith('…')); assert.match(r.stderr, /R1-1/); assert.match(r.stderr, /note/)
  const ok = out(run({ history: history(), answers: [{ id: 'R1-1', answer: 'accept', note: 'y'.repeat(200) }] })).history[0].findings[0].note
  assert.equal(ok.length, 200); assert.ok(!ok.endsWith('…'), 'a note of exactly 200 characters is kept as is')
})

test('a malformed answer is still an error and writes nothing to stdout: a bad answer value, a non-string note, a missing id, unreadable input', () => {
  const bad = run({ history: history(), answers: [{ id: 'R1-1', answer: 'maybe' }] })
  assert.equal(bad.status, 1); assert.equal(bad.stdout, ''); assert.match(bad.stderr, /fix, accept, defer/)
  const note = run({ history: history(), answers: [{ id: 'R1-1', answer: 'accept', note: 42 }] })
  assert.equal(note.status, 1); assert.match(note.stderr, /note/)
  const noId = run({ history: history(), answers: [{ answer: 'accept' }] })
  assert.equal(noId.status, 1); assert.match(noId.stderr, /id/)
  const junk = run('not json')
  assert.equal(junk.status, 1); assert.equal(junk.stdout, '')
})

test('end to end: apply, then fold, then log: the human answer reaches history.jsonl as accepted and the row still validates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-answers-'))
  spawnSync('git', ['init', '-q'], { cwd: dir })
  fs.mkdirSync(path.join(dir, '.claude', 'reviewer'), { recursive: true })
  const applied = out(run({ history: history(), answers: [{ id: 'R1-1', answer: 'accept', note: 'owned by platform' }] }))
  const last = applied.history[applied.history.length - 1].findings
  const folded = spawnSync('node', [FOLD], { input: JSON.stringify(last), encoding: 'utf8' })
  assert.equal(folded.status, 0, folded.stderr)
  const rows = JSON.parse(folded.stdout).findings
  const logged = spawnSync('node', [LOG, '--change', 'openspec/changes/x', '--source', 'spec-dual', '--round', '2'], { input: JSON.stringify(rows), encoding: 'utf8', cwd: dir })
  assert.equal(logged.status, 0, logged.stderr)
  const written = fs.readFileSync(path.join(dir, '.claude', 'reviewer', 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(written.find((x) => /Rollback owner undefined/.test(x.title)).outcome, 'accepted')
  assert.equal(written.find((x) => /Typo/.test(x.title)).outcome, 'fixed')
  for (const x of written) assert.deepEqual(validateHistoryRow(x), [])
})
