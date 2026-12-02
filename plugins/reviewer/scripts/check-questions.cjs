#!/usr/bin/env node
'use strict'
// Check the Step 5 questions of /reviewer:spec-dual BEFORE they are asked: the option rules were prose only, and a nudge is
// cheapest to stop before the user sees it.
//
//   node check-questions.cjs < { "questions": [{ id, question, options: [{label, description}], ids: [finding ids] }],
//                                "findings": [{ id, rule?, pattern? }] }
//
// checks, per question (`check` names):
//   sentences          the options other than the two fixed ones do not all have the same number of sentences: a longer
//                      recommended option is a nudge, not information
//   dismiss-option     a question about findings (an id that is not a `gate:` regression) lacks the fixed `This isn't a real issue` / `這不是真的問題`
//   cant-judge-option  a question with a `(Recommended)` option lacks the fixed `I can't judge this, ...` / `我判斷不了,...`
//   too-many-ids       one question would settle more than 3 findings, and they do not all break one rule (`rule`) or share
//                      one pattern: a WARNING only (real runs bundle up to 30, and splitting them all would multiply the questions);
//                      it is recorded on the question row, so a bulk yes stays visible
// stdout: { ok, problems: [{ index, id, check, detail }], warnings: [...] }; exit 0 when ok (warnings allowed), 1 with problems,
// 2 when stdin is unreadable.
// apply-answers.cjs runs the same checks at Step 6 and records them on the question row (`checks`); there it never rejects.

const fs = require('fs')

const RECOMMENDED = /\(Recommended\)$/
const CANT_JUDGE = /^(我判斷不了|I can't judge this)/
const DISMISS = /^(這不是真的問題|This isn't a real issue)$/
const MAX_IDS = 3
const WARN_ONLY = new Set(['too-many-ids'])

// sentences end at 。！？ anywhere, or at . ! ? followed by a space or the end (a run of them counts once)
const sentenceCount = (s) => String(s ?? '').split(/[\u3002\uff01\uff1f]+|[.!?]+(?=\s|$)/).map((x) => x.trim()).filter(Boolean).length
const norm = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

function questionChecks(q, findings = []) {
  const out = []
  const options = q && Array.isArray(q.options) ? q.options : []
  const label = (o) => String(o && o.label ? o.label : '').trim()
  const free = options.filter((o) => !CANT_JUDGE.test(label(o)) && !DISMISS.test(label(o)))
  const counts = free.map((o) => sentenceCount(o && o.description))
  if (new Set(counts).size > 1) out.push({ check: 'sentences', detail: free.map((o, i) => `${label(o)}: ${counts[i]}`).join('; ') })
  const ids = q && Array.isArray(q.ids) ? q.ids : []
  if (ids.some((id) => !/^gate:/.test(String(id))) && !options.some((o) => DISMISS.test(label(o)))) out.push({ check: 'dismiss-option', detail: "add the fixed `This isn't a real issue` option" })
  if (options.some((o) => RECOMMENDED.test(label(o))) && !options.some((o) => CANT_JUDGE.test(label(o)))) out.push({ check: 'cant-judge-option', detail: "add the fixed `I can't judge this, go with your recommendation` option" })
  if (ids.length > MAX_IDS) {
    const byId = new Map((Array.isArray(findings) ? findings : []).filter((f) => f && typeof f.id === 'string').map((f) => [f.id, f]))
    const of = ids.map((id) => byId.get(id) || {})
    const one = (key) => of.every((f) => typeof f[key] === 'string' && f[key].trim()) && new Set(of.map((f) => norm(f[key]))).size === 1
    if (!one('rule') && !one('pattern')) out.push({ check: 'too-many-ids', detail: `${ids.length} findings in one question (at most ${MAX_IDS} unless they all break one rule or share one pattern)` })
  }
  return out
}

function main() {
  let input
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')) } catch (e) { process.stderr.write(`check-questions: stdin is not JSON: ${e.message}\n`); process.exit(2) }
  const questions = input && Array.isArray(input.questions) ? input.questions : null
  if (!questions) { process.stderr.write('check-questions: stdin must be {"questions": [...], "findings": [...]}\n'); process.exit(2) }
  const all = questions.flatMap((q, index) => questionChecks(q, input.findings).map((p) => ({ index, id: q && q.id !== undefined ? q.id : null, ...p })))
  const problems = all.filter((p) => !WARN_ONLY.has(p.check)), warnings = all.filter((p) => WARN_ONLY.has(p.check))
  process.stdout.write(JSON.stringify({ ok: problems.length === 0, problems, warnings }) + '\n')
  process.exit(problems.length ? 1 : 0)
}

module.exports = { questionChecks, sentenceCount }
if (require.main === module) main()
