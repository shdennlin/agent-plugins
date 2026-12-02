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

test('only the verify paragraph and the list under it count: a task line that merely mentions a test or make is not its verification', () => {
  const v = extractVerification('- [ ] 1.1 Add `make lint` to CI and write tests for the parser.\n  - the parser rejects empty input;\n  Verify with `make test`:\n  - `TestParser_Empty` fails before the change;\n  - `TestParser_Ok` passes.\n  The helper is renamed.\n  - not part of the check\n')
  assert.equal(v['1.1'], 'Verify with `make test`:\n- `TestParser_Empty` fails before the change;\n- `TestParser_Ok` passes.')
})

test('in a long one-line task only the sentences that say how it is checked count', () => {
  const v = extractVerification('- [ ] 1.1 Rewrite the deploy script so it reads the env file. Keep the old flags working. Verify with `make e2e` that a stack comes up. Update the docs.\n')
  assert.equal(v['1.1'], 'Verify with `make e2e` that a stack comes up.')
})

test('a "Verification:" label keeps the sentence it introduces', () => {
  const v = extractVerification('- [ ] 1.2 Wire the client. Verification: `make check` passes and the trace has a release label. Then tidy up.\n')
  assert.equal(v['1.2'], 'Verification: `make check` passes and the trace has a release label.')
})
