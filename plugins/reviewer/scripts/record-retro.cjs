#!/usr/bin/env node
'use strict'
// Step 6 of /reviewer:retro: append one row to retros.jsonl from the analysts' replies, so the next retro can ask
// whether these suggestions were acted on and what moved since.
//
//   node record-retro.cjs < { window, facets, signals, replies: [ { facet, findings: [...] } ] }
//
// Prints { written, suggestions, rejected: [{ index, reason }] }. A finding with an unknown key or an unknown target is
// rejected alone. Only the suggestion (cut to 200 characters), its target, target_path and evidence ids are stored:
// never the observation, the per-question classes or any other text, because the records may be committed and the
// analysts read text the user wrote. With no finding left, nothing is written.
const fs = require('fs')
const path = require('path')
const { resolvePaths, appendRecord } = require('./read-rules.cjs')

const TARGETS = ['reviewer', 'project-instructions', 'entry-point', 'none']
const KEYS = ['observation', 'evidence', 'counted', 'judged', 'target', 'target_path', 'suggestion']
const SUMMARY_MAX = 200
const FACETS = ['instructions', 'reviewer', 'friction', 'entry-points', 'last-retro']
const SOURCES = ['last-retro', 'default-30', 'days', 'given']
const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

// The inventory's signals reduced to numbers, the only shape stored and the shape last-retro compares against.
function summarizeSignals(s) {
  if (!s || typeof s !== 'object') return null
  const labels = {}, rules = {}
  for (const [k, v] of Object.entries(s.labels || {})) if (/^[a-z-]{1,20}$/.test(k)) labels[k] = num(v)
  for (const r of Array.isArray(s.rules_violated) ? s.rules_violated : []) if (r && /^[a-z]+-[0-9a-f]{6}$/.test(r.rule_id)) rules[r.rule_id] = num(r.count)
  return { dismissed: num(s.dismissed), accepted: num(s.accepted), labels, rules_violated: rules, settled_before: Array.isArray(s.settled_before) ? s.settled_before.length : num(s.settled_before) }
}
const cleanWindow = (w) => (w && ISO.test(w.from) && ISO.test(w.to) && SOURCES.includes(w.source) ? { from: w.from, to: w.to, source: w.source } : null)

function problem(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return 'not an object'
  const extra = Object.keys(f).filter((k) => !KEYS.includes(k))
  if (extra.length) return `unknown field: ${extra.join(', ')}`
  if (!TARGETS.includes(f.target)) return `target must be one of ${TARGETS.join(', ')}`
  if (typeof f.suggestion !== 'string' || !f.suggestion.trim()) return 'suggestion must be a non-empty string'
  if (f.target_path !== undefined && f.target_path !== null && typeof f.target_path !== 'string') return 'target_path must be a string or null'
  if (f.evidence !== undefined && !(Array.isArray(f.evidence) && f.evidence.every((e) => typeof e === 'string' && e.length <= 80))) return 'evidence must be a list of short ids'
  return null
}

function pluginVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version || null } catch { return null }
}

function main() {
  let input
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')) } catch { process.stderr.write('record-retro: stdin is not JSON\n'); return 1 }
  const suggestions = [], rejected = []
  let index = 0
  for (const reply of Array.isArray(input.replies) ? input.replies : []) {
    for (const f of Array.isArray(reply && reply.findings) ? reply.findings : []) {
      const why = problem(f)
      if (why) rejected.push({ index, reason: why })
      else suggestions.push({ id: `s${suggestions.length + 1}`, facet: FACETS.includes(reply.facet) ? reply.facet : null, target: f.target, target_path: f.target_path ?? null, summary: f.suggestion.trim().slice(0, SUMMARY_MAX), evidence: f.evidence || [] })
      index++
    }
  }
  if (suggestions.length) {
    const row = { v: 1, ts: new Date().toISOString(), plugin_version: pluginVersion(), window: cleanWindow(input.window), facets: (Array.isArray(input.facets) ? input.facets : []).filter((f) => FACETS.includes(f)), signals: summarizeSignals(input.signals), suggestions }
    try { appendRecord(resolvePaths(), 'retros.jsonl', JSON.stringify(row) + '\n') } catch (e) { process.stderr.write(`record-retro: ${e.message}\n`); return 2 }
  }
  process.stdout.write(JSON.stringify({ written: suggestions.length > 0, suggestions: suggestions.length, rejected }) + '\n')
  return 0
}

if (require.main === module) process.exit(main())
module.exports = { problem, TARGETS, summarizeSignals }
