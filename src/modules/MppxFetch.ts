/**
 * mppx integration: create a paid Fetch function from mppx methods, adapt an existing mppx client,
 * extend the mppx CLI, or normalize an mppx challenge.
 * @module
 */
import type { Challenge } from 'mppx'
import type { Mppx, Transport } from 'mppx/client'
import {
  type FromMppxOptions,
  fromMppx,
  type MppxClient,
  type MppxCreateCredentialOptions,
  type MppxCredentialClient,
  type MppxExtension,
  type MppxExtensionOptions,
  type MppxFetchOptions,
  mppxCreateCredential,
  mppxExtension,
  mppxFetch,
  mppxRequirement,
} from '../adapters/mppx.js'
import type {
  MachineFetch,
  PaymentClient as PaymentClientBase,
  PaymentRequirement,
} from '../interfaces/payment.js'
import type * as Errors from './Errors.js'
import type * as Funder from './Funder.js'
import type * as Policy from './Policy.js'

export type {
  MppxAutoSwapOptions as AutoSwapOptions,
  MppxClient as Client,
  MppxCredentialClient as CredentialClient,
  MppxExtension as Extension,
  MppxPreparation as Preparation,
} from '../adapters/mppx.js'
export type {
  DeferSwap as AutoSwapDefer,
  SpendLimit as AutoSwapSpendLimit,
  TempoAutoSwap as AutoSwap,
  TokenBalance as AutoSwapBalance,
} from '../funders/tempo.js'
export type { MachineFetch } from '../interfaces/payment.js'

/** The payment client {@link client} returns: a `Payment.Client` that pays through Mppx. */
export interface PaymentClient extends PaymentClientBase<unknown> {}

/**
 * Creates a paid Fetch function from mppx methods plus machine-fetch funders and policy. mppx pays
 * both MPP and x402 challenges: add the `evm` method for x402 offers on EVM chains. Tempo payments
 * in pathUSD, USDC.e, or OUSD swap from the others atomically when the wallet lacks the requested
 * token; see `autoSwap`.
 *
 * @example
 * ```ts
 * import { MppxFetch } from 'machine-fetch/mppx'
 * import { evm, tempo } from 'mppx/client'
 *
 * const fetchPaid = MppxFetch.create({
 *   methods: [tempo.charge({ account }), evm({ account })],
 *   maxPayment: { value: '0.25', currency: 'USD' },
 * })
 * const response = await fetchPaid('https://api.example.com/data')
 * ```
 */
export const create: <
  const methods extends Mppx.Methods,
  const transport extends Transport.AnyTransport = Transport.Transport,
>(
  options: create.Options<methods, transport>,
) => MachineFetch = mppxFetch

/** Types attached to {@link create}. */
export declare namespace create {
  /** Options for {@link create}: mppx's own options, minus `onChallenge` and `polyfill`, plus machine-fetch's. */
  type Options<
    methods extends Mppx.Methods = Mppx.Methods,
    transport extends Transport.AnyTransport = Transport.Transport,
  > = MppxFetchOptions<methods, transport>
  /** Errors {@link create} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}

/**
 * Adapts an existing mppx client into a payment client for `MachineFetch.from`, reusing its
 * methods, transport, and raw fetch. mppx does not expose its other create-time settings, so supply
 * them again in `options`; `maxPaymentRetries` defaults to 1, so one request signs once. The
 * client supplies Tempo auto-swap as its own funder; see `autoSwap`.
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
 * const fetchPaid = MachineFetch.from(MppxFetch.client(mppx), {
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
 * Creates an mppx CLI extension backed by machine-fetch policy and funders. Each payment uses the
 * host's operation ID, or a random one, and the host's signal, when it supplies one. Without
 * `allowRepay`, one extension prepares at most one payment per operation ID.
 *
 * A host that drives mppx itself must call {@link createCredential}. Never call `preparePayment`
 * from mppx's `onChallengeReceived` or another event listener: mppx ignores listener errors, so a
 * policy rejection there would not stop signing.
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

/**
 * Creates the credential for a 402 response, the supported pattern for hosts that drive an mppx
 * client directly. mppx selects the challenge; the extension then resolves it, checks policy, and
 * funds it; only then does mppx sign. Any rejection stops signing, and a credential that answers a
 * different challenge than the one checked is rejected. Do not run the extension from mppx's
 * `onChallengeReceived`, where mppx ignores its errors.
 *
 * @example
 * ```ts
 * import { MppxFetch } from 'machine-fetch/mppx'
 * import { Mppx, tempo } from 'mppx/client'
 *
 * const mppx = Mppx.create({ methods: [tempo.charge({ account })], polyfill: false })
 * const extension = MppxFetch.extension({ maxPayment: { value: '0.25', currency: 'USD' } })
 *
 * const challenge = await mppx.rawFetch(url)
 * if (challenge.status === 402) {
 *   const credential = await MppxFetch.createCredential(mppx, challenge, { extension, operationId })
 *   const response = await mppx.rawFetch(url, { headers: { Authorization: credential } })
 * }
 * ```
 */
export const createCredential: <const transport extends Transport.AnyTransport>(
  mppx: MppxCredentialClient<transport>,
  response: Transport.ResponseOf<transport>,
  options: createCredential.Options,
) => Promise<string> = mppxCreateCredential

/** Types attached to {@link createCredential}. */
export declare namespace createCredential {
  /** Options for {@link createCredential}. */
  type Options = MppxCreateCredentialOptions
  /** Errors {@link createCredential} can throw before or while signing. */
  type ErrorType =
    | Errors.InvalidConfigurationErrorType
    | Policy.InvalidPaymentErrorType
    | Policy.LimitExceededErrorType
    | Funder.FundingErrorType
    | Errors.GlobalErrorType
}
