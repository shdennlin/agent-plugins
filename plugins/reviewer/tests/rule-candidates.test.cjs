// node --test plugins/reviewer/tests/rule-candidates.test.cjs — scripts/rule-candidates.cjs (a drafted rule waits here until a paired probe backs it)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const CJS = path.join(__dirname, '..', 'scripts', 'rule-candidates.cjs')
const { ruleId } = require('../scripts/read-rules.cjs')

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cand-'))
  spawnSync('git', ['init', '-q'], { cwd: dir })
  fs.mkdirSync(path.join(dir, 'openspec/reviews'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'openspec/config.yaml'), 'rules:\n  tasks:\n    - State a verification target that can fail\n')
  return { dir, file: path.join(dir, '.agentic-reviewer/rule-candidates.jsonl') }
}
const run = (args, input, cwd) => spawnSync('node', [CJS, ...args], { input: input === undefined ? '' : JSON.stringify(input), cwd, encoding: 'utf8' })
const rows = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l))

test('--add records drafted rules as pending candidates with their rule id; a rule already in the rules file or already a candidate is skipped and named', () => {
  const { dir, file } = repo()
  const r = run(['--add'], [{ area: 'tasks', text: 'Name the make target that verifies each task', changes: 11 },
    { area: 'tasks', text: 'State a verification target that can fail', changes: 21 }], dir)
  assert.equal(r.status, 0, r.stderr)
  const o = JSON.parse(r.stdout)
  assert.equal(o.added.length, 1); assert.deepEqual(o.skipped.map((s) => s.reason), ['already a rule'])
  const [c] = rows(file)
  assert.equal(c.status, 'pending'); assert.equal(c.id, ruleId('tasks', 'Name the make target that verifies each task')); assert.equal(c.changes, 11); assert.equal(c.v, 1)
  const again = JSON.parse(run(['--add'], [{ area: 'tasks', text: 'name the make target  that verifies each task', changes: 12 }], dir).stdout)
  assert.deepEqual(again.skipped.map((s) => s.reason), ['already a candidate'])
  assert.equal(rows(file).length, 1)
})

test('--set records a probe verdict with its evidence; --list shows the latest state of each candidate, filtered by status', () => {
  const { dir } = repo()
  const { added } = JSON.parse(run(['--add'], [{ area: 'design', text: 'Name the mechanism for each decision', changes: 8 }], dir).stdout)
  const id = added[0].id
  assert.equal(run(['--set', id, '--status', 'adopted', '--evidence', 'paired probe: 3/7 vs 0/7 tasks violate'], undefined, dir).status, 0)
  const list = JSON.parse(run(['--list'], undefined, dir).stdout)
  assert.equal(list.length, 1); assert.equal(list[0].status, 'adopted'); assert.match(list[0].evidence, /paired probe/)
  assert.deepEqual(JSON.parse(run(['--list', '--status', 'pending'], undefined, dir).stdout), [])
  assert.equal(run(['--set', id, '--status', 'adopted'], undefined, dir).status, 1, 'a verdict needs its evidence')
  assert.equal(run(['--set', 'tasks-ffffff', '--status', 'rejected', '--evidence', 'x'], undefined, dir).status, 1, 'an unknown id is refused')
  assert.equal(run(['--set', id, '--status', 'maybe', '--evidence', 'x'], undefined, dir).status, 1)
})

test('a malformed candidate (unknown area, empty text) is rejected alone', () => {
  const { dir, file } = repo()
  const r = run(['--add'], [{ area: 'misc', text: 'x' }, { area: 'specs', text: ' ' }, { area: 'specs', text: 'Pin every criterion to a named field' }], dir)
  assert.equal(r.status, 1)
  assert.equal(rows(file).length, 1)
  assert.match(r.stderr, /#0.*area/); assert.match(r.stderr, /#1.*text/)
})
