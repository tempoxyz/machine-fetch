/**
 * mppx integration: adapt an mppx client for `MachineFetch.create`, gate the signing of a host that
 * drives mppx itself (the mppx CLI, a wallet) with an extension, or normalize an mppx challenge.
 * @module
 */
import type { Challenge } from 'mppx'
import type { Mppx, Transport } from 'mppx/client'
import {
  type FromMppxOptions,
  fromMppx,
  type MppxClient,
  type MppxExtension,
  type MppxExtensionOptions,
  mppxExtension,
  mppxRequirement,
} from '../adapters/mppx.js'
import type {
  PaymentClient as PaymentClientBase,
  PaymentRequirement,
} from '../interfaces/payment.js'
import type * as Errors from './Errors.js'

export type {
  MppxAutoSwapOptions as AutoSwapOptions,
  MppxClient as Client,
  MppxExtension as Extension,
  MppxPreparation as Preparation,
} from '../adapters/mppx.js'
export type {
  DeferSwap as AutoSwapDefer,
  SpendLimit as AutoSwapSpendLimit,
  TempoAutoSwap as AutoSwap,
  TokenBalance as AutoSwapBalance,
} from '../funders/tempo.js'

/** The payment client {@link client} returns: a `Payment.Client` that pays through Mppx. */
export interface PaymentClient extends PaymentClientBase<unknown> {}

/**
 * Adapts an mppx client into a payment client for `MachineFetch.create`, reusing its methods,
 * transport, and raw fetch. mppx pays both MPP and x402 challenges: add the `evm` method for x402
 * offers on EVM chains. mppx does not expose its other create-time settings, so supply them again
 * in `options`; `maxPaymentRetries` defaults to 1, so one request signs once. The client supplies
 * Tempo auto-swap as its own funder: Tempo payments in pathUSD, USDC.e, or OUSD swap from the
 * others atomically when the wallet lacks the requested token; see `autoSwap`.
 *
 * Create the mppx client with `polyfill: false`. A polyfilled `globalThis.fetch` pays without
 * machine-fetch's limits, so this throws, and every request rejects, while any mppx wrapper
 * replaces `globalThis.fetch`.
 *
 * @example
 * ```ts
 * import { MachineFetch } from 'machine-fetch'
 * import { MppxFetch } from 'machine-fetch/mppx'
 * import { Mppx, tempo } from 'mppx/client'
 *
 * const mppx = Mppx.create({ methods: [tempo.charge({ account })], polyfill: false })
 * const fetchPaid = MachineFetch.create({
 *   client: MppxFetch.client(mppx),
 *   maxPayment: { value: '0.25', currency: 'USD' },
 * })
 * ```
 */
export const client: <
  const methods extends Mppx.Methods,
  const transport extends Transport.AnyTransport,
>(
  client: MppxClient<methods, transport>,
  options?: client.Options<methods, transport>,
) => PaymentClient = fromMppx

/** Types attached to {@link client}. */
export declare namespace client {
  /** mppx create-time settings the existing client does not expose. */
  type Options<
    methods extends Mppx.Methods = Mppx.Methods,
    transport extends Transport.AnyTransport = Transport.Transport,
  > = FromMppxOptions<methods, transport>
  /** Errors {@link client} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}

/**
 * Creates an extension that gates a host's own mppx signing (the mppx CLI, a wallet) with
 * machine-fetch policy and funders. Each payment uses the host's operation ID, or a random one,
 * and the host's signal, when it supplies one. Without `allowRepay`, one extension prepares at most
 * one payment per operation ID.
 *
 * Call `preparePayment` with the challenge mppx selected, then sign with the returned
 * `credentialContext`, and only if it resolved: a rejection means nothing may be signed. The payment
 * counts as settled (its authorization commits) once `preparePayment` returns, so stop if the
 * signal aborted in between, and never call it from mppx's `onChallengeReceived` or another event
 * listener: mppx ignores listener errors, so a policy rejection there would not stop signing.
 *
 * @example
 * ```ts
 * import { MppxFetch } from 'machine-fetch/mppx'
 * import { Mppx, tempo } from 'mppx/client'
 *
 * const mppx = Mppx.create({ methods: [tempo.charge({ account })], polyfill: false })
 * const extension = MppxFetch.extension({ maxPayment: { value: '0.25', currency: 'USD' } })
 *
 * const response = await mppx.rawFetch(url)
 * if (response.status === 402) {
 *   const payment = await mppx.preparePayment(response)
 *   const prepared = await extension.preparePayment({ challenge: payment.challenge, operationId })
 *   const credential = await payment.createCredential(prepared?.credentialContext as never)
 *   await mppx.rawFetch(url, { headers: { Authorization: credential } })
 * }
 * ```
 */
export const extension: (options?: extension.Options) => MppxExtension = mppxExtension

/** Types attached to {@link extension}. */
export declare namespace extension {
  /** Options for {@link extension}. */
  type Options = MppxExtensionOptions
  /** Errors {@link extension} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}

/** Normalizes an mppx challenge into the payment requirement policy and funders evaluate. */
export const requirement: (challenge: Challenge.Challenge) => PaymentRequirement = mppxRequirement
