#!/usr/bin/env node
'use strict'
// Drafted rules wait in rule-candidates.jsonl (next to history.jsonl) until a paired probe backs them: the same past request
// written with and without the rule, the rule's own violations counted in both. Adding a rule unprobed can make first drafts
// worse (Harness², arXiv 2610.14224: editing the harness without probing lost points), so /reviewer:init --from-history
// records a confirmed draft here as `pending` instead of writing it to the rules file.
//
//   node rule-candidates.cjs --add < [{ area, text, changes? }]      pending rows; skips a rule already in the rules file or a candidate
//   node rule-candidates.cjs --set <id> --status adopted|rejected --evidence "<what the probe showed>"
//   node rule-candidates.cjs --list [--status pending|adopted|rejected]   the latest row of each candidate
//
// row: { v:1, ts, id, area, text, changes, status, evidence? }. The file is append-only: --set appends the candidate's new state.
// The id is read-rules' ruleId, so an adopted candidate keeps its id once it is in the rules file.

const fs = require('fs')
const path = require('path')
const { resolvePaths, appendRecord, readRules, ruleId, AREAS } = require('./read-rules.cjs')

const STATUSES = ['pending', 'adopted', 'rejected']
const fileOf = () => path.join(resolvePaths().records_dir, 'rule-candidates.jsonl')

function latest(file) {
  const out = new Map()
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return out }
  for (const line of text.split('\n')) {
    let r; try { r = JSON.parse(line) } catch { continue }
    if (r && typeof r.id === 'string') out.set(r.id, r)
  }
  return out
}

function add(file, input) {
  if (!Array.isArray(input)) throw new Error('stdin must be a JSON array of { area, text, changes? }')
  const rules = readRules(resolvePaths().git_root)
  const inRules = new Set(AREAS.flatMap((a) => (rules.ids && rules.ids[a]) || []))
  const known = latest(file)
  const added = [], skipped = [], bad = []
  const ts = new Date().toISOString()
  input.forEach((c, i) => {
    if (!c || !AREAS.includes(c.area)) { bad.push(`#${i}: area must be one of ${AREAS.join(', ')}`); return }
    if (typeof c.text !== 'string' || !c.text.trim()) { bad.push(`#${i}: text is required`); return }
    const id = ruleId(c.area, c.text)
    if (inRules.has(id)) { skipped.push({ id, text: c.text.trim(), reason: 'already a rule' }); return }
    if (known.has(id)) { skipped.push({ id, text: c.text.trim(), reason: 'already a candidate' }); return }
    const row = { v: 1, ts, id, area: c.area, text: c.text.trim(), changes: Number.isInteger(c.changes) ? c.changes : null, status: 'pending' }
    known.set(id, row); added.push(row)
  })
  if (added.length) { appendRecord(resolvePaths(), 'rule-candidates.jsonl', added.map((r) => JSON.stringify(r)).join('\n') + '\n') }
  return { out: { added, skipped }, bad }
}

function main() {
  const argv = process.argv.slice(2)
  const file = fileOf()
  const flag = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1] }
  if (argv[0] === '--add') {
    let input
    try { input = JSON.parse(fs.readFileSync(0, 'utf8')) } catch (e) { throw new Error(`stdin is not JSON: ${e.message}`) }
    const { out, bad } = add(file, input)
    process.stdout.write(JSON.stringify(out) + '\n')
    for (const b of bad) process.stderr.write(`rule-candidates: rejected ${b}\n`)
    return bad.length ? 1 : 0
  }
  if (argv[0] === '--set') {
    const id = argv[1], status = flag('--status'), evidence = flag('--evidence')
    if (!['adopted', 'rejected'].includes(status)) throw new Error('--status must be adopted or rejected')
    if (typeof evidence !== 'string' || !evidence.trim()) throw new Error('--evidence is required: say what the paired probe showed')
    const cur = latest(file).get(id)
    if (!cur) throw new Error(`no candidate ${id}`)
    appendRecord(resolvePaths(), 'rule-candidates.jsonl', JSON.stringify({ ...cur, v: 1, ts: new Date().toISOString(), status, evidence: evidence.trim() }) + '\n')
    process.stdout.write(`${id} ${status}\n`)
    return 0
  }
  if (argv[0] === '--list') {
    const status = flag('--status')
    if (status !== undefined && !STATUSES.includes(status)) throw new Error(`--status must be one of ${STATUSES.join(', ')}`)
    process.stdout.write(JSON.stringify([...latest(file).values()].filter((r) => !status || r.status === status)) + '\n')
    return 0
  }
  throw new Error('use --add, --set <id> --status <s> --evidence <e>, or --list [--status <s>]')
}

if (require.main === module) {
  try { process.exit(main()) } catch (e) { process.stderr.write(`rule-candidates: ${e.message}\n`); process.exit(1) }
}
module.exports = { latest, STATUSES }
