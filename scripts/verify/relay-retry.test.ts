import { expect, test } from 'vitest'
import {
  canRecoverLegacyAuthorization,
  canResumeFunding,
  canRetryValidation,
} from './relay-retry.js'

const clean = {
  status: 'FAIL',
  phase: 'validate-quote',
  hasOperation: false,
  hasReservation: false,
  hasTransaction: false,
}
test('allows a validation-only failure with no submission evidence', () => {
  expect(canRetryValidation(clean)).toBe(true)
})
test.each([
  { hasOperation: true },
  { hasReservation: true },
  { hasTransaction: true },
  { status: 'RUNNING' },
  { phase: 'submit-source-transaction' },
  { phase: undefined },
])('blocks an ambiguous or submitted case: %j', (change) => {
  expect(canRetryValidation({ ...clean, ...change })).toBe(false)
})

test('resumes funding only when every reservation matches a source transaction', () => {
  const input = {
    name: 'mppx-relay-payment',
    status: 'FAIL',
    phase: 'poll-relay-status',
    hasOperation: true,
    authorizationCount: 0,
    reservationDebits: [422n, 32598n],
    sourceDebits: [422n, 32598n],
  }
  expect(canResumeFunding(input)).toBe(true)
  expect(
    canResumeFunding({ ...input, reservationDebits: [...input.reservationDebits, 10000n] }),
  ).toBe(false)
  expect(canResumeFunding({ ...input, sourceDebits: [] })).toBe(false)
  expect(canResumeFunding({ ...input, phase: 'paid-fetch' })).toBe(false)
  expect(canResumeFunding({ ...input, name: 'base-merchant-gas' })).toBe(false)
  expect(canResumeFunding({ ...input, sourceDebits: [422n, 1n] })).toBe(false)
})

test('legacy authorization recovery rejects additional spending or attempts', () => {
  const input = {
    name: 'mppx-relay-payment',
    status: 'FAIL',
    phase: 'authorize-payment',
    reservationDebits: [422n, 32598n, 10000n],
    sourceDebits: [422n, 32598n],
    authorizationCount: 1,
  }
  expect(canRecoverLegacyAuthorization(input)).toBe(true)
  expect(canRecoverLegacyAuthorization({ ...input, authorizationCount: 2 })).toBe(false)
  expect(
    canRecoverLegacyAuthorization({
      ...input,
      reservationDebits: [...input.reservationDebits, 50n],
    }),
  ).toBe(false)
  expect(canRecoverLegacyAuthorization({ ...input, phase: 'verify-paid-http-response' })).toBe(
    false,
  )
  expect(canRecoverLegacyAuthorization({ ...input, name: 'x402-relay-payment' })).toBe(false)
})

const ambiguous = {
  name: 'mppx-relay-payment',
  status: 'FAIL',
  phase: 'submit-source-transaction',
  hasOperation: true,
  authorizationCount: 0,
  reservationDebits: [422n, 32598n],
  sourceDebits: [422n],
}
test.each(['mppx-relay-payment', 'x402-relay-payment'])(
  'reconciles %s when the broadcast response is lost',
  (name) => {
    expect(canResumeFunding({ ...ambiguous, name })).toBe(true)
    expect(
      canResumeFunding({ ...ambiguous, name, sourceDebits: [], reservationDebits: [32598n] }),
    ).toBe(true)
    expect(canResumeFunding({ ...ambiguous, name, status: 'RUNNING' })).toBe(true)
  },
)
test.each([
  { hasOperation: false },
  { authorizationCount: 1 },
  { reservationDebits: [] },
  { reservationDebits: [422n, 32598n, 10000n] },
  { sourceDebits: [1n] },
  { phase: 'authorize-payment' },
  { status: 'PASS' },
])('blocks unsafe ambiguous recovery case %#', (change) => {
  expect(canResumeFunding({ ...ambiguous, ...change })).toBe(false)
})
