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

// --- decided_by (required) and stance (human only; overriding the recommendation needs a note)
const A = (id, answer, extra = {}) => ({ id, answer, decided_by: 'human', ...extra })



test('the override-needs-a-note rule looks at the note as given: a long override note is cut and kept, not rejected', () => {
  const r = run({ history: history(), answers: [A('R1-1', 'accept', { stance: 'overrode', note: 'x'.repeat(300) })] })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(out(r).history[0].findings[0].note.length, 200)
})

test('each settled row gets the decider and the recommendation flag of its own answer; a deferred row and an unanswered row get neither', () => {
  const o = out(run({ history: history(), answers: [
    A('R1-1', 'accept', { stance: 'overrode', note: 'out of scope here' }),
    { id: 'R1-2', answer: 'defer', decided_by: 'human', stance: 'agreed' },
  ] }))
  const [r1a, r1b, r1c] = o.history[0].findings, [r2a] = o.history[1].findings
  for (const f of [r1a, r2a]) { assert.equal(f.outcome, 'accepted'); assert.equal(f.decided_by, 'human'); assert.equal(f.stance, 'overrode'); assert.equal(f.note, 'out of scope here') }
  assert.equal(r1b.outcome, 'escalated'); assert.ok(!('decided_by' in r1b) && !('stance' in r1b), 'defer settles nothing, so it records no decision on the row')
  assert.ok(!('decided_by' in r1c), 'an already-fixed row is not touched')
  const two = out(run({ history: history(), answers: [A('R1-1', 'fix', { stance: 'agreed' }), { id: 'R1-2', answer: 'fix', decided_by: 'assistant' }] }))
  assert.equal(two.history[0].findings[0].decided_by, 'human'); assert.equal(two.history[0].findings[0].stance, 'agreed')
  assert.equal(two.history[0].findings[1].decided_by, 'assistant'); assert.ok(!('stance' in two.history[0].findings[1]))
})

test('end to end with decisions: apply, fold, log; the stored rows carry who decided and whether the recommendation was followed, and validate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-answers-dec-'))
  spawnSync('git', ['init', '-q'], { cwd: dir })
  const applied = out(run({ history: history(), answers: [A('R1-1', 'accept', { stance: 'overrode', note: 'out of scope here' }), { id: 'R1-2', answer: 'fix', decided_by: 'assistant' }] }))
  const last = applied.history[0].findings
  const folded = spawnSync('node', [FOLD], { input: JSON.stringify(last), encoding: 'utf8' })
  assert.equal(folded.status, 0, folded.stderr)
  const logged = spawnSync('node', [LOG, '--change', 'openspec/changes/x', '--source', 'spec-dual', '--round', '1'], { input: JSON.stringify(JSON.parse(folded.stdout).findings), encoding: 'utf8', cwd: dir })
  assert.equal(logged.status, 0, logged.stderr)
  assert.doesNotMatch(logged.stderr, /rejected/)
  const written = fs.readFileSync(path.join(dir, '.claude', 'reviewer', 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const acc = written.find((x) => /rollback owner/i.test(x.title)), fx = written.find((x) => /Stale path/.test(x.title))
  assert.deepEqual([acc.outcome, acc.decided_by, acc.stance, acc.note], ['accepted', 'human', 'overrode', 'out of scope here'])
  assert.deepEqual([fx.outcome, fx.decided_by, 'stance' in fx], ['fixed', 'assistant', false])
  for (const x of written) assert.deepEqual(validateHistoryRow(x), [])
})

