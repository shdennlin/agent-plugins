#!/usr/bin/env node
'use strict'
// Move a project's review records out of the legacy folder into the records folder (read-rules.cjs#recordsTarget). Run by `/reviewer:init --migrate-records`,
// never as a side effect of a review: some legacy files are tracked by git, so moving them leaves changes to commit,
// possibly in two repositories (the legacy folder may sit in a nested repository).
//
//   node migrate-records.cjs [--root <abs>] [--dry-run]
//
// Prints one JSON line: { from, to, dry_run, moved, skipped, conflicts, tracked, repo, to_repo }.
//   moved      record files (and the runs/ scratch folder) moved, or that would move under --dry-run
//   skipped    legacy entries that are symlinks or not regular files: never followed, never moved
//   conflicts  names present in both folders. Any conflict stops the whole migration before anything moves (exit 3)
//   tracked    moved files git tracked in the legacy folder's repository (`repo`); `to_repo` holds the new folder
// A migration stopped halfway resumes: what is still in the legacy folder moves. An emptied legacy folder is removed.
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const { resolvePaths, recordsTarget, ensureRecordsDir, RECORD_FILES } = require('./read-rules.cjs')

const lstat = (p) => { try { return fs.lstatSync(p) } catch { return null } }
// git runs with fsmonitor and hooks off: the legacy folder may sit in a nested repository whose config we did not write
const GIT = (dir, ...args) => ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', dir, ...args]
const top = (dir) => { try { return execFileSync('git', GIT(dir, 'rev-parse', '--show-toplevel'), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null } }
const trackedIn = (dir, names) => {
  if (!names.length) return []
  try {
    const out = execFileSync('git', GIT(dir, 'ls-files', '--', ...names), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const listed = new Set(out.split('\n').filter(Boolean).map((p) => p.split('/')[0]))
    return names.filter((n) => listed.has(n))
  } catch { return [] }
}

function migrate(root, dryRun) {
  const paths = resolvePaths(root)
  const from = paths.legacy_dir
  const to = recordsTarget(root)
  const out = { from, to, dry_run: dryRun, moved: [], skipped: [], conflicts: [], tracked: [], repo: null, to_repo: top(root) }
  const fst = lstat(from)
  if (!fst) return { out, code: 0 }
  // the legacy folder must be a real directory inside the repository: never move files in from, or remove, a folder elsewhere
  let p = from
  while (p !== root && p.startsWith(root + path.sep)) { if (lstat(p) && lstat(p).isSymbolicLink()) throw new Error(`${p} is a symlink; refusing to migrate through it`); p = path.dirname(p) }
  if (!fst.isDirectory()) return { out, code: 0 }
  const realRoot = fs.realpathSync(root)
  if (!fs.realpathSync(from).startsWith(realRoot + path.sep)) throw new Error(`${from} resolves outside the repository`)
  out.repo = top(from)
  const names = [...RECORD_FILES, 'runs'].sort()
  const movable = []
  for (const n of names) {
    const st = lstat(path.join(from, n))
    if (!st) continue
    const ok = n === 'runs' ? st.isDirectory() : st.isFile()
    if (!ok || st.isSymbolicLink()) { out.skipped.push(n); continue }
    if (lstat(path.join(to, n))) { out.conflicts.push(n); continue }
    movable.push(n)
  }
  if (out.conflicts.length) return { out, code: 3 }
  out.tracked = trackedIn(from, movable.filter((n) => n !== 'runs'))
  out.moved = movable
  if (dryRun || !movable.length) return { out, code: 0 }
  ensureRecordsDir({ ...paths, records_dir: to, records_kind: process.env.AGENTIC_REVIEWER_DIR ? 'custom' : 'agentic' })
  for (const n of movable) fs.renameSync(path.join(from, n), path.join(to, n))
  if (fs.readdirSync(from).length === 0) fs.rmdirSync(from)
  return { out, code: 0 }
}

if (require.main === module) {
  const argv = process.argv.slice(2)
  let root = null, dryRun = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') root = argv[++i]
    else if (argv[i] === '--dry-run') dryRun = true
    else { process.stderr.write(`migrate-records: unknown argument: ${argv[i]}\n`); process.exit(1) }
  }
  try {
    const { out, code } = migrate(root || top(process.cwd()) || process.cwd(), dryRun)
    process.stdout.write(JSON.stringify(out) + '\n')
    process.exit(code)
  } catch (e) { process.stderr.write(`migrate-records: ${e.message}\n`); process.exit(2) }
}

module.exports = { migrate }
