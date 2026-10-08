import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import type { CrossChainOperationStore } from '../interfaces/operation.js'
import { checkReference, deserialize, serialize } from './serialization.js'

/** Creates a persistent store in a private directory on a local POSIX filesystem supporting hard links. */
export function fileStore(directory: string): CrossChainOperationStore {
  const root = resolve(directory)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = (id: string, suffix: string) =>
    join(root, `${createHash('sha256').update(id).digest('hex')}.${suffix}`)
  const get = (id: string) => {
    const value = read(path(id, 'json'))
    if (value === undefined) return undefined
    const operation = deserialize(value, id)
    const reference = read(path(id, 'reference'))
    if (reference === undefined) return operation
    checkReference(operation, reference)
    return { ...operation, reference }
  }
  return {
    get,
    claim(operation) {
      return publish(root, path(operation.id, 'json'), serialize(operation))
    },
    setReference(id, reference) {
      checkReference(get(id), reference)
      if (!publish(root, path(id, 'reference'), reference)) {
        // Another process may have won publication since the initial read.
        checkReference(get(id), reference)
      }
    },
  }
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function syncDirectory(directory: string): void {
  const descriptor = openSync(directory, 'r')
  try {
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

function publish(directory: string, destination: string, value: string): boolean {
  const temporary = join(directory, `${randomUUID()}.tmp`)
  const descriptor = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(descriptor, value, 'utf8')
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    try {
      // A complete immutable record becomes visible atomically, without overwriting a winner.
      linkSync(temporary, destination)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      syncDirectory(directory)
      return false
    }
    syncDirectory(directory)
    return true
  } finally {
    unlinkSync(temporary)
  }
}
