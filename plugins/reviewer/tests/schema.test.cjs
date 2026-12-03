'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const NORMALIZE_CASES = require('./fixtures/normalize-cases.json')
const { REPORT_SCHEMA, validateReport, normalizePath } = require('../mcp/schema.cjs')

const FILES = ['src/a.py', 'src/b.py']
const good = () => ({
  run_dir: '/tmp/x/.claude/reviewer/runs/r1', angle: 'correctness',
  files: [{ path: 'src/a.py', verdict: 'issues', issue_count: 1 }, { path: 'src/b.py', verdict: 'clean', issue_count: 0 }],
  issues: [{ severity: 'HIGH', title: 't', location: 'src/a.py:parse', category: 'correctness', pattern: 'int(', expected: 'e', actual: 'a', impact: 'i', recommendation: 'r' }],
  verdict: 'FAIL',
})
test('valid report has no violations', () => assert.deepEqual(validateReport(good(), FILES), []))
test('schema advertises required top-level keys', () => assert.deepEqual([...REPORT_SCHEMA.required].sort(), ['angle', 'files', 'issues', 'run_dir', 'verdict']))
test('missing manifest path is named', () => { const r = good(); r.files.pop(); assert.match(validateReport(r, FILES).join('\n'), /src\/b\.py.*missing/) })
test('path outside manifest is named', () => { const r = good(); r.files.push({ path: 'src/c.py', verdict: 'clean', issue_count: 0 }); assert.match(validateReport(r, FILES).join('\n'), /src\/c\.py.*not in manifest/) })
test('clean file with issue_count>0 is rejected', () => { const r = good(); r.files[1].issue_count = 2; assert.equal(validateReport(r, FILES).length, 1) })
test('issue_count must equal issues under that path', () => { const r = good(); r.files[0].issue_count = 3; assert.match(validateReport(r, FILES).join('\n'), /src\/a\.py.*issue_count 3.*1 issue/) })
test('severity outside enum is rejected', () => { const r = good(); r.issues[0].severity = 'BLOCKER'; assert.match(validateReport(r, FILES).join('\n'), /severity/) })
test('run_dir outside a runs directory is rejected', () => { const r = good(); r.run_dir = '/etc'; assert.match(validateReport(r, FILES).join('\n'), /run_dir/) })
test('coverage is optional and validated when present', () => { const r = good(); r.coverage = [{ requirement: 'R1', status: 'done' }]; assert.match(validateReport(r, FILES).join('\n'), /coverage\[0\]\.status/) })
test('skimmed file with issue_count>0 is rejected', () => { const r = good(); r.files[1].verdict = 'skimmed'; r.files[1].issue_count = 1; assert.equal(validateReport(r, FILES).length, 1) })
test('skimmed file with zero issues is valid', () => { const r = good(); r.files[1].verdict = 'skimmed'; assert.deepEqual(validateReport(r, FILES), []) })
test('issues verdict with issue_count 0 is rejected', () => { const r = good(); r.files[0].issue_count = 0; r.issues = []; assert.match(validateReport(r, FILES).join('\n'), /src\/a\.py.*issues/) })
test('via and reported_at are accepted', () => { const r = good(); r.via = 'mcp'; r.reported_at = '2026-10-22T00:00:00Z'; assert.deepEqual(validateReport(r, FILES), []) })
test('non-object report returns violations without throwing', () => { for (const v of [null, 'x', [], 3]) assert.ok(validateReport(v, FILES).length > 0) })
test('normalizePath strips ./ and trailing slash, keeps rename target', () => {
  assert.equal(normalizePath('./src/a.py'), 'src/a.py')
  assert.equal(normalizePath('src/dir/'), 'src/dir')
  assert.equal(normalizePath('old/name.py => new/name.py'), 'new/name.py')
  assert.equal(normalizePath('src/{old => new}/f.py'), 'src/new/f.py')
  assert.equal(normalizePath('src/{ => new}/f.py'), 'src/new/f.py')
})
test('validateReport matches ./-prefixed report paths to manifest paths', () => {
  const r = good(); r.files[0].path = './src/a.py'; r.issues[0].location = './src/a.py:parse'
  assert.deepEqual(validateReport(r, FILES), [])
})
test('normalizePath matches the pinned table (shared with the setup script)', () => {
  for (const [input, expected] of NORMALIZE_CASES) assert.equal(normalizePath(input), expected, input)
})

