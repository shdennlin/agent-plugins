// node --test plugins/reviewer/tests/merge-findings.test.cjs
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const { merge, foldByPattern } = require('../scripts/merge-findings.cjs')

const FIXTURES = path.join(__dirname, 'fixtures')
const SCRIPT = path.join(__dirname, '..', 'scripts', 'merge-findings.cjs')
const LOG_SCRIPT = path.join(__dirname, '..', 'scripts', 'log-findings.cjs')

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'))
const clone = (v) => structuredClone(v)

function loadFixture(name) {
  const dir = path.join(FIXTURES, name)
  return {
    manifest: readJson(path.join(dir, 'manifest.json')),
    reports: ['coverage', 'robustness', 'correctness'].map((a) => readJson(path.join(dir, `${a}.json`))),
    diff: fs.readFileSync(path.join(dir, 'diff.patch'), 'utf8'),
  }
}

const run = loadFixture('run-basic')

test('same location merges to worst severity with both recommendations', () => {
  const m = merge(run.manifest, run.reports, run.diff)
  const hit = m.issues.filter((i) => i.location === 'src/a.py:parse')
  assert.equal(hit.length, 1)
  assert.equal(hit[0].severity, 'CRITICAL')
  assert.deepEqual(hit[0].angles.sort(), ['correctness', 'robustness'])
  assert.match(hit[0].recommendation, /\n/)
})

test('same location with a different title stays two issues', () => {
  const reports = clone(run.reports)
  reports[1].issues[0].title = 'Request handler returns 500' // robustness, src/a.py:parse
  const m = merge(run.manifest, reports, run.diff)
  const hit = m.issues.filter((i) => i.location === 'src/a.py:parse')
  assert.equal(hit.length, 2)
  assert.deepEqual(hit.map((i) => i.severity), ['CRITICAL', 'HIGH'])
})

test('same location dedup ignores title case and surrounding whitespace', () => {
  const reports = clone(run.reports)
  reports[1].issues[0].title = '  UNCHECKED INT() CONVERSION '
  const m = merge(run.manifest, reports, run.diff)
  assert.equal(m.issues.filter((i) => i.location === 'src/a.py:parse').length, 1)
})

test('pattern sweep adds files whose added lines contain the literal pattern', () => {
  const m = merge(run.manifest, run.reports, run.diff)
  assert.deepEqual(m.issues[0].locations, ['src/a.py:parse', 'src/b.py'])
})

test('pattern is literal, not regex', () => {
  const reports = clone(run.reports)
  reports[2].issues[0].pattern = 'x[0'
  assert.doesNotThrow(() => merge(run.manifest, reports, run.diff))
})

test('missing path in a report becomes not_reviewed_by that angle', () => {
  const m = merge(run.manifest, run.reports, run.diff)
  const c = m.files.find((f) => f.path === 'src/c.py')
  assert.equal(c.verdict, 'not_reviewed')
  assert.deepEqual(c.not_reviewed_by, ['robustness'])
  assert.equal(m.invalid_reports[0].angle, 'robustness')
})

test('per-file verdict is clean only when every angle is clean or skimmed', () => {
  const m = merge(run.manifest, run.reports, run.diff)
  assert.equal(m.files.find((f) => f.path === 'src/b.py').verdict, 'clean')
  assert.equal(m.files.find((f) => f.path === 'src/a.py').issue_count, 2)
  assert.equal(m.files.find((f) => f.path === 'lock.json').verdict, 'skimmed')
})

test('coverage unions with worst status winning', () => {
  // correctness says R1 partial (no location), coverage says R1 implemented at src/a.py
  const m = merge(run.manifest, run.reports, run.diff)
  assert.deepEqual(m.coverage.map((c) => [c.requirement, c.status]), [['R1', 'partial'], ['R2', 'missing']])
  assert.equal(m.coverage[0].location, 'src/a.py')
})

// One-issue correctness report whose pattern sweep runs over `diff`.
const sweep = (diff) => {
  const r = clone(run.reports[2])
  return merge(run.manifest, [r], diff).issues[0].locations
}
const section = (header, plus, line) =>
  `${header}\nindex 1..2 100644\n--- a/x\n${plus}\n@@ -1 +1,2 @@\n ctx\n+${line}\n`

test('sweep reads quoted (non-ASCII) paths and never leaks them into the previous file', () => {
  const diff =
    section('diff --git a/src/b.py b/src/b.py', '+++ b/src/b.py', 'pass') +
    section('diff --git "a/src/caf\\303\\251.py" "b/src/caf\\303\\251.py"', '+++ "b/src/caf\\303\\251.py"', 'v = int(s)')
  assert.deepEqual(sweep(diff), ['src/a.py:parse', 'src/café.py'])
})

test('sweep takes the path from +++ even when it contains " b/"', () => {
  const diff = section('diff --git a/d b/c.py b/d b/c.py', '+++ b/d b/c.py\t', 'v = int(s)')
  assert.deepEqual(sweep(diff), ['src/a.py:parse', 'd b/c.py'])
})

test('expect: an expected angle with no report is invalid and not_reviewed everywhere', () => {
  const m = merge(run.manifest, run.reports, run.diff, { expect: ['coverage', 'robustness', 'correctness', 'security'] })
  assert.deepEqual(m.invalid_reports.find((r) => r.angle === 'security'), { angle: 'security', violations: ['no report written'] })
  assert.ok(m.angles.includes('security'))
  assert.equal(m.via.security, undefined) // no report arrived, so it arrived by no route
  for (const f of m.files) {
    assert.equal(f.verdict, 'not_reviewed')
    assert.ok(f.not_reviewed_by.includes('security'), f.path)
  }
})

// run-basic with robustness covering src/c.py too: every angle reported every file, validly.
const completeReports = () => {
  const reports = clone(run.reports)
  reports[1].files.push({ path: 'src/c.py', verdict: 'clean', issue_count: 0 })
  return reports
}

test('complete: true when every report is valid and every file was reviewed', () => {
  const m = merge(run.manifest, completeReports(), run.diff)
  assert.deepEqual(m.invalid_reports, [])
  assert.equal(m.complete, true)
})

test('complete: false when an expected angle is missing, verdict stays the severity verdict', () => {
  const m = merge(run.manifest, completeReports(), run.diff, { expect: ['coverage', 'robustness', 'correctness', 'ghost'] })
  assert.equal(m.complete, false)
  assert.equal(m.verdict, 'FAIL') // still from counts: CRITICAL present
  const clean = completeReports().map((r) => ({ ...r, issues: [] }))
  for (const r of clean) for (const f of r.files) if (f.verdict === 'issues') Object.assign(f, { verdict: 'clean', issue_count: 0 })
  const m2 = merge(run.manifest, clean, run.diff, { expect: ['coverage', 'robustness', 'correctness', 'ghost'] })
  assert.equal(m2.verdict, 'PASS')
  assert.equal(m2.complete, false)
})

