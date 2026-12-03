// node --test plugins/reviewer/tests/log-findings.test.cjs — scripts/log-findings.cjs (v2 rows, validated, all-or-nothing)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync, execSync } = require('child_process')

const CJS = path.join(__dirname, '..', 'scripts', 'log-findings.cjs')

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logf-'))
  execSync('git init -q', { cwd: dir })
  return { dir, history: path.join(dir, '.agentic-reviewer', 'history.jsonl') }
}
const run = (script, args, input, cwd) => spawnSync('node', [script, ...args], { input, cwd, encoding: 'utf8' })
const rows = (p) => fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const good = (extra = {}) => ({ severity: 'HIGH', title: 't', location: 'a.py:f', category: 'correctness', engine: 'claude', ...extra })

test('completes partial rows to v3 and appends them', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', './openspec/changes/x/', '--source', 'result', '--round', '1', '--run-id', 'r9'], JSON.stringify([good(), good({ pattern: 'int(', locations: ['a.py:f', 'b.py:g'] }), good({ engine: 'other:my-skill' })]), dir)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^logged 3 finding\(s\) to \.agentic-reviewer\/history\.jsonl/)
  const rs = rows(history)
  assert.equal(rs.length, 3)
  assert.equal(rs[0].v, 3); assert.equal(rs[0].round, 1); assert.equal(rs[0].change, 'openspec/changes/x'); assert.equal(rs[0].run_id, 'r9')
  assert.deepEqual(rs[0].engines, ['claude']); assert.deepEqual(rs[0].locations, [{ path: 'a.py', symbol: 'f' }]); assert.equal(rs[0].pattern, null); assert.equal(rs[0].outcome, 'unknown')
  assert.equal(rs[1].pattern, 'int('); assert.deepEqual(rs[1].locations, [{ path: 'a.py', symbol: 'f' }, { path: 'b.py', symbol: 'g' }])
  assert.equal(rs[2].engine, 'other:my-skill')
  assert.match(rs[0].ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
})
test('round must be numeric', () => {
  const { dir } = repo()
  const r = run(CJS, ['--change', 'x', '--source', 'spec', '--round', 'two'], '[]', dir)
  assert.equal(r.status, 1); assert.match(r.stderr, /round/)
})
test('invalid rows are dropped and named; valid rows in the same batch are still appended', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', 'x', '--source', 'result', '--round', '1'], JSON.stringify([good(), good({ severity: 'BLOCKER' }), good({ title: '' })]), dir)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr, /row 1 rejected: severity/); assert.match(r.stderr, /row 2 rejected: title/)
  assert.match(r.stdout, /^logged 1 finding\(s\) to \.agentic-reviewer\/history\.jsonl \(2 rejected\)$/m)
  assert.equal(rows(history).length, 1)
})
test('rows are normalized before validation: engine default, other: prefix, severity case, engines dedupe', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', 'x', '--source', 'result', '--round', '1'], JSON.stringify([
    good({ engine: undefined }), good({ engine: 'pr-review-toolkit:Review-PR' }), good({ severity: 'high' }), good({ engine: 'codex', engines: ['claude', 'claude'] }), good({ engine: 'claude-result' }),
  ]), dir)
  assert.equal(r.status, 0, r.stderr)
  const rs = rows(history); assert.equal(rs.length, 5)
  assert.equal(rs[0].engine, 'claude', 'missing engine defaults to claude for spec/result sources')
  assert.equal(rs[1].engine, 'other:pr-review-toolkit:review-pr'); assert.deepEqual(rs[1].engines, ['other:pr-review-toolkit:review-pr'])
  assert.equal(rs[2].severity, 'HIGH')
  assert.deepEqual(rs[3].engines, ['codex', 'claude'], 'engine itself is first and duplicates are dropped')
  assert.equal(rs[4].engine, 'claude', 'the retired claude-result maps to claude')
})
test('a batch with no valid row exits 1 and appends nothing', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', 'x', '--source', 'result', '--round', '1'], JSON.stringify([good({ title: '' })]), dir)
  assert.equal(r.status, 1); assert.ok(!fs.existsSync(history))
})
test('openspec repos with legacy records keep logging under openspec/reviews/history.jsonl; a new one logs under .agentic-reviewer', () => {
  const { dir } = repo(); fs.mkdirSync(path.join(dir, 'openspec'))
  let r = run(CJS, ['--change', 'x', '--source', 'spec', '--round', '1'], JSON.stringify([good()]), dir)
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /\.agentic-reviewer\/history\.jsonl/)
  assert.match(fs.readFileSync(path.join(dir, '.agentic-reviewer/README.md'), 'utf8'), /^<!-- agentic-reviewer records -->/)
  const { dir: old } = repo(); fs.mkdirSync(path.join(old, 'openspec/reviews'), { recursive: true }); fs.writeFileSync(path.join(old, 'openspec/reviews/history.jsonl'), '')
  r = run(CJS, ['--change', 'x', '--source', 'spec', '--round', '1'], JSON.stringify([good()]), old)
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /openspec\/reviews\/history\.jsonl/)
})
test('empty stdin and a non-array are errors; an empty array logs nothing with exit 0', () => {
  const { dir } = repo()
  assert.equal(run(CJS, ['--change', 'x', '--source', 'spec'], '', dir).status, 1)
  assert.equal(run(CJS, ['--change', 'x', '--source', 'spec'], '{}', dir).status, 1)
  const r = run(CJS, ['--change', 'x', '--source', 'spec'], '[]', dir); assert.equal(r.status, 0); assert.match(r.stdout, /logged 0 finding/)
})