// --- one malformed answer is rejected on its own; the others still settle
const GATE_ID = 'gate:validate: invalid frontmatter'
const GOOD = A('R1-2', 'fix', { stance: 'agreed' })
const MALFORMED = [
  ['a bad answer value', { id: 'R1-1', answer: 'maybe', decided_by: 'human' }, /fix, accept, defer/],
  ['a non-string note', { id: 'R1-1', answer: 'accept', decided_by: 'human', note: 42 }, /note/],
  ['a missing decided_by (a fix)', { id: 'R1-1', answer: 'fix' }, /decided_by.*required/],
  ['a missing decided_by (a defer)', { id: 'R1-1', answer: 'defer' }, /decided_by.*required/],
  ['a missing decided_by (a gate-regression id)', { id: GATE_ID, answer: 'defer' }, /decided_by.*required/],
  ['a decided_by that is neither human nor assistant', { id: 'R1-1', answer: 'accept', decided_by: 'owner' }, /decided_by/],
  ['an assistant with a stance (it is acting on its own recommendation)', { id: 'R1-1', answer: 'fix', decided_by: 'assistant', stance: 'agreed' }, /stance.*human/],
  ['an accept decided by the assistant (accepting a real issue is the user\'s call)', { id: 'R1-1', answer: 'accept', decided_by: 'assistant', note: 'low value' }, /accept.*human/],
  ['a stance that is not agreed, deferred or overrode', { id: 'R1-1', answer: 'fix', decided_by: 'human', stance: 'maybe', note: 'x' }, /stance.*agreed, deferred, overrode/],
  ['the old followed_recommendation field (replaced by stance, and never silently ignored)', { id: 'R1-1', answer: 'fix', decided_by: 'human', followed_recommendation: true }, /followed_recommendation.*replaced by stance/],
  ['an override with no note', { id: 'R1-1', answer: 'fix', decided_by: 'human', stance: 'overrode' }, /note.*required/],
  ['an override whose note is whitespace only, however long (cutting it to 200 characters would make it look like a reason)', { id: 'R1-1', answer: 'fix', decided_by: 'human', stance: 'overrode', note: ' '.repeat(300) }, /note.*required/],
]

test('a malformed answer is rejected on its own: named with its reason, its rows stay as the workflow left them, every other answer still settles, and the exit is 0 (finish-spec-dual decides what counts as a failure)', () => {
  for (const [what, bad, re] of MALFORMED) {
    const r = run({ history: history(), answers: [bad, GOOD] })
    assert.equal(r.status, 0, `${what}: ${r.stderr}`)
    const o = out(r)
    assert.equal(o.rejected.length, 1, what)
    assert.match(o.rejected[0].reason, re, what)
    assert.equal(o.rejected[0].id, bad.id, what)
    assert.equal(o.settled, 1, `${what}: the good answer settled`)
    assert.equal(o.history[0].findings[1].outcome, 'fixed', `${what}: R1-2 was fixed`)
    assert.equal(o.history[0].findings[0].outcome, 'escalated', `${what}: the rejected answer's row is untouched`)
    assert.ok(!('decided_by' in o.history[0].findings[0]) && !('note' in o.history[0].findings[0]), `${what}: no half-applied decision`)
    assert.match(r.stderr, /rejected/, `${what}: named on stderr`)
  }
})

test('an answer with no id cannot be named: it is rejected by its position, and the others still settle', () => {
  const r = run({ history: history(), answers: [{ answer: 'accept', decided_by: 'human' }, GOOD] })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  assert.equal(o.settled, 1); assert.equal(o.rejected.length, 1); assert.equal(o.rejected[0].id, null); assert.equal(o.rejected[0].index, 0); assert.match(o.rejected[0].reason, /id/)
  const notObject = out(run({ history: history(), answers: ['accept', null, GOOD] }))
  assert.equal(notObject.settled, 1); assert.deepEqual(notObject.rejected.map((x) => x.index), [0, 1])
})

test('`valid` lists exactly the answers that were kept (as given), a defer and an unmatched id included, so the run record counts what was applied', () => {
  const kept = [GOOD, A('R1-1', 'defer'), A(GATE_ID, 'defer')]
  const o = out(run({ history: history(), answers: [{ id: 'R1-9', answer: 'fix' }, ...kept, { id: 'R1-3', answer: 'maybe', decided_by: 'human' }] }))
  assert.deepEqual(o.valid, kept)
  assert.deepEqual(o.rejected.map((x) => x.id), ['R1-9', 'R1-3'])
  assert.deepEqual(o.unmatched, [GATE_ID])
})

