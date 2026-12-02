#!/usr/bin/env node
'use strict'
// Deterministic merge of per-angle review reports in a result-review run directory.
//   node merge-findings.cjs <run_dir> --change <rel> [--round <N>] [--no-log] [--log-script <abs>] [--outcomes <file>]
//   node merge-findings.cjs --parse-fixer   (stdin: a fixer report; stdout: {applied[], skipped[], mismatch})
//   node merge-findings.cjs <run_dir> --apply-verify [...]   folds verify/*.json into merged.json (refuted[], verification)
//                           [--expect <angle1,angle2,...>]
// --expect names the angles that must have reported; one with no <angle>.json is recorded as an
// invalid report ("no report written") and marks every file not_reviewed.
// Issues dedup on normalized location + lowercased trimmed title; after the pattern sweep, every issue
// that shares a `pattern` (the construct at fault) folds into one, across titles and across files: the
// worst-severity entry survives, the others' titles go into `rationale`, locations are joined.
// merged.json `complete` is false when any report is invalid or any file is not_reviewed; `verdict`
// stays the severity verdict, so a caller must check `complete` before treating PASS as a pass.
// Writes <run_dir>/merged.json, prints it, then (unless --no-log) appends the merged issues to the
// review history through log-findings.cjs. Logging is best-effort: a failure is reported, exit stays 0.

const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const { SEVERITIES, validateReport, validateVerify, normalizePath } = require('../mcp/schema.cjs')

// Loader-stamped metadata, kept off the report's own keys so validateReport is unaffected.
const ANGLE = Symbol('angle') // file basename; wins over report.angle
const NO_REPORT = Symbol('noReport') // expected angle with no <angle>.json: it has no via
const PARSE_ERROR = Symbol('parseError') // sole violation of an unusable report, e.g. "<angle>.json: invalid JSON: <message>"

const COVERAGE_RANK = { implemented: 0, partial: 1, missing: 2 }
const sevRank = (s) => {
  const i = SEVERITIES.indexOf(s)
  return i === -1 ? SEVERITIES.length : i
}
const arr = (v) => (Array.isArray(v) ? v : [])
// A location is `<path>`, `<path>:<detail>` or (spec runs) `<path> §<section>`; the path part is normalized.
const locPath = (location) => {
  let s = String(location ?? '')
  const j = s.indexOf(' §')
  if (j !== -1) s = s.slice(0, j)
  const i = s.indexOf(':')
  return i === -1 ? s : s.slice(0, i)
}
const pathPart = (location) => normalizePath(locPath(location))
const normTitle = (t) => String(t ?? '').trim().toLowerCase()
const dedupKey = (location, title) => {
  const s = String(location ?? '')
  const p = locPath(s)
  return JSON.stringify([normalizePath(p) + s.slice(p.length), normTitle(title)])
}
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const byWorst = (a, b) => sevRank(a.severity) - sevRank(b.severity) || cmpStr(String(a.location), String(b.location))

// Ordered union of locations deduplicated by path part: a `file:function` entry replaces a bare
// swept path for the same file in place; the first entry seen for a path keeps its position.
// Result runs keep one location per file (the one with detail wins); spec runs keep every distinct
// `<file> §<section>` because the section is the unit the fixer edits.
function unionLocations(lists, mode) {
  if (mode === 'spec') return [...new Set(lists.flat().map((l) => String(l).trim()).filter(Boolean))]
  const out = []
  const at = new Map() // pathPart -> index in out
  for (const loc of lists.flat()) {
    const p = pathPart(loc)
    if (!at.has(p)) {
      at.set(p, out.length)
      out.push(loc)
    } else if (!String(out[at.get(p)]).includes(':') && String(loc).includes(':')) {
      out[at.get(p)] = loc
    }
  }
  return out
}

// One issue per pattern (the construct at fault), whatever the titles or files. Patterns shorter than
// MIN_PATTERN characters are too generic to identify a construct and never fold.
const MIN_PATTERN = 3
// trailing sentence punctuation is not part of the construct (`Exports are CSV only.` = `Exports are CSV only`)
const foldKey = (p) => { if (typeof p !== 'string') return null; const t = p.trim().replace(/[.,;:]+$/, ''); return t.length >= MIN_PATTERN ? t : null }

