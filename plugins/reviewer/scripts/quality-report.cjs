#!/usr/bin/env node
'use strict'
// The first-draft quality ruler: how many HIGH and CRITICAL findings the FIRST spec-dual review of each change found, compared only
// between runs measured by the same ruler, and how often the user said such a finding was real. It reads the files next to
// history.jsonl and prints one JSON report.
//
//   node quality-report.cjs [--root <abs>]
//
// first_runs     one per change (changeId): its earliest spec-dual run row that has a round1 summary; banded by start_bytes;
//                prior_killed counts launches of it that never finished before this run (the draft may have been edited since)
// excluded       { change_id, reason }: pre-reviewed (history has a /reviewer:spec row for it before that run), incomplete (round 1
//                ran without an engine or an angle reviewer), no-round1 (a row from before 1.24), killed (a launch row with no run row)
// batches        per ruler key (plugin_version, model, angles, rule_ids): per band { n, median, values } of round-1 HIGH+ counts;
//                by_rule { rule_id: { changes, violations } }; prune_candidates, the rules that no first run of the batch violated
// labels         { n, real, minor, not_a_problem, cant_tell, precision, interval }: precision = real / (real + minor + not-a-problem),
//                with a 95% Wilson interval; cant-tell is counted and left out
// verification_changes  per change, the tasks whose verification text a run changed (before and after), most first: for a person
//                to read as tightened or loosened
// harness_changes       harness-changes.jsonl as given (when a rule, hook or skill changed), to read the batches against
// The size bands are a first guess from the changes seen so far (18 KB to 126 KB); the report prints them.

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { resolvePaths } = require('./read-rules.cjs')
const { changeId } = require('../mcp/schema.cjs')

const BANDS = { small_below: 30000, large_above: 80000 }
const bandOf = (b) => (typeof b !== 'number' ? 'unknown' : b < BANDS.small_below ? 'small' : b > BANDS.large_above ? 'large' : 'medium')
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }

function wilson(k, n, z = 1.96) {
  if (!n) return null
  const p = k / n, d = 1 + (z * z) / n
  const c = (p + (z * z) / (2 * n)) / d, h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d
  const r = (x) => Math.round(x * 1000) / 1000
  return [r(Math.max(0, c - h)), r(Math.min(1, c + h))]
}

function rulerKey(r) {
  const k = { plugin_version: r.plugin_version ?? null, model: r.model ?? null,
    angles: Array.isArray(r.angles) ? [...r.angles].sort() : null, rule_ids: Array.isArray(r.rule_ids) ? [...r.rule_ids].sort() : null }
  return { key: crypto.createHash('sha1').update(JSON.stringify(k)).digest('hex').slice(0, 10), ruler: k }
}

