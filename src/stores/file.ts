import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { link, open, readFile, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { OperationStoreError } from '../core/errors.js'
import type { CrossChainOperationStore } from '../interfaces/operation.js'
import {
  checkReference,
  checkRelease,
  deserialize,
  guardStore,
  serialize,
} from './serialization.js'

/**
 * Occupies an operation's reference slot while it is released, so no reference can be published
 * concurrently. Provider references are never NUL-prefixed.
 */
const releaseMarker = '\u0000released'

/** Creates a persistent store in a private directory on a local POSIX filesystem supporting hard links. */
export function fileStore(directory: string): CrossChainOperationStore {
  const root = resolve(directory)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = (id: string, suffix: 'json' | 'reference') =>
    join(root, `${createHash('sha256').update(id).digest('hex')}.${suffix}`)
  const get = async (id: string) => {
    const value = await read(path(id, 'json'))
    if (value === undefined) return undefined
    const operation = deserialize(value, id)
    const reference = await read(path(id, 'reference'))
    if (reference === releaseMarker) return undefined
    if (reference === undefined) return operation
    checkReference(operation, reference)
    return { ...operation, reference }
  }
  /** Removes a released claim; the marker goes last so no reference can attach in between. */
  const removeReleased = async (id: string) => {
    await unlinkIfPresent(path(id, 'json'))
    await unlinkIfPresent(path(id, 'reference'))
    await syncDirectory(root)
  }
  return guardStore({
    get,
    async claim(operation) {
      // A marker left by an interrupted release belongs to the released claim, not this one.
      if ((await read(path(operation.id, 'reference'))) === releaseMarker)
        await removeReleased(operation.id)
      return publish(root, path(operation.id, 'json'), serialize(operation))
    },
    async setReference(id, reference) {
      checkReference(await get(id), reference)
      if (!(await publish(root, path(id, 'reference'), reference))) {
        // Another process may have won publication, or begun a release, since the initial read.
        checkReference(await get(id), reference)
      }
    },
    async release(id) {
      checkRelease(await get(id))
      if (
        !(await publish(root, path(id, 'reference'), releaseMarker)) &&
        (await read(path(id, 'reference'))) !== releaseMarker
      )
        throw new OperationStoreError('Cannot release a submitted operation')
      await removeReleased(id)
    },
  })
}

async function read(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function publish(directory: string, destination: string, value: string): Promise<boolean> {
  const temporary = join(directory, `${randomUUID()}.tmp`)
  const handle = await open(temporary, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(value, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      // A complete immutable record becomes visible atomically, without overwriting a winner.
      await link(temporary, destination)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      await syncDirectory(directory)
      return false
    }
    await syncDirectory(directory)
    return true
  } finally {
    await unlink(temporary)
  }
}
