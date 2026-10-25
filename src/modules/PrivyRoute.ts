/**
 * Routes that fund through Privy wallet actions.
 * @module
 */
import type {
  CrossChainRoute as CrossChainRouteBase,
  EstimatedCrossChainQuote,
} from '../interfaces/cross-chain.js'
import type { EvmRoute as EvmRouteBase } from '../interfaces/evm.js'
import { type PrivyRouteOptions, privyCrossChainRoute, privyEvmRoute } from '../routes/privy.js'
import type * as Errors from './Errors.js'

/** The same-chain swap route {@link evm} returns: an `EvmRoute.EvmRoute` through Privy. */
export interface EvmRoute extends EvmRouteBase {}

/** The estimated cross-chain route {@link crossChain} returns: a `CrossChain.Route` through Privy. */
export interface CrossChainRoute extends CrossChainRouteBase<EstimatedCrossChainQuote> {}
export type {
  PrivyAction as Action,
  PrivyAuthorizationContext as AuthorizationContext,
  PrivyClient as Client,
  PrivyQuoteResponse as QuoteResponse,
  PrivyRouteOptions as Options,
  PrivySwapRequest as SwapRequest,
  PrivyWallet as Wallet,
} from '../routes/privy.js'

/** Creates a same-chain swap route for `EvmFunder.create` through Privy wallet actions. */
export const evm: (options: PrivyRouteOptions) => EvmRoute = privyEvmRoute

/** Types attached to {@link evm}. */
export declare namespace evm {
  /** Errors {@link evm} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}

/** Creates a cross-chain route for `CrossChainFunder.create` through Privy wallet actions. */
export const crossChain: (options: PrivyRouteOptions) => CrossChainRoute = privyCrossChainRoute

/** Types attached to {@link crossChain}. */
export declare namespace crossChain {
  /** Errors {@link crossChain} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}
