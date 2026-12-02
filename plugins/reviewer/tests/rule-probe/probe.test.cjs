// node --test plugins/reviewer/tests/rule-probe/probe.test.cjs — the pure parts of the paired rule probe
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { authorPrompt, blind, checkerPrompt, makeControl, score, taskIds } = require('./probe.cjs')

const FILES = { 'proposal.md': 'P', 'design.md': 'D', 'specs/a/spec.md': 'S' }
const INSTR = { instruction: 'Write tasks.', template: '## 1. X\n- [ ] 1.1', rules: ['State a verification target that can fail'], context: 'ctx', locale: 'en' }

test('the two arms get the same prompt except the reminder, which only arm B carries', () => {
  const a = authorPrompt(FILES, INSTR, null), b = authorPrompt(FILES, INSTR, 'REMIND-ME')
  for (const p of [a, b]) { assert.match(p, /### proposal\.md\nP/); assert.match(p, /### specs\/a\/spec\.md\nS/); assert.match(p, /State a verification target that can fail/) }
  assert.ok(!a.includes('REMIND-ME')); assert.ok(b.includes('REMIND-ME'))
  assert.equal(b.replace(/\n## Reminder[\s\S]*?(?=\n## )/, ''), a)
})

test('drafts are relabelled D1..Dn in an order fixed by the seed, and the key maps each label back to its arm', () => {
  const drafts = [{ arm: 'A', n: 1, text: 'a1' }, { arm: 'A', n: 2, text: 'a2' }, { arm: 'B', n: 1, text: 'b1' }, { arm: 'B', n: 2, text: 'b2' }]
  const x = blind(drafts, 'seed-1'), y = blind(drafts, 'seed-1'), z = blind(drafts, 'seed-2')
  assert.deepEqual(x.blinded.map((d) => d.label), ['D1', 'D2', 'D3', 'D4'])
  assert.deepEqual(x, y)
  assert.notDeepEqual(x.blinded.map((d) => d.text), z.blinded.map((d) => d.text))
  for (const d of x.blinded) { assert.ok(!('arm' in d)); assert.equal(drafts.find((o) => o.text === d.text).arm, x.key[d.label].arm) }
})

test('the checker brief is the template with the rule, its id and the draft filled in', () => {
  const tpl = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'rule-probe-checker.md'), 'utf8')
  const p = checkerPrompt(tpl, 'State a verification target that can fail', 'tasks-3f2a1c', '- [ ] 1.1 Do it.')
  assert.ok(!/\{(rule|rule_id|draft)\}/.test(p)); assert.match(p, /tasks-3f2a1c/); assert.match(p, /- \[ \] 1\.1 Do it\./)
})

test('task ids and the make control: which tasks name no make/build command at all', () => {
  const draft = '## 1\n- [ ] 1.1 Add it. Verify with `make test`.\n- [ ] 1.2 Rename it.\n  - check `cd core && make lint` passes\n- [ ] 1.3 Docs only.\n'
  assert.deepEqual(taskIds(draft), ['1.1', '1.2', '1.3'])
  assert.deepEqual(makeControl(draft), { tasks: 3, without_make: 1 })
})

test('score unblinds the checker verdicts into violations per arm, per draft, with n', () => {
  const key = { D1: { arm: 'B', n: 1 }, D2: { arm: 'A', n: 1 } }
  const verdicts = { D1: { tasks: [{ task: '1.1', violates: false }, { task: '1.2', violates: false }] }, D2: { tasks: [{ task: '1.1', violates: true }, { task: '1.2', violates: false }] } }
  const s = score(key, verdicts)
  assert.deepEqual(s.A, { drafts: 1, tasks: 2, violations: 1, per_draft: [{ n: 1, tasks: 2, violations: 1 }] })
  assert.deepEqual(s.B, { drafts: 1, tasks: 2, violations: 0, per_draft: [{ n: 1, tasks: 2, violations: 0 }] })
})