// --- verdict/issue consistency, non-empty strings, run_dir traversal (refactor batch A)
test('PASS with a CRITICAL or HIGH issue is rejected', () => { const r = good(); r.verdict = 'PASS'; assert.match(validateReport(r, FILES).join('\n'), /verdict: PASS but 1 CRITICAL\/HIGH/) })
test('FAIL with zero issues is rejected', () => { const r = good(); r.issues = []; r.files[0] = { path: 'src/a.py', verdict: 'clean', issue_count: 0 }; assert.match(validateReport(r, FILES).join('\n'), /verdict: FAIL but no issues/) })
test('FAIL with only LOW issues is valid', () => { const r = good(); r.issues[0].severity = 'LOW'; assert.deepEqual(validateReport(r, FILES), []) })
test('PASS with only MEDIUM issues is valid', () => { const r = good(); r.issues[0].severity = 'MEDIUM'; r.verdict = 'PASS'; assert.deepEqual(validateReport(r, FILES), []) })
test('empty title, location, category or recommendation is rejected', () => {
  for (const k of ['title', 'location', 'category', 'recommendation']) { const r = good(); r.issues[0][k] = ''; assert.match(validateReport(r, FILES).join('\n'), new RegExp(`issues\\[0\\]\\.${k}: must not be empty`)) }
})
test('run_dir with a .. segment is rejected', () => { const r = good(); r.run_dir = '/tmp/x/.claude/reviewer/runs/../../etc'; assert.match(validateReport(r, FILES).join('\n'), /run_dir: must not contain a \.\. segment/) })

// --- history row schema v3 (refactor batches B + F)
const { HISTORY_ROW, ENGINES, validateHistoryRow, normalizeChange, DECIDERS, STANCES, decisionProblems, DISPOSITIONS } = require('../mcp/schema.cjs')
const goodRow = () => ({ v: 3, ts: '2026-10-24T00:00:00Z', change: 'openspec/changes/x', source: 'result', round: 1, run_id: 'r1',
  engine: 'claude', engines: ['claude'], severity: 'HIGH', category: 'correctness', title: 't', location: 'a.py:f', locations: [{ path: 'a.py', symbol: 'f' }], pattern: 'int(', outcome: 'open' })
