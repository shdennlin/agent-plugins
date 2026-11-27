#!/usr/bin/env node
'use strict'
// Apply the human's answers to a spec-dual run's history, before the rows are folded and logged.
//
//   node apply-answers.cjs < { "history": [ {round, findings:[{..., outcome, root}]} ],
//                             "answers": [ {id: <root>, answer: "fix"|"accept"|"defer", note?: "<one line>"} ] }
//   → stdout { "history": [...], "settled": N, "left": N }
//
// The spec-dual workflow stamps `escalated` on a finding before it can ask anyone, and log-findings keeps a
// row's own outcome (`outcomeFor`), so the answer given at Step 5 never reached the log. Here an answer settles
// every `escalated` or `open` row that shares its root (a re-reported issue leaves one row per round):
//   fix → fixed, accept → accepted, defer → the row stays escalated (it is still in the human's hands).
// Rows already settled are left alone. An answer that reaches no row is an error, not a silent no-op.

const fs = require('fs')

const MAP = { fix: 'fixed', accept: 'accepted', defer: null }
const SETTLE_FROM = ['escalated', 'open']
const NOTE_MAX = 200

function fail(msg) { process.stderr.write(`apply-answers: ${msg}\n`); process.exit(1) }

function apply(input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.history) || !Array.isArray(input.answers)) {
    throw new Error('stdin must be {"history": [...], "answers": [...]}')
  }
  const rows = input.history.flatMap((h) => (Array.isArray(h && h.findings) ? h.findings : []))
  if (input.answers.length && !rows.some((f) => typeof f.root === 'string' && f.root)) {
    throw new Error('no history finding carries a root, so an answer cannot be matched (the workflow must put root on each history finding)')
  }
  for (const a of input.answers) {
    if (!a || typeof a.id !== 'string' || !a.id) throw new Error('every answer needs an id (the root of the finding)')
    if (!(a.answer in MAP)) throw new Error(`answer for ${a.id} must be one of: ${Object.keys(MAP).join(', ')} (got ${JSON.stringify(a.answer)})`)
    if (a.note !== undefined && (typeof a.note !== 'string' || a.note.length > NOTE_MAX)) throw new Error(`note for ${a.id} must be a string of at most ${NOTE_MAX} characters`)
    if (!rows.some((f) => f.root === a.id)) throw new Error(`answer for ${a.id} reaches no history finding`)
  }
  let settled = 0, left = 0
  const history = input.history.map((h) => ({
    ...h,
    findings: (Array.isArray(h.findings) ? h.findings : []).map((f) => {
      const a = input.answers.find((x) => x.id === f.root)
      if (!a) return f
      const to = MAP[a.answer]
      if (!to || !SETTLE_FROM.includes(f.outcome)) { left++; return f }
      settled++
      return { ...f, outcome: to, ...(a.note !== undefined ? { note: a.note } : {}) }
    }),
  }))
  return { history, settled, left }
}

if (require.main === module) {
  let input
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')) } catch (e) { fail(`stdin is not JSON: ${e.message}`) }
  let result
  try { result = apply(input) } catch (e) { fail(e.message) }
  process.stdout.write(JSON.stringify(result) + '\n')
}
module.exports = { apply }
