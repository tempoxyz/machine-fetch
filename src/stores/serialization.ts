import { OperationStoreError } from '../core/errors.js'
import type { CrossChainOperation } from '../interfaces/operation.js'

const prefix = '~machine-fetch:'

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
  const record = JSON.parse(serialized, (_key, value) => {
    if (typeof value !== 'string') return value
    if (value.startsWith(`${prefix}string:`)) return value.slice(`${prefix}string:`.length)
    if (value.startsWith(`${prefix}bigint:`)) return BigInt(value.slice(`${prefix}bigint:`.length))
    return value
  })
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
