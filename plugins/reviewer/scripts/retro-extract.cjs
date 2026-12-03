#!/usr/bin/env node
'use strict'
// Step 3 of /reviewer:retro: write the small JSON one facet's analyst reads, so no agent reads a whole record file.
//
//   node retro-extract.cjs --facet <instructions|reviewer|friction|entry-points|last-retro> --from <iso> --to <iso>
//                          [--root <abs>] [--home <dir>]
//
// Writes <fresh private tmp folder>/<facet>.json and prints { facet, path, items }. Only the fields an analyst needs
// are copied: no evidence text, no session transcript text (the /insights summaries are already short).
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { resolvePaths } = require('./read-rules.cjs')
const { inventory, FACETS, readJsonl } = require('./retro-inventory.cjs')
const { sessionDir, readSessions, readInsights } = require('./retro-sources.cjs')
const { summarizeSignals } = require('./record-retro.cjs')

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]))

async function extract({ facet, from, to, root, home = os.homedir() }) {
  if (!FACETS.includes(facet)) throw Object.assign(new Error(`unknown facet: ${facet} (one of ${FACETS.join(', ')})`), { exitCode: 1 })
  const dir = resolvePaths(root).records_dir
  const read = (n) => readJsonl(path.join(dir, n))
  const win = (rows) => rows.filter((r) => typeof r.ts === 'string' && r.ts >= from && r.ts <= to)
  let data, items

  if (facet === 'instructions') {
    const history = read('history.jsonl')
    const questions = win(read('questions.jsonl')).map((q) => ({
      change: q.change ?? null, run_id: q.run_id ?? null, header: q.header ?? null, question: q.question ?? null,
      options: (q.options || []).map((o) => (typeof o === 'string' ? o : o.label)), chosen: q.chosen ?? null,
      findings: (q.ids || []).map((id) => {
        const h = history.find((r) => r.run_id === q.run_id && (r.roots || []).includes(id))
        return h ? { id, severity: h.severity ?? null, title: h.title ?? null, outcome: h.outcome ?? null } : { id }
      }),
    }))
    data = { questions }; items = questions.length
  } else if (facet === 'reviewer') {
    const inv = await inventory({ root, from, now: to, home })
    data = {
      labels: win(read('labels.jsonl')).map((l) => pick(l, ['run_id', 'title', 'label'])),
      decided: win(read('history.jsonl')).filter((r) => r.outcome === 'dismissed' || r.outcome === 'accepted').map((r) => pick(r, ['outcome', 'title', 'pattern', 'note'])),
      settled_before: inv.signals.settled_before,
      runs: win(read('runs.jsonl')).map((r) => pick(r, ['run_id', 'change', 'tokens', 'tokens_by_role'])),
    }
    items = data.labels.length + data.decided.length + data.settled_before.length + data.runs.length
  } else if (facet === 'friction' || facet === 'entry-points') {
    const sessions = await readSessions(sessionDir(root, home), from, to)
    const ins = readInsights(root, sessions.map((s) => s.session_id), from, to, home)
    if (facet === 'friction') { data = { state: ins.state, sessions: ins.sessions }; items = ins.sessions.length }
    else {
      const rough = new Set(ins.sessions.filter((s) => Object.values(s.friction_counts || {}).reduce((n, v) => n + (Number(v) || 0), 0) > 0).map((s) => s.session_id))
      const commands = {}
      for (const s of sessions) for (const c of Object.keys(s.commands)) {
        commands[c] = commands[c] || { sessions: 0, with_friction: 0 }
        commands[c].sessions++
        if (rough.has(s.session_id)) commands[c].with_friction++
      }
      data = { insights_state: ins.state, commands }; items = Object.keys(commands).length
    }
  } else {
    const retros = read('retros.jsonl').filter((r) => typeof r.ts === 'string').sort((a, b) => (a.ts < b.ts ? -1 : 1))
    const last = retros.length ? retros[retros.length - 1] : null
    const inv = await inventory({ root, from: last ? last.ts : from, now: to, home })
    data = { last: last ? pick(last, ['ts', 'window', 'suggestions']) : null, instruction_commits: inv.instruction_commits, signals_then: last ? last.signals ?? null : null, signals_now: summarizeSignals(inv.signals) }
    items = last ? (last.suggestions || []).length : 0
  }

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reviewer-retro-')), `${facet}.json`)   // a fresh 0700 folder
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
  return { facet, path: file, items }
}

if (require.main === module) {
  const argv = process.argv.slice(2)
  const o = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[++i]
    if (a === '--facet') o.facet = v
    else if (a === '--from') o.from = v
    else if (a === '--to') o.to = v
    else if (a === '--root') o.root = v
    else if (a === '--home') o.home = v
    else { process.stderr.write(`retro-extract: unknown argument: ${a}\n`); process.exit(1) }
  }
  if (!o.facet || !o.from || !o.to) { process.stderr.write('retro-extract: --facet, --from and --to are required\n'); process.exit(1) }
  if (!o.root) { try { o.root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { o.root = process.cwd() } }
  extract(o).then((r) => process.stdout.write(JSON.stringify(r) + '\n'), (e) => { process.stderr.write(`retro-extract: ${e.message}\n`); process.exit(e.exitCode || 2) })
}

module.exports = { extract }
