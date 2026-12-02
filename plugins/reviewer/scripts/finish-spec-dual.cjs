#!/usr/bin/env node
'use strict'
// Step 6 of /reviewer:spec-dual in one call. One heredoc, one Bash call, no shell variable shared between calls (the Bash tool
// does not keep any), in this order:
//   1. apply-answers.cjs   settle the human's Step 5 answers onto the workflow history (by root, across rounds)
//   2. fold-findings.cjs   one entry per defect, for each round
//   3. log-findings.cjs    append that round to history.jsonl, every row carrying the run id; only what is new or changed: a finding
//                          (its roots) re-reported in a later round with the same severity, outcome, location and title writes no row
//                          (`unchanged` counts them), so history grows by changes, not by rounds
//   4. record-run.cjs      append one row for the run to runs.jsonl
//   5. questions           append one row per question asked in Step 5 to questions.jsonl (last, so nothing above can lose it)
// On the first spec-dual run of a change (runs.jsonl holds no earlier one, by changeId) it also hands back `label_sample`: up to 5 of
// the change's round-1 HIGH and CRITICAL findings, picked by a hash of the run id (the same run gives the same sample), for the user
// to label real or not (record-labels.cjs). Later runs hand back an empty list: the first look is what the quality ruler measures.
// and then reports `checkpoint`: how many spec-dual runs runs.jsonl holds for this change (this one included) and how many findings
// the user left unsettled; from the third run on with any unsettled, `prompt` is true and `message` says what to tell the user. It is
// a prompt, never a block, and it never changes the exit code.
//
//   node finish-spec-dual.cjs --change <change> [--run-id <id>] [--launch-id <id from start-run.cjs>] < { "history": [...], "answers": [...], "questions": [...], "result": {...} }
//
// questions (optional): [{ id, header?, question, options: [{label, description?}], chosen, typed?, ids: [finding ids] }], what the user was
// asked and what they picked, copied as shown; a malformed one is rejected alone, never at the cost of an answer or a history row.
// result: { ready, enginesClean, reason?, rounds, fixRounds, needsHuman (a count) }, the Workflow result without its history.
// --run-id: the Workflow's runId (wf_...); blank or missing makes sd-<utc>-<6 hex>, the same for every row of the run.
// stdout: { run_id, settled, unmatched, rejected: [{id, index, reason}], questions_logged, rejected_questions: [{id, index, reason}], questionsError?, rounds: [{round, ok, logged?, error?}], recorded, recordError?, warnings }
// Best-effort, never silent: a step that fails is reported and the next one still runs. The exit code is 1 when anything failed
// or when an answer was rejected, 0 otherwise (an answer for a gate regression that matches no row is only a warning). A malformed
// answer is rejected on its own (apply-answers): the other answers still settle, and the run record counts only the answers kept.
// Malformed includes a `stance` that contradicts the pick recorded in `questions` (the (Recommended) option is agreed, the fixed
// "I can't judge this" option deferred, anything else overrode): that is why `questions` is handed to apply-answers before the settling.

const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const { resolvePaths } = require('./read-rules.cjs')
const { normalizeChange, changeId } = require('../mcp/schema.cjs')
const { foldFindings } = require('./fold-findings.cjs')