// --- batch F: history v3 — structured locations and outcome
const { parseLocation } = require('../scripts/log-findings.cjs')
test('parseLocation turns the location forms into objects; the unparseable keep the whole string as path plus raw', () => {
  assert.deepEqual(parseLocation('src/a.py:12'), { path: 'src/a.py', line: 12 })
  assert.deepEqual(parseLocation('src/a.py:12-20'), { path: 'src/a.py', line: 12, endLine: 20 })
  assert.deepEqual(parseLocation('src/a.py:parse_row'), { path: 'src/a.py', symbol: 'parse_row' })
  assert.deepEqual(parseLocation('design.md §3 Rollback'), { path: 'design.md', section: '3 Rollback' })
  assert.deepEqual(parseLocation('design.md'), { path: 'design.md' })
  assert.deepEqual(parseLocation('a.py:12:5 weird'), { path: 'a.py:12:5 weird', raw: 'a.py:12:5 weird' })
  assert.deepEqual(parseLocation('src/a.py:parse()'), { path: 'src/a.py', symbol: 'parse' })
  assert.deepEqual(parseLocation('src/a.py:L12'), { path: 'src/a.py', line: 12 })
  assert.deepEqual(parseLocation('src/a.py:Foo::bar'), { path: 'src/a.py', symbol: 'Foo::bar' })
})
test('outcome: default unknown, --outcome sets the batch default, a row\'s own outcome wins, --outcomes maps by title+location', () => {
  const { dir, history } = repo()
  const map = path.join(dir, 'outcomes.json')
  fs.writeFileSync(map, JSON.stringify([{ title: 'T', location: 'a.py:f', outcome: 'fixed' }, { title: 'other', location: 'b.py:g', outcome: 'escalated' }]))
  const r = run(CJS, ['--change', 'x', '--source', 'result', '--outcome', 'open', '--outcomes', map], JSON.stringify([good({ title: 'T' }), good({ title: 'U', location: 'b.py:g' }), good({ title: 'V', outcome: 'dismissed' })]), dir)
  assert.equal(r.status, 0, r.stderr)
  const rs = rows(history)
  assert.deepEqual(rs.map((x) => x.outcome), ['fixed', 'open', 'dismissed'])
  const bad = run(CJS, ['--change', 'x', '--source', 'result', '--outcome', 'done'], JSON.stringify([good()]), dir)
  assert.equal(bad.status, 1); assert.match(bad.stderr, /--outcome/)
})
test('note: a one-line reason is kept (trimmed); a blank or missing note writes no note key; root from the workflow is dropped, not rejected', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', 'x', '--source', 'spec-dual'], JSON.stringify([
    good({ title: 'A', outcome: 'accepted', note: '  owned by platform  ', root: 'R1-4' }),
    good({ title: 'B', outcome: 'fixed', note: '   ' }),
    good({ title: 'C', outcome: 'fixed' }),
  ]), dir)
  assert.equal(r.status, 0, r.stderr)
  const [a, b, c] = rows(history)
  assert.equal(a.note, 'owned by platform'); assert.equal(a.outcome, 'accepted'); assert.equal(a.root, undefined, 'root never reaches history.jsonl')
  assert.ok(!('note' in b) && !('note' in c), 'no note key unless there is a note, so older rows and new rows without a note are identical in shape')
})
test('note: a note over 200 characters or not a string makes that row invalid, named and dropped like any invalid row', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', 'x', '--source', 'spec-dual'], JSON.stringify([good({ title: 'ok' }), good({ title: 'long', note: 'x'.repeat(201) }), good({ title: 'num', note: 42 })]), dir)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(rows(history).length, 1); assert.equal(rows(history)[0].title, 'ok')
  assert.match(r.stderr + r.stdout, /note/)
})
test('decided_by goes into the row as given; a row without it has no such key', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', 'x', '--source', 'spec-dual'], JSON.stringify([
    good({ title: 'A', outcome: 'accepted', decided_by: 'human' }),
    good({ title: 'B', outcome: 'fixed', decided_by: 'human', note: 'a total bound is cheaper than per-field caps' }),
    good({ title: 'C', outcome: 'fixed', decided_by: 'assistant' }),
    good({ title: 'D', outcome: 'fixed', decided_by: null }),
    good({ title: 'E', outcome: 'fixed' }),
  ]), dir)
  assert.equal(r.status, 0, r.stderr)
  const [a, b, c, d, e] = rows(history)
  assert.equal(a.decided_by, 'human')
  assert.equal(b.note, 'a total bound is cheaper than per-field caps')
  assert.equal(c.decided_by, 'assistant')
  for (const x of [d, e]) assert.ok(!('decided_by' in x), 'null or missing writes no key, so a workflow row keeps the shape of every older row')
})
test('a row whose decision fields break the rules is invalid, named and dropped like any invalid row: bad decider, decision on an unsettled row, an assistant that accepts', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', 'x', '--source', 'spec-dual'], JSON.stringify([
    good({ title: 'ok', outcome: 'accepted', decided_by: 'human' }),
    good({ title: 'bad-decider', outcome: 'accepted', decided_by: 'owner' }),
    good({ title: 'unsettled', outcome: 'escalated', decided_by: 'human' }),
    good({ title: 'assistant-accepted', outcome: 'accepted', decided_by: 'assistant' }),
  ]), dir)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(rows(history).map((x) => x.title), ['ok'])
  const msg = r.stderr + r.stdout
  for (const f of ['decided_by']) assert.match(msg, new RegExp(f))
  // rejected rows are named by their position in the batch (row 0 is the valid one)
  for (const [i, field] of [[1, 'decided_by'], [2, 'decided_by'], [3, 'decided_by']]) assert.match(msg, new RegExp(`row ${i} rejected: ${field}`))
})
test('the usage text documents decided_by next to note', () => {
  const r = run(CJS, ['--help'], '', process.cwd())
  assert.match(r.stdout + r.stderr, /decided_by/)
})
test('--run-id must carry a value: an empty or missing one is an error, never a row with run_id ""', () => {
  const { dir, history } = repo()
  for (const args of [['--run-id', ''], ['--run-id', '   '], ['--run-id']]) {
    const r = run(CJS, ['--change', 'x', '--source', 'spec-dual', ...args], JSON.stringify([good()]), dir)
    assert.equal(r.status, 1, JSON.stringify(args)); assert.match(r.stderr, /--run-id/)
  }
  assert.ok(!fs.existsSync(history), 'nothing was written')
  const ok = run(CJS, ['--change', 'x', '--source', 'spec-dual', '--run-id', 'wf_ok-1'], JSON.stringify([good()]), dir)
  assert.equal(ok.status, 0, ok.stderr); assert.equal(rows(history)[0].run_id, 'wf_ok-1')
})