test('an answer named after an Object property (toString, constructor, __proto__) is not an answer', () => {
  for (const word of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    const o = out(run({ history: history(), answers: [{ id: 'R1-1', answer: word, decided_by: 'human' }, GOOD] }))
    assert.equal(o.rejected.length, 1, word); assert.match(o.rejected[0].reason, /fix, accept, defer/, word)
    assert.equal(o.history[0].findings[0].outcome, 'escalated', word)
  }
})
test('nothing wrong with the answers but unreadable input is still fatal: exit 1, nothing on stdout', () => {
  for (const input of ['not json', { history: history() }, { history: history(), answers: 'accept' }, { answers: [] }]) {
    const r = run(input)
    assert.equal(r.status, 1, JSON.stringify(input).slice(0, 60)); assert.equal(r.stdout, '')
  }
})

test('only an accept needs a human: the assistant may still fix or defer on its own, and a human may accept', () => {
  const o = out(run({ history: history(), answers: [{ id: 'R1-1', answer: 'fix', decided_by: 'assistant', note: 'applied' }, { id: 'R1-2', answer: 'defer', decided_by: 'assistant' }] }))
  assert.deepEqual(o.rejected, []); assert.equal(o.history[0].findings[0].decided_by, 'assistant')
  const h = out(run({ history: history(), answers: [A('R1-1', 'accept')] }))
  assert.deepEqual(h.rejected, []); assert.equal(h.history[0].findings[0].outcome, 'accepted')
})

test('a human who deferred (could not judge) and let the assistant\'s accept stand: the accept is still the human\'s, and the stance says it was not their judgement', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'accept', { stance: 'deferred' })] }))
  assert.deepEqual(o.rejected, [])
  const f = o.history[0].findings[0]
  assert.deepEqual([f.outcome, f.decided_by, f.stance], ['accepted', 'human', 'deferred'])
})

test('two answers for one id: the last one settles the row, the warnings name the one it replaced, and `valid` keeps only the one that counted', () => {
  // real gap: a changed mind was dropped silently and the run record counted both answers
  const r = run({ history: history(), answers: [A('R1-1', 'fix', { stance: 'agreed' }), A('R1-2', 'defer'), A('R1-1', 'accept', { stance: 'overrode', note: 'changed my mind' })] })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  const f = o.history[0].findings[0]
  assert.deepEqual([f.outcome, f.decided_by, f.stance, f.note], ['accepted', 'human', 'overrode', 'changed my mind'])
  assert.deepEqual(o.history[1].findings[0].outcome, 'accepted', 'the same root in the other round follows the effective answer')
  assert.ok(o.warnings.some((w) => /answer #0 for R1-1 \(fix\) was replaced by the later answer #2 \(accept\)/.test(w)), JSON.stringify(o.warnings))
  assert.equal(o.warnings.filter((w) => /was replaced/.test(w)).length, 1, JSON.stringify(o.warnings))
  assert.deepEqual(o.valid.map((a) => [a.id, a.answer]), [['R1-2', 'defer'], ['R1-1', 'accept']], 'the replaced answer is not counted')
  assert.deepEqual(o.rejected, [], 'a replaced answer is not a rejected one')
})

test('three answers for one id name both replaced answers, and the last one still wins', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix'), A('R1-1', 'defer'), A('R1-1', 'accept')] }))
  assert.equal(o.history[0].findings[0].outcome, 'accepted')
  assert.equal(o.warnings.filter((w) => /was replaced by the later answer/.test(w)).length, 2, JSON.stringify(o.warnings))
  assert.equal(o.valid.length, 1)
})

test('a later answer that is itself rejected does not replace an earlier good one', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix'), A('R1-1', 'accept', { decided_by: 'assistant' })] }))
  assert.equal(o.history[0].findings[0].outcome, 'fixed')
  assert.equal(o.rejected.length, 1)
  assert.ok(!o.warnings.some((w) => /was replaced/.test(w)), JSON.stringify(o.warnings))
  assert.deepEqual(o.valid.map((a) => a.answer), ['fix'])
})

test('answers for different ids never replace each other', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix'), A('R1-2', 'accept')] }))
  assert.ok(!o.warnings.some((w) => /was replaced/.test(w)), JSON.stringify(o.warnings))
  assert.equal(o.valid.length, 2)
})

