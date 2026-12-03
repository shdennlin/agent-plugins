// node --test plugins/reviewer/tests/record-run.test.cjs — scripts/record-run.cjs (one runs.jsonl row per spec-dual run)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const SCRIPT = path.join(__dirname, '..', 'scripts', 'record-run.cjs')

function repo(openspec = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runrec-'))
  spawnSync('git', ['init', '-q'], { cwd: dir })
  if (openspec) fs.mkdirSync(path.join(dir, 'openspec'), { recursive: true })
  fs.mkdirSync(path.join(dir, '.agentic-reviewer'), { recursive: true })
  return { dir, runs: path.join(dir, '.agentic-reviewer/runs.jsonl') }
}
// a fake runtime record store: <projects>/<project>/<session>/workflows/<runId>.json
function projects(records = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runrec-proj-'))
  const wf = path.join(root, '-proj', 'session-1', 'workflows'); fs.mkdirSync(wf, { recursive: true })
  for (const [id, rec] of Object.entries(records)) fs.writeFileSync(path.join(wf, id + '.json'), JSON.stringify(rec))
  return root
}
const applied = (extra = {}) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'runrec-app-')), 'applied.json')
  fs.writeFileSync(f, JSON.stringify({ history: [{ round: 1, findings: [], degraded: false, enginesDown: [] }, { round: 2, findings: [], degraded: true, enginesDown: ['codex'] }, { round: 3, findings: [], degraded: true, enginesDown: ['codex', 'claude:scope'] }], settled: 5, left: 1, ...extra }))
  return f
}
const result = (extra = {}) => ({ ready: false, enginesClean: true, reason: '36 blockers need human judgement', rounds: 3, fixRounds: 2, needsHuman: 6, answers: [{ id: 'R1-1', answer: 'accept' }, { id: 'R1-2', answer: 'fix' }, { id: 'R1-3', answer: 'defer' }, { id: 'R1-4', answer: 'accept' }], ...extra })
const run = (args, input, cwd, env = {}) => spawnSync('node', [SCRIPT, ...args], { input: typeof input === 'string' ? input : JSON.stringify(input), cwd, encoding: 'utf8', env: { ...process.env, ...env } })
const rows = (p) => fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l))

