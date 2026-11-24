/**
 * Payment requirements, the protocol client interface, and the two steps a paid request runs
 * before signing: {@link plan} and {@link fund}.
 * @module
 */
import { fundPayment, planPayment, quotePayment } from '../core/prepare.js'
import { requirementKey as keyOf } from '../core/validate.js'
import type { PaymentPlan, PaymentPreparation, PaymentQuote } from '../interfaces/funder.js'
import type { PaymentContext, PaymentRequirement, PaymentToken } from '../interfaces/payment.js'
import type { PaymentPolicy } from '../interfaces/policy.js'
import type * as Errors from './Errors.js'
import type * as Funder from './Funder.js'
import type * as Policy from './Policy.js'

export type {
  PaymentPlan as Plan,
  PaymentPreparation as Preparation,
  PaymentQuote as Quote,
} from '../interfaces/funder.js'
export type {
  BeforePayment,
  BoundPaymentClient as BoundClient,
  PaymentClient as Client,
  PaymentContext as Context,
  PaymentFailed,
  PaymentHooks as Hooks,
  PaymentRequirement as Requirement,
  PaymentToken as Token,
} from '../interfaces/payment.js'

/**
 * Resolves metadata, selects one funder, and validates policy without moving funds.
 *
 * @example
 * ```ts
 * const plan = await Payment.plan(requirement, { maxPayment, funders })
 * if (plan.funder) console.log(plan.funder.name)
 * ```
 */
export const plan: <context = never>(
  requirement: PaymentRequirement,
  options?: plan.Options<context>,
) => Promise<PaymentPlan<context>> = planPayment

/** Types attached to {@link plan}. */
export declare namespace plan {
  /**
   * Options for {@link plan}: funders, trusted token metadata, and local policy, whose omitted
   * fields take their defaults.
   */
  type Options<context = never> = Readonly<{
    /** Ordered funders; only the first match prepares funds. @default [] */
    funders?: readonly Funder.Funder<context>[] | undefined
    /**
     * Trusted currency and decimals per network and asset, as `MachineFetch.create` takes them,
     * such as `Evm.token({ token: usdc, chainId: base.id })`. @default []
     */
    tokens?: readonly PaymentToken[] | undefined
  }> &
    PaymentPolicy
  /** Errors {@link plan} can throw. A funder's `resolve` may also throw its own errors. */
  type ErrorType =
    | Errors.InvalidConfigurationErrorType
    | Policy.InvalidPaymentErrorType
    | Policy.LimitExceededErrorType
    | Errors.GlobalErrorType
}

/**
 * Runs the plan's funder, if any. Only plans returned by {@link plan} are accepted, so a modified
 * copy cannot bypass the policy it was validated against.
 */
export const fund: <context = never>(
  plan: PaymentPlan<context>,
  context?: Partial<PaymentContext>,
) => Promise<PaymentPreparation<context> | undefined> = fundPayment

/** Types attached to {@link fund}. */
export declare namespace fund {
  /** Errors {@link fund} can throw. */
  type ErrorType =
    | Errors.InvalidConfigurationErrorType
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
 * Quotes how the plan's funder would fund it, without claiming an operation or moving funds. A
 * funder without `quote`, or a plan without a funder, yields no quotes. Quotes over
 * `maxFundingSpend` and expired ones are dropped; the rest are ranked, those debiting nothing
 * first, then cheapest first among quotes whose first debit is in the same asset.
 *
 * @example
 * ```ts
 * const plan = await Payment.plan(requirement, { funders, maxFundingSpend })
 * const [best] = await Payment.quote(plan)
 * if (best) console.log(best.route, best.maxDebit)
 * ```
 */
export const quote: <context = never>(
  plan: PaymentPlan<context>,
  context?: quote.Context,
) => Promise<readonly PaymentQuote[]> = quotePayment

/** Types attached to {@link quote}. */
export declare namespace quote {
  /** Optional cancellation and payer passed to the funder's `quote`. */
  type Context = Partial<Pick<PaymentContext, 'payer' | 'signal'>>
  /** Errors {@link quote} can throw. A funder's `quote` may also throw its own errors. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}

/**
 * The identity of a payment's terms, the key a cross-chain operation records as its
 * `requirementKey`. It identifies terms, not a purchase: two separate payments at the same price share
 * a key, so use a fresh `operationId` for each new payment and the key only to confirm that a retry
 * after a restart is for the payment an `operationId` was saved with.
 *
 * @example
 * ```ts
 * const key = Payment.requirementKey({ requirement: MppxFunder.requirement({ requirement, challenge }) })
 * ```
 */
export const requirementKey: (options: requirementKey.Options) => string = keyOf

/** Types attached to {@link requirementKey}. */
export declare namespace requirementKey {
  /** Options for {@link requirementKey}. */
  type Options = Readonly<{
    /** The payment terms to identify. */
    requirement: PaymentRequirement
  }>
}
