import type { x402Client } from '@x402/core/client'
import { x402Fetch } from 'machine-fetch/adapters/x402'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

/** Wraps an existing client with an application transport; dispose after outstanding work finishes. */
export function createClientTransport(client: x402Client, fetch: typeof globalThis.fetch) {
  return x402Fetch(client, {
    fetch,
    // $0.10 of Base USDC; payments in any other asset are rejected.
    policy: {
      maxPayment: [
        { network: `eip155:${base.id}`, asset: usdc.addresses[base.id], amount: 100_000n },
      ],
    },
  })
}
