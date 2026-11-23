/**
 * Funding on EVM chains: limits and accounts from Viem tokens (`Evm`), same-chain swaps
 * (`EvmFunder`, `EvmRoute`), cross-chain funding (`CrossChainFunder`, `CrossChain`) through
 * Relay Protocol, Stargate, or Privy (`RelayProtocolRoute`, `StargateRoute`, `PrivyRoute`), and
 * the operation stores that make it durable (`OperationStore`, `MemoryStore`,
 * `LocalStorageStore`, `FileStore`). `FileStore` needs Node.js; elsewhere
 * `FileStore.create` throws `Errors.InvalidConfigurationError`.
 * @packageDocumentation
 */
import * as FileStore from '../modules/FileStore.js'

export * from './evm-portable.js'
export { FileStore }
