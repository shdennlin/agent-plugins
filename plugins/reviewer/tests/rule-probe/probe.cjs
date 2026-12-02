'use strict'
// The pure parts of the paired rule probe (run.mjs drives the model calls): the same past request written twice, arm A as today
// and arm B with one extra reminder, then every draft checked against the one rule, blinded and shuffled. Borrowed from Harness²
// (arXiv 2610.14224): compare candidates on the SAME task so the task's own difficulty cancels out. One draft per arm is an
// anecdote; report counts with n, never a verdict.
const crypto = require('crypto')

// The author prompt: the change's files and the `spectra instructions tasks` payload, in one turn, no tools. The reminder, when
// given, is the only difference between the arms.
function authorPrompt(files, instr, reminder) {
  const body = Object.entries(files).map(([name, text]) => `### ${name}\n${text}`).join('\n\n')
  return 'You are writing tasks.md for an OpenSpec change. Its proposal, design and delta specs are below, then the artifact ' +
    'instructions (use `template` as the structure; apply `context` and `rules` as constraints and do not copy them into the file).\n' +
    'Reply with ONLY the complete tasks.md content, nothing before or after it.\n' +
    (reminder ? `\n## Reminder\n${reminder}\n` : '') +
    `\n## The change\n${body}\n\n## Artifact instructions\n\`\`\`json\n${JSON.stringify(instr, null, 1)}\n\`\`\`\n`
}

// D1..Dn in an order fixed by the seed; the key maps a label back to its arm and draft number
function blind(drafts, seed) {
  const order = drafts.map((d, i) => ({ d, k: crypto.createHash('sha1').update(`${seed}|${i}|${d.text}`).digest('hex') })).sort((a, b) => (a.k < b.k ? -1 : 1))
  const key = {}, blinded = order.map(({ d }, i) => { const label = `D${i + 1}`; key[label] = { arm: d.arm, n: d.n }; return { label, text: d.text } })
  return { blinded, key }
}

const checkerPrompt = (template, rule, ruleId, draft) => template.replace(/\{rule\}/g, rule).replace(/\{rule_id\}/g, ruleId).replace(/\{draft\}/g, draft)

const TASK = /^\s*-\s*\[[ xX]\]\s*(\d+(?:\.\d+)*)\b/
function taskIds(draft) { return String(draft).split('\n').map((l) => TASK.exec(l)).filter(Boolean).map((m) => m[1]) }

// noise control: a rule the reminder does not mention ("Include the make/build commands needed to verify each task"), counted by script
function makeControl(draft) {
  const tasks = {}; let cur = null
  for (const line of String(draft).split('\n')) {
    const m = TASK.exec(line)
    if (m) { cur = m[1]; tasks[cur] = line; continue }
    if (/^\s{0,3}#{1,6}\s/.test(line)) { cur = null; continue }
    if (cur) tasks[cur] += '\n' + line
  }
  const ids = Object.keys(tasks)
  return { tasks: ids.length, without_make: ids.filter((id) => !/\bmake\s+[\w-]+|\b(npm|pnpm|uv|go|cargo|pytest)\s/.test(tasks[id])).length }
}

function score(key, verdicts) {
  const out = {}
  for (const [label, { arm, n }] of Object.entries(key)) {
    const v = verdicts[label] && Array.isArray(verdicts[label].tasks) ? verdicts[label].tasks : []
    const row = { n, tasks: v.length, violations: v.filter((t) => t && t.violates === true).length }
    out[arm] = out[arm] || { drafts: 0, tasks: 0, violations: 0, per_draft: [] }
    out[arm].drafts++; out[arm].tasks += row.tasks; out[arm].violations += row.violations; out[arm].per_draft.push(row)
  }
  for (const a of Object.values(out)) a.per_draft.sort((x, y) => x.n - y.n)
  return out
}

module.exports = { authorPrompt, blind, checkerPrompt, makeControl, score, taskIds }
