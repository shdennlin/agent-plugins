// node --test plugins/reviewer/tests/history-report.test.cjs — scripts/history-report.cjs
// (a deterministic summary of history.jsonl, so /reviewer:init --from-history reads a few KB instead of the whole file)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const SCRIPT = path.join(__dirname, '..', 'scripts', 'history-report.cjs')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'histrep-'))
// a Spectra repo whose history.jsonl holds `lines` (strings are written as they are, objects as JSON), joined by \n
function repo(lines, { trailingNewline = true } = {}) {
  const dir = tmp()
  spawnSync('git', ['init', '-q'], { cwd: dir })
  fs.mkdirSync(path.join(dir, 'openspec', 'reviews'), { recursive: true })
  const p = path.join(dir, 'openspec', 'reviews', 'history.jsonl')
  fs.writeFileSync(p, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + (trailingNewline ? '\n' : ''))
  return { dir, p }
}
const row = (o = {}) => ({ v: 3, ts: '2026-12-01T00:00:00Z', change: 'openspec/changes/a', source: 'spec-dual', round: 1, run_id: 'r', engine: 'claude', engines: ['claude'], severity: 'MEDIUM', category: 'design', title: 'Rollback owner not named', location: 'design.md:1', locations: [{ path: 'design.md', line: 1 }], pattern: 'rollback owner', outcome: 'fixed', ...o })
const run = (args, cwd) => spawnSync('node', [SCRIPT, ...args], { cwd, encoding: 'utf8' })
const report = (args, cwd) => { const r = run(args, cwd); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout) }

test('finds history.jsonl itself (via the same path rules as init), and every row is accounted for in exactly one bucket', () => {
  const { dir } = repo([
    row({ change: 'openspec/changes/a' }), row({ change: 'openspec/changes/b' }),                       // systemic: one pattern, two changes
    row({ change: 'openspec/changes/a', pattern: 'only here', title: 'Only in one change' }),            // incident
    row({ change: 'openspec/changes/a', outcome: 'dismissed', pattern: 'p dismissed' }),                  // settled
    row({ change: 'openspec/changes/b', outcome: 'accepted', pattern: 'p accepted' }),                    // settled
    row({ change: 'openspec/changes/a', outcome: 'escalated', pattern: 'p escalated' }),                  // waiting on a human
    'not json at all',                                                                                    // invalid
  ])
  const r = report(['--root', dir], dir)
  assert.equal(r.rows.total, 7)
  assert.equal(r.rows.invalid, 1)
  assert.equal(r.rows.settled, 2)
  assert.equal(r.rows.escalated, 1)
  assert.equal(r.rows.systemic, 2)
  assert.equal(r.rows.incident, 1)
  assert.equal(r.rows.invalid + r.rows.settled + r.rows.escalated + r.rows.systemic + r.rows.incident, r.rows.total, 'the buckets add up to the file')
})

test('a group is one pattern (spacing and quotes do not matter) seen in 2 or more changes; it names how many rows, changes and the worst severity', () => {
  const { dir } = repo([
    row({ change: 'openspec/changes/a', pattern: 'retry(  "x" )', severity: 'LOW' }),
    row({ change: 'openspec/changes/b', pattern: "retry('x')", severity: 'HIGH' }),
    row({ change: 'openspec/changes/b', pattern: "retry('x')", severity: 'MEDIUM', location: 'tasks.md:4' }),
  ])
  const r = report(['--root', dir], dir)
  assert.equal(r.groups.length, 1)
  const g = r.groups[0]
  assert.equal(g.rows, 3); assert.equal(g.changes, 2); assert.equal(g.severity, 'HIGH'); assert.equal(g.category, 'design')
  assert.equal(typeof g.title, 'string'); assert.ok(g.title.length > 0); assert.equal(typeof g.pattern, 'string')
})

test('rows with no pattern group by category and the significant title words; the same title in another category is another group', () => {
  const { dir } = repo([
    row({ change: 'openspec/changes/a', pattern: undefined, title: 'The rollback owner is not named' }),
    row({ change: 'openspec/changes/b', pattern: undefined, title: 'Rollback owner not named!' }),
    row({ change: 'openspec/changes/c', pattern: undefined, title: 'Rollback owner not named', category: 'tasks' }),
  ])
  const r = report(['--root', dir], dir)
  assert.equal(r.groups.length, 1, 'only the two design rows meet in two changes')
  assert.equal(r.groups[0].changes, 2)
  assert.equal(r.rows.incident, 1, 'the tasks row is an incident')
})

test('accepted and dismissed rows never reach a group, and escalated rows are listed on their own with the change they wait in', () => {
  const { dir } = repo([
    row({ change: 'openspec/changes/a', outcome: 'dismissed' }), row({ change: 'openspec/changes/b', outcome: 'accepted' }),
    row({ change: 'openspec/changes/a', outcome: 'escalated', pattern: 'wait for human', title: 'Needs a decision' }),
    row({ change: 'openspec/changes/b', outcome: 'escalated', pattern: 'wait for human', title: 'Needs a decision' }),
  ])
  const r = report(['--root', dir], dir)
  assert.deepEqual(r.groups, [], 'two settled rows of one pattern are not a candidate rule')
  assert.equal(r.escalated.length, 1)
  assert.equal(r.escalated[0].rows, 2); assert.equal(r.escalated[0].changes, 2)
  assert.equal(r.settled_by_outcome.dismissed, 1); assert.equal(r.settled_by_outcome.accepted, 1)
})