// --- questions: what was asked, so a question is one row of questions.jsonl instead of N history rows
const Q = (id, ids, extra = {}) => ({
  id, header: 'h', question: `which way for ${ids.join(', ')}?`,
  options: [{ label: 'Do it (Recommended)', description: 'costs a day.' }, { label: 'Skip it', description: 'leaves the gap.' }, { label: '我判斷不了,照你的推薦', description: '交給你決定。' }],
  chosen: 'Do it (Recommended)', ids, ...extra,
})

test('a question comes back as one row: its text, the options as asked (label and description), the label chosen, the finding ids it covered and how many history rows its answers settled', () => {
  const q = Q('Q1', ['R1-1', 'R1-2'])
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix', { stance: 'agreed' }), A('R1-2', 'fix', { stance: 'agreed' })], questions: [{ ...q, preview: 'dropped', options: q.options.map((x) => ({ ...x, extra: 1 })) }] }))
  assert.deepEqual(o.rejected_questions, [])
  assert.equal(o.questions.length, 1)
  assert.deepEqual(o.questions[0], { id: 'Q1', header: 'h', question: 'which way for R1-1, R1-2?', options: q.options, chosen: 'Do it (Recommended)', ids: ['R1-1', 'R1-2'], settled_rows: 3, seq: 1, checks: ['dismiss-option'] })   // the fixture has no fixed dismiss option
})

test('the user\'s own words are a valid choice only with typed: true, and are kept as typed', () => {
  const ok = out(run({ history: history(), answers: [A('R1-1', 'fix')], questions: [Q('Q1', ['R1-1'], { chosen: 'fix it in tasks.md only', typed: true })] }))
  assert.deepEqual(ok.rejected_questions, []); assert.equal(ok.questions[0].typed, true); assert.equal(ok.questions[0].chosen, 'fix it in tasks.md only')
  const bad = out(run({ history: history(), answers: [A('R1-1', 'fix')], questions: [Q('Q1', ['R1-1'], { chosen: 'Do it' })] }))
  assert.equal(bad.questions.length, 0)
  assert.match(bad.rejected_questions[0].reason, /chosen.*none of the option labels.*typed: true/)
  assert.ok(!('typed' in out(run({ history: history(), answers: [], questions: [Q('Q1', ['R1-1'])] })).questions[0]), 'no typed key when the user picked an option')
})

test('a malformed question is rejected alone with its id, index and reason; the good ones are kept and every answer still settles', () => {
  const noText = { ...Q('Q2', ['R1-2']), question: ' ' }
  const oneOption = { ...Q('Q3', ['R1-2']), options: [{ label: 'only' }], chosen: 'only' }
  const noLabel = { ...Q('Q4', ['R1-2']), options: [{ description: 'x' }, { label: 'b' }] }
  const noIds = { ...Q('Q5', ['R1-2']), ids: [] }
  const badIds = { ...Q('Q6', ['R1-2']), ids: ['R1-2', 7] }
  const noChosen = { ...Q('Q7', ['R1-2']), chosen: undefined }
  const noId = { ...Q('', ['R1-2']) }
  const dup = Q('Q1', ['R1-2'])
  const r = run({ history: history(), answers: [A('R1-1', 'fix'), A('R1-2', 'fix')], questions: [Q('Q1', ['R1-1']), noText, oneOption, noLabel, noIds, badIds, noChosen, noId, dup, 'nope'] })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  assert.deepEqual(o.questions.map((x) => x.id), ['Q1'])
  assert.deepEqual(o.rejected_questions.map((x) => x.index), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual(o.rejected_questions.map((x) => x.id), ['Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7', null, 'Q1', null])
  const why = o.rejected_questions.map((x) => x.reason)
  assert.match(why[0], /text of the question/); assert.match(why[1], /at least two/); assert.match(why[2], /label/); assert.match(why[3], /ids/); assert.match(why[4], /ids/); assert.match(why[5], /chosen/); assert.match(why[6], /needs an id/); assert.match(why[7], /used twice/); assert.match(why[8], /object/)
  assert.equal(o.settled, 3, 'a bad question never costs an answer')
  assert.ok(o.warnings.some((w) => /question Q2 rejected and not recorded/.test(w)), JSON.stringify(o.warnings))
})

test('settled_rows counts only what the answers that took effect settled: a replaced answer and a deferred one settle nothing', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix'), A('R1-1', 'defer'), A('R1-2', 'defer')], questions: [Q('Q1', ['R1-1', 'R1-2'])] }))
  assert.equal(o.questions[0].settled_rows, 0)
  const p = out(run({ history: history(), answers: [A('R1-1', 'defer'), A('R1-1', 'accept')], questions: [Q('Q1', ['R1-1'])] }))
  assert.equal(p.questions[0].settled_rows, 2)
})

