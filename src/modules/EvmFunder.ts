/**
 * Swaps ERC-20 tokens into the payment token through caller-trusted routes before paying.
 * @module
 */
import { evmFunder } from '../funders/evm.js'
import type { EvmFunderOptions } from '../interfaces/evm.js'
import type { Funder } from '../interfaces/funder.js'
import type * as Errors from './Errors.js'

/** The funder {@link create} returns: a `Funder.Funder` that swaps on one EVM chain. */
export interface EvmFunder extends Funder {}

/** Creates a funder that acquires the payment token on the same EVM chain through `routes`. */
export const create: (options: create.Options) => EvmFunder = evmFunder

/** Types attached to {@link create}. */
export declare namespace create {
  /** Options for {@link create}. */
  type Options = EvmFunderOptions
  /** Errors {@link create} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}
