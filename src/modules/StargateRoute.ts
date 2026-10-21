/**
 * A cross-chain route through Stargate's OFT from Tempo, signed with Viem clients.
 * @module
 */
import type { BoundedCrossChainQuote, CrossChainRoute } from '../interfaces/cross-chain.js'
import {
  type StargateRouteOptions,
  stargateRoute,
  tempoUsdce as usdcePreset,
} from '../routes/stargate.js'
import type * as Errors from './Errors.js'

/**
 * Creates a bounded route that bridges a token from Tempo through Stargate's OFT, delivering the
 * exact output. It sizes the amount sent so the receipt covers the output, wraps the LayerZero
 * fee into LZD, and sends every call in one atomic Tempo transaction, paying fees in the source
 * token. It saves the signed transaction's hash before broadcasting and tracks delivery through
 * LayerZero Scan.
 *
 * @example
 * ```ts
 * const route = StargateRoute.create({
 *   ...StargateRoute.tempoUsdce,
 *   clients: { [tempo.id]: tempoClient, [base.id]: baseClient },
 *   balance: true,
 * })
 * ```
 */
export const create: (options: create.Options) => CrossChainRoute<BoundedCrossChainQuote> =
  stargateRoute

export declare namespace create {
  /** Options for {@link create}. */
  type Options = StargateRouteOptions
  /** Errors {@link create} can throw while validating options. */
  type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType
}

/**
 * Stargate's USDC.e OFT on Tempo mainnet (`0x8c76…4392`), its LZEndpointDollar fee wrapper
 * (`0x0cEb…4cBb`), and native USDC on Base, LayerZero endpoint 30184. Spread it into
 * {@link create} with `clients`.
 */
export const tempoUsdce: Readonly<Omit<create.Options, 'clients'>> = usdcePreset
