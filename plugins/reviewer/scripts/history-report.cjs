#!/usr/bin/env node
'use strict'
// A deterministic summary of history.jsonl, so `/reviewer:init --from-history` reads a few KB instead of the whole file
// (the file grows by about 100 KB per run; at 1.9 MB it is about 630k tokens, more than a session holds).
//
//   node history-report.cjs [--root <abs>] [--history <file>] [--top N] [--sample N]
//
// Every non-blank line lands in exactly one bucket, so nothing disappears silently:
//   invalid    not JSON, not an object, or missing a string `change` or `title` (the cut-off last line of a write that died too)
//   superseded an earlier row of a finding that the same run logged again later (same run_id and roots): only its last row counts
//   settled    outcome `accepted` or `dismissed`: the user already decided them, they never become rules
//   escalated  outcome `escalated`: waiting on a human, listed on their own
//   systemic   in a group seen in 2 or more distinct changes: a candidate rule
//   incident   in a group seen in one change only
// A group is one violated project rule (`rule_id`), else one pattern (merge-findings' normKey: spacing, quotes and the statement around a call do not matter); a row with
// no usable pattern groups by category plus the significant words of its title (fold-findings' titleKey).
// `--top` (default 40) caps the systemic groups listed, widest first; `dropped` says what the cap left out. The row buckets
// still count the dropped groups. Single-change rows are summarised as a count per category and a capped sample of titles
// (`--sample`, default 30; the per-category count names the 12 busiest categories and sums the rest), because a problem worded differently in every change never meets itself in a group.
const fs = require('fs')
const { normKey } = require('./merge-findings.cjs')
const { titleKey } = require('./fold-findings.cjs')
const { resolvePaths } = require('./read-rules.cjs')

const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']
const rank = (s) => { const i = SEVERITIES.indexOf(String(s ?? '').toUpperCase()); return i === -1 ? SEVERITIES.length : i }
const SETTLED = ['accepted', 'dismissed']
const CATEGORIES = 12   // categories are free text (60+ distinct in one real history): the busiest 12 are named, the rest summed
const isStr = (v) => typeof v === 'string' && v.trim() !== ''

function groupKey(r) {
  if (typeof r.rule_id === 'string' && r.rule_id) return `r:${r.rule_id}`
  const p = typeof r.pattern === 'string' ? normKey(r.pattern) : null
  return p !== null ? `p:${p}` : `c:${String(r.category ?? '')}|${titleKey(r.title)}`
}

function parseLines(text) {
  const lines = text.split('\n')
  const rows = [], invalid = []
  let total = 0, last = -1, lastOk = false
  lines.forEach((line, i) => {
    if (line.trim() === '') return
    total++; last = i
    let v
    try { v = JSON.parse(line) } catch { v = undefined }
    lastOk = !!v && typeof v === 'object' && !Array.isArray(v) && isStr(v.change) && isStr(v.title)
    if (lastOk) rows.push(v); else invalid.push(i + 1)
  })
  // a write that died leaves a last line without its newline that is not a whole row
  return { rows, invalid, total, truncated: last !== -1 && !lastOk && !text.endsWith('\n') }
}

