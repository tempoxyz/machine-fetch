import { expect, test } from 'vitest'
import { errorSummary } from './relay-diagnostics.js'

test('preserves safe nested error categories without messages or stacks', () => {
  const cause = Object.assign(new Error('private payload'), {
    name: 'HttpRequestError',
    code: 'ECONNRESET',
  })
  const error = Object.assign(new Error('secret signature', { cause }), {
    name: 'Funder.FundingRecoveryError',
  })
  expect(errorSummary(error)).toEqual([
    { name: 'Funder.FundingRecoveryError' },
    { name: 'HttpRequestError', code: 'ECONNRESET' },
  ])
})
test.each(['secret', { message: 'secret' }, null])(
  'does not serialize non-error payloads',
  (value) => {
    expect(errorSummary(value)).toEqual([{ name: 'UnknownError' }])
  },
)
test('redacts unknown names and codes and terminates cyclic causes', () => {
  const error = Object.assign(new Error('secret'), { name: 'private key', code: 'private token' })
  error.cause = error
  expect(errorSummary(error)).toEqual([{ name: 'UnrecognizedError' }])
})
test.each([
  ['ContractFunctionRevertedError', 'ContractFunctionRevertedError'],
  ['HttpRequestError', 'HttpRequestError'],
])('distinguishes a read-only contract %s cause', (causeName, expected) => {
  const cause = Object.assign(new Error('revert data'), { name: causeName })
  const error = Object.assign(new Error('call failed', { cause }), {
    name: 'ContractFunctionExecutionError',
  })
  expect(errorSummary(error)).toEqual([
    { name: 'ContractFunctionExecutionError' },
    { name: expected },
  ])
})