test('legacy rows (no outcome, older shape), blank lines, a garbage line and a truncated last line do not stop the report, and are counted', () => {
  const legacy = { v: 1, ts: '2025-01-01T00:00:00Z', change: 'openspec/changes/old', severity: 'HIGH', category: 'scope', title: 'Missing non-goals', location: 'proposal.md' }
  const { dir } = repo([
    legacy, { ...legacy, change: 'openspec/changes/old2' }, '', '   ', 'garbage', '{"v":3,"change":"x"}', 'null', '[1,2]',
    row({ change: 'openspec/changes/a' }),
  ].concat(['{"v":3,"title":"cut off mid-wri']), { trailingNewline: false })
  const r = report(['--root', dir], dir)
  assert.equal(r.rows.invalid, 5, 'garbage, an object missing its title, null, an array and the cut-off last line')
  assert.equal(r.truncated_last_line, true)
  assert.deepEqual(r.invalid_lines.slice(0, 2), [5, 6], 'it names the first line numbers so a human can look')
  assert.equal(r.groups.length, 1, 'the two legacy rows still form a group')
  assert.equal(r.groups[0].category, 'scope')
  assert.equal(r.rows.total, r.rows.invalid + r.rows.settled + r.rows.escalated + r.rows.systemic + r.rows.incident)
})

test('a file that ends cleanly is not called truncated, and the byte size of the file is in the report', () => {
  const { dir, p } = repo([row()])
  const r = report(['--root', dir], dir)
  assert.equal(r.truncated_last_line, false)
  assert.equal(r.file.bytes, fs.statSync(p).size)
  assert.equal(r.file.path, p)
})

test('--top caps the groups, and says exactly what it dropped: how many groups, how many rows, and the widest span among them', () => {
  const lines = []
  for (let g = 0; g < 5; g++) for (let c = 0; c <= g + 1; c++) lines.push(row({ change: `openspec/changes/c${c}`, pattern: `pattern number ${g}`, title: `Problem ${g}` }))
  const { dir } = repo(lines)
  const all = report(['--root', dir], dir)
  assert.equal(all.groups.length, 5); assert.deepEqual(all.dropped, { groups: 0, rows: 0, widest_changes: 0 })
  const r = report(['--root', dir, '--top', '2'], dir)
  assert.equal(r.groups.length, 2)
  assert.deepEqual(r.groups.map((g) => g.changes), [6, 5], 'the widest recurring groups first')
  assert.equal(r.dropped.groups, 3)
  assert.equal(r.dropped.rows, 2 + 3 + 4, 'the rows of the groups left out')
  assert.equal(r.dropped.widest_changes, 4)
  assert.equal(r.rows.systemic, 2 + 3 + 4 + 5 + 6, 'the row buckets still count the dropped groups: the cap hides rows from the list, never from the totals')
})

test('single-change findings are summarised too (count per category and a capped sample of titles), so a problem worded differently in every change is not invisible', () => {
  const lines = []
  for (let i = 0; i < 5; i++) lines.push(row({ change: `openspec/changes/c${i}`, pattern: `unique ${i}`, title: `Wording ${i} of the same problem`, category: i % 2 ? 'scope' : 'tasks' }))
  const { dir } = repo(lines)
  const r = report(['--root', dir, '--sample', '3'], dir)
  assert.equal(r.groups.length, 0)
  assert.deepEqual(r.incident_by_category, { tasks: 3, scope: 2 })
  assert.equal(r.incident_sample.length, 3)
  assert.equal(r.incident_sample_dropped, 2)
  for (const s of r.incident_sample) assert.ok(typeof s.title === 'string' && typeof s.category === 'string')
})

test('output stays small however big the history is: thousands of rows give a report of a few tens of KB at most', () => {
  const lines = []
  for (let i = 0; i < 3000; i++) lines.push(row({ change: `openspec/changes/c${i % 30}`, pattern: `pattern ${i % 400} with some words to make it long enough`, title: `Finding number ${i % 400} about a recurring thing in the spec`, location: `file${i % 50}.md:${i}` }))
  const { dir } = repo(lines)
  const r = run(['--root', dir], dir)
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.stdout.length < 40000, `report was ${r.stdout.length} chars`)
  assert.equal(JSON.parse(r.stdout).rows.total, 3000)
})

test('no history file: it says so on stderr and exits 1 (init then tells the user to run a review first)', () => {
  const dir = tmp(); spawnSync('git', ['init', '-q'], { cwd: dir })
  const r = run(['--root', dir], dir)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /no review history/i)
})

