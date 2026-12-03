#!/usr/bin/env node
'use strict'
// Append one row about a finished spec-dual run to runs.jsonl, next to history.jsonl.
//
//   node record-run.cjs --change <change> --run-id <id> [--applied <file>] [--launch-id <id>] < result.json
// --launch-id: the id start-run.cjs printed when the run began; null when the run was not launched through it.
// --run-changes a,b: the run covered several changes and this row is one of them; the row then carries run_changes, so tokens,
//            duration and answers (the run's, on every one of its rows) are counted once per run_id, not once per row.
//
// stdin: { ready, enginesClean, reason?, rounds, fixRounds, needsHuman (a count, or the list), answers: [{id, answer}] }
// --applied: the output of apply-answers.cjs; it supplies `settled` and, from the history rows, which engines were
//            down and in how many rounds. Without it those fields are null, never guessed.
//
// Cost fields: the Workflow script cannot read its own token use (it has no usage global, only a turn-wide output-token
// budget, and Date is unavailable), but the runtime writes <projects>/<project>/<session>/workflows/<runId>.json with
// totalTokens, durationMs, agentCount and defaultModel. A run id that starts with wf_ is looked up there; a missing
// record writes null and says so on stderr: it never fails the run. RV_PROJECTS_DIR overrides ~/.claude/projects (tests).
//
// Attribution fields: `plugin_version` is the version in this script's own plugin folder (.claude-plugin/plugin.json), so a change
// in the numbers can be pinned on a change in the plugin; `head` is the commit the run started from, read in the change's own
// directory (a change inside a submodule gets the submodule's HEAD) and falling back to the working directory. It marks the
// starting state, not the reviewed text: the fixes of the run are not committed yet. Either is null when it cannot be read.

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { resolvePaths, ensureRecordsDir, appendRecord } = require('./read-rules.cjs')
const { normalizeChange } = require('../mcp/schema.cjs')
const { foldFindings } = require('./fold-findings.cjs')
const { extractVerification, diffVerification } = require('./verification.cjs')

const ANSWERS = ['fix', 'accept', 'defer', 'dismiss']

function fail(msg) { process.stderr.write(`record-run: ${msg}\n`); process.exit(1) }

function parseArgs(argv) {
  const o = { change: null, runId: null, applied: null, command: 'spec-dual', launchId: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--change') o.change = argv[++i]
    else if (a === '--run-id') o.runId = argv[++i]
    else if (a === '--applied') o.applied = argv[++i]
    else if (a === '--command') o.command = argv[++i]
    else if (a === '--launch-id') o.launchId = argv[++i]
    else if (a === '--run-changes') o.runChanges = String(argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    else throw new Error(`unknown argument: ${a}`)
  }
  if (!o.change || !String(o.change).trim()) throw new Error('--change is required')
  if (!o.runId || !String(o.runId).trim()) throw new Error('--run-id is required')
  return o
}

const isCount = (n) => Number.isInteger(n) && n >= 0
const boolOrNull = (v, name) => {
  if (v === undefined || v === null) return null
  if (typeof v !== 'boolean') throw new Error(`${name} must be true, false or null`)
  return v
}

function findRuntimeRecord(id) {
  if (!/^wf_[A-Za-z0-9-]+$/.test(id)) return null
  const base = process.env.RV_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects')
  let projects
  try { projects = fs.readdirSync(base) } catch { return null }
  for (const p of projects) {
    let sessions
    try { sessions = fs.readdirSync(path.join(base, p)) } catch { continue }
    for (const s of sessions) {
      const f = path.join(base, p, s, 'workflows', `${id}.json`)
      if (!fs.existsSync(f)) continue
      try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null }
    }
  }
  return null
}

// tasks.md of the change as it is now (after the run's fixes), or null
function tasksNow(change) {
  try {
    const abs = path.resolve(resolvePaths().git_root, normalizeChange(change))
    const p = fs.statSync(abs).isDirectory() ? path.join(abs, 'tasks.md') : (path.basename(abs) === 'tasks.md' ? abs : null)
    return p ? fs.readFileSync(p, 'utf8') : null
  } catch { return null }
}

