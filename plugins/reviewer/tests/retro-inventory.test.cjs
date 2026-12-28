// node --test plugins/reviewer/tests/retro-inventory.test.cjs — every fixture is written here; no real user data
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync, execFileSync } = require('node:child_process')
const { sessionDir, readSessions, readInsights } = require('../scripts/retro-sources.cjs')

const CJS = path.join(__dirname, '..', 'scripts', 'retro-inventory.cjs')
const NOW = '2026-12-03T12:00:00.000Z'
const dirs = []
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = (p) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p))); dirs.push(d); return d }
const write = (base, rel, content) => { const p = path.join(base, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); return p }
const jsonl = (rows) => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n'
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' })

function project(records = {}) {
  const root = tmp('retro-')
  git(root, 'init', '-q')
  for (const [name, rows] of Object.entries(records)) write(root, `.agentic-reviewer/${name}`, jsonl(rows))
  return root
}
function home(root, { sessions = {}, meta = null, facets = {} } = {}) {
  const h = tmp('retro-home-')
  const enc = root.replace(/[^A-Za-z0-9]/g, '-')
  for (const [id, rows] of Object.entries(sessions)) write(h, `.claude/projects/${enc}/${id}.jsonl`, jsonl(rows))
  if (meta) for (const m of meta) write(h, `.claude/usage-data/session-meta/${m.session_id}.json`, JSON.stringify(m))
  for (const [id, f] of Object.entries(facets)) write(h, `.claude/usage-data/facets/${id}.json`, JSON.stringify(f))
  return h
}
const inv = (root, h, ...args) => { const r = spawnSync('node', [CJS, '--root', root, '--home', h, '--now', NOW, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout) }
const userCmd = (uuid, cmd, ts = '2026-12-01T10:00:00Z', extra = {}) => ({ type: 'user', uuid, timestamp: ts, gitBranch: 'feat/x', message: { content: `<command-message>${cmd}</command-message>\n<command-name>/${cmd}</command-name>` }, ...extra })
const FACET = { friction_counts: { wrong_approach: 2 }, friction_detail: 'went the wrong way', brief_summary: 'did a thing' }

test('window: no retros -> last 30 days, source default-30', () => {
  const root = project(); const o = inv(root, home(root))
  assert.equal(o.window.source, 'default-30'); assert.equal(o.window.to, NOW); assert.equal(o.window.from, '2026-11-03T12:00:00.000Z')
})
test('window: last retro row sets from', () => {
  const root = project({ 'retros.jsonl': [{ v: 1, ts: '2026-11-20T00:00:00.000Z' }, { v: 1, ts: '2026-11-25T00:00:00.000Z' }] })
  const o = inv(root, home(root)); assert.equal(o.window.source, 'last-retro'); assert.equal(o.window.from, '2026-11-25T00:00:00.000Z')
})
test('--days overrides', () => {
  const root = project({ 'retros.jsonl': [{ v: 1, ts: '2026-11-25T00:00:00.000Z' }] })
  const o = inv(root, home(root), '--days', '7'); assert.equal(o.window.source, 'days'); assert.equal(o.window.from, '2026-11-26T12:00:00.000Z')
})
test('counts records in the window only', () => {
  const root = project({ 'questions.jsonl': [{ ts: '2026-12-01T00:00:00Z' }, { ts: '2026-10-01T00:00:00Z' }], 'runs.jsonl': [{ ts: '2026-12-02T00:00:00Z' }] })
  const o = inv(root, home(root)); assert.equal(o.counts.questions, 1); assert.equal(o.counts.runs, 1); assert.equal(o.counts.history, 0)
})

test('typed commands: user rows only, sidechain and repeated row types ignored, deduped by uuid', async () => {
  const root = project()
  const h = home(root, { sessions: { s1: [
    userCmd('u1', 'spec-x'), userCmd('u1', 'spec-x'),
    { type: 'api-request-shape', timestamp: '2026-12-01T10:00:01Z', shape: '<command-name>/spec-x</command-name>' },
    { type: 'attachment', timestamp: '2026-12-01T10:00:02Z', content: '<command-name>/spec-x</command-name>' },
    userCmd('u2', 'spec-x', '2026-12-01T11:00:00Z', { isSidechain: true }),
    { type: 'assistant', timestamp: '2026-12-01T10:01:00Z', message: { content: [{ type: 'tool_use', id: 't1', name: 'AskUserQuestion', input: {} }] } },
  ] } })
  const s = await readSessions(sessionDir(root, h), '2026-11-03T00:00:00Z', NOW)
  assert.deepEqual(s, [{ session_id: 's1', branch: 'feat/x', commands: { '/spec-x': 1 }, asked: 1 }])
})
test('malformed session line is skipped', async () => {
  const root = project()
  const h = home(root, { sessions: { s1: [userCmd('u1', 'a'), '{not json', userCmd('u2', 'b')] } })
  const s = await readSessions(sessionDir(root, h), '2026-11-03T00:00:00Z', NOW)
  assert.deepEqual(s[0].commands, { '/a': 1, '/b': 1 })
})
test('a session with no row in the window is left out; no session folder -> null dir', async () => {
  const root = project()
  const h = home(root, { sessions: { old: [userCmd('u1', 'a', '2026-09-01T00:00:00Z')] } })
  assert.deepEqual(await readSessions(sessionDir(root, h), '2026-11-03T00:00:00Z', NOW), [])
  assert.equal(sessionDir(root, tmp('empty-home-')), null)
})

test('insights missing / stale / ok', () => {
  const root = project()
  assert.equal(readInsights(root, ['s1'], '2026-11-03T00:00:00Z', NOW, tmp('no-usage-')).state, 'missing')
  const meta = [{ session_id: 's1', project_path: root, start_time: '2026-12-01T00:00:00Z' }, { session_id: 's2', project_path: path.join(root, 'sub'), start_time: '2026-12-02T00:00:00Z' }]
  const ok = readInsights(root, ['s1', 's2'], '2026-11-03T00:00:00Z', NOW, home(root, { meta, facets: { s1: FACET, s2: FACET } }))
  assert.equal(ok.state, 'ok'); assert.equal(ok.covered, 2); assert.equal(ok.project_sessions, 2); assert.equal(ok.newest, '2026-12-02T00:00:00Z')
  assert.equal(ok.sessions[0].brief_summary, 'did a thing')
  const stale = readInsights(root, ['s1', 's2', 's3'], '2026-11-03T00:00:00Z', NOW, home(root, { meta, facets: { s1: FACET } }))
  assert.equal(stale.state, 'stale'); assert.equal(stale.covered, 1); assert.equal(stale.project_sessions, 3)
})
test('insights: session-meta older than the window -> stale, project_sessions from session files', () => {
  const root = project()
  const meta = [{ session_id: 'old', project_path: root, start_time: '2026-10-01T00:00:00Z' }]
  const r = readInsights(root, ['n1', 'n2'], '2026-11-03T00:00:00Z', NOW, home(root, { meta, facets: { old: FACET } }))
  assert.equal(r.state, 'stale'); assert.equal(r.project_sessions, 2); assert.equal(r.covered, 0); assert.equal(r.newest, '2026-10-01T00:00:00Z')
})
test('facets without expected keys -> unreadable counted, no throw', () => {
  const root = project()
  const meta = [{ session_id: 's1', project_path: root, start_time: '2026-12-01T00:00:00Z' }]
  const r = readInsights(root, ['s1'], '2026-11-03T00:00:00Z', NOW, home(root, { meta, facets: { s1: { something: 'else' } } }))
  assert.equal(r.unreadable, 1); assert.deepEqual(r.sessions, [])
})

test('settled_before lists accepted and dismissed rows of earlier runs, per change', () => {
  const root = project({ 'history.jsonl': [
    { ts: '2026-11-10T00:00:00Z', change: 'openspec/changes/a', run_id: 'r1', outcome: 'accepted', title: 'dirty tree', pattern: 'p1', location: 'design.md §R' },
    { ts: '2026-11-10T00:00:00Z', change: 'openspec/changes/a', run_id: 'r1', outcome: 'fixed', title: 'typo', pattern: 'p2' },
    { ts: '2026-12-01T00:00:00Z', change: 'openspec/changes/a', run_id: 'r2', outcome: 'escalated', title: 'dirty worktree again', pattern: 'p9' },
    { ts: '2026-11-10T00:00:00Z', change: 'openspec/changes/b', run_id: 'r0', outcome: 'dismissed', title: 'not active' },
  ] })
  const o = inv(root, home(root))
  assert.deepEqual(o.signals.settled_before, [{ change_id: 'a', run_id: 'r1', title: 'dirty tree', pattern: 'p1', location: 'design.md §R' }])
})
test('rules_violated, dismissed, accepted and labels are counted in the window', () => {
  const root = project({ 'history.jsonl': [
    { ts: '2026-12-01T00:00:00Z', change: 'c', rule_id: 'tasks-aaaaaa', outcome: 'dismissed' },
    { ts: '2026-12-01T00:00:00Z', change: 'c', rule_id: 'tasks-aaaaaa', outcome: 'accepted' },
    { ts: '2026-12-01T00:00:00Z', change: 'c', rule_id: 'design-bbbbbb', outcome: 'fixed' },
  ], 'labels.jsonl': [{ ts: '2026-12-01T00:00:00Z', label: 'real' }, { ts: '2026-12-01T00:00:00Z', label: 'cant-tell' }] })
  const o = inv(root, home(root))
  assert.deepEqual(o.signals.rules_violated, [{ rule_id: 'tasks-aaaaaa', count: 2 }, { rule_id: 'design-bbbbbb', count: 1 }])
  assert.equal(o.signals.dismissed, 1); assert.equal(o.signals.accepted, 1); assert.deepEqual(o.signals.labels, { real: 1, 'cant-tell': 1 })
})
test('instruction_commits lists CLAUDE.md and rules-target commits, not settings.local.json', () => {
  const root = project()
  write(root, 'CLAUDE.md', 'a'); git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'claude md')
  write(root, '.claude/settings.local.json', '{}'); git(root, 'add', '-f', '-A'); git(root, 'commit', '-q', '-m', 'local settings')
  write(root, '.claude/reviewer/rules.yaml', 'tasks:\n'); git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'rules')
  write(root, 'src.js', 'x'); git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'code')
  const o = inv(root, home(root), '--days', '36500')
  assert.deepEqual(o.instruction_commits.map((c) => c.subject).sort(), ['claude md', 'rules'])
  assert.ok(o.instruction_commits.every((c) => /^[0-9a-f]{40}$/.test(c.sha) && c.date && c.path))
})
test('instruction_commits: a window that opens before 1970 still lists every commit, whatever today is', () => {
  // git cannot read a date before 1970: it keeps the month, day and time and reads them as this year's, local time.
  // Today's month and day at 23:59:59 therefore becomes a moment later than the commit below.
  const root = project()
  write(root, 'CLAUDE.md', 'a'); git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'claude md')
  const d = new Date(), pad = (n) => String(n).padStart(2, '0')
  const from = `1926-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T23:59:59.000Z`
  const { instructionCommits } = require('../scripts/retro-inventory.cjs')
  assert.deepEqual(instructionCommits(root, path.join(root, '.claude/reviewer/rules.yaml'), from).map((c) => c.subject), ['claude md'])
  // a window that opens after the commit still leaves it out
  assert.deepEqual(instructionCommits(root, path.join(root, '.claude/reviewer/rules.yaml'), new Date(Date.now() + 86400000).toISOString()), [])
})
test('empty window -> every plan entry include:false', () => {
  const root = project(); const o = inv(root, home(root))
  assert.deepEqual(o.plan.map((p) => p.facet), ['instructions', 'reviewer', 'friction', 'entry-points', 'last-retro'])
  assert.ok(o.plan.every((p) => p.include === false && p.reason))
})
test('plan includes a facet when its data is there, and says why', () => {
  const root = project({ 'questions.jsonl': [{ ts: '2026-12-01T00:00:00Z' }], 'runs.jsonl': [{ ts: '2026-12-01T00:00:00Z' }], 'retros.jsonl': [{ v: 1, ts: '2026-11-04T00:00:00Z' }] })
  const h = home(root, { sessions: { s1: [userCmd('u1', 'a')] } })
  const o = inv(root, h)
  const by = Object.fromEntries(o.plan.map((p) => [p.facet, p]))
  assert.equal(by.instructions.include, true); assert.match(by.instructions.reason, /1 question/)
  assert.equal(by.reviewer.include, true); assert.equal(by['entry-points'].include, true); assert.equal(by['last-retro'].include, true)
  assert.equal(by.friction.include, false); assert.match(by.friction.reason, /missing|stale|no session/)
})

test('an earlier retro alone does not plan last-retro when the window holds nothing (no agent, no new row)', () => {
  const root = project({ 'retros.jsonl': [{ v: 1, ts: '2026-10-01T00:00:00.000Z' }] })
  const o = inv(root, home(root), '--days', '30')
  assert.ok(o.plan.every((p) => p.include === false), JSON.stringify(o.plan))
})
test('a facets file whose JSON is not an object is unreadable, not a crash', () => {
  const root = project()
  const meta = [{ session_id: 's1', project_path: root, start_time: '2026-12-01T00:00:00Z' }]
  const h = home(root, { meta }); fs.mkdirSync(path.join(h, '.claude/usage-data/facets'), { recursive: true })
  fs.writeFileSync(path.join(h, '.claude/usage-data/facets/s1.json'), '"abc"')
  const r = readInsights(root, ['s1'], '2026-11-03T00:00:00Z', NOW, h)
  assert.equal(r.unreadable, 1)
})
