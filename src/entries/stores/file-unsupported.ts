/**
 * `machine-fetch/stores/file` outside Node.js. FileStore keeps operations on the local filesystem,
 * so this stand-in imports without `node:fs` and `FileStore.create` throws instead.
 * @packageDocumentation
 */
import { InvalidConfigurationError } from '../../core/errors.js'
import type * as Module from '../../modules/FileStore.js'

function create(): never {
  throw new InvalidConfigurationError(
    'FileStore needs Node.js filesystem access; use MemoryStore, LocalStorageStore, or another operation store',
  )
}

/** FileStore outside Node.js: {@link Module.create} throws `Errors.InvalidConfigurationError`. */
export const FileStore: typeof Module = Object.freeze({ create })
