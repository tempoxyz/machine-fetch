/**
 * A browser operation store backed by `localStorage`, with Web Locks coordinating tabs.
 * @module
 */
import type { CrossChainOperationStore } from '../interfaces/cross-chain.js'
import { type LocalStorageStoreOptions, localStorageStore } from '../stores/local-storage.js'
import type * as Errors from './Errors.js'

/**
 * The operation store {@link create} returns: a `CrossChain.OperationStore` kept in browser storage. An interface, so
 * consumers' inferred types name it.
 */
export interface LocalStorageStore extends CrossChainOperationStore {}

/** Creates an operation store in browser storage. Site-data clearing erases its records. */
export const create: (options?: create.Options) => LocalStorageStore = localStorageStore

/** Types attached to {@link create}. */
export declare namespace create {
  /** Options for {@link create}. */
  type Options = LocalStorageStoreOptions
  /** Errors {@link create} can throw. */
  type ErrorType =
    | Errors.InvalidConfigurationErrorType
    | Errors.OperationStoreErrorType
    | Errors.GlobalErrorType
}
