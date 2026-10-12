import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { read, save } from './store.js'

/** One maximum debit in micro-USD, persisted before signing and never released automatically. */
export type Reservation = { id: number; case: string; maximumDebit: string }

/** Cumulative debit ledger shared by every funded runner. Amounts are micro-USD strings. */
export type Ledger = { limit: string; reservations: Reservation[] }

/** Ledger file beside the wallet registry. */
export const ledgerFileName = 'mainnet-ledger.json'

/** Cumulative cap of a new ledger: $1. */
export const defaultLimit = 1_000_000n

/** Highest cumulative cap a run may set: $4.99. */
export const maximumLimit = 4_990_000n

/**
 * Loads the shared ledger, or starts an empty one at {@link defaultLimit}. A requested limit
 * replaces the recorded one for this run and is persisted with the next reservation. Existing
 * reservations always count against the limit.
 */
export function loadLedger(file: string, requestedLimit?: string): Ledger {
  const ledger: Ledger = existsSync(file)
    ? read<Ledger>(file)
    : { limit: defaultLimit.toString(), reservations: [] }
  const limit = BigInt(requestedLimit ?? ledger.limit)
  assert(limit > 0n && limit <= maximumLimit, 'Total limit must be at most $4.99')
  return { ...ledger, limit: limit.toString() }
}

/** Sums every recorded maximum debit. */
export function reservedTotal(ledger: Ledger) {
  return ledger.reservations.reduce((sum, entry) => sum + BigInt(entry.maximumDebit), 0n)
}

/** Throws unless the ledger can absorb another maximum debit. */
export function assertCapacity(ledger: Ledger, amount: bigint) {
  assert(amount >= 0n)
  assert(reservedTotal(ledger) + amount <= BigInt(ledger.limit), 'BUDGET_EXHAUSTED')
}

/** Records and atomically persists a maximum debit for a case; returns the new reserved total. */
export function reserveDebit(file: string, ledger: Ledger, caseId: string, amount: bigint) {
  assertCapacity(ledger, amount)
  ledger.reservations.push({
    id: ledger.reservations.length + 1,
    case: caseId,
    maximumDebit: amount.toString(),
  })
  save(file, ledger)
  return reservedTotal(ledger)
}

/**
 * Native gas valuation: $10,000/ETH in micro-USD. Deliberately high, so a whole native balance
 * bounds Base execution and L1 data fees together; the run lock prevents concurrent funding.
 */
export const nativeMicroUsdPerEth = 10_000_000_000n

const ceilDiv = (value: bigint, divisor: bigint) => (value + divisor - 1n) / divisor

/** Converts a Tempo fee bound (gas times 18-decimal fee per gas) to micro-USD, rounding up. */
export function tempoFeeMicroUsd(gas: bigint, maxFeePerGas: bigint) {
  return ceilDiv(gas * maxFeePerGas, 10n ** 12n)
}

/** Values a native balance in wei at {@link nativeMicroUsdPerEth}, rounding up. */
export function nativeFeeMicroUsd(wei: bigint) {
  return ceilDiv(wei * nativeMicroUsdPerEth, 10n ** 18n)
}
