import { OperationStoreError } from '../core/errors.js'
import type { CrossChainOperationStore } from '../interfaces/cross-chain.js'
import {
  checkReference,
  checkRelease,
  deserialize,
  guardStore,
  serialize,
} from './serialization.js'

/** Browser storage and same-origin locks; use the same prefix in every tab sharing operations. */
export type LocalStorageStoreOptions = Readonly<{
  /** Namespace within localStorage. @default machine-fetch:operations */
  prefix?: string
  /** Defaults to globalThis.localStorage. */
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  /** Defaults to navigator.locks; required for atomic cross-tab claims. */
  locks?: Pick<LockManager, 'request'>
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
  return guardStore({
    get,
    claim(operation) {
      // Snapshot before waiting for another tab's lock.
      const value = serialize(operation)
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
  })
}
