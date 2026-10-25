/**
 * machine-fetch 0.4 record reader and file store, copied from its src/stores/serialization.ts and
 * src/stores/file.ts, so tests prove that records and directories this version writes stay readable
 * by workers still running 0.4.
 */
import { createHash, randomUUID } from 'node:crypto'
import { link, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { OperationStoreError } from '../../src/core/errors.js'
import { isEvmAddress, isRecord, isTokenDecimals } from '../../src/core/validate.js'
import type {
  CrossChainOperation,
  CrossChainOperationStore,
} from '../../src/interfaces/cross-chain.js'

const prefix = '~machine-fetch:'

/**
 * Marks a released generation where one slot holds either a reference or a release. Provider
 * references never contain NUL, and {@link checkReference} rejects any that do.
 */
export const releasedReference = '\u0000released'

/** Versioned JSON with escaped string tags so provider data cannot collide with bigint values. */
export function serialize(operation: CrossChainOperation): string {
  return JSON.stringify({ version: 1, operation }, (_key, value) => {
    if (typeof value === 'bigint') return `${prefix}bigint:${value}`
    if (typeof value === 'string' && value.startsWith(prefix)) return `${prefix}string:${value}`
    if (typeof value === 'function' || typeof value === 'symbol')
      throw new OperationStoreError('Operation data must be JSON serializable')
    return value
  })
}

/** Corrupt, incompatible, or incomplete records fail closed instead of appearing absent. */
export function deserialize(serialized: string, id: string): CrossChainOperation {
  const record = parse(serialized)
  if (!isRecord(record) || record.version !== 1 || !isOperation(record.operation, id))
    throw new OperationStoreError('Invalid operation record')
  return record.operation
}

/** The operation ID a record claims to hold; {@link deserialize} still validates the record. */
export function recordId(serialized: string): string {
  const record = parse(serialized)
  const id = isRecord(record) && isRecord(record.operation) ? record.operation.id : undefined
  if (!isText(id)) throw new OperationStoreError('Invalid operation record')
  return id
}

function parse(serialized: string): unknown {
  try {
    return JSON.parse(serialized, (_key, value) => {
      if (typeof value !== 'string') return value
      if (value.startsWith(`${prefix}string:`)) return value.slice(`${prefix}string:`.length)
      if (value.startsWith(`${prefix}bigint:`))
        return BigInt(value.slice(`${prefix}bigint:`.length))
      return value
    })
  } catch (cause) {
    throw new OperationStoreError('Invalid operation record', { cause })
  }
}

/** References are immutable once attached, including when writes race or are retried. */
export function checkReference(
  operation: CrossChainOperation | undefined,
  reference: string,
): asserts operation is CrossChainOperation {
  if (!operation) throw new OperationStoreError('Unknown operation')
  if (!reference.trim()) throw new OperationStoreError('Operation reference must not be empty')
  if (reference.includes('\u0000'))
    throw new OperationStoreError('Operation reference must not contain NUL')
  if (operation.reference !== undefined && operation.reference !== reference)
    throw new OperationStoreError('Conflicting operation reference')
}

/** Only an operation without a submission reference may be released. */
export function checkRelease(
  operation: CrossChainOperation | undefined,
): asserts operation is CrossChainOperation {
  if (!operation) throw new OperationStoreError('Unknown operation')
  if (operation.reference !== undefined)
    throw new OperationStoreError('Cannot release a submitted operation')
}

/** Reports every backend failure, such as I/O or quota errors, as OperationStoreError. */
export function guardStore(
  store: { [key in keyof CrossChainOperationStore]-?: NonNullable<CrossChainOperationStore[key]> },
): CrossChainOperationStore {
  const guarded =
    <args extends unknown[], result>(method: (...args: args) => result | Promise<result>) =>
    async (...args: args): Promise<result> => {
      try {
        return await method(...args)
      } catch (cause) {
        if (cause instanceof OperationStoreError) throw cause
        throw new OperationStoreError('Operation store failed', { cause })
      }
    }
  return Object.freeze({
    get: guarded(store.get),
    list: guarded(store.list),
    claim: guarded(store.claim),
    setReference: guarded(store.setReference),
    release: guarded(store.release),
  })
}

/** Whether a parsed record has the complete operation schema for `id`. */
function isOperation(value: unknown, id: string): value is CrossChainOperation {
  return (
    isRecord(value) &&
    value.id === id &&
    isText(id) &&
    isText(value.route) &&
    isText(value.requirementKey) &&
    isRequest(value.request, id) &&
    isQuote(value.quote) &&
    (value.reference === undefined || isReference(value.reference))
  )
}

function isRequest(value: unknown, id: string): boolean {
  return (
    isRecord(value) &&
    value.operationId === id &&
    typeof value.amountOut === 'bigint' &&
    Number.isSafeInteger(value.deadline) &&
    Number.isInteger(value.maxSlippageBps) &&
    isAccount(value.from) &&
    isAccount(value.to)
  )
}

function isAccount(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.owner === 'string' &&
    isEvmAddress(value.owner) &&
    typeof value.asset === 'string' &&
    isEvmAddress(value.asset) &&
    Number.isSafeInteger(value.chainId) &&
    (value.chainId as number) > 0 &&
    value.network === `eip155:${value.chainId}` &&
    isText(value.currency) &&
    isTokenDecimals(value.decimals as number)
  )
}

