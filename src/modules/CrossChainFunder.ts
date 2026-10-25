/**
 * Acquires the payment token on another chain through a route, with durable operations.
 * @module
 */
import { crossChainFunder } from '../funders/cross-chain.js'
import type { CrossChainFunder, CrossChainFunderOptions } from '../interfaces/cross-chain.js'
import type * as Errors from './Errors.js'

export {
  OperationMismatchError,
  type OperationMismatchErrorType,
} from '../funders/cross-chain.js'
export type { CrossChainFunder, EnsureBalanceOptions } from '../interfaces/cross-chain.js'

/**
 * Creates a funder that bridges from `from` to `to` through `routes`, recording each operation in
 * `operations` so a crash can be reconciled.
 */
export const create: (options: create.Options) => CrossChainFunder = crossChainFunder

/** Types attached to {@link create}. */
export declare namespace create {
  /** Options for {@link create}. */
  type Options = CrossChainFunderOptions
  /** Errors {@link create} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}
