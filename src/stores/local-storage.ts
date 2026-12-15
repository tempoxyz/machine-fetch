import { OperationStoreError } from '../core/errors.js'
import type {
  CrossChainOperation,
  CrossChainOperationListError,
  CrossChainOperationStore,
} from '../interfaces/cross-chain.js'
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
  storeError,
} from './serialization.js'

/** Browser storage and same-origin locks; use the same prefix in every tab sharing operations. */
export type LocalStorageStoreOptions = Readonly<{
  /** Namespace within localStorage. @default machine-fetch:operations */
  prefix?: string | undefined
  /** Storage to write; `key` and `length` enumerate operations for `list`. @default globalThis.localStorage */
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'> | undefined
  /** Lock manager for atomic cross-tab claims. @default navigator.locks */
  locks?: Pick<LockManager, 'request'> | undefined
}>

/** Persists browser operations across reloads using localStorage and exclusive Web Locks. */
export function localStorageStore(
  options: LocalStorageStoreOptions = {},
): CrossChainOperationStore {
  const storage = options.storage ?? globalThis.localStorage
  const locks = options.locks ?? globalThis.navigator?.locks
  if (!storage || !locks) throw new OperationStoreError('localStorage and Web Locks are required')
  const prefix = options.prefix ?? 'machine-fetch:operations'
  const key = (id: string) => JSON.stringify([prefix, id])
  const get = (id: string) => {
    const value = storage.getItem(key(id))
    return value === null ? undefined : deserialize(value, id)
  }
  /** The operation, or undefined when it is absent or unreadable. */
  const readable = (id: string) => {
    try {
      return get(id)
    } /* Stryker disable next-line BlockStatement: an empty catch returns undefined too */ catch {
      return undefined
    }
  }
  /** The ID candidate in a storage key; only keys that `key` reproduces exactly belong here. */
  const candidateId = (storageKey: string | null): unknown => {
    try {
      return (JSON.parse(String(storageKey)) as readonly unknown[])[1]
    } catch {
      // Not JSON, so not a key this store wrote; the result is undefined and the key is skipped.
    }
  }
  /** IDs of every record under this prefix, collected first since removal shifts indices. */
  const ids = () => {
    const found: string[] = []
    for (let index = 0; index < storage.length; index++) {
      const storageKey = storage.key(index)
      const id = candidateId(storageKey)
      if (typeof id === 'string' && key(id) === storageKey) found.push(id)
    }
    return found
  }
  return guardStore({
    get,
    list() {
      const operations: CrossChainOperation[] = []
      const errors: CrossChainOperationListError[] = []
      for (const id of ids()) {
        try {
          // Another tab may remove an operation while this one enumerates.
          const operation = get(id)
          if (operation) operations.push(operation)
        } catch (cause) {
          errors.push({ key: key(id), error: storeError(cause) })
        }
      }
      return { operations, errors }
    },
    claim(operation) {
      // Snapshot before waiting for another tab's lock.
      const value = serializeClaim(operation)
      const id = operation.id
      return locks.request(key(id), () => {
        if (storage.getItem(key(id)) !== null) return false
        storage.setItem(key(id), value)
        return true
      })
    },
    setReference(id, reference) {
      return locks.request(key(id), () => {
        const operation = get(id)
        checkReference(operation, reference)
        storage.setItem(key(id), serialize({ ...operation, reference }))
      })
    },
    release(id) {
      return locks.request(key(id), () => {
        checkRelease(get(id))
        storage.removeItem(key(id))
      })
    },
    complete(id) {
      return locks.request(key(id), () => {
        const operation = get(id)
        checkComplete(operation)
        if (operation.completedAt !== undefined) return
        storage.setItem(key(id), serialize({ ...operation, completedAt: Date.now() }))
      })
    },
    async prune(options) {
      const cutoff = pruneCutoff(options)
      const pruned: string[] = []
      for (const id of ids()) {
        // Unreadable records are left for list to report; prune never deletes what it cannot read.
        const removed = await locks.request(key(id), () => {
          const operation = readable(id)
          if (!operation || !isPrunable(operation, cutoff)) return false
          storage.removeItem(key(id))
          return true
        })
        if (removed) pruned.push(id)
      }
      return pruned
    },
  })
}
