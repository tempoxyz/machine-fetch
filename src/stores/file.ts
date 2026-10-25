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

/** Files that name an ID: its generation-0 record, or the marker of its first prune. */
const idFile = /^([\da-f]{64})\.(?:json|pruned)$/

/** Temporary files written by {@link publish}. */
const temporaryFile = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.tmp$/

/**
 * Generations a claim may create per operation ID since its last prune. Each read walks every
 * generation, so a bound keeps reads cheap; an ID released this many times is almost certainly a
 * retry loop, and further claims fail. Reads still walk past it, so generations that earlier
 * versions, which had no bound, wrote beyond it stay visible.
 */
const maxGenerations = 100

/**
 * Prefix of the value a reference file holds when recovery completed a submission that saved no
 * reference; the completion time follows. Like {@link releasedReference}, it starts with NUL.
 */
const completedPrefix = '\u0000completed:'

/** A stored Unix-millisecond time. */
const storedTime = /^\d{1,15}$/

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

/** One consistent read of an ID's newest generation. */
type Snapshot = Readonly<{
  /** First generation that no prune removed; prune markers lead past the rest. */
  start: number
  /** The newest generation since `start`, when one exists. */
  generation: number | undefined
  record: string | undefined
  reference: string | undefined
  completed: string | undefined
}>

