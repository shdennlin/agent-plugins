#!/usr/bin/env node
'use strict'
// Record that a /reviewer:spec-dual run is starting, before the Workflow runs: one row per change in launches.jsonl, next to
// history.jsonl. Everything else is written at Step 6, which a killed run never reaches; this row is how such a run stays visible,
// and it holds what the quality ruler needs from the start: the size of the text as it was first reviewed and which ruler measured it.
//
//   node start-run.cjs --change <path> [--change <path> ...] [--angles <key,key,...>] [--command spec-dual]
//
// row: { v:1, ts, launch_id, command, change, change_id, attempt, files: { <path in the change>: bytes }, bytes, angles, rule_ids,
//        plugin_version, head }
//   change_id  the change's folder without the archive date (schema.changeId); attempt = 1 + earlier launch rows with that id
//   files      every .md file under the change folder (or the one file given), by bytes; nothing else is counted
//   rule_ids   the ids of every project rule read-rules.cjs finds, all areas
//   verification  { <task>: what tasks.md says the task is verified by } before any fix (verification.cjs), null without a tasks.md;
//              record-run compares it with tasks.md at the end, so a fixer that changed a task's check is on record
// stdout: { launch_id, changes: [{ change, change_id, attempt, bytes }] }. Pass launch_id to finish-spec-dual.cjs --launch-id.
// A path that does not exist is refused (exit 1) and nothing is written: the row would describe text nobody reviewed.

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { resolvePaths, readRules, AREAS } = require('./read-rules.cjs')
const { normalizeChange, changeId } = require('../mcp/schema.cjs')
const { pluginVersion, headOf } = require('./record-run.cjs')
const { extractVerification } = require('./verification.cjs')

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')

function parseArgs(argv) {
  const o = { changes: [], angles: [], command: 'spec-dual' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i] }
    if (a === '--change') o.changes.push(next())
    else if (a === '--angles') o.angles = next().split(',').map((s) => s.trim()).filter(Boolean)
    else if (a === '--command') o.command = next()
    else throw new Error(`unknown argument: ${a}`)
  }
  o.changes = o.changes.map((c) => String(c).trim()).filter(Boolean)
  if (!o.changes.length) throw new Error('--change is required (one per change)')
  return o
}

// every .md file under a folder, by its path inside the folder; or the one file given
function mdFiles(abs) {
  const st = fs.statSync(abs)
  if (!st.isDirectory()) return { [path.basename(abs)]: st.size }
  const out = {}
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile() && e.name.endsWith('.md')) out[path.relative(abs, p).split(path.sep).join('/')] = fs.statSync(p).size
    }
  }
  walk(abs)
  return out
}

// the change's tasks.md (or the file given, when it is a tasks.md), or null
function tasksText(abs) {
  const p = fs.statSync(abs).isDirectory() ? path.join(abs, 'tasks.md') : (path.basename(abs) === 'tasks.md' ? abs : null)
  try { return p ? fs.readFileSync(p, 'utf8') : null } catch { return null }
}

function priorAttempts(file) {
  const seen = new Map()
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return seen }
  for (const line of text.split('\n')) {
    let r; try { r = JSON.parse(line) } catch { continue }
    if (r && typeof r.change_id === 'string') seen.set(r.change_id, (seen.get(r.change_id) || 0) + 1)
  }
  return seen
}

function main() {
  const o = parseArgs(process.argv.slice(2))
  const paths = resolvePaths()
  const root = paths.git_root
  const file = path.join(path.dirname(paths.history_path), 'launches.jsonl')
  const prior = priorAttempts(file)
  let ids = []
  try { const r = readRules(root); ids = AREAS.flatMap((a) => (r.ids && r.ids[a]) || []) } catch (e) { process.stderr.write(`start-run: rules not read: ${e.message}\n`) }
  const launchId = `ln-${stamp()}-${crypto.randomBytes(3).toString('hex')}`
  const ts = new Date().toISOString()
  const version = pluginVersion()
  const rows = o.changes.map((c) => {
    const change = normalizeChange(c)
    const abs = path.resolve(root, change)
    if (!fs.existsSync(abs)) throw new Error(`change not found: ${change} (from ${root})`)
    const files = mdFiles(abs)
    const id = changeId(change)
    const attempt = (prior.get(id) || 0) + 1
    prior.set(id, attempt)
    return { v: 1, ts, launch_id: launchId, command: o.command, change, change_id: id, attempt, files,
      bytes: Object.values(files).reduce((n, b) => n + b, 0), angles: o.angles, rule_ids: ids, plugin_version: version, head: headOf(change, root),
      verification: tasksText(abs) === null ? null : extractVerification(tasksText(abs)) }
  })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  process.stdout.write(JSON.stringify({ launch_id: launchId, changes: rows.map((r) => ({ change: r.change, change_id: r.change_id, attempt: r.attempt, bytes: r.bytes })) }) + '\n')
}

if (require.main === module) {
  try { main() } catch (e) { process.stderr.write(`start-run: ${e.message}\n`); process.exit(1) }
}
module.exports = { mdFiles, parseArgs, tasksText }
