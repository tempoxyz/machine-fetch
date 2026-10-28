import type { MachineFetchOptions } from '../interfaces/payment.js'
import { InvalidConfigurationError } from './errors.js'

/**
 * Every option of `MachineFetch.create` besides `client`. The `satisfies` check keeps the list
 * complete as options are added, so an adapter rejects each one.
 */
const machineFetchKeys = Object.keys({
  allowRepay: true,
  authorize: true,
  deadlineMs: true,
  funders: true,
  maxFundingSpend: true,
  maxPayment: true,
  maxSlippageBps: true,
  onFundingComplete: true,
  onPaymentComplete: true,
  onPaymentFailed: true,
  onPaymentReady: true,
  onPaymentRequired: true,
  payer: true,
  sameCurrencyOnly: true,
  tokens: true,
} satisfies Record<keyof MachineFetchOptions<unknown>, true>)

/**
 * Adapter-only options, each with the constructor that takes it. mppx 0.16 renamed `attestation` to
 * `identity`; both are listed so either peer version is rejected rather than ignored.
 */
const adapterKeys: Readonly<Record<string, string>> = {
  acceptPaymentPolicy: 'MppxFetch.client',
  attestation: 'MppxFetch.client',
  autoSwap: 'MppxFetch.client',
  fetch: 'X402Fetch.client',
  identity: 'MppxFetch.client',
  maxPaymentRetries: 'MppxFetch.client',
  orderChallenges: 'MppxFetch.client',
  paymentPreferences: 'MppxFetch.client',
}

/**
 * Rejects `MachineFetch.create` options passed to a protocol adapter, which would ignore them: a
 * `maxPayment` there would leave every payment without a ceiling. Untyped callers, and options built
 * outside an object literal, are not excess-checked, so this check runs at construction.
 */
export function assertAdapterOptions(options: object, adapter: string): void {
  for (const key of machineFetchKeys)
    if (key in options)
      throw new InvalidConfigurationError(
        `${key} is a MachineFetch.create option, which ${adapter} would ignore; pass it to MachineFetch.create`,
      )
}

/** Rejects adapter options passed to `MachineFetch.create`, which would ignore them. */
export function assertMachineFetchOptions(options: object): void {
  for (const [key, adapter] of Object.entries(adapterKeys))
    if (key in options)
      throw new InvalidConfigurationError(
        `${key} is a ${adapter} option, which MachineFetch.create would ignore; pass it to ${adapter}`,
      )
}
