import type { x402Client } from '@x402/core/client'
import { type FromX402Options, fromX402 } from '../../src/adapters/x402.js'
import { machineFetch } from '../../src/core/machine-fetch.js'
import type { MachineFetch, MachineFetchOptions } from '../../src/interfaces/payment.js'

/** A paid Fetch function over an x402 client: `MachineFetch.create({ client: X402Fetch.client(x402, { fetch }), ...options })`. */
export function x402PaidFetch(
  client: x402Client,
  options: MachineFetchOptions & FromX402Options = {},
): MachineFetch {
  const { fetch, ...core } = options
  return machineFetch({ ...core, client: fromX402(client, { fetch }) })
}