test('a question asked twice about one finding is two rows: nothing is deduped by finding', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix'), A('R1-1', 'accept')], questions: [Q('Q1', ['R1-1']), Q('Q2', ['R1-1'], { chosen: 'Skip it' })] }))
  assert.deepEqual(o.questions.map((x) => x.id), ['Q1', 'Q2'])
})

test('omission is loud: a human answer no question covers, and a question naming an id nobody answered, are both said in the warnings (never a rejection)', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix'), A('R1-2', 'fix'), { id: 'R1-3', answer: 'fix', decided_by: 'assistant' }], questions: [Q('Q1', ['R1-1', 'R9-9'])] }))
  assert.deepEqual(o.rejected, []); assert.deepEqual(o.rejected_questions, [])
  assert.ok(o.warnings.some((w) => /answer for R1-2 was the user's but no question records it/.test(w)), JSON.stringify(o.warnings))
  assert.ok(!o.warnings.some((w) => /R1-3.*no question/.test(w)), 'an assistant\'s own answer was not asked, so it needs no question')
  assert.ok(o.warnings.some((w) => /question Q1 names R9-9, which no answer settled/.test(w)), JSON.stringify(o.warnings))
  const none = out(run({ history: history(), answers: [A('R1-1', 'fix')] }))
  assert.ok(none.warnings.some((w) => /answer for R1-1 was the user's but no question records it/.test(w)), 'no questions at all is the same omission')
  assert.deepEqual(none.questions, []); assert.deepEqual(none.rejected_questions, [])
})

test('questions that is not a list is reported as one rejection and the answers still settle', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix')], questions: 'Q1' }))
  assert.equal(o.rejected_questions.length, 1); assert.match(o.rejected_questions[0].reason, /questions must be a list/)
  assert.equal(o.settled, 2)
})

test('a finding id listed twice in one question is kept once, and its rows are counted once', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix')], questions: [Q('Q1', ['R1-1', 'R1-1'])] }))
  assert.deepEqual(o.questions[0].ids, ['R1-1']); assert.equal(o.questions[0].settled_rows, 2)
})

// --- dismiss: "this is not a real issue", the label a reviewer's precision is measured from
test('a human dismiss settles every row of the root as dismissed and carries the decider, the stance and the note', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'dismiss', { stance: 'overrode', note: "chose: This isn't a real issue" })] }))
  assert.deepEqual(o.rejected, [])
  for (const f of [o.history[0].findings[0], o.history[1].findings[0]]) assert.deepEqual([f.outcome, f.decided_by, f.stance, f.note], ['dismissed', 'human', 'overrode', "chose: This isn't a real issue"])
  assert.equal(o.history[0].findings[1].outcome, 'escalated'); assert.equal(o.settled, 2)
  assert.deepEqual(o.valid.map((a) => a.answer), ['dismiss'])
  const agreed = out(run({ history: history(), answers: [A('R1-1', 'dismiss', { stance: 'agreed' })] }))
  assert.equal(agreed.history[0].findings[0].stance, 'agreed'); assert.deepEqual(agreed.rejected, [])
})

test('an assistant cannot dismiss: the answer is rejected alone, its row stays escalated and the other answers still settle', () => {
  const r = run({ history: history(), answers: [{ id: 'R1-1', answer: 'dismiss', decided_by: 'assistant' }, A('R1-2', 'fix')] })
  assert.equal(r.status, 0, r.stderr)
  const o = out(r)
  assert.equal(o.rejected.length, 1); assert.match(o.rejected[0].reason, /dismiss.*user.*human/)
  assert.equal(o.history[0].findings[0].outcome, 'escalated'); assert.equal(o.history[0].findings[1].outcome, 'fixed')
})