function isQuote(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.amountIn === 'bigint' &&
    isText(value.reference) &&
    Number.isSafeInteger(value.expiresAt) &&
    typeof value.amountOut === 'bigint' &&
    typeof value.minAmountOut === 'bigint' &&
    (value.maxAmountIn === undefined || typeof value.maxAmountIn === 'bigint') &&
    (value.fees === undefined || (Array.isArray(value.fees) && value.fees.every(isFee)))
  )
}

function isFee(value: unknown): boolean {
  return (
    isRecord(value) &&
    isText(value.network) &&
    isText(value.asset) &&
    typeof value.amount === 'bigint' &&
    (value.kind === 'provider' || value.kind === 'gas') &&
    typeof value.includedInAmountIn === 'boolean'
  )
}

function isReference(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\u0000')
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

/**
 * machine-fetch 0.4's file store, copied from its src/stores/file.ts with this reader, so tests
 * prove that a directory this version writes stays usable by workers still running 0.4.
 */
export function fileStore(directory: string): FileStore {
  const root = resolve(directory)
  const hash = (id: string) => createHash('sha256').update(id).digest('hex')
  const path = (id: string, generation: number, suffix: 'json' | 'reference') =>
    join(root, `${hash(id)}${generation ? `.${generation}` : ''}.${suffix}`)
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
  const live = async (id: string) => {
    const current = await latest(id)
    if (!current || current.reference === releasedReference) return undefined
    const operation = deserialize(current.record, id)
    if (current.reference === undefined) return { generation: current.generation, operation }
    checkReference(operation, current.reference)
    return {
      generation: current.generation,
      operation: { ...operation, reference: current.reference },
    }
  }
  const settle = async (id: string, generation: number, value: string) =>
    (await publish(path(id, generation, 'reference'), value))
      ? value
      : await read(path(id, generation, 'reference'))
  return {
    get: async (id) => (await live(id))?.operation,
    // 0.4's list returned the operations alone and failed on any unreadable record.
    async list() {
      const operations: CrossChainOperation[] = []
      for (const name of await readdir(root)) {
        const digest = /^([\da-f]{64})\.json$/.exec(name)?.[1]
        if (!digest) continue
        const id = recordId(String(await readFile(join(root, name))))
        if (hash(id) !== digest) throw new OperationStoreError('Invalid operation record')
        const current = await live(id)
        if (current) operations.push(current.operation)
      }
      return operations
    },
    claim(operation) {
      const id = operation.id
      const record = serialize(operation)
      return (async () => {
        const current = await latest(id)
        if (current && current.reference !== releasedReference) return false
        const generation = current ? current.generation + 1 : 0
        return publish(path(id, generation, 'json'), record)
      })()
    },
    async setReference(id, reference) {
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
  }
}

/** The methods 0.4's file store had. */
export type FileStore = Readonly<{
  get(id: string): Promise<CrossChainOperation | undefined>
  list(): Promise<CrossChainOperation[]>
  claim(operation: CrossChainOperation): Promise<boolean>
  setReference(id: string, reference: string): Promise<void>
  release(id: string): Promise<void>
}>

async function read(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** 0.4's atomic publish, without its directory syncs, which tests do not need. */
async function publish(destination: string, value: string): Promise<boolean> {
  const temporary = join(dirname(destination), `${randomUUID()}.tmp`)
  await writeFile(temporary, value, { mode: 0o600, flag: 'wx' })
  try {
    await link(temporary, destination)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return false
  } finally {
    await unlink(temporary)
  }
}
