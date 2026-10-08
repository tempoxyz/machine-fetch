import type { x402Client } from '@x402/core/client'
import { x402Fetch } from 'machine-fetch/adapters/x402'

/** Wraps an existing client with an application transport; dispose after outstanding work finishes. */
export function createClientTransport(client: x402Client, fetch: typeof globalThis.fetch) {
  return x402Fetch(client, { fetch, policy: { maxPayment: 100_000n } })
}
