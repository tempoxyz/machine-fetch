/**
 * Declaration-emit contract: a consumer exporting values it built from machine-fetch/cross-chain with
 * inferred types. `pnpm check:package` emits declarations, so a type the entry does not name fails
 * (TS2742).
 */
import {
  CrossChainFunder,
  PrivyRoute,
  RelayProtocolRoute,
  StargateRoute,
} from 'machine-fetch/cross-chain'

declare const crossChainOptions: CrossChainFunder.create.Options
declare const privyOptions: PrivyRoute.Options
declare const relayOptions: RelayProtocolRoute.create.Options
declare const stargateOptions: StargateRoute.create.Options

export const funder = CrossChainFunder.create(crossChainOptions)
export const privyEvm = PrivyRoute.evm(privyOptions)
export const privyCrossChain = PrivyRoute.crossChain(privyOptions)
export const relay = RelayProtocolRoute.create(relayOptions)
export const stargate = StargateRoute.create(stargateOptions)
export const preset = StargateRoute.tempoUsdce
