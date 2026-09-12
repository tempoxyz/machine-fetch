import type { x402Client } from '@x402/core/client'
import { type EvmFundOptions, evmFund } from 'machine-fetch/evm'
import { x402Fetch } from 'machine-fetch/x402'

/** Adds trusted token metadata and exact-output routes to an existing x402 client. */
export function createEvmFundingFetch(client: x402Client, funding: EvmFundOptions) {
  return x402Fetch(client, {
    funders: [evmFund(funding)],
    policy: {
      maxPayment: { amount: '0.25', currency: 'USD' },
      maxSlippageBps: 50,
    },
  })
}
