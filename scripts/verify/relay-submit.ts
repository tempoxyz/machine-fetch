import assert from 'node:assert/strict'
import type { CrossChain, RelayProtocolRoute } from 'machine-fetch/cross-chain'
import type { Address, Hex } from 'viem'

/** The gas fields of a prepared transaction that bound what it can spend. */
export type PreparedGas = { gas?: bigint | undefined; maxFeePerGas?: bigint | undefined }

/** Sums the saved gas fees the source account pays in `asset` on the source network. */
export function gasBudget(
  limits: Pick<RelayProtocolRoute.Limits, 'fees'>,
  request: Pick<CrossChain.Request, 'from'>,
  asset: Address,
) {
  return limits.fees
    .filter(
      (fee) =>
        fee.kind === 'gas' &&
        fee.network === request.from.network &&
        fee.asset.toLowerCase() === asset.toLowerCase(),
    )
    .reduce((total, fee) => total + fee.amount, 0n)
}

/**
 * Prepares, bounds, and broadcasts one source transaction. Its highest fee must fit in what is left
 * of the saved gas fee, and the request must still be live after every await, so a transaction
 * prepared past the deadline or a cancellation is never reserved or sent.
 */
export async function sendBounded<Prepared extends PreparedGas>({
  prepare,
  cost,
  debit,
  budget,
  signal,
  reserve,
  send,
}: {
  prepare: () => Promise<Prepared>
  /** Highest fee the prepared transaction can pay, in the saved gas fee's atomic units. */
  cost: (prepared: Prepared) => Promise<bigint>
  /** Ledger debit for the fee in micro-USD; throws past the runner's per-call cap. */
  debit: (prepared: Prepared) => Promise<bigint>
  /** Unspent saved gas fee, reduced by each transaction this sends. */
  budget: { remaining: bigint }
  signal: AbortSignal
  reserve: (gasUsd: bigint) => void
  send: (prepared: Prepared) => Promise<Hex>
}) {
  const prepared = await prepare()
  assert((prepared.gas ?? 0n) > 0n && (prepared.maxFeePerGas ?? 0n) > 0n)
  const fee = await cost(prepared)
  assert(fee <= budget.remaining, 'GAS_EXCEEDS_QUOTE')
  const gasUsd = await debit(prepared)
  signal.throwIfAborted()
  budget.remaining -= fee
  reserve(gasUsd)
  return { hash: await send(prepared), gasUsd }
}
