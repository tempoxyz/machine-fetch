/**
 * Declaration-emit contract: a consumer exporting values it built from machine-fetch/evm with inferred types.
 * `pnpm check:package` emits declarations, so a type the entry does not name fails (TS2742).
 */
import {
  CrossChainFunder,
  EvmFunder,
  EvmRoute,
  FileStore,
  LocalStorageStore,
  MemoryStore,
  PrivyRoute,
  RelayProtocolRoute,
  StargateRoute,
} from 'machine-fetch/evm'

declare const crossChainOptions: CrossChainFunder.create.Options
declare const evmOptions: EvmFunder.create.Options
declare const evmRoute: EvmRoute.EvmRoute
declare const privyOptions: PrivyRoute.Options
declare const relayOptions: RelayProtocolRoute.create.Options
declare const stargateOptions: StargateRoute.create.Options

export const crossChainFunder = CrossChainFunder.create(crossChainOptions)
export const evmFunder = EvmFunder.create(evmOptions)
export const checked = EvmRoute.from(evmRoute)
export const privyEvm = PrivyRoute.evm(privyOptions)
export const privyCrossChain = PrivyRoute.crossChain(privyOptions)
export const relay = RelayProtocolRoute.create(relayOptions)
export const stargate = StargateRoute.create(stargateOptions)
export const preset = StargateRoute.tempoUsdce
export const memory = MemoryStore.create()
export const localStorage = LocalStorageStore.create()
export const file = FileStore.create({ directory: '/var/lib/machine-fetch' })