function buildQualityReport({ runs = [], launches = [], history = [], labels = [], harness = [] }) {
  const sd = runs.filter((r) => r && r.command === 'spec-dual' && typeof r.change === 'string').sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
  const firstOf = new Map()
  for (const r of sd) { const id = changeId(r.change); if (!firstOf.has(id)) firstOf.set(id, r) }
  const specBefore = (id, ts) => history.some((h) => h && h.source === 'spec' && typeof h.change === 'string' && changeId(h.change) === id && String(h.ts) < String(ts))
  const excluded = [], first = []
  for (const [id, r] of firstOf) {
    if (!r.round1) { excluded.push({ change_id: id, run_id: r.run_id ?? null, reason: 'no-round1' }); continue }
    if (specBefore(id, r.ts)) { excluded.push({ change_id: id, run_id: r.run_id ?? null, reason: 'pre-reviewed' }); continue }
    if (r.round1.complete === false) { excluded.push({ change_id: id, run_id: r.run_id ?? null, reason: 'incomplete' }); continue }
    const { key } = rulerKey(r)
    const finishedIds = new Set(runs.map((x) => x && x.launch_id).filter(Boolean))
    const priorKilled = launches.filter((l) => l && (l.change_id || (typeof l.change === 'string' ? changeId(l.change) : null)) === id && !finishedIds.has(l.launch_id) && String(l.ts ?? '') < String(r.ts ?? '')).length
    first.push({ change_id: id, change: r.change, prior_killed: priorKilled, run_id: r.run_id ?? null, ts: r.ts ?? null, ruler_key: key, band: bandOf(r.start_bytes), start_bytes: r.start_bytes ?? null,
      high_plus: r.round1.high_plus, findings: r.round1.findings, by_rule: r.round1.by_rule || {} })
  }
  const finished = new Set(runs.map((r) => r && r.launch_id).filter(Boolean))
  const killedSeen = new Set()
  for (const l of launches) {
    if (!l || !l.launch_id || finished.has(l.launch_id)) continue
    const id = l.change_id || (typeof l.change === 'string' ? changeId(l.change) : null)
    const k = `${l.launch_id}|${id}`
    if (killedSeen.has(k)) continue
    killedSeen.add(k)
    excluded.push({ change_id: id, launch_id: l.launch_id, ts: l.ts ?? null, reason: 'killed' })
  }
  excluded.sort((a, b) => String(a.change_id).localeCompare(String(b.change_id)))

  const byKey = new Map()
  for (const f of first) {
    const r = firstOf.get(f.change_id)
    if (!byKey.has(f.ruler_key)) byKey.set(f.ruler_key, { ruler_key: f.ruler_key, ruler: rulerKey(r).ruler, runs: [] })
    byKey.get(f.ruler_key).runs.push(f)
  }
  const batches = [...byKey.values()].map((b) => {
    const bands = {}
    for (const band of ['small', 'medium', 'large', 'unknown']) {
      const values = b.runs.filter((f) => f.band === band).map((f) => f.high_plus).sort((x, y) => x - y)
      if (values.length) bands[band] = { n: values.length, median: median(values), values }
    }
    const byRule = {}
    for (const f of b.runs) for (const [id, n] of Object.entries(f.by_rule)) { byRule[id] = byRule[id] || { changes: 0, violations: 0 }; byRule[id].changes++; byRule[id].violations += n }
    const prune = (b.ruler.rule_ids || []).filter((id) => !byRule[id])
    return { ruler_key: b.ruler_key, ruler: b.ruler, n: b.runs.length, bands, by_rule: byRule, prune_candidates: prune }
  })

  const count = (v) => labels.filter((l) => l && l.label === v).length
  const real = count('real'), minor = count('minor'), notp = count('not-a-problem'), cant = count('cant-tell')
  const judged = real + minor + notp
  const labelSummary = { n: real + minor + notp + cant, real, minor, not_a_problem: notp, cant_tell: cant,
    precision: judged ? Math.round((real / judged) * 1000) / 1000 : null, interval: wilson(real, judged) }

  const vc = new Map()
  for (const r of sd) for (const c of Array.isArray(r.verification_changes) ? r.verification_changes : []) {
    const id = changeId(r.change)
    if (!vc.has(id)) vc.set(id, { change_id: id, changes: [] })
    vc.get(id).changes.push({ run_id: r.run_id ?? null, ...c })
  }
  const verification = [...vc.values()].sort((a, b) => b.changes.length - a.changes.length || a.change_id.localeCompare(b.change_id))

  return { bands_bytes: BANDS, first_runs: first, excluded, batches, labels: labelSummary, verification_changes: verification, harness_changes: harness.filter(Boolean) }
}

function readJsonl(file) {
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return { rows: [], invalid: 0, exists: false } }
  const rows = []; let invalid = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try { const v = JSON.parse(line); if (v && typeof v === 'object' && !Array.isArray(v)) rows.push(v); else invalid++ } catch { invalid++ }
  }
  return { rows, invalid, exists: true }
}

function main() {
  const argv = process.argv.slice(2)
  let root
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') root = argv[++i]
    else throw new Error(`unknown argument: ${argv[i]}`)
  }
  const dir = path.dirname(resolvePaths(root).history_path)
  const names = { runs: 'runs.jsonl', launches: 'launches.jsonl', history: 'history.jsonl', labels: 'labels.jsonl', harness: 'harness-changes.jsonl' }
  const read = Object.fromEntries(Object.entries(names).map(([k, f]) => [k, readJsonl(path.join(dir, f))]))
  const report = buildQualityReport(Object.fromEntries(Object.entries(read).map(([k, v]) => [k, v.rows])))
  process.stdout.write(JSON.stringify({ dir, files: Object.fromEntries(Object.entries(read).map(([k, v]) => [k, v.exists])),
    invalid_lines: Object.fromEntries(Object.entries(read).map(([k, v]) => [k, v.invalid])), ...report }) + '\n')
}

module.exports = { buildQualityReport, wilson, bandOf, BANDS }
if (require.main === module) {
  try { main() } catch (e) { process.stderr.write(`quality-report: ${e.message}\n`); process.exit(1) }
}
