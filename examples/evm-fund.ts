import type { x402Client } from '@x402/core/client'
import { x402Fetch } from 'machine-fetch/adapters/x402'
import { evmFunder } from 'machine-fetch/funders/evm'
import type { EvmFunderOptions } from 'machine-fetch/interfaces/evm'

/** Adds trusted token metadata and exact-output routes to an existing x402 client. */
export function createEvmFundingFetch(client: x402Client, funding: EvmFunderOptions) {
  return x402Fetch(client, {
    funders: [evmFunder(funding)],
    policy: {
      maxPayment: { amount: '0.25', currency: 'USD' },
      maxSlippageBps: 50,
    },
  })
}
