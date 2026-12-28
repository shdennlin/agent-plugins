#!/usr/bin/env node
'use strict'
// Step 1 of /reviewer:retro, with no model tokens: what data the retro window holds, the cheap signals in it, and a plan
// of which facets are worth an analyst. Prints one JSON object (see the plan's Task 6 for every field).
//
//   node retro-inventory.cjs [--days N] [--root <abs>]      (--home <dir> and --now <iso> exist for tests)
//
// Window: from the last retros.jsonl row to now; with none, the last 30 days; --days N overrides.
// Instruction changes come from git log, not from a record file: what changed and when is already in git.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { resolvePaths } = require('./read-rules.cjs')
const { changeId } = require('../mcp/schema.cjs')
const { sessionDir, readSessions, readInsights } = require('./retro-sources.cjs')

const FACETS = ['instructions', 'reviewer', 'friction', 'entry-points', 'last-retro']
const DAY = 86400000
const GIT = (dir, ...args) => ['-c', 'core.fsmonitor=false', '-C', dir, ...args]

function readJsonl(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { return [] }
  const rows = []
  for (const line of text.split('\n')) { if (!line.trim()) continue; try { rows.push(JSON.parse(line)) } catch { /* a bad line is skipped */ } }
  return rows
}
const gitTop = (dir) => { try { return execFileSync('git', GIT(dir, 'rev-parse', '--show-toplevel'), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null } }

// Commits since `from` that touched agent instructions: CLAUDE.md, AGENTS.md, .claude/ (not settings.local.json) in the
// git root, and the rules file in whichever repository holds it (it may be a nested one).
function instructionCommits(root, rulesTarget, from) {
  const runs = [{ dir: root, specs: ['CLAUDE.md', 'AGENTS.md', '.claude', ':(exclude).claude/settings.local.json'] }]
  const rulesDir = path.dirname(rulesTarget)
  const rulesTop = fs.existsSync(rulesDir) ? gitTop(rulesDir) : null
  if (rulesTop && rulesTop !== gitTop(root)) runs.push({ dir: rulesTop, specs: [path.relative(rulesTop, rulesTarget)] })
  else runs[0].specs.splice(3, 0, path.relative(root, rulesTarget))
  // git cannot read a date before 1970: it keeps the month, day and time and reads them as this year's, so the window
  // would open on a recent day and commits would go missing. No commit is that old, so such a window has no lower bound.
  const since = Date.parse(from) > 0 ? [`--since=${from}`] : []
  const out = []
  for (const { dir, specs } of runs) {
    let text
    try { text = execFileSync('git', GIT(dir, 'log', ...since, '--format=%x00%H%x09%cI%x09%s', '--name-only', '--', ...specs), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } catch { continue }
    for (const block of text.split('\0').filter((b) => b.trim())) {
      const [head, ...files] = block.split('\n').filter(Boolean)
      const [sha, date, subject] = head.split('\t')
      const rel = path.relative(root, dir)
      for (const f of files) out.push({ sha, date, path: rel ? path.join(rel, f) : f, subject })
    }
  }
  return out
}

function plan(counts, sessions, insights, lastRetro, commits) {
  const q = counts.questions, r = counts.runs, s = sessions.length
  const p = (facet, include, reason) => ({ facet, include, reason })
  return [
    p('instructions', q >= 1, `${q} question${q === 1 ? '' : 's'} in the window`),
    p('reviewer', r >= 1, `${r} run${r === 1 ? '' : 's'} in the window`),
    p('friction', (insights.state === 'ok' || insights.state === 'stale') && insights.covered >= 1,
      s === 0 ? 'no session in the window' : `/insights ${insights.state}: ${insights.covered} of ${insights.project_sessions} sessions have a facet`),
    p('entry-points', s >= 1, `${s} session${s === 1 ? '' : 's'} in the window`),
    // an earlier retro alone is not a reason: with nothing new in the window there is nothing to compare it with
    p('last-retro', Boolean(lastRetro) && (counts.history + counts.runs + counts.questions + counts.labels + commits > 0),
      !lastRetro ? 'no earlier retro' : `last retro ${lastRetro.ts}; ${commits} instruction commit${commits === 1 ? '' : 's'} and ${counts.history + counts.runs + counts.questions + counts.labels} record rows since`),
  ]
}

async function inventory({ root, days = null, from: givenFrom = null, now = new Date().toISOString(), home = os.homedir() }) {
  const paths = resolvePaths(root)
  const read = (n) => readJsonl(path.join(paths.records_dir, n))
  const retros = read('retros.jsonl').filter((r) => typeof r.ts === 'string').sort((a, b) => (a.ts < b.ts ? -1 : 1))
  const lastRetro = retros.length ? retros[retros.length - 1] : null
  let from, source
  if (givenFrom) { from = givenFrom; source = 'given' }
  else if (days !== null) { from = new Date(Date.parse(now) - days * DAY).toISOString(); source = 'days' }
  else if (lastRetro) { from = lastRetro.ts; source = 'last-retro' }
  else { from = new Date(Date.parse(now) - 30 * DAY).toISOString(); source = 'default-30' }
  const win = (rows) => rows.filter((r) => typeof r.ts === 'string' && r.ts >= from && r.ts <= now)

  const history = read('history.jsonl'), hWin = win(history)
  const counts = { history: hWin.length, runs: win(read('runs.jsonl')).length, questions: win(read('questions.jsonl')).length, labels: 0, retros: retros.length }
  const labels = win(read('labels.jsonl')); counts.labels = labels.length

  const byRule = {}
  for (const r of hWin) if (r.rule_id) byRule[r.rule_id] = (byRule[r.rule_id] || 0) + 1
  const active = new Set(hWin.map((r) => changeId(r.change || '')))
  // settled before: accepted or dismissed in an earlier run of a change that was reviewed again in the window. Whether the
  // later run asked one of them again is the reviewer facet's judgement: runs reword titles, so no exact key finds it.
  const latest = {}
  for (const r of hWin) { const id = changeId(r.change || ''); if (!latest[id] || r.ts > latest[id].ts) latest[id] = r }
  const settled = history.filter((r) => (r.outcome === 'accepted' || r.outcome === 'dismissed') && active.has(changeId(r.change || '')) && r.run_id !== latest[changeId(r.change || '')].run_id)
  const labelCounts = {}
  for (const l of labels) if (l.label) labelCounts[l.label] = (labelCounts[l.label] || 0) + 1

  const commits = instructionCommits(root, paths.rules_target, from)
  const sessions = await readSessions(sessionDir(root, home), from, now)
  const insights = readInsights(root, sessions.map((s) => s.session_id), from, now, home)
  const commands = {}
  for (const s of sessions) for (const [c, n] of Object.entries(s.commands)) commands[c] = (commands[c] || 0) + n

  return {
    window: { from, to: now, source },
    records_dir: paths.records_dir,
    counts,
    instruction_commits: commits,
    signals: {
      settled_before: settled.slice(-50).map((r) => ({ change_id: changeId(r.change || ''), run_id: r.run_id ?? null, title: r.title ?? null, pattern: r.pattern ?? null, location: r.location ?? null })),
      rules_violated: Object.entries(byRule).map(([rule_id, count]) => ({ rule_id, count })).sort((a, b) => b.count - a.count || (a.rule_id < b.rule_id ? -1 : 1)),
      dismissed: hWin.filter((r) => r.outcome === 'dismissed').length,
      accepted: hWin.filter((r) => r.outcome === 'accepted').length,
      labels: labelCounts,
    },
    sessions: { n: sessions.length, commands, asked: sessions.reduce((n, s) => n + s.asked, 0) },
    insights: { state: insights.state, newest: insights.newest, project_sessions: insights.project_sessions, covered: insights.covered, unreadable: insights.unreadable },
    plan: plan(counts, sessions, insights, lastRetro, commits.length),
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2)
  const o = { root: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--root') o.root = argv[++i]
    else if (a === '--days') { o.days = Number(argv[++i]); if (!(o.days > 0)) { process.stderr.write('retro-inventory: --days needs a positive number\n'); process.exit(1) } }
    else if (a === '--home') o.home = argv[++i]
    else if (a === '--now') o.now = argv[++i]
    else { process.stderr.write(`retro-inventory: unknown argument: ${a}\n`); process.exit(1) }
  }
  o.root = o.root || gitTop(process.cwd()) || process.cwd()
  inventory(o).then((r) => process.stdout.write(JSON.stringify(r) + '\n'), (e) => { process.stderr.write(`retro-inventory: ${e.message}\n`); process.exit(2) })
}

module.exports = { inventory, FACETS, readJsonl, instructionCommits }