const step = (script, args, input) => spawnSync(process.execPath, [path.join(__dirname, script), ...args], { input, encoding: 'utf8', env: process.env })
const firstLine = (s) => String(s || '').trim().split('\n')[0] || ''
// The third run of one change is the point to stop and ask. "Unsettled" is what the user's answers left: a finding whose last row (rounds
// in order) is still escalated or open: no answer, a deferred answer and a rejected answer all leave it so. It is not result.needsHuman,
// which also counts the findings the user has just answered. A run over several changes (one --change each) files every finding under
// the change it names (`change`, matched by changeId) and writes one run row and one checkpoint per change; a finding that names none
// of them goes to the first change, and a warning says how many did.
const CHECKPOINT_RUNS = 3
const UNSETTLED = ['escalated', 'open']
function unsettledCount(history) {
  const last = new Map()
  for (const h of history) for (const f of Array.isArray(h.findings) ? h.findings : []) if (f && typeof f.root === 'string' && f.root) last.set(f.root, f.outcome)
  return [...last.values()].filter((o) => UNSETTLED.includes(o)).length
}
function checkpointOf(change, history) {
  const name = normalizeChange(change)
  const tokens = []
  try {
    const file = path.join(path.dirname(resolvePaths().history_path), 'runs.jsonl')
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      let r; try { r = JSON.parse(line) } catch { continue }
      if (r && r.command === 'spec-dual' && r.change === name) tokens.push(typeof r.tokens === 'number' ? r.tokens : null)
    }
  } catch { /* no runs.jsonl: nothing recorded for this change */ }
  const unsettled = unsettledCount(history)
  const prompt = tokens.length >= CHECKPOINT_RUNS && unsettled > 0
  const known = tokens.filter((t) => t !== null).sort((a, b) => a - b)
  const median = known.length ? known[Math.floor(known.length / 2)] : null
  const message = !prompt ? null
    : `${tokens.length} runs are recorded for ${name} and ${unsettled} finding${unsettled === 1 ? ' is' : 's are'} still unsettled` +
      (median === null ? '' : `; a run on it has cost about ${median} tokens`) +
      '. Say so before proposing another run and ask whether to run again, narrow the change, or accept the rest: this is a prompt, not a block. ' +
      'A run over several changes counts once for each of them.'
  return { change: name, runs_on_change: tokens.length, threshold: CHECKPOINT_RUNS, unsettled, tokens, prompt, message }
}
const LABEL_SAMPLE = 5
function priorRunsOf(change) {
  const id = changeId(change)
  let n = 0
  try {
    const file = path.join(path.dirname(resolvePaths().history_path), 'runs.jsonl')
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      let r; try { r = JSON.parse(line) } catch { continue }
      if (r && r.command === 'spec-dual' && typeof r.change === 'string' && changeId(r.change) === id) n++
    }
  } catch { /* no runs.jsonl */ }
  return n
}
function sampleOf(change, hist, runId) {
  const first = hist.find((h, i) => (Number.isInteger(h.round) ? h.round : i + 1) === 1)
  const raw = first && Array.isArray(first.findings) ? first.findings : []
  if (!raw.length) return []
  const folded = foldFindings(raw.map((f) => { if (!f || typeof f !== 'object') return f; const { change: _c, ...rest } = f; return rest })).findings
  const high = folded.filter((f) => ['HIGH', 'CRITICAL'].includes(String(f.severity).toUpperCase()))
  const key = (f) => crypto.createHash('sha1').update(`${runId}|${[f.root, ...(f.roots || [])].filter(Boolean).sort().join(',')}|${f.title}`).digest('hex')
  return high.map((f) => ({ f, k: key(f) })).sort((a, b) => (a.k < b.k ? -1 : 1)).slice(0, LABEL_SAMPLE).map(({ f }) => ({
    change: normalizeChange(change), roots: [...new Set([f.root, ...(Array.isArray(f.roots) ? f.roots : [])].filter((x) => typeof x === 'string' && x))].sort(),
    title: f.title, location: f.location, severity: String(f.severity).toUpperCase(), category: f.category || null, ...(f.rule ? { rule_id: f.rule } : {}),
    ...(typeof f.rationale === 'string' && f.rationale ? { rationale: f.rationale } : {}),
  }))
}
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')

function parseArgs(argv) {
  const o = { change: null, changes: [], runId: '', launchId: '' }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--change') o.changes.push(argv[++i])
    else if (argv[i] === '--run-id') o.runId = String(argv[++i] ?? '').trim()
    else if (argv[i] === '--launch-id') o.launchId = String(argv[++i] ?? '').trim()
    else throw new Error(`unknown argument: ${argv[i]}`)
  }
  if (!o.changes.length || o.changes.some((c) => !c || !String(c).trim())) throw new Error('--change is required')
  // A change id is a path such as openspec/changes/<name>. Whitespace inside it means a shell variable was not split (zsh does not
  // split an unquoted $var), so refuse now: every row and the run record would be filed under a key that is not the change.
  for (const c of o.changes) if (/\s/.test(String(c).trim())) throw new Error(`--change must not contain whitespace (got ${JSON.stringify(c)}): pass each change path as its own --change; the run id goes in --run-id`)
  o.change = o.changes[0]
  return o
}

