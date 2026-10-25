import { InvalidConfigurationError, OperationStoreError } from '../core/errors.js'
import { isEvmAddress, isRecord, isText, isTokenDecimals } from '../core/validate.js'
import type {
  CrossChainOperation,
  CrossChainOperationMetadata,
  CrossChainOperationStore,
} from '../interfaces/cross-chain.js'

const prefix = '~machine-fetch:'

/**
 * Record format version. Version 2 keeps times in Unix milliseconds (`request.deadlineAt`,
 * `quote.expiresAt`); version 1 records, written in Unix seconds with `request.deadline`, are
 * converted on read.
 */
const version = 2

/** Largest operation metadata, in bytes of UTF-8 JSON. */
export const maxMetadataBytes = 4096

/** Nesting bound, so validating hostile metadata cannot exhaust the stack. */
const maxMetadataDepth = 32

/**
 * Marks a released generation where one slot holds either a reference or a release. Provider
 * references never contain NUL, and {@link checkReference} rejects any that do.
 */
export const releasedReference = '\u0000released'

/**
 * Versioned JSON with escaped string tags so provider data cannot collide with bigint values. The
 * operation is validated exactly as {@link deserialize} validates a stored record, so a record that
 * could not be read back is never written.
 */
export function serialize(operation: CrossChainOperation): string {
  // JSON would silently turn non-finite numbers into null, so metadata is checked before encoding.
  if (operation.metadata !== undefined) checkMetadata(operation.metadata)
  const serialized = encode(operation)
  deserialize(serialized, operation.id)
  return serialized
}

/** The record format without validation; {@link serialize} validates before writing. */
export function encode(operation: CrossChainOperation): string {
  return JSON.stringify({ version, operation }, (_key, value) => {
    if (typeof value === 'bigint') return `${prefix}bigint:${value}`
    if (typeof value === 'string' && value.startsWith(prefix)) return `${prefix}string:${value}`
    if (typeof value === 'function' || typeof value === 'symbol')
      throw new OperationStoreError('Operation data must be JSON serializable')
    return value
  })
}

/** Serializes a new claim, which must not arrive already completed. */
export function serializeClaim(operation: CrossChainOperation): string {
  if (operation.completedAt !== undefined)
    throw new OperationStoreError('A new operation cannot be completed')
  return serialize(operation)
}

/** Rejects metadata that is not a plain JSON object of at most {@link maxMetadataBytes}. */
export function checkMetadata(value: unknown): asserts value is CrossChainOperationMetadata {
  if (!isPlainObject(value) || !isJsonValue(value, 0))
    throw new OperationStoreError('Invalid operation metadata')
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > maxMetadataBytes)
    throw new OperationStoreError(`Operation metadata exceeds ${maxMetadataBytes} bytes`)
}

