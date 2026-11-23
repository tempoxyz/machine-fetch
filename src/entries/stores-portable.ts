/**
 * `machine-fetch/stores` outside Node.js: every store, with a `FileStore` that throws instead of
 * touching the filesystem, so the entry loads in browsers and workers.
 * @packageDocumentation
 */
import * as LocalStorageStore from '../modules/LocalStorageStore.js'
import * as MemoryStore from '../modules/MemoryStore.js'
import * as OperationStore from '../modules/OperationStore.js'
import { FileStore } from '../stores/file-unsupported.js'

export { FileStore, LocalStorageStore, MemoryStore, OperationStore }
