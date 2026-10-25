/**
 * The record format the built-in operation stores persist, for custom stores to reuse: versioned
 * JSON that round-trips bigints and validates every field on both write and read.
 * @module
 */
import type { CrossChainOperation, CrossChainOperationStore } from '../interfaces/cross-chain.js'
import {
  deserialize as deserializeRecord,
  maxMetadataBytes as metadataBytes,
  serialize as serializeRecord,
} from '../stores/serialization.js'
import type * as Errors from './Errors.js'

/** Durable storage for cross-chain operations; the same type as `CrossChain.OperationStore`. */
export type OperationStore = CrossChainOperationStore

/** Largest operation `metadata`, in bytes of UTF-8 JSON. */
export const maxMetadataBytes: number = metadataBytes

/**
 * Encodes an operation as one versioned JSON string, after validating it exactly as
 * {@link deserialize} validates a stored record, so an operation that could not be read back is
 * never written. Strings that look like the format's internal tags are escaped.
 */
export const serialize: (operation: CrossChainOperation) => string = serializeRecord

/** Types attached to {@link serialize}. */
export declare namespace serialize {
  /** Errors {@link serialize} can throw. */
  type ErrorType = Errors.OperationStoreErrorType | Errors.GlobalErrorType
}

/**
 * Decodes and validates a record that {@link serialize} wrote for operation `id`. A corrupt,
 * incompatible, or incomplete record, or one for another ID, throws instead of reading as absent.
 */
export const deserialize: (serialized: string, id: string) => CrossChainOperation =
  deserializeRecord

/** Types attached to {@link deserialize}. */
export declare namespace deserialize {
  /** Errors {@link deserialize} can throw. */
  type ErrorType = Errors.OperationStoreErrorType | Errors.GlobalErrorType
}