function finish(o, input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.history)) throw new Error('stdin must be {"history": [...], "answers": [...], "result": {...}}')
  const answers = Array.isArray(input.answers) ? input.answers : []
  const runId = o.runId || `sd-${stamp()}-${crypto.randomBytes(3).toString('hex')}`
  const out = { run_id: runId, settled: 0, unmatched: [], rejected: [], questions_logged: 0, rejected_questions: [], rounds: [], recorded: false, warnings: [] }
  let failed = false
  // a generated id has no runtime record, so record-run cannot fill tokens, duration or agents; say so instead of leaving them silently null
  if (!o.runId) out.warnings.push(`no run id was given, so ${runId} was generated: tokens, duration and agents are left null (pass the Workflow's runId with --run-id to record them)`)
  if (input.answers !== undefined && !Array.isArray(input.answers)) { out.warnings.push('answers is not a list: none applied'); failed = true }

  // 1. settle. A malformed answer is rejected on its own (the others still settle); only unreadable input is fatal here, and even
  // then the logging goes on with the workflow's own outcomes.
  let a = step('apply-answers.cjs', [], JSON.stringify({ history: input.history, answers, questions: input.questions }))
  if (a.status !== 0) {
    out.warnings.push(`answers were not applied: ${firstLine(a.stderr)}`)
    failed = true
    a = step('apply-answers.cjs', [], JSON.stringify({ history: input.history, answers: [] }))
    if (a.status !== 0) throw new Error(`history could not be read: ${firstLine(a.stderr)}`)
  } else {
    for (const w of String(a.stderr).trim().split('\n').filter(Boolean)) out.warnings.push(w.replace(/^apply-answers: /, ''))
  }
  const applied = JSON.parse(a.stdout)
  out.settled = applied.settled; out.unmatched = applied.unmatched || []; out.rejected = applied.rejected || []
  out.rejected_questions = applied.rejected_questions || []
  if (out.rejected.length || out.rejected_questions.length) failed = true

  // Which change each finding belongs to: the --change whose changeId it names, else the first (counted, and said in warnings).
  const multi = o.changes.length > 1
  const ownerOf = new Map(o.changes.map((c) => [changeId(c), c]))
  let unrouted = 0
  // the change a finding names, else the change folder its location starts with (`02-b/design.md`, `openspec/changes/02-b/...`)
  const ownerOfFinding = (f) => {
    if (!f || typeof f !== 'object') return undefined
    if (typeof f.change === 'string' && ownerOf.has(changeId(f.change))) return ownerOf.get(changeId(f.change))
    const loc = typeof f.location === 'string' ? normalizeChange(f.location) : ''
    for (const c of o.changes) { const n = normalizeChange(c); if (loc.startsWith(n + '/') || loc.startsWith(changeId(c) + '/')) return c }
    return undefined
  }
  const forChange = (c) => applied.history.map((row) => ({ ...row, findings: (Array.isArray(row.findings) ? row.findings : []).filter((f) => !multi || (ownerOfFinding(f) || o.changes[0]) === c) }))
  if (multi) for (const row of applied.history) for (const f of Array.isArray(row.findings) ? row.findings : []) if (!ownerOfFinding(f)) unrouted++
  if (unrouted) out.warnings.push(`${unrouted} finding${unrouted === 1 ? '' : 's'} named no change of this run, so ${unrouted === 1 ? 'it was' : 'they were'} filed under the first change, ${normalizeChange(o.changes[0])}`)

  const firstRun = new Map(o.changes.map((c) => [c, priorRunsOf(c) === 0]))
  out.label_sample = []
  for (const change of o.changes) {
    const hist = forChange(change)
    if (firstRun.get(change)) { try { out.label_sample.push(...sampleOf(change, hist, runId)) } catch (e) { out.warnings.push(`label sample could not be drawn: ${firstLine(e.message)}`) } }
    const last = new Map()   // roots -> the state last written for them in this run
    // 2 and 3. fold, then log, one round at a time; a round that fails does not stop the others
    hist.forEach((row, i) => {
      const findings = row.findings.map((f) => { if (!f || typeof f !== 'object') return f; const { change: _c, ...rest } = f; return rest })
      if (!findings.length) return
      const round = Number.isInteger(row.round) && row.round >= 1 ? row.round : i + 1
      const tag = multi ? { change: normalizeChange(change) } : {}
      const f = step('fold-findings.cjs', [], JSON.stringify(findings))
      if (f.status !== 0) { out.rounds.push({ round, ...tag, ok: false, error: `fold: ${firstLine(f.stderr)}` }); failed = true; return }
      const folded = JSON.parse(f.stdout).findings
      const fresh = folded.filter((x) => {
        const ids = [x.root, ...(Array.isArray(x.roots) ? x.roots : [])].filter((r) => typeof r === 'string' && r)
        if (!ids.length) return true
        const key = [...new Set(ids)].sort().join(','), state = [x.severity, x.outcome, x.location, x.title].join('\u0001')
        if (last.get(key) === state) return false
        last.set(key, state)
        return true
      })
      const unchanged = folded.length - fresh.length
      if (!fresh.length) { out.rounds.push({ round, ...tag, ok: true, logged: 0, unchanged }); return }
      const l = step('log-findings.cjs', ['--change', change, '--source', 'spec-dual', '--round', String(round), '--run-id', runId], JSON.stringify(fresh))
      if (l.status !== 0) { out.rounds.push({ round, ...tag, ok: false, error: firstLine(l.stderr) || 'log-findings failed' }); failed = true; return }
      const m = /logged (\d+)/.exec(l.stdout)
      out.rounds.push({ round, ...tag, ok: true, logged: m ? Number(m[1]) : null, unchanged })
    })

    // 4. the run itself, one row per change (the same run id; run_changes names them all, so the run's tokens are counted once)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-spec-dual-'))
    try {
      const file = path.join(dir, 'applied.json')
      fs.writeFileSync(file, JSON.stringify({ ...applied, history: hist }))
      const extra = [...(o.launchId ? ['--launch-id', o.launchId] : []), ...(multi ? ['--run-changes', o.changes.map(normalizeChange).join(',')] : [])]
      const r = step('record-run.cjs', ['--change', change, '--run-id', runId, '--applied', file, ...extra], JSON.stringify({ ...(input.result || {}), answers: Array.isArray(applied.valid) ? applied.valid : answers }))
      const errLines = String(r.stderr).split('\n').map((x) => x.trim()).filter(Boolean)
      const note = errLines.find((x) => /no runtime record/.test(x))
      if (note && !out.warnings.includes(note.replace(/^record-run: /, ''))) out.warnings.push(note.replace(/^record-run: /, ''))
      if (r.status === 0) out.recorded = change === o.changes[0] ? true : out.recorded
      else { out.recorded = false; out.recordError = (errLines.filter((x) => x !== note).pop() || 'record-run failed').replace(/^record-run: /, ''); failed = true }
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  }

  // 5. the questions, last: whatever failed above, what was asked is still worth keeping; with none valid no file is made
  const asked = Array.isArray(applied.questions) ? applied.questions : []
  if (asked.length) {
    try {
      const file = path.join(path.dirname(resolvePaths().history_path), 'questions.jsonl')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const ts = new Date().toISOString()
      fs.appendFileSync(file, asked.map((q) => JSON.stringify({ v: 1, ts, run_id: runId, change: normalizeChange(o.change), ...(multi ? { changes: o.changes.map(normalizeChange) } : {}), ...q })).join('\n') + '\n')
      out.questions_logged = asked.length
    } catch (e) { out.questionsError = firstLine(e.message) || 'questions.jsonl could not be written'; failed = true }
  }
  try {
    const cps = o.changes.map((c) => checkpointOf(c, forChange(c)))
    out.checkpoint = cps[0]
    if (multi) out.checkpoints = cps
  } catch (e) { out.checkpoint = null; out.warnings.push(`checkpoint could not be computed: ${firstLine(e.message)}`) }
  return { out, failed }
}

if (require.main === module) {
  let o
  try { o = parseArgs(process.argv.slice(2)) } catch (e) { process.stderr.write(`finish-spec-dual: ${e.message}\n`); process.exit(1) }
  let input
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')) } catch (e) { process.stderr.write(`finish-spec-dual: stdin is not JSON: ${e.message}\n`); process.exit(1) }
  let res
  try { res = finish(o, input) } catch (e) { process.stderr.write(`finish-spec-dual: ${e.message}\n`); process.exit(1) }
  process.stdout.write(JSON.stringify(res.out) + '\n')
  process.exit(res.failed ? 1 : 0)
}
module.exports = { finish }
