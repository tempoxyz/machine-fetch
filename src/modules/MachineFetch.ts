/**
 * The paid Fetch function. `from` wraps any protocol client; `MppxFetch.create` in
 * `machine-fetch/mppx` builds one from mppx methods.
 * @module
 */
import { machineFetchFrom } from '../core/machine-fetch.js'
import { readReceipt } from '../core/receipt.js'
import type {
  MachineFetch,
  MachineFetchFromOptions,
  PaymentClient,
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

/** Options for {@link from}: funders, policy, payer, and lifecycle callbacks. */
export type Options<context = never> = MachineFetchFromOptions<context>

/**
 * Creates a paid Fetch function from any protocol client, such as an existing mppx client
 * (`MppxFetch.client`) or a custom one.
 *
 * @example
 * ```ts
 * const fetchPaid = MachineFetch.from(MppxFetch.client(mppx), { funders, maxPayment })
 * ```
 */
export const from: <context = never>(
  client: PaymentClient<context>,
  options?: Options<context>,
) => MachineFetch = machineFetchFrom

/** Types attached to {@link from}. */
export declare namespace from {
  /** Errors {@link from} can throw while validating options. */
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
