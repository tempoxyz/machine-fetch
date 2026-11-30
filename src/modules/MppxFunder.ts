/**
 * Funds mppx payments with machine-fetch funders. mppx's client owns the paid request: its
 * `maxPayment`, `authorize` (with `Budget.create`), `tokens`, and receipts. `from` turns
 * funders such as an `EvmFunder` or a `CrossChainFunder` into one entry of its `funders` option.
 * @module
 */
import type { Spend } from 'mppx/client'
import {
  type MppxFunderOptions,
  type MppxRequirementOptions,
  mppxFunder,
  mppxRequirement,
} from '../adapters/mppx.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import type * as Errors from './Errors.js'
import type * as Funder from './Funder.js'
import type * as Policy from './Policy.js'

/** The funder {@link from} returns: an mppx `Spend.Funder` backed by machine-fetch funders. */
export interface MppxFunder extends Spend.Funder {}

/**
 * Adapts machine-fetch funders into one mppx funder. mppx calls it after `maxPayment` and
 * `authorize` pass and before it signs: it plans the payment against `maxFundingSpend`,
 * `sameCurrencyOnly`, `maxSlippageBps`, and `deadlineMs`, then runs the first matching funder.
 * A rejection stops signing, and mppx releases the payment's authorization. mppx's spend options
 * accept only `charge` payments, so sessions and subscriptions are refused before any funder runs.
 *
 * mppx pays a new challenge each time a paid retry is answered with another `402`, up to
 * `maxPaymentRetries` (default 3) payments per request, and checks `maxPayment` against each one
 * alone, so set `maxPaymentRetries: 1` to fund and sign one payment per request.
 *
 * @example
 * ```ts
 * import { EvmFunder } from 'machine-fetch/evm'
 * import { MppxFunder } from 'machine-fetch/mppx'
 * import { Budget, Mppx, tempo } from 'mppx/client'
 *
 * const mppx = Mppx.create({
 *   methods: [tempo.charge({ account })],
 *   maxPayment: { value: '0.25', currency: 'USD' },
 *   authorize: Budget.create({ total: { value: '5', currency: 'USD' } }),
 *   funders: [MppxFunder.from({ funders: [EvmFunder.create({ routes })], payer: account.address })],
 *   maxPaymentRetries: 1,
 *   polyfill: false,
 * })
 * const response = await mppx.fetch('https://api.example.com/data')
 * ```
 */
export const from: (options: from.Options) => MppxFunder = mppxFunder

/** Types attached to {@link from}. */
export declare namespace from {
  /** Options for {@link from}. */
  type Options = MppxFunderOptions
  /** Errors {@link from} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
  /** Errors the returned funder's `fund` can reject with, which stop mppx from signing. */
  type FundErrorType =
    | Errors.InvalidConfigurationErrorType
    | Policy.InvalidPaymentErrorType
    | Policy.LimitExceededErrorType
    | Funder.FundingErrorType
    | Funder.NoRouteErrorType
    | Funder.InsufficientFundsErrorType
    | Funder.SourceBalanceErrorType
    | Funder.FundingLimitErrorType
    | Funder.FundingRecoveryErrorType
    | Errors.OperationStoreErrorType
    | Errors.GlobalErrorType
}

/**
 * Converts the payment mppx hands its funders into a `Payment.Requirement`, the one
 * `Payment.plan`, `Payment.quote`, and `Payment.requirementKey` take.
 *
 * @example
 * ```ts
 * const funder = {
 *   async fund(requirement, { challenge }) {
 *     const key = Payment.requirementKey({
 *       requirement: MppxFunder.requirement({ requirement, challenge }),
 *     })
 *   },
 * } satisfies Spend.Funder
 * ```
 */
export const requirement: (options: requirement.Options) => PaymentRequirement = mppxRequirement

/** Types attached to {@link requirement}. */
export declare namespace requirement {
  /** Options for {@link requirement}. */
  type Options = MppxRequirementOptions
  /** Errors {@link requirement} can throw for a challenge with a non-canonical amount or network. */
  type ErrorType = Policy.InvalidPaymentErrorType | Errors.GlobalErrorType
}
