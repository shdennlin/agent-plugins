// node --test plugins/reviewer/tests/read-rules.test.cjs
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('node:child_process')

const SCRIPT = path.join(__dirname, '..', 'scripts', 'read-rules.cjs')
const { readRules, parseRulesYaml } = require('../scripts/read-rules.cjs')

const dirs = []
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })

// temp root with the given relative files written
function mk(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'read-rules-'))
  dirs.push(root)
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, content)
  }
  return root
}

test('config.yaml rules section wins when the file exists', () => {
  const root = mk({
    'openspec/config.yaml': 'name: x\nrules:\n  proposal:\n    - "P1"\n  design:\n    - D1\nproject:\n  owner: me\n',
    '.claude/reviewer/rules.yaml': 'proposal:\n  - "IGNORED"\n',
  })
  const r = readRules(root)
  assert.equal(r.source, 'openspec/config.yaml')
  assert.deepEqual(r.proposal, ['P1'])
  assert.deepEqual(r.design, ['D1'])
  assert.deepEqual(r.specs, [])
  assert.deepEqual(r.tasks, [])
})

test('openspec dir without config.yaml: the target is config.yaml (same rule as --paths), so nothing is read yet', () => {
  const root = mk({ 'openspec/changes/.keep': '', '.claude/reviewer/rules.yaml': 'tasks:\n  - "T1"\n' })
  const r = readRules(root)
  assert.equal(r.source, null, 'readRules and resolvePaths must name the same file')
  assert.deepEqual(r.tasks, [])
  assert.equal(resolvePaths(root).rules_kind, 'openspec')
})

test('neither file: empty shape, source null', () => {
  const r = readRules(mk({}))
  assert.equal(r.source, null)
  assert.deepEqual(r.proposal, [])
  assert.deepEqual(r.specs, [])
  assert.deepEqual(r.design, [])
  assert.deepEqual(r.tasks, [])
})

test('rules section stops at the next top-level key', () => {
  const p = parseRulesYaml('rules:\n  specs:\n    - "S1"\nother:\n  specs:\n    - "NOT"\n', { nested: true })
  assert.deepEqual(p.specs, ['S1'])
})

test('config.yaml without rules section -> empty, source kept', () => {
  const root = mk({ 'openspec/config.yaml': 'name: x\n' })
  const r = readRules(root)
  assert.equal(r.source, 'openspec/config.yaml')
  assert.deepEqual(r.design, [])
})

test('items keep colons, hashes inside quotes, and escaped quotes', () => {
  const p = parseRulesYaml('design:\n  - "Rollback: name an owner # not a comment"\n  - "Say \\"why\\""\n  - plain item   # trailing comment\n', { nested: false })
  assert.deepEqual(p.design, ['Rollback: name an owner # not a comment', 'Say "why"', 'plain item'])
})

test('unknown keys ignored, odd lines warned, CRLF tolerated', () => {
  const p = parseRulesYaml('adr:\r\n  - "A"\r\nproposal:\r\n  - [flow, seq]\r\n  - "P1"\r\n', { nested: false })
  assert.deepEqual(p.proposal, ['P1'])
  assert.equal(p.warnings.length, 1)
  assert.match(p.warnings[0], /line 4/)
})

test('CLI prints JSON for --root', () => {
  const root = mk({ '.claude/reviewer/rules.yaml': 'specs:\n  - "S"\n' })
  const out = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(JSON.parse(out.stdout).specs, ['S'])
})

test('quoted item followed by a trailing comment is unquoted', () => {
  const p = parseRulesYaml('tasks:\n  - "T1"   # comment\n  - \'T2\' # c\n', { nested: false })
  assert.deepEqual(p.tasks, ['T1', 'T2'])
})

