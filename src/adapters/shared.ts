import { InvalidPaymentError, type PaymentPolicyError } from '../core/errors.js'
import { isEvmNetwork } from '../core/validate.js'
import type { PaymentRequirement } from '../interfaces/payment.js'

/** Fields shared by official and mppx-translated x402 payment requirements. */
type X402Selection = Readonly<{
  scheme: string
  network: string
  asset: string
  amount: string
  payTo: string
  extra?: Readonly<Record<string, unknown>> | undefined
}>

/**
 * Converts a selected x402 requirement to the common model, identically for every adapter. Only the
 * `exact` scheme pays exactly `amount`, so only it is a `charge`; any other scheme, such as a
 * batch settlement that signs a larger deposit, gets the intent `x402:<scheme>`, which policy
 * rejects before funding or signing.
 */
export function x402PaymentRequirement(
  selection: X402Selection,
  resource: string,
  x402Version: number,
): PaymentRequirement {
  return {
    protocol: 'x402',
    method: selection.scheme,
    intent: selection.scheme === 'exact' ? 'charge' : `x402:${selection.scheme}`,
    network: parseNetwork(selection.network),
    asset: selection.asset,
    amount: parseAtomicAmount(selection.amount),
    recipient: selection.payTo,
    resource,
    metadata: { extra: selection.extra, x402Version },
  }
}

/**
 * Parses a challenged amount in atomic units. mppx and x402 schemas type amounts as strings; only
 * the canonical decimal spelling is accepted, so one amount cannot be written two ways.
 */
export function parseAtomicAmount(value: unknown): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value))
    throw invalidPayment('Payment amount must be a canonical non-negative integer string')
  return BigInt(value)
}

/** Returns a challenged network, rejecting EVM networks whose chain ID is not canonical. */
export function parseNetwork(network: string): string {
  if (network.startsWith('eip155:') && !isEvmNetwork(network))
    throw invalidPayment('Payment network must be a canonical eip155:<chainId>')
  return network
}

/** A malformed or unsupported server challenge. */
export function invalidPayment(message: string, cause?: unknown): PaymentPolicyError {
  return new InvalidPaymentError(message, { cause })
}

/** A signing failure as an `Error`, for `paymentFailed`; non-errors get a fixed message. */
export function signingError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error('Payment signing failed')
}

/** mppx tags every payment-aware Fetch wrapper with this global symbol, across bundles. */
const mppxFetchWrapper = Symbol.for('mppx.fetch.wrapper')

/** Whether a Fetch function is an mppx payment wrapper, which pays without machine-fetch policy. */
export function isMppxWrapper(fetch: unknown): boolean {
  return typeof fetch === 'function' && Boolean((fetch as never)[mppxFetchWrapper])
}
