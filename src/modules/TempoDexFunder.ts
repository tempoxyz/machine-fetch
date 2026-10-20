/**
 * Funds Mppx Tempo payments through the canonical Stablecoin DEX, atomically with the payment.
 * @module
 */
import {
  type TempoDexContext,
  type TempoDexFunderOptions,
  tempoDexFunder,
} from '../funders/tempo.js'
import type { Funder } from '../interfaces/funder.js'
import type * as Errors from './Errors.js'

export type { TempoDexContext as Context, TempoToken as Token } from '../funders/tempo.js'

/**
 * Creates a funder that swaps into the requested TIP-20 token atomically with the payment.
 *
 * @example
 * ```ts
 * import { TempoDexFunder } from 'machine-fetch/tempo'
 *
 * MachineFetch.create({ methods, funders: [TempoDexFunder.create()] })
 * ```
 */
export const create: (options?: create.Options) => Funder<TempoDexContext> = tempoDexFunder

export declare namespace create {
  /** Options for {@link create}. */
  type Options = TempoDexFunderOptions
  /** Errors {@link create} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}
