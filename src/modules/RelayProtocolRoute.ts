/**
 * A cross-chain route through Relay Protocol.
 * @module
 */
import type { BoundedCrossChainQuote, CrossChainRoute } from '../interfaces/cross-chain.js'
import { type RelayProtocolRouteOptions, relayProtocolRoute } from '../routes/relay-protocol.js'
import type * as Errors from './Errors.js'

/**
 * The bounded cross-chain route {@link create} returns, through Relay Protocol. An interface, so consumers'
 * inferred types name it.
 */
export interface RelayProtocolRoute extends CrossChainRoute<BoundedCrossChainQuote> {}
export type {
  RelayApiQuote as ApiQuote,
  RelayItem as Item,
  RelayProtocolCurrencyAmount as CurrencyAmount,
  RelayProtocolLimits as Limits,
  RelayStep as Step,
  RelayTx as Tx,
} from '../routes/relay-protocol.js'
export type { SpendLimit } from '../routes/shared.js'

/** Creates a bounded cross-chain route that quotes, submits, and tracks Relay Protocol requests. */
export const create: (options: create.Options) => RelayProtocolRoute = relayProtocolRoute

/** Types attached to {@link create}. */
export declare namespace create {
  /** Options for {@link create}. */
  type Options = RelayProtocolRouteOptions
  /** Errors {@link create} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}