// --- --paths: the one rules/history path oracle (refactor batch D)
const { resolvePaths, ensureRecordsDir, appendRecord, RECORD_FILES, MARKER_LINE } = require('../scripts/read-rules.cjs')
test('resolvePaths: openspec repo, no records yet -> config.yaml target, records in .agentic-reviewer', () => {
  const root = mk({ 'openspec/README.md': 'x' })
  const p = resolvePaths(root)
  assert.equal(p.rules_kind, 'openspec'); assert.equal(p.rules_target, path.join(root, 'openspec/config.yaml')); assert.equal(p.rules_exists, false)
  assert.equal(p.records_kind, 'agentic'); assert.equal(p.records_dir, path.join(root, '.agentic-reviewer'))
  assert.equal(p.legacy_dir, path.join(root, 'openspec/reviews')); assert.equal(p.history_path, path.join(root, '.agentic-reviewer/history.jsonl'))
  fs.writeFileSync(path.join(root, 'openspec/config.yaml'), 'rules:\n')
  assert.equal(resolvePaths(root).rules_exists, true)
})
test('resolvePaths: new plain project -> .agentic-reviewer, legacy .claude/reviewer', () => {
  const root = mk({ 'README.md': 'x' })
  const p = resolvePaths(root)
  assert.equal(p.rules_kind, 'portable'); assert.equal(p.rules_target, path.join(root, '.claude/reviewer/rules.yaml'))
  assert.equal(p.records_kind, 'agentic'); assert.equal(p.records_dir, path.join(root, '.agentic-reviewer'))
  assert.equal(p.legacy_dir, path.join(root, '.claude/reviewer'))
})
test('resolvePaths: openspec repo with legacy history -> legacy', () => {
  const root = mk({ 'openspec/reviews/history.jsonl': '' })
  const p = resolvePaths(root)
  assert.equal(p.records_kind, 'legacy'); assert.equal(p.records_dir, path.join(root, 'openspec/reviews'))
  assert.equal(p.history_path, path.join(root, 'openspec/reviews/history.jsonl'))
})
test('resolvePaths: a portable rules.yaml alone is not a legacy record', () => {
  const root = mk({ '.claude/reviewer/rules.yaml': 'tasks:\n' })
  assert.equal(resolvePaths(root).records_kind, 'agentic')
})
test('resolvePaths: hand-made empty .agentic-reviewer does not split legacy history', () => {
  const root = mk({ '.claude/reviewer/runs.jsonl': '' })
  fs.mkdirSync(path.join(root, '.agentic-reviewer'))
  assert.equal(resolvePaths(root).records_kind, 'legacy')
})
test('resolvePaths: .agentic-reviewer with a record file wins', () => {
  const root = mk({ 'openspec/reviews/history.jsonl': '', '.agentic-reviewer/history.jsonl': '' })
  const p = resolvePaths(root)
  assert.equal(p.records_kind, 'agentic'); assert.equal(p.records_dir, path.join(root, '.agentic-reviewer'))
})
test('resolvePaths: rules file in a nested repository -> records still at the outer root', () => {
  const root = mk({ 'openspec/config.yaml': 'rules:\n' })
  spawnSync('git', ['init', '-q'], { cwd: path.join(root, 'openspec') })
  const p = resolvePaths(root)
  assert.equal(p.records_dir, path.join(root, '.agentic-reviewer')); assert.equal(p.legacy_dir, path.join(root, 'openspec/reviews'))
})
test('resolvePaths: AGENTIC_REVIEWER_DIR relative and absolute -> custom', () => {
  const root = mk({ 'openspec/reviews/history.jsonl': '' })
  const old = process.env.AGENTIC_REVIEWER_DIR
  try {
    process.env.AGENTIC_REVIEWER_DIR = 'records/here'
    let p = resolvePaths(root); assert.equal(p.records_kind, 'custom'); assert.equal(p.records_dir, path.join(root, 'records/here'))
    const abs = path.join(root, 'elsewhere'); process.env.AGENTIC_REVIEWER_DIR = abs
    p = resolvePaths(root); assert.equal(p.records_dir, abs); assert.equal(p.history_path, path.join(abs, 'history.jsonl'))
  } finally { if (old === undefined) delete process.env.AGENTIC_REVIEWER_DIR; else process.env.AGENTIC_REVIEWER_DIR = old }
})
test('ensureRecordsDir writes the marker once', () => {
  const root = mk({ 'README.md': 'x' })
  const p = resolvePaths(root)
  ensureRecordsDir(p)
  const readme = path.join(p.records_dir, 'README.md')
  assert.equal(fs.readFileSync(readme, 'utf8').split('\n')[0], MARKER_LINE)
  const before = fs.statSync(readme).mtimeMs
  ensureRecordsDir(p)
  assert.equal(fs.statSync(readme).mtimeMs, before)
})
test('ensureRecordsDir refuses a foreign folder', () => {
  const root = mk({ '.agentic-reviewer/notes.txt': 'mine' })
  assert.throws(() => ensureRecordsDir(resolvePaths(root)), /not an agentic-reviewer folder/)
})
test('ensureRecordsDir: a folder holding a record file but no README is ours; the marker is added back', () => {
  const root = mk({ '.agentic-reviewer/runs.jsonl': '' })
  const p = resolvePaths(root); ensureRecordsDir(p)
  assert.equal(fs.readFileSync(path.join(p.records_dir, 'README.md'), 'utf8').split('\n')[0], MARKER_LINE)
})
test('ensureRecordsDir never overwrites an existing README, even in a folder holding records', () => {
  const root = mk({ '.agentic-reviewer/runs.jsonl': '', '.agentic-reviewer/README.md': 'their own notes\n' })
  ensureRecordsDir(resolvePaths(root))
  assert.equal(fs.readFileSync(path.join(root, '.agentic-reviewer/README.md'), 'utf8'), 'their own notes\n')
})
test('ensureRecordsDir refuses a records folder that is a symlink or resolves outside the git root', () => {
  const root = mk({ 'README.md': 'x' }); const outside = mk({ 'runs.jsonl': '' })
  fs.symlinkSync(outside, path.join(root, '.agentic-reviewer'))
  assert.throws(() => ensureRecordsDir(resolvePaths(root)), /symlink|outside the repository/)
  assert.equal(fs.existsSync(path.join(outside, 'README.md')), false)
})
test('ensureRecordsDir refuses a README.md that is a symlink', () => {
  const root = mk({ 'README.md': 'x' }); const target = path.join(mk({}), 'victim.txt')
  fs.mkdirSync(path.join(root, '.agentic-reviewer')); fs.symlinkSync(target, path.join(root, '.agentic-reviewer/README.md'))
  assert.throws(() => ensureRecordsDir(resolvePaths(root)))
  assert.equal(fs.existsSync(target), false)
})
test('ensureRecordsDir: a folder holding only the runs/ scratch folder is ours', () => {
  const root = mk({ '.agentic-reviewer/runs/.gitignore': '*' })
  ensureRecordsDir(resolvePaths(root))
  assert.equal(fs.readFileSync(path.join(root, '.agentic-reviewer/README.md'), 'utf8').split('\n')[0], MARKER_LINE)
})
test('CLI --paths --ensure creates the folder and prints the paths', () => {
  const root = mk({ 'README.md': 'x' })
  const r = spawnSync('node', [SCRIPT, '--paths', '--ensure', '--root', root], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).records_dir, path.join(root, '.agentic-reviewer'))
  assert.ok(fs.existsSync(path.join(root, '.agentic-reviewer/README.md')))
})
test('ensureRecordsDir on a legacy folder only creates it, no marker', () => {
  const root = mk({ 'openspec/reviews/history.jsonl': '' })
  const p = resolvePaths(root); ensureRecordsDir(p)
  assert.equal(fs.existsSync(path.join(p.records_dir, 'README.md')), false)
})
test('RECORD_FILES names every record file', () => {
  for (const f of ['history.jsonl', 'runs.jsonl', 'launches.jsonl', 'questions.jsonl', 'labels.jsonl', 'rule-candidates.jsonl', 'harness-changes.jsonl', 'retros.jsonl']) assert.ok(RECORD_FILES.includes(f), f)
})
test('CLI --paths prints the JSON', () => {
  const root = mk({ 'openspec/config.yaml': 'rules:\n' })
  const r = spawnSync('node', [SCRIPT, '--paths', '--root', root], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const j = JSON.parse(r.stdout); assert.equal(j.rules_kind, 'openspec'); assert.equal(j.rules_exists, true); assert.equal(j.git_root, root)
})

test('every rule gets a stable id: its area plus six hex digits of its text, aligned with the area list', () => {
  const { ruleId } = require('../scripts/read-rules.cjs')
  const root = mk({ 'openspec/config.yaml': 'rules:\n  tasks:\n    - "State a verification target that can fail"\n    - Order tasks by dependency\n  design:\n    - D1\n' })
  const r = readRules(root)
  assert.equal(r.ids.tasks.length, 2); assert.equal(r.ids.design.length, 1); assert.deepEqual(r.ids.proposal, [])
  for (const id of [...r.ids.tasks, ...r.ids.design]) assert.match(id, /^(proposal|specs|design|tasks)-[0-9a-f]{6}$/)
  assert.equal(r.ids.tasks[0], ruleId('tasks', 'State a verification target that can fail'))
  // spacing and case do not make a new rule; a reworded rule is a new rule
  assert.equal(ruleId('tasks', '  state a  verification target that can FAIL '), r.ids.tasks[0])
  assert.notEqual(ruleId('tasks', 'State a verification target that may fail'), r.ids.tasks[0])
  assert.notEqual(ruleId('design', 'State a verification target that can fail'), r.ids.tasks[0])
})

test('no rules file: ids are empty lists', () => {
  const r = readRules(mk({}))
  assert.deepEqual(r.ids, { proposal: [], specs: [], design: [], tasks: [] })
})

test('appendRecord appends to a record file and creates the folder with its marker', () => {
  const root = mk({ 'README.md': 'x' })
  appendRecord(resolvePaths(root), 'runs.jsonl', '{"a":1}\n'); appendRecord(resolvePaths(root), 'runs.jsonl', '{"a":2}\n')
  assert.equal(fs.readFileSync(path.join(root, '.agentic-reviewer/runs.jsonl'), 'utf8'), '{"a":1}\n{"a":2}\n')
})
test('appendRecord refuses a record file that is a symlink, and the target is untouched', () => {
  const root = mk({ 'README.md': 'x' }); const victim = path.join(mk({ 'v.txt': 'keep\n' }), 'v.txt')
  fs.mkdirSync(path.join(root, '.agentic-reviewer')); fs.symlinkSync(victim, path.join(root, '.agentic-reviewer/history.jsonl'))
  assert.throws(() => appendRecord(resolvePaths(root), 'history.jsonl', '{}\n'), /symlink|not a regular file/)
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep\n')
})
test('appendRecord refuses a symlinked record file in a legacy folder too', () => {
  const root = mk({ 'openspec/reviews/runs.jsonl': '' }); const victim = path.join(mk({ 'v.txt': 'keep\n' }), 'v.txt')
  fs.symlinkSync(victim, path.join(root, 'openspec/reviews/history.jsonl'))
  assert.throws(() => appendRecord(resolvePaths(root), 'history.jsonl', '{}\n'))
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep\n')
})
test('appendRecord only writes names from RECORD_FILES', () => {
  const root = mk({ 'README.md': 'x' })
  assert.throws(() => appendRecord(resolvePaths(root), '../escape.jsonl', '{}\n'), /not a record file/)
})

// --- a linked worktree writes to the main checkout's records
const { recordsRoot } = require('../scripts/read-rules.cjs')
const sh = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout }
// a repository with one commit (the given files, tracked) and a linked worktree on a new branch; real paths, as git prints them
function repoWithWorktree(tracked, opts = []) {
  const main = fs.realpathSync(mk(tracked)), wt = main + '-wt'
  dirs.push(wt)
  sh(main, 'init', '-q', ...opts)
  sh(main, 'add', '-A'); sh(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init')
  sh(main, 'worktree', 'add', '-q', '-b', 'feature', wt)
  return { main, wt }
}
const withoutEnv = (fn) => { const old = process.env.AGENTIC_REVIEWER_DIR; delete process.env.AGENTIC_REVIEWER_DIR; try { return fn() } finally { if (old !== undefined) process.env.AGENTIC_REVIEWER_DIR = old } }

test('linked worktree: records go to the main checkout, rules are still read from the worktree', () => withoutEnv(() => {
  const { main, wt } = repoWithWorktree({ 'openspec/config.yaml': 'rules:\n' })
  assert.equal(recordsRoot(main), main); assert.equal(recordsRoot(wt), main)
  const p = resolvePaths(wt)
  assert.equal(p.git_root, wt); assert.equal(p.rules_target, path.join(wt, 'openspec/config.yaml')); assert.equal(p.rules_exists, true)
  assert.equal(p.records_root, main); assert.equal(p.records_kind, 'agentic')
  assert.equal(p.records_dir, path.join(main, '.agentic-reviewer')); assert.equal(p.history_path, path.join(main, '.agentic-reviewer/history.jsonl'))
  assert.equal(resolvePaths(main).records_dir, p.records_dir)
}))
test('linked worktree: an untracked legacy folder in the main checkout is found, so history does not split', () => withoutEnv(() => {
  const { main, wt } = repoWithWorktree({ 'README.md': 'x' })
  fs.mkdirSync(path.join(main, '.claude/reviewer'), { recursive: true }); fs.writeFileSync(path.join(main, '.claude/reviewer/history.jsonl'), '{"a":1}\n')
  assert.equal(fs.existsSync(path.join(wt, '.claude')), false)        // the worktree cannot see it
  const p = resolvePaths(wt)
  assert.equal(p.records_kind, 'legacy'); assert.equal(p.records_dir, path.join(main, '.claude/reviewer'))
  assert.deepEqual({ kind: p.records_kind, dir: p.records_dir }, { kind: resolvePaths(main).records_kind, dir: resolvePaths(main).records_dir })
}))
test('linked worktree: the legacy folder name follows the main checkout, not the branch', () => withoutEnv(() => {
  const { main, wt } = repoWithWorktree({ 'README.md': 'x' })
  fs.mkdirSync(path.join(wt, 'openspec'))                             // only the branch has openspec/
  const p = resolvePaths(wt)
  assert.equal(p.rules_kind, 'openspec'); assert.equal(p.legacy_dir, path.join(main, '.claude/reviewer'))
}))
test('linked worktree: appendRecord and --ensure write in the main checkout and leave the worktree clean', () => withoutEnv(() => {
  const { main, wt } = repoWithWorktree({ 'README.md': 'x' })
  appendRecord(resolvePaths(wt), 'history.jsonl', '{"a":1}\n')
  assert.equal(fs.readFileSync(path.join(main, '.agentic-reviewer/history.jsonl'), 'utf8'), '{"a":1}\n')
  assert.equal(fs.readFileSync(path.join(main, '.agentic-reviewer/README.md'), 'utf8').split('\n')[0], MARKER_LINE)
  const env = { ...process.env }; delete env.AGENTIC_REVIEWER_DIR
  const r = spawnSync('node', [SCRIPT, '--paths', '--ensure'], { cwd: wt, encoding: 'utf8', env })
  assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).records_dir, path.join(main, '.agentic-reviewer'))
  assert.equal(fs.existsSync(path.join(wt, '.agentic-reviewer')), false)
  assert.equal(sh(wt, 'status', '--porcelain'), '')
}))
test('linked worktree: a relative AGENTIC_REVIEWER_DIR is resolved in the main checkout', () => {
  const { main, wt } = repoWithWorktree({ 'README.md': 'x' })
  const old = process.env.AGENTIC_REVIEWER_DIR
  try {
    process.env.AGENTIC_REVIEWER_DIR = 'records/here'
    const p = resolvePaths(wt); assert.equal(p.records_kind, 'custom'); assert.equal(p.records_dir, path.join(main, 'records/here'))
  } finally { if (old === undefined) delete process.env.AGENTIC_REVIEWER_DIR; else process.env.AGENTIC_REVIEWER_DIR = old }
})
test('linked worktree: a symlinked records folder in the main checkout is still refused', () => withoutEnv(() => {
  const { main, wt } = repoWithWorktree({ 'README.md': 'x' })
  const outside = fs.realpathSync(mk({ 'history.jsonl': '' }))
  fs.symlinkSync(outside, path.join(main, '.agentic-reviewer'))
  assert.throws(() => ensureRecordsDir(resolvePaths(wt)), /symlink/)
}))
test('recordsRoot leaves every other layout alone: a folder inside a repository, a nested repository, a bare repository\'s worktree, no repository', () => withoutEnv(() => {
  const { main, wt } = repoWithWorktree({ 'sub/README.md': 'x' })
  assert.equal(recordsRoot(path.join(wt, 'sub')), path.join(wt, 'sub'))   // not the top of the worktree: unchanged
  const nested = path.join(wt, 'nested'); fs.mkdirSync(nested); sh(nested, 'init', '-q')
  assert.equal(recordsRoot(nested), nested)                               // its own repository
  const bare = fs.realpathSync(mk({})), bwt = bare + '-wt'; dirs.push(bwt)
  sh(bare, 'init', '-q', '--bare')
  sh(bare, '-c', 'user.email=t@t', '-c', 'user.name=t', 'worktree', 'add', '-q', '--orphan', '-b', 'b', bwt)
  assert.equal(recordsRoot(bwt), bwt)                                     // no main checkout to hold records
  const plain = mk({ 'README.md': 'x' }); assert.equal(recordsRoot(plain), plain)   // no repository at all
}))
