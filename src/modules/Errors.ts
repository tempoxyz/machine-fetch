/**
 * The base error, shared configuration and store errors, and the union of every error
 * machine-fetch raises. Policy and funding errors live in {@link Policy} and {@link Funder}.
 * @module
 */
export type {
  BaseErrorType,
  ErrorName as Name,
  ErrorOptions as Options,
  ErrorType,
  GlobalErrorType,
  InvalidConfigurationErrorType,
  OperationStoreErrorType,
} from '../core/errors.js'
export {
  BaseError,
  InvalidConfigurationError,
  OperationStoreError,
} from '../core/errors.js'
