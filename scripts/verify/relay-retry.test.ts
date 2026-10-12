import { expect, test } from 'vitest'
import { canResumeFunding, canRetryCase, canUseRunDirectory } from './relay-retry.js'

const clean = { hasOperation: false, hasReservation: false, hasTransaction: false }
test.each([
  { status: 'FAIL', evidence: {}, retry: true },
  { status: 'RUNNING', evidence: {}, retry: true },
  { status: 'BLOCKED', evidence: {}, retry: true },
  { status: undefined, evidence: {}, retry: false },
  { status: 'PASS', evidence: {}, retry: false },
  { status: 'FAIL', evidence: { hasOperation: true }, retry: false },
  { status: 'FAIL', evidence: { hasReservation: true }, retry: false },
  { status: 'FAIL', evidence: { hasTransaction: true }, retry: false },
  { status: 'RUNNING', evidence: { hasOperation: true }, retry: false },
  { status: 'RUNNING', evidence: { hasReservation: true }, retry: false },
  { status: 'RUNNING', evidence: { hasTransaction: true }, retry: false },
])('retry $status with evidence $evidence: $retry', ({ status, evidence, retry }) => {
  expect(canRetryCase({ status, ...clean, ...evidence })).toBe(retry)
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

const fundedCases = ['base-merchant-gas', 'mppx-relay-payment']
test.each([
  { name: 'no reservations', recordedCases: [], reservedCases: [], allowed: true },
  {
    name: 'read-only reservations',
    recordedCases: [],
    reservedCases: ['OUSD direct GET'],
    allowed: true,
  },
  {
    name: 'every funded reservation recorded',
    recordedCases: ['mppx-relay-payment', 'base-merchant-gas'],
    reservedCases: ['mppx-relay-payment', 'base-merchant-gas'],
    allowed: true,
  },
  {
    name: 'empty or fresh directory',
    recordedCases: [],
    reservedCases: ['OUSD direct GET', 'base-merchant-gas'],
    allowed: false,
  },
  {
    name: 'unrelated directory with other cases',
    recordedCases: ['OUSD direct GET'],
    reservedCases: ['mppx-relay-payment'],
    allowed: false,
  },
])('run directory with $name: $allowed', ({ name: _name, allowed, ...input }) => {
  expect(canUseRunDirectory({ ...input, fundedCases })).toBe(allowed)
})
