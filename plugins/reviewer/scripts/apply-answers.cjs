#!/usr/bin/env node
'use strict'
// Apply the human's answers to a spec-dual run's history, before the rows are folded and logged.
//
//   node apply-answers.cjs < { "history": [ {round, findings:[{..., outcome, root}]} ],
//                             "answers": [ {id: <root>, answer: "fix"|"accept"|"defer", decided_by: "human"|"assistant",
//                                           stance?: "agreed"|"deferred"|"overrode", note?: "<one line>"} ] }
//   → stdout { "history": [...], "settled": N, "left": N, "unmatched": [ids], "rejected": [{id, index, reason}],
//             "valid": [the answers that were kept, as given], "warnings": [...] }
//
// The spec-dual workflow stamps `escalated` on a finding before it can ask anyone, and log-findings keeps a
// row's own outcome (`outcomeFor`), so the answer given at Step 5 never reached the log. Here an answer settles
// every `escalated` or `open` row that shares its root (a re-reported issue leaves one row per round):
//   fix → fixed, accept → accepted, defer → the row stays escalated (it is still in the human's hands).
// The row also records who chose (`decided_by`, required on every answer) and, for a human, how they met the assistant's
// recommendation (`stance`: agreed, deferred because they could not judge, or overrode, which needs a `note` saying why); the
// rules are decisionProblems in mcp/schema.cjs.
// A deferred row settles nothing, so it records no decision. Rows already settled are left alone. An answer that reaches no row is reported in `unmatched` and on stderr, never silently
// dropped and never fatal. A malformed answer is rejected on its own: it is named in `rejected` (id, position, reason) and on
// stderr, its rows stay as the workflow left them, and every other answer still settles (one slip must not discard the human's
// other decisions; nothing can write a decided_by afterwards). Only unreadable input is an error. The exit code is 0 either way:
// finish-spec-dual decides what counts as a failure.

const fs = require('fs')
const { decisionProblems } = require('../mcp/schema.cjs')

const MAP = { fix: 'fixed', accept: 'accepted', defer: null }
const SETTLE_FROM = ['escalated', 'open']
const NOTE_MAX = 200

function fail(msg) { process.stderr.write(`apply-answers: ${msg}\n`); process.exit(1) }

// Why one answer cannot be applied, or null. The note is judged as given, before it is cut to NOTE_MAX.
function answerProblem(a) {
  if (!a || typeof a !== 'object' || typeof a.id !== 'string' || !a.id) return 'every answer needs an id (the root of the finding)'
  if (typeof a.answer !== 'string' || !Object.hasOwn(MAP, a.answer)) return `answer must be one of: ${Object.keys(MAP).join(', ')} (got ${JSON.stringify(a.answer)})`
  if (a.note !== undefined && typeof a.note !== 'string') return 'note must be a string'
  // the boolean this replaced: say so instead of ignoring it, or the human's decision would be recorded without its stance
  if (Object.hasOwn(a, 'followed_recommendation')) return 'followed_recommendation was replaced by stance (agreed | deferred | overrode)'
  const problems = decisionProblems(a, { requireDecider: true, accepting: a.answer === 'accept' })
  return problems.length ? problems.join('; ') : null
}

function apply(input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.history) || !Array.isArray(input.answers)) {
    throw new Error('stdin must be {"history": [...], "answers": [...]}')
  }
  const rows = input.history.flatMap((h) => (Array.isArray(h && h.findings) ? h.findings : []))
  const warnings = []
  const unmatched = []
  const rejected = []
  const valid = []
  const answers = []
  // A malformed answer is rejected alone. An answer that reaches no row is not malformed: a needsHuman entry is not always a
  // finding (a gate regression is keyed by the gate, not by a root), and an older workflow sends no root at all. Those are
  // reported, and the answers that do match still settle.
  // When one id has several answers (asked again, or the user changed their mind) the last good one counts: the earlier one is
  // dropped from `valid` and named in the warnings. A later answer that is itself rejected replaces nothing.
  const kept = []
  input.answers.forEach((a, index) => {
    const problem = answerProblem(a)
    if (problem) {
      const id = a && typeof a.id === 'string' && a.id ? a.id : null
      rejected.push({ id, index, reason: problem })
      warnings.push(`answer ${id === null ? `#${index}` : `for ${id}`} rejected and not applied: ${problem}`)
      return
    }
    const earlier = kept.findIndex((k) => k.a.id === a.id)
    if (earlier !== -1) {
      const [old] = kept.splice(earlier, 1)
      warnings.push(`answer #${old.index} for ${a.id} (${old.a.answer}) was replaced by the later answer #${index} (${a.answer})`)
    }
    kept.push({ a, index })
  })
  for (const { a } of kept) {
    valid.push(a)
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
      return { ...f, outcome: to, ...(a.note !== undefined ? { note: a.note } : {}), decided_by: a.decided_by, ...(a.stance !== undefined ? { stance: a.stance } : {}) }
    }),
  }))
  return { history, settled, left, unmatched, rejected, valid, warnings }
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