// The launch row start-run.cjs wrote for this run and change, or null.
function launchRow(launchId, change) {
  if (typeof launchId !== 'string' || !launchId.trim()) return null
  const file = path.join(resolvePaths().records_dir, 'launches.jsonl')
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return null }
  const name = normalizeChange(change)
  for (const line of text.split('\n')) {
    let r; try { r = JSON.parse(line) } catch { continue }
    if (r && r.launch_id === launchId.trim() && r.change === name) return r
  }
  return null
}

function pluginVersion() {
  try { const v = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version; return typeof v === 'string' && v ? v : null } catch { return null }
}

function headOf(change, root) {
  let cwd = root
  try {
    const p = path.resolve(root, normalizeChange(change))
    const st = fs.statSync(p)
    cwd = st.isDirectory() ? p : path.dirname(p)
  } catch { /* the change path is not on disk: the working directory it is */ }
  try {
    const h = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return /^[0-9a-f]{40,64}$/.test(h) ? h : null
  } catch { return null }
}

// Where a run's tokens went. The runtime record lists every agent (workflowProgress) with its own tokens; a label starting `claude:` is an
// angle reviewer, `codex` the second engine, `fix` the fixer (`fix:round1`, `fix-low`), anything else is `other` so the roles always add up
// to the agents. claude, codex and fixer are always present (zero when the run had none); `other` only when a label was unknown. No record,
// or a record without workflowProgress, gives null (never zeros). A run that was killed never reaches Step 6, so this cannot show its cost.
function costSplit(record) {
  const status = record && typeof record.status === 'string' ? record.status : null
  const progress = record && Array.isArray(record.workflowProgress) ? record.workflowProgress : null
  if (!progress) return { status, tokens_by_role: null }
  const by = { claude: { agents: 0, tokens: 0 }, codex: { agents: 0, tokens: 0 }, fixer: { agents: 0, tokens: 0 } }
  for (const a of progress) {
    if (!a || a.type !== 'workflow_agent') continue
    const label = String(a.label ?? '')
    const role = /^claude:/.test(label) ? 'claude' : /^codex/.test(label) ? 'codex' : /^fix/.test(label) ? 'fixer' : 'other'
    by[role] = by[role] || { agents: 0, tokens: 0 }
    by[role].agents++
    if (typeof a.tokens === 'number') by[role].tokens += a.tokens
  }
  return { status, tokens_by_role: by }
}

// The ruler and the first look: which angles and rules measured this run (from its launch row; null without one), what each round
// ran (`rounds_detail`: engines down and how many Claude reviewers), and `round1`, the count the quality report is built on, folded the
// way the history log folds it. `round1` is written even when round 1 found nothing, so a clean first review is a 0, not a missing row.
// complete: no engine was down in round 1 and every angle had its reviewer (null when the launch row, and so the angle count, is unknown).
const HIGH_PLUS = ['CRITICAL', 'HIGH']
function rulerOf(applied, launch) {
  const rows = applied && Array.isArray(applied.history) ? applied.history : null
  const angles = launch && Array.isArray(launch.angles) ? launch.angles : null
  const detail = rows ? rows.map((h, i) => ({ round: Number.isInteger(h.round) ? h.round : i + 1, engines_down: Array.isArray(h.enginesDown) ? [...h.enginesDown].sort() : [],
    claude_agents: Array.isArray(h.claudeAgents) ? h.claudeAgents.length : null })) : null
  let round1 = null
  if (rows) {
    const first = rows.find((h, i) => (Number.isInteger(h.round) ? h.round : i + 1) === 1)
    const raw = first && Array.isArray(first.findings) ? first.findings : []
    const folded = raw.length ? foldFindings(raw).findings : []
    const byRule = {}
    for (const f of folded) if (typeof f.rule === 'string' && f.rule) byRule[f.rule] = (byRule[f.rule] || 0) + 1
    const d = detail.find((x) => x.round === 1)
    const complete = !angles || !d ? null : d.engines_down.length === 0 && (angles.length ? d.claude_agents === angles.length : d.claude_agents !== null && d.claude_agents > 0)
    round1 = { complete, findings: folded.length, high_plus: folded.filter((f) => HIGH_PLUS.includes(String(f.severity).toUpperCase())).length, by_rule: byRule }
  }
  return {
    angles, rule_ids: launch && Array.isArray(launch.rule_ids) ? launch.rule_ids : null,
    start_bytes: launch && Number.isInteger(launch.bytes) ? launch.bytes : null,
    rounds_detail: detail, round1,
  }
}

