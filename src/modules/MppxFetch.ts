/**
 * Paid Fetch for Mppx, which pays both MPP and x402 challenges.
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
  type MppxFetchOptions,
  mppxExtension,
  mppxFetch,
  mppxRequirement,
} from '../adapters/mppx.js'
import type { MachineFetch, PaymentClient, PaymentRequirement } from '../interfaces/payment.js'
import type * as Errors from './Errors.js'

export type {
  MppxClient as Client,
  MppxExtension as Extension,
  MppxPreparation as Preparation,
} from '../adapters/mppx.js'

/**
 * Creates a paid Fetch function from Mppx methods plus machine-fetch funders and policy.
 *
 * @example
 * ```ts
 * import { MppxFetch } from 'machine-fetch/mppx'
 * import { tempo } from 'mppx/client'
 *
 * const fetchPaid = MppxFetch.create({
 *   methods: [tempo({ account })],
 *   policy: { maxPayment: { amount: '0.25', currency: 'USD' } },
 * })
 * ```
 */
export const create: <
  const methods extends Mppx.Methods,
  const transport extends Transport.AnyTransport = Transport.Transport,
>(
  options: create.Options<methods, transport>,
) => MachineFetch = mppxFetch

export declare namespace create {
  /** Options for {@link create}: Mppx's own options, minus `onChallenge` and `polyfill`, plus machine-fetch's. */
  type Options<
    methods extends Mppx.Methods = Mppx.Methods,
    transport extends Transport.AnyTransport = Transport.Transport,
  > = MppxFetchOptions<methods, transport>
  /** Errors {@link create} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}

/**
 * Adapts an existing Mppx client into a payment client for `MachineFetch.create`, reusing its
 * methods, transport, and raw fetch. Mppx does not expose its other create-time settings, so supply
 * them again in `options`.
 */
export const client: <
  const methods extends Mppx.Methods,
  const transport extends Transport.AnyTransport,
>(
  client: MppxClient<methods, transport>,
  options?: client.Options<methods, transport>,
) => PaymentClient<unknown> = fromMppx

export declare namespace client {
  /** Mppx create-time settings the existing client does not expose. */
  type Options<
    methods extends Mppx.Methods = Mppx.Methods,
    transport extends Transport.AnyTransport = Transport.Transport,
  > = FromMppxOptions<methods, transport>
}

/**
 * Creates an Mppx CLI extension backed by machine-fetch policy and funders. Each payment uses the
 * host's operation ID, or a random one, and the host's signal, when it supplies one.
 */
export const extension: (options?: extension.Options) => MppxExtension = mppxExtension

export declare namespace extension {
  /** Options for {@link extension}. */
  type Options = MppxExtensionOptions
  /** Errors {@link extension} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}

/** Normalizes an Mppx challenge into the payment requirement policy and funders evaluate. */
export const requirement: (challenge: Challenge.Challenge) => PaymentRequirement = mppxRequirement
