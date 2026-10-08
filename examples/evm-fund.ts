import type { x402Client } from '@x402/core/client'
import { x402Fetch } from 'machine-fetch/adapters/x402'
import { evmFund } from 'machine-fetch/funders/evm'
import type { EvmFundOptions } from 'machine-fetch/interfaces/evm'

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
