import { OperationStoreError } from '../core/errors.js'
import type { CrossChainOperation, CrossChainOperationStore } from '../interfaces/cross-chain.js'

const prefix = '~machine-fetch:'

/**
 * Marks a released generation where one slot holds either a reference or a release. Provider
 * references never contain NUL, and {@link checkReference} rejects any that do.
 */
export const releasedReference = '\u0000released'

/** Versioned JSON with escaped string tags so provider data cannot collide with bigint values. */
export function serialize(operation: CrossChainOperation): string {
  return JSON.stringify({ version: 1, operation }, (_key, value) => {
    if (typeof value === 'bigint') return `${prefix}bigint:${value}`
    if (typeof value === 'string' && value.startsWith(prefix)) return `${prefix}string:${value}`
    if (typeof value === 'function' || typeof value === 'symbol')
      throw new OperationStoreError('Operation data must be JSON serializable')
    return value
  })
}

/** Corrupt or incompatible records fail closed instead of appearing absent. */
export function deserialize(serialized: string, id: string): CrossChainOperation {
  let record: { version?: unknown; operation?: CrossChainOperation } | null
  try {
    record = JSON.parse(serialized, (_key, value) => {
      if (typeof value !== 'string') return value
      if (value.startsWith(`${prefix}string:`)) return value.slice(`${prefix}string:`.length)
      if (value.startsWith(`${prefix}bigint:`))
        return BigInt(value.slice(`${prefix}bigint:`.length))
      return value
    })
  } catch (cause) {
    throw new OperationStoreError('Invalid operation record', { cause })
  }
  if (record?.version !== 1 || record.operation?.id !== id)
    throw new OperationStoreError('Invalid operation record')
  return record.operation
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

/** Only an operation without a submission reference may be released. */
export function checkRelease(
  operation: CrossChainOperation | undefined,
): asserts operation is CrossChainOperation {
  if (!operation) throw new OperationStoreError('Unknown operation')
  if (operation.reference !== undefined)
    throw new OperationStoreError('Cannot release a submitted operation')
}

/** Reports every backend failure, such as I/O or quota errors, as OperationStoreError. */
export function guardStore(store: Required<CrossChainOperationStore>): CrossChainOperationStore {
  const guarded =
    <args extends unknown[], result>(method: (...args: args) => result | Promise<result>) =>
    async (...args: args): Promise<result> => {
      try {
        return await method(...args)
      } catch (cause) {
        if (cause instanceof OperationStoreError) throw cause
        throw new OperationStoreError('Operation store failed', { cause })
      }
    }
  return Object.freeze({
    get: guarded(store.get),
    claim: guarded(store.claim),
    setReference: guarded(store.setReference),
    release: guarded(store.release),
  })
}