test('a dismissal that overrides the recommendation still needs its note, like any override', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'dismiss', { stance: 'overrode' })] }))
  assert.equal(o.rejected.length, 1); assert.match(o.rejected[0].reason, /note/)
})

test('a dismissal of a gate id reaches no row: reported as unmatched, counted, not an error', () => {
  const o = out(run({ history: history(), answers: [A('gate:validate: x', 'dismiss', { stance: 'agreed' })] }))
  assert.deepEqual(o.unmatched, ['gate:validate: x']); assert.deepEqual(o.rejected, []); assert.equal(o.valid.length, 1)
})

// --- order and batch: where in the run a question came, and which AskUserQuestion call it was asked in (for approval fatigue)
test('seq is the position the question was given in, counting from 1, and a rejected neighbour does not renumber it', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix'), A('R1-2', 'fix')], questions: [Q('Q1', ['R1-1']), { ...Q('Q2', ['R1-2']), chosen: 'nope' }, Q('Q3', ['R1-2'])] }))
  assert.deepEqual(o.questions.map((x) => [x.id, x.seq]), [['Q1', 1], ['Q3', 3]])
})

test('call is the number of the AskUserQuestion call the question was asked in; it is kept as given and a missing one is one warning that names the questions', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix'), A('R1-2', 'fix')], questions: [Q('Q1', ['R1-1'], { call: 1 }), Q('Q2', ['R1-2'], { call: 2 }), Q('Q3', ['R1-2'])] }))
  assert.deepEqual(o.questions.map((x) => x.call), [1, 2, undefined])
  assert.ok(!('call' in o.questions[2]), 'no call key when none was given')
  const w = o.warnings.filter((x) => /no call number/.test(x))
  assert.equal(w.length, 1, JSON.stringify(o.warnings)); assert.match(w[0], /Q3/); assert.ok(!/Q1|Q2/.test(w[0]))
  assert.deepEqual(o.rejected_questions, [])
  const none = out(run({ history: history(), answers: [A('R1-1', 'fix')], questions: [Q('Q1', ['R1-1'], { call: 1 })] }))
  assert.ok(!none.warnings.some((x) => /no call number/.test(x)))
})

test('a call that is not a positive whole number rejects that question alone', () => {
  for (const bad of [0, -1, 1.5, '2', true, null]) {
    const o = out(run({ history: history(), answers: [A('R1-1', 'fix')], questions: [Q('Q1', ['R1-1'], { call: bad })] }))
    assert.equal(o.questions.length, 0, JSON.stringify(bad)); assert.match(o.rejected_questions[0].reason, /call.*positive whole number/, JSON.stringify(bad))
    assert.equal(o.settled, 2, 'the answer still settles')
  }
})

test('settling a row keeps the fixer\'s disposition on it: the answer adds a decision, it does not erase what the fixer judged', () => {
  const h = history(); h[0].findings[0].disposition = 'bogus'; h[1].findings[0].disposition = 'bogus'
  const o = out(run({ history: h, answers: [A('R1-1', 'dismiss', { stance: 'agreed' })] }))
  for (const f of [o.history[0].findings[0], o.history[1].findings[0]]) assert.deepEqual([f.outcome, f.disposition, f.decided_by], ['dismissed', 'bogus', 'human'])
})

// --- stance must agree with what the user actually picked, read off the question: the (Recommended) option is agreed, the fixed
// "I can't judge this" option is deferred, anything else (another option, or their own words) is overrode. The assistant fills the
// stance by hand, so the script checks it against the choice instead of trusting it.
const REC = 'Do it (Recommended)', SKIP = 'Skip it', JUDGE = '我判斷不了,照你的推薦'
const askedWith = (chosen, extra = {}) => Q('Q1', ['R1-1'], { chosen, ...extra })
const onlyAnswer = (stance, chosen, extra = {}, ans = {}) => out(run({ history: history(), answers: [A('R1-1', 'fix', { stance, ...(stance === 'overrode' ? { note: 'chose: x' } : {}), ...ans })], questions: [askedWith(chosen, extra)] }))

