#!/usr/bin/env node
'use strict'
// Resolve the project's harvested review rules the same way `reviewer:init` writes them:
//   <git-root>/openspec/config.yaml  -> its top-level `rules:` section   (Spectra / OpenSpec repos)
//   <git-root>/.claude/reviewer/rules.yaml -> its top level              (portable fallback)
// and print ONE JSON object: { source, proposal: [], specs: [], design: [], tasks: [], ids: { <area>: [] } }.
// `ids` is aligned with each area's list: `<area>-<6 hex of sha1(lowercased, space-collapsed text)>`, so a rule keeps its id
// while its text stays the same and a reworded rule is a new rule. Reviewers report a violated rule by this id.
//
//   node read-rules.cjs [--root <abs>]            rules
//   node read-rules.cjs --paths [--root <abs>]    { git_root, rules_kind, rules_target, rules_exists, records_dir,
//                                                   records_kind, records_root, legacy_dir, history_path }
//   node read-rules.cjs --paths --ensure ...       the same, after creating the records folder (setup scripts)
//
// Missing files are not errors (exit 0, empty arrays, source null). Exit 2 only when a file
// exists but cannot be read. Accepts only the YAML subset init writes: artifact keys holding
// block sequences of quoted or plain scalars; anything else is skipped with a stderr warning.
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const crypto = require('crypto')

const AREAS = ['proposal', 'specs', 'design', 'tasks']
const CONFIG = 'openspec/config.yaml'
const FALLBACK = '.claude/reviewer/rules.yaml'

const emptyRules = () => Object.fromEntries(AREAS.map(a => [a, []]))
const ruleId = (area, text) => `${area}-${crypto.createHash('sha1').update(String(text).trim().replace(/\s+/g, ' ').toLowerCase()).digest('hex').slice(0, 6)}`
const idsOf = (rules) => Object.fromEntries(AREAS.map(a => [a, (rules[a] || []).map(t => ruleId(a, t))]))