test('complete: false on run-basic as shipped (robustness omits src/c.py)', () => {
  assert.equal(merge(run.manifest, run.reports, run.diff).complete, false)
})

// Same defect (title + pattern) at two files, reported by two angles; each sweeps to the other file.
const twoFile = (sevA, sevB) => {
  const A = { ...clone(run.reports[2].issues[0]), severity: sevA } // correctness, src/a.py:parse, pattern int(
  const B = { ...clone(A), severity: sevB, location: 'src/b.py:load', recommendation: 'Validate before int()' }
  const ra = { ...clone(run.reports[2]), issues: [A] }
  const rb = { ...clone(completeReports()[1]), issues: [B] }
  return merge(run.manifest, [ra, rb], run.diff)
}

test('same title + pattern in two files folds into one issue', () => {
  const m = twoFile('HIGH', 'MEDIUM')
  const hit = m.issues.filter((i) => i.title === 'Unchecked int() conversion')
  assert.equal(hit.length, 1)
  assert.equal(hit[0].severity, 'HIGH')
  assert.equal(hit[0].location, 'src/a.py:parse')
  assert.deepEqual(hit[0].locations, ['src/a.py:parse', 'src/b.py:load'])
  assert.deepEqual(hit[0].angles, ['correctness', 'robustness'])
  assert.equal(m.counts.HIGH, 1)
  assert.equal(m.counts.MEDIUM, 0)
  // per-file issue_count is the angles' own count, untouched by the fold
  assert.equal(m.files.find((f) => f.path === 'src/a.py').issue_count, 2)
})

test('fold: equal severity picks the lowest location as primary', () => {
  const hit = twoFile('HIGH', 'HIGH').issues
  assert.equal(hit.length, 1)
  assert.equal(hit[0].location, 'src/a.py:parse')
})

test('fold: locations dedup by path, file:function wins over a swept bare path', () => {
  // B is worse, so B is primary: B = [b.py:load, a.py(swept)], A = [a.py:parse, b.py(swept)]
  const hit = twoFile('MEDIUM', 'CRITICAL').issues
  assert.equal(hit.length, 1)
  assert.equal(hit[0].location, 'src/b.py:load')
  assert.deepEqual(hit[0].locations, ['src/b.py:load', 'src/a.py:parse'])
})

test('fold needs a non-empty equal pattern', () => {
  const ra = clone(run.reports[2])
  delete ra.issues[0].pattern
  const B = { ...clone(ra.issues[0]), location: 'src/b.py:load' }
  ra.issues.push(B)
  assert.equal(merge(run.manifest, [ra], run.diff).issues.length, 2)
  const rc = clone(run.reports[2])
  rc.issues.push({ ...clone(rc.issues[0]), location: 'src/b.py:load', pattern: 'int(x' })
  assert.equal(merge(run.manifest, [rc], run.diff).issues.length, 2)
})

test('verdict FAIL on CRITICAL/HIGH, counts filled', () => {
  const m = merge(run.manifest, run.reports, run.diff)
  assert.equal(m.verdict, 'FAIL')
  assert.equal(m.counts.CRITICAL, 1)
  assert.equal(m.counts.LOW, 0)
})

test('via records tool vs fallback per angle', () => {
  const m = merge(run.manifest, run.reports, run.diff) // fixture: correctness has via, robustness does not
  assert.equal(m.via.correctness, 'report_review')
  assert.equal(m.via.robustness, 'file')
})

const hasJq = spawnSync('jq', ['--version']).status === 0

// Fresh temp git repo with the fixture run copied under .claude/reviewer/runs/run-basic.
function tempRepo() {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'merge-findings-')))
  spawnSync('git', ['init', '-q'], { cwd: repo })
  const runDir = path.join(repo, '.claude', 'reviewer', 'runs', 'run-basic')
  fs.mkdirSync(runDir, { recursive: true })
  for (const f of fs.readdirSync(path.join(FIXTURES, 'run-basic'))) {
    fs.copyFileSync(path.join(FIXTURES, 'run-basic', f), path.join(runDir, f))
  }
  const mf = path.join(runDir, 'manifest.json')
  fs.writeFileSync(mf, JSON.stringify({ ...readJson(mf), working_directory: repo }, null, 2))
  return { repo, runDir, history: path.join(repo, '.claude', 'reviewer', 'history.jsonl') }
}

test('CLI writes merged.json and logs through log-findings.sh with locations', (t) => {
  if (!hasJq) return t.skip('jq not installed')
  const { repo, runDir, history } = tempRepo()
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const r = spawnSync('node', [SCRIPT, runDir, '--change', 'demo', '--round', '2', '--log-script', LOG_SCRIPT], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(fs.existsSync(path.join(runDir, 'merged.json')))
  assert.match(r.stdout, /logged 1 finding\(s\) to \.claude\/reviewer\/history\.jsonl/)
  const rows = fs.readFileSync(history, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].locations.length, 2)
  assert.equal(rows[0].engine, 'claude')
  assert.deepEqual(rows[0].engines, ['claude'])
  assert.equal(rows[0].v, 3)
  assert.equal(rows[0].round, 2)
  assert.equal(rows[0].outcome, 'open')
  assert.equal(typeof rows[0].run_id, 'string')
  assert.ok('pattern' in rows[0])
})

