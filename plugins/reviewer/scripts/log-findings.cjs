#!/usr/bin/env node
// Append review findings (JSON array on stdin) to the project's review history JSONL as
// schema-v3 rows (mcp/schema.cjs HISTORY_ROW). Every row is completed (v, ts, normalized change,
// source, integer round, run_id, engines, structured locations, pattern, outcome) and validated;
// an invalid row is dropped and named, the rest are appended. Target:
// <records folder>/history.jsonl, as read-rules.cjs#resolvePaths decides it (.agentic-reviewer/, or a legacy folder until migrated).
//
//   log-findings.cjs --change <id> --source <spec|result|spec-dual> [--round <N>] [--run-id <id>]
//                    [--outcome <default>] [--outcomes <file.json>] < rows.json
// --outcome: the outcome for rows that carry none (default unknown). --outcomes: a JSON array of
// {title, location, outcome} (what the fixer applied / the human escalated); a row matching on
// title + location (else title) takes that outcome.
'use strict'
const fs = require('fs')
const path = require('path')
const { resolvePaths, ensureRecordsDir, appendRecord } = require('./read-rules.cjs')
const { execSync } = require('child_process')
const { validateHistoryRow, normalizeChange, ENGINES, OUTCOMES } = require('../mcp/schema.cjs')

const SOURCES = ['spec', 'result', 'spec-dual']

function usage() {
  return `Usage: log-findings.cjs --change <name> --source <spec|result|spec-dual> [--round <N>] [--run-id <id>] [--outcome <o>] [--outcomes <file>] <<'JSON'
  [ { "severity": "HIGH", "title": "...", "location": "path:fn", "category": "...", "engine": "claude",
      "engines": ["claude"], "locations": ["path:fn"], "pattern": "int(", "outcome": "open" } ]
JSON
engine: claude | codex | code-review | spectra-review | other:<skill> (unknown names become other:<name>;
missing → claude for spec/result). Defaults: engines=[engine],
locations=[location] (each parsed into {path, line|endLine|symbol|section|raw}), pattern=null,
run_id from --run-id (else the row's, else null), outcome from the row, else --outcomes, else --outcome, else unknown.
note (optional): one line, at most 200 characters, the reason for a decision; blank or missing writes no key.
decided_by (optional): human | assistant, who chose the outcome of a row a Step 5 answer settled (fixed, accepted, dismissed).
stance (optional, human only): agreed | deferred | overrode, how the human met the assistant's recommendation (deferred: they could not judge); overrode needs a note.
Null or missing writes no key; a value that breaks the rules makes that row invalid.`
}

