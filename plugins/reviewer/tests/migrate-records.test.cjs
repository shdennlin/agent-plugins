// node --test plugins/reviewer/tests/migrate-records.test.cjs
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('node:child_process')
const { resolvePaths, MARKER_LINE } = require('../scripts/read-rules.cjs')

const CJS = path.join(__dirname, '..', 'scripts', 'migrate-records.cjs')
const dirs = []
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })
function repo(files = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-')))
  dirs.push(dir)
  spawnSync('git', ['init', '-q'], { cwd: dir })
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content)
  }
  return dir
}
const run = (dir, ...args) => { const r = spawnSync('node', [CJS, '--root', dir, ...args], { encoding: 'utf8' }); return { ...r, out: r.stdout ? JSON.parse(r.stdout) : null } }
const LEGACY = { 'openspec/reviews/history.jsonl': 'h\n', 'openspec/reviews/runs.jsonl': 'r\n', 'openspec/reviews/questions.jsonl': 'q\n', 'openspec/reviews/runs/x/manifest.json': '{}' }

test('dry run moves nothing and lists what would move', () => {
  const dir = repo(LEGACY)
  const r = run(dir, '--dry-run')
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(r.out.moved, ['history.jsonl', 'questions.jsonl', 'runs', 'runs.jsonl'])
  assert.equal(r.out.dry_run, true)
  assert.ok(fs.existsSync(path.join(dir, 'openspec/reviews/history.jsonl'))); assert.ok(!fs.existsSync(path.join(dir, '.agentic-reviewer')))
})

test('moves every record file and runs/, writes the marker, resolvePaths then says agentic', () => {
  const dir = repo(LEGACY)
  const r = run(dir)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.out.from, path.join(dir, 'openspec/reviews')); assert.equal(r.out.to, path.join(dir, '.agentic-reviewer'))
  assert.equal(fs.readFileSync(path.join(dir, '.agentic-reviewer/history.jsonl'), 'utf8'), 'h\n')
  assert.ok(fs.existsSync(path.join(dir, '.agentic-reviewer/runs/x/manifest.json')))
  assert.equal(fs.readFileSync(path.join(dir, '.agentic-reviewer/README.md'), 'utf8').split('\n')[0], MARKER_LINE)
  assert.ok(!fs.existsSync(path.join(dir, 'openspec/reviews')), 'an emptied legacy folder is removed')
  assert.equal(resolvePaths(dir).records_kind, 'agentic')
})

test('half-done migration resumes: what is left in the legacy folder moves', () => {
  const dir = repo({ ...LEGACY, '.agentic-reviewer/history.jsonl': 'h\n' })
  fs.rmSync(path.join(dir, 'openspec/reviews/history.jsonl'))
  const r = run(dir)
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(r.out.moved, ['questions.jsonl', 'runs', 'runs.jsonl'])
})

test('a file present in both folders is a conflict: exit 3, nothing moved', () => {
  const dir = repo({ ...LEGACY, '.agentic-reviewer/runs.jsonl': 'other\n' })
  const r = run(dir)
  assert.equal(r.status, 3); assert.deepEqual(r.out.conflicts, ['runs.jsonl']); assert.deepEqual(r.out.moved, [])
  assert.ok(fs.existsSync(path.join(dir, 'openspec/reviews/history.jsonl')))
})

test('nothing to migrate: moved [] and exit 0', () => {
  const dir = repo({ 'README.md': 'x' })
  const r = run(dir)
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(r.out.moved, [])
})

test('a symlinked legacy record is skipped and named, never followed', () => {
  const dir = repo({ 'openspec/reviews/history.jsonl': 'h\n' })
  const victim = path.join(repo({ 'v.txt': 'keep\n' }), 'v.txt')
  fs.symlinkSync(victim, path.join(dir, 'openspec/reviews/runs.jsonl'))
  const r = run(dir)
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(r.out.skipped, ['runs.jsonl']); assert.deepEqual(r.out.moved, ['history.jsonl'])
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep\n')
})

test('tracked files are reported with their repository', () => {
  const dir = repo({ '.claude/reviewer/history.jsonl': 'h\n' })
  spawnSync('git', ['add', '.claude/reviewer/history.jsonl'], { cwd: dir })
  const r = run(dir)
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(r.out.tracked, ['history.jsonl']); assert.equal(r.out.repo, dir); assert.equal(r.out.to_repo, dir)
})

test('nested repository: tracked and repo name the nested repository, to_repo names the outer one', () => {
  const dir = repo({ 'openspec/reviews/history.jsonl': 'h\n' })
  const inner = path.join(dir, 'openspec')
  spawnSync('git', ['init', '-q'], { cwd: inner }); spawnSync('git', ['add', 'reviews/history.jsonl'], { cwd: inner })
  const r = run(dir)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(r.out.tracked, ['history.jsonl']); assert.equal(r.out.repo, inner); assert.equal(r.out.to_repo, dir)
})

test('a legacy folder that is a symlink, or resolves outside the repository, is refused: exit 2, nothing moved', () => {
  const outside = repo({ 'history.jsonl': 'h\n' })
  const dir = repo({ 'README.md': 'x' })
  fs.mkdirSync(path.join(dir, 'openspec')); fs.symlinkSync(outside, path.join(dir, 'openspec/reviews'))
  const r = spawnSync('node', [CJS, '--root', dir], { encoding: 'utf8' })
  assert.equal(r.status, 2); assert.match(r.stderr, /symlink|outside the repository/)
  assert.ok(fs.existsSync(path.join(outside, 'history.jsonl')))
})
