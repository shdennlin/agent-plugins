// node --test plugins/reviewer/tests/quality-report.test.cjs — scripts/quality-report.cjs (the first-draft quality ruler)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { buildQualityReport, wilson } = require('../scripts/quality-report.cjs')
const CJS = path.join(__dirname, '..', 'scripts', 'quality-report.cjs')

const KEY = { plugin_version: '1.24.0-dev.7', model: 'claude-opus-5-5', angles: ['scope', 'tasks'], rule_ids: ['tasks-aaaaaa', 'design-bbbbbb'] }
const run = (change, run_id, ts, high, extra = {}) => ({ command: 'spec-dual', change: `openspec/changes/${change}`, run_id, ts, launch_id: 'ln-' + run_id, ...KEY,
  start_bytes: 20000, round1: { complete: true, findings: high + 2, high_plus: high, by_rule: high ? { 'tasks-aaaaaa': 1 } : {} }, verification_changes: [], ...extra })

test('one first run per change, banded by size; later runs, killed launches, incomplete and pre-reviewed first runs are left out and named', () => {
  const runs = [run('a', 'r1', '2026-12-03T00:00Z', 4), run('a', 'r2', '2026-12-04T00:00Z', 1),
    run('b', 'r3', '2026-12-03T01:00Z', 0, { start_bytes: 50000 }), run('c', 'r4', '2026-12-03T02:00Z', 9, { round1: { complete: false, findings: 9, high_plus: 9, by_rule: {} } }),
    run('d', 'r5', '2026-12-03T03:00Z', 2), { command: 'spec-dual', change: 'openspec/changes/e', run_id: 'old', ts: '2026-11-01T00:00Z' }]
  const launches = [{ launch_id: 'ln-r1', change_id: 'a' }, { launch_id: 'ln-killed', change_id: 'f', change: 'openspec/changes/f', ts: '2026-12-03T05:00Z' }]
  const history = [{ source: 'spec', change: 'openspec/changes/d', ts: '2026-12-02T00:00Z', title: 't' }]
  const r = buildQualityReport({ runs, launches, history, labels: [], harness: [] })
  assert.deepEqual(r.first_runs.map((x) => [x.change_id, x.high_plus, x.band]), [['a', 4, 'small'], ['b', 0, 'medium']])
  const why = Object.fromEntries(r.excluded.map((x) => [x.change_id, x.reason]))
  assert.deepEqual(why, { c: 'incomplete', d: 'pre-reviewed', e: 'no-round1', f: 'killed' })
})

test('first runs group by ruler key and band: median and n, never a lone number', () => {
  const runs = [run('a', 'r1', '2026-12-03T00:00Z', 4), run('b', 'r2', '2026-12-03T01:00Z', 1), run('c', 'r3', '2026-12-03T02:00Z', 2),
    run('d', 'r4', '2026-12-03T03:00Z', 7, { plugin_version: '1.24.0-dev.8' })]
  const r = buildQualityReport({ runs, launches: [], history: [], labels: [], harness: [] })
  assert.equal(r.batches.length, 2)
  const b7 = r.batches.find((b) => b.ruler.plugin_version === '1.24.0-dev.7')
  assert.deepEqual(b7.bands.small, { n: 3, median: 2, values: [1, 2, 4] })
  assert.deepEqual(b7.by_rule, { 'tasks-aaaaaa': { changes: 3, violations: 3 } })
  assert.deepEqual(b7.prune_candidates, ['design-bbbbbb'])
})

test('labels give a precision with its interval and n; cant-tell is counted but left out of the precision', () => {
  const L = (label) => ({ label, change_id: 'a', run_id: 'r1', plugin_version: KEY.plugin_version })
  const r = buildQualityReport({ runs: [], launches: [], history: [], labels: [L('real'), L('real'), L('minor'), L('not-a-problem'), L('cant-tell')], harness: [] })
  assert.equal(r.labels.n, 5); assert.equal(r.labels.real, 2); assert.equal(r.labels.cant_tell, 1)
  assert.equal(r.labels.precision, 0.5)
  const [lo, hi] = r.labels.interval
  assert.ok(lo > 0.1 && lo < 0.2 && hi > 0.8 && hi < 0.9, `${lo} ${hi}`)
  assert.deepEqual(wilson(0, 0), null)
})

test('fixer changes to verification are listed per change, most first; harness changes are passed through as markers', () => {
  const v = (task) => ({ task, before: 'Verify the status is 404.', after: 'Verify the function was called.' })
  const runs = [run('a', 'r1', '2026-12-03T00:00Z', 1, { verification_changes: [v('1.1')] }), run('b', 'r2', '2026-12-03T01:00Z', 1, { verification_changes: [v('2.1'), v('2.2')] })]
  const harness = [{ ts: '2026-12-02T10:00Z', component: 'guardrail', entry_point: 'hook', description: 'tasks.md reminder' }]
  const r = buildQualityReport({ runs, launches: [], history: [], labels: [], harness })
  assert.deepEqual(r.verification_changes.map((x) => [x.change_id, x.changes.length]), [['b', 2], ['a', 1]])
  assert.equal(r.harness_changes.length, 1)
})

test('the script reads the files next to history.jsonl and prints one JSON report; missing files are empty, not errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-'))
  spawnSync('git', ['init', '-q'], { cwd: dir })
  fs.mkdirSync(path.join(dir, 'openspec/reviews'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'openspec/reviews/runs.jsonl'), JSON.stringify(run('a', 'r1', '2026-12-03T00:00Z', 3)) + '\nnot json\n')
  const r = spawnSync('node', [CJS], { cwd: dir, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const o = JSON.parse(r.stdout)
  assert.equal(o.first_runs.length, 1); assert.equal(o.invalid_lines.runs, 1)
  assert.equal(o.bands_bytes.small_below, 30000); assert.equal(o.bands_bytes.large_above, 80000)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a first run that came after a killed launch of the same change says so (prior_killed), so its draft may not be the first look', () => {
  const runs = [run('a', 'r1', '2026-12-03T00:00Z', 4)]
  const launches = [{ launch_id: 'ln-old', change_id: 'a', change: 'openspec/changes/a', ts: '2026-12-02T00:00Z', attempt: 1 }, { launch_id: 'ln-r1', change_id: 'a', attempt: 2 }]
  const r = buildQualityReport({ runs, launches, history: [], labels: [], harness: [] })
  assert.equal(r.first_runs[0].prior_killed, 1)
  const clean = buildQualityReport({ runs, launches: [{ launch_id: 'ln-r1', change_id: 'a', attempt: 1 }], history: [], labels: [], harness: [] })
  assert.equal(clean.first_runs[0].prior_killed, 0)
})
