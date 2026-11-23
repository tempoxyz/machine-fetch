/**
 * Operation stores that make cross-chain funding durable (`MemoryStore`, `LocalStorageStore`,
 * `FileStore`), and the record format they persist, for custom stores (`OperationStore`).
 * `FileStore` needs Node.js; elsewhere `FileStore.create` throws `Errors.InvalidConfigurationError`.
 * @packageDocumentation
 */
import * as FileStore from '../modules/FileStore.js'

export * from './stores-portable.js'
export { FileStore }
