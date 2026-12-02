// node --test plugins/reviewer/tests/fold-findings.test.cjs
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { foldFindings } = require('../scripts/fold-findings.cjs')
const SCRIPT = path.join(__dirname, '..', 'scripts', 'fold-findings.cjs')

const F = (title, location, severity, engine, extra = {}) => ({ title, location, severity, category: 'scope', engine, engines: [engine], ...extra })

test('two engines naming one defect at one location fold (same significant words); engines are unioned; worst severity survives', () => {
  const out = foldFindings([
    F('Goal is not measurable', 'proposal.md:4', 'MEDIUM', 'claude'),
    F('The goal not measurable!', 'proposal.md:4', 'HIGH', 'codex'),
    F('No rollback section', 'design.md:30', 'MEDIUM', 'claude'),
  ])
  assert.equal(out.findings.length, 2)
  const goal = out.findings.find((f) => f.location === 'proposal.md:4')
  assert.equal(goal.severity, 'HIGH'); assert.equal(goal.engine, 'claude'); assert.deepEqual(goal.engines, ['claude', 'codex'])
  assert.equal(out.folded, 1)
})
test('different defects at one location stay apart even when their titles open alike; agreement is never invented', () => {
  const out = foldFindings([
    F('Missing acceptance criteria for upload', 'specs/a/spec.md', 'HIGH', 'claude'),
    F('Missing acceptance criteria for download', 'specs/a/spec.md', 'HIGH', 'codex'),
  ])
  assert.equal(out.findings.length, 2)
  for (const f of out.findings) assert.equal(f.engines.length, 1)
})
test('a shared pattern folds across locations and wordings (normKey); a pattern-less twin at the same location+title joins the pattern group', () => {
  const out = foldFindings([
    F('TAX_RATE used as percent', 'cart.md:3', 'HIGH', 'claude', { pattern: 'TAX_RATE / 100' }),
    F('tax rate divided by 100', 'pricing.md:9', 'MEDIUM', 'codex', { pattern: 'TAX_RATE/100' }),
    F('Goal is not measurable', 'proposal.md:4', 'LOW', 'claude', { pattern: 'measurable goal' }),
    F('Goal is not measurable', 'proposal.md:4', 'LOW', 'codex'),
    F('Goal is not measurable', 'design.md:4', 'LOW', 'codex'),
  ])
  assert.equal(out.findings.length, 3)
  const tax = out.findings.find((f) => f.pattern === 'TAX_RATE / 100')
  assert.deepEqual(tax.engines, ['claude', 'codex']); assert.deepEqual(tax.locations, ['cart.md:3', 'pricing.md:9'])
  const goal = out.findings.find((f) => f.location === 'proposal.md:4')
  assert.deepEqual(goal.engines, ['claude', 'codex'], 'pattern-less twin folded into the pattern group')
})
test('outcome: escalated wins over the others in a fold; engine defaults to claude when missing', () => {
  const out = foldFindings([F('Missing non-goals', 'proposal.md:1', 'HIGH', 'claude', { outcome: 'fixed' }), F('Missing non-goals', 'proposal.md:1', 'LOW', 'codex', { outcome: 'escalated' }), { title: 'x', location: 'a.md', severity: 'LOW' }])
  assert.equal(out.findings.length, 2)
  assert.equal(out.findings[0].outcome, 'escalated')
  assert.equal(out.findings[1].engine, 'claude'); assert.deepEqual(out.findings[1].engines, ['claude'])
})
const DEC = { decided_by: 'human', stance: 'overrode', note: 'a total bound is cheaper than per-field caps' }
test('decision fields travel with the outcome they explain: kept when the folded row keeps its worst member\'s outcome, dropped when an escalated member overrides it', () => {
  const kept = foldFindings([F('Missing non-goals', 'proposal.md:1', 'HIGH', 'claude', { outcome: 'accepted', ...DEC }), F('Missing non-goals', 'proposal.md:1', 'LOW', 'codex', { outcome: 'accepted' })])
  assert.equal(kept.findings[0].outcome, 'accepted')
  assert.equal(kept.findings[0].decided_by, 'human'); assert.equal(kept.findings[0].stance, 'overrode'); assert.equal(kept.findings[0].note, DEC.note)
  const over = foldFindings([F('Missing non-goals', 'proposal.md:1', 'HIGH', 'claude', { outcome: 'accepted', ...DEC }), F('Missing non-goals', 'proposal.md:1', 'LOW', 'codex', { outcome: 'escalated' })])
  assert.equal(over.findings[0].outcome, 'escalated', 'a member still in the human hands keeps the row escalated')
  for (const k of ['decided_by', 'stance', 'note']) assert.ok(!(k in over.findings[0]), `${k} explained an outcome the row no longer has`)
})
const HUM = (extra = {}) => ({ decided_by: 'human', stance: 'agreed', ...extra })
test('members settled by different decisions: one distinct decision survives, conflicting ones leave the row with no decision rather than a mislabel', () => {
  const same = (members) => foldFindings(members.map(([sev, eng, extra]) => F('Missing non-goals', 'proposal.md:1', sev, eng, { outcome: 'fixed', ...extra }))).findings[0]
  // the worst member was settled by the fixer (no decision) and a lower one by the human: the human decision is not lost to member order
  const adopt = same([['HIGH', 'claude', {}], ['MEDIUM', 'codex', HUM({ stance: 'overrode', note: 'a total bound is cheaper' })]])
  assert.deepEqual([adopt.decided_by, adopt.stance, adopt.note], ['human', 'overrode', 'a total bound is cheaper'])
  // the assistant decided the worst member and the human overrode a lower one: no single decider describes the row
  const mixed = same([['HIGH', 'claude', { decided_by: 'assistant', note: 'applied the wording fix' }], ['MEDIUM', 'codex', HUM({ stance: 'overrode', note: 'chose: the other option' })]])
  for (const k of ['decided_by', 'stance', 'note']) assert.ok(!(k in mixed), `${k}: a row built from an assistant decision and a human one must not claim either`)
  // the reverse order must not turn an assistant decision into a human one
  const reverse = same([['HIGH', 'claude', HUM()], ['LOW', 'codex', { decided_by: 'assistant' }]])
  assert.ok(!('decided_by' in reverse), 'a human row that also holds an assistant decision does not claim to be human')
  // no recommendation was marked for either, so only the decider tells them apart
  const noRec = same([['HIGH', 'claude', { decided_by: 'human' }], ['LOW', 'codex', { decided_by: 'assistant' }]])
  assert.ok(!('decided_by' in noRec), 'a human and an assistant decision with no recommendation flag still conflict')
  // same decider but one agreed and one overrode: the stance has no single value
  const split = same([['HIGH', 'claude', HUM()], ['LOW', 'codex', HUM({ stance: 'overrode', note: 'chose: the other option' })]])
  assert.ok(!('stance' in split) && !('decided_by' in split))
  // agreeing decisions stay
  const agree = same([['HIGH', 'claude', HUM({ note: 'one' })], ['LOW', 'codex', HUM({ note: 'two' })]])
  assert.deepEqual([agree.decided_by, agree.stance, agree.note], ['human', 'agreed', 'one'])
})
test('a folded row never carries a decision field the schema would reject: every outcome a fold can produce validates', () => {
  const { validateHistoryRow } = require('../mcp/schema.cjs')
  const base = { v: 3, ts: '2026-11-27T00:00:00Z', change: 'x', source: 'spec-dual', round: 1, run_id: 'r', pattern: null, locations: [{ path: 'proposal.md', line: 1 }] }
  for (const other of ['escalated', 'fixed', 'open', 'residual']) {
    const out = foldFindings([F('Missing non-goals', 'proposal.md:1', 'HIGH', 'claude', { outcome: 'accepted', ...DEC }), F('Missing non-goals', 'proposal.md:1', 'LOW', 'codex', { outcome: other })]).findings[0]
    const row = { ...base, engine: out.engine, engines: out.engines, severity: out.severity, category: out.category, title: out.title, location: out.location, outcome: out.outcome, ...(out.decided_by ? { decided_by: out.decided_by, stance: out.stance, note: out.note } : {}) }
    assert.deepEqual(validateHistoryRow(row), [], `accepted + ${other} → ${out.outcome}`)
  }
})
test('outcome: accepted survives a fold on its own; a folded member still escalated keeps the whole row escalated', () => {
  const alone = foldFindings([F('Missing non-goals', 'proposal.md:1', 'HIGH', 'claude', { outcome: 'accepted' }), F('Missing non-goals', 'proposal.md:1', 'LOW', 'codex', { outcome: 'accepted' })])
  assert.equal(alone.findings[0].outcome, 'accepted')
  const mixed = foldFindings([F('Missing non-goals', 'proposal.md:1', 'HIGH', 'claude', { outcome: 'accepted' }), F('Missing non-goals', 'proposal.md:1', 'LOW', 'codex', { outcome: 'escalated' })])
  assert.equal(mixed.findings[0].outcome, 'escalated', 'a member still in the human hands keeps the row escalated')
})
test('CLI: stdin array → stdout {findings, folded}; a non-array is exit 1', () => {
  const r = spawnSync('node', [SCRIPT], { input: JSON.stringify([F('A b c d e', 'p.md:1', 'LOW', 'claude'), F('a, B: c d e!', 'p.md:1', 'LOW', 'codex')]), encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.equal(out.findings.length, 1); assert.equal(out.folded, 1)
  assert.equal(spawnSync('node', [SCRIPT], { input: '{"x":1}', encoding: 'utf8' }).status, 1)
})

test('stance travels with the decision: kept with its outcome, dropped when an escalated member overrides it, adopted from a lower member, and two different stances leave none', () => {
  const S = (stance, extra = {}) => ({ decided_by: 'human', stance, ...extra })
  const fold = (members) => foldFindings(members.map(([sev, eng, extra]) => F('Missing non-goals', 'proposal.md:1', sev, eng, { outcome: 'fixed', ...extra }))).findings[0]
  assert.equal(fold([['HIGH', 'claude', S('agreed')], ['LOW', 'codex', {}]]).stance, 'agreed')
  assert.equal(fold([['HIGH', 'claude', {}], ['MEDIUM', 'codex', S('deferred')]]).stance, 'deferred', 'a lower member\'s stance is not lost to member order')
  const over = foldFindings([F('Missing non-goals', 'proposal.md:1', 'HIGH', 'claude', { outcome: 'accepted', ...S('agreed') }), F('Missing non-goals', 'proposal.md:1', 'LOW', 'codex', { outcome: 'escalated' })]).findings[0]
  assert.equal(over.outcome, 'escalated'); assert.ok(!('stance' in over) && !('decided_by' in over))
  const split = fold([['HIGH', 'claude', S('agreed')], ['LOW', 'codex', S('deferred')]])
  assert.ok(!('stance' in split) && !('decided_by' in split), 'agreed and deferred are different evidence: the row claims neither')
  const same = fold([['HIGH', 'claude', S('overrode', { note: 'one' })], ['LOW', 'codex', S('overrode', { note: 'two' })]])
  assert.deepEqual([same.stance, same.note], ['overrode', 'one'])
})

// --- a human dismissal beside a sibling the workflow settled differently. The folded row takes the outcome of its worst-severity member
// (the first one on a tie); only an escalated member overrides that. So a dismissal survives when its member is the row's worst, and
// is lost (it stays only in questions.jsonl) when a worse or earlier sibling has another outcome: a known limit, pinned here.
const HDIS = { decided_by: 'human', stance: 'overrode', note: 'chose: not real' }
const pair = (a, b) => foldFindings([
  F('Rollback owner is not named', 'design.md:30', a.sev || 'HIGH', 'claude', { outcome: a.outcome, ...(a.dec ? HDIS : {}) }),
  F('Rollback owner is not named', 'design.md:30', b.sev || 'HIGH', 'codex', { outcome: b.outcome, ...(b.dec ? HDIS : {}) }),
]).findings
const dec = (f) => [f.outcome, f.decided_by, f.stance, f.note]
test('a human dismissal folded with a sibling that is also dismissed keeps the decision', () => {
  const [f] = pair({ outcome: 'dismissed', dec: true }, { outcome: 'dismissed' })
  assert.deepEqual(dec(f), ['dismissed', 'human', 'overrode', 'chose: not real'])
})
for (const sib of ['fixed', 'accepted', 'residual', 'open']) {
  test(`a human dismissal that is the worst member of the row keeps it dismissed, with the decision, beside a ${sib} sibling`, () => {
    const [f] = pair({ outcome: 'dismissed', dec: true, sev: 'HIGH' }, { outcome: sib, sev: 'LOW' })
    assert.deepEqual(dec(f), ['dismissed', 'human', 'overrode', 'chose: not real'])
  })
  test(`a human dismissal that is not the worst member is lost beside a ${sib} sibling: the row is ${sib} and carries no decision (known limit)`, () => {
    const [f] = pair({ outcome: 'dismissed', dec: true, sev: 'LOW' }, { outcome: sib, sev: 'HIGH' })
    assert.equal(f.outcome, sib)
    for (const k of ['decided_by', 'stance', 'note']) assert.ok(!(k in f), `${k} explained an outcome the row no longer has`)
  })
}
test('an escalated sibling keeps the row escalated whatever the dismissal says, and the row carries no decision', () => {
  const [f] = pair({ outcome: 'dismissed', dec: true }, { outcome: 'escalated' })
  assert.equal(f.outcome, 'escalated')
  for (const k of ['decided_by', 'stance', 'note']) assert.ok(!(k in f))
})

// --- roots: a folded row stands for every member's root, so a question that named either one still finds it
test('members with different roots fold into one entry whose roots lists them all, sorted, with no root key', () => {
  const [f] = foldFindings([
    F('Rollback owner is not named', 'design.md:30', 'HIGH', 'claude', { root: 'R1-7' }),
    F('Rollback owner is not named', 'design.md:30', 'HIGH', 'codex', { root: 'R1-4' }),
  ]).findings
  assert.deepEqual(f.roots, ['R1-4', 'R1-7']); assert.ok(!('root' in f))
})
test('one member keeps its root as a one-item list; members with no root give no roots key; already-folded roots are carried', () => {
  const out = foldFindings([
    F('Goal is not measurable', 'proposal.md:4', 'HIGH', 'claude', { root: 'R1-1' }),
    F('No rollback section', 'design.md:30', 'MEDIUM', 'claude'),
    F('Missing owner', 'tasks.md:2', 'MEDIUM', 'claude', { roots: ['R2-1', 'R2-2'] }),
    F('Missing owner', 'tasks.md:2', 'MEDIUM', 'codex', { root: 'R2-3' }),
  ]).findings
  const by = (loc) => out.find((x) => x.location === loc)
  assert.deepEqual(by('proposal.md:4').roots, ['R1-1']); assert.ok(!('root' in by('proposal.md:4')))
  assert.ok(!('roots' in by('design.md:30')) && !('root' in by('design.md:30')))
  assert.deepEqual(by('tasks.md:2').roots, ['R2-1', 'R2-2', 'R2-3'])
})

// --- disposition: one distinct value among the members is the row's; members that disagree leave the row with none (the same rule as a conflicting decision)
const DSP = (a, b) => foldFindings([
  F('Rollback owner is not named', 'design.md:30', 'HIGH', 'claude', { outcome: 'escalated', ...(a ? { disposition: a } : {}) }),
  F('Rollback owner is not named', 'design.md:30', 'HIGH', 'codex', { outcome: 'escalated', ...(b ? { disposition: b } : {}) }),
]).findings[0]
test('members with the same disposition fold into a row that keeps it; one member with one is enough; none gives no key', () => {
  assert.equal(DSP('bogus', 'bogus').disposition, 'bogus')
  assert.equal(DSP('stale', undefined).disposition, 'stale')
  assert.equal(DSP(undefined, 'out-of-scope').disposition, 'out-of-scope')
  assert.ok(!('disposition' in DSP(undefined, undefined)))
})
test('members whose dispositions differ leave the row with no disposition, whichever member is first', () => {
  assert.ok(!('disposition' in DSP('bogus', 'stale')))
  assert.ok(!('disposition' in DSP('stale', 'bogus')))
})
test('a disposition survives on a row the human has settled (fixed, dismissed, accepted): it says what the fixer judged, not where the row is now', () => {
  const [f] = foldFindings([F('Rollback owner is not named', 'design.md:30', 'HIGH', 'claude', { outcome: 'dismissed', disposition: 'bogus', decided_by: 'human', stance: 'agreed' })]).findings
  assert.deepEqual([f.outcome, f.disposition], ['dismissed', 'bogus'])
})

test('a violated rule id never folds findings by itself: three tasks breaking one rule stay three rows, and a folded row keeps the id', () => {
  const out = foldFindings([
    F('Task 1.1 check cannot fail', 'tasks.md:10', 'HIGH', 'claude', { rule: 'tasks-3f2a1c' }),
    F('Task 2.3 only asserts a call', 'tasks.md:40', 'HIGH', 'claude', { rule: 'tasks-3f2a1c' }),
    F('Task 4.1 has no failing target', 'tasks.md:77', 'HIGH', 'codex', { rule: 'tasks-3f2a1c' }),
    F('Task 1.1 check cannot fail', 'tasks.md:10', 'CRITICAL', 'codex'),   // the worst member names no rule
  ])
  assert.equal(out.findings.length, 3)
  for (const f of out.findings) assert.equal(f.rule, 'tasks-3f2a1c')
})