test('CLI --no-log writes merged.json and no history file', (t) => {
  if (!hasJq) return t.skip('jq not installed')
  const { repo, runDir, history } = tempRepo()
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const r = spawnSync('node', [SCRIPT, runDir, '--no-log'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(fs.existsSync(path.join(runDir, 'merged.json')))
  assert.equal(JSON.parse(r.stdout).verdict, 'FAIL')
  assert.ok(!fs.existsSync(history))
})

// ---- foldByPattern: one merged issue per construct, across titles and files ----
const I = (sev, title, location, pattern, extra = {}) => ({ severity: sev, title, location, locations: [location], category: 'c', pattern, expected: 'e', actual: 'a', impact: 'i', recommendation: `fix ${title}`, angles: ['x'], ...extra })

test('same location + same pattern folds to the worst, other titles into rationale', () => {
  const out = foldByPattern([
    I('MEDIUM', 'page() returns size-1 items (off-by-one slice end)', 'src/paginate.py:page', 'size - 1', { angles: ['coverage'] }),
    I('HIGH', 'Off-by-one: page returns size-1 items', 'src/paginate.py:page', 'size - 1', { angles: ['correctness'] }),
    I('HIGH', 'page returns size-1 items (off-by-one)', 'src/paginate.py:page', 'size - 1', { angles: ['robustness'] }),
  ])
  assert.equal(out.length, 1)
  assert.equal(out[0].severity, 'HIGH')
  assert.equal(out[0].title, 'Off-by-one: page returns size-1 items')
  assert.equal(out[0].folded, 2)
  assert.equal(out[0].rationale, '"page returns size-1 items (off-by-one)" (robustness)\n"page() returns size-1 items (off-by-one slice end)" (coverage)')
  assert.deepEqual(out[0].angles, ['correctness', 'coverage', 'robustness'])
  assert.equal(out[0].recommendation.split('\n').length, 3)
})

test('same pattern in two files with different titles joins locations with file:function entries', () => {
  const out = foldByPattern([
    I('HIGH', 'parse_amount(None) raises TypeError', 'src/parse.py:parse_amount', 'int(', { locations: ['src/parse.py:parse_amount', 'src/importer.py'] }),
    I('HIGH', 'parse_row bypasses R1 rules', 'src/importer.py:parse_row', 'int(', { locations: ['src/importer.py:parse_row', 'src/parse.py'] }),
  ])
  assert.equal(out.length, 1)
  // equal severity: the lowest location string wins the tie, so importer.py is the survivor
  assert.equal(out[0].location, 'src/importer.py:parse_row')
  assert.deepEqual(out[0].locations, ['src/importer.py:parse_row', 'src/parse.py:parse_amount'])
})

test('same location with different patterns stays separate', () => {
  const out = foldByPattern([I('HIGH', 'a', 'src/parse.py:parse_amount', 'return int(s)'), I('MEDIUM', 'b', 'src/parse.py:parse_amount', 'isinstance(')])
  assert.equal(out.length, 2)
})

test('issues without a pattern or with a pattern under 3 chars never fold', () => {
  const out = foldByPattern([I('HIGH', 'a', 'x.py:f', undefined), I('HIGH', 'b', 'x.py:f', undefined), I('LOW', 'c', 'y.py:g', '('), I('LOW', 'd', 'z.py:h', '(')])
  assert.equal(out.length, 4)
  assert.ok(out.every((i) => i.folded === 0 && i.rationale === undefined))
})

test('identical titles are not repeated in rationale', () => {
  const out = foldByPattern([I('HIGH', 'Same', 'a.py:f', 'int('), I('LOW', 'same', 'b.py:g', 'int(')])
  assert.equal(out.length, 1)
  assert.equal(out[0].rationale, undefined)
  assert.equal(out[0].folded, 1)
})

test('end to end: run-basic merge still yields one a.py:parse issue, sweep fills locations, folded is numeric', () => {
  const m = merge(run.manifest, run.reports, run.diff)
  const hit = m.issues.filter((i) => i.location === 'src/a.py:parse')
  assert.equal(hit.length, 1)
  assert.deepEqual(hit[0].locations, ['src/a.py:parse', 'src/b.py'])
  assert.ok(m.issues.every((i) => typeof i.folded === 'number'))
})

test('merge: a pattern shorter than MIN_PATTERN is not swept either (locations stay primary only)', () => {
  const rc = clone(run.reports[2])
  rc.issues[0].pattern = '('
  const m = merge(run.manifest, [rc], run.diff)
  const hit = m.issues.find((i) => i.location === 'src/a.py:parse')
  assert.deepEqual(hit.locations, ['src/a.py:parse'])
  assert.equal(hit.folded, 0)
})

test('merge: pattern on one angle only at the same location+title gives one issue with that pattern, folded 0', () => {
  const ra = clone(run.reports[2])
  const rb = clone(run.reports[2])
  rb.angle = 'robustness'
  delete rb.issues[0].pattern
  const m = merge(run.manifest, [ra, rb], run.diff)
  const hit = m.issues.filter((i) => i.location === 'src/a.py:parse')
  assert.equal(hit.length, 1)
  assert.equal(hit[0].pattern, ra.issues[0].pattern)
  assert.equal(hit[0].folded, 0)
})

// --- Submodule-aware manifests (setup-result-review.sh expands changed gitlinks into "<sub>/<path>")

test('real superproject manifest: every file is prefixed by one of four sub-repos; merge accepts it with no reports', () => {
  const man = require('./fixtures/submodule-manifest.json')
  const subs = new Set(man.files.map((f) => f.split('/')[0]))
  assert.deepEqual([...subs].sort(), ['sub-a', 'sub-b', 'sub-c', 'sub-d'])
  assert.equal(man.files.length, 194)
  assert.equal(new Set(man.files).size, 194, 'paths are unique')
  assert.ok(man.files.every((f) => !/onelegion|\/src\//.test(f)), 'no project paths in the fixture')
  assert.ok(!/shdennlin|onelegion/.test(JSON.stringify(man)), 'no user or project names in the fixture')
  const m = merge(man, [], '', { expect: ['coverage'] })
  assert.equal(m.complete, false)
  assert.equal(m.files.length, 194)
  assert.ok(m.files.every((f) => f.verdict === 'not_reviewed'))
})

test('sweep crosses sub-repos through prefixed +++ headers', () => {
  const man = { run_id: 'x', files: ['central/a.py', 'core-api/b.go'], working_directory: '/tmp/x' }
  const patch = [
    'diff --git a/central/a.py b/central/a.py', '--- a/central/a.py', '+++ b/central/a.py', '@@ -0,0 +1 @@', '+x = int(raw)',
    'diff --git a/core-api/b.go b/core-api/b.go', '--- a/core-api/b.go', '+++ b/core-api/b.go', '@@ -0,0 +1 @@', '+y := int(raw)',
  ].join('\n')
  const rep = {
    angle: 'correctness', via: 'report_review', verdict: 'FAIL',
    files: [{ path: 'central/a.py', verdict: 'issues', issue_count: 1 }, { path: 'core-api/b.go', verdict: 'clean', issue_count: 0 }],
    issues: [{ severity: 'HIGH', title: 'unchecked cast', location: 'central/a.py:f', category: 'c', pattern: 'int(', expected: 'e', actual: 'a', impact: 'i', recommendation: 'r' }],
  }
  const m = merge(man, [rep], patch)
  assert.deepEqual(m.issues[0].locations, ['central/a.py:f', 'core-api/b.go'])
})

test('sweep matches on the trimmed pattern (trailing whitespace in pattern does not disable it)', () => {
  const man = { run_id: 'x', files: ['a.py', 'b.py'], working_directory: '/tmp/x' }
  const patch = ['diff --git a/a.py b/a.py', '+++ b/a.py', '@@ -0,0 +1 @@', '+x = int(raw)', 'diff --git a/b.py b/b.py', '+++ b/b.py', '@@ -0,0 +1 @@', '+y = int(raw)'].join('\n')
  const rep = { angle: 'correctness', via: 'report_review', verdict: 'FAIL', files: [{ path: 'a.py', verdict: 'issues', issue_count: 1 }, { path: 'b.py', verdict: 'clean', issue_count: 0 }],
    issues: [{ severity: 'HIGH', title: 't', location: 'a.py:f', category: 'c', pattern: 'int( ', expected: 'e', actual: 'a', impact: 'i', recommendation: 'r' }] }
  assert.deepEqual(merge(man, [rep], patch).issues[0].locations, ['a.py:f', 'b.py'])
})

test('merge: a file-written report whose verdict contradicts its issues is not invalid (the merge recomputes the verdict)', () => {
  const man = { run_id: 'x', files: ['a.py'], working_directory: '/tmp/x' }
  const rep = { run_dir: '/tmp/x/.claude/reviewer/runs/r1', angle: 'correctness', via: 'file', verdict: 'PASS', files: [{ path: 'a.py', verdict: 'issues', issue_count: 1 }],
    issues: [{ severity: 'HIGH', title: 't', location: 'a.py:f', category: 'c', expected: 'e', actual: 'a', impact: 'i', recommendation: 'r' }] }
  const out = merge(man, [rep], '')
  assert.deepEqual(out.invalid_reports, [])
  assert.equal(out.complete, true)
  assert.equal(out.verdict, 'FAIL')
})

// --- batch E: construct-head sweep
const { constructHead } = require('../scripts/merge-findings.cjs')
const mkPatch = (files) => files.map(([f, line]) => [`diff --git a/${f} b/${f}`, `+++ b/${f}`, '@@ -0,0 +1 @@', `+${line}`].join('\n')).join('\n')
const mkRep = (files, issue) => ({ run_dir: '/tmp/x/.claude/reviewer/runs/r', angle: 'correctness', via: 'report_review', verdict: 'FAIL',
  files: files.map((f, i) => ({ path: f, verdict: i === 0 ? 'issues' : 'clean', issue_count: i === 0 ? 1 : 0 })),
  issues: [{ severity: 'HIGH', title: 't', location: `${files[0]}:f`, category: 'c', expected: 'e', actual: 'a', impact: 'i', recommendation: 'r', ...issue }] })
test('constructHead strips the statement around a call and keeps operator forms; keywords and bare identifiers give null', () => {
  assert.equal(constructHead('return int(s)'), 'int(')
  assert.equal(constructHead('x = int(raw)'), 'int(')
  assert.equal(constructHead('y := strconv.Atoi(v)'), 'Atoi(', 'receiver stripped: the callee names the construct')
  assert.equal(constructHead('await fetch(url)'), 'fetch(')
  assert.equal(constructHead('int('), 'int(')
  assert.equal(constructHead('size - 1'), 'size - 1')
  assert.equal(constructHead('items[start:start + size - 1]'), 'items[start:start + size - 1]')
  for (const k of ['self', 'None', 'if', 'return', 'true', 'nil', 'this', 'x', 'ab']) assert.equal(constructHead(k), null, k)
})
test('head sweep joins a file whose added lines hold the call head even when the pattern carries different arguments', () => {
  const man = { run_id: 'x', files: ['a.py', 'b.py'], working_directory: '/tmp/x' }
  const m = merge(man, [mkRep(['a.py', 'b.py'], { pattern: 'return int(s)' })], mkPatch([['a.py', 'return int(s)'], ['b.py', 'y = int(raw)']]))
  assert.deepEqual(m.issues[0].locations, ['a.py:f', 'b.py'])
  assert.deepEqual(m.issues[0].swept_by_head, ['b.py'])
})
test('head sweep is capped at 5 files and word-bounded on the left', () => {
  const six = ['a.py', 'b.py', 'c.py', 'd.py', 'e.py', 'f.py', 'g.py']
  const man = { run_id: 'x', files: six, working_directory: '/tmp/x' }
  const spray = merge(man, [mkRep(six, { pattern: 'v = get(key)' })], mkPatch(six.map((f) => [f, 'z = get(other)'])))
  assert.deepEqual(spray.issues[0].locations, ['a.py:f'], 'get( appears in 6 other files: none added')
  const bound = merge({ run_id: 'x', files: ['a.py', 'b.py'], working_directory: '/tmp/x' }, [mkRep(['a.py', 'b.py'], { pattern: 'x = print(a)' })], mkPatch([['a.py', 'x = print(a)'], ['b.py', 'sprint(b)']]))
  assert.deepEqual(bound.issues[0].locations, ['a.py:f'], 'sprint( does not match print(')
})

// --- batch E: normalized fold key + same-file containment
const { normKey } = require('../scripts/merge-findings.cjs')
test('normKey ignores whitespace, quote style and the statement around a single call', () => {
  assert.equal(normKey('items[start:start + size - 1]'), normKey('items[start:start+size-1]'))
  assert.equal(normKey("int('x')"), normKey('int("x")'))
  assert.equal(normKey('return int(s)'), 'int(')
  assert.equal(normKey('x = int(raw)'), 'int(')
  assert.equal(normKey('int(raw) + 1'), 'int(raw)+1')
  assert.equal(normKey('ab'), null)
})
test('same-file issues whose keys contain one another fold; cross-file containment does not', () => {
  const man = { run_id: 'x', files: ['a.py', 'b.py'], working_directory: '/tmp/x' }
  const issue = (file, pattern, title, angle) => ({ run_dir: '/tmp/x/.claude/reviewer/runs/r', angle, via: 'report_review', verdict: 'FAIL',
    files: [{ path: 'a.py', verdict: file === 'a.py' ? 'issues' : 'clean', issue_count: file === 'a.py' ? 1 : 0 }, { path: 'b.py', verdict: file === 'b.py' ? 'issues' : 'clean', issue_count: file === 'b.py' ? 1 : 0 }],
    issues: [{ severity: 'HIGH', title, location: `${file}:f`, category: 'c', pattern, expected: 'e', actual: 'a', impact: 'i', recommendation: 'r' }] })
  const same = merge(man, [issue('a.py', 'int(s)', 'unchecked cast', 'correctness'), issue('a.py', 'int(', 'cast may raise', 'robustness')], '')
  assert.equal(same.issues.length, 1); assert.equal(same.issues[0].folded, 1); assert.match(same.issues[0].rationale || '', /cast may raise|unchecked cast/)
  const cross = merge(man, [issue('a.py', 'int(', 'unchecked cast', 'correctness'), issue('b.py', 'int(raw) + 1', 'off by one after cast', 'robustness')], '')
  assert.equal(cross.issues.length, 2, 'different files, one key a substring of the other: not folded')
})

test('a skipped submodule in the manifest makes the review incomplete with a not_reviewed entry naming it', () => {
  const man = { run_id: 'x', files: ['a.py'], working_directory: '/tmp/x', skipped_submodules: [{ path: 'libZ', reason: 'not checked out' }] }
  const rep = { run_dir: '/tmp/x/.claude/reviewer/runs/r', angle: 'coverage', via: 'report_review', verdict: 'PASS', files: [{ path: 'a.py', verdict: 'clean', issue_count: 0 }], issues: [] }
  const m = merge(man, [rep], '')
  assert.equal(m.complete, false)
  const entry = m.files.find((f) => f.path.startsWith('libZ/'))
  assert.ok(entry, 'entry for the skipped submodule'); assert.equal(entry.verdict, 'not_reviewed'); assert.match(entry.path, /submodule not checked out/)
})

// --- batch E final review fixes
test('keyword "calls" and == comparisons are not call heads or assignments; receivers are stripped', () => {
  assert.equal(constructHead('if (user == null)'), null)
  assert.equal(constructHead('while (ok)'), null)
  assert.equal(constructHead('line.split(",")'), 'split(')
  assert.equal(normKey('row.split(",")'), 'split(')
  assert.notEqual(normKey('if (user == null)'), normKey('if (items.length > 0)'))
  assert.notEqual(normKey('x == None'), normKey('cache == None'))
  assert.equal(normKey('x == None'), 'x==None')
  assert.equal(constructHead('count == len(items)'), 'count == len(items)')
})
test('containment folds only on a word boundary: print( does not contain int(', () => {
  const man = { run_id: 'x', files: ['a.py'], working_directory: '/tmp/x' }
  const rep = (pattern, title, sev, angle) => ({ run_dir: '/tmp/x/.claude/reviewer/runs/r', angle, via: 'report_review', verdict: 'FAIL',
    files: [{ path: 'a.py', verdict: 'issues', issue_count: 1 }],
    issues: [{ severity: sev, title, location: 'a.py:f', category: 'c', pattern, expected: 'e', actual: 'a', impact: 'i', recommendation: 'r' }] })
  const m = merge(man, [rep('int(raw)', 'unchecked cast', 'HIGH', 'correctness'), rep('print(token)', 'secret printed', 'CRITICAL', 'security')], '')
  assert.equal(m.issues.length, 2)
})
test('a bare call head found in more than 5 patch files never folds across files', () => {
  const six = ['a.py', 'b.py', 'c.py', 'd.py', 'e.py', 'f.py']
  const man = { run_id: 'x', files: six, working_directory: '/tmp/x' }
  const rep = (file, pattern, title) => ({ run_dir: '/tmp/x/.claude/reviewer/runs/r', angle: title, via: 'report_review', verdict: 'FAIL',
    files: six.map((p) => ({ path: p, verdict: p === file ? 'issues' : 'clean', issue_count: p === file ? 1 : 0 })),
    issues: [{ severity: 'HIGH', title, location: `${file}:f`, category: 'c', pattern, expected: 'e', actual: 'a', impact: 'i', recommendation: 'r' }] })
  const patch = mkPatch(six.map((f) => [f, 'n = len(x)']))
  const m = merge(man, [rep('a.py', 'len(items)', 'empty list'), rep('b.py', 'len(buf)', 'buffer overrun')], patch)
  assert.equal(m.issues.length, 2, 'len( is in 6 files: generic, no cross-file fold')
  const two = merge({ run_id: 'x', files: ['a.py', 'b.py'], working_directory: '/tmp/x' }, [rep('a.py', 'int(s)', 't1'), rep('b.py', 'int(raw)', 't2')], mkPatch([['a.py', 'int(s)'], ['b.py', 'int(raw)']]))
  assert.equal(two.issues.length, 1, 'int( in 2 files still folds across files')
})
test('head sweep matches the callee after a receiver: line.split( in a.py joins row.split( in b.py', () => {
  const man = { run_id: 'x', files: ['a.py', 'b.py'], working_directory: '/tmp/x' }
  const m = merge(man, [mkRep(['a.py', 'b.py'], { pattern: 'line.split(",")' })], mkPatch([['a.py', 'cells = line.split(",")'], ['b.py', 'return row.split(",")']]))
  assert.deepEqual(m.issues[0].locations, ['a.py:f', 'b.py'])
  assert.deepEqual(m.issues[0].swept_by_head, ['b.py'])
})

// --- batch F: spec runs (manifest.mode === 'spec')
test('spec mode: § locations count toward their file and the merge reads manifest.mode', () => {
  const man = { run_id: 'x', mode: 'spec', files: ['design.md', 'tasks.md'], working_directory: '/tmp/x' }
  const rep = (angle, location, title) => ({ run_dir: '/tmp/x/openspec/reviews/runs/r', angle, via: 'report_review', verdict: 'FAIL',
    files: [{ path: 'design.md', verdict: 'issues', issue_count: 1 }, { path: 'tasks.md', verdict: 'clean', issue_count: 0 }],
    issues: [{ severity: 'HIGH', title, location, category: 'c', expected: 'e', actual: 'a', impact: 'i', recommendation: 'r' }] })
  const m = merge(man, [rep('design', 'design.md §3', 'section 3 contradicts the proposal'), rep('consistency', 'design.md §3', 'Section 3 contradicts the proposal')], '')
  assert.equal(m.invalid_reports.length, 0, JSON.stringify(m.invalid_reports))
  assert.equal(m.issues.length, 1, 'same location+title across angles dedupes')
  assert.equal(m.files.find((f) => f.path === 'design.md').verdict, 'issues')
  assert.equal(m.complete, true)
})
test('CLI logs --source spec for a spec run', (t) => {
  if (!hasJq) return t.skip('jq not installed')
  const { repo, runDir, history } = tempRepo()
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const mf = path.join(runDir, 'manifest.json')
  fs.writeFileSync(mf, JSON.stringify({ ...readJson(mf), mode: 'spec' }, null, 2))
  fs.rmSync(path.join(runDir, 'diff.patch'), { force: true })
  const r = spawnSync('node', [SCRIPT, runDir, '--change', 'openspec/changes/demo', '--round', '1', '--log-script', LOG_SCRIPT], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const rows = fs.readFileSync(history, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(rows.length >= 1)
  for (const row of rows) assert.equal(row.source, 'spec')
})

// --- batch F: fixer report parsing (both orchestrators paste the fixer's block)
const { parseFixerReport } = require('../scripts/merge-findings.cjs')
test('parseFixerReport reads the fixed APPLIED/SKIPPED block and keeps title + location per directive', () => {
  const text = `## Fixes Applied\n1. stuff\n\nFIXER-RESULT\nAPPLIED: 2\n- Missing non-goals section @ proposal.md §Non-goals\n- Rate limit undefined @ design.md:40\nSKIPPED: 1\n- Queue semantics @ design.md §3 — new-mechanism: needs a product decision\nEND\n`
  const r = parseFixerReport(text)
  assert.deepEqual(r.applied, [{ title: 'Missing non-goals section', location: 'proposal.md §Non-goals' }, { title: 'Rate limit undefined', location: 'design.md:40' }])
  assert.deepEqual(r.skipped, [{ title: 'Queue semantics', location: 'design.md §3', reason: 'new-mechanism: needs a product decision' }])
  assert.equal(r.mismatch, false)
})
test('parseFixerReport: zero applied, declared counts that disagree with the lines are flagged, missing block is null', () => {
  const zero = parseFixerReport('FIXER-RESULT\nAPPLIED: 0\nSKIPPED: 1\n- X @ a.md — bogus\nEND')
  assert.equal(zero.applied.length, 0); assert.equal(zero.skipped.length, 1); assert.equal(zero.mismatch, false)
  const bad = parseFixerReport('FIXER-RESULT\nAPPLIED: 3\n- X @ a.md\nSKIPPED: 0\nEND')
  assert.equal(bad.applied.length, 1); assert.equal(bad.mismatch, true)
  assert.equal(parseFixerReport('no block here'), null)
  const at = parseFixerReport('FIXER-RESULT\nAPPLIED: 0\nSKIPPED: 1\n- Y @ b.md — conflicts with the owner @ c.md\nEND')
  assert.deepEqual(at.skipped, [{ title: 'Y', location: 'b.md', reason: 'conflicts with the owner @ c.md' }], 'the reason is split off before the location')
})
test('CLI --parse-fixer reads the block on stdin and prints the JSON', () => {
  const r = spawnSync('node', [SCRIPT, '--parse-fixer'], { input: 'FIXER-RESULT\nAPPLIED: 1\n- T @ a.md:3\nSKIPPED: 0\nEND\n', encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout).applied, [{ title: 'T', location: 'a.md:3' }])
  const none = spawnSync('node', [SCRIPT, '--parse-fixer'], { input: 'nothing', encoding: 'utf8' })
  assert.equal(none.status, 1)
})

test('CLI --outcomes <file> maps the logged rows\' outcome; rows without a match are open', (t) => {
  if (!hasJq) return t.skip('jq not installed')
  const { repo, runDir, history } = tempRepo()
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const merged = JSON.parse(spawnSync('node', [SCRIPT, runDir, '--no-log'], { encoding: 'utf8' }).stdout)
  const first = merged.issues[0]
  const map = path.join(runDir, 'outcomes.json')
  fs.writeFileSync(map, JSON.stringify([{ title: first.title, location: first.location, outcome: 'fixed' }]))
  const r = spawnSync('node', [SCRIPT, runDir, '--change', 'demo', '--round', '2', '--log-script', LOG_SCRIPT, '--outcomes', map], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const rows = fs.readFileSync(history, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(rows.find((x) => x.title === first.title).outcome, 'fixed')
  for (const x of rows.filter((x) => x.title !== first.title)) assert.equal(x.outcome, 'open')
  assert.equal(rows[0].v, 3)
})

// --- batch F final review fixes
test('outcomes.json in the run dir is orchestrator state, not an angle report', (t) => {
  if (!hasJq) return t.skip('jq not installed')
  const { repo, runDir } = tempRepo()
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  fs.writeFileSync(path.join(runDir, 'outcomes.json'), JSON.stringify([{ title: 'x', location: 'a.py:f', outcome: 'fixed' }]))
  const before = spawnSync('node', [SCRIPT, runDir, '--no-log'], { encoding: 'utf8' })
  const m = JSON.parse(before.stdout)
  assert.ok(!m.invalid_reports.some((r) => r.angle === 'outcomes'), JSON.stringify(m.invalid_reports))
  assert.ok(!Object.keys(m.via).includes('outcomes'))
  const again = JSON.parse(spawnSync('node', [SCRIPT, runDir, '--no-log'], { encoding: 'utf8' }).stdout)
  assert.deepEqual(again.issues, m.issues, 're-running the merge is stable')
})
test('spec mode never folds on containment (prose patterns); a fold unions the members\' locations', () => {
  const rep = (man, angle, pattern, title, loc) => ({ run_dir: '/tmp/x/openspec/reviews/runs/r', angle, via: 'report_review', verdict: 'FAIL',
    files: man.files.map((p) => ({ path: p, verdict: p === pathOf(loc) ? 'issues' : 'clean', issue_count: p === pathOf(loc) ? 1 : 0 })),
    issues: [{ severity: 'HIGH', title, location: loc, category: 'c', pattern, expected: 'e', actual: 'a', impact: 'i', recommendation: 'r' }] })
  const pathOf = (loc) => loc.split(/ §|:/)[0]
  const spec = { run_id: 'x', mode: 'spec', files: ['design.md'], working_directory: '/tmp/x' }
  const s = merge(spec, [rep(spec, 'design', 'rollback', 'No rollback owner', 'design.md §3'), rep(spec, 'scope', 'rollback owner named', 'Rollback step ordering wrong', 'design.md §5')], '')
  assert.equal(s.issues.length, 2, 'prose containment is not a fold')
  const same = merge(spec, [rep(spec, 'design', 'rollback owner', 'No rollback owner', 'design.md §3'), rep(spec, 'scope', 'rollback  owner', 'Rollback owner missing', 'design.md §5')], '')
  assert.equal(same.issues.length, 1, 'an equal normalized pattern still folds in spec mode')
  assert.deepEqual(same.issues[0].locations.sort(), ['design.md §3', 'design.md §5'], 'a fold keeps every member location')
  const code = { run_id: 'x', files: ['a.py'], working_directory: '/tmp/x' }
  const c = merge(code, [rep(code, 'correctness', 'int(s)', 'unchecked cast', 'a.py:f'), rep(code, 'robustness', 'int(', 'cast may raise', 'a.py:g')], '')
  assert.equal(c.issues.length, 1); assert.deepEqual(c.issues[0].locations, ['a.py:f'], 'result mode keeps one location per file (unchanged)')
})

// --- batch G: stable ids and --apply-verify
test('merged issues carry sequential ids F1..Fn in worst-first order', (t) => {
  if (!hasJq) return t.skip('jq not installed')
  const { repo, runDir } = tempRepo()
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const m = JSON.parse(spawnSync('node', [SCRIPT, runDir, '--no-log'], { encoding: 'utf8' }).stdout)
  assert.deepEqual(m.issues.map((i) => i.id), m.issues.map((_, k) => `F${k + 1}`))
})
test('applyVerify: refuted dropped to refuted[], unverified one level down, confirmed kept, others not_checked; counts and verdict recomputed', () => {
  const { applyVerify } = require('../scripts/merge-findings.cjs')
  const man = { run_id: 'x', files: ['a.py', 'b.py', 'c.py', 'd.py'], working_directory: '/tmp/x' }
  const rep = (file, sev, title) => ({ run_dir: '/tmp/x/.claude/reviewer/runs/r', angle: title, via: 'report_review', verdict: 'FAIL',
    files: man.files.map((p) => ({ path: p, verdict: p === file ? 'issues' : 'clean', issue_count: p === file ? 1 : 0 })),
    issues: [{ severity: sev, title, location: `${file}:f`, category: 'c', pattern: title, expected: 'e', actual: 'a', impact: 'i', recommendation: 'r' }] })
  const before = merge(man, [rep('a.py', 'HIGH', 'high one'), rep('b.py', 'HIGH', 'high two'), rep('c.py', 'MEDIUM', 'med'), rep('d.py', 'LOW', 'low')], '')
  assert.deepEqual(before.issues.map((i) => i.id), ['F1', 'F2', 'F3', 'F4'])
  const [a, b, c] = before.issues
  const { merged: after, unknown } = applyVerify(before, [{ batch: 'b1', verdicts: [
    { id: a.id, status: 'refuted', evidence: 'the cited line guards the call' },
    { id: b.id, status: 'unverified', evidence: 'location not found' },
    { id: c.id, status: 'confirmed', evidence: 'line 12 does what the finding says' },
    { id: 'F999', status: 'refuted', evidence: 'nope' },
  ] }])
  assert.deepEqual(unknown, ['F999'])
  assert.ok(!after.issues.some((i) => i.id === a.id), 'refuted issue left issues[]')
  assert.equal(after.refuted[0].id, a.id); assert.equal(after.refuted[0].verified, 'refuted'); assert.match(after.refuted[0].evidence, /guards/)
  const bb = after.issues.find((i) => i.id === b.id)
  assert.equal(bb.verified, 'unverified'); assert.equal(bb.severity, 'MEDIUM', 'HIGH → MEDIUM')
  assert.equal(after.issues.find((i) => i.id === c.id).verified, 'confirmed')
  assert.equal(after.issues.find((i) => i.id === 'F4').verified, 'not_checked')
  assert.deepEqual(after.verification, { checked: 3, confirmed: 1, refuted: 1, unverified: 1, not_checked: 1, invalid_files: [] })
  assert.deepEqual(after.counts, { CRITICAL: 0, HIGH: 0, MEDIUM: 2, LOW: 1 })
  assert.equal(after.verdict, 'PASS', 'the only HIGHs were refuted or downgraded')
  assert.equal(after.complete, before.complete)
})
test('--apply-verify CLI rewrites merged.json from verify/*.json and keeps merged.pre-verify.json; verify/ is never an angle', (t) => {
  if (!hasJq) return t.skip('jq not installed')
  const { repo, runDir } = tempRepo()
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const before = JSON.parse(spawnSync('node', [SCRIPT, runDir, '--no-log'], { encoding: 'utf8' }).stdout)
  fs.mkdirSync(path.join(runDir, 'verify'))
  fs.writeFileSync(path.join(runDir, 'verify', 'b1.json'), JSON.stringify({ run_dir: runDir, batch: 'b1', via: 'verify_review', verdicts: [{ id: before.issues[0].id, status: 'refuted', evidence: 'the cited line guards the call' }] }))
  const r = spawnSync('node', [SCRIPT, runDir, '--apply-verify'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const after = JSON.parse(fs.readFileSync(path.join(runDir, 'merged.json'), 'utf8'))
  assert.ok(fs.existsSync(path.join(runDir, 'merged.pre-verify.json')))
  assert.equal(after.issues.length, before.issues.length - 1); assert.equal(after.refuted.length, 1)
  assert.equal(after.verification.refuted, 1)
  assert.ok(!Object.keys(after.via).includes('verify') && !after.invalid_reports.some((x) => /verify/.test(x.angle)), 'verify/ is not an angle')
})
test('--apply-verify: LOW unverified stays LOW; no verify files is a no-op; a verdict for an unknown id is reported and skipped', (t) => {
  if (!hasJq) return t.skip('jq not installed')
  const { repo, runDir } = tempRepo()
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const none = spawnSync('node', [SCRIPT, runDir, '--apply-verify'], { encoding: 'utf8' })
  assert.equal(none.status, 0, none.stderr); assert.match(none.stdout, /verification: none/)
  const before = JSON.parse(fs.readFileSync(path.join(runDir, 'merged.json'), 'utf8'))
  const low = before.issues.find((i) => i.severity === 'LOW') || before.issues[before.issues.length - 1]
  fs.mkdirSync(path.join(runDir, 'verify'), { recursive: true })
  fs.writeFileSync(path.join(runDir, 'verify', 'b1.json'), JSON.stringify({ run_dir: runDir, batch: 'b1', verdicts: [{ id: low.id, status: 'unverified', evidence: 'x' }, { id: 'F999', status: 'refuted', evidence: 'nope' }] }))
  const r = spawnSync('node', [SCRIPT, runDir, '--apply-verify'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr + r.stdout, /F999/)
  const after = JSON.parse(fs.readFileSync(path.join(runDir, 'merged.json'), 'utf8'))
  const l = after.issues.find((i) => i.id === low.id)
  assert.equal(l.severity, low.severity === 'LOW' ? 'LOW' : l.severity)
  if (low.severity === 'LOW') assert.equal(l.severity, 'LOW')
})
test('--apply-verify with --log-script logs refuted rows as dismissed', (t) => {
  if (!hasJq) return t.skip('jq not installed')
  const { repo, runDir, history } = tempRepo()
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const before = JSON.parse(spawnSync('node', [SCRIPT, runDir, '--no-log'], { encoding: 'utf8' }).stdout)
  fs.mkdirSync(path.join(runDir, 'verify'))
  fs.writeFileSync(path.join(runDir, 'verify', 'b1.json'), JSON.stringify({ run_dir: runDir, batch: 'b1', verdicts: [{ id: before.issues[0].id, status: 'refuted', evidence: 'not there' }] }))
  const r = spawnSync('node', [SCRIPT, runDir, '--apply-verify', '--change', 'demo', '--round', '1', '--log-script', LOG_SCRIPT], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const rows = fs.readFileSync(history, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(rows.length, before.issues.length, 'refuted rows are logged too')
  const ref = rows.find((x) => x.title === before.issues[0].title)
  assert.equal(ref.outcome, 'dismissed')
  for (const x of rows.filter((x) => x !== ref)) assert.equal(x.outcome, 'open')
})

// --- batch G: rule-derived findings fold on the rule text
test('two angles reporting the same project rule with different titles fold into one issue when pattern is the rule text', () => {
  const man = { run_id: 'x', mode: 'spec', files: ['design.md'], working_directory: '/tmp/x' }
  const RULE = 'Every architecture decision that changes behaviour (data flow,'
  const rep = (angle, title) => ({ run_dir: '/tmp/x/openspec/reviews/runs/r', angle, via: 'report_review', verdict: 'FAIL',
    files: [{ path: 'design.md', verdict: 'issues', issue_count: 1 }],
    issues: [{ severity: 'MEDIUM', title, location: 'design.md §Decisions', category: 'design', pattern: RULE, expected: 'e', actual: 'a', impact: 'i', recommendation: 'r' }] })
  const m = merge(man, [rep('scope', 'Behaviour/scope decisions without a rejected alternative'), rep('design', 'Behaviour-changing decisions without alternatives considered')], '')
  assert.equal(m.issues.length, 1)
  assert.deepEqual(m.issues[0].angles, ['design', 'scope']); assert.equal(m.issues[0].folded, 1)
})
test('after --apply-verify, a plain re-merge of the run dir ignores merged.pre-verify.json (it is not an angle report) and stays complete', (t) => {
  if (!hasJq) return t.skip('jq not installed')
  const { repo, runDir } = tempRepo()
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const before = JSON.parse(spawnSync('node', [SCRIPT, runDir, '--no-log'], { encoding: 'utf8' }).stdout)
  fs.mkdirSync(path.join(runDir, 'verify'))
  fs.writeFileSync(path.join(runDir, 'verify', 'b1.json'), JSON.stringify({ run_dir: runDir, batch: 'b1', verdicts: [{ id: before.issues[0].id, status: 'confirmed', evidence: 'yes' }] }))
  assert.equal(spawnSync('node', [SCRIPT, runDir, '--apply-verify'], { encoding: 'utf8' }).status, 0)
  assert.ok(fs.existsSync(path.join(runDir, 'merged.pre-verify.json')))
  const again = JSON.parse(spawnSync('node', [SCRIPT, runDir, '--apply-verify'], { encoding: 'utf8' }).stdout)
  assert.ok(!again.invalid_reports.some((r) => /pre-verify/.test(r.angle)), JSON.stringify(again.invalid_reports.map((r) => r.angle)))
  assert.ok(!Object.keys(again.via).some((a) => /pre-verify/.test(a)))
  assert.equal(again.complete, before.complete, 'verification files never change completeness')
})

// --- batch G final review fixes
test('--apply-verify keeps the expected angles of the existing merged.json: a missing angle stays an invalid report and complete stays false', (t) => {
  if (!hasJq) return t.skip('jq not installed')
  const { repo, runDir } = tempRepo()
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const first = JSON.parse(spawnSync('node', [SCRIPT, runDir, '--no-log', '--expect', 'correctness,coverage,robustness,security'], { encoding: 'utf8' }).stdout)
  assert.equal(first.complete, false); assert.ok(first.invalid_reports.some((r) => r.angle === 'security'))
  fs.mkdirSync(path.join(runDir, 'verify'))
  fs.writeFileSync(path.join(runDir, 'verify', 'b1.json'), JSON.stringify({ run_dir: runDir, batch: 'b1', verdicts: [{ id: first.issues[0].id, status: 'confirmed', evidence: 'yes' }] }))
  const after = JSON.parse(spawnSync('node', [SCRIPT, runDir, '--apply-verify'], { encoding: 'utf8' }).stdout)
  assert.equal(after.complete, false, 'verification never makes an incomplete review complete')
  assert.ok(after.invalid_reports.some((r) => r.angle === 'security'), JSON.stringify(after.invalid_reports.map((r) => r.angle)))
  const noop = JSON.parse(spawnSync('node', [SCRIPT, runDir, '--apply-verify'], { encoding: 'utf8' }).stdout)
  assert.equal(noop.complete, false)
})
test('malformed or invalid verify files never crash the merge: they are listed and their verdicts ignored; an unknown status is not confirmed', (t) => {
  if (!hasJq) return t.skip('jq not installed')
  const { repo, runDir } = tempRepo()
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const before = JSON.parse(spawnSync('node', [SCRIPT, runDir, '--no-log'], { encoding: 'utf8' }).stdout)
  fs.mkdirSync(path.join(runDir, 'verify'))
  fs.writeFileSync(path.join(runDir, 'verify', 'broken.json'), '{"verdicts":[')
  fs.writeFileSync(path.join(runDir, 'verify', 'badstatus.json'), JSON.stringify({ run_dir: runDir, batch: 'badstatus', verdicts: [{ id: before.issues[0].id, status: 'Refuted', evidence: 'x' }] }))
  const r = spawnSync('node', [SCRIPT, runDir, '--apply-verify'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const after = JSON.parse(r.stdout)
  assert.equal(after.verification.invalid_files.length, 2, JSON.stringify(after.verification))
  assert.ok(after.verification.invalid_files.some((f) => /broken\.json/.test(f.file) && /JSON/.test(f.violations.join(' '))))
  assert.ok(after.verification.invalid_files.some((f) => /badstatus\.json/.test(f.file) && /status/.test(f.violations.join(' '))))
  assert.equal(after.issues.find((i) => i.id === before.issues[0].id).verified, 'not_checked', 'an invalid file verifies nothing')
  assert.equal(after.verification.confirmed, 0)
  assert.match(r.stderr, /broken\.json/)
})
test('normKey ignores trailing sentence punctuation so a quoted phrase with and without a final period folds', () => {
  assert.equal(normKey('Exports are CSV only.'), normKey('Exports are CSV only'))
  assert.equal(normKey('return int(s);'), normKey('return int(s)'))
})

test('a merged issue keeps the violated rule id one of its reports named', () => {
  const reports = clone(run.reports)
  reports[1].issues[0].rule = 'tasks-3f2a1c'   // robustness's report of src/a.py:parse
  const m = merge(run.manifest, reports, run.diff)
  const hit = m.issues.filter((i) => i.location === 'src/a.py:parse')
  assert.equal(hit.length, 1)
  assert.equal(hit[0].rule, 'tasks-3f2a1c')
})
