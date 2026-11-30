#!/usr/bin/env node
'use strict'
// Apply the human's answers to a spec-dual run's history, before the rows are folded and logged.
//
//   node apply-answers.cjs < { "history": [ {round, findings:[{..., outcome, root}]} ],
//                             "answers": [ {id: <root>, answer: "fix"|"accept"|"defer", decided_by: "human"|"assistant",
//                                           followed_recommendation?: true|false, note?: "<one line>"} ] }
//   → stdout { "history": [...], "settled": N, "left": N, "unmatched": [ids], "warnings": [...] }
//
// The spec-dual workflow stamps `escalated` on a finding before it can ask anyone, and log-findings keeps a
// row's own outcome (`outcomeFor`), so the answer given at Step 5 never reached the log. Here an answer settles
// every `escalated` or `open` row that shares its root (a re-reported issue leaves one row per round):
//   fix → fixed, accept → accepted, defer → the row stays escalated (it is still in the human's hands).
// The row also records who chose (`decided_by`, required on every answer) and, for a human, whether they took the assistant's
// recommendation (`followed_recommendation`, false needs a `note` saying why); the rules are decisionProblems in mcp/schema.cjs.
// A deferred row settles nothing, so it records no decision. Rows already settled are left alone. An answer that reaches no row is reported in `unmatched` and on stderr, never silently
// dropped and never fatal; a malformed answer is an error.

const fs = require('fs')
const { decisionProblems } = require('../mcp/schema.cjs')

const MAP = { fix: 'fixed', accept: 'accepted', defer: null }
const SETTLE_FROM = ['escalated', 'open']
const NOTE_MAX = 200

function fail(msg) { process.stderr.write(`apply-answers: ${msg}\n`); process.exit(1) }

function apply(input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.history) || !Array.isArray(input.answers)) {
    throw new Error('stdin must be {"history": [...], "answers": [...]}')
  }
  const rows = input.history.flatMap((h) => (Array.isArray(h && h.findings) ? h.findings : []))
  const warnings = []
  const unmatched = []
  const answers = []
  // A malformed answer is a bug in the caller and stays an error. An answer that reaches no row is not: a needsHuman entry
  // is not always a finding (a gate regression is keyed by the gate, not by a root), and an older workflow sends no root at
  // all. Those are reported, and the answers that do match still settle.
  for (const a of input.answers) {
    if (!a || typeof a.id !== 'string' || !a.id) throw new Error('every answer needs an id (the root of the finding)')
    if (!(a.answer in MAP)) throw new Error(`answer for ${a.id} must be one of: ${Object.keys(MAP).join(', ')} (got ${JSON.stringify(a.answer)})`)
    if (a.note !== undefined && typeof a.note !== 'string') throw new Error(`note for ${a.id} must be a string`)
    const problems = decisionProblems(a, { requireDecider: true })
    if (problems.length) throw new Error(`answer for ${a.id}: ${problems.join('; ')}`)
    let note = a.note
    if (typeof note === 'string' && note.length > NOTE_MAX) {
      note = note.slice(0, NOTE_MAX - 1) + '…'
      warnings.push(`note for ${a.id} was longer than ${NOTE_MAX} characters and was cut`)
    }
    if (!rows.some((f) => f.root === a.id)) { unmatched.push(a.id); warnings.push(`answer for ${a.id} reaches no history finding (no row has that root)`); continue }
    answers.push({ ...a, note })
  }
  let settled = 0, left = 0
  const history = input.history.map((h) => ({
    ...h,
    findings: (Array.isArray(h.findings) ? h.findings : []).map((f) => {
      const a = answers.find((x) => x.id === f.root)
      if (!a) return f
      const to = MAP[a.answer]
      if (!to || !SETTLE_FROM.includes(f.outcome)) { left++; return f }
      settled++
      return { ...f, outcome: to, ...(a.note !== undefined ? { note: a.note } : {}), decided_by: a.decided_by, ...(a.followed_recommendation !== undefined ? { followed_recommendation: a.followed_recommendation } : {}) }
    }),
  }))
  return { history, settled, left, unmatched, warnings }
}

if (require.main === module) {
  let input
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')) } catch (e) { fail(`stdin is not JSON: ${e.message}`) }
  let result
  try { result = apply(input) } catch (e) { fail(e.message) }
  for (const w of result.warnings) process.stderr.write(`apply-answers: ${w}\n`)
  process.stdout.write(JSON.stringify(result) + '\n')
}
module.exports = { apply }
