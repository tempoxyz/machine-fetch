import type { FundingReceipt } from '../interfaces/funder.js'

/** Receipt for a payment asset that was already held. */
export function availableReceipt(network: string, asset: string, amount: bigint): FundingReceipt {
  return Object.freeze({ status: 'available', network, assetOut: asset, amountOut: amount })
}

/** Receipt for an acquisition; provider-managed routes keep their quote as the estimate. */
export function acquiredReceipt(
  acquisition: Readonly<{
    route: Readonly<{ name: string; executionMode?: 'bounded' | 'provider-managed' | undefined }>
    network: string
    assetIn: string
    assetOut: string
    amountOut: bigint
    quotedAmountIn: bigint
    /** Actual input reported by the provider after completion. */
    amountIn?: bigint | undefined
    reference?: string | undefined
  }>,
): FundingReceipt {
  const { route, quotedAmountIn } = acquisition
  return Object.freeze({
    route: route.name,
    status: 'acquired',
    network: acquisition.network,
    assetIn: acquisition.assetIn,
    amountIn: acquisition.amountIn ?? quotedAmountIn,
    ...(route.executionMode === 'provider-managed' ? { estimatedAmountIn: quotedAmountIn } : {}),
    assetOut: acquisition.assetOut,
    amountOut: acquisition.amountOut,
    ...(acquisition.reference ? { reference: acquisition.reference } : {}),
  })
}