test('a complete v3 row validates', () => assert.deepEqual(validateHistoryRow(goodRow()), []))
// --- decided_by: who chose the outcome of a row an answer settled
const decided = (extra = {}) => ({ ...goodRow(), outcome: 'accepted', decided_by: 'human', ...extra })
test('decided_by is optional, human or assistant; rows written before it existed stay valid', () => {
  assert.deepEqual(DECIDERS, ['human', 'assistant'])
  assert.ok(!HISTORY_ROW.required.includes('decided_by') && !HISTORY_ROW.required.includes('stance'))
  assert.deepEqual(validateHistoryRow(decided()), [])
  assert.deepEqual(validateHistoryRow(decided({ decided_by: 'assistant', outcome: 'fixed' })), [])
  assert.match(validateHistoryRow(decided({ decided_by: 'owner' })).join('\n'), /decided_by: /)
  assert.match(validateHistoryRow(decided({ decided_by: 7 })).join('\n'), /decided_by: /)
})
test('a wrong value is reported once, not once by the shape check and again by the decision rule', () => {
  assert.equal(validateHistoryRow(decided({ decided_by: 'owner' })).length, 1)
  assert.equal(validateHistoryRow(decided({ stance: 'maybe' })).length, 1)
  assert.equal(decisionProblems({ decided_by: 'owner' }).length, 1, 'an answer has no shape check before it, so the rule reports it itself')
  assert.equal(decisionProblems({ decided_by: 'human', stance: 'maybe' }).length, 1)
})
test('the decision fields sit only on a row a decision settled (fixed, accepted, dismissed), never on an escalated or still-open one', () => {
  for (const outcome of ['fixed', 'accepted', 'dismissed']) assert.deepEqual(validateHistoryRow(decided({ outcome })), [], outcome)
  for (const outcome of ['escalated', 'open', 'residual', 'unknown']) {
    assert.match(validateHistoryRow(decided({ outcome })).join('\n'), /decided_by: .*settled/, outcome)
    const noDecider = decided({ outcome, stance: 'agreed' }); delete noDecider.decided_by
    assert.match(validateHistoryRow(noDecider).join('\n'), /stance: /, outcome)
  }
})
test('an accept is the user\'s choice by definition: a row accepted by the assistant is invalid, while the assistant may still fix on its own (a dismissal is the user\'s call too, see below)', () => {
  assert.deepEqual(validateHistoryRow(decided({ outcome: 'accepted', decided_by: 'human' })), [])
  assert.match(validateHistoryRow(decided({ outcome: 'accepted', decided_by: 'assistant' })).join('\n'), /decided_by: .*accept.*human/)
  assert.deepEqual(validateHistoryRow(decided({ outcome: 'fixed', decided_by: 'assistant' })), [])
  assert.deepEqual(decisionProblems({ decided_by: 'human' }, { accepting: true }), [])
  assert.match(decisionProblems({ decided_by: 'assistant' }, { accepting: true }).join('\n'), /^decided_by: .*accept.*human/)
  assert.deepEqual(decisionProblems({ decided_by: 'assistant' }), [], 'only an accept needs a human')
  assert.equal(validateHistoryRow(decided({ outcome: 'accepted', decided_by: 'assistant' })).length, 1, 'reported once')
})
// --- stance: how a human met the assistant's recommendation (agreed after judging / deferred because they could not judge / overrode it)
test('stance is optional and one of agreed, deferred, overrode; rows without it stay valid', () => {
  assert.deepEqual(STANCES, ['agreed', 'deferred', 'overrode'])
  assert.ok(!HISTORY_ROW.required.includes('stance'))
  for (const stance of ['agreed', 'deferred']) assert.deepEqual(validateHistoryRow(decided({ stance })), [], stance)
  assert.deepEqual(validateHistoryRow(decided({ stance: 'overrode', note: 'chose: the other option' })), [])
  for (const bad of ['followed', 'true', true, 1, '']) assert.match(validateHistoryRow(decided({ stance: bad })).join('\n'), /stance: /, JSON.stringify(bad))
  assert.equal(validateHistoryRow(decided({ stance: 'maybe' })).length, 1, 'a wrong value is reported once')
})
test('only a human has a stance: an assistant deciding is acting on its own recommendation, and a stance with no decider is meaningless', () => {
  assert.match(validateHistoryRow(decided({ outcome: 'fixed', decided_by: 'assistant', stance: 'agreed' })).join('\n'), /stance: .*human/)
  const noDecider = decided({ stance: 'agreed' }); delete noDecider.decided_by
  assert.match(validateHistoryRow(noDecider).join('\n'), /stance: .*decided_by/)
})
test('overriding the recommendation needs a note; agreeing or deferring does not; deferring an accept is still the human\'s accept', () => {
  assert.match(validateHistoryRow(decided({ stance: 'overrode' })).join('\n'), /note: .*required.*overrode/)
  assert.match(validateHistoryRow(decided({ stance: 'overrode', note: '   ' })).join('\n'), /note: .*required/)
  assert.deepEqual(validateHistoryRow(decided({ stance: 'agreed' })), [])
  assert.deepEqual(validateHistoryRow(decided({ stance: 'deferred' })), [])
  assert.deepEqual(decisionProblems({ decided_by: 'human', stance: 'deferred' }, { accepting: true }), [])
})
test('a stance sits only on a row a decision settled, like decided_by', () => {
  for (const outcome of ['fixed', 'accepted', 'dismissed']) assert.deepEqual(validateHistoryRow(decided({ outcome, stance: 'agreed' })), [], outcome)
  for (const outcome of ['escalated', 'open', 'residual', 'unknown']) assert.match(validateHistoryRow(decided({ outcome, stance: 'agreed' })).join('\n'), /decided_by: .*settled/, outcome)
})
test('decisionProblems checks the stance of an answer itself (an answer has no shape check before it)', () => {
  assert.equal(decisionProblems({ decided_by: 'human', stance: 'maybe' }).length, 1)
  assert.match(decisionProblems({ decided_by: 'human', stance: 'overrode' }).join('\n'), /^note: required/)
  assert.match(decisionProblems({ decided_by: 'assistant', stance: 'agreed' }).join('\n'), /^stance: only for decided_by: human/)
  assert.match(decisionProblems({ stance: 'agreed' }, { requireDecider: true }).join('\n'), /decided_by: .*required/)
  assert.deepEqual(decisionProblems({ decided_by: 'human', stance: 'overrode', note: 'why' }), [])
})
test('decisionProblems is the one rule for an answer and for a row: the decider can be required, and every message names its field', () => {
  assert.deepEqual(decisionProblems({ decided_by: 'human', stance: 'overrode', note: 'why' }), [])
  assert.deepEqual(decisionProblems({}), [], 'nothing required by default: a row without a decision is a workflow row')
  assert.match(decisionProblems({}, { requireDecider: true }).join('\n'), /^decided_by: .*required/)
  assert.match(decisionProblems({ stance: 'agreed' }, { requireDecider: true }).join('\n'), /decided_by: .*required/)
  for (const m of decisionProblems({ decided_by: 'x', stance: 'y' })) assert.match(m, /^(decided_by|stance|note): /)
})
test('v3: note is an optional one-line reason: a string of at most 200 characters; absent is fine and is not required', () => {
  const r = goodRow(); r.note = 'rollback is owned by platform, tracked in ONE-190'
  assert.deepEqual(validateHistoryRow(r), [])
  const num = goodRow(); num.note = 42
  assert.match(validateHistoryRow(num).join('\n'), /^note: /m)
  const long = goodRow(); long.note = 'x'.repeat(201)
  assert.match(validateHistoryRow(long).join('\n'), /note: must be at most 200 characters/)
  const edge = goodRow(); edge.note = 'x'.repeat(200)
  assert.deepEqual(validateHistoryRow(edge), [])
  assert.ok(!HISTORY_ROW.required.includes('note'), 'rows written before note existed stay valid')
  const unknown = goodRow(); unknown.root = 'R1-1'
  assert.match(validateHistoryRow(unknown).join('\n'), /root: unknown property/, 'root is workflow output only, never a history field')
})
test('v3: v must be 3, outcome is a closed enum, locations are objects with a path', () => {
  const v2 = goodRow(); v2.v = 2; assert.match(validateHistoryRow(v2).join('\n'), /^v: /m)
  for (const ok of ['open', 'fixed', 'escalated', 'dismissed', 'residual', 'accepted', 'unknown']) { const r = goodRow(); r.outcome = ok; assert.deepEqual(validateHistoryRow(r), [], ok) }
  const bad = goodRow(); bad.outcome = 'done'; assert.match(validateHistoryRow(bad).join('\n'), /^outcome: /m)
  const empty = goodRow(); empty.locations = []; assert.match(validateHistoryRow(empty).join('\n'), /locations: must have at least 1/)
  const str = goodRow(); str.locations = ['a.py:f']; assert.match(validateHistoryRow(str).join('\n'), /locations\[0\]/)
  const noPath = goodRow(); noPath.locations = [{ line: 3 }]; assert.match(validateHistoryRow(noPath).join('\n'), /locations\[0\]\.path/)
  const full = goodRow(); full.locations = [{ path: 'design.md', section: '3', raw: 'design.md §3' }, { path: 'a.py', line: 10, endLine: 12 }]; assert.deepEqual(validateHistoryRow(full), [])
  const badLine = goodRow(); badLine.locations = [{ path: 'a.py', line: '10' }]; assert.match(validateHistoryRow(badLine).join('\n'), /locations\[0\]\.line/)
})
test('HISTORY_ROW names the fields and ENGINES is the closed vocabulary', () => {
  assert.deepEqual([...HISTORY_ROW.required].sort(), ['category', 'change', 'engine', 'engines', 'location', 'locations', 'outcome', 'pattern', 'round', 'run_id', 'severity', 'source', 'title', 'ts', 'v'])
  assert.deepEqual(ENGINES, ['claude', 'codex', 'code-review', 'spectra-review'])
})
test('engine must be in the vocabulary or other:<skill>; empty and legacy names are rejected', () => {
  for (const bad of ['', 'claude-result', 'both', 'Claude']) { const r = goodRow(); r.engine = bad; assert.match(validateHistoryRow(r).join('\n'), /^engine: /m, `engine ${JSON.stringify(bad)} accepted`) }
  const r = goodRow(); r.engine = 'other:my-skill'; assert.deepEqual(validateHistoryRow(r), [])
})
test('round must be an integer ≥ 1 and engines non-empty', () => {
  const r = goodRow(); r.round = '1'; assert.match(validateHistoryRow(r).join('\n'), /round: must be integer/)
  const z = goodRow(); z.round = 0; assert.match(validateHistoryRow(z).join('\n'), /round: must be >= 1/)
  const e = goodRow(); e.engines = []; assert.match(validateHistoryRow(e).join('\n'), /engines: must have at least 1/)
})
test('pattern and run_id may be null; title/category/location must not be empty; no extra fields', () => {
  const r = goodRow(); r.pattern = null; r.run_id = null; assert.deepEqual(validateHistoryRow(r), [])
  for (const k of ['title', 'category', 'location']) { const x = goodRow(); x[k] = ''; assert.match(validateHistoryRow(x).join('\n'), new RegExp(`${k}: must not be empty`)) }
  const extra = goodRow(); extra.fixed_by = 'x'; assert.match(validateHistoryRow(extra).join('\n'), /fixed_by: unknown property/)
})
test('changeId names a change by its folder, with the archive date prefix dropped', () => {
  const { changeId } = require('../mcp/schema.cjs')
  assert.equal(changeId('openspec/changes/02-report-verbatim-excerpt'), '02-report-verbatim-excerpt')
  assert.equal(changeId('./openspec/changes/archive/2026-12-01-02-report-verbatim-excerpt/'), '02-report-verbatim-excerpt')
  assert.equal(changeId('2026-10-28-easm-discovery-workflow'), 'easm-discovery-workflow')
  assert.equal(changeId('openspec/changes/2026-review'), '2026-review')      // a year alone is part of the name
  assert.equal(changeId(''), '')
})

