import type { CrossChainOperationStore } from '../interfaces/cross-chain.js'
import {
  checkComplete,
  checkReference,
  checkRelease,
  deserialize,
  guardStore,
  isPrunable,
  pruneCutoff,
  serialize,
  serializeClaim,
} from './serialization.js'

/**
 * Creates isolated process-local state for tests and demos; it does not survive a restart. Records
 * are kept serialized, so every read is a fresh snapshot validated like a persistent store's.
 */
export function memoryStore(): CrossChainOperationStore {
  const records = new Map<string, string>()
  const get = (id: string) => {
    const record = records.get(id)
    return record === undefined ? undefined : deserialize(record, id)
  }
  return guardStore({
    get,
    list() {
      // Every record was validated when written, so a memory store never reports errors.
      const operations = [...records].map(([id, record]) => deserialize(record, id))
      return { operations, errors: [] }
    },
    claim(operation) {
      const record = serializeClaim(operation)
      if (records.has(operation.id)) return false
      records.set(operation.id, record)
      return true
    },
    setReference(id, reference) {
      const operation = get(id)
      checkReference(operation, reference)
      records.set(id, serialize({ ...operation, reference }))
    },
    release(id) {
      checkRelease(get(id))
      records.delete(id)
    },
    complete(id) {
      const operation = get(id)
      checkComplete(operation)
      if (operation.completedAt !== undefined) return
      records.set(id, serialize({ ...operation, completedAt: Date.now() }))
    },
    prune(options) {
      const cutoff = pruneCutoff(options)
      const pruned: string[] = []
      for (const [id, record] of records) {
        if (!isPrunable(deserialize(record, id), cutoff)) continue
        records.delete(id)
        pruned.push(id)
      }
      return pruned
    },
  })
}
