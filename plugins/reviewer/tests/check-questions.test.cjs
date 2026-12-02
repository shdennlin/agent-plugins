// node --test plugins/reviewer/tests/check-questions.test.cjs — scripts/check-questions.cjs (Step 5 questions checked before they are asked)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { spawnSync } = require('child_process')
const { questionChecks } = require('../scripts/check-questions.cjs')
const CJS = path.join(__dirname, '..', 'scripts', 'check-questions.cjs')

const DISMISS = { label: '這不是真的問題', description: 'Drop the finding. The gap stays if it was real.' }
const CANT = { label: '我判斷不了,照你的推薦', description: '交給你決定。' }
const q = (options, ids = ['R1-1'], extra = {}) => ({ id: 'Q1', question: 'Who owns rollback?', options, ids, ...extra })
const good = () => q([
  { label: 'Platform team (Recommended)', description: 'Platform owns it. They are on call already.' },
  { label: 'Feature team', description: 'The feature team owns it. They know the code best.' },
  DISMISS, CANT,
])
const names = (qq, findings) => questionChecks(qq, findings).map((p) => p.check)

test('a question that follows the rules has no problems', () => {
  assert.deepEqual(names(good()), [])
})

test('options other than the two fixed ones must have the same number of sentences', () => {
  const qq = good(); qq.options[0].description = 'Platform owns it. They are on call already. It costs one handover meeting.'
  const p = questionChecks(qq)
  assert.deepEqual(p.map((x) => x.check), ['sentences'])
  assert.match(p[0].detail, /3/); assert.match(p[0].detail, /2/)
  const zh = q([{ label: '甲 (Recommended)', description: '平台負責。他們已經在值班。' }, { label: '乙', description: '功能團隊負責。' }, DISMISS, CANT])
  assert.deepEqual(names(zh), ['sentences'])
})

test('a question about findings needs the fixed dismiss option; one with a recommendation needs the fixed can\'t-judge option', () => {
  assert.deepEqual(names(q([{ label: 'A (Recommended)', description: 'One.' }, { label: 'B', description: 'Two.' }, CANT])), ['dismiss-option'])
  assert.deepEqual(names(q([{ label: 'A (Recommended)', description: 'One.' }, { label: 'B', description: 'Two.' }, DISMISS])), ['cant-judge-option'])
  assert.deepEqual(names(q([{ label: 'A', description: 'One.' }, { label: 'B', description: 'Two.' }, { label: "This isn't a real issue", description: 'Drop it.' }])), [])
  // a gate regression is not a finding: no dismiss option is owed
  assert.deepEqual(names(q([{ label: 'Fix now', description: 'One.' }, { label: 'Not now', description: 'Two.' }], ['gate:validate: invalid frontmatter'])), [])
})

test('one question settles at most three findings, unless they all break one rule or share one pattern', () => {
  const four = ['R1-1', 'R1-2', 'R1-3', 'R1-4']
  assert.deepEqual(names(q(good().options, four)), ['too-many-ids'])
  const sameRule = four.map((id) => ({ id, rule: 'tasks-3f2a1c' }))
  assert.deepEqual(names(q(good().options, four), sameRule), [])
  const samePattern = four.map((id, i) => ({ id, pattern: i % 2 ? 'rollback owner' : 'Rollback  owner' }))
  assert.deepEqual(names(q(good().options, four), samePattern), [])
  const mixed = four.map((id, i) => ({ id, rule: i ? 'tasks-3f2a1c' : 'design-000001' }))
  assert.deepEqual(names(q(good().options, four), mixed), ['too-many-ids'])
})

test('the script reads {questions, findings} on stdin, prints the problems, and exits 1 when there is any; too many findings is only a warning', () => {
  const ok = spawnSync('node', [CJS], { input: JSON.stringify({ questions: [good()] }), encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.deepEqual(JSON.parse(ok.stdout), { ok: true, problems: [], warnings: [] })
  const many = spawnSync('node', [CJS], { input: JSON.stringify({ questions: [q(good().options, ['R1-1', 'R1-2', 'R1-3', 'R1-4'])] }), encoding: 'utf8' })
  assert.equal(many.status, 0, 'a question with many findings is not blocked')
  assert.deepEqual(JSON.parse(many.stdout).warnings.map((w) => w.check), ['too-many-ids'])
  const bad = good(); bad.options.pop()
  const r = spawnSync('node', [CJS], { input: JSON.stringify({ questions: [good(), bad] }), encoding: 'utf8' })
  assert.equal(r.status, 1)
  const o = JSON.parse(r.stdout)
  assert.equal(o.ok, false); assert.deepEqual(o.problems.map((p) => [p.index, p.check]), [[1, 'cant-judge-option']])
  assert.equal(spawnSync('node', [CJS], { input: 'not json', encoding: 'utf8' }).status, 2)
})
