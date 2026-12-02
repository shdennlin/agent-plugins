'use strict'
// What each task in a tasks.md says it is verified by, so a run can show when its fixer changed a task's verification: a change must
// not be able to loosen the check that judges it without someone seeing it. Recorded, never judged: the quality report lists the
// before and after for a person to read (tightened or loosened).
//
// A task starts at a line `- [ ] <n.n>` or `- [x] <n.n>` and runs to the next task or heading. Its verification text is every line
// of it that speaks of verifying: verify / verification / check / assert / test / make / done when / passes / fails / succeeds.

const TASK = /^\s*-\s*\[[ xX]\]\s*(\d+(?:\.\d+)*)\b/
const HEADING = /^\s{0,3}#{1,6}\s/
const VERIFYING = /\b(verif\w*|checks?|checked|asserts?|tests?|Test\w+|make\s+\w+|done when|pass(?:es)?|fail(?:s|ing)?|succeed\w*)\b/i

function extractVerification(text) {
  const out = {}
  let task = null
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = TASK.exec(line)
    if (m) { task = m[1]; out[task] = []; const rest = line.slice(m[0].length); if (VERIFYING.test(rest) && /verif/i.test(rest)) out[task].push(line.trim()); continue }
    if (HEADING.test(line)) { task = null; continue }
    if (task && line.trim() && VERIFYING.test(line)) out[task].push(line.trim())
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.join('\n')]))
}

function diffVerification(before, after) {
  const b = before && typeof before === 'object' ? before : {}, a = after && typeof after === 'object' ? after : {}
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].sort((x, y) => x.localeCompare(y, 'en', { numeric: true }))
  const out = []
  for (const k of keys) {
    const was = k in b ? b[k] : null, now = k in a ? a[k] : null
    if (was !== now) out.push({ task: k, before: was, after: now })
  }
  return out
}

module.exports = { extractVerification, diffVerification }