test('--history names the file directly; an unknown flag, or --top that is not a positive whole number, is refused', () => {
  const { dir, p } = repo([row({ change: 'openspec/changes/a' }), row({ change: 'openspec/changes/b' })])
  assert.equal(report(['--history', p], os.tmpdir()).groups.length, 1)
  for (const bad of [['--root', dir, '--bogus'], ['--root', dir, '--top', '0'], ['--root', dir, '--top', 'x'], ['--root', dir, '--sample', '-1']]) {
    const r = run(bad, dir); assert.equal(r.status, 1, bad.join(' ')); assert.ok(r.stderr.length > 0)
  }
})

test('a last line that is not a whole row but ends with its newline is invalid, not truncated (only a missing final newline means a write died)', () => {
  const { dir } = repo([row(), 'garbage'])
  const r = report(['--root', dir], dir)
  assert.equal(r.rows.invalid, 1)
  assert.equal(r.truncated_last_line, false)
})

test('one pattern groups rows whose titles differ (the pattern is the key, the title is not)', () => {
  const { dir } = repo([
    row({ change: 'openspec/changes/a', pattern: 'a rollback owner is named', title: 'No rollback owner' }),
    row({ change: 'openspec/changes/b', pattern: 'a rollback owner is named', title: 'Who rolls this back is undefined' }),
  ])
  assert.equal(report(['--root', dir], dir).groups.length, 1)
})

test('--top caps the escalated list too, and says how many groups and rows it left out', () => {
  const lines = []
  for (let g = 0; g < 3; g++) for (let n = 0; n <= g; n++) lines.push(row({ change: `openspec/changes/c${n}`, outcome: 'escalated', pattern: `waiting number ${g}`, title: `Waiting ${g}` }))
  const { dir } = repo(lines)
  const r = report(['--root', dir, '--top', '1'], dir)
  assert.equal(r.escalated.length, 1)
  assert.equal(r.escalated[0].rows, 3, 'the largest first')
  assert.deepEqual(r.escalated_dropped, { groups: 2, rows: 1 + 2 })
  assert.equal(r.rows.escalated, 6, 'the row bucket still counts them all')
  assert.deepEqual(report(['--root', dir], dir).escalated_dropped, { groups: 0, rows: 0 })
})

test('single-change rows count per category for the 12 busiest categories, and the rest are summed under "(others)" so free-text categories do not bloat the report', () => {
  const lines = []
  for (let c = 0; c < 15; c++) for (let n = 0; n <= 14 - c; n++) lines.push(row({ change: `openspec/changes/c${c}-${n}`, category: `cat${c}`, pattern: `p-${c}-${n}`, title: `T-${c}-${n}` }))
  const { dir } = repo(lines)
  const r = report(['--root', dir], dir)
  const keys = Object.keys(r.incident_by_category)
  assert.equal(keys.length, 13)
  assert.ok(keys.includes('(others)'))
  assert.equal(r.incident_by_category.cat0, 15)
  assert.equal(r.incident_by_category['(others)'], 3 + 2 + 1, 'cat12, cat13 and cat14 had 3, 2 and 1 rows')
  assert.equal(Object.values(r.incident_by_category).reduce((a, b) => a + b, 0), r.rows.incident)
})

test('rows naming the same rule id group together whatever their pattern or title', () => {
  const { buildReport } = require('../scripts/history-report.cjs')
  const row = (change, title, extra) => JSON.stringify({ change, title, category: 'tasks', severity: 'HIGH', outcome: 'open', ...extra })
  const text = [row('a', 'Task 1 check cannot fail', { rule_id: 'tasks-3f2a1c', pattern: 'assert called' }),
                row('b', 'Task 4 only asserts a call', { rule_id: 'tasks-3f2a1c' }),
                row('c', 'Something else', {})].join('\n') + '\n'
  const r = buildReport(text, { top: 40, sample: 30 })
  assert.equal(r.groups.length, 1)
  assert.equal(r.groups[0].changes, 2)
  assert.equal(r.groups[0].rule_id, 'tasks-3f2a1c')
})

test('a finding logged in several rounds of one run counts once, by its last row; the earlier rows are counted as superseded', () => {
  const { buildReport } = require('../scripts/history-report.cjs')
  const row = (o) => JSON.stringify({ change: 'a', title: 'Owner missing', category: 'design', severity: 'HIGH', run_id: 'wf_1', roots: ['R1-1'], ...o })
  const text = [row({ outcome: 'open', round: 1 }), row({ outcome: 'escalated', round: 2 }),
                JSON.stringify({ change: 'b', title: 'Legacy row', category: 'design', severity: 'HIGH', outcome: 'open' }),
                JSON.stringify({ change: 'b', title: 'Legacy row', category: 'design', severity: 'HIGH', outcome: 'open' })].join('\n') + '\n'
  const r = buildReport(text, { top: 40, sample: 30 })
  assert.equal(r.rows.total, 4)
  assert.equal(r.rows.superseded, 1)
  assert.equal(r.rows.escalated, 1)
  assert.equal(r.rows.incident, 2)          // old rows without run_id or roots are kept as they are
  assert.equal(r.rows.total, r.rows.invalid + r.rows.superseded + r.rows.settled + r.rows.escalated + r.rows.systemic + r.rows.incident)
})
