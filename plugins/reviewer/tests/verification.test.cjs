// node --test plugins/reviewer/tests/verification.test.cjs — scripts/verification.cjs (what each task says it is verified by, before and after a run)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { extractVerification, diffVerification } = require('../scripts/verification.cjs')

const TASKS = `Depends on change 01.

## 1. API contract

- [x] 1.1 Core-API copies the grounding into typed proto fields.
  - \`report.proto\` defines \`message ToolConfirmation\`.
  - **Proto regeneration required.**

  Verify: the proto is checked by compiling it.
  - \`cd central && make proto\` succeeds.

## 2. Core-API

- [ ] 2.1 [after: 1.1] The payload builder fills the three fields.
  - it keeps at most 3 confirmations;
  Verify with \`cd core-api && make test\`, including \`TestCorrelatedToolResult_CarriesConfirmations\`.
- [ ] 2.2 Rename the helper.
`

test('each task maps to the lines that say how it is verified; a task with none maps to an empty string', () => {
  const v = extractVerification(TASKS)
  assert.deepEqual(Object.keys(v), ['1.1', '2.1', '2.2'])
  assert.match(v['1.1'], /Verify: the proto is checked by compiling it\./)
  assert.match(v['1.1'], /make proto/)
  assert.doesNotMatch(v['1.1'], /ToolConfirmation/)
  assert.match(v['2.1'], /make test/)
  assert.doesNotMatch(v['2.1'], /at most 3/)
  assert.equal(v['2.2'], '')
})

test('the diff names every task whose verification text changed, appeared or went away', () => {
  const before = extractVerification(TASKS)
  const after = extractVerification(TASKS
    .replace('`cd central && make proto` succeeds.', '`cd central && make proto` runs.')
    .replace('- [ ] 2.2 Rename the helper.\n', '- [ ] 2.3 Add a log line. Verify with `make test`.\n'))
  assert.deepEqual(diffVerification(before, after), [
    { task: '1.1', before: before['1.1'], after: after['1.1'] },
    { task: '2.2', before: '', after: null },
    { task: '2.3', before: null, after: after['2.3'] },
  ])
  assert.deepEqual(diffVerification(before, before), [])
})

test('no tasks.md text gives an empty map', () => {
  assert.deepEqual(extractVerification(''), {})
  assert.deepEqual(extractVerification(null), {})
})

test('a heading ends a task: a verifying line under a later heading belongs to no task', () => {
  const v = extractVerification('- [ ] 1.1 Do it.\n\n## Notes\nRun `make test` at the end of the change.\n')
  assert.equal(v['1.1'], '')
})
