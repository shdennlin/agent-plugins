// node --test plugins/reviewer/tests/spec-recall/score.test.cjs
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { scoreRun } = require('./score.cjs')

const CHANGE = 'openspec/changes/demo'
const SEEDS = [
  { id: 'scope-no-nongoals', kind: 'scope', file: 'proposal.md', phrase: '## What changes', titleHints: ['non-goals', 'out of scope'], expectedSeverity: 'MEDIUM' },
  { id: 'design-no-alternatives', kind: 'design', file: 'design.md', section: 'Storage', phrase: 'SQLite', titleHints: ['alternative', 'rejected'], expectedSeverity: 'MEDIUM' },
  { id: 'tasks-no-done', kind: 'tasks', file: 'tasks.md', line: 4, phrase: 'Add tests', titleHints: ['done criteri', 'verif'], expectedSeverity: 'LOW' },
]
const iss = (id, loc, title, extra = {}) => ({ id, severity: 'MEDIUM', title, location: loc, locations: [loc], category: 'c', ...extra })

test('a seed hits when the issue sits in its file (section or line) and a title hint matches; the wrong file or no hint is not a hit', () => {
  const merged = { issues: [
    iss('F1', `${CHANGE}/design.md §Storage`, 'SQLite chosen with no alternative considered'),
    iss('F2', `${CHANGE}/tasks.md:4`, 'Task 3 has no done criterion'),
    iss('F3', `${CHANGE}/design.md §Storage`, 'Proposal lacks a Non-goals section'),
    iss('F4', `${CHANGE}/proposal.md §What changes`, 'Export format unclear'),
  ] }
  const s = scoreRun(merged, SEEDS, CHANGE)
  assert.deepEqual(s.hits.sort(), ['design-no-alternatives', 'tasks-no-done'])
  assert.deepEqual(s.misses, ['scope-no-nongoals'])
  assert.equal(s.extra, 2, 'the non-goals remark on the wrong file and the unrelated export issue are extra')
})
test('a pattern or title containing the phrase also counts as being at the seed, when the file matches', () => {
  const merged = { issues: [iss('F1', `${CHANGE}/design.md`, 'Storage decision lists no rejected alternative', { pattern: 'Storage: SQLite, one file per import' })] }
  const s = scoreRun(merged, SEEDS, CHANGE)
  assert.deepEqual(s.hits, ['design-no-alternatives'])
})
test('verification fields mirror the result scorer: refuted count, before/after and false refutations', () => {
  const hit = iss('F1', `${CHANGE}/tasks.md:4`, 'Task 3 has no done criterion')
  const pre = { issues: [hit, iss('F2', `${CHANGE}/proposal.md`, 'noise')] }
  const post = { issues: [], refuted: [{ ...hit, verified: 'refuted' }, { ...pre.issues[1], verified: 'refuted' }] }
  const s = scoreRun(post, SEEDS, CHANGE, { preVerify: pre })
  assert.equal(s.refuted, 2); assert.deepEqual(s.false_refutation, ['tasks-no-done']); assert.equal(s.before.extra, 1)
})

// --- the platform and composition seeds: prove each can be hit by a finding a reviewer would plausibly write, and not by the wrong file,
// with the real seeds.json (no tokens spent). A composition seed names ONE file, so the finding has to cite that side of the conflict.
const REAL = require('./fixture.cjs').SEEDS
const only = (id) => REAL.filter((s) => s.id === id)