function buildRow(o, input, applied, record, ts, meta = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('stdin must be a JSON object')
  if (!isCount(input.rounds)) throw new Error('rounds must be a whole number')
  const fixRounds = input.fixRounds === undefined ? 0 : input.fixRounds
  if (!isCount(fixRounds)) throw new Error('fixRounds must be a whole number')
  const needsHuman = Array.isArray(input.needsHuman) ? input.needsHuman.length : (input.needsHuman === undefined ? 0 : input.needsHuman)
  if (!isCount(needsHuman)) throw new Error('needsHuman must be a count or a list')
  const answers = { fix: 0, accept: 0, defer: 0, dismiss: 0 }
  for (const a of Array.isArray(input.answers) ? input.answers : []) {
    if (!a || !ANSWERS.includes(a.answer)) throw new Error(`every answer must be one of: ${ANSWERS.join(', ')} (got ${JSON.stringify(a && a.answer)})`)
    answers[a.answer]++
  }
  let enginesDown = null, degraded = null, settled = null
  if (applied) {
    const rows = Array.isArray(applied.history) ? applied.history : []
    enginesDown = [...new Set(rows.flatMap((h) => (Array.isArray(h.enginesDown) ? h.enginesDown : [])))].sort()
    degraded = rows.filter((h) => h.degraded === true).length
    settled = Number.isInteger(applied.settled) ? applied.settled : null
  }
  const num = (v) => (typeof v === 'number' ? v : null)
  return {
    v: 1, ts, command: o.command, change: normalizeChange(o.change), run_id: o.runId,
    launch_id: typeof o.launchId === 'string' && o.launchId.trim() ? o.launchId.trim() : null,
    ...(Array.isArray(o.runChanges) && o.runChanges.length > 1 ? { run_changes: o.runChanges.map(normalizeChange) } : {}),
    rounds: input.rounds, fix_rounds: fixRounds,
    ready: boolOrNull(input.ready, 'ready'), engines_clean: boolOrNull(input.enginesClean, 'enginesClean'),
    stop_reason: typeof input.reason === 'string' && input.reason ? input.reason : null,
    needs_human: needsHuman, answers, settled,
    engines_down: enginesDown, degraded_rounds: degraded,
    agents: record ? num(record.agentCount) : null, tokens: record ? num(record.totalTokens) : null,
    duration_ms: record ? num(record.durationMs) : null, model: record && typeof record.defaultModel === 'string' ? record.defaultModel : null,
    plugin_version: typeof meta.plugin_version === 'string' && meta.plugin_version ? meta.plugin_version : null,
    head: typeof meta.head === 'string' && meta.head ? meta.head : null,
    ...costSplit(record),
    ...rulerOf(applied, meta.launch || null),
    // the tasks whose verification text changed during the run (before: the launch row; after: tasks.md now); null when unknown
    verification_changes: meta.launch && meta.launch.verification && typeof meta.tasksNow === 'string' ? diffVerification(meta.launch.verification, extractVerification(meta.tasksNow)) : null,
  }
}

if (require.main === module) {
  let o
  try { o = parseArgs(process.argv.slice(2)) } catch (e) { fail(e.message) }
  let input
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')) } catch (e) { fail(`stdin is not JSON: ${e.message}`) }
  let applied = null
  if (o.applied) {
    try { applied = JSON.parse(fs.readFileSync(o.applied, 'utf8')) } catch (e) { fail(`--applied ${o.applied}: ${e.message}`) }
  }
  const record = findRuntimeRecord(o.runId)
  if (!record && /^wf_/.test(o.runId)) process.stderr.write(`record-run: no runtime record for ${o.runId}; tokens, duration, agents and model are left null\n`)
  let row
  try { row = buildRow(o, input, applied, record, new Date().toISOString(), { plugin_version: pluginVersion(), head: headOf(o.change, resolvePaths().git_root), launch: launchRow(o.launchId, o.change), tasksNow: tasksNow(o.change) }) } catch (e) { fail(e.message) }
  const paths = resolvePaths()
  const file = path.join(paths.records_dir, 'runs.jsonl')
  try { ensureRecordsDir(paths) } catch (e) { fail(e.message) }
  try { appendRecord(paths, 'runs.jsonl', JSON.stringify(row) + '\n') } catch (e) { fail(e.message) }
  process.stdout.write(`recorded run ${o.runId} → ${file}\n`)
}
module.exports = { buildRow, costSplit, pluginVersion, headOf }
