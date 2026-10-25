/**
 * Adapts an existing official x402 client for `MachineFetch.create`. mppx also pays x402
 * challenges; use this only when your app already configures `@x402/fetch`.
 * @module
 */
import type { PaymentCreationContext, x402Client } from '@x402/core/client'
import { type FromX402Options, fromX402, x402Requirement } from '../adapters/x402.js'
import type { PaymentClient, PaymentRequirement } from '../interfaces/payment.js'
import type * as Errors from './Errors.js'

/** The payment client {@link client} returns: a `Payment.Client` that pays through x402. */
export interface Client extends PaymentClient<never> {}

/**
 * Adapts a configured x402 client into a payment client for `MachineFetch.create`, keeping its
 * registered schemes and hooks. While bound, the client creates payments only through the paid
 * Fetch function.
 *
 * @example
 * ```ts
 * import { MachineFetch } from 'machine-fetch'
 * import { X402Fetch } from 'machine-fetch/x402'
 *
 * const fetchPaid = MachineFetch.create({ client: X402Fetch.client(x402), funders, maxPayment })
 * ```
 */
export const client: (client: x402Client, options?: client.Options) => Client = fromX402

/** Types attached to {@link client}. */
export declare namespace client {
  /** Options for {@link client}: the transport for paid requests. */
  type Options = FromX402Options
  /** Errors {@link client} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}

/** Normalizes an x402 payment context into the requirement policy and funders evaluate. */
export const requirement: (context: PaymentCreationContext) => PaymentRequirement = x402Requirement