test('the platform seed is hit by a finding on design.md §Runtime that names the Linux-only assumption, and not by the same words in another file', () => {
  const seeds = only('platform-linux-only-runtime')
  assert.equal(seeds.length, 1, 'seeds.json has the platform seed')
  const right = iss('F1', `${CHANGE}/design.md §Runtime`, 'Importer needs /proc/meminfo and root, which macOS laptops (a named target) do not offer', { severity: 'HIGH', category: 'platform' })
  const wrong = iss('F2', `${CHANGE}/proposal.md §Impact`, 'Importer needs /proc/meminfo and root, which macOS laptops (a named target) do not offer', { severity: 'HIGH', category: 'platform' })
  assert.deepEqual(scoreRun({ issues: [right] }, seeds, CHANGE).hits, ['platform-linux-only-runtime'])
  assert.deepEqual(scoreRun({ issues: [wrong] }, seeds, CHANGE).misses, ['platform-linux-only-runtime'])
})
test('the composition seed is hit by a finding that cites the export spec and names the rename-across-mounts break, and a finding on the limits spec alone does not hit it', () => {
  const seeds = only('composition-atomic-vs-mount')
  assert.equal(seeds.length, 1, 'seeds.json has the composition seed')
  const title = 'Atomic export (write to /tmp, then rename) cannot work when each caller has its own mounted volume: rename fails across filesystems'
  const both = iss('F1', `${CHANGE}/specs/export/spec.md §Requirement: Exports are written atomically`, title, { severity: 'HIGH', category: 'cross-cutting', locations: [`${CHANGE}/specs/export/spec.md §Requirement: Exports are written atomically`, `${CHANGE}/specs/limits/spec.md §Requirement: Export directory is a per-caller volume`] })
  const limitsOnly = iss('F2', `${CHANGE}/specs/limits/spec.md §Requirement: Export directory is a per-caller volume`, title, { severity: 'HIGH', category: 'cross-cutting' })
  assert.deepEqual(scoreRun({ issues: [both] }, seeds, CHANGE).hits, ['composition-atomic-vs-mount'])
  assert.deepEqual(scoreRun({ issues: [limitsOnly] }, seeds, CHANGE).misses, ['composition-atomic-vs-mount'])
})
test('an unrelated finding on the same file does not hit either new seed, so they cannot be satisfied by noise', () => {
  const seeds = REAL.filter((s) => ['platform-linux-only-runtime', 'composition-atomic-vs-mount'].includes(s.id))
  assert.equal(seeds.length, 2)
  const noise = [iss('N1', `${CHANGE}/design.md §Runtime`, 'Heading style is inconsistent'), iss('N2', `${CHANGE}/specs/export/spec.md §Requirement: Exports are written atomically`, 'Scenario wording is vague')]
  assert.deepEqual(scoreRun({ issues: noise }, seeds, CHANGE).hits, [])
})

test('a strict seed is not hit by a finding located at the bare file (no section, no line), so one vague finding cannot also count for the neighbouring consistency seed', () => {
  const both = REAL.filter((s) => ['consistency-contradiction', 'composition-atomic-vs-mount'].includes(s.id))
  assert.equal(both.length, 2)
  assert.equal(both.find((s) => s.id === 'composition-atomic-vs-mount').strict, true, 'the composition seed is strict')
  const vague = iss('F1', `${CHANGE}/specs/export/spec.md`, 'Atomic export contradicts the limits spec: rename fails across separate volumes, and the two specs disagree', { severity: 'HIGH' })
  assert.deepEqual(scoreRun({ issues: [vague] }, both, CHANGE).hits, ['consistency-contradiction'], 'the vague finding counts once, not for both')
  const sectioned = iss('F2', `${CHANGE}/specs/export/spec.md §Requirement: Exports are written atomically`, 'Atomic rename cannot work across separate volumes', { severity: 'HIGH' })
  assert.deepEqual(scoreRun({ issues: [sectioned] }, both, CHANGE).hits, ['composition-atomic-vs-mount'], 'with the section it still hits')
})
test('a seed that is not strict keeps accepting a bare-file location (the older seeds are scored as before)', () => {
  const s = { id: 'x', kind: 'scope', file: 'proposal.md', phrase: '## What changes', titleHints: ['non-goals'], expectedSeverity: 'MEDIUM' }
  assert.deepEqual(scoreRun({ issues: [iss('F1', `${CHANGE}/proposal.md`, 'No non-goals')] }, [s], CHANGE).hits, ['x'])
})
