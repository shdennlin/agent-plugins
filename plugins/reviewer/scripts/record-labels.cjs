#!/usr/bin/env node
'use strict'
// Append the user's real-or-not labels for a run's sampled findings to labels.jsonl, next to history.jsonl. A label is
// kept apart from history on purpose: history's `outcome` feeds history-report (accepted/dismissed are settled and leave the
// rule candidates) and the checkpoint (the last outcome per root), and a label is a different question: was the reviewer right?
//
//   node record-labels.cjs < { "run_id": "wf_...", "labels": [{ change, roots, title, location, severity, category?, rule_id?, label }] }
//
// label: real (a real problem worth fixing) | minor (real but not important) | not-a-problem (a false or noisy finding) |
//        cant-tell (the user could not judge). The sample comes from finish-spec-dual.cjs (`label_sample`); the question that
//        collected the label carries no recommended option.
// row: { v:1, ts, run_id, change, change_id, roots, title, location, severity, category, rule_id?, label, plugin_version }
// A malformed label is rejected alone (named on stderr, exit 1); the others are still written.

const fs = require('fs')
const path = require('path')
const { resolvePaths, ensureRecordsDir, appendRecord } = require('./read-rules.cjs')
const { normalizeChange, changeId } = require('../mcp/schema.cjs')
const { pluginVersion } = require('./record-run.cjs')

const LABELS = ['real', 'minor', 'not-a-problem', 'cant-tell']
const isStr = (v) => typeof v === 'string' && v.trim() !== ''

function problemOf(l) {
  if (!l || typeof l !== 'object' || Array.isArray(l)) return 'must be an object'
  if (!LABELS.includes(l.label)) return `label must be one of ${LABELS.join(', ')} (got ${JSON.stringify(l.label)})`
  if (!isStr(l.title)) return 'title is required'
  if (!isStr(l.change)) return 'change is required'
  return null
}

function main() {
  let input
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')) } catch (e) { throw new Error(`stdin is not JSON: ${e.message}`) }
  if (!input || !isStr(input.run_id)) throw new Error('run_id is required')
  if (!Array.isArray(input.labels)) throw new Error('labels must be a list')
  const ts = new Date().toISOString(), version = pluginVersion()
  const rows = [], bad = []
  input.labels.forEach((l, i) => {
    const p = problemOf(l)
    if (p) { bad.push(`#${i}: ${p}`); return }
    rows.push({ v: 1, ts, run_id: input.run_id.trim(), change: normalizeChange(l.change), change_id: changeId(l.change),
      roots: Array.isArray(l.roots) ? l.roots.filter(isStr) : [], title: l.title, location: isStr(l.location) ? l.location : null,
      severity: isStr(l.severity) ? l.severity.toUpperCase() : null, category: isStr(l.category) ? l.category : null,
      ...(isStr(l.rule_id) ? { rule_id: l.rule_id } : {}), label: l.label, plugin_version: version })
  })
  const paths = resolvePaths()
  const file = path.join(paths.records_dir, 'labels.jsonl')
  if (rows.length) {
    ensureRecordsDir(paths)
    appendRecord(paths, 'labels.jsonl', rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  }
  process.stdout.write(`recorded ${rows.length} label(s) → ${file}\n`)
  for (const b of bad) process.stderr.write(`record-labels: rejected ${b}\n`)
  return bad.length ? 1 : 0
}

if (require.main === module) {
  try { process.exit(main()) } catch (e) { process.stderr.write(`record-labels: ${e.message}\n`); process.exit(1) }
}
module.exports = { LABELS, problemOf }
