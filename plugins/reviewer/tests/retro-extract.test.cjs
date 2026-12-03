// node --test plugins/reviewer/tests/retro-extract.test.cjs — fixtures written here; no real user data
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync, execFileSync } = require('node:child_process')

const CJS = path.join(__dirname, '..', 'scripts', 'retro-extract.cjs')
const FROM = '2026-11-03T00:00:00.000Z', TO = '2026-12-03T12:00:00.000Z'
const dirs = []
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = (p) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p))); dirs.push(d); return d }
const write = (base, rel, content) => { const p = path.join(base, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); return p }
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'

function fixture() {
  const root = tmp('rx-'); execFileSync('git', ['init', '-q'], { cwd: root })
  write(root, '.agentic-reviewer/questions.jsonl', jsonl([{ ts: '2026-12-01T00:00:00Z', run_id: 'r2', change: 'openspec/changes/a', header: 'Scope', question: 'May core change?', options: [{ label: 'Yes', description: 'long' }, { label: 'No', description: 'long' }], chosen: 'Yes', ids: ['R1-1'] }]))
  write(root, '.agentic-reviewer/history.jsonl', jsonl([
    { ts: '2026-12-01T00:00:00Z', change: 'openspec/changes/a', run_id: 'r2', roots: ['R1-1'], severity: 'HIGH', title: 'core boundary', outcome: 'fixed', evidence: 'LONG EVIDENCE', location: 'design.md §1' },
    { ts: '2026-12-01T00:00:00Z', change: 'openspec/changes/a', run_id: 'r2', title: 'not real', pattern: 'p', outcome: 'dismissed', note: 'already handled' },
    { ts: '2026-10-10T00:00:00Z', change: 'openspec/changes/a', run_id: 'r1', title: 'dirty tree', pattern: 'p1', outcome: 'accepted' },
  ]))
  write(root, '.agentic-reviewer/runs.jsonl', jsonl([{ ts: '2026-12-01T00:00:00Z', run_id: 'r2', change: 'openspec/changes/a', tokens: 1000, tokens_by_role: { claude: 800, codex: 100, fixer: 100 } }]))
  write(root, '.agentic-reviewer/labels.jsonl', jsonl([{ ts: '2026-12-01T00:00:00Z', run_id: 'r2', title: 'core boundary', label: 'real' }]))
  write(root, '.agentic-reviewer/retros.jsonl', jsonl([{ v: 1, ts: '2026-11-04T00:00:00Z', signals: { dismissed: 0 }, suggestions: [{ id: 's1', facet: 'instructions', target: 'project-instructions', target_path: 'CLAUDE.md', summary: 'ask premises first', evidence: [] }] }]))
  const home = tmp('rx-home-'); const enc = root.replace(/[^A-Za-z0-9]/g, '-')
  const u = (uuid, cmd) => ({ type: 'user', uuid, timestamp: '2026-12-01T10:00:00Z', message: { content: `<command-name>/${cmd}</command-name>` } })
  write(home, `.claude/projects/${enc}/s1.jsonl`, jsonl([u('a', 'plan'), u('b', 'review')]))
  write(home, `.claude/projects/${enc}/s2.jsonl`, jsonl([u('c', 'plan')]))
  write(home, '.claude/usage-data/session-meta/s1.json', JSON.stringify({ session_id: 's1', project_path: root, start_time: '2026-12-01T00:00:00Z' }))
  write(home, '.claude/usage-data/facets/s1.json', JSON.stringify({ friction_counts: { wrong_approach: 1 }, friction_detail: 'd', brief_summary: 'b' }))
  write(home, '.claude/usage-data/facets/s2.json', JSON.stringify({ friction_counts: {}, friction_detail: null, brief_summary: 'b2' }))
  return { root, home }
}
function extract(facet) {
  const { root, home } = fixture()
  const r = spawnSync('node', [CJS, '--facet', facet, '--from', FROM, '--to', TO, '--root', root, '--home', home], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout); dirs.push(path.dirname(out.path))
  return { out, data: JSON.parse(fs.readFileSync(out.path, 'utf8')) }
}

test('instructions: each question with its options, pick and the findings it settled', () => {
  const { out, data } = extract('instructions')
  assert.equal(out.facet, 'instructions'); assert.equal(out.items, 1)
  const q = data.questions[0]
  assert.deepEqual(q.options, ['Yes', 'No']); assert.equal(q.chosen, 'Yes'); assert.equal(q.header, 'Scope'); assert.equal(q.change, 'openspec/changes/a')
  assert.deepEqual(q.findings, [{ id: 'R1-1', severity: 'HIGH', title: 'core boundary', outcome: 'fixed' }])
})
test('instructions omits history fields not listed (evidence, location) so the extract stays small', () => {
  const { data } = extract('instructions')
  assert.doesNotMatch(JSON.stringify(data), /LONG EVIDENCE|design\.md §1/)
})
test('reviewer: labels, decided rows with notes, settled_before, per-run tokens', () => {
  const { data } = extract('reviewer')
  assert.deepEqual(data.labels, [{ run_id: 'r2', title: 'core boundary', label: 'real' }])
  assert.deepEqual(data.decided, [{ outcome: 'dismissed', title: 'not real', pattern: 'p', note: 'already handled' }])
  assert.equal(data.settled_before[0].title, 'dirty tree')
  assert.deepEqual(data.runs, [{ run_id: 'r2', change: 'openspec/changes/a', tokens: 1000, tokens_by_role: { claude: 800, codex: 100, fixer: 100 } }])
})
test('friction: the /insights facets of the project sessions', () => {
  const { data } = extract('friction')
  assert.equal(data.state, 'ok'); assert.equal(data.sessions.length, 2); assert.equal(data.sessions[0].friction_detail, 'd')
})
test('entry-points: per typed command, sessions and sessions with friction', () => {
  const { data } = extract('entry-points')
  assert.deepEqual(data.commands, { '/plan': { sessions: 2, with_friction: 1 }, '/review': { sessions: 1, with_friction: 1 } })
})
test('last-retro: its suggestions, instruction commits since, and the signals then and now', () => {
  const { data } = extract('last-retro')
  assert.equal(data.last.ts, '2026-11-04T00:00:00Z'); assert.equal(data.last.suggestions[0].id, 's1')
  assert.deepEqual(data.signals_then, { dismissed: 0 }); assert.equal(data.signals_now.dismissed, 1)
  assert.ok(Array.isArray(data.instruction_commits))
})
test('an unknown facet is refused', () => {
  const { root } = fixture()
  const r = spawnSync('node', [CJS, '--facet', 'nope', '--from', FROM, '--to', TO, '--root', root], { encoding: 'utf8' })
  assert.equal(r.status, 1); assert.match(r.stderr, /unknown facet/)
})

test('the extract is written into a fresh private folder (0700), never a predictable shared path', () => {
  const a = extract('instructions').out.path, b = extract('instructions').out.path
  assert.notEqual(path.dirname(a), path.dirname(b))
  assert.equal(fs.statSync(path.dirname(a)).mode & 0o777, 0o700)
  assert.equal(fs.statSync(a).mode & 0o777, 0o600)
})
