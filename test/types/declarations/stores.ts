/**
 * Declaration-emit contract: a consumer exporting values it built from machine-fetch/stores with inferred
 * types. `pnpm check:package` emits declarations, so a type the entry does not name fails (TS2742).
 */
import { FileStore, LocalStorageStore, MemoryStore } from 'machine-fetch/stores'

export const memory = MemoryStore.create()
export const localStorage = LocalStorageStore.create()
export const file = FileStore.create({ directory: '/var/lib/machine-fetch' })
