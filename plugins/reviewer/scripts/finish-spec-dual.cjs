#!/usr/bin/env node
'use strict'
// Step 6 of /reviewer:spec-dual in one call. One heredoc, one Bash call, no shell variable shared between calls (the Bash tool
// does not keep any), in this order:
//   1. apply-answers.cjs   settle the human's Step 5 answers onto the workflow history (by root, across rounds)
//   2. fold-findings.cjs   one entry per defect, for each round
//   3. log-findings.cjs    append that round to history.jsonl, every row carrying the run id
//   4. record-run.cjs      append one row for the run to runs.jsonl
//   5. questions           append one row per question asked in Step 5 to questions.jsonl (last, so nothing above can lose it)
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
const { normalizeChange } = require('../mcp/schema.cjs')

const step = (script, args, input) => spawnSync(process.execPath, [path.join(__dirname, script), ...args], { input, encoding: 'utf8', env: process.env })
const firstLine = (s) => String(s || '').trim().split('\n')[0] || ''
// The third run of one change is the point to stop and ask. "Unsettled" is what the user's answers left: a finding whose last row (rounds
// in order) is still escalated or open: no answer, a deferred answer and a rejected answer all leave it so. It is not result.needsHuman,
// which also counts the findings the user has just answered. A run over several changes is filed under one change name only.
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
      'Runs over several changes together are counted under one change only, so they count once.'
  return { runs_on_change: tokens.length, threshold: CHECKPOINT_RUNS, unsettled, tokens, prompt, message }
}
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')

function parseArgs(argv) {
  const o = { change: null, runId: '', launchId: '' }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--change') o.change = argv[++i]
    else if (argv[i] === '--run-id') o.runId = String(argv[++i] ?? '').trim()
    else if (argv[i] === '--launch-id') o.launchId = String(argv[++i] ?? '').trim()
    else throw new Error(`unknown argument: ${argv[i]}`)
  }
  if (!o.change || !String(o.change).trim()) throw new Error('--change is required')
  // A change id is a path such as openspec/changes/<name>. Whitespace inside it means a shell variable was not split (zsh does not
  // split an unquoted $var), so refuse now: every row and the run record would be filed under a key that is not the change.
  if (/\s/.test(String(o.change).trim())) throw new Error(`--change must not contain whitespace (got ${JSON.stringify(o.change)}): pass the change path alone; the run id goes in --run-id`)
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

  // 2 and 3. fold, then log, one round at a time; a round that fails does not stop the others
  applied.history.forEach((row, i) => {
    const findings = Array.isArray(row.findings) ? row.findings : []
    if (!findings.length) return
    const round = Number.isInteger(row.round) && row.round >= 1 ? row.round : i + 1
    const f = step('fold-findings.cjs', [], JSON.stringify(findings))
    if (f.status !== 0) { out.rounds.push({ round, ok: false, error: `fold: ${firstLine(f.stderr)}` }); failed = true; return }
    const l = step('log-findings.cjs', ['--change', o.change, '--source', 'spec-dual', '--round', String(round), '--run-id', runId], JSON.stringify(JSON.parse(f.stdout).findings))
    if (l.status !== 0) { out.rounds.push({ round, ok: false, error: firstLine(l.stderr) || 'log-findings failed' }); failed = true; return }
    const m = /logged (\d+)/.exec(l.stdout)
    out.rounds.push({ round, ok: true, logged: m ? Number(m[1]) : null })
  })

  // 4. the run itself
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-spec-dual-'))
  try {
    const file = path.join(dir, 'applied.json')
    fs.writeFileSync(file, JSON.stringify(applied))
    const r = step('record-run.cjs', ['--change', o.change, '--run-id', runId, '--applied', file, ...(o.launchId ? ['--launch-id', o.launchId] : [])], JSON.stringify({ ...(input.result || {}), answers: Array.isArray(applied.valid) ? applied.valid : answers }))
    const errLines = String(r.stderr).split('\n').map((x) => x.trim()).filter(Boolean)
    const note = errLines.find((x) => /no runtime record/.test(x))
    if (note) out.warnings.push(note.replace(/^record-run: /, ''))
    if (r.status === 0) out.recorded = true
    else { out.recordError = (errLines.filter((x) => x !== note).pop() || 'record-run failed').replace(/^record-run: /, ''); failed = true }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }

  // 5. the questions, last: whatever failed above, what was asked is still worth keeping; with none valid no file is made
  const asked = Array.isArray(applied.questions) ? applied.questions : []
  if (asked.length) {
    try {
      const file = path.join(path.dirname(resolvePaths().history_path), 'questions.jsonl')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const ts = new Date().toISOString()
      fs.appendFileSync(file, asked.map((q) => JSON.stringify({ v: 1, ts, run_id: runId, change: normalizeChange(o.change), ...q })).join('\n') + '\n')
      out.questions_logged = asked.length
    } catch (e) { out.questionsError = firstLine(e.message) || 'questions.jsonl could not be written'; failed = true }
  }
  try { out.checkpoint = checkpointOf(o.change, applied.history) } catch (e) { out.checkpoint = null; out.warnings.push(`checkpoint could not be computed: ${firstLine(e.message)}`) }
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