function buildReport(text, opts) {
  const { rows, invalid, total, truncated } = parseLines(text)
  const settledBy = { accepted: 0, dismissed: 0 }
  const groups = new Map(), escalated = new Map()
  const add = (map, r) => {
    const k = groupKey(r)
    let g = map.get(k)
    if (!g) { g = { key: k, rule_id: typeof r.rule_id === 'string' && r.rule_id ? r.rule_id : null, rows: 0, changes: new Set(), worst: r, categories: new Map() }; map.set(k, g) }
    g.rows++; g.changes.add(r.change)
    if (rank(r.severity) < rank(g.worst.severity)) g.worst = r
    g.categories.set(r.category, (g.categories.get(r.category) || 0) + 1)
  }
  // A finding logged in several rounds of one run (rows carry run_id and roots from 1.24 on) counts once, by its last row.
  const lastOf = new Map()
  rows.forEach((r, i) => { const k = typeof r.run_id === 'string' && r.run_id && Array.isArray(r.roots) && r.roots.length ? `${r.run_id}|${[...r.roots].sort().join(',')}` : null; if (k) lastOf.set(k, i) })
  let settled = 0, escalatedRows = 0, superseded = 0
  rows.forEach((r, i) => {
    const k = typeof r.run_id === 'string' && r.run_id && Array.isArray(r.roots) && r.roots.length ? `${r.run_id}|${[...r.roots].sort().join(',')}` : null
    if (k && lastOf.get(k) !== i) { superseded++; return }
    if (SETTLED.includes(r.outcome)) { settled++; settledBy[r.outcome]++; return }
    if (r.outcome === 'escalated') { escalatedRows++; add(escalated, r); return }
    add(groups, r)
  })
  const shape = (g) => ({
    category: isStr(g.worst.category) ? g.worst.category : null,
    title: g.worst.title, pattern: isStr(g.worst.pattern) ? g.worst.pattern : null,
    severity: SEVERITIES.includes(String(g.worst.severity).toUpperCase()) ? String(g.worst.severity).toUpperCase() : null,
    rows: g.rows, changes: g.changes.size,
    ...(g.rule_id ? { rule_id: g.rule_id } : {}),
  })
  const all = [...groups.values()]
  const systemic = all.filter((g) => g.changes.size >= 2).sort((a, b) => b.changes.size - a.changes.size || b.rows - a.rows)
  const incidents = all.filter((g) => g.changes.size < 2)
  const listed = systemic.slice(0, opts.top), dropped = systemic.slice(opts.top)
  const sum = (gs) => gs.reduce((n, g) => n + g.rows, 0)
  const cats = new Map()
  for (const g of incidents) { const c = isStr(g.worst.category) ? g.worst.category : 'unknown'; cats.set(c, (cats.get(c) || 0) + g.rows) }
  const ranked = [...cats.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  const byCat = Object.fromEntries(ranked.slice(0, CATEGORIES))
  const rest = ranked.slice(CATEGORIES).reduce((n, [, v]) => n + v, 0)
  if (rest > 0) byCat['(others)'] = rest
  const escSorted = [...escalated.values()].sort((a, b) => b.rows - a.rows)
  const sample = incidents.slice().sort((a, b) => rank(a.worst.severity) - rank(b.worst.severity) || b.rows - a.rows)
  return {
    rows: { total, invalid: invalid.length, superseded, settled, escalated: escalatedRows, systemic: sum(systemic), incident: sum(incidents) },
    invalid_lines: invalid.slice(0, 10), truncated_last_line: truncated,
    changes: new Set(rows.map((r) => r.change)).size,
    settled_by_outcome: settledBy,
    groups: listed.map(shape),
    dropped: { groups: dropped.length, rows: sum(dropped), widest_changes: dropped.length ? Math.max(...dropped.map((g) => g.changes.size)) : 0 },
    escalated: escSorted.slice(0, opts.top).map(shape),
    escalated_dropped: { groups: Math.max(0, escSorted.length - opts.top), rows: sum(escSorted.slice(opts.top)) },
    incident_by_category: byCat,
    incident_sample: sample.slice(0, opts.sample).map((g) => ({ category: isStr(g.worst.category) ? g.worst.category : null, title: g.worst.title })),
    incident_sample_dropped: Math.max(0, incidents.length - opts.sample),
  }
}

function parseArgs(argv) {
  const o = { root: undefined, history: undefined, top: 40, sample: 30 }
  const whole = (flag, v, min) => { if (!/^\d+$/.test(String(v)) || Number(v) < min) throw new Error(`${flag} needs a whole number of at least ${min}`); return Number(v) }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i] }
    if (a === '--root') o.root = next()
    else if (a === '--history') o.history = next()
    else if (a === '--top') o.top = whole(a, next(), 1)
    else if (a === '--sample') o.sample = whole(a, next(), 0)
    else throw new Error(`unknown argument: ${a}`)
  }
  return o
}

module.exports = { buildReport, parseLines }

if (require.main === module) {
  let o
  try { o = parseArgs(process.argv.slice(2)) } catch (e) { process.stderr.write(`history-report: ${e.message}\n`); process.exit(1) }
  let file
  try { file = o.history || resolvePaths(o.root).history_path } catch (e) { process.stderr.write(`history-report: ${e.message}\n`); process.exit(1) }
  if (!fs.existsSync(file)) { process.stderr.write(`history-report: no review history at ${file}\n`); process.exit(1) }
  const text = fs.readFileSync(file, 'utf8')
  const report = buildReport(text, o)
  process.stdout.write(JSON.stringify({ file: { path: file, bytes: Buffer.byteLength(text) }, ...report }) + '\n')
}
