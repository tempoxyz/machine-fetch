/**
 * The funder interface, its receipts, and the errors funders raise. A funder acquires the payment
 * asset when the wallet does not hold it.
 * @module
 */
import { type FundingRefusal, cheapestRefusal as leastRefusal } from '../core/errors.js'

export type {
  FundingErrorType,
  FundingLimitErrorType,
  FundingLimitSetting as LimitSetting,
  FundingRecoveryErrorType,
  FundingRefusal as Refusal,
  InsufficientFundsErrorType,
  NoRouteErrorType,
  RefusalAmounts,
  SourceBalanceErrorType,
} from '../core/errors.js'
export {
  FundingError,
  FundingLimitError,
  FundingRecoveryError,
  InsufficientFundsError,
  NoRouteError,
  SourceBalanceError,
} from '../core/errors.js'
export type {
  AcquiredReceipt,
  AvailableReceipt,
  FundContext as Context,
  Funder,
  FundingReceipt as Receipt,
} from '../interfaces/funder.js'

/**
 * The refusal needing the least among `error` and its causes, searched breadth first through
 * `cause` and every `AggregateError`'s `errors`, such as the route quotes a `NoRouteError`
 * preserves. Pass `type` to consider only `FundingLimitError`s or only `SourceBalanceError`s.
 * Without it, a `FundingLimitError` wins over any `SourceBalanceError`: its route quoted and passed
 * the route's own checks, so raising the limit to its `required` lets it run. Ties go to the
 * refusal found first; undefined means no route reported what it needed.
 *
 * @example
 * ```ts
 * try {
 *   await fetchPaid(url, { operationId })
 * } catch (error) {
 *   const limit = Funder.cheapestRefusal(error, Funder.FundingLimitError)
 *   if (limit) console.log(`Raise maxFundingSpend to ${limit.required} of ${limit.asset}`)
 * }
 * ```
 */
export const cheapestRefusal: <refusal extends FundingRefusal = FundingRefusal>(
  error: unknown,
  type?: (abstract new (...args: never[]) => refusal) | undefined,
) => refusal | undefined = leastRefusal
