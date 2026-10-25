/**
 * Spending caps shared by many payments. A budget is an `authorize` hook: pass it as
 * `authorize`, or call it from your own hook, to reserve each payment against one total.
 * @module
 */

import type { Budget as BudgetType } from '../core/budget.js'
import { type BudgetTotal, type CreateBudgetOptions, createBudget } from '../core/budget.js'
import type * as Errors from './Errors.js'

export type { Budget, BudgetAmount as Amount, BudgetTotal as Total } from '../core/budget.js'

/**
 * Creates a budget of `total`, shared by every payment it authorizes, concurrent ones included.
 * A payment reserves its amount when authorized, is committed once its credential may have
 * reached the server, and is released when nothing was signed or sent. A payment that does not
 * fit what remains fails with `Policy.LimitExceededError` before funding or signing.
 *
 * @example
 * ```ts
 * const budget = Budget.create({ total: { value: '5', currency: 'USD' } })
 * const fetchPaid = MachineFetch.create({ client, funders, authorize: budget })
 * await fetchPaid(url)
 * console.log(budget.remaining())
 * ```
 */
export const create: <const total extends BudgetTotal>(
  options: create.Options<total>,
) => BudgetType<total> = createBudget

/** Types attached to {@link create}. */
export declare namespace create {
  /** Options for {@link create}. */
  type Options<total extends BudgetTotal = BudgetTotal> = CreateBudgetOptions<total>
  /** Errors {@link create} can throw while validating `total`. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}
