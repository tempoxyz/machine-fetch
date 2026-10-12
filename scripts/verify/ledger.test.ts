import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import {
  assertCapacity,
  type Ledger,
  ledgerFileName,
  loadLedger,
  nativeFeeMicroUsd,
  reserveDebit,
  reservedTotal,
  tempoFeeMicroUsd,
} from './ledger.js'
import { read, save } from './store.js'

let root: string
let file: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verification-ledger-'))
  file = join(root, ledgerFileName)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const reservations = [
  { id: 1, case: 'base-merchant-gas', maximumDebit: '32598' },
  { id: 2, case: 'OUSD direct GET', maximumDebit: '10422' },
]

test.each([
  { name: 'new ledger', recorded: undefined, requested: undefined, limit: '1000000' },
  {
    name: 'new ledger with a raised limit',
    recorded: undefined,
    requested: '4990000',
    limit: '4990000',
  },
  // A limit raised by one runner must not stop the other runner from loading the ledger.
  {
    name: 'limit raised by an earlier run',
    recorded: '4990000',
    requested: undefined,
    limit: '4990000',
  },
  {
    name: 'requested limit replaces recorded',
    recorded: '1000000',
    requested: '2000000',
    limit: '2000000',
  },
  {
    name: 'requested limit can be lowered',
    recorded: '4990000',
    requested: '1000000',
    limit: '1000000',
  },
])('loads $name', ({ recorded, requested, limit }) => {
  if (recorded) save(file, { limit: recorded, reservations })
  const ledger = loadLedger(file, requested)
  expect(ledger).toEqual({ limit, reservations: recorded ? reservations : [] })
})

test.each(['0', '-1', '4990001', ''])('rejects limit %j', (requested) => {
  expect(() => loadLedger(file, requested)).toThrow('at most $4.99')
})

test('rejects an out-of-range recorded limit', () => {
  save(file, { limit: '5000000', reservations: [] })
  expect(() => loadLedger(file)).toThrow('at most $4.99')
})

test.each([
  { entries: [], total: 0n },
  { entries: reservations.slice(0, 1), total: 32598n },
  { entries: reservations, total: 43020n },
])('sums $entries.length reservations to $total', ({ entries, total }) => {
  expect(reservedTotal({ limit: '1000000', reservations: entries })).toBe(total)
})

test.each([
  { amount: 0n, ok: true },
  { amount: 956980n, ok: true },
  { amount: 956981n, ok: false },
  { amount: -1n, ok: false },
])('capacity for $amount after existing reservations: $ok', ({ amount, ok }) => {
  const ledger: Ledger = { limit: '1000000', reservations }
  if (ok) expect(() => assertCapacity(ledger, amount)).not.toThrow()
  else expect(() => assertCapacity(ledger, amount)).toThrow()
})

test('persists sequential reservations privately before returning the new total', () => {
  const ledger = loadLedger(file, '50000')
  expect(reserveDebit(file, ledger, 'tempo-to-base-ousd', 30000n)).toBe(30000n)
  expect(reserveDebit(file, ledger, 'OUSD direct POST', 20000n)).toBe(50000n)
  expect(read(file)).toEqual({
    limit: '50000',
    reservations: [
      { id: 1, case: 'tempo-to-base-ousd', maximumDebit: '30000' },
      { id: 2, case: 'OUSD direct POST', maximumDebit: '20000' },
    ],
  })
  expect(statSync(file).mode & 0o777).toBe(0o600)
})

test('an exhausted budget neither records nor persists the reservation', () => {
  const ledger = loadLedger(file, '50000')
  reserveDebit(file, ledger, 'tempo-to-base-ousd', 40000n)
  expect(() => reserveDebit(file, ledger, 'mppx-relay-payment', 10001n)).toThrow('BUDGET_EXHAUSTED')
  expect(ledger.reservations).toHaveLength(1)
  expect(read<Ledger>(file).reservations).toHaveLength(1)
})

test.each([
  { gas: 0n, maxFeePerGas: 0n, microUsd: 0n },
  { gas: 1n, maxFeePerGas: 1n, microUsd: 1n },
  { gas: 1n, maxFeePerGas: 10n ** 12n, microUsd: 1n },
  { gas: 1n, maxFeePerGas: 10n ** 12n + 1n, microUsd: 2n },
  { gas: 50_000n, maxFeePerGas: 20_000_000_000n, microUsd: 1_000n },
])(
  'Tempo fee $gas x $maxFeePerGas rounds up to $microUsd micro-USD',
  ({ gas, maxFeePerGas, microUsd }) => {
    expect(tempoFeeMicroUsd(gas, maxFeePerGas)).toBe(microUsd)
  },
)

test.each([
  { wei: 0n, microUsd: 0n },
  { wei: 1n, microUsd: 1n },
  { wei: 1_000_000_000_000n, microUsd: 10_000n },
  { wei: 10n ** 18n, microUsd: 10_000_000_000n },
])('native balance $wei wei is valued at $microUsd micro-USD', ({ wei, microUsd }) => {
  expect(nativeFeeMicroUsd(wei)).toBe(microUsd)
})
