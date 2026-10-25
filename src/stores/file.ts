import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { link, open, readdir, readFile, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { InvalidConfigurationError, OperationStoreError } from '../core/errors.js'
import { isRecord, isText } from '../core/validate.js'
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
  recordId,
  releasedReference,
  serializeClaim,
  storeError,
} from './serialization.js'

/** Generation-0 record files, one per operation ID ever claimed. */
const firstGeneration = /^([\da-f]{64})\.json$/

/** Temporary files written by {@link publish}. */
const temporaryFile = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.tmp$/

/**
 * Generations a claim may create per operation ID. Each read walks every generation, so a bound
 * keeps reads cheap; an ID released this many times is almost certainly a retry loop, and further
 * claims fail. Reads still walk past it, so generations that earlier versions, which had no bound,
 * wrote beyond it stay visible.
 */
const maxGenerations = 100

/**
 * Age after which a temporary file is a crash leftover. Publication holds one for milliseconds;
 * removing a file a stalled writer still needs only makes that write fail.
 */
const staleTemporaryMs = 60 * 60 * 1000

/** Options for {@link fileStore}. */
export type FileStoreOptions = Readonly<{
  /** Directory that holds the records; must not be shared with other data. */
  directory: string
}>

/**
 * Creates a persistent store in a private directory on a local POSIX filesystem supporting hard links.
 *
 * Each ID holds numbered generations of immutable files. A generation's single reference file holds
 * either its submission reference or a release marker, so publishing one excludes the other.
 * Releasing lets the next claim create a new generation. A settled generation's completion file
 * holds the time `complete` first recorded. Only `prune` deletes, and only the files of operations
 * completed before its cutoff, newest generation first. Generation 0 uses the original `<hash>.json` and `<hash>.reference` names, so
 * stores written by, and workers running, earlier versions contend for the same claims.
 *
 * The directory must be owned by the current user and not writable by group or others, since
 * anyone who can write it can forge or erase claims. A claim creates at most 100 generations per
 * ID; reads also see later generations that earlier versions wrote. Temporary files older than an
 * hour, left by interrupted writes, are removed on creation.
 */
