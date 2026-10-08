import { expect, test } from 'vitest'
import { errorSummary } from './relay-diagnostics.js'

test('preserves safe nested error categories without messages or stacks', () => {
  const cause = Object.assign(new Error('private payload'), {
    name: 'HttpRequestError',
    code: 'ECONNRESET',
  })
  const error = Object.assign(new Error('secret signature', { cause }), {
    name: 'RelayReconciliationError',
  })
  expect(errorSummary(error)).toEqual([
    { name: 'RelayReconciliationError' },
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
