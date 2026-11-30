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
  const r = run({ history: history(), answers: [{ id: 'R1-1', answer: 'accept', decided_by: 'human' }] })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  assert.deepEqual(o.history[0].findings.map((f) => f.outcome), ['accepted', 'escalated', 'fixed'])
  assert.deepEqual(o.history[1].findings.map((f) => f.outcome), ['accepted', 'fixed'])
  assert.equal(o.settled, 2)
  // nothing but the outcome and the decision changed
  const { decided_by, ...rest } = o.history[0].findings[0]
  assert.equal(decided_by, 'human')
  assert.deepEqual({ ...rest, outcome: 'escalated' }, history()[0].findings[0])
})

test('fix settles to fixed; defer leaves the row escalated (it is still waiting on the human)', () => {
  const o = out(run({ history: history(), answers: [{ id: 'R1-1', answer: 'fix', decided_by: 'human' }, { id: 'R1-2', answer: 'defer', decided_by: 'human' }] }))
  assert.deepEqual(o.history[0].findings.map((f) => f.outcome), ['fixed', 'escalated', 'fixed'])
  assert.deepEqual(o.history[1].findings.map((f) => f.outcome), ['fixed', 'fixed'])
  assert.equal(o.settled, 2)
})

test('a note is attached to the settled rows only', () => {
  const o = out(run({ history: history(), answers: [{ id: 'R1-1', answer: 'accept', decided_by: 'human', note: 'rollback is owned by platform, tracked in ONE-190' }] }))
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
  const o = out(run({ history: h, answers: [{ id: 'R1-1', answer: 'accept', decided_by: 'human', note: 'kept as is' }] }))
  assert.equal(o.history[0].findings[0].outcome, 'fixed')
  assert.equal(o.history[0].findings[0].note, undefined)
  assert.equal(o.history[1].findings[0].outcome, 'accepted')
  assert.equal(o.settled, 1)
})

test('an answer that reaches no row (a gate-regression id is not a finding root) is reported, not fatal: the other answers still settle', () => {
  const r = run({ history: history(), answers: [{ id: 'gate:validate: invalid frontmatter', answer: 'defer', decided_by: 'human' }, { id: 'R1-1', answer: 'accept', decided_by: 'human' }, { id: 'R9-9', answer: 'fix', decided_by: 'human' }] })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  assert.deepEqual(o.unmatched, ['gate:validate: invalid frontmatter', 'R9-9'])
  assert.equal(o.settled, 2); assert.deepEqual(o.history[0].findings.map((f) => f.outcome), ['accepted', 'escalated', 'fixed'])
  assert.match(r.stderr, /gate:validate: invalid frontmatter/); assert.match(r.stderr, /R9-9/)
  const none = out(run({ history: history(), answers: [] }))
  assert.deepEqual(none.unmatched, [], 'no answers, nothing unmatched')
})

test('a history without any root (an older workflow) settles nothing and reports every answer as unmatched instead of failing', () => {
  const r = run({ history: [{ round: 1, findings: [{ ...F('x', 'R1-1', 'escalated'), root: undefined }] }], answers: [{ id: 'R1-1', answer: 'accept', decided_by: 'human' }] })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  assert.deepEqual(o.unmatched, ['R1-1']); assert.equal(o.settled, 0); assert.equal(o.history[0].findings[0].outcome, 'escalated')
})

test('a note over 200 characters is cut to 200 (ending in an ellipsis) and reported, so one long note cannot discard the answers', () => {
  const r = run({ history: history(), answers: [{ id: 'R1-1', answer: 'accept', decided_by: 'human', note: 'x'.repeat(300) }] })
  assert.equal(r.status, 0, r.stderr)
  const n = out(r).history[0].findings[0].note
  assert.equal(n.length, 200); assert.ok(n.endsWith('…')); assert.match(r.stderr, /R1-1/); assert.match(r.stderr, /note/)
  const ok = out(run({ history: history(), answers: [{ id: 'R1-1', answer: 'accept', decided_by: 'human', note: 'y'.repeat(200) }] })).history[0].findings[0].note
  assert.equal(ok.length, 200); assert.ok(!ok.endsWith('…'), 'a note of exactly 200 characters is kept as is')
})

test('a malformed answer is still an error and writes nothing to stdout: a bad answer value, a non-string note, a missing id, unreadable input', () => {
  const bad = run({ history: history(), answers: [{ id: 'R1-1', answer: 'maybe', decided_by: 'human' }] })
  assert.equal(bad.status, 1); assert.equal(bad.stdout, ''); assert.match(bad.stderr, /fix, accept, defer/)
  const note = run({ history: history(), answers: [{ id: 'R1-1', answer: 'accept', decided_by: 'human', note: 42 }] })
  assert.equal(note.status, 1); assert.match(note.stderr, /note/)
  const noId = run({ history: history(), answers: [{ answer: 'accept', decided_by: 'human' }] })
  assert.equal(noId.status, 1); assert.match(noId.stderr, /id/)
  const junk = run('not json')
  assert.equal(junk.status, 1); assert.equal(junk.stdout, '')
})

test('end to end: apply, then fold, then log: the human answer reaches history.jsonl as accepted and the row still validates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-answers-'))
  spawnSync('git', ['init', '-q'], { cwd: dir })
  fs.mkdirSync(path.join(dir, '.claude', 'reviewer'), { recursive: true })
  const applied = out(run({ history: history(), answers: [{ id: 'R1-1', answer: 'accept', decided_by: 'human', note: 'owned by platform' }] }))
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

// --- decided_by (required) and followed_recommendation (human only; an override needs a note)
const A = (id, answer, extra = {}) => ({ id, answer, decided_by: 'human', ...extra })