test('a stance that matches the pick is accepted: the recommended option is agreed, the fixed one deferred, any other (or typed words) overrode', () => {
  for (const [stance, chosen, extra] of [['agreed', REC], ['deferred', JUDGE], ['deferred', "I can't judge this, go with your recommendation", { options: [{ label: REC }, { label: SKIP }, { label: "I can't judge this, go with your recommendation" }] }], ['overrode', SKIP], ['overrode', 'my own way', { typed: true }]]) {
    const o = onlyAnswer(stance, chosen, extra)
    assert.deepEqual(o.rejected, [], `${stance} / ${chosen}`); assert.equal(o.history[0].findings[0].outcome, 'fixed'); assert.equal(o.history[0].findings[0].stance, stance)
  }
})

test('a stance that does not match the pick rejects that answer alone: its rows stay escalated, the reason names the question, the pick and what it means, and the other answers still settle', () => {
  const cases = [['deferred', REC, 'agreed'], ['agreed', JUDGE, 'deferred'], ['agreed', SKIP, 'overrode'], ['overrode', REC, 'agreed'], ['deferred', SKIP, 'overrode']]
  for (const [stance, chosen, meant] of cases) {
    const r = run({ history: history(), answers: [A('R1-1', 'fix', { stance, ...(stance === 'overrode' ? { note: 'chose: x' } : {}) }), A('R1-2', 'fix')], questions: [askedWith(chosen)] })
    assert.equal(r.status, 0, r.stderr)
    const o = out(r)
    assert.equal(o.rejected.length, 1, `${stance} vs ${chosen}`); assert.equal(o.rejected[0].id, 'R1-1')
    assert.ok(o.rejected[0].reason.includes('Q1') && o.rejected[0].reason.includes(JSON.stringify(chosen)) && o.rejected[0].reason.includes(`which means ${meant}`) && o.rejected[0].reason.includes(`stance: ${stance}`), o.rejected[0].reason)
    assert.equal(o.history[0].findings[0].outcome, 'escalated'); assert.equal(o.history[1].findings[0].outcome, 'escalated')
    assert.equal(o.history[0].findings[1].outcome, 'fixed', 'the other answer settled')
    assert.deepEqual(o.valid.map((a) => a.id), ['R1-2'])
    assert.equal(o.questions.length, 1, 'what was asked is still recorded')
  }
  const typed = onlyAnswer('agreed', REC, { typed: true })
  assert.equal(typed.rejected.length, 1); assert.match(typed.rejected[0].reason, /their own words/)
})

test('a question that marked no recommendation has nothing to agree with or override: a stance on its answer is rejected, no stance is fine and silent', () => {
  const none = { options: [{ label: 'Fix now' }, { label: 'Not now' }], chosen: 'Not now' }
  const bad = onlyAnswer('overrode', 'Not now', none)
  assert.equal(bad.rejected.length, 1); assert.match(bad.rejected[0].reason, /marked no recommendation/)
  const ok = out(run({ history: history(), answers: [A('R1-1', 'fix')], questions: [askedWith('Not now', none)] }))
  assert.deepEqual(ok.rejected, []); assert.ok(!ok.warnings.some((w) => /no stance/.test(w)), JSON.stringify(ok.warnings))
})

test('an answer with no stance under a question that marked a recommendation is a warning, not a rejection', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix')], questions: [askedWith(REC)] }))
  assert.deepEqual(o.rejected, []); assert.equal(o.history[0].findings[0].outcome, 'fixed')
  assert.ok(o.warnings.some((w) => /answer for R1-1 has no stance although question Q1 marked a recommendation/.test(w)), JSON.stringify(o.warnings))
})