test('normalizeChange strips ./, trailing slashes and doubled slashes', () => {
  assert.equal(normalizeChange('./openspec/changes/x/'), 'openspec/changes/x')
  assert.equal(normalizeChange(' openspec//changes/x '), 'openspec/changes/x')
  assert.equal(normalizeChange('docs/spec.md'), 'docs/spec.md')
})

// --- batch F: spec mode (manifest.mode === 'spec')
const SPEC_FILES = ['proposal.md', 'design.md', 'specs/a/spec.md']
const specGood = () => ({
  run_dir: '/tmp/x/openspec/reviews/runs/r', angle: 'clarity', verdict: 'FAIL',
  files: [{ path: 'proposal.md', verdict: 'clean', issue_count: 0 }, { path: 'design.md', verdict: 'issues', issue_count: 1 }, { path: 'specs/a/spec.md', verdict: 'issues', issue_count: 1 }],
  issues: [
    { severity: 'HIGH', title: 'section 3 contradicts the proposal', location: 'design.md §3', category: 'consistency', expected: 'e', actual: 'a', impact: 'i', recommendation: 'r' },
    { severity: 'MEDIUM', title: 'requirement without scenario', location: 'specs/a/spec.md:12', category: 'completeness', expected: 'e', actual: 'a', impact: 'i', recommendation: 'r' },
  ],
})
test('spec mode: § section locations and :line locations count toward their file; pattern is optional', () => {
  assert.deepEqual(validateReport(specGood(), SPEC_FILES, { mode: 'spec' }), [])
})
test('spec mode: coverage is not allowed', () => {
  const r = specGood(); r.coverage = [{ requirement: 'R1', status: 'implemented' }]
  assert.match(validateReport(r, SPEC_FILES, { mode: 'spec' }).join('\n'), /coverage: not allowed in spec mode/)
})
test('spec mode: issue_count still has to match the issues under the file', () => {
  const r = specGood(); r.files[1].issue_count = 2
  assert.match(validateReport(r, SPEC_FILES, { mode: 'spec' }).join('\n'), /design\.md issue_count 2 but 1 issue/)
})
test('result mode (default) does not treat § as a path separator', () => {
  const r = good(); r.issues[0].location = 'src/a.py §3'
  assert.match(validateReport(r, FILES).join('\n'), /src\/a\.py issue_count 1 but 0 issue/)
})

