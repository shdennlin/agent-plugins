// node --test plugins/reviewer/tests/record-retro.test.cjs
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('node:child_process')

const CJS = path.join(__dirname, '..', 'scripts', 'record-retro.cjs')
const dirs = []
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })
function repo() { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rretro-'))); dirs.push(d); spawnSync('git', ['init', '-q'], { cwd: d }); return d }
const run = (dir, input) => { const r = spawnSync('node', [CJS], { cwd: dir, input: JSON.stringify(input), encoding: 'utf8' }); return { ...r, out: r.stdout ? JSON.parse(r.stdout) : null } }
const F = (extra = {}) => ({ observation: 'premises asked late', evidence: ['q3', 'q7'], counted: { premises: 2 }, judged: true, target: 'project-instructions', target_path: 'CLAUDE.md', suggestion: 'Ask the owner for premises before writing the spec.', ...extra })
const input = (findings, facet = 'instructions') => ({ window: { from: '2026-11-03T00:00:00Z', to: '2026-12-03T00:00:00Z', source: 'default-30' }, facets: [facet], signals: { dismissed: 1 }, replies: [{ facet, findings, classes: [{ position: 1, class: 'A' }] }] })
const rows = (dir) => fs.readFileSync(path.join(dir, '.agentic-reviewer/retros.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))

test('writes one row with ids s1..sn', () => {
  const dir = repo()
  const r = run(dir, input([F(), F({ target: 'reviewer', target_path: null })]))
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(r.out, { written: true, suggestions: 2, rejected: [] })
  const [row] = rows(dir)
  assert.equal(row.v, 1); assert.ok(row.ts); assert.match(row.plugin_version, /^\d+\.\d+\.\d+/)
  assert.deepEqual(row.facets, ['instructions']); assert.deepEqual(row.signals, { dismissed: 1, accepted: 0, labels: {}, rules_violated: {}, settled_before: 0 }); assert.equal(row.window.source, 'default-30')
  assert.deepEqual(row.suggestions.map((s) => s.id), ['s1', 's2'])
  assert.deepEqual(row.suggestions[0], { id: 's1', facet: 'instructions', target: 'project-instructions', target_path: 'CLAUDE.md', summary: 'Ask the owner for premises before writing the spec.', evidence: ['q3', 'q7'] })
})
test('the observation and classes are not stored: only the summary, target and evidence ids', () => {
  const dir = repo(); run(dir, input([F({ observation: 'SECRET TEXT FROM A NOTE' })]))
  assert.doesNotMatch(fs.readFileSync(path.join(dir, '.agentic-reviewer/retros.jsonl'), 'utf8'), /SECRET TEXT|"class"/)
})
test('summary cut to 200 chars', () => {
  const dir = repo(); run(dir, input([F({ suggestion: 'x'.repeat(500) })]))
  assert.equal(rows(dir)[0].suggestions[0].summary.length, 200)
})
test('unknown target rejected alone', () => {
  const dir = repo()
  const r = run(dir, input([F({ target: 'everyone' }), F()]))
  assert.equal(r.out.suggestions, 1); assert.equal(r.out.rejected.length, 1); assert.match(r.out.rejected[0].reason, /target/)
})
test('extra field rejected alone', () => {
  const dir = repo()
  const r = run(dir, input([F({ transcript: 'pasted session text' }), F()]))
  assert.equal(r.out.suggestions, 1); assert.match(r.out.rejected[0].reason, /transcript/)
})
test('no findings -> no row', () => {
  const dir = repo()
  const r = run(dir, input([]))
  assert.equal(r.status, 0); assert.deepEqual(r.out, { written: false, suggestions: 0, rejected: [] })
  assert.ok(!fs.existsSync(path.join(dir, '.agentic-reviewer/retros.jsonl')))
})
test('uses the records folder rules (marker present)', () => {
  const dir = repo(); run(dir, input([F()]))
  assert.match(fs.readFileSync(path.join(dir, '.agentic-reviewer/README.md'), 'utf8'), /^<!-- agentic-reviewer records -->/)
})
test('unreadable input is an error and writes nothing', () => {
  const dir = repo()
  const r = spawnSync('node', [CJS], { cwd: dir, input: 'not json', encoding: 'utf8' })
  assert.equal(r.status, 1); assert.ok(!fs.existsSync(path.join(dir, '.agentic-reviewer')))
})

test('top-level fields are reduced to known shapes: window keys, known facets, numeric signals only', () => {
  const dir = repo()
  run(dir, { window: { from: '2026-11-03T00:00:00Z', to: '2026-12-03T00:00:00Z', source: 'days', note: 'x' }, facets: ['instructions', 'made-up'],
    signals: { dismissed: 2, accepted: 1, labels: { real: 1 }, rules_violated: [{ rule_id: 'tasks-aaaaaa', count: 3 }], settled_before: [{ title: 'TITLE TEXT', pattern: 'p' }], extra: 'TEXT' },
    replies: [{ facet: 'instructions', findings: [F()] }] })
  const [row] = rows(dir)
  assert.deepEqual(row.window, { from: '2026-11-03T00:00:00Z', to: '2026-12-03T00:00:00Z', source: 'days' })
  assert.deepEqual(row.facets, ['instructions'])
  assert.deepEqual(row.signals, { dismissed: 2, accepted: 1, labels: { real: 1 }, rules_violated: { 'tasks-aaaaaa': 3 }, settled_before: 1 })
  assert.doesNotMatch(JSON.stringify(row), /TITLE TEXT|"extra"/)
})
