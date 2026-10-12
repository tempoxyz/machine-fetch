import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { link, open, readFile, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { CrossChainOperationStore } from '../interfaces/operation.js'
import { checkReference, checkRelease, deserialize, serialize } from './serialization.js'

/** Creates a persistent store in a private directory on a local POSIX filesystem supporting hard links. */
export function fileStore(directory: string): CrossChainOperationStore {
  const root = resolve(directory)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = (id: string, suffix: string) =>
    join(root, `${createHash('sha256').update(id).digest('hex')}.${suffix}`)
  const get = async (id: string) => {
    const value = await read(path(id, 'json'))
    if (value === undefined) return undefined
    const operation = deserialize(value, id)
    const reference = await read(path(id, 'reference'))
    if (reference === undefined) return operation
    checkReference(operation, reference)
    return { ...operation, reference }
  }
  return {
    get,
    claim(operation) {
      return publish(root, path(operation.id, 'json'), serialize(operation))
    },
    async setReference(id, reference) {
      checkReference(await get(id), reference)
      if (!(await publish(root, path(id, 'reference'), reference))) {
        // Another process may have won publication since the initial read.
        checkReference(await get(id), reference)
      }
    },
    async release(id) {
      checkRelease(await get(id))
      await unlink(path(id, 'json'))
      await syncDirectory(root)
    },
  }
}

async function read(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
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
