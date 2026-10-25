/**
 * The paid Fetch function. `create` builds it from any protocol client, such as an mppx client
 * adapted by `MppxFetch.client` in `machine-fetch/mppx`.
 * @module
 */
import { machineFetch } from '../core/machine-fetch.js'
import { readReceipt } from '../core/receipt.js'
import type {
  MachineFetch,
  MachineFetchCreateOptions,
  MachineFetchOptions,
  PaymentReceipt,
} from '../interfaces/payment.js'
import type * as Errors from './Errors.js'

export type { DisposedErrorType } from '../core/errors.js'
export { DisposedError } from '../core/errors.js'
export type {
  Authorize,
  FundingCompleteEvent,
  MachineFetch,
  MachineFetchRequestInit as RequestInit,
  PaymentAuthorization as Authorization,
  PaymentCompleteEvent,
  PaymentEvent,
  PaymentFailedEvent,
  PaymentObservers as Observers,
  PaymentReceipt as Receipt,
} from '../interfaces/payment.js'

/**
 * Options of a paid Fetch function besides its protocol client: funders, trusted tokens, policy,
 * authorization, payer, and lifecycle callbacks.
 */
export type Options<context = never> = MachineFetchOptions<context>

/**
 * Creates a paid Fetch function from a protocol client, such as an mppx client adapted by
 * `MppxFetch.client`, an x402 client adapted by `X402Fetch.client`, or a custom `Payment.Client`,
 * plus funders, policy, and lifecycle callbacks.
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
 * const response = await fetchPaid('https://api.example.com/data')
 * ```
 */
export const create: <context = never>(options: create.Options<context>) => MachineFetch =
  machineFetch

/** Types attached to {@link create}. */
export declare namespace create {
  /** Options for {@link create}: the protocol client plus {@link Options}. */
  type Options<context = never> = MachineFetchCreateOptions<context>
  /** Errors {@link create} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}

/**
 * Decodes the protocol receipt of a paid response: an MPP `Payment-Receipt` or x402
 * `PAYMENT-RESPONSE` header that reports success. Returns undefined for a response without one or
 * with a malformed one. The receipt is server data: evidence, not proof of settlement.
 *
 * @example
 * ```ts
 * const response = await fetchPaid(url)
 * const receipt = MachineFetch.receipt(response)
 * if (receipt?.transactionHash) console.log(receipt.transactionHash)
 * ```
 */
export const receipt: (response: Response) => PaymentReceipt | undefined = readReceipt

/**
 * Errors a paid request can reject with: any machine-fetch error, or an upstream error from Fetch,
 * the protocol client, or a funder.
 */
export type ErrorType = Errors.ErrorType | Errors.GlobalErrorType