export function fileStore(options: FileStoreOptions): CrossChainOperationStore {
  const directory: unknown = isRecord(options) ? options.directory : undefined
  if (!isText(directory))
    throw new InvalidConfigurationError('FileStore directory must be a non-empty path')
  const root = resolve(directory)
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
  } catch (cause) {
    throw new OperationStoreError('Cannot create the operation store directory', { cause })
  }
  checkDirectory(root)
  removeStaleTemporaryFiles(root)
  const hash = (id: string) => createHash('sha256').update(id).digest('hex')
  const path = (id: string, generation: number, suffix: 'json' | 'reference' | 'completed') =>
    join(root, `${hash(id)}${generation ? `.${generation}` : ''}.${suffix}`)
  /** The newest generation for an ID, with its raw record and reference file. */
  const latest = async (id: string) => {
    let found: { generation: number; record: string } | undefined
    for (let generation = 0; ; generation++) {
      const record = await read(path(id, generation, 'json'))
      if (record === undefined) break
      found = { generation, record }
    }
    if (!found) return undefined
    return { ...found, reference: await read(path(id, found.generation, 'reference')) }
  }
  /** The newest generation's operation, unless it was released. */
  const live = async (id: string) => {
    const current = await latest(id)
    if (!current || current.reference === releasedReference) return undefined
    const operation = deserialize(current.record, id)
    if (current.reference === undefined) return { generation: current.generation, operation }
    // Persisted references are validated like new ones, so corrupt recovery state fails closed.
    checkReference(operation, current.reference)
    const completed = await read(path(id, current.generation, 'completed'))
    if (completed !== undefined && !/^\d{1,15}$/.test(completed))
      throw new OperationStoreError('Invalid operation record')
    return {
      generation: current.generation,
      operation: {
        ...operation,
        reference: current.reference,
        ...(completed === undefined ? {} : { completedAt: Number(completed) }),
      },
    }
  }
  /** The ID a generation-0 file holds; a file named for another ID is corrupt. */
  const fileId = async (name: string, digest: string) => {
    const record = await read(join(root, name))
    // Pruning may remove a record while this enumerates.
    if (record === undefined) return undefined
    const id = recordId(record)
    // Never report a record under the wrong identity.
    if (hash(id) !== digest) throw new OperationStoreError('Invalid operation record')
    return id
  }
  /** A generation-0 file's live operation; unreadable records are left for list to report. */
  const readable = async (name: string, digest: string) => {
    try {
      const id = await fileId(name, digest)
      if (id === undefined) return undefined
      const current = await live(id)
      return current && { id, ...current }
    } catch {
      return undefined
    }
  }
  /** Publishes a generation's reference file; returns the value that won when another came first. */
  const settle = async (id: string, generation: number, value: string) =>
    (await publish(root, path(id, generation, 'reference'), value))
      ? value
      : await read(path(id, generation, 'reference'))
  return guardStore({
    get: async (id) => (await live(id))?.operation,
    async list() {
      const operations: CrossChainOperation[] = []
      const errors: CrossChainOperationListError[] = []
      for (const name of await readdir(root)) {
        const digest = firstGeneration.exec(name)?.[1]
        if (!digest) continue
        try {
          const id = await fileId(name, digest)
          const current = id === undefined ? undefined : await live(id)
          if (current) operations.push(current.operation)
        } catch (cause) {
          errors.push({ key: name, error: storeError(cause) })
        }
      }
      return { operations, errors }
    },
    claim(operation) {
      // Snapshot before any read, so later caller mutations cannot reach the saved record.
      const id = operation.id
      const record = serializeClaim(operation)
      return (async () => {
        const current = await latest(id)
        if (current && current.reference !== releasedReference) return false
        const generation = current ? current.generation + 1 : 0
        if (generation >= maxGenerations)
          throw new OperationStoreError('Operation ID has reached its generation limit')
        return publish(root, path(id, generation, 'json'), record)
      })()
    },
    async setReference(id, reference) {
      // Read the generation once, so a concurrent release and re-claim cannot redirect the write.
      const current = await live(id)
      if (!current) throw new OperationStoreError('Unknown operation')
      checkReference(current.operation, reference)
      const winner = await settle(id, current.generation, reference)
      if (winner === releasedReference) throw new OperationStoreError('Unknown operation')
      if (winner !== reference) throw new OperationStoreError('Conflicting operation reference')
    },
    async release(id) {
      const current = await live(id)
      if (!current) throw new OperationStoreError('Unknown operation')
      checkRelease(current.operation)
      if ((await settle(id, current.generation, releasedReference)) !== releasedReference)
        throw new OperationStoreError('Cannot release a submitted operation')
    },
    async complete(id) {
      const current = await live(id)
      if (!current) throw new OperationStoreError('Unknown operation')
      checkComplete(current.operation)
      if (current.operation.completedAt !== undefined) return
      // The first completion wins; a concurrent one recorded nearly the same time.
      await publish(root, path(id, current.generation, 'completed'), String(Date.now()))
    },
    async prune(options) {
      const cutoff = pruneCutoff(options)
      const pruned: string[] = []
      for (const name of await readdir(root)) {
        const digest = firstGeneration.exec(name)?.[1]
        if (!digest) continue
        const found = await readable(name, digest)
        if (!found || !isPrunable(found.operation, cutoff)) continue
        // Newest first, so a concurrent read never sees an older generation as the latest.
        for (let generation = found.generation; generation >= 0; generation--)
          for (const suffix of ['completed', 'reference', 'json'] as const)
            await remove(path(found.id, generation, suffix))
        pruned.push(found.id)
      }
      if (pruned.length) await syncDirectory(root)
      return pruned
    },
  })
}

/** Rejects a directory that another user could write, since its records gate submissions. */
function checkDirectory(root: string): void {
  const getuid = process.getuid
  if (getuid === undefined)
    throw new InvalidConfigurationError('The file store requires a POSIX platform')
  const stats = statSync(root)
  if (stats.uid !== getuid())
    throw new InvalidConfigurationError('The operation store directory must be owned by this user')
  if (stats.mode & 0o022)
    throw new InvalidConfigurationError(
      'The operation store directory must not be writable by group or others',
    )
}

/** Removes temporary files that interrupted writes left behind. */
function removeStaleTemporaryFiles(root: string): void {
  const now = Date.now()
  try {
    for (const name of readdirSync(root)) {
      if (!temporaryFile.test(name)) continue
      const path = join(root, name)
      try {
        if (now - lstatSync(path).mtimeMs > staleTemporaryMs) unlinkSync(path)
      } catch (error) {
        // Another store may remove the same leftover first.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  } catch (cause) {
    throw new OperationStoreError('Cannot remove stale temporary files', { cause })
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

async function remove(path: string): Promise<void> {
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
      await handle.writeFile(value)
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
