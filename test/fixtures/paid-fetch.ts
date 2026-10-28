import type { x402Client } from '@x402/core/client'
import { Mppx, type Transport } from 'mppx/client'
import { type FromMppxOptions, fromMppx } from '../../src/adapters/mppx.js'
import { type FromX402Options, fromX402 } from '../../src/adapters/x402.js'
import { machineFetch } from '../../src/core/machine-fetch.js'
import type { MachineFetch, MachineFetchOptions } from '../../src/interfaces/payment.js'

/** Options of {@link mppxPaidFetch}: an mppx client's settings plus machine-fetch's. */
export type MppxPaidFetchOptions<
  methods extends Mppx.Methods = Mppx.Methods,
  transport extends Transport.AnyTransport = Transport.Transport,
> = Readonly<
  Omit<Mppx.create.Config<methods, transport>, 'onChallenge' | 'polyfill'> &
    FromMppxOptions<methods, transport> &
    MachineFetchOptions<unknown>
>

/** mppx's identity setting: `identity` since mppx 0.16, `attestation` before; the fixture forwards either. */
type IdentityOptions = Readonly<{ attestation?: unknown; identity?: unknown }>

/**
 * A paid Fetch function over a fresh unpolyfilled mppx client, built the way integrators do:
 * `MachineFetch.create({ client: MppxFetch.client(mppx, settings), ...options })`.
 */
export function mppxPaidFetch<
  const methods extends Mppx.Methods,
  const transport extends Transport.AnyTransport = Transport.Transport,
>(options: MppxPaidFetchOptions<methods, transport>): MachineFetch {
  const {
    acceptPaymentPolicy,
    attestation,
    identity,
    autoSwap,
    fetch,
    maxPaymentRetries,
    methods,
    orderChallenges,
    paymentPreferences,
    transport,
    ...core
  } = options as unknown as MppxPaidFetchOptions & IdentityOptions
  const mppx = Mppx.create({
    methods,
    polyfill: false,
    ...(fetch ? { fetch } : {}),
    ...(transport ? { transport } : {}),
  })
  const settings = Object.fromEntries(
    Object.entries({
      acceptPaymentPolicy,
      attestation,
      identity,
      autoSwap,
      maxPaymentRetries,
      orderChallenges,
      paymentPreferences,
    }).filter(([, value]) => value !== undefined),
  )
  return machineFetch({ ...core, client: fromMppx(mppx, settings) })
}

/** A paid Fetch function over an x402 client: `MachineFetch.create({ client: X402Fetch.client(x402, { fetch }), ...options })`. */
export function x402PaidFetch(
  client: x402Client,
  options: MachineFetchOptions & FromX402Options = {},
): MachineFetch {
  const { fetch, ...core } = options
  return machineFetch({ ...core, client: fromX402(client, { fetch }) })
}