// --- batch G: verify_review contract
const { validateVerify, VERIFY_SCHEMA } = require('../mcp/schema.cjs')
const goodVerify = () => ({ run_dir: '/tmp/x/.claude/reviewer/runs/r', batch: 'b1', verdicts: [{ id: 'F1', status: 'confirmed', evidence: 'line 3 does it' }, { id: 'F2', status: 'refuted', evidence: 'guarded at line 9' }] })
test('a complete verify report validates against the merged ids', () => assert.deepEqual(validateVerify(goodVerify(), ['F1', 'F2', 'F3']), []))
test('verify: unknown id, status outside the enum, empty evidence and a bad batch name are rejected', () => {
  const u = goodVerify(); u.verdicts[0].id = 'F9'; assert.match(validateVerify(u, ['F1', 'F2']).join('\n'), /verdicts\[0\]\.id: F9 not in merged\.json/)
  const s = goodVerify(); s.verdicts[1].status = 'maybe'; assert.match(validateVerify(s, ['F1', 'F2']).join('\n'), /verdicts\[1\]\.status/)
  const e = goodVerify(); e.verdicts[0].evidence = ''; assert.match(validateVerify(e, ['F1', 'F2']).join('\n'), /evidence/)
  const b = goodVerify(); b.batch = 'Bad Name'; assert.match(validateVerify(b, ['F1', 'F2']).join('\n'), /batch/)
  assert.deepEqual([...VERIFY_SCHEMA.required].sort(), ['batch', 'run_dir', 'verdicts'])
})

