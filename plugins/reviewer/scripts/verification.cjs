'use strict'
// What each task in a tasks.md says it is verified by, so a run can show when its fixer changed a task's verification: a change must
// not be able to loosen the check that judges it without someone seeing it. Recorded, never judged: the quality report lists the
// before and after for a person to read (tightened or loosened).
//
// A task starts at a line `- [ ] <n.n>` or `- [x] <n.n>` and runs to the next task or heading. Its verification text is every line
// of it that says how it is checked (verify / verification / done when) and the list right under that line; other prose ends it.

const TASK = /^\s*-\s*\[[ xX]\]\s*(\d+(?:\.\d+)*)\b/
const HEADING = /^\s{0,3}#{1,6}\s/
const STARTS = /\b(verif\w*|done when|done criteri\w*)/i   // a line that says how the task is checked opens its verification
const ITEM = /^\s*[-*]\s/                                    // the list under it continues the verification; other prose ends it
// the sentences of a line that say how it is checked (a long one-line task carries its check in one or two of them)
const checkSentences = (line) => {
  const parts = line.trim().split(/(?<=[.;:])\s+(?=[A-Z`(])/)
  const keep = []
  parts.forEach((x, i) => { if (STARTS.test(x)) { keep.push(x); if (/:$/.test(x) && parts[i + 1]) keep.push(parts[i + 1]) } })   // a label keeps the sentence it introduces
  return [...new Set(keep)].join(' ')
}

function extractVerification(text) {
  const out = {}
  let task = null, open = false
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = TASK.exec(line)
    if (m) { task = m[1]; out[task] = []; open = STARTS.test(line.slice(m[0].length)); if (open) out[task].push(checkSentences(line.slice(m[0].length))); continue }
    if (HEADING.test(line)) { task = null; open = false; continue }
    if (!task || !line.trim()) continue
    if (STARTS.test(line)) { out[task].push(ITEM.test(line) ? line.trim() : checkSentences(line)); open = true; continue }
    if (open && ITEM.test(line)) { out[task].push(line.trim()); continue }
    open = false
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