test('only a human answer under a question is checked: an assistant answer, and an answer no question covers, are left alone', () => {
  const o = out(run({ history: history(), answers: [{ id: 'R1-1', answer: 'fix', decided_by: 'assistant' }, A('R1-2', 'fix', { stance: 'deferred' })], questions: [askedWith(REC)] }))
  assert.deepEqual(o.rejected, [], 'R1-1 is the assistant\'s and R1-2 has no question')
  assert.ok(!o.warnings.some((w) => /R1-1 has no stance/.test(w)), 'an assistant\'s answer is not asked, so a missing stance is no omission: '+JSON.stringify(o.warnings))
})

test('a later answer that fails the check replaces nothing: the earlier good answer stands', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix', { stance: 'agreed' }), A('R1-1', 'fix', { stance: 'deferred' })], questions: [askedWith(REC)] }))
  assert.equal(o.rejected.length, 1); assert.equal(o.history[0].findings[0].stance, 'agreed')
  assert.ok(!o.warnings.some((w) => /was replaced/.test(w)), JSON.stringify(o.warnings))
})

test('when two questions cover one id, the last one is the one the answer is checked against', () => {
  const qs = [askedWith(REC), { ...Q('Q2', ['R1-1']), chosen: JUDGE }]
  const ok = out(run({ history: history(), answers: [A('R1-1', 'fix', { stance: 'deferred' })], questions: qs }))
  assert.deepEqual(ok.rejected, [])
  const bad = out(run({ history: history(), answers: [A('R1-1', 'fix', { stance: 'agreed' })], questions: qs }))
  assert.equal(bad.rejected.length, 1); assert.match(bad.rejected[0].reason, /question Q2/)
})

test('a dismissal is read the same way: the dismiss option is overrode unless it was the recommendation, then agreed', () => {
  const DIS = "This isn't a real issue"
  const notRec = out(run({ history: history(), answers: [A('R1-1', 'dismiss', { stance: 'overrode', note: 'chose: x' })], questions: [askedWith(DIS, { options: [{ label: REC }, { label: DIS }, { label: JUDGE }] })] }))
  assert.deepEqual(notRec.rejected, []); assert.equal(notRec.history[0].findings[0].outcome, 'dismissed')
  const rec = out(run({ history: history(), answers: [A('R1-1', 'dismiss', { stance: 'agreed' })], questions: [askedWith(DIS + ' (Recommended)', { options: [{ label: DIS + ' (Recommended)' }, { label: SKIP }, { label: JUDGE }] })] }))
  assert.deepEqual(rec.rejected, [])
  const wrong = out(run({ history: history(), answers: [A('R1-1', 'dismiss', { stance: 'agreed' })], questions: [askedWith(DIS, { options: [{ label: REC }, { label: DIS }, { label: JUDGE }] })] }))
  assert.equal(wrong.rejected.length, 1)
})

test('a question that was itself rejected is not a reference: the answer under it is applied unchecked', () => {
  const o = out(run({ history: history(), answers: [A('R1-1', 'fix', { stance: 'deferred' })], questions: [askedWith('not an option')] }))
  assert.equal(o.questions.length, 0); assert.deepEqual(o.rejected, []); assert.equal(o.history[0].findings[0].outcome, 'fixed')
})

test('a kept question records which question checks it failed (checks), and is kept anyway: the user already answered it', () => {
  const opts = [{ label: 'Platform (Recommended)', description: 'Platform owns it. They are on call. It costs a meeting.' }, { label: 'Feature team', description: 'They own it.' }]
  const r = run({ history: history(), answers: [{ id: 'R1-1', answer: 'accept', decided_by: 'human', stance: 'agreed' }],
    questions: [{ id: 'Q1', question: 'Who owns rollback?', options: opts, chosen: 'Platform (Recommended)', ids: ['R1-1'] },
      { id: 'Q2', question: 'Drift?', options: [{ label: 'Fix', description: 'Fix it.' }, { label: '這不是真的問題', description: 'Drop it.' }], chosen: 'Fix', ids: ['R1-2'] }] })
  assert.equal(r.status, 0, r.stderr)
  const qs = out(r).questions
  assert.equal(qs.length, 2)
  assert.deepEqual(qs[0].checks, ['sentences', 'dismiss-option', 'cant-judge-option'])
  assert.equal('checks' in qs[1], false)
  assert.deepEqual(out(r).rejected_questions, [])
})
