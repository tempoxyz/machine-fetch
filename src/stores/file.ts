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

const released = 'released'
const referencePrefix = 'reference:'
/**
 * Records written before generations existed (`<hash>.json` and a raw `<hash>.reference`). They stay
 * readable and referenceable and keep blocking new claims, but cannot be released.
 */
const legacy = -1

/**
 * Creates a persistent store in a private directory on a local POSIX filesystem supporting hard links.
 *
 * Each ID holds numbered generations of immutable files. A generation's single outcome file records
 * either its submission reference or its release, so publishing one excludes the other. Releasing
 * lets the next claim create a new generation; nothing is ever deleted, so no write can race a
 * removal. Records from earlier versions are read as a legacy generation.
 */
export function fileStore(directory: string): CrossChainOperationStore {
  const root = resolve(directory)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = (id: string, generation: number, suffix: 'json' | 'outcome') => {
    const base = join(root, createHash('sha256').update(id).digest('hex'))
    if (generation === legacy) return `${base}.${suffix === 'json' ? 'json' : 'reference'}`
    return `${base}.${generation}.${suffix}`
  }
  /** Reads a generation's outcome, translating a legacy raw reference into the current encoding. */
  const readOutcome = async (id: string, generation: number) => {
    const outcome = await read(path(id, generation, 'outcome'))
    return generation === legacy && outcome !== undefined ? `${referencePrefix}${outcome}` : outcome
  }
  /** The newest generation for an ID, with its raw record and outcome. */
  const latest = async (id: string) => {
    let found: { generation: number; record: string } | undefined
    for (let generation = 0; ; generation++) {
      const record = await read(path(id, generation, 'json'))
      if (record === undefined) break
      found = { generation, record }
    }
    if (!found) {
      const record = await read(path(id, legacy, 'json'))
      if (record === undefined) return undefined
      found = { generation: legacy, record }
    }
    return { ...found, outcome: await readOutcome(id, found.generation) }
  }
  /** The newest generation's operation, unless it was released. */
  const live = async (id: string) => {
    const current = await latest(id)
    if (!current || current.outcome === released) return undefined
    const operation = deserialize(current.record, id)
    return {
      generation: current.generation,
      operation:
        current.outcome === undefined
          ? operation
          : { ...operation, reference: parseReference(current.outcome) },
    }
  }
  /** Publishes a generation's outcome; returns the outcome that won when another came first. */
  const settle = async (id: string, generation: number, outcome: string) => {
    const value = generation === legacy ? parseReference(outcome) : outcome
    return (await publish(root, path(id, generation, 'outcome'), value))
      ? outcome
      : await readOutcome(id, generation)
  }
  return guardStore({
    get: async (id) => (await live(id))?.operation,
    async claim(operation) {
      const current = await latest(operation.id)
      if (current && current.outcome !== released) return false
      const generation = current ? current.generation + 1 : 0
      return publish(root, path(operation.id, generation, 'json'), serialize(operation))
    },
    async setReference(id, reference) {
      // Read the generation once, so a concurrent release and re-claim cannot redirect the write.
      const current = await live(id)
      if (!current) throw new OperationStoreError('Unknown operation')
      checkReference(current.operation, reference)
      const expected = `${referencePrefix}${reference}`
      const outcome = await settle(id, current.generation, expected)
      if (outcome === released) throw new OperationStoreError('Unknown operation')
      if (outcome !== expected) throw new OperationStoreError('Conflicting operation reference')
    },
    async release(id) {
      const current = await live(id)
      if (!current) throw new OperationStoreError('Unknown operation')
      checkRelease(current.operation)
      if (current.generation === legacy)
        throw new OperationStoreError(
          'Records from an earlier fileStore version cannot be released',
        )
      if ((await settle(id, current.generation, released)) !== released)
        throw new OperationStoreError('Cannot release a submitted operation')
    },
  })
}

function parseReference(outcome: string): string {
  if (!outcome.startsWith(referencePrefix))
    throw new OperationStoreError('Invalid operation record')
  return outcome.slice(referencePrefix.length)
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