test('stance goes into the row as given (agreed, deferred, overrode with its note); null or missing writes no key', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', 'x', '--source', 'spec-dual'], JSON.stringify([
    good({ title: 'A', outcome: 'accepted', decided_by: 'human', stance: 'agreed' }),
    good({ title: 'B', outcome: 'fixed', decided_by: 'human', stance: 'deferred' }),
    good({ title: 'C', outcome: 'fixed', decided_by: 'human', stance: 'overrode', note: 'chose: the other option' }),
    good({ title: 'D', outcome: 'fixed', decided_by: 'human', stance: null }),
    good({ title: 'E', outcome: 'fixed', decided_by: 'assistant' }),
  ]), dir)
  assert.equal(r.status, 0, r.stderr)
  const [a, b, c, d, e] = rows(history)
  assert.deepEqual([a.stance, b.stance, c.stance, c.note], ['agreed', 'deferred', 'overrode', 'chose: the other option'])
  assert.ok(!('stance' in d) && !('stance' in e), 'null or missing writes no key')
})
test('a stance that breaks the rules makes that row invalid, named by position: a wrong value, an assistant with a stance, an override without a note', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', 'x', '--source', 'spec-dual'], JSON.stringify([
    good({ title: 'ok', outcome: 'fixed', decided_by: 'human', stance: 'agreed' }),
    good({ title: 'bad-value', outcome: 'fixed', decided_by: 'human', stance: 'followed' }),
    good({ title: 'assistant-stance', outcome: 'fixed', decided_by: 'assistant', stance: 'agreed' }),
    good({ title: 'override-no-note', outcome: 'fixed', decided_by: 'human', stance: 'overrode' }),
  ]), dir)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(rows(history).map((x) => x.title), ['ok'])
  for (const [i, field] of [[1, 'stance'], [2, 'stance'], [3, 'note']]) assert.match(r.stderr + r.stdout, new RegExp(`row ${i} rejected: ${field}`))
})
test('the usage text documents stance', () => {
  const r = run(CJS, ['--help'], '', process.cwd())
  assert.match(r.stdout + r.stderr, /stance/); assert.match(r.stdout + r.stderr, /deferred/)
})

