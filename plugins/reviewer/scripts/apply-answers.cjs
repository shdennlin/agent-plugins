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
// The assistant fills `stance` by hand, so it is checked against the pick the question records (`questions[].chosen`): the option
// labelled `(Recommended)` is agreed, the fixed "I can't judge this" option is deferred, anything else (another option, or the user's
// own words with typed: true) is overrode. A human answer whose stance says otherwise is rejected on its own, like any malformed
// answer; a question that marked no recommendation has nothing to agree with or override, so a stance on its answers is rejected too,
// and an answer with no stance under a question that did is only a warning.
// A deferred row settles nothing, so it records no decision. Rows already settled are left alone. An answer that reaches no row is reported in `unmatched` and on stderr, never silently
// dropped and never fatal. A malformed answer is rejected on its own: it is named in `rejected` (id, position, reason) and on
// stderr, its rows stay as the workflow left them, and every other answer still settles (one slip must not discard the human's
// other decisions; nothing can write a decided_by afterwards). Only unreadable input is an error. The exit code is 0 either way:
// finish-spec-dual decides what counts as a failure.

const fs = require('fs')
const { decisionProblems } = require('../mcp/schema.cjs')
const { questionChecks } = require('./check-questions.cjs')

const MAP = { fix: 'fixed', accept: 'accepted', defer: null, dismiss: 'dismissed' }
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
  const problems = decisionProblems(a, { requireDecider: true, accepting: a.answer === 'accept', dismissing: a.answer === 'dismiss' })
  return problems.length ? problems.join('; ') : null
}

// Why one question cannot be recorded, or null. A question is what the user was asked and what they picked, copied as shown:
// `chosen` must be one of the option labels exactly, or the user's own words with typed: true, or a paraphrase would silently
// break any later count of who picked the recommended option.
function questionProblem(q, seen) {
  if (!q || typeof q !== 'object' || Array.isArray(q)) return 'a question must be an object'
  if (typeof q.id !== 'string' || !q.id.trim()) return 'every question needs an id'
  if (seen.has(q.id)) return `question id ${q.id} is used twice`
  if (typeof q.question !== 'string' || !q.question.trim()) return 'question: the text of the question is required'
  if (q.header !== undefined && typeof q.header !== 'string') return 'header must be a string'
  if (!Array.isArray(q.options) || q.options.length < 2) return 'options: the options as asked are required (at least two)'
  for (const o of q.options) {
    if (!o || typeof o !== 'object' || typeof o.label !== 'string' || !o.label.trim()) return 'every option needs a label (the text the user saw)'
    if (o.description !== undefined && typeof o.description !== 'string') return 'an option description must be a string'
  }
  if (typeof q.chosen !== 'string' || !q.chosen.trim()) return 'chosen: the label the user picked, or their own words with typed: true'
  if (q.typed !== undefined && typeof q.typed !== 'boolean') return 'typed must be true or false'
  if (q.typed !== true && !q.options.some((o) => o.label === q.chosen)) return `chosen ${JSON.stringify(q.chosen)} is none of the option labels (copy the label exactly, or set typed: true for the user's own words)`
  if (q.call !== undefined && !(Number.isInteger(q.call) && q.call >= 1)) return 'call: the number of the AskUserQuestion call this question was asked in, a positive whole number'
  if (!Array.isArray(q.ids) || !q.ids.length || q.ids.some((x) => typeof x !== 'string' || !x)) return 'ids: the finding ids this question covered, as a non-empty list of strings'
  return null
}

