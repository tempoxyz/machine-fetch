import type { x402Client } from '@x402/core/client'
import { EvmFunder } from 'machine-fetch/evm'
import { X402Fetch } from 'machine-fetch/x402'

/** Adds trusted token metadata and exact-output routes to an existing x402 client. */
export function createEvmFundingFetch(client: x402Client, funding: EvmFunder.create.Options) {
  return X402Fetch.from(client, {
    funders: [EvmFunder.create(funding)],
    policy: {
      maxPayment: { amount: '0.25', currency: 'USD' },
      maxSlippageBps: 50,
    },
  })
}