test('a row that still carries the old followed_recommendation does not get it written: only the fields a row is built from reach history.jsonl', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', 'x', '--source', 'spec-dual'], JSON.stringify([good({ title: 'A', outcome: 'fixed', decided_by: 'human', stance: 'agreed', followed_recommendation: true })]), dir)
  assert.equal(r.status, 0, r.stderr)
  const [a] = rows(history)
  assert.ok(!('followed_recommendation' in a)); assert.equal(a.stance, 'agreed')
})

// --- roots: the workflow's finding ids, kept so a question's ids can be joined to the rows it settled
test('a finding\'s root is logged as roots (a list), never as root; roots and root are united, sorted and de-duplicated; none writes no key', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', 'x', '--source', 'spec-dual', '--round', '1', '--run-id', 'r1'], JSON.stringify([
    good({ title: 'A', root: 'R1-4' }),
    good({ title: 'B', roots: ['R1-7', 'R1-4'], root: 'R1-4' }),
    good({ title: 'C' }),
    good({ title: 'D', root: '  ' }),
    good({ title: 'E', root: null, roots: null }),
  ]), dir)
  assert.equal(r.status, 0, r.stderr)
  const rs = rows(history)
  assert.deepEqual(rs[0].roots, ['R1-4']); assert.ok(!('root' in rs[0]))
  assert.deepEqual(rs[1].roots, ['R1-4', 'R1-7']); assert.ok(!('root' in rs[1]))
  for (const i of [2, 3, 4]) assert.ok(!('roots' in rs[i]), `row ${i} has no root, so no roots key`)
})

test('a wrong roots value makes the batch invalid and names the field', () => {
  const { dir, history } = repo()
  for (const bad of ['R1-4', [7]]) {
    const r = run(CJS, ['--change', 'x', '--source', 'spec-dual', '--round', '1'], JSON.stringify([good({ roots: bad })]), dir)
    assert.notEqual(r.status, 0, JSON.stringify(bad)); assert.match(r.stderr, /roots/, JSON.stringify(bad))
  }
  assert.ok(!fs.existsSync(history), 'nothing written')
  const blank = run(CJS, ['--change', 'x', '--source', 'spec-dual', '--round', '1'], JSON.stringify([good({ roots: [''] })]), dir)
  assert.equal(blank.status, 0, 'a blank id is no id: ignored like a blank root')
  assert.ok(!('roots' in rows(history)[0]))
})

// --- disposition: the fixer's judgement on a finding, written on the row as given
test('disposition goes into the row as given; null or missing writes no key; a value outside the vocabulary rejects the batch and names the field', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', 'x', '--source', 'spec-dual', '--round', '1', '--run-id', 'r1'], JSON.stringify([
    good({ title: 'A', outcome: 'escalated', disposition: 'bogus' }), good({ title: 'B', outcome: 'fixed', disposition: 'out-of-scope' }),
    good({ title: 'C' }), good({ title: 'D', disposition: null }),
  ]), dir)
  assert.equal(r.status, 0, r.stderr)
  const rs = rows(history)
  assert.deepEqual([rs[0].disposition, rs[1].disposition], ['bogus', 'out-of-scope'])
  assert.ok(!('disposition' in rs[2]) && !('disposition' in rs[3]))
  const bad = run(CJS, ['--change', 'y', '--source', 'spec-dual', '--round', '1'], JSON.stringify([good({ disposition: 'maybe' })]), dir)
  assert.notEqual(bad.status, 0); assert.match(bad.stderr, /disposition/)
})

test('a finding that names a violated project rule keeps it as rule_id; a malformed id is named and dropped', () => {
  const { dir, history } = repo()
  const r = run(CJS, ['--change', 'openspec/changes/x', '--source', 'spec-dual', '--round', '1', '--run-id', 'r1'],
    JSON.stringify([good({ rule: 'tasks-3f2a1c' }), good({ title: 'u' }), good({ title: 'w', rule: 'not an id' })]), dir)
  const rs = rows(history)
  assert.equal(rs.length, 2, r.stderr)
  assert.equal(rs[0].rule_id, 'tasks-3f2a1c')
  assert.equal('rule_id' in rs[1], false)
  assert.match(r.stderr, /rule_id/)
})
