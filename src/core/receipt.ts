import type { FundingReceipt } from '../interfaces/funder.js'

/** Receipt for a payment asset that was already held. */
export function availableReceipt(network: string, asset: string, amount: bigint): FundingReceipt {
  return Object.freeze({ status: 'available', network, assetOut: asset, amountOut: amount })
}

/** Receipt for an acquisition; `amountIn` appears only when actual spend was reported. */
export function acquiredReceipt(
  acquisition: Readonly<{
    route: string
    network: string
    assetIn: string
    assetOut: string
    amountOut: bigint
    quotedAmountIn: bigint
    amountIn?: bigint | undefined
    reference?: string | undefined
  }>,
): FundingReceipt {
  return Object.freeze({
    route: acquisition.route,
    status: 'acquired',
    network: acquisition.network,
    assetIn: acquisition.assetIn,
    quotedAmountIn: acquisition.quotedAmountIn,
    ...(acquisition.amountIn !== undefined ? { amountIn: acquisition.amountIn } : {}),
    assetOut: acquisition.assetOut,
    amountOut: acquisition.amountOut,
    ...(acquisition.reference ? { reference: acquisition.reference } : {}),
  })
}