const RECOMMENDED = /\(Recommended\)$/
const CANT_JUDGE = /^(我判斷不了|I can't judge this)/

// What picking `chosen` means for how the user met the recommendation; null when the question marked none.
function stanceMeant(q) {
  if (!q.options.some((o) => RECOMMENDED.test(o.label.trim()))) return null
  if (q.typed === true) return 'overrode'
  if (RECOMMENDED.test(q.chosen.trim())) return 'agreed'
  if (CANT_JUDGE.test(q.chosen.trim())) return 'deferred'
  return 'overrode'
}

// Why an answer's stance contradicts the question it was asked under, or null. An assistant's answer cannot carry a stance (answerProblem
// refuses it first), an answer no question covers has nothing to check against, and a missing stance is not a contradiction (apply() warns).
function stanceProblem(a, q) {
  if (!q) return null
  const meant = stanceMeant(q)
  if (meant === null) return a.stance === undefined ? null : `stance: question ${q.id} marked no recommendation, so there is nothing to agree with or override: leave stance out`
  if (a.stance === undefined || a.stance === meant) return null
  return `stance: ${a.stance} does not match question ${q.id}: the user picked ${JSON.stringify(q.chosen)}${q.typed === true ? ' (their own words)' : ''}, which means ${meant} (agreed: the (Recommended) option; deferred: "I can't judge this"; overrode: any other option or their own words)`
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
  // questions, part 1: validate them first, because an answer is checked against the question it was asked under. A bad question is
  // rejected alone: it is not recorded, is not a reference for any answer, and costs no answer.
  const rejectedQuestions = []
  const seenQ = new Set()
  const qKept = []
  const asked = input.questions
  if (asked !== undefined && !Array.isArray(asked)) rejectedQuestions.push({ id: null, index: null, reason: 'questions must be a list' })
  ;(Array.isArray(asked) ? asked : []).forEach((q, index) => {
    const problem = questionProblem(q, seenQ)
    if (problem) {
      const id = q && typeof q.id === 'string' && q.id.trim() ? q.id : null
      rejectedQuestions.push({ id, index, reason: problem })
      warnings.push(`question ${id === null ? `#${index}` : id} rejected and not recorded: ${problem}`)
      return
    }
    seenQ.add(q.id)
    qKept.push({ q, index })
  })
  // the question an answer was asked under: the last one that names its id (asking again is a new question, and the last answer wins)
  const questionFor = (id) => { for (let i = qKept.length - 1; i >= 0; i--) if (qKept[i].q.ids.includes(id)) return qKept[i].q; return null }
  // A malformed answer is rejected alone. An answer that reaches no row is not malformed: a needsHuman entry is not always a
  // finding (a gate regression is keyed by the gate, not by a root), and an older workflow sends no root at all. Those are
  // reported, and the answers that do match still settle.
  // When one id has several answers (asked again, or the user changed their mind) the last good one counts: the earlier one is
  // dropped from `valid` and named in the warnings. A later answer that is itself rejected replaces nothing.
  const kept = []
  input.answers.forEach((a, index) => {
    const problem = answerProblem(a) || stanceProblem(a, questionFor(a.id))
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
  const settledById = new Map()
  const history = input.history.map((h) => ({
    ...h,
    findings: (Array.isArray(h.findings) ? h.findings : []).map((f) => {
      const a = answers.find((x) => x.id === f.root)
      if (!a) return f
      const to = MAP[a.answer]
      if (!to || !SETTLE_FROM.includes(f.outcome)) { left++; return f }
      settled++
      settledById.set(a.id, (settledById.get(a.id) || 0) + 1)
      return { ...f, outcome: to, ...(a.note !== undefined ? { note: a.note } : {}), decided_by: a.decided_by, ...(a.stance !== undefined ? { stance: a.stance } : {}) }
    }),
  }))

  // questions, part 2: one row per question that was asked, now that the answers have settled (settled_rows).
  // Each kept question also records the Step 5 question checks it failed (check-questions.cjs): kept anyway, since the user already
  // answered it, so the nudge is on record instead of thrown away with the answer.
  const findingsById = rows.filter((f) => f && typeof f.root === 'string').map((f) => ({ id: f.root, rule: f.rule, pattern: f.pattern }))
  const questions = qKept.map(({ q, index }) => {
    const ids = [...new Set(q.ids)]
    const checks = questionChecks(q, findingsById).map((p) => p.check)
    return {
      id: q.id, seq: index + 1, ...(q.call !== undefined ? { call: q.call } : {}), ...(q.header !== undefined ? { header: q.header } : {}), question: q.question,
      options: q.options.map((o) => ({ label: o.label, ...(o.description !== undefined ? { description: o.description } : {}) })),
      chosen: q.chosen, ...(q.typed === true ? { typed: true } : {}), ids,
      settled_rows: ids.reduce((n, id) => n + (settledById.get(id) || 0), 0),
      ...(checks.length ? { checks } : {}),
    }
  })
  // seq is the position given (a rejected neighbour does not renumber it); call is supplied, since the script cannot see which
  // AskUserQuestion call a question came from, and without it the size of a batch (how tired the user was) is unknown
  const noCall = questions.filter((q) => q.call === undefined).map((q) => q.id)
  if (noCall.length) warnings.push(`${noCall.length === 1 ? 'question' : 'questions'} ${noCall.join(', ')} ${noCall.length === 1 ? 'has' : 'have'} no call number, so the size of the batch ${noCall.length === 1 ? 'it was' : 'they were'} asked in is unknown`)
  // omission is loud: only the user's answers were asked, and every one of them should sit under a question
  const covered = new Set(questions.flatMap((q) => q.ids))
  for (const a of valid) if (a.decided_by === 'human' && !covered.has(a.id)) warnings.push(`answer for ${a.id} was the user's but no question records it, so questions.jsonl will not show what was asked`)
  for (const a of valid) {
    const q = a.decided_by === 'human' && a.stance === undefined ? questionFor(a.id) : null
    if (q && stanceMeant(q) !== null) warnings.push(`answer for ${a.id} has no stance although question ${q.id} marked a recommendation, so the record cannot say how the user met it`)
  }
  const answered = new Set(valid.map((a) => a.id))
  for (const q of questions) for (const id of q.ids) if (!answered.has(id)) warnings.push(`question ${q.id} names ${id}, which no answer settled`)
  return { history, settled, left, unmatched, rejected, valid, questions, rejected_questions: rejectedQuestions, warnings }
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
