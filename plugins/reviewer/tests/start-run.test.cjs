// node --test plugins/reviewer/tests/start-run.test.cjs — scripts/start-run.cjs (one launch row per change, written before the Workflow runs)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync, execSync } = require('child_process')

const CJS = path.join(__dirname, '..', 'scripts', 'start-run.cjs')
const dirs = []
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })

function repo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-run-'))
  dirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, content)
  }
  execSync('git init -q && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init', { cwd: dir })
  return dir
}
const run = (args, cwd) => spawnSync('node', [CJS, ...args], { cwd, encoding: 'utf8' })
const launches = (dir) => fs.readFileSync(path.join(dir, 'openspec', 'reviews', 'launches.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))

const CHANGE = {
  'openspec/config.yaml': 'rules:\n  tasks:\n    - State a verification target that can fail\n',
  'openspec/changes/x/proposal.md': 'p'.repeat(100),
  'openspec/changes/x/design.md': 'd'.repeat(50),
  'openspec/changes/x/specs/a/spec.md': 's'.repeat(25),
  'openspec/changes/x/notes.txt': 'not markdown',
  'openspec/changes/y/proposal.md': 'q'.repeat(10),
}

test('one launch row per change, written before the review: sizes of its .md files, attempt, angles, rule ids, version and head', () => {
  const dir = repo(CHANGE)
  const r = run(['--change', 'openspec/changes/x/', '--change', 'openspec/changes/y', '--angles', 'scope,tasks'], dir)
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.match(out.launch_id, /^ln-\d{8}T\d{6}Z-[0-9a-f]{6}$/)
  const rows = launches(dir)
  assert.equal(rows.length, 2)
  const [x, y] = rows
  assert.equal(x.launch_id, out.launch_id); assert.equal(y.launch_id, out.launch_id)
  assert.equal(x.v, 1); assert.equal(x.command, 'spec-dual')
  assert.equal(x.change, 'openspec/changes/x'); assert.equal(x.change_id, 'x'); assert.equal(x.attempt, 1)
  assert.deepEqual(x.files, { 'proposal.md': 100, 'design.md': 50, 'specs/a/spec.md': 25 })
  assert.equal(x.bytes, 175)
  assert.deepEqual(x.angles, ['scope', 'tasks'])
  assert.equal(x.rule_ids.length, 1); assert.match(x.rule_ids[0], /^tasks-[0-9a-f]{6}$/)
  assert.match(x.head, /^[0-9a-f]{40}$/)
  assert.ok('plugin_version' in x)
  assert.equal(y.bytes, 10)
  assert.deepEqual(out.changes.map((c) => [c.change_id, c.attempt, c.bytes]), [['x', 1, 175], ['y', 1, 10]])
})

test('the attempt counts earlier launches of the same change, an archived copy included', () => {
  const dir = repo(CHANGE)
  assert.equal(run(['--change', 'openspec/changes/x'], dir).status, 0)
  fs.mkdirSync(path.join(dir, 'openspec/changes/archive/2026-12-01-x'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'openspec/changes/archive/2026-12-01-x/proposal.md'), 'p')
  assert.equal(run(['--change', 'openspec/changes/archive/2026-12-01-x'], dir).status, 0)
  const rows = launches(dir)
  assert.deepEqual(rows.map((r) => r.attempt), [1, 2])
  assert.notEqual(rows[0].launch_id, rows[1].launch_id)
})

test('a single spec file is its own size; a path that does not exist is refused and nothing is written', () => {
  const dir = repo(CHANGE)
  const r = run(['--change', 'openspec/changes/x/design.md'], dir)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(launches(dir)[0].files, { 'design.md': 50 })
  const bad = run(['--change', 'openspec/changes/missing'], dir)
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /missing/)
  assert.equal(launches(dir).length, 1)
})

test('without --change it says so and exits 1', () => {
  const dir = repo(CHANGE)
  const r = run([], dir)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /--change/)
})

test('the launch row keeps what each task of tasks.md says it is verified by, so a fixer that changes it can be shown', () => {
  const dir = repo({ ...CHANGE, 'openspec/changes/x/tasks.md': '## 1\n\n- [ ] 1.1 Do it. Verify with `make test`.\n- [ ] 1.2 Rename.\n' })
  assert.equal(run(['--change', 'openspec/changes/x', '--change', 'openspec/changes/y'], dir).status, 0)
  const [x, y] = launches(dir)
  assert.deepEqual(x.verification, { '1.1': '- [ ] 1.1 Do it. Verify with `make test`.', '1.2': '' })
  assert.equal(y.verification, null, 'a change without tasks.md has none')
})
