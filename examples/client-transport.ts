import type { x402Client } from '@x402/core/client'
import { MachineFetch } from 'machine-fetch'
import { X402Fetch } from 'machine-fetch/x402'
import { usdc } from 'viem/tokens'

/** Wraps an existing client with an application transport; dispose after outstanding work finishes. */
export function createClientTransport(client: x402Client, fetch: typeof globalThis.fetch) {
  return MachineFetch.create({
    client: X402Fetch.client(client, { fetch }),
    // USDC's configured metadata lets a USD limit check it; unknown assets are rejected.
    maxPayment: { value: '0.10', currency: 'USD' },
    tokens: [usdc],
  })
}
