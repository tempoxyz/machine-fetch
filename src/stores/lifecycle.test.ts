import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { browserStorage, storedOperation as operation } from '../../test/fixtures/store.js'
import { InvalidConfigurationError, OperationStoreError } from '../core/errors.js'
import type { CrossChainOperation } from '../interfaces/cross-chain.js'
import { fileStore } from './file.js'
import { localStorageStore } from './local-storage.js'
import { memoryStore } from './memory.js'
import { checkMetadata, deserialize, encode, maxMetadataBytes, serialize } from './serialization.js'

const directories: string[] = []
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'machine-fetch-lifecycle-'))
  directories.push(path)
  return path
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(1_000)
})

afterEach(() => {
  vi.useRealTimers()
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

/** A copy of the fixture under another operation ID. */
function withId(id: string, changes: Partial<CrossChainOperation> = {}): CrossChainOperation {
  return { ...operation, id, request: { ...operation.request, operationId: id }, ...changes }
}

const metadata = { order: 'A-1', amounts: [1, 2.5, -3], nested: { ok: true, none: null } }

describe.each([
  { name: 'memory', create: () => memoryStore() },
  { name: 'localStorage', create: () => localStorageStore(browserStorage()) },
  { name: 'file', create: () => fileStore({ directory: directory() }) },
])('$name store lifecycle', ({ create }) => {
  test('persists metadata and returns it from get and list', async () => {
    const store = create()
    const tagged = withId('tagged', { metadata: { ...metadata, tag: '~machine-fetch:bigint:1' } })
    expect(await store.claim(tagged)).toBe(true)
    expect(await store.get(tagged.id)).toStrictEqual(tagged)
    expect((await store.list()).operations).toStrictEqual([tagged])
  })

  test('rejects an invalid claim without storing it', async () => {
    const store = create()
    await expect(
      Promise.resolve().then(() => store.claim({ ...operation, metadata: { bad: Number.NaN } })),
    ).rejects.toStrictEqual(new OperationStoreError('Invalid operation metadata'))
    await expect(
      Promise.resolve().then(() => store.claim({ ...operation, route: '' })),
    ).rejects.toStrictEqual(new OperationStoreError('Invalid operation record'))
    await expect(
      Promise.resolve().then(() => store.claim({ ...operation, completedAt: 1 })),
    ).rejects.toStrictEqual(new OperationStoreError('A new operation cannot be completed'))
    expect(await store.get(operation.id)).toBeUndefined()
  })

  test('completes an operation once, keeping the first time', async () => {
    const store = create()
    await expect(Promise.resolve().then(() => store.complete?.('missing'))).rejects.toStrictEqual(
      new OperationStoreError('Unknown operation'),
    )
    await store.claim(operation)
    await store.setReference(operation.id, 'tx')
    await store.complete?.(operation.id)
    vi.setSystemTime(5_000)
    await store.complete?.(operation.id)
    const completed = { ...operation, reference: 'tx', completedAt: 1_000 }
    expect(await store.get(operation.id)).toStrictEqual(completed)
    expect((await store.list()).operations).toStrictEqual([completed])
    // A completed operation still accepts an idempotent reference retry and refuses release.
    await store.setReference(operation.id, 'tx')
    await expect(Promise.resolve().then(() => store.release?.(operation.id))).rejects.toThrow(
      OperationStoreError,
    )
    expect(await store.get(operation.id)).toStrictEqual(completed)
  })

  test('completes a recovered operation without a reference, which then stays settled', async () => {
    const store = create()
    await store.claim(operation)
    await store.complete?.(operation.id)
    vi.setSystemTime(5_000)
    await store.complete?.(operation.id)
    const completed = { ...operation, completedAt: 1_000 }
    expect(await store.get(operation.id)).toStrictEqual(completed)
    expect((await store.list()).operations).toStrictEqual([completed])
    await expect(
      Promise.resolve().then(() => store.setReference(operation.id, 'tx')),
    ).rejects.toStrictEqual(
      new OperationStoreError('Cannot attach a reference to a completed operation'),
    )
    await expect(Promise.resolve().then(() => store.release?.(operation.id))).rejects.toStrictEqual(
      new OperationStoreError('Cannot release a completed operation'),
    )
    expect(await store.claim(operation)).toBe(false)
    expect(await store.prune?.({ completedBefore: new Date(2_000) })).toEqual([operation.id])
    expect(await store.get(operation.id)).toBeUndefined()
  })

  test('prunes only operations completed before the cutoff', async () => {
    const store = create()
    const pending = withId('pending')
    const submitted = withId('submitted')
    const early = withId('early')
    const late = withId('late')
    for (const item of [pending, submitted, early, late]) await store.claim(item)
    for (const item of [submitted, early, late]) await store.setReference(item.id, 'tx')
    await store.complete?.(early.id)
    vi.setSystemTime(2_000)
    await store.complete?.(late.id)
    expect(await store.prune?.({ completedBefore: new Date(1_000) })).toEqual([])
    expect(await store.prune?.({ completedBefore: new Date(2_000) })).toEqual([early.id])
    expect(await store.get(early.id)).toBeUndefined()
    const { operations } = await store.list()
    expect(operations.map(({ id }) => id).sort()).toEqual(['late', 'pending', 'submitted'])
    // A pruned ID is free again, which is why IDs must never be reused.
    expect(await store.claim(early)).toBe(true)
    expect(await store.get(early.id)).toStrictEqual(early)
  })

  test.each([
    undefined,
    {},
    { completedBefore: 1_000 },
    { completedBefore: '1970-01-01' },
    { completedBefore: new Date(Number.NaN) },
  ])('rejects a prune cutoff of %o', async (options) => {
    const store = create()
    await expect(
      Promise.resolve().then(() => store.prune?.(options as { completedBefore: Date })),
    ).rejects.toStrictEqual(
      new InvalidConfigurationError('prune requires a valid completedBefore Date'),
    )
  })
})

test.each<{ name: string; value: unknown; message?: string }>([
  { name: 'an array', value: [1] },
  { name: 'null', value: null },
  { name: 'a string', value: 'order' },
  { name: 'a Date', value: new Date(0) },
  { name: 'a class instance', value: new (class Metadata {})() },
  { name: 'a nested Date', value: { at: new Date(0) } },
  { name: 'NaN', value: { amount: Number.NaN } },
  { name: 'Infinity', value: { amount: [Number.POSITIVE_INFINITY] } },
  { name: 'undefined', value: { amount: undefined } },
  { name: 'a bigint', value: { amount: 1n } },
  { name: 'a function', value: { run: () => undefined } },
  // biome-ignore lint/suspicious/noSparseArray: holes are what this case rejects
  { name: 'an array hole', value: { items: [1, , 2] } },
  {
    name: 'deep nesting',
    value: Array.from({ length: 33 }).reduce<unknown>((inner) => ({ inner }), {}),
  },
  {
    name: 'deep array nesting',
    value: { inner: Array.from({ length: 32 }).reduce<unknown>((inner) => [inner], {}) },
  },
  {
    name: 'oversized JSON',
    value: { text: 'é'.repeat(maxMetadataBytes / 2) },
    message: 'Operation metadata exceeds 4096 bytes',
  },
])('rejects $name as operation metadata', ({ value, message }) => {
  expect(() => checkMetadata(value)).toThrow(
    new OperationStoreError(message ?? 'Invalid operation metadata'),
  )
})

test.each<{ name: string; value: unknown }>([
  { name: 'an empty object', value: {} },
  { name: 'a null-prototype object', value: Object.assign(Object.create(null), { a: [{}] }) },
  { name: 'the largest size', value: { t: 'x'.repeat(maxMetadataBytes - 8) } },
  {
    name: 'the deepest nesting',
    value: Array.from({ length: 32 }).reduce<unknown>((inner) => ({ inner }), {}),
  },
  {
    name: 'the deepest array nesting',
    value: { inner: Array.from({ length: 31 }).reduce<unknown>((inner) => [inner], {}) },
  },
  { name: 'metadata as given', value: metadata },
])('accepts $name as operation metadata', ({ value }) => {
  expect(() => checkMetadata(value)).not.toThrow()
})

test.each<{ name: string; changes: Readonly<Record<string, unknown>> }>([
  { name: 'array metadata', changes: { metadata: [] } },
  { name: 'bigint metadata', changes: { metadata: { amount: 1n } } },
  { name: 'oversized metadata', changes: { metadata: { t: 'x'.repeat(maxMetadataBytes) } } },
  { name: 'a negative completion time', changes: { completedAt: -1 } },
  { name: 'a fractional completion time', changes: { completedAt: 1.5 } },
  { name: 'a string completion time', changes: { completedAt: '1' } },
])('rejects a stored record with $name', ({ changes }) => {
  const record = encode({ ...operation, ...changes } as CrossChainOperation)
  expect(() => deserialize(record, operation.id)).toThrow(
    new OperationStoreError('Invalid operation record'),
  )
})

test('serializes a completed operation with metadata for custom stores', () => {
  const completed = { ...operation, reference: 'tx', metadata, completedAt: 0 }
  expect(deserialize(serialize(completed), operation.id)).toStrictEqual(completed)
})

test('browser prune leaves unreadable records for list to report', async () => {
  const options = browserStorage()
  const store = localStorageStore(options)
  const key = JSON.stringify(['machine-fetch:operations', 'corrupt'])
  options.values.set(key, '{}')
  expect(await store.prune?.({ completedBefore: new Date(10_000) })).toEqual([])
  expect(options.values.get(key)).toBe('{}')
})

test('browser prune of an empty store takes no locks', async () => {
  const options = browserStorage()
  const request = vi.spyOn(options.locks, 'request')
  expect(await localStorageStore(options).prune?.({ completedBefore: new Date(10_000) })).toEqual(
    [],
  )
  expect(request).not.toHaveBeenCalled()
})

test.each<{ name: string; changes: Readonly<Record<string, unknown>> }>([
  { name: 'without a quote', changes: { quote: undefined } },
  {
    name: 'with a fractional deadline',
    changes: { request: { ...operation.request, deadlineAt: 1.5 } },
  },
])('encodes an operation $name as given, for validation to reject', ({ changes }) => {
  const invalid = { ...operation, ...changes } as CrossChainOperation
  const record = JSON.parse(encode(invalid))
  expect(record).toMatchObject({ version: 1, operation: { id: operation.id } })
  expect(record).not.toHaveProperty('milliseconds')
  expect(() => deserialize(encode(invalid), operation.id)).toThrow(
    new OperationStoreError('Invalid operation record'),
  )
})

test.each([null, undefined])(
  'encodes a %s operation as given, for validation to reject',
  (value) => {
    const invalid = value as unknown as CrossChainOperation
    expect(encode(invalid)).toBe(JSON.stringify({ version: 1, operation: value }))
    expect(() => deserialize(encode(invalid), operation.id)).toThrow(
      new OperationStoreError('Invalid operation record'),
    )
  },
)

test('file prune removes every generation of a pruned ID and leaves corrupt records', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  await store.release?.(operation.id)
  await store.claim(operation)
  await store.setReference(operation.id, 'tx')
  await store.complete?.(operation.id)
  const corrupt = join(path, `${'d'.repeat(64)}.json`)
  writeFileSync(corrupt, '{broken')
  // A generation-0 name whose record vanished, as when another worker prunes it concurrently.
  symlinkSync(join(path, 'missing'), join(path, `${'e'.repeat(64)}.json`))
  expect(await store.prune?.({ completedBefore: new Date(2_000) })).toEqual([operation.id])
  // Only the prune marker remains of the pruned ID: it names the generation after the pruned ones.
  const [marker, ...rest] = readdirSync(path).filter((name) => name.endsWith('.pruned'))
  expect(rest).toEqual([])
  expect(readFileSync(join(path, marker ?? ''), 'utf8')).toBe('2')
  expect(
    readdirSync(path)
      .filter((name) => name !== marker)
      .sort(),
  ).toEqual([`${'d'.repeat(64)}.json`, `${'e'.repeat(64)}.json`])
  expect(await store.prune?.({ completedBefore: new Date(2_000) })).toEqual([])
  const { operations, errors } = await store.list()
  expect(operations).toEqual([])
  expect(errors.map(({ key }) => key)).toEqual([`${'d'.repeat(64)}.json`])
  expect(await store.claim(operation)).toBe(true)
})

test('file store reports a corrupt completion file', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  await store.setReference(operation.id, 'tx')
  const [record] = readdirSync(path).filter((name) => name.endsWith('.json'))
  writeFileSync(join(path, (record ?? '').replace('.json', '.completed')), 'soon')
  await expect(store.get(operation.id)).rejects.toStrictEqual(
    new OperationStoreError('Invalid operation record'),
  )
})