// Strip surrounding quotes (double: unescape \" and \\; single: '' -> '); plain: cut at " #".
function unquote(raw) {
  const s = raw.trim()
  // quoted scalar, optionally followed by a trailing comment
  const dq = s.match(/^"((?:[^"\\]|\\.)*)"\s*(#.*)?$/)
  if (dq) return dq[1].replace(/\\(["\\])/g, '$1')
  const sq = s.match(/^'((?:[^']|'')*)'\s*(#.*)?$/)
  if (sq) return sq[1].replace(/''/g, "'")
  const hash = s.search(/\s#/)
  return (hash === -1 ? s : s.slice(0, hash)).trim()
}

// Line-based parser for the init-written shape. nested=true: keys live under a top-level
// `rules:` block (keys at 2 spaces, items at 4); nested=false: keys at column 0, items at 2.
function parseRulesYaml(text, { nested }) {
  const out = emptyRules()
  const warnings = []
  const keyIndent = nested ? 2 : 0
  const itemIndent = nested ? 4 : 2
  let inRules = !nested
  let area = null        // current artifact key, or null
  let skipping = false   // under an unknown artifact key: its items are ignored silently
  const lines = String(text).split(/\r?\n/)
  lines.forEach((line, i) => {
    const n = i + 1
    if (!line.trim() || /^\s*#/.test(line)) return
    const indent = line.match(/^ */)[0].length
    const body = line.trim()
    if (nested && indent === 0) {
      // a column-0 key: enters `rules:` or ends it
      inRules = /^rules:\s*(#.*)?$/.test(body)
      area = null; skipping = false
      return
    }
    if (!inRules) return
    const keyM = body.match(/^([A-Za-z_][\w-]*):\s*(#.*)?$/)
    if (indent === keyIndent && keyM) {
      area = AREAS.includes(keyM[1]) ? keyM[1] : null   // unknown artifact key: ignored
      skipping = area === null
      return
    }
    const itemM = body.match(/^-\s+(.*)$/)
    if (indent === itemIndent && itemM && skipping) return
    if (indent === itemIndent && itemM && area) {
      const raw = itemM[1].trim()
      if (/^[\[{]/.test(raw)) { warnings.push(`line ${n}: unsupported flow syntax skipped: ${raw}`); return }
      const v = unquote(raw)
      if (v) out[area].push(v)
      return
    }
    if (area || indent >= keyIndent) warnings.push(`line ${n}: unrecognised line skipped: ${body}`)
  })
  return { ...out, warnings }
}

function gitRoot() {
  try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() }
  catch { return process.cwd() }
}

function readRules(root = gitRoot()) {
  const result = { source: null, ...emptyRules(), ids: emptyRules() }
  const paths = resolvePaths(root)                       // the one precedence rule
  if (!paths.rules_exists) return result
  const nested = paths.rules_kind === 'openspec'
  result.source = nested ? CONFIG : FALLBACK
  let text
  try { text = fs.readFileSync(paths.rules_target, 'utf8') }
  catch (e) { const err = new Error(`read-rules: cannot read ${result.source}: ${e.message}`); err.exitCode = 2; throw err }
  const parsed = parseRulesYaml(text, { nested })
  for (const w of parsed.warnings) process.stderr.write(`read-rules: ${result.source} ${w}\n`)
  for (const a of AREAS) result[a] = parsed[a]
  result.ids = idsOf(result)
  return result
}

// Where this project's rules target and its review records live. The ONE place that knows both precedence rules:
//   rules:   openspec/config.yaml when the openspec/ directory exists, else the portable .claude/reviewer/rules.yaml.
//   records: $AGENTIC_REVIEWER_DIR (absolute, or relative to the git root)            -> records_kind 'custom'
//            <git-root>/.agentic-reviewer/ when it holds a record file                -> 'agentic'
//            the legacy folder (openspec/reviews/ or .claude/reviewer/) when it does  -> 'legacy' (until
//              /reviewer:init --migrate-records moves them, so history never splits across two folders)
//            otherwise <git-root>/.agentic-reviewer/ (a new project)                   -> 'agentic'
// Records stay at the git root even when openspec/ is a nested repository; rules stay with their reader.
// In a linked worktree (`git worktree add`) the records belong to the main checkout (recordsRoot below); the rules
// are still read from the worktree, where the branch under review keeps its own copy.
const RECORDS_DIR = '.agentic-reviewer'
const LEGACY_OPENSPEC = 'openspec/reviews'
const LEGACY_PORTABLE = '.claude/reviewer'
const RECORD_FILES = ['history.jsonl', 'runs.jsonl', 'launches.jsonl', 'questions.jsonl', 'labels.jsonl', 'rule-candidates.jsonl', 'harness-changes.jsonl', 'retros.jsonl']
const MARKER_LINE = '<!-- agentic-reviewer records -->'
const MARKER_BODY = `${MARKER_LINE}
# .agentic-reviewer

Records written by the reviewer plugin: what each review found, the questions it asked and how they were answered,
and each retro's suggestions. \`/reviewer:retro\` reads them. Commit this folder; \`runs/\` is scratch and ignores itself.
`
const holdsRecords = (dir) => RECORD_FILES.some((f) => fs.existsSync(path.join(dir, f)))
// a folder whose entries are all ours (record files, the runs/ scratch folder, the README) is a records folder
const onlyOurs = (dir) => fs.readdirSync(dir).every((e) => RECORD_FILES.includes(e) || e === 'runs' || e === 'README.md')

// The checkout that owns the records. For the top of a linked worktree that is the main checkout: a worktree is
// removed when its branch lands and untracked records in it go with it, and a legacy folder that was never committed
// cannot be seen from it, so the worktree would start a second history. Everything else is its own records root: a
// main checkout, a submodule, a folder inside a repository, a folder that is no repository, a worktree of a bare one.
const real = (p) => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
function recordsRoot(root) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    const [gitDir, commonDir, top] = git('rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel').trim().split('\n')
    if (!gitDir || !commonDir || !top || real(gitDir) === real(commonDir) || real(top) !== real(root)) return root
    // the first entry of the list is always the main worktree; a bare repository has no checkout to hold records
    const first = git('worktree', 'list', '--porcelain').split('\n\n')[0].split('\n')
    const main = (first.find((l) => l.startsWith('worktree ')) || '').slice('worktree '.length)
    if (!main || first.includes('bare') || real(main) === real(root) || !fs.statSync(main).isDirectory()) return root
    return main
  } catch { return root }
}

// Where records go once migrated: $AGENTIC_REVIEWER_DIR, else <records-root>/.agentic-reviewer.
const recordsTarget = (root) => { const base = recordsRoot(root); return process.env.AGENTIC_REVIEWER_DIR ? path.resolve(base, process.env.AGENTIC_REVIEWER_DIR) : path.join(base, RECORDS_DIR) }

function resolvePaths(root = gitRoot()) {
  const openspec = fs.existsSync(path.join(root, 'openspec'))
  const target = path.join(root, openspec ? CONFIG : FALLBACK)
  const base = recordsRoot(root)
  const agentic = path.join(base, RECORDS_DIR)
  const legacy = path.join(base, (base === root ? openspec : fs.existsSync(path.join(base, 'openspec'))) ? LEGACY_OPENSPEC : LEGACY_PORTABLE)
  const env = process.env.AGENTIC_REVIEWER_DIR
  let kind, dir
  if (env) { kind = 'custom'; dir = recordsTarget(root) }
  else if (holdsRecords(agentic)) { kind = 'agentic'; dir = agentic }
  else if (holdsRecords(legacy)) { kind = 'legacy'; dir = legacy }
  else { kind = 'agentic'; dir = agentic }
  return {
    git_root: root,
    rules_kind: openspec ? 'openspec' : 'portable',
    rules_target: target,
    rules_exists: fs.existsSync(target),
    records_dir: dir,
    records_kind: kind,
    records_root: base,
    legacy_dir: legacy,
    history_path: path.join(dir, 'history.jsonl'),
  }
}

// Create the records folder before a write. A legacy folder is only created. A new folder gets the marker README.
// An existing folder that holds a record file is ours: a missing marker is added back, but a README that is there is
// never overwritten. Any other non-empty folder without the marker belongs to something else: nothing is written.
// Unless AGENTIC_REVIEWER_DIR names the folder, it must be a real directory inside the records root (no symlink), and
// README.md is never followed through a symlink.
const lstat = (p) => { try { return fs.lstatSync(p) } catch { return null } }
function ensureRecordsDir(paths) {
  const dir = paths.records_dir
  if (paths.records_kind === 'legacy') { fs.mkdirSync(dir, { recursive: true }); return }
  const st = lstat(dir)
  if (st && paths.records_kind !== 'custom') {
    if (st.isSymbolicLink()) throw new Error(`${dir} is a symlink; refusing to write records through it`)
    const real = fs.realpathSync(dir), top = fs.realpathSync(paths.records_root || paths.git_root)
    if (!real.startsWith(top + path.sep)) throw new Error(`${dir} resolves outside the repository (${real})`)
  }
  if (st && !st.isDirectory() && !st.isSymbolicLink()) throw new Error(`${dir} exists and is not a directory`)
  const readme = path.join(dir, 'README.md')
  const rst = st ? lstat(readme) : null
  if (rst) {
    if (rst.isSymbolicLink()) throw new Error(`${readme} is a symlink; refusing to follow it`)
    if (fs.readFileSync(readme, 'utf8').split('\n')[0] === MARKER_LINE || holdsRecords(dir)) return
    throw new Error(`${dir} exists and is not an agentic-reviewer folder (no README marker); set AGENTIC_REVIEWER_DIR or empty it`)
  }
  if (st && !onlyOurs(dir) && !holdsRecords(dir)) throw new Error(`${dir} exists and is not an agentic-reviewer folder (no README marker); set AGENTIC_REVIEWER_DIR or empty it`)
  fs.mkdirSync(dir, { recursive: true })
  try { fs.writeFileSync(readme, MARKER_BODY, { flag: 'wx' }) } catch (e) { if (e.code !== 'EEXIST') throw e }
}

// Append text to one record file, the only way records are written. The file is opened with O_NOFOLLOW and must be
// a regular file: a record file that is a symlink (say, committed into a repository) is never written through.
function appendRecord(paths, name, text) {
  if (!RECORD_FILES.includes(name)) throw new Error(`${name} is not a record file`)
  ensureRecordsDir(paths)
  const file = path.join(paths.records_dir, name)
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants
  let fd
  try { fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o644) }
  catch (e) { if (e.code === 'ELOOP' || e.code === 'EMLINK') throw new Error(`${file} is a symlink; refusing to write records through it`); throw e }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${file} is not a regular file`)
    fs.writeSync(fd, text)
  } finally { fs.closeSync(fd) }
}

module.exports = { readRules, parseRulesYaml, resolvePaths, recordsRoot, recordsTarget, ensureRecordsDir, appendRecord, RECORD_FILES, MARKER_LINE, AREAS, ruleId }

if (require.main === module) {
  const argv = process.argv.slice(2)
  let root, paths = false, ensure = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') root = argv[++i]
    else if (argv[i] === '--paths') paths = true
    else if (argv[i] === '--ensure') ensure = true
    else if (argv[i] === '--quiet') { /* reserved */ }
    else { process.stderr.write(`read-rules: unknown argument: ${argv[i]}\n`); process.exit(1) }
  }
  try {
    let out
    if (paths) { out = resolvePaths(root || gitRoot()); if (ensure) ensureRecordsDir(out) }
    else out = readRules(root || gitRoot())
    process.stdout.write(JSON.stringify(out) + '\n')
  } catch (e) {
    process.stderr.write(`${e.message}\n`)
    process.exit(e.exitCode || 2)
  }
}