test('decided_by is required on every answer, defer and a gate-regression id included: a missing one is an error naming the answer, nothing on stdout', () => {
  for (const answers of [
    [{ id: 'R1-1', answer: 'accept' }],
    [A('R1-1', 'fix'), { id: 'R1-2', answer: 'defer' }],
    [A('R1-1', 'fix'), { id: 'gate:validate: invalid frontmatter', answer: 'defer' }],
  ]) {
    const r = run({ history: history(), answers })
    assert.equal(r.status, 1, JSON.stringify(answers)); assert.equal(r.stdout, '')
    assert.match(r.stderr, /decided_by/); assert.match(r.stderr, /R1-2|R1-1|gate:validate/, 'the answer is named')
  }
})

test('the decision rules reject a bad decider, an assistant that "followed", a non-boolean, and an override with no (or a blank) note', () => {
  const bad = [
    [A('R1-1', 'accept', { decided_by: 'owner' }), /decided_by/],
    [A('R1-1', 'accept', { decided_by: 'assistant', followed_recommendation: true }), /followed_recommendation.*human/],
    [A('R1-1', 'accept', { followed_recommendation: 'yes' }), /followed_recommendation/],
    [A('R1-1', 'accept', { followed_recommendation: false }), /note.*required/],
    [A('R1-1', 'accept', { followed_recommendation: false, note: '   ' }), /note.*required/],
  ]
  for (const [a, re] of bad) { const r = run({ history: history(), answers: [a] }); assert.equal(r.status, 1, JSON.stringify(a)); assert.match(r.stderr, re); assert.equal(r.stdout, '') }
  const ok = run({ history: history(), answers: [A('R1-1', 'accept', { followed_recommendation: false, note: 'a total bound is cheaper' }), { id: 'R1-2', answer: 'fix', decided_by: 'assistant' }, A('R1-3', 'defer', { followed_recommendation: true })] })
  assert.equal(ok.status, 0, ok.stderr)
})

test('the override-needs-a-note rule looks at the note as given: a long override note is cut and kept, not rejected', () => {
  const r = run({ history: history(), answers: [A('R1-1', 'accept', { followed_recommendation: false, note: 'x'.repeat(300) })] })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(out(r).history[0].findings[0].note.length, 200)
})

test('the override-needs-a-note rule reads the note as given: a whitespace-only note is no reason however long, and cutting it to 200 characters cannot make it one', () => {
  const r = run({ history: history(), answers: [A('R1-1', 'accept', { followed_recommendation: false, note: ' '.repeat(300) })] })
  assert.equal(r.status, 1, 'a cut note would end in an ellipsis and look like a reason'); assert.match(r.stderr, /note.*required/)
})
test('each settled row gets the decider and the recommendation flag of its own answer; a deferred row and an unanswered row get neither', () => {
  const o = out(run({ history: history(), answers: [
    A('R1-1', 'accept', { followed_recommendation: false, note: 'out of scope here' }),
    { id: 'R1-2', answer: 'defer', decided_by: 'human', followed_recommendation: true },
  ] }))
  const [r1a, r1b, r1c] = o.history[0].findings, [r2a] = o.history[1].findings
  for (const f of [r1a, r2a]) { assert.equal(f.outcome, 'accepted'); assert.equal(f.decided_by, 'human'); assert.equal(f.followed_recommendation, false); assert.equal(f.note, 'out of scope here') }
  assert.equal(r1b.outcome, 'escalated'); assert.ok(!('decided_by' in r1b) && !('followed_recommendation' in r1b), 'defer settles nothing, so it records no decision on the row')
  assert.ok(!('decided_by' in r1c), 'an already-fixed row is not touched')
  const two = out(run({ history: history(), answers: [A('R1-1', 'fix', { followed_recommendation: true }), { id: 'R1-2', answer: 'fix', decided_by: 'assistant' }] }))
  assert.equal(two.history[0].findings[0].decided_by, 'human'); assert.equal(two.history[0].findings[0].followed_recommendation, true)
  assert.equal(two.history[0].findings[1].decided_by, 'assistant'); assert.ok(!('followed_recommendation' in two.history[0].findings[1]))
})

test('end to end with decisions: apply, fold, log; the stored rows carry who decided and whether the recommendation was followed, and validate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-answers-dec-'))
  spawnSync('git', ['init', '-q'], { cwd: dir })
  const applied = out(run({ history: history(), answers: [A('R1-1', 'accept', { followed_recommendation: false, note: 'out of scope here' }), { id: 'R1-2', answer: 'fix', decided_by: 'assistant' }] }))
  const last = applied.history[0].findings
  const folded = spawnSync('node', [FOLD], { input: JSON.stringify(last), encoding: 'utf8' })
  assert.equal(folded.status, 0, folded.stderr)
  const logged = spawnSync('node', [LOG, '--change', 'openspec/changes/x', '--source', 'spec-dual', '--round', '1'], { input: JSON.stringify(JSON.parse(folded.stdout).findings), encoding: 'utf8', cwd: dir })
  assert.equal(logged.status, 0, logged.stderr)
  assert.doesNotMatch(logged.stderr, /rejected/)
  const written = fs.readFileSync(path.join(dir, '.claude', 'reviewer', 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const acc = written.find((x) => /rollback owner/i.test(x.title)), fx = written.find((x) => /Stale path/.test(x.title))
  assert.deepEqual([acc.outcome, acc.decided_by, acc.followed_recommendation, acc.note], ['accepted', 'human', false, 'out of scope here'])
  assert.deepEqual([fx.outcome, fx.decided_by, 'followed_recommendation' in fx], ['fixed', 'assistant', false])
  for (const x of written) assert.deepEqual(validateHistoryRow(x), [])
})