function isMetadata(value: unknown): boolean {
  try {
    checkMetadata(value)
    return true
  } catch {
    return false
  }
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (!isRecord(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isJsonValue(value: unknown, depth: number): boolean {
  if (depth > maxMetadataDepth) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  // Array.from reads holes as undefined, which JSON would otherwise turn into null.
  if (Array.isArray(value)) return Array.from(value).every((item) => isJsonValue(item, depth + 1))
  return isPlainObject(value) && Object.values(value).every((item) => isJsonValue(item, depth + 1))
}

/** Corrupt, incompatible, or incomplete records fail closed instead of appearing absent. */
export function deserialize(serialized: string, id: string): CrossChainOperation {
  const record = parse(serialized)
  const operation = !isRecord(record)
    ? undefined
    : record.version === version
      ? record.operation
      : record.version === 1
        ? fromVersion1(record.operation)
        : undefined
  if (!isOperation(operation, id)) throw new OperationStoreError('Invalid operation record')
  return operation
}

/**
 * A version 1 operation with its Unix-second times in milliseconds; anything else is returned
 * unchanged for validation to reject.
 */
function fromVersion1(operation: unknown): unknown {
  if (!isRecord(operation) || !isRecord(operation.request) || !isRecord(operation.quote))
    return operation
  const { deadline, ...request } = operation.request
  const { expiresAt } = operation.quote
  if (typeof deadline !== 'number' || typeof expiresAt !== 'number') return operation
  return {
    ...operation,
    request: { ...request, deadlineAt: deadline * 1_000 },
    quote: { ...operation.quote, expiresAt: expiresAt * 1_000 },
  }
}

/** The operation ID a record claims to hold; {@link deserialize} still validates the record. */
export function recordId(serialized: string): string {
  const record = parse(serialized)
  const id = isRecord(record) && isRecord(record.operation) ? record.operation.id : undefined
  if (!isText(id)) throw new OperationStoreError('Invalid operation record')
  return id
}

function parse(serialized: string): unknown {
  try {
    return JSON.parse(serialized, (_key, value) => {
      if (typeof value !== 'string') return value
      if (value.startsWith(`${prefix}string:`)) return value.slice(`${prefix}string:`.length)
      if (value.startsWith(`${prefix}bigint:`))
        return BigInt(value.slice(`${prefix}bigint:`.length))
      return value
    })
  } catch (cause) {
    throw new OperationStoreError('Invalid operation record', { cause })
  }
}

/** References are immutable once attached, including when writes race or are retried. */
export function checkReference(
  operation: CrossChainOperation | undefined,
  reference: string,
): asserts operation is CrossChainOperation {
  if (!operation) throw new OperationStoreError('Unknown operation')
  if (!reference.trim()) throw new OperationStoreError('Operation reference must not be empty')
  if (reference.includes('\u0000'))
    throw new OperationStoreError('Operation reference must not contain NUL')
  if (operation.reference !== undefined && operation.reference !== reference)
    throw new OperationStoreError('Conflicting operation reference')
}

/** Only a submitted operation, one with a reference, can settle. */
export function checkComplete(
  operation: CrossChainOperation | undefined,
): asserts operation is CrossChainOperation {
  if (!operation) throw new OperationStoreError('Unknown operation')
  if (operation.reference === undefined)
    throw new OperationStoreError('Cannot complete an unsubmitted operation')
}

/** The prune cutoff in Unix milliseconds; rejects anything but a valid Date. */
export function pruneCutoff(options: Readonly<{ completedBefore: Date }>): number {
  const completedBefore: unknown = options?.completedBefore
  const time = completedBefore instanceof Date ? completedBefore.getTime() : Number.NaN
  if (Number.isNaN(time))
    throw new InvalidConfigurationError('prune requires a valid completedBefore Date')
  return time
}

/** Whether prune deletes an operation: only settled ones completed before the cutoff. */
export function isPrunable(operation: CrossChainOperation, cutoff: number): boolean {
  return operation.completedAt !== undefined && operation.completedAt < cutoff
}

/** Reports any failure as OperationStoreError, keeping one that already is. */
export function storeError(cause: unknown): OperationStoreError {
  return cause instanceof OperationStoreError
    ? cause
    : new OperationStoreError('Operation store failed', { cause })
}

/** Only an operation without a submission reference may be released. */
export function checkRelease(
  operation: CrossChainOperation | undefined,
): asserts operation is CrossChainOperation {
  if (!operation) throw new OperationStoreError('Unknown operation')
  if (operation.reference !== undefined)
    throw new OperationStoreError('Cannot release a submitted operation')
}

/**
 * Reports every backend failure, such as I/O or quota errors, as OperationStoreError. Invalid
 * arguments keep their InvalidConfigurationError.
 */
export function guardStore(
  store: { [key in keyof CrossChainOperationStore]-?: NonNullable<CrossChainOperationStore[key]> },
): CrossChainOperationStore {
  const guarded =
    <args extends unknown[], result>(method: (...args: args) => result | Promise<result>) =>
    async (...args: args): Promise<result> => {
      try {
        return await method(...args)
      } catch (cause) {
        if (cause instanceof InvalidConfigurationError) throw cause
        throw storeError(cause)
      }
    }
  return Object.freeze({
    get: guarded(store.get),
    list: guarded(store.list),
    claim: guarded(store.claim),
    setReference: guarded(store.setReference),
    release: guarded(store.release),
    complete: guarded(store.complete),
    prune: guarded(store.prune),
  })
}

/** Whether a parsed record has the complete operation schema for `id`. */
function isOperation(value: unknown, id: string): value is CrossChainOperation {
  return (
    isRecord(value) &&
    value.id === id &&
    isText(id) &&
    isText(value.route) &&
    isText(value.requirementKey) &&
    isRequest(value.request, id) &&
    isQuote(value.quote) &&
    (value.reference === undefined || isReference(value.reference)) &&
    (value.metadata === undefined || isMetadata(value.metadata)) &&
    (value.completedAt === undefined ||
      (Number.isSafeInteger(value.completedAt) && (value.completedAt as number) >= 0))
  )
}

function isRequest(value: unknown, id: string): boolean {
  return (
    isRecord(value) &&
    value.operationId === id &&
    typeof value.amountOut === 'bigint' &&
    Number.isSafeInteger(value.deadlineAt) &&
    Number.isInteger(value.maxSlippageBps) &&
    isAccount(value.from) &&
    isAccount(value.to)
  )
}

function isAccount(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.owner === 'string' &&
    isEvmAddress(value.owner) &&
    typeof value.asset === 'string' &&
    isEvmAddress(value.asset) &&
    Number.isSafeInteger(value.chainId) &&
    (value.chainId as number) > 0 &&
    value.network === `eip155:${value.chainId}` &&
    isText(value.currency) &&
    isTokenDecimals(value.decimals as number)
  )
}

function isQuote(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.amountIn === 'bigint' &&
    isText(value.reference) &&
    Number.isSafeInteger(value.expiresAt) &&
    typeof value.amountOut === 'bigint' &&
    typeof value.minAmountOut === 'bigint' &&
    (value.maxAmountIn === undefined || typeof value.maxAmountIn === 'bigint') &&
    (value.fees === undefined || (Array.isArray(value.fees) && value.fees.every(isFee)))
  )
}

function isFee(value: unknown): boolean {
  return (
    isRecord(value) &&
    isText(value.network) &&
    isText(value.asset) &&
    typeof value.amount === 'bigint' &&
    (value.kind === 'provider' || value.kind === 'gas') &&
    typeof value.includedInAmountIn === 'boolean'
  )
}

function isReference(value: unknown): boolean {
  return isText(value) && !value.includes('\u0000')
}