test('the old yes/no followed_recommendation is gone: a row that carries it is invalid (an unknown property), and the rules no longer mention it', () => {
  assert.ok(!('followed_recommendation' in HISTORY_ROW.properties))
  assert.match(validateHistoryRow(decided({ stance: 'agreed', followed_recommendation: true })).join('\n'), /followed_recommendation: unknown property/)
  assert.deepEqual(decisionProblems({ decided_by: 'human', followed_recommendation: true }), [], 'decisionProblems judges the decision fields it knows; an answer with the old field is rejected by apply-answers')
})

test('a dismissal that carries a decider is the user\'s call: an assistant cannot dismiss a finding, a human can, and a row with no decider (a verifier refuted it) is left alone', () => {
  assert.deepEqual(decisionProblems({ decided_by: 'human' }, { dismissing: true }), [])
  assert.match(decisionProblems({ decided_by: 'assistant' }, { dismissing: true }).join('\n'), /^decided_by: .*dismiss.*user.*human/)
  assert.deepEqual(decisionProblems({}, { dismissing: true }), [], 'no decider, nothing to check: the verifier\'s refutations stay valid')
  const row = (extra) => ({ v: 3, ts: 't', change: 'c', source: 'spec-dual', round: 1, run_id: 'r', engine: 'claude', engines: ['claude'], severity: 'HIGH', category: 'design', title: 't', location: 'a.md', locations: [{ path: 'a.md' }], pattern: 'p', outcome: 'dismissed', ...extra })
  assert.deepEqual(validateHistoryRow(row({ decided_by: 'human', stance: 'overrode', note: 'chose: x' })), [])
  assert.deepEqual(validateHistoryRow(row({})), [], 'a verifier-refuted row has no decided_by')
  assert.match(validateHistoryRow(row({ decided_by: 'assistant' })).join('\n'), /decided_by: .*dismiss.*human/)
})