// The construct a pattern names, independent of the statement around it: `return int(s)`, `x = int(raw)`
// and `int(` all have the head `int(`. Operator/expression patterns are kept whole. Bare identifiers and
// keywords give null (a head sweep on them would spray locations).
const KEYWORDS = new Set(['self', 'none', 'if', 'for', 'return', 'true', 'false', 'null', 'nil', 'this', 'await', 'else', 'while', 'def', 'func', 'var', 'let', 'const', 'elif', 'switch', 'catch', 'with', 'except', 'unless', 'until', 'foreach'])
// `x = …` / `x := …` is stripped as an assignment target; `x == …` is a comparison and stays whole
const ASSIGN = /^[A-Za-z_][\w.]*\s*(:=|=(?!=)|\+=|-=)\s*/
// the callee of `a.b.c(` is `c(`: the receiver is part of the statement, not the construct; a keyword callee (`if (`) is not a call
const callee = (name) => { const last = name.split('.').pop(); return KEYWORDS.has(last.toLowerCase()) ? null : `${last}(` }
function constructHead(pattern) {
  const key = foldKey(pattern)
  if (key === null) return null
  let s = key.replace(/^(return|await|yield)\s+/, '').replace(ASSIGN, '').trim()
  const call = s.match(/^([A-Za-z_][\w.]*)\s*\(/)
  if (call) return callee(call[1])
  if (/^[A-Za-z_]\w*$/.test(s)) return null
  return s.length >= MIN_PATTERN ? s : null
}
const HEAD_CAP = 5   // a head found in more files than this is too generic to join on

// Fold key: the pattern with the statement around it stripped, whitespace removed, quotes unified, and a
// single call reduced to its head. Two angles describing one construct with different spacing, quoting or
// arguments fold on this key; null below MIN_PATTERN.
function normKey(pattern) {
  const key = foldKey(pattern)
  if (key === null) return null
  let s = key.replace(/^(return|await|yield)\s+/, '').replace(ASSIGN, '').trim()
  const call = s.match(/^([A-Za-z_][\w.]*)\s*\((?:[^()]|\([^()]*\))*\)$/)
  const head = call ? callee(call[1]) : null
  if (head !== null) return head
  s = s.replace(/\s+/g, '').replace(/'/g, '"')
  return s.length >= MIN_PATTERN ? s : null
}
const recLines = (r) => String(r ?? '').split('\n').map((l) => l.trim()).filter(Boolean)
// A bare head (`len(`) that the patch adds in more than HEAD_CAP files names no particular defect:
// such a key folds within a file only. `opts.genericHead(head)` answers that from the patch.
const isBareHead = (k) => /^\w+\($/.test(k)
const SEP = '\u0000'
const baseKey = (k) => k.split(SEP)[0]
// `int(` is contained in `int(s)` but not in `print(`: the shorter key must start at a word boundary
const containsKey = (longK, shortK) => {
  for (let at = longK.indexOf(shortK); at !== -1; at = longK.indexOf(shortK, at + 1)) if (at === 0 || !/\w/.test(longK[at - 1])) return true
  return false
}
function foldByPattern(issues, opts = {}) {
  const groups = new Map()
  const out = []
  for (const i of issues) {
    let k = normKey(i.pattern)
    if (k === null) {
      out.push({ ...i, folded: 0 })
      continue
    }
    if (isBareHead(k) && opts.genericHead && opts.genericHead(k)) k = `${k}${SEP}${pathPart(i.location)}`
    if (!groups.has(k)) {
      groups.set(k, [])
      out.push(groups.get(k))
    }
    groups.get(k).push(i)
  }
  // Same-file containment: a group whose key contains a shorter group's key joins it when the two
  // groups share a file (`int(s)` and `int(` on a.py). Never across files on containment alone, and
  // never in spec mode: prose patterns contain one another by accident ("rollback" in "rollback owner").
  const keys = opts.mode === 'spec' ? [] : [...groups.keys()].sort((x, y) => baseKey(x).length - baseKey(y).length)
  for (const longK of keys) {
    const longG = groups.get(longK)
    if (!longG || !longG.length) continue
    for (const shortK of keys) {
      if (shortK === longK || baseKey(shortK).length >= baseKey(longK).length || !containsKey(baseKey(longK), baseKey(shortK))) continue
      const shortG = groups.get(shortK)
      if (!shortG || !shortG.length) continue
      const shortFiles = new Set(shortG.map((i) => pathPart(i.location)))
      if (!longG.some((i) => shortFiles.has(pathPart(i.location)))) continue
      shortG.push(...longG.splice(0, longG.length))
      break
    }
  }
  return out.filter((g) => !Array.isArray(g) || g.length).map((g) => {
    if (!Array.isArray(g)) return g
    if (g.length === 1) return { ...g[0], folded: 0 }
    const sorted = [...g].sort(byWorst)
    const [survivor, ...rest] = sorted
    const seenTitles = new Set([normTitle(survivor.title)])
    const rationale = []
    for (const r of rest) {
      if (seenTitles.has(normTitle(r.title))) continue
      seenTitles.add(normTitle(r.title))
      rationale.push(`"${r.title}" (${(r.angles || []).join(', ')})`)
    }
    const recs = []
    for (const l of sorted.flatMap((i) => recLines(i.recommendation))) if (!recs.includes(l)) recs.push(l)
    return {
      ...survivor,
      locations: unionLocations(sorted.map((i) => i.locations), opts.mode),
      angles: [...new Set(sorted.flatMap((i) => i.angles))].sort(),
      recommendation: recs.join('\n'),
      ...(rationale.length && { rationale: rationale.join('\n') }),
      folded: rest.length,
    }
  })
}
const hasPattern = (p) => typeof p === 'string' && p.trim() !== ''

// Undo git's C-style path quoting ("b/caf\303\251.py"): escapes and octal bytes, decoded as UTF-8.
const C_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }
function unquoteGitPath(s) {
  if (!(s.length >= 2 && s.startsWith('"') && s.endsWith('"'))) return s
  const bytes = []
  const body = s.slice(1, -1)
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'))
      continue
    }
    const oct = /^[0-7]{3}/.exec(body.slice(i + 1))
    if (oct) {
      bytes.push(parseInt(oct[0], 8))
      i += 3
    } else {
      const n = body[++i]
      bytes.push(n in C_ESCAPES ? C_ESCAPES[n] : n.charCodeAt(0))
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

// Post-image path from a `+++ ` header; null for `/dev/null` (deleted file) or an unknown shape.
// git appends a tab after a name containing a space; it is not part of the path.
function plusPath(line) {
  const raw = unquoteGitPath(line.slice(4).replace(/\t$/, ''))
  return raw.startsWith('b/') ? normalizePath(raw.slice(2)) : null
}

// { normalizedPath -> addedLines[] }. Each `diff --git ` line starts a section with no file; the file
// comes from its `+++ b/<path>` header (the `diff --git a/x b/y` header is ambiguous when a path holds
// ` b/`). Lines are collected only inside hunks, so a hunk's `+++content` line is an added line.
// A file may appear in several sections (WORKTREE: unstaged then staged diffs).
function addedLinesByFile(diffPatch) {
  const out = new Map()
  let cur = null
  let inHunk = false
  for (const line of String(diffPatch || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      cur = null
      inHunk = false
    } else if (!inHunk && line.startsWith('+++ ')) {
      cur = plusPath(line)
      if (cur && !out.has(cur)) out.set(cur, [])
    } else if (line.startsWith('@@')) {
      inHunk = true
    } else if (inHunk && cur && line.startsWith('+')) {
      out.get(cur).push(line.slice(1))
    }
  }
  return out
}

// opts.expect: angle names that must have reported; each one without a report becomes an
// invalid_reports entry ("no report written") and is not_reviewed_by on every manifest file.
function merge(manifest, reports, diffPatch, opts = {}) {
  const manifestFiles = arr(manifest && manifest.files)
  const given = arr(reports).map((r) => ({ r, angle: String((r && r[ANGLE]) ?? (r && r.angle) ?? '') }))
  const present = new Set(given.map((e) => e.angle))
  const missing = [...new Set(arr(opts.expect))]
    .filter((a) => typeof a === 'string' && a !== '' && !present.has(a))
    .map((angle) => ({ r: { [NO_REPORT]: true, [PARSE_ERROR]: 'no report written' }, angle }))
  const entries = given
    .concat(missing)
    .sort((a, b) => (a.angle < b.angle ? -1 : a.angle > b.angle ? 1 : 0))

  const angles = []
  const via = {}
  const invalid = []
  const fileReports = new Map() // angle -> Map(normalizedPath -> file entry)
  const byKey = new Map()
  const coverage = new Map()

  for (const { r, angle } of entries) {
    angles.push(angle)
    if (!(r && r[NO_REPORT])) via[angle] = r && r.via === 'report_review' ? 'report_review' : 'file'
    const perFile = new Map()
    fileReports.set(angle, perFile)
    if (r && r[PARSE_ERROR]) {
      invalid.push({ angle, violations: [r[PARSE_ERROR]] })
      continue
    }
    const violations = validateReport(r, manifestFiles, { verdictRule: false, mode: manifest.mode })
    if (violations.length) invalid.push({ angle, violations })
    if (!r || typeof r !== 'object') continue

    for (const f of arr(r.files)) {
      if (f && typeof f.path === 'string') perFile.set(normalizePath(f.path), f)
    }
    for (const issue of arr(r.issues)) {
      if (!issue || typeof issue !== 'object') continue
      const key = dedupKey(issue.location, issue.title)
      const prev = byKey.get(key)
      if (!prev) {
        byKey.set(key, { worst: issue, recs: [issue.recommendation], patterns: [issue.pattern], rules: [issue.rule], angles: new Set([angle]) })
        continue
      }
      prev.angles.add(angle)
      prev.recs.push(issue.recommendation)
      prev.patterns.push(issue.pattern)
      prev.rules.push(issue.rule)
      if (sevRank(issue.severity) < sevRank(prev.worst.severity)) {
        prev.patterns.unshift(issue.pattern)
        prev.worst = issue
      }
    }
    for (const c of arr(r.coverage)) {
      if (!c || typeof c.requirement !== 'string') continue
      const prev = coverage.get(c.requirement)
      if (!prev) {
        coverage.set(c.requirement, { ...c })
        continue
      }
      if ((COVERAGE_RANK[c.status] ?? -1) > (COVERAGE_RANK[prev.status] ?? -1)) prev.status = c.status
      if (prev.location === undefined && c.location !== undefined) prev.location = c.location
    }
  }

  const added = addedLinesByFile(diffPatch)
  const issues = [...byKey.values()].map(({ worst, recs, patterns, rules, angles: as }) => {
    const pattern = patterns.find(hasPattern)
    const rule = [worst.rule, ...rules].find((r) => typeof r === 'string' && r)
    const issue = {
      severity: worst.severity,
      title: worst.title,
      location: worst.location,
      locations: [worst.location],
      category: worst.category,
      ...(pattern !== undefined && { pattern }),
      ...(rule !== undefined && { rule }),
      expected: worst.expected,
      actual: worst.actual,
      impact: worst.impact,
      recommendation: recs.filter((x) => typeof x === 'string' && x !== '').join('\n'),
      angles: [...as].sort(),
    }
    // the sweep uses the same threshold as the fold: a 1–2 char pattern would match every file
    const key = foldKey(pattern)
    if (key !== null) {
      const own = pathPart(worst.location)
      for (const [file, lines] of added) {
        if (file === own || issue.locations.includes(file)) continue
        if (lines.some((l) => l.includes(key))) issue.locations.push(file)
      }
      // second pass on the construct head (`int(` for `return int(s)`), word-bounded on the left (a `.` receiver is allowed: `row.split(` holds `split(`) and
      // capped: a head present in more than HEAD_CAP other files is too generic to be the same defect
      const head = constructHead(pattern)
      if (head !== null && head !== key) {
        const esc = head.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp(`(^|[^\\w])${esc}`)
        const hits = []
        for (const [file, lines] of added) {
          if (file === own || issue.locations.includes(file)) continue
          if (lines.some((l) => re.test(l))) hits.push(file)
        }
        if (hits.length && hits.length <= HEAD_CAP) { issue.locations.push(...hits); issue.swept_by_head = hits }
      }
    }
    return issue
  })
  const genericHead = (head) => {
    const re = new RegExp(`(^|[^\\w])${head.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
    let n = 0
    for (const [, lines] of added) if (lines.some((l) => re.test(l)) && ++n > HEAD_CAP) return true
    return false
  }
  const folded = foldByPattern(issues, { genericHead, mode: manifest.mode === 'spec' ? 'spec' : 'result' }).sort(byWorst)
  // stable ids: the verifier names issues by them and verify/<batch>.json refers back to them
  folded.forEach((i, k) => { i.id = `F${k + 1}` })

  const files = manifestFiles.map((p) => {
    const np = normalizePath(p)
    const seen = angles.map((a) => fileReports.get(a).get(np))
    const notReviewedBy = angles.filter((_, i) => !seen[i])
    const reported = seen.filter(Boolean)
    const issueCount = reported.reduce((n, f) => n + (Number.isInteger(f.issue_count) ? f.issue_count : 0), 0)
    let verdict = 'clean'
    if (notReviewedBy.length) verdict = 'not_reviewed'
    else if (reported.some((f) => f.verdict === 'issues')) verdict = 'issues'
    else if (reported.length && reported.every((f) => f.verdict === 'skimmed')) verdict = 'skimmed'
    return { path: p, verdict, issue_count: issueCount, not_reviewed_by: notReviewedBy }
  })
  // submodules the setup script could not expand are not reviewed, whatever the angles say
  for (const sk of arr(manifest && manifest.skipped_submodules)) {
    if (sk && typeof sk.path === 'string') files.push({ path: `${sk.path}/ (submodule ${sk.reason || 'skipped'})`, verdict: 'not_reviewed', issue_count: 0, not_reviewed_by: ['setup'] })
  }

  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, 0]))
  for (const i of folded) if (i.severity in counts) counts[i.severity]++

  return {
    run_id: manifest && manifest.run_id,
    angles,
    via,
    invalid_reports: invalid,
    files,
    issues: folded,
    coverage: [...coverage.values()],
    verdict: counts.CRITICAL + counts.HIGH > 0 ? 'FAIL' : 'PASS',
    complete: invalid.length === 0 && files.every((f) => f.verdict !== 'not_reviewed'),
    counts,
  }
}

// Every <run_dir>/*.json except manifest.json and merged.json, stamped with its basename as angle.
// Files in a run dir that are not angle reports: the setup's manifest, this script's output, and the
// orchestrator's outcomes file (report_review refuses these names as angles).
const ORCHESTRATOR_FILES = new Set(['manifest.json', 'merged.json', 'merged.pre-verify.json', 'outcomes.json'])
// Verification: fold verify/*.json (one file per verifier batch) into a merged result. Refuted issues
// leave `issues` for `refuted[]`; unverified ones drop one severity level (LOW stays LOW); the rest are
// confirmed or not_checked. counts and verdict are recomputed; complete is untouched (verification never
// adds or removes files). Returns { merged, unknown: [ids the verifier named that merged.json lacks] }.
function applyVerify(merged, verifyReports, invalidFiles = []) {
  const byId = new Map()
  const unknown = []
  const known = new Set(merged.issues.map((i) => i.id))
  for (const rep of verifyReports) for (const v of arr(rep.verdicts)) {
    if (!known.has(v.id)) { unknown.push(v.id); continue }
    if (!byId.has(v.id)) byId.set(v.id, v)
  }
  const issues = []
  const refuted = []
  const summary = { checked: 0, confirmed: 0, refuted: 0, unverified: 0, not_checked: 0 }
  for (const i of merged.issues) {
    const v = byId.get(i.id)
    if (!v) { summary.not_checked++; issues.push({ ...i, verified: 'not_checked' }); continue }
    summary.checked++
    summary[v.status]++
    if (v.status === 'refuted') { refuted.push({ ...i, verified: 'refuted', evidence: v.evidence }); continue }
    if (v.status === 'unverified') {
      const k = SEVERITIES.indexOf(i.severity)
      const severity = k === -1 ? i.severity : SEVERITIES[Math.min(k + 1, SEVERITIES.length - 1)]
      issues.push({ ...i, severity, verified: 'unverified', evidence: v.evidence })
      continue
    }
    issues.push({ ...i, verified: 'confirmed', evidence: v.evidence })
  }
  issues.sort(byWorst)
  const counts = Object.fromEntries(SEVERITIES.map((sv) => [sv, issues.filter((i) => i.severity === sv).length]))
  return {
    merged: { ...merged, issues, refuted, counts, verdict: counts.CRITICAL + counts.HIGH > 0 ? 'FAIL' : 'PASS', verification: { ...summary, invalid_files: invalidFiles } },
    unknown,
  }
}
// verify/*.json may be hand-written (the tool's fallback), so each file is parsed and validated here
// exactly as the tool would: a file that fails is listed in verification.invalid_files and verifies nothing.
function loadVerifyReports(runDir, mergedIds) {
  const dir = path.join(runDir, 'verify')
  const out = { reports: [], invalid: [] }
  if (!fs.existsSync(dir)) return out
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    const file = `verify/${f}`
    let rep
    try { rep = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) } catch (e) { out.invalid.push({ file, violations: [`invalid JSON: ${e.message}`] }); continue }
    const v = validateVerify(rep, mergedIds)
    if (v.length) { out.invalid.push({ file, violations: v }); continue }
    out.reports.push(rep)
  }
  return out
}

function loadReports(runDir) {
  return fs
    .readdirSync(runDir)
    .filter((f) => f.endsWith('.json') && !ORCHESTRATOR_FILES.has(f))
    .sort()
    .map((f) => {
      const angle = f.slice(0, -'.json'.length)
      let r
      try {
        r = JSON.parse(fs.readFileSync(path.join(runDir, f), 'utf8'))
      } catch (e) {
        return { [ANGLE]: angle, [PARSE_ERROR]: `${f}: invalid JSON: ${e.message}` }
      }
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        return { [ANGLE]: angle, [PARSE_ERROR]: `${f}: report must be a JSON object` }
      }
      r[ANGLE] = angle
      return r
    })
}

function parseArgs(argv) {
  const o = { runDir: null, change: null, round: '1', expect: [], log: true, logScript: path.join(__dirname, 'log-findings.cjs') }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--change') o.change = argv[++i]
    else if (a === '--round') o.round = argv[++i]
    else if (a === '--log-script') o.logScript = argv[++i]
    else if (a === '--no-log') o.log = false
    else if (a === '--outcomes') o.outcomes = argv[++i]
    else if (a === '--apply-verify') o.applyVerify = true
    else if (a === '--expect') o.expect = String(argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    else if (a.startsWith('--')) throw new Error(`unknown argument: ${a}`)
    else if (o.runDir === null) o.runDir = a
    else throw new Error(`unexpected argument: ${a}`)
  }
  if (!o.runDir) throw new Error('<run_dir> is required')
  if (o.applyVerify && !o.change && !o.outcomes) o.log = false   // a bare --apply-verify rewrites merged.json only
  if (o.log && !o.change) throw new Error('--change is required unless --no-log')
  if (!o.round) throw new Error('--round needs a value')
  return o
}

// The fixers end their output with a fixed block the orchestrators paste back through
// `--parse-fixer`; the parsed list feeds history outcomes (applied → fixed, skipped → open).
//   FIXER-RESULT
//   APPLIED: <n>
//   - <title> @ <location>
//   SKIPPED: <n>
//   - <title> @ <location> — <reason>
//   END
function parseFixerReport(text) {
  const lines = String(text ?? '').split('\n').map((l) => l.trim())
  const start = lines.indexOf('FIXER-RESULT')
  if (start === -1) return null
  const out = { applied: [], skipped: [], declared: { applied: null, skipped: null }, mismatch: false }
  let section = null
  for (const line of lines.slice(start + 1)) {
    if (line === 'END') break
    let m
    if ((m = line.match(/^APPLIED:\s*(\d+)/))) { section = 'applied'; out.declared.applied = Number(m[1]); continue }
    if ((m = line.match(/^SKIPPED:\s*(\d+)/))) { section = 'skipped'; out.declared.skipped = Number(m[1]); continue }
    if (!section || !line.startsWith('- ')) continue
    let body = line.slice(2)
    let reason
    if (section === 'skipped') {
      // the reason comes off first: it may itself contain " @ "
      const dash = body.indexOf(' — ')
      if (dash !== -1) { reason = body.slice(dash + 3).trim(); body = body.slice(0, dash) }
    }
    const at = body.lastIndexOf(' @ ')
    if (at === -1) continue
    const title = body.slice(0, at).trim()
    const rest = body.slice(at + 3)
    const entry = { title, location: rest.trim() }
    if (section === 'skipped') entry.reason = reason ?? ''
    out[section].push(entry)
  }
  out.mismatch = (out.declared.applied !== null && out.declared.applied !== out.applied.length) ||
    (out.declared.skipped !== null && out.declared.skipped !== out.skipped.length)
  return out
}

function main(argv) {
  if (argv[0] === '--parse-fixer') {
    const parsed = parseFixerReport(fs.readFileSync(0, 'utf8'))
    if (parsed === null) { process.stderr.write('merge-findings: no FIXER-RESULT block on stdin\n'); process.exit(1) }
    process.stdout.write(JSON.stringify(parsed) + '\n')
    return
  }
  const die = (msg) => {
    process.stderr.write(`merge-findings: ${msg}\n`)
    process.exit(2)
  }
  let o, manifest, reports
  try {
    o = parseArgs(argv)
  } catch (e) {
    die(e.message)
  }
  const runDir = path.resolve(o.runDir)
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8'))
    reports = loadReports(runDir)
  } catch (e) {
    die(`cannot read run dir ${runDir}: ${e.message}`)
  }
  let diff = ''
  try {
    diff = fs.readFileSync(path.join(runDir, 'diff.patch'), 'utf8')
  } catch {
    // no diff.patch: the pattern sweep simply finds nothing
  }

  // --apply-verify re-merges from the angle reports, so the expected angles of the merge it is
  // re-doing must survive: take them from the existing merged.json (its angles plus the angles that
  // wrote no report) in addition to --expect, or a missing angle would silently become complete.
  let expect = o.expect
  if (o.applyVerify) {
    for (const name of ['merged.json', 'merged.pre-verify.json']) {
      try {
        const prev = JSON.parse(fs.readFileSync(path.join(runDir, name), 'utf8'))
        expect = [...new Set([...expect, ...arr(prev.angles), ...arr(prev.invalid_reports).map((r) => r.angle)])].filter((a) => typeof a === 'string' && a)
      } catch { /* no previous merge */ }
    }
  }
  let merged = merge(manifest, reports, diff, { expect })
  if (o.applyVerify) {
    const { reports: verifyReports, invalid } = loadVerifyReports(runDir, merged.issues.map((i) => i.id))
    for (const bad of invalid) process.stderr.write(`merge-findings: verification: ${bad.file} ignored: ${bad.violations.join('; ')}\n`)
    if (!verifyReports.length && !invalid.length) {
      process.stderr.write('merge-findings: verification: none (no verify/*.json in the run dir)\n')
    } else {
      fs.writeFileSync(path.join(runDir, 'merged.pre-verify.json'), JSON.stringify(merged, null, 2) + '\n')
      const r = applyVerify(merged, verifyReports, invalid)
      merged = r.merged
      if (r.unknown.length) process.stderr.write(`merge-findings: verification: ${r.unknown.length} verdict(s) for ids merged.json does not hold, skipped: ${r.unknown.join(', ')}\n`)
    }
  }
  const json = JSON.stringify(merged, null, 2)
  fs.writeFileSync(path.join(runDir, 'merged.json'), json + '\n')
  process.stdout.write(json + '\n')
  if (o.applyVerify && !merged.verification) process.stdout.write('verification: none\n')
  if (!o.log) return

  // v3 rows: the merge is always the Claude engine's review (result, or spec when manifest.mode is spec)
  // refuted issues are logged too, as dismissed: the rules loop must see what the verifier threw out
  const toRow = (i, extra = {}) => ({
    severity: i.severity,
    title: i.title,
    location: i.location,
    category: i.category,
    engine: 'claude',
    engines: ['claude'],
    locations: i.locations,
    pattern: typeof i.pattern === 'string' && i.pattern.trim() ? i.pattern : null,
    ...(typeof i.rule === 'string' && i.rule ? { rule_id: i.rule } : {}),
    ...extra,
  })
  const rows = [...merged.issues.map((i) => toRow(i)), ...arr(merged.refuted).map((i) => toRow(i, { outcome: 'dismissed' }))]
  // outcome: a reviewed finding is open unless the orchestrator's outcomes file (what the fixer applied,
  // what the human took) says otherwise
  const isNode = /\.c?js$/.test(o.logScript)
  const source = manifest.mode === 'spec' ? 'spec' : 'result'
  const logArgs = ['--change', o.change, '--source', source, '--round', String(o.round), '--outcome', 'open', ...(o.outcomes ? ['--outcomes', o.outcomes] : []), ...(manifest.run_id ? ['--run-id', String(manifest.run_id)] : [])]
  const r = spawnSync(isNode ? process.execPath : o.logScript, isNode ? [o.logScript, ...logArgs] : logArgs, {
    input: JSON.stringify(rows),
    cwd: manifest.working_directory || runDir,
    encoding: 'utf8',
  })
  if (r.status === 0) {
    process.stdout.write(r.stdout.endsWith('\n') ? r.stdout : r.stdout + '\n')
  } else {
    const why = (r.error && r.error.message) || (r.stderr || '').trim() || `exit ${r.status}`
    process.stdout.write(`findings not logged: ${why}\n`)
  }
}

if (require.main === module) main(process.argv.slice(2))

module.exports = { merge, loadReports, foldByPattern, constructHead, normKey, parseFixerReport, applyVerify }
