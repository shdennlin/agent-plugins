// node --test plugins/reviewer/tests/record-labels.test.cjs — scripts/record-labels.cjs (the user's real-or-not labels, kept apart from history)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const CJS = path.join(__dirname, '..', 'scripts', 'record-labels.cjs')

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'labels-'))
  spawnSync('git', ['init', '-q'], { cwd: dir })
  fs.mkdirSync(path.join(dir, 'openspec', 'reviews'), { recursive: true })
  return { dir, labels: path.join(dir, 'openspec/reviews/labels.jsonl'), history: path.join(dir, 'openspec/reviews/history.jsonl') }
}
const run = (input, cwd) => spawnSync('node', [CJS], { input: JSON.stringify(input), cwd, encoding: 'utf8' })
const S = (title, label, extra = {}) => ({ change: 'openspec/changes/x', roots: ['R1-1'], title, location: 'design.md §1', severity: 'HIGH', category: 'design', label, ...extra })

test('each label becomes one labels.jsonl row; history is never touched', () => {
  const { dir, labels, history } = repo()
  const r = run({ run_id: 'wf_1', labels: [S('A', 'real', { rule_id: 'design-aaaaaa' }), S('B', 'minor'), S('C', 'not-a-problem'), S('D', 'cant-tell')] }, dir)
  assert.equal(r.status, 0, r.stderr)
  const rows = fs.readFileSync(labels, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(rows.map((x) => x.label), ['real', 'minor', 'not-a-problem', 'cant-tell'])
  const [a] = rows
  assert.equal(a.v, 1); assert.equal(a.run_id, 'wf_1'); assert.equal(a.change, 'openspec/changes/x'); assert.equal(a.change_id, 'x')
  assert.deepEqual(a.roots, ['R1-1']); assert.equal(a.rule_id, 'design-aaaaaa'); assert.ok('plugin_version' in a); assert.ok(a.ts)
  assert.equal(fs.existsSync(history), false)
  assert.match(r.stdout, /4 label/)
})

test('a label outside the four values, or one with no title, is rejected alone and named', () => {
  const { dir, labels } = repo()
  const r = run({ run_id: 'wf_1', labels: [S('A', 'real'), S('B', 'yes'), S('', 'real')] }, dir)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /#1.*label/); assert.match(r.stderr, /#2.*title/)
  assert.equal(fs.readFileSync(labels, 'utf8').trim().split('\n').length, 1)
})

test('no run id or no labels list is refused', () => {
  const { dir } = repo()
  assert.equal(run({ labels: [S('A', 'real')] }, dir).status, 1)
  assert.equal(run({ run_id: 'wf_1' }, dir).status, 1)
})