// --- roots: the workflow's finding ids a row stands for (more than one when engines' findings were folded), so a question's `ids` can be joined to its rows
test('roots is an optional non-empty list of non-empty strings; a row without it stays valid', () => {
  const row = (extra) => ({ v: 3, ts: 't', change: 'c', source: 'spec-dual', round: 1, run_id: 'r', engine: 'claude', engines: ['claude'], severity: 'HIGH', category: 'design', title: 't', location: 'a.md', locations: [{ path: 'a.md' }], pattern: 'p', outcome: 'fixed', ...extra })
  assert.ok(!HISTORY_ROW.required.includes('roots'))
  assert.deepEqual(validateHistoryRow(row({})), [])
  assert.deepEqual(validateHistoryRow(row({ roots: ['R1-4'] })), [])
  assert.deepEqual(validateHistoryRow(row({ roots: ['R1-4', 'R1-7'] })), [])
  for (const bad of ['R1-4', [], [''], ['R1-4', 7], [null]]) assert.match(validateHistoryRow(row({ roots: bad })).join('\n'), /roots/, JSON.stringify(bad))
})

// --- disposition: what the fixer (or the gate, or the stale tracker) judged about a finding, kept after the human decides so "bogus, then dismissed?" can be counted
test('disposition is optional, one of the workflow\'s seven, allowed on any outcome; a row without it stays valid', () => {
  assert.deepEqual(DISPOSITIONS, ['out-of-scope', 'contradicts-spec', 'new-mechanism', 'bogus', 'already-escalated', 'gate-regression', 'stale'])
  assert.ok(!HISTORY_ROW.required.includes('disposition'))
  const row = (extra) => ({ v: 3, ts: 't', change: 'c', source: 'spec-dual', round: 1, run_id: 'r', engine: 'claude', engines: ['claude'], severity: 'HIGH', category: 'design', title: 't', location: 'a.md', locations: [{ path: 'a.md' }], pattern: 'p', outcome: 'escalated', ...extra })
  assert.deepEqual(validateHistoryRow(row({})), [])
  for (const d of DISPOSITIONS) for (const outcome of ['escalated', 'fixed', 'dismissed', 'accepted']) assert.deepEqual(validateHistoryRow(row({ disposition: d, outcome, ...(outcome === 'escalated' ? {} : {}) })), [], `${d}/${outcome}`)
  for (const bad of ['maybe', '', 7, null]) assert.match(validateHistoryRow(row({ disposition: bad })).join('\n'), /disposition/, JSON.stringify(bad))
})

test('run_dir inside .agentic-reviewer/runs is accepted; elsewhere still refused', () => {
  const r = good(); r.run_dir = '/tmp/x/.agentic-reviewer/runs/r1'
  assert.ok(!validateReport(r, FILES).some((e) => /run_dir/.test(e)))
  r.run_dir = '/tmp/x/notes/r1'
  assert.ok(validateReport(r, FILES).some((e) => /run_dir: must be an absolute path/.test(e)))
})
test('run_dir under an absolute AGENTIC_REVIEWER_DIR runs/ is accepted', () => {
  const old = process.env.AGENTIC_REVIEWER_DIR
  try {
    process.env.AGENTIC_REVIEWER_DIR = '/tmp/custom-records'
    const r = good(); r.run_dir = '/tmp/custom-records/runs/r1'
    assert.ok(!validateReport(r, FILES).some((e) => /run_dir/.test(e)))
  } finally { if (old === undefined) delete process.env.AGENTIC_REVIEWER_DIR; else process.env.AGENTIC_REVIEWER_DIR = old }
})
