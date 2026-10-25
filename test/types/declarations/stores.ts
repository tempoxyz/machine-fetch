/**
 * Declaration-emit contract: a consumer exporting values it built from the store entries with inferred types.
 * `pnpm check:package` emits declarations, so a type the entry does not name fails (TS2742).
 */
import { FileStore } from 'machine-fetch/stores/file'
import { LocalStorageStore } from 'machine-fetch/stores/local-storage'
import { MemoryStore } from 'machine-fetch/stores/memory'

export const memory = MemoryStore.create()
export const localStorage = LocalStorageStore.create()
export const file = FileStore.create({ directory: '/var/lib/machine-fetch' })