function gitRoot(cwd) {
  try { return execSync('git rev-parse --show-toplevel', { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return cwd }
}
function historyPath(root) { return resolvePaths(root).history_path }

// Engine names as stored: the closed vocabulary, the retired aliases mapped, anything else → other:<lowercased>.
const LEGACY = { 'claude-result': 'claude', '': null }
function normalizeEngine(e, source) {
  let v = typeof e === 'string' ? e.trim() : ''
  if (v in LEGACY) v = LEGACY[v]
  if (!v) return ['spec', 'result'].includes(source) ? 'claude' : ''   // spec-dual rows must say which engine
  v = v.toLowerCase()
  if (ENGINES.includes(v) || /^other:/.test(v)) return v
  return `other:${v}`
}

// `path:12` (or `:L12`) → line, `path:12-20` → line/endLine, `path:name` / `name()` / `A::b` → symbol, `path §heading` → section,
// `path` alone → path; anything else keeps the whole string as the path and in `raw`.
function parseLocation(loc) {
  const s = String(loc ?? '').trim()
  const sec = s.indexOf(' §')
  if (sec !== -1) {
    const path = s.slice(0, sec).trim(), section = s.slice(sec + 2).trim()
    if (path && section && !path.includes(':')) return { path, section }
    return { path: s, raw: s }
  }
  const i = s.indexOf(':')
  if (i === -1) return s ? { path: s } : { path: s, raw: s }
  const path = s.slice(0, i), detail = s.slice(i + 1)
  let m
  if (path && (m = detail.match(/^L?(\d+)$/))) return { path, line: Number(m[1]) }
  if (path && (m = detail.match(/^L?(\d+)-L?(\d+)$/))) return { path, line: Number(m[1]), endLine: Number(m[2]) }
  if (path && (m = detail.match(/^([A-Za-z_$][\w.$]*(?:::[A-Za-z_$][\w.$]*)*)(?:\(\))?$/))) return { path, symbol: m[1] }
  return { path: s, raw: s }
}
const keyOf = (title, location) => `${String(title ?? '').trim().toLowerCase()}|${String(location ?? '').trim()}`
function outcomeFor(row, o) {
  if (typeof row.outcome === 'string' && row.outcome) return row.outcome
  if (o.outcomes) {
    const hit = o.outcomes.get(keyOf(row.title, row.location))
    if (hit) return hit
    const byTitle = o.outcomesByTitle.get(String(row.title ?? '').trim().toLowerCase())
    if (byTitle) return byTitle
  }
  return o.outcome
}

// The optional one-line reason for a human decision: kept trimmed; null, blank or missing writes no key at all, so a row
// without a note has the same shape as every row written before notes existed. A wrong type reaches validation.
function noteOf(row) {
  if (row.note === undefined || row.note === null) return {}
  const note = typeof row.note === 'string' ? row.note.trim() : row.note
  return note === '' ? {} : { note }
}

// The decision fields (see decisionProblems in mcp/schema.cjs): kept as given so a wrong value reaches validation and is named;
// null or missing writes no key, so a row the workflow settled on its own has the shape of every older row.
function decisionOf(row) {
  const out = {}
  if (row.decided_by !== undefined && row.decided_by !== null) out.decided_by = row.decided_by
  if (row.stance !== undefined && row.stance !== null) out.stance = row.stance
  return out
}

// The workflow's finding id(s) this row stands for, kept as `roots` (a sorted, de-duplicated list) so a question's ids can be joined to
// the rows it settled. `root` (one id) and `roots` (a folded row's ids) are united; blank or missing writes no key. A wrong type is
// kept as given so it reaches validation and is named.
function rootsOf(row) {
  const given = row.roots
  if (given !== undefined && given !== null && !Array.isArray(given)) return { roots: given }
  const list = [row.root, ...(Array.isArray(given) ? given : [])].filter((x) => x !== undefined && x !== null && !(typeof x === 'string' && !x.trim()))
  if (!list.length) return {}
  return { roots: list.every((x) => typeof x === 'string') ? [...new Set(list.map((x) => x.trim()))].sort() : list }
}

// The fixer's disposition for a finding that was escalated: kept as given so a wrong value reaches validation and is named; null or
// missing writes no key.
// The violated project rule's id (read-rules.cjs), given as `rule` or `rule_id`; kept as given so a malformed id reaches validation
// and is named; blank or missing writes no key.
function ruleOf(row) {
  const v = row.rule_id !== undefined && row.rule_id !== null ? row.rule_id : row.rule
  return v !== undefined && v !== null && !(typeof v === 'string' && !v.trim()) ? { rule_id: typeof v === 'string' ? v.trim() : v } : {}
}

function dispositionOf(row) {
  return row.disposition !== undefined && row.disposition !== null ? { disposition: row.disposition } : {}
}

// Complete one partial row into a v3 row (normalization only; validation happens afterwards).
function completeRow(r, o, ts) {
  const row = r && typeof r === 'object' && !Array.isArray(r) ? r : {}
  const locs = row.locations === undefined || row.locations === null ? [row.location] : Array.isArray(row.locations) ? row.locations : [row.locations]
  const engine = normalizeEngine(row.engine, o.source)
  const rest = (Array.isArray(row.engines) ? row.engines : []).map((e) => normalizeEngine(e, o.source)).filter((e) => e && e !== engine)
  return {
    v: 3, ts, change: normalizeChange(o.change), source: o.source, round: o.round,
    run_id: o.runId !== null ? o.runId : (typeof row.run_id === 'string' ? row.run_id : null),
    engine,
    engines: [engine, ...new Set(rest)].filter(Boolean),
    severity: typeof row.severity === 'string' ? row.severity.toUpperCase() : row.severity,
    category: row.category, title: row.title, location: row.location,
    locations: locs.map((l) => (l && typeof l === 'object' && !Array.isArray(l) ? l : parseLocation(l))),
    pattern: typeof row.pattern === 'string' && row.pattern.trim() ? row.pattern : null,
    outcome: outcomeFor(row, o),
    ...noteOf(row),
    ...decisionOf(row),
    ...rootsOf(row),
    ...dispositionOf(row),
    ...ruleOf(row),
  }
}

function parseArgs(argv) {
  const o = { change: null, source: null, round: 1, runId: null, outcome: 'unknown', outcomes: null, outcomesByTitle: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--change') o.change = argv[++i]
    else if (a === '--outcome') { const v = argv[++i]; if (!OUTCOMES.includes(v)) throw new Error(`--outcome must be one of: ${OUTCOMES.join(', ')} (got ${JSON.stringify(v)})`); o.outcome = v }
    else if (a === '--outcomes') {
      const f = argv[++i]
      let arr
      try { arr = JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { throw new Error(`--outcomes ${f}: ${e.message}`) }
      if (!Array.isArray(arr)) throw new Error(`--outcomes ${f}: must hold a JSON array of {title, location, outcome}`)
      o.outcomes = new Map(); o.outcomesByTitle = new Map()
      for (const x of arr) {
        if (!x || typeof x !== 'object' || !OUTCOMES.includes(x.outcome)) throw new Error(`--outcomes ${f}: every entry needs an outcome in ${OUTCOMES.join(', ')}`)
        o.outcomes.set(keyOf(x.title, x.location), x.outcome)
        o.outcomesByTitle.set(String(x.title ?? '').trim().toLowerCase(), x.outcome)
      }
    }
    else if (a === '--source') o.source = argv[++i]
    else if (a === '--round') { const v = argv[++i]; if (!/^\d+$/.test(String(v))) throw new Error(`--round must be a positive integer (got ${JSON.stringify(v)})`); o.round = Number(v) }
    else if (a === '--run-id') { const v = argv[++i]; if (typeof v !== 'string' || !v.trim()) throw new Error('--run-id needs a value (got an empty or missing one)'); o.runId = v.trim() }
    else if (a === '-h' || a === '--help') { process.stdout.write(usage() + '\n'); process.exit(0) }
    else throw new Error(`unknown argument: ${a}`)
  }
  if (!o.change || !o.source) throw new Error('--change and --source are required')
  if (!SOURCES.includes(o.source)) throw new Error(`--source must be one of: ${SOURCES.join(', ')} (got: ${o.source})`)
  return o
}

function main(argv) {
  let o
  try { o = parseArgs(argv) } catch (e) { process.stderr.write(`log-findings: ${e.message}\n${usage()}\n`); return 1 }
  const input = fs.readFileSync(0, 'utf8')
  if (!input.trim()) { process.stderr.write('log-findings: empty stdin, nothing to log\n'); return 1 }
  let arr
  try { arr = JSON.parse(input) } catch (e) { process.stderr.write(`log-findings: stdin is not JSON: ${e.message}\n`); return 1 }
  if (!Array.isArray(arr)) { process.stderr.write('log-findings: stdin is not a JSON array\n'); return 1 }
  const ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const rows = arr.map((r) => completeRow(r, o, ts))
  // Row-level: a weak row is dropped and named, the rest of the batch is still appended, so one
  // malformed finding never costs the run its history. A batch with rows and no valid one exits 1.
  const kept = []
  let rejected = 0
  rows.forEach((row, i) => {
    const v = validateHistoryRow(row)
    if (v.length) { rejected++; process.stderr.write(`log-findings: row ${i} rejected: ${v.join('; ')}\n`); return }
    kept.push(row)
  })
  if (rows.length && !kept.length) { process.stderr.write(`log-findings: every row rejected; nothing appended\n`); return 1 }
  const root = gitRoot(process.cwd())
  const paths = resolvePaths(root)
  const out = paths.history_path
  try { ensureRecordsDir(paths) } catch (e) { process.stderr.write(`log-findings: ${e.message}\n`); return 1 }
  try { if (kept.length) appendRecord(paths, 'history.jsonl', kept.map((r) => JSON.stringify(r)).join('\n') + '\n') } catch (e) { process.stderr.write(`log-findings: ${e.message}\n`); return 1 }
  process.stdout.write(`logged ${kept.length} finding(s) to ${path.relative(root, out)}${rejected ? ` (${rejected} rejected)` : ''}\n`)
  return 0
}

if (require.main === module) process.exit(main(process.argv.slice(2)))
module.exports = { completeRow, historyPath, parseLocation }
