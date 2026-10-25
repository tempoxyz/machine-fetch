import type { x402Client } from '@x402/core/client'
import { MachineFetch } from 'machine-fetch'
import { EvmFunder } from 'machine-fetch/evm'
import { X402Fetch } from 'machine-fetch/x402'

/** Adds trusted token metadata and exact-output routes to an existing x402 client. */
export function createEvmFundingFetch(client: x402Client, funding: EvmFunder.create.Options) {
  return MachineFetch.create({
    client: X402Fetch.client(client),
    funders: [EvmFunder.create(funding)],
    maxPayment: { value: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
  })
}