test('appends one row next to history.jsonl, with the result, the answer counts and the engines that were down', () => {
  const { dir, runs } = repo()
  const r = run(['--change', 'openspec/changes/x/', '--run-id', 'wf_abc-123', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const [row] = rows(runs)
  assert.equal(row.v, 1); assert.equal(row.command, 'spec-dual'); assert.equal(row.change, 'openspec/changes/x'); assert.equal(row.run_id, 'wf_abc-123')
  assert.match(row.ts, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(row.rounds, 3); assert.equal(row.fix_rounds, 2); assert.equal(row.ready, false); assert.equal(row.engines_clean, true)
  assert.equal(row.stop_reason, '36 blockers need human judgement'); assert.equal(row.needs_human, 6)
  assert.deepEqual(row.answers, { fix: 1, accept: 2, defer: 1, dismiss: 0 }); assert.equal(row.settled, 5)
  assert.deepEqual(row.engines_down, ['claude:scope', 'codex']); assert.equal(row.degraded_rounds, 2)
  const again = run(['--change', 'x', '--run-id', 'wf_second', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(again.status, 0, again.stderr); assert.equal(rows(runs).length, 2, 'a second run appends, never rewrites')
})

test('an openspec repo that still has legacy records keeps writing to openspec/reviews/', () => {
  const { dir } = repo(true)
  fs.mkdirSync(path.join(dir, 'openspec/reviews')); fs.writeFileSync(path.join(dir, 'openspec/reviews/history.jsonl'), '')
  const runs = path.join(dir, 'openspec/reviews/runs.jsonl')
  const r = run(['--change', 'x', '--run-id', 'wf_o', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr); assert.equal(rows(runs).length, 1)
})

test('a wf_ run id is looked up in the runtime record: tokens, duration, agents and model come from it; a missing record writes null and says so', () => {
  const { dir, runs } = repo()
  const P = projects({ 'wf_known-1': { runId: 'wf_known-1', totalTokens: 1516332, durationMs: 1274592, agentCount: 12, defaultModel: 'claude-opus-5-5' } })
  const hit = run(['--change', 'x', '--run-id', 'wf_known-1', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: P })
  assert.equal(hit.status, 0, hit.stderr)
  const row = rows(runs)[0]
  assert.equal(row.tokens, 1516332); assert.equal(row.duration_ms, 1274592); assert.equal(row.agents, 12); assert.equal(row.model, 'claude-opus-5-5')
  const miss = run(['--change', 'x', '--run-id', 'wf_unknown', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: P })
  assert.equal(miss.status, 0, 'a missing runtime record must not fail the run'); assert.match(miss.stderr, /wf_unknown/)
  const m = rows(runs)[1]
  assert.equal(m.tokens, null); assert.equal(m.duration_ms, null); assert.equal(m.agents, null); assert.equal(m.model, null)
  const plain = run(['--change', 'x', '--run-id', 'sd-20261127T010203Z-abc123', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: P })
  assert.equal(plain.status, 0, plain.stderr); assert.equal(rows(runs)[2].tokens, null, 'only wf_ ids are looked up')
})

test('a run id cannot reach outside the runtime record store: a traversal id is not looked up', () => {
  const { dir, runs } = repo()
  const P = projects()
  fs.writeFileSync(path.join(P, '-proj', 'escape.json'), JSON.stringify({ totalTokens: 999, durationMs: 1, agentCount: 1, defaultModel: 'leak' }))
  const r = run(['--change', 'x', '--run-id', 'wf_a/../../../escape', '--applied', applied()], result(), dir, { RV_PROJECTS_DIR: P })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(rows(runs)[0].tokens, null, 'a file outside <project>/<session>/workflows/ must never be read')
  assert.equal(rows(runs)[0].model, null)
})

test('without --applied the history-derived fields are null, not guessed; the answers counts still come from the input', () => {
  const { dir, runs } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_n'], result(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const row = rows(runs)[0]
  assert.equal(row.engines_down, null); assert.equal(row.degraded_rounds, null); assert.equal(row.settled, null)
  assert.deepEqual(row.answers, { fix: 1, accept: 2, defer: 1, dismiss: 0 })
})

test('bad input is an error and writes nothing: missing flags, unreadable JSON, a non-integer round count, an unknown answer', () => {
  const { dir, runs } = repo()
  const P = { RV_PROJECTS_DIR: projects() }
  assert.equal(run(['--run-id', 'wf_a'], result(), dir, P).status, 1)
  assert.equal(run(['--change', 'x'], result(), dir, P).status, 1)
  assert.equal(run(['--change', 'x', '--run-id', 'wf_a'], 'not json', dir, P).status, 1)
  const rounds = run(['--change', 'x', '--run-id', 'wf_a'], result({ rounds: 'two' }), dir, P)
  assert.equal(rounds.status, 1); assert.match(rounds.stderr, /rounds/)
  const ans = run(['--change', 'x', '--run-id', 'wf_a'], result({ answers: [{ id: 'R1-1', answer: 'maybe' }] }), dir, P)
  assert.equal(ans.status, 1); assert.match(ans.stderr, /answer/)
  assert.ok(!fs.existsSync(runs), 'nothing was written')
})

// --- which plugin build and which repository state a run belongs to, so a change in the numbers can be pinned on a change in the plugin
const MANIFEST_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version
const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' })
const commit = (cwd) => { fs.writeFileSync(path.join(cwd, 'f.txt'), String(Math.random())); git(cwd, 'add', '.'); git(cwd, 'commit', '-q', '-m', 'c'); return git(cwd, 'rev-parse', 'HEAD').stdout.trim() }

test('the row names the plugin build that ran (read from the script\'s own plugin folder) and the HEAD it started from', () => {
  const { dir, runs } = repo()
  const head = commit(dir)
  const r = run(['--change', 'openspec/changes/x', '--run-id', 'wf_meta'], result(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const [row] = rows(runs)
  assert.equal(row.plugin_version, MANIFEST_VERSION); assert.match(MANIFEST_VERSION, /^\d+\.\d+\.\d+/)
  assert.equal(row.head, head, 'a change directory that does not exist falls back to the working directory\'s HEAD')
})

test('HEAD is read from the change\'s own directory: a change inside a nested repository (a submodule) gets that repository\'s HEAD, not the outer one', () => {
  const { dir, runs } = repo()
  const outer = commit(dir)
  const inner = path.join(dir, 'openspec'); fs.mkdirSync(path.join(inner, 'changes', 'x'), { recursive: true })
  git(inner, 'init', '-q'); const innerHead = commit(inner)
  assert.notEqual(outer, innerHead)
  const r = run(['--change', 'openspec/changes/x', '--run-id', 'wf_nest'], result(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(rows(runs)[0].head, innerHead)
})

test('a repository with no commit yet writes head: null and the run is still recorded', () => {
  const { dir, runs } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_nohead'], result(), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const [row] = rows(runs)
  assert.equal(row.head, null); assert.equal(row.plugin_version, MANIFEST_VERSION)
})

test('buildRow without meta writes both fields as null, never a guess', () => {
  const { buildRow } = require('../scripts/record-run.cjs')
  const row = buildRow({ change: 'x', runId: 'wf_x', command: 'spec-dual' }, result(), null, null, '2026-12-01T00:00:00.000Z')
  assert.equal(row.plugin_version, null); assert.equal(row.head, null)
  const withMeta = buildRow({ change: 'x', runId: 'wf_x', command: 'spec-dual' }, result(), null, null, '2026-12-01T00:00:00.000Z', { plugin_version: '9.9.9', head: 'a'.repeat(40) })
  assert.equal(withMeta.plugin_version, '9.9.9'); assert.equal(withMeta.head, 'a'.repeat(40))
})

test('a dismiss answer is counted on its own, so the run record shows how often a finding was called not real', () => {
  const { dir, runs } = repo()
  const r = run(['--change', 'x', '--run-id', 'wf_dis'], result({ answers: [{ id: 'R1-1', answer: 'dismiss' }, { id: 'R1-2', answer: 'dismiss' }, { id: 'R1-3', answer: 'fix' }] }), dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(rows(runs)[0].answers, { fix: 1, accept: 0, defer: 0, dismiss: 2 })
})

// --- where the tokens went: the runtime record lists every agent with its own tokens, so the row can say how the total splits
// (the Claude angle reviewers carried 84% of 8.3M tokens in the first measurement). Labels are the workflow's real ones.
const AGENTS = [
  { type: 'workflow_phase', index: 1, title: 'Review' },
  { type: 'workflow_agent', label: 'claude:scope:1', tokens: 158075, state: 'done' },
  { type: 'workflow_agent', label: 'claude:platform:1', tokens: 247155, state: 'done' },
  { type: 'workflow_agent', label: 'codex:1', tokens: 45365, state: 'done' },
  { type: 'workflow_agent', label: 'fix:round1', tokens: 258103, state: 'done' },
  { type: 'workflow_agent', label: 'claude:scope+design:2', tokens: 191135, state: 'done' },
  { type: 'workflow_agent', label: 'codex:2', tokens: 57160, state: 'done' },
  { type: 'workflow_agent', label: 'fix-low', tokens: 1000, state: 'done' },
  { type: 'workflow_agent', label: 'mystery:1', tokens: 7, state: 'done' },
]
const SUM = AGENTS.filter((a) => a.type === 'workflow_agent').reduce((n, a) => n + a.tokens, 0)

test('the row splits the run\'s tokens by role (claude angles, codex, fixer, anything else) from the runtime record, and the roles add up to the agents', () => {
  const { dir, runs } = repo()
  const P = projects({ wf_split: { runId: 'wf_split', totalTokens: SUM, durationMs: 1, agentCount: 8, defaultModel: 'm', status: 'completed', workflowProgress: AGENTS } })
  const r = run(['--change', 'x', '--run-id', 'wf_split'], result(), dir, { RV_PROJECTS_DIR: P })
  assert.equal(r.status, 0, r.stderr)
  const [row] = rows(runs)
  assert.equal(row.status, 'completed')
  assert.deepEqual(row.tokens_by_role, {
    claude: { agents: 3, tokens: 158075 + 247155 + 191135 },
    codex: { agents: 2, tokens: 45365 + 57160 },
    fixer: { agents: 2, tokens: 258103 + 1000 },
    other: { agents: 1, tokens: 7 },
  })
  const t = row.tokens_by_role
  assert.equal(Object.values(t).reduce((n, v) => n + v.tokens, 0), SUM)
})

test('without an unknown label there is no `other` key, and the three fixed roles are always there (zero when the run had none)', () => {
  const { dir, runs } = repo()
  const only = AGENTS.filter((a) => a.type !== 'workflow_agent' || /^claude:/.test(a.label))
  const P = projects({ wf_c: { runId: 'wf_c', totalTokens: 1, durationMs: 1, agentCount: 3, defaultModel: 'm', status: 'completed', workflowProgress: only } })
  run(['--change', 'x', '--run-id', 'wf_c'], result(), dir, { RV_PROJECTS_DIR: P })
  assert.deepEqual(rows(runs)[0].tokens_by_role, { claude: { agents: 3, tokens: 158075 + 247155 + 191135 }, codex: { agents: 0, tokens: 0 }, fixer: { agents: 0, tokens: 0 } })
})

test('no runtime record, or one without workflowProgress, writes null for the split (never zeros), and the status when the record has none is null', () => {
  const { dir, runs } = repo()
  const P = projects({ wf_old: { runId: 'wf_old', totalTokens: 5, durationMs: 1, agentCount: 1, defaultModel: 'm' } })
  run(['--change', 'x', '--run-id', 'wf_old'], result(), dir, { RV_PROJECTS_DIR: P })
  run(['--change', 'x', '--run-id', 'wf_missing'], result(), dir, { RV_PROJECTS_DIR: P })
  run(['--change', 'x', '--run-id', 'sd-20261201T000000Z-abcdef'], result(), dir, { RV_PROJECTS_DIR: P })
  for (const row of rows(runs)) { assert.equal(row.tokens_by_role, null, row.run_id); assert.equal(row.status, null, row.run_id) }
})

test('an agent whose tokens are not a number is still counted as an agent and adds nothing', () => {
  const { buildRow } = require('../scripts/record-run.cjs')
  const rec = { totalTokens: 10, agentCount: 2, workflowProgress: [{ type: 'workflow_agent', label: 'codex:1', tokens: 10 }, { type: 'workflow_agent', label: 'codex:2' }] }
  const row = buildRow({ change: 'x', runId: 'wf_x', command: 'spec-dual' }, result(), null, rec, '2026-12-01T00:00:00.000Z')
  assert.deepEqual(row.tokens_by_role.codex, { agents: 2, tokens: 10 })
})

test('the run row carries the ruler from its launch row and a round-1 summary written even when round 1 found nothing', () => {
  const { buildRow } = require('../scripts/record-run.cjs')
  const o = { change: 'openspec/changes/x', runId: 'wf_r', command: 'spec-dual', launchId: 'ln-1' }
  const launch = { launch_id: 'ln-1', change: 'openspec/changes/x', angles: ['scope', 'tasks'], rule_ids: ['tasks-3f2a1c'], bytes: 175 }
  const F = (title, severity, extra = {}) => ({ title, location: 'tasks.md:' + title.length, severity, category: 'tasks', engine: 'claude', engines: ['claude'], root: 'R-' + title, outcome: 'open', ...extra })
  const app = { history: [
    { round: 1, findings: [F('a', 'HIGH', { rule: 'tasks-3f2a1c' }), F('bb', 'CRITICAL', { rule: 'tasks-3f2a1c' }), F('ccc', 'MEDIUM')], enginesDown: [], claudeAgents: ['claude:scope:1', 'claude:tasks:1'] },
    { round: 2, findings: [], enginesDown: ['codex'], degraded: true, claudeAgents: ['claude:scope+design:2'] },
  ], settled: 0 }
  const row = buildRow(o, { rounds: 2, fixRounds: 1, needsHuman: 0 }, app, null, 't', { launch })
  assert.deepEqual(row.angles, ['scope', 'tasks']); assert.deepEqual(row.rule_ids, ['tasks-3f2a1c']); assert.equal(row.start_bytes, 175)
  assert.deepEqual(row.rounds_detail, [{ round: 1, engines_down: [], claude_agents: 2 }, { round: 2, engines_down: ['codex'], claude_agents: 1 }])
  assert.deepEqual(row.round1, { complete: true, findings: 3, high_plus: 2, by_rule: { 'tasks-3f2a1c': 2 } })
  // a clean round 1 still writes its zero; an engine down makes it incomplete; a missing agent makes it incomplete
  const clean = buildRow(o, { rounds: 1 }, { history: [{ round: 1, findings: [], enginesDown: [], claudeAgents: ['claude:scope:1', 'claude:tasks:1'] }] }, null, 't', { launch })
  assert.deepEqual(clean.round1, { complete: true, findings: 0, high_plus: 0, by_rule: {} })
  const down = buildRow(o, { rounds: 1 }, { history: [{ round: 1, findings: [], enginesDown: ['codex'], claudeAgents: ['claude:scope:1', 'claude:tasks:1'] }] }, null, 't', { launch })
  assert.equal(down.round1.complete, false)
  const short = buildRow(o, { rounds: 1 }, { history: [{ round: 1, findings: [], enginesDown: [], claudeAgents: ['claude:scope:1'] }] }, null, 't', { launch })
  assert.equal(short.round1.complete, false)
  // no launch row: the ruler fields are null, never guessed
  const bare = buildRow(o, { rounds: 1 }, { history: [{ round: 1, findings: [], enginesDown: [] }] }, null, 't', {})
  assert.equal(bare.angles, null); assert.equal(bare.rule_ids, null); assert.equal(bare.start_bytes, null); assert.equal(bare.round1.complete, null)
  // no applied history: no round-1 summary at all
  assert.equal(buildRow(o, { rounds: 1 }, null, null, 't', {}).round1, null)
})

test('the run row folds round 1 the way the history log does, so its count matches the logged rows', () => {
  const { buildRow } = require('../scripts/record-run.cjs')
  const o = { change: 'x', runId: 'wf_f', command: 'spec-dual' }
  const twin = (engine, severity) => ({ title: 'Goal is not measurable', location: 'proposal.md:4', severity, category: 'scope', engine, engines: [engine], root: 'R-' + engine, outcome: 'open' })
  const row = buildRow(o, { rounds: 1 }, { history: [{ round: 1, findings: [twin('claude', 'MEDIUM'), twin('codex', 'HIGH')], enginesDown: [] }] }, null, 't', {})
  assert.equal(row.round1.findings, 1); assert.equal(row.round1.high_plus, 1)
})

test('record-run reads the launch row named by --launch-id for this change', () => {
  const { dir, runs } = repo(true)
  fs.writeFileSync(path.join(dir, '.agentic-reviewer/launches.jsonl'), [
    { launch_id: 'ln-a', change: 'openspec/changes/x', angles: ['scope'], rule_ids: [], bytes: 9 },
    { launch_id: 'ln-a', change: 'openspec/changes/y', angles: ['scope'], rule_ids: [], bytes: 99 },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n')
  const r = run(['--change', 'openspec/changes/y', '--run-id', 'wf_l', '--launch-id', 'ln-a'], { rounds: 1 }, dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const row = JSON.parse(fs.readFileSync(runs, 'utf8').trim())
  assert.equal(row.start_bytes, 99); assert.deepEqual(row.angles, ['scope'])
})

test('the run row lists every task whose verification text changed during the run (verification_changes)', () => {
  const { dir, runs } = repo(true)
  fs.mkdirSync(path.join(dir, 'openspec/changes/x'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'openspec/changes/x/tasks.md'), '- [ ] 1.1 Do it. Verify the function was called.\n- [ ] 1.2 Rename.\n')
  fs.writeFileSync(path.join(dir, '.agentic-reviewer/launches.jsonl'), JSON.stringify({ launch_id: 'ln-v', change: 'openspec/changes/x', angles: [], rule_ids: [], bytes: 1,
    verification: { '1.1': 'Verify the response status is 404.', '1.2': '' } }) + '\n')
  const r = run(['--change', 'openspec/changes/x', '--run-id', 'wf_v', '--launch-id', 'ln-v'], { rounds: 1 }, dir, { RV_PROJECTS_DIR: projects() })
  assert.equal(r.status, 0, r.stderr)
  const row = JSON.parse(fs.readFileSync(runs, 'utf8').trim())
  assert.deepEqual(row.verification_changes, [{ task: '1.1', before: 'Verify the response status is 404.', after: 'Verify the function was called.' }])
  const none = repo(true)
  assert.equal(run(['--change', 'openspec/changes/x', '--run-id', 'wf_n'], { rounds: 1 }, none.dir, { RV_PROJECTS_DIR: projects() }).status, 0)
  assert.equal(JSON.parse(fs.readFileSync(none.runs, 'utf8').trim()).verification_changes, null, 'no launch row: unknown, not empty')
})