/**
 * Creates a persistent store in a private directory on a local POSIX filesystem supporting hard links.
 *
 * Each ID holds numbered generations of immutable files. A generation's single reference file holds
 * either its submission reference, a release marker, or the completion of a submission recovered
 * without a reference, so publishing one excludes the others. Releasing lets the next claim create
 * a new generation. A settled generation's completion file holds the time `complete` first
 * recorded.
 *
 * `prune` first publishes a marker naming the generation after the pruned one, then deletes the
 * pruned generations' files. Reads start past every marker, so a pruned ID reads as absent at
 * once and its next claim starts a new generation that no leftover file can reach. Every read
 * checks that no marker appeared while it read and otherwise reads again, so it never reports a
 * half-deleted generation, such as a submitted one without its reference, and a claim or write
 * racing a prune either lands before the marker, where prune sees it, or reports the operation
 * unknown or claims anew. Markers stay, a few bytes per pruned ID.
 *
 * Generation 0 uses the original `<hash>.json` and `<hash>.reference` names and records stay in
 * the format 0.4 reads, so workers on 0.4 and on this version can share a directory during a
 * rolling upgrade or a rollback and contend for the same claims. Workers on 0.4 do not know prune
 * markers or reference-less completions: call `prune` only once every worker sharing the
 * directory runs this version.
 *
 * The directory must be owned by the current user and not writable by group or others, since
 * anyone who can write it can forge or erase claims. A claim creates at most 100 generations per
 * ID since its last prune; reads also see later generations that earlier versions wrote.
 * Temporary files older than an hour, left by interrupted writes, are removed on creation.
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
  const path = (
    digest: string,
    generation: number,
    suffix: 'json' | 'reference' | 'completed' | 'pruned',
  ) => join(root, `${digest}${generation ? `.${generation}` : ''}.${suffix}`)
  /** Whether a prune published a marker at `start` since a read began there. */
  const moved = async (digest: string, start: number) =>
    (await read(path(digest, start, 'pruned'))) !== undefined
  /** The first generation no prune removed, following each prune's marker. */
  const startOf = async (digest: string) => {
    let generation = 0
    for (;;) {
      const marker = await read(path(digest, generation, 'pruned'))
      if (marker === undefined) return generation
      const next = storedTime.test(marker) ? Number(marker) : 0
      // Markers only move forward, so a corrupt one cannot send reads back into pruned files.
      if (next <= generation) throw new OperationStoreError('Invalid operation record')
      generation = next
    }
  }
  /** The newest generation's files, read again until no prune began meanwhile. */
  const latest = async (digest: string): Promise<Snapshot> => {
    for (;;) {
      const start = await startOf(digest)
      let generation: number | undefined
      let record: string | undefined
      for (let next = start; ; next++) {
        const found = await read(path(digest, next, 'json'))
        if (found === undefined) break
        generation = next
        record = found
      }
      const reference =
        generation === undefined ? undefined : await read(path(digest, generation, 'reference'))
      const completed =
        generation === undefined ? undefined : await read(path(digest, generation, 'completed'))
      // Markers are never removed, so no marker now means no deletion overlapped these reads.
      if (await moved(digest, start)) continue
      return { start, generation, record, reference, completed }
    }
  }
  /** The newest generation's operation, unless it was released; `id` is validated against it. */
  const live = async (digest: string, id?: string) => {
    const current = await latest(digest)
    const { start, generation, record, reference, completed } = current
    if (generation === undefined || record === undefined || reference === releasedReference)
      return undefined
    const recorded = id ?? recordId(record)
    // Never report a record under the wrong identity.
    if (hash(recorded) !== digest) throw new OperationStoreError('Invalid operation record')
    const operation = deserialize(record, recorded)
    if (reference?.startsWith(completedPrefix)) {
      const time = reference.slice(completedPrefix.length)
      if (!storedTime.test(time)) throw new OperationStoreError('Invalid operation record')
      return { start, generation, operation: { ...operation, completedAt: Number(time) } }
    }
    if (reference === undefined) return { start, generation, operation }
    // Persisted references are validated like new ones, so corrupt recovery state fails closed.
    checkReference(operation, reference)
    if (completed !== undefined && !storedTime.test(completed))
      throw new OperationStoreError('Invalid operation record')
    return {
      start,
      generation,
      operation: {
        ...operation,
        reference,
        ...(completed === undefined ? {} : { completedAt: Number(completed) }),
      },
    }
  }
  /** The live generation of a known ID, or Unknown operation. */
  const known = async (id: string) => {
    const current = await live(hash(id), id)
    if (!current) throw new OperationStoreError('Unknown operation')
    return current
  }
  /** Rejects a write that a prune of its generation may have overtaken; the file it left is never read. */
  const unpruned = async (id: string, start: number) => {
    if (await moved(hash(id), start)) throw new OperationStoreError('Unknown operation')
  }
  /** Publishes a generation's reference file; returns the value that won when another came first. */
  const settle = async (id: string, generation: number, value: string) => {
    const file = path(hash(id), generation, 'reference')
    return (await publish(root, file, value)) ? value : await read(file)
  }
  /** Each ID under its first file name, once. */
  const names = async () => {
    const found = new Map<string, string>()
    for (const name of await readdir(root)) {
      const digest = idFile.exec(name)?.[1]
      if (digest && !found.has(digest)) found.set(digest, name)
    }
    return found
  }
  /** Deletes generations `first` to `last`, newest first, so `first`'s record goes last. */
  const removeRange = async (digest: string, first: number, last: number) => {
    for (let generation = last; generation >= first; generation--)
      for (const suffix of ['completed', 'reference', 'json'] as const)
        await remove(path(digest, generation, suffix))
  }
  /**
   * Finishes deleting pruned generations that an interrupted prune left; no read reaches them. A
   * range whose first record is gone was fully deleted.
   */
  const sweep = async (digest: string) => {
    let generation = 0
    const end = await startOf(digest)
    while (generation < end) {
      const next = Number(await read(path(digest, generation, 'pruned')))
      if ((await read(path(digest, generation, 'json'))) !== undefined)
        await removeRange(digest, generation, next - 1)
      generation = next
    }
  }
  const complete = async (id: string): Promise<void> => {
    const { start, generation, operation } = await known(id)
    checkComplete(operation)
    if (operation.completedAt !== undefined) return
    const now = String(Date.now())
    if (operation.reference === undefined) {
      // In the reference slot, so a late reference or release cannot follow a completion.
      const value = completedPrefix + now
      // Another worker filled the slot first: complete what it left, or report it released.
      if ((await settle(id, generation, value)) !== value) return complete(id)
    } else {
      // The first completion wins; a concurrent one recorded nearly the same time.
      await publish(root, path(hash(id), generation, 'completed'), now)
    }
    await unpruned(id, start)
  }
  return guardStore({
    get: async (id) => (await live(hash(id), id))?.operation,
    async list() {
      const operations: CrossChainOperation[] = []
      const errors: CrossChainOperationListError[] = []
      for (const [digest, name] of await names()) {
        try {
          const current = await live(digest)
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
        const digest = hash(id)
        for (;;) {
          const current = await latest(digest)
          if (current.generation !== undefined && current.reference !== releasedReference)
            return false
          const generation =
            current.generation === undefined ? current.start : current.generation + 1
          if (generation - current.start >= maxGenerations)
            throw new OperationStoreError('Operation ID has reached its generation limit')
          const published = await publish(root, path(digest, generation, 'json'), record)
          // A prune that overtook this claim left its file where no read reaches; claim anew.
          if (!(await moved(digest, current.start))) return published
        }
      })()
    },
    async setReference(id, reference) {
      // Read the generation once, so a concurrent release and re-claim cannot redirect the write.
      const { start, generation, operation } = await known(id)
      checkReference(operation, reference)
      const winner = await settle(id, generation, reference)
      if (winner === releasedReference) throw new OperationStoreError('Unknown operation')
      if (winner?.startsWith(completedPrefix))
        throw new OperationStoreError('Cannot attach a reference to a completed operation')
      if (winner !== reference) throw new OperationStoreError('Conflicting operation reference')
      await unpruned(id, start)
    },
    async release(id) {
      const { start, generation, operation } = await known(id)
      checkRelease(operation)
      const winner = await settle(id, generation, releasedReference)
      if (winner?.startsWith(completedPrefix))
        throw new OperationStoreError('Cannot release a completed operation')
      if (winner !== releasedReference)
        throw new OperationStoreError('Cannot release a submitted operation')
      await unpruned(id, start)
    },
    complete,
    async prune(options) {
      const cutoff = pruneCutoff(options)
      const pruned: string[] = []
      for (const digest of (await names()).keys()) {
        let current: Awaited<ReturnType<typeof live>>
        try {
          await sweep(digest)
          current = await live(digest)
        } catch {
          // Unreadable records are left for list to report; prune never deletes what it cannot read.
          continue
        }
        if (!current || !isPrunable(current.operation, cutoff)) continue
        const { start, generation, operation } = current
        // Reads move past the pruned generations at once, before any file is deleted.
        const marker = path(digest, start, 'pruned')
        const next = String(generation + 1)
        if (!(await publish(root, marker, next)) && (await read(marker)) !== next) continue
        await removeRange(digest, start, generation)
        pruned.push(operation.id)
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
