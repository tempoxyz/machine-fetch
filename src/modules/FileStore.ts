/**
 * A Node operation store that keeps one file per operation on a local macOS or Linux filesystem.
 * @module
 */
import type { CrossChainOperationStore } from '../interfaces/cross-chain.js'
import { type FileStoreOptions, fileStore } from '../stores/file.js'
import type * as Errors from './Errors.js'

/**
 * The operation store {@link create} returns: a `CrossChain.OperationStore` kept in files. An interface, so
 * consumers' inferred types name it.
 */
export interface FileStore extends CrossChainOperationStore {}

/** Creates an operation store in `options.directory`, which must not be shared with other data. */
export const create: (options: create.Options) => FileStore = fileStore

/** Types attached to {@link create}. */
export declare namespace create {
  /** Options for {@link create}. */
  type Options = FileStoreOptions
  /** Errors {@link create} can throw. */
  type ErrorType =
    | Errors.InvalidConfigurationErrorType
    | Errors.OperationStoreErrorType
    | Errors.GlobalErrorType
}
