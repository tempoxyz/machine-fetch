/**
 * Creates a paid Fetch function from any protocol client. For Mppx or x402, use `MppxFetch`
 * from `machine-fetch/mppx` or `X402Fetch` from `machine-fetch/x402`.
 * @module
 */
import { machineFetch } from '../core/machine-fetch.js'
import type { MachineFetch, MachineFetchOptions } from '../interfaces/payment.js'
import type * as Errors from './Errors.js'

export type { DisposedErrorType } from '../core/errors.js'
export { DisposedError } from '../core/errors.js'
export type {
  FundingCompleteEvent,
  MachineFetch,
  PaymentEvent,
  PaymentFailedEvent,
  PaymentObservers as Observers,
} from '../interfaces/payment.js'

/**
 * Creates a Fetch-compatible client that checks policy and prepares funds before payment signing.
 *
 * @example
 * ```ts
 * const fetchPaid = MachineFetch.create({ client, funders, policy })
 * const response = await fetchPaid('https://api.example.com/data')
 * ```
 */
export const create: <context = never>(options: create.Options<context>) => MachineFetch =
  machineFetch

export declare namespace create {
  /** Options for {@link create}. */
  type Options<context = never> = MachineFetchOptions<context>
  /** Errors {@link create} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}

/**
 * Errors a paid request can reject with: any machine-fetch error, or an upstream error from Fetch,
 * the protocol client, or a funder.
 */
export type ErrorType = Errors.ErrorType | Errors.GlobalErrorType
