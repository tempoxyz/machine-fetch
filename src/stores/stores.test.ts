import { mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { browserStorage, storedOperation as operation } from '../../test/fixtures/store.js'
import { deserialize as deserializeVersion04 } from '../../test/fixtures/store-v0-4.js'
import { OperationStoreError } from '../core/errors.js'
import type { BoundedCrossChainQuote, CrossChainOperation } from '../interfaces/cross-chain.js'
import { fileStore } from './file.js'
import { localStorageStore } from './local-storage.js'
import { memoryStore } from './memory.js'
import { deserialize, encode, recordId, serialize } from './serialization.js'

const directories: string[] = []
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'machine-fetch-store-'))
  directories.push(path)
  return path
}

afterEach(() => {
  vi.unstubAllGlobals()
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe.each([
  {
    name: 'memory',
    create: () => {
      const store = memoryStore()
      return () => store
    },
  },
  {
    name: 'localStorage',
    create: () => {
      const options = browserStorage()
      return () => localStorageStore(options)
    },
  },
  {
    name: 'file',
    create: () => {
      const path = directory()
      return () => fileStore({ directory: path })
    },
  },
])('$name operation store', ({ create }) => {
  test('round-trips operations and bigints, with snapshots isolated from mutations', async () => {
    const open = create()
    const store = open()
    expect(await store.get(operation.id)).toBeUndefined()
    const original = structuredClone(operation)
    expect(await store.claim(original)).toBe(true)
    Object.assign(original.quote, { amountIn: 999n })
    expect(await open().get(operation.id)).toEqual(operation)
    const loaded = await store.get(operation.id)
    Object.assign(loaded?.quote ?? {}, { amountIn: 888n })
    expect(await store.get(operation.id)).toEqual(operation)
    expect(await store.claim(original)).toBe(false)
  })
  test('only one concurrent claimant wins', async () => {
    const open = create()
    const claims = await Promise.all(
      Array.from({ length: 20 }, () => Promise.resolve().then(() => open().claim(operation))),
    )
    expect(claims.filter(Boolean)).toHaveLength(1)
  })
  test('attaches a reference, permits idempotent retries, and rejects replacement', async () => {
    const open = create()
    const store = open()
    await store.claim(operation)
    await store.setReference(operation.id, 'transaction')
    await open().setReference(operation.id, 'transaction')
    expect(await open().get(operation.id)).toEqual({ ...operation, reference: 'transaction' })
    await expect(
      Promise.resolve().then(() => store.setReference(operation.id, 'other')),
    ).rejects.toThrow('Conflicting')
    await expect(Promise.resolve().then(() => store.setReference('missing', 'tx'))).rejects.toThrow(
      'Unknown',
    )
    await expect(
      Promise.resolve().then(() => store.setReference(operation.id, ' ')),
    ).rejects.toThrow('empty')
  })
  test('releases only unsubmitted operations so their IDs can be claimed again', async () => {
    const open = create()
    const store = open()
    await store.claim(operation)
    await open().release?.(operation.id)
    expect(await store.get(operation.id)).toBeUndefined()
    expect(await store.claim(operation)).toBe(true)
    await store.setReference(operation.id, 'transaction')
    await expect(Promise.resolve().then(() => open().release?.(operation.id))).rejects.toThrow(
      OperationStoreError,
    )
    expect(await store.get(operation.id)).toEqual({ ...operation, reference: 'transaction' })
    await expect(Promise.resolve().then(() => store.release?.('missing'))).rejects.toThrow(
      'Unknown',
    )
  })
  test('lists live operations with references and omits released ones', async () => {
    const open = create()
    const store = open()
    const second = {
      ...operation,
      id: 'second',
      request: { ...operation.request, operationId: 'second' },
    }
    const released = {
      ...operation,
      id: 'released',
      request: { ...operation.request, operationId: 'released' },
    }
    expect(await store.list()).toEqual({ operations: [], errors: [] })
    await store.claim(operation)
    await store.claim(second)
    await store.claim(released)
    await store.setReference(second.id, 'transaction')
    await store.release?.(released.id)
    const { operations: listed, errors } = await open().list()
    expect(errors).toEqual([])
    expect([...listed].sort((left, right) => left.id.localeCompare(right.id))).toEqual([
      operation,
      { ...second, reference: 'transaction' },
    ])
    Object.assign(listed[0]?.quote ?? {}, { amountIn: 777n })
    expect(await store.get(listed[0]?.id ?? '')).not.toHaveProperty('quote.amountIn', 777n)
  })
  test('lists a released ID again after it is claimed anew', async () => {
    const store = create()()
    await store.claim(operation)
    await store.release?.(operation.id)
    await store.claim(operation)
    expect(await store.list()).toEqual({ operations: [operation], errors: [] })
  })
  test('conflicting concurrent references never overwrite the winner', async () => {
    const open = create()
    await open().claim(operation)
    const writes = await Promise.allSettled(
      ['first', 'second'].map((reference) =>
        Promise.resolve().then(() => open().setReference(operation.id, reference)),
      ),
    )
    expect(writes.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(['first', 'second']).toContain((await open().get(operation.id))?.reference)
  })
})

test('memory stores are explicitly isolated', async () => {
  const store = memoryStore()
  await store.claim(operation)
  expect(await memoryStore().get(operation.id)).toBeUndefined()
})

test('browser defaults work and namespaces isolate records', async () => {
  const options = browserStorage()
  vi.stubGlobal('localStorage', options.storage)
  vi.stubGlobal('navigator', { locks: options.locks })
  const store = localStorageStore()
  await store.claim(operation)
  expect(await localStorageStore().get(operation.id)).toEqual(operation)
  expect(await localStorageStore({ prefix: 'other' }).get(operation.id)).toBeUndefined()
})

test.each(['storage', 'locks', 'navigator'])('browser rejects unavailable %s', (missing) => {
  const options = browserStorage()
  vi.stubGlobal('localStorage', missing === 'storage' ? undefined : options.storage)
  vi.stubGlobal(
    'navigator',
    missing === 'navigator'
      ? undefined
      : { locks: missing === 'locks' ? undefined : options.locks },
  )
  expect(() => localStorageStore()).toThrow('required')
})

test('browser list ignores keys outside its prefix', async () => {
  const options = browserStorage()
  const store = localStorageStore(options)
  await store.claim(operation)
  await localStorageStore({ ...options, prefix: 'other' }).claim(operation)
  for (const key of ['plain', '{}', '[]', JSON.stringify(['machine-fetch:operations'])])
    options.values.set(key, 'unrelated')
  options.values.set(JSON.stringify(['machine-fetch:operations', 1]), 'unrelated')
  options.values.set(JSON.stringify(['machine-fetch:operations', 'x', 'y']), 'unrelated')
  expect(await store.list()).toEqual({ operations: [operation], errors: [] })
})

test('browser list reports a corrupt record under its prefix and lists the rest', async () => {
  const options = browserStorage()
  const store = localStorageStore(options)
  await store.claim(operation)
  const key = JSON.stringify(['machine-fetch:operations', 'corrupt'])
  options.values.set(key, '{}')
  expect(await store.list()).toStrictEqual({
    operations: [operation],
    errors: [{ key, error: invalidRecord }],
  })
})

test('browser list skips keys removed while it enumerates', async () => {
  const options = browserStorage()
  const key = JSON.stringify(['machine-fetch:operations', 'removed'])
  const storage = {
    ...options.storage,
    length: 2,
    key(index: number) {
      if (index >= 2) throw new Error('Read past the end of storage')
      return index === 0 ? key : null
    },
    getItem: () => null,
  }
  expect(await localStorageStore({ ...options, storage }).list()).toEqual({
    operations: [],
    errors: [],
  })
})

test.each(['1', 'null', '{}', '{"version":1}', '{"operation":[]}', '{"operation":{"id":""}}'])(
  'rejects %s as a record without an operation ID',
  (record) => {
    expect(thrown(() => recordId(record))).toStrictEqual(invalidRecord)
  },
)

test('reads the operation ID a record claims to hold', () => {
  expect(recordId(serialize(operation))).toBe(operation.id)
})

test('file store creation reports an unusable directory as a store failure', () => {
  const path = join(directory(), 'file')
  writeFileSync(path, '')
  const error = thrown(() => fileStore({ directory: join(path, 'store') }))
  expect(error).toStrictEqual(
    new OperationStoreError('Cannot create the operation store directory'),
  )
  expect((error as Error).cause).toMatchObject({ code: 'ENOTDIR' })
})

test('file list ignores unrelated and later-generation files', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  await store.release?.(operation.id)
  await store.claim(operation)
  writeFileSync(join(path, 'notes.json'), '{}')
  writeFileSync(join(path, `${'a'.repeat(64)}.tmp`), '{}')
  writeFileSync(join(path, `${'A'.repeat(64)}.json`), '{}')
  writeFileSync(join(path, `x${'a'.repeat(64)}.json`), '{}')
  writeFileSync(join(path, `${'a'.repeat(64)}.json.bak`), '{}')
  expect(await store.list()).toEqual({ operations: [operation], errors: [] })
})

test('file list reports a record stored under another ID', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  const [name] = readdirSync(path).filter((file) => file.endsWith('.json'))
  const key = `${'b'.repeat(64)}.json`
  renameSync(join(path, name ?? ''), join(path, key))
  expect(await store.list()).toStrictEqual({
    operations: [],
    errors: [{ key, error: invalidRecord }],
  })
})

test('file list reports a record without an operation ID and lists the rest', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  const key = `${'c'.repeat(64)}.json`
  writeFileSync(join(path, key), JSON.stringify({ version: 1, operation: {} }))
  expect(await store.list()).toStrictEqual({
    operations: [operation],
    errors: [{ key, error: invalidRecord }],
  })
})

test('browser storage failures stop claims and preserve existing state on reference failure', async () => {
  const options = browserStorage()
  const store = localStorageStore(options)
  const write = vi.spyOn(options.storage, 'setItem')
  write.mockImplementationOnce(() => {
    throw new Error('Quota exceeded')
  })
  await expect(store.claim(operation)).rejects.toMatchObject({
    name: 'Errors.OperationStoreError',
    cause: new Error('Quota exceeded'),
  })
  expect(await store.get(operation.id)).toBeUndefined()
  await store.claim(operation)
  write.mockImplementationOnce(() => {
    throw new Error('Quota exceeded')
  })
  await expect(store.setReference(operation.id, 'tx')).rejects.toThrow(OperationStoreError)
  expect(await store.get(operation.id)).toEqual(operation)
})

const invalidRecord = new OperationStoreError('Invalid operation record')
const thrown = (work: () => unknown) => {
  try {
    work()
  } catch (error) {
    return error
  }
  throw new Error('Expected a synchronous failure')
}

/** Copies the fixture and replaces one nested field; `undefined` deletes it. */
function corrupt(path: readonly (string | number)[], value: unknown): string {
  const copy = structuredClone(operation) as unknown as Record<string | number, unknown>
  let parent = copy
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>
  const last = path.at(-1) as string | number
  if (value === undefined) delete parent[last]
  else parent[last] = value
  return encode(copy as unknown as CrossChainOperation)
}

const address = operation.request.from.owner
/** Accounts differing from a valid one in the given fields; `undefined` deletes a field. */
const corruptAccount = (side: 'from' | 'to') =>
  [
    { owner: 'invalid' },
    { owner: 1 },
    { owner: [address] },
    { asset: '0x1' },
    { asset: [address] },
    ...[0, -1, 1.5, 2 ** 53].map((chainId) => ({ chainId, network: `eip155:${chainId}` })),
    { chainId: String(operation.request[side].chainId) },
    { network: 'eip155:1' },
    { network: undefined },
    { currency: '' },
    { currency: 1 },
    { decimals: 256 },
    { decimals: '6' },
    { decimals: undefined },
  ].map((changes) => ({
    path: ['request', side],
    value: Object.fromEntries(
      Object.entries({ ...operation.request[side], ...changes }).filter(
        ([, value]) => value !== undefined,
      ),
    ),
  }))
const fee = (field: string, value: unknown) => ({
  path: ['quote', 'fees'],
  value: [
    {
      network: 'eip155:4217',
      asset: address,
      amount: 1n,
      kind: 'gas',
      includedInAmountIn: false,
      [field]: value,
    },
  ],
})

test.each<{ path: readonly (string | number)[]; value: unknown }>([
  { path: ['id'], value: 'other' },
  { path: ['id'], value: 1 },
  ...[undefined, '', 1].flatMap((value) => [
    { path: ['route'], value },
    { path: ['requirementKey'], value },
  ]),
  ...[undefined, null, [], 'request'].map((value) => ({ path: ['request'], value })),
  { path: ['request', 'operationId'], value: 'other' },
  { path: ['request', 'operationId'], value: undefined },
  ...[undefined, 100, '100'].map((value) => ({ path: ['request', 'amountOut'], value })),
  ...[undefined, 1.5, '2000000000', 2 ** 53].map((value) => ({
    path: ['request', 'deadlineAt'],
    value,
  })),
  ...[undefined, 1.5, '50'].map((value) => ({ path: ['request', 'maxSlippageBps'], value })),
  ...[undefined, null].flatMap((value) => [
    { path: ['request', 'from'], value },
    { path: ['request', 'to'], value },
  ]),
  ...corruptAccount('from'),
  ...corruptAccount('to'),
  ...[undefined, null, [], 'quote'].map((value) => ({ path: ['quote'], value })),
  ...[undefined, 101].map((value) => ({ path: ['quote', 'amountIn'], value })),
  ...[undefined, '', 1].map((value) => ({ path: ['quote', 'reference'], value })),
  ...[undefined, 1.5, '2000000000', 2 ** 53].map((value) => ({
    path: ['quote', 'expiresAt'],
    value,
  })),
  ...[undefined, 100].flatMap((value) => [
    { path: ['quote', 'amountOut'], value },
    { path: ['quote', 'minAmountOut'], value },
  ]),
  { path: ['quote', 'maxAmountIn'], value: 101 },
  ...[null, 'none', { length: 0 }, [null]].map((value) => ({ path: ['quote', 'fees'], value })),
  fee('network', ''),
  fee('network', 1),
  fee('asset', ''),
  fee('asset', undefined),
  fee('amount', 1),
  fee('kind', 'bridge'),
  fee('includedInAmountIn', 'false'),
  ...['', ' ', 'tx\u0000', 1, null].map((value) => ({ path: ['reference'], value })),
])('rejects a corrupt operation record with $path set to $value', ({ path, value }) => {
  expect(thrown(() => deserialize(corrupt(path, value), operation.id))).toStrictEqual(invalidRecord)
})

test.each([
  'null',
  '[]',
  '"operation"',
  '{}',
  '[1,{}]',
  '{"version":3}',
  '{"version":"2"}',
  '{"version":2}',
  '{"version":1}',
  '{"version":"1"}',
  '{"version":1,"operation":null}',
  '{"version":1,"operation":[]}',
  '{"version":1,"operation":{"id":"other"}}',
  serialize(operation).replace('"version":1', '"version":3'),
])('rejects an incompatible record: %s', (value) => {
  expect(thrown(() => deserialize(value, operation.id))).toStrictEqual(invalidRecord)
})

test.each([
  { name: 'malformed JSON', value: '{broken' },
  {
    name: 'a malformed bigint tag',
    value: serialize(operation).replace('~machine-fetch:bigint:100', '~machine-fetch:bigint:1x'),
  },
])('rejects $name, preserving the parse failure', ({ value }) => {
  const error = thrown(() => deserialize(value, operation.id))
  expect(error).toStrictEqual(
    new OperationStoreError('Invalid operation record', { cause: (error as Error).cause }),
  )
  expect((error as Error).cause).toBeInstanceOf(SyntaxError)
})

test('rejects every record for an empty ID', () => {
  const empty = { ...operation, id: '', request: { ...operation.request, operationId: '' } }
  expect(thrown(() => deserialize(encode(empty), ''))).toStrictEqual(invalidRecord)
})

test.each<{ name: string; changes: Readonly<Record<string, unknown>> }>([
  { name: 'a bounded quote', changes: {} },
  {
    name: 'an estimate without bounds',
    changes: {
      quote: { ...operation.quote, maxAmountIn: undefined, fees: undefined },
    },
  },
  {
    name: 'itemized fees of each kind',
    changes: {
      quote: {
        ...operation.quote,
        fees: (['provider', 'gas'] as const).map((kind) => ({
          network: 'eip155:4217',
          asset: address,
          amount: 0n,
          kind,
          includedInAmountIn: kind === 'provider',
        })),
      },
    },
  },
  { name: 'a submission reference', changes: { reference: 'released' } },
  { name: 'unknown fields', changes: { extension: { nested: 1n } } },
])('accepts a complete operation record with $name', ({ changes }) => {
  const expected = { ...operation, ...changes } as CrossChainOperation
  expect(deserialize(serialize(expected), operation.id)).toEqual(expected)
})

test('reads and writes the versioned, tagged record format', () => {
  const tagged: CrossChainOperation = {
    ...operation,
    quote: {
      ...operation.quote,
      data: { amount: -5n, tag: '~machine-fetch:bigint:5', text: 'bigint:5' },
    },
  }
  const record = JSON.parse(serialize(tagged))
  expect(record).toMatchObject({
    version: 1,
    operation: {
      request: { amountOut: '~machine-fetch:bigint:100', deadline: 2_000_000_000 },
      quote: {
        expiresAt: 2_000_000_000,
        amountIn: '~machine-fetch:bigint:101',
        data: {
          amount: '~machine-fetch:bigint:-5',
          tag: '~machine-fetch:string:~machine-fetch:bigint:5',
          text: 'bigint:5',
        },
      },
    },
  })
  expect(deserialize(serialize(tagged), tagged.id)).toStrictEqual(tagged)
})

/** A parsed record, edited freely to corrupt it. */
// biome-ignore lint/suspicious/noExplicitAny: tests reach into arbitrary record fields.
type Json = Record<string, any>

/** `operation` as machine-fetch 0.4 wrote it: format 1, with times only in Unix seconds. */
function version1(change: (record: Json) => void = () => {}): string {
  const record = JSON.parse(serialize(operation))
  delete record.milliseconds
  change(record)
  return JSON.stringify(record)
}

test('a record from 0.4 reads with its times in milliseconds', () => {
  expect(deserialize(version1(), operation.id)).toStrictEqual(operation)
})

/** `operation` with sub-second times, which format 1 holds only in `milliseconds`. */
const precise: CrossChainOperation = {
  ...operation,
  request: { ...operation.request, deadlineAt: 2_000_000_000_001 },
  quote: { ...operation.quote, expiresAt: 2_000_000_000_999 },
}

test('records keep exact milliseconds and round seconds safely for 0.4 readers', () => {
  const record = JSON.parse(serialize(precise))
  expect(record.operation.request.deadline).toBe(2_000_000_001)
  expect(record.operation.request.deadlineAt).toBeUndefined()
  expect(record.operation.quote.expiresAt).toBe(2_000_000_000)
  expect(record.milliseconds).toStrictEqual({
    deadlineAt: 2_000_000_000_001,
    expiresAt: 2_000_000_000_999,
  })
  expect(deserialize(serialize(precise), operation.id)).toStrictEqual(precise)
})

test.each([
  { name: 'an exact operation', value: operation },
  { name: 'sub-second times', value: precise },
  {
    name: 'a completed operation with metadata',
    value: { ...operation, reference: 'tx', completedAt: 5, metadata: { order: 1 } },
  },
])('0.4 reads a record with $name', ({ value }) => {
  const read = deserializeVersion04(serialize(value), operation.id) as unknown as Json
  expect(read.request.deadline).toBe(Math.ceil(value.request.deadlineAt / 1_000))
  expect(read.quote.expiresAt).toBe(Math.floor(value.quote.expiresAt / 1_000))
  expect(read.quote.amountIn).toBe(value.quote.amountIn)
})

test('a record 0.4 rewrote, dropping the milliseconds, reads in whole seconds', () => {
  const rewritten = JSON.parse(serialize(precise))
  delete rewritten.milliseconds
  expect(deserialize(JSON.stringify(rewritten), operation.id)).toMatchObject({
    request: { deadlineAt: 2_000_000_001_000 },
    quote: { expiresAt: 2_000_000_000_000 },
  })
})

test.each<{ name: string; change: (record: Json) => void }>([
  { name: 'no operation', change: (record) => (record.operation = null) },
  { name: 'no request', change: (record) => (record.operation.request = 'request') },
  { name: 'no quote', change: (record) => (record.operation.quote = null) },
  { name: 'a string deadline', change: (record) => (record.operation.request.deadline = '1') },
  { name: 'a string expiry', change: (record) => (record.operation.quote.expiresAt = '1') },
  { name: 'an unsafe deadline', change: (record) => (record.operation.request.deadline = 2 ** 50) },
  { name: 'an unknown version', change: (record) => (record.version = 3) },
  { name: 'non-object milliseconds', change: (record) => (record.milliseconds = 'exact') },
  {
    name: 'a string exact deadline',
    change: (record) => (record.milliseconds = { deadlineAt: '1', expiresAt: 2_000_000_000_000 }),
  },
  {
    name: 'a fractional exact expiry in the same second',
    change: (record) =>
      (record.milliseconds = { deadlineAt: 2_000_000_000_000, expiresAt: 2_000_000_000_000.5 }),
  },
  {
    name: 'a numeric string exact deadline in the same second',
    change: (record) =>
      (record.milliseconds = { deadlineAt: '2000000000000', expiresAt: 2_000_000_000_000 }),
  },
  {
    name: 'a missing exact expiry',
    change: (record) => (record.milliseconds = { deadlineAt: 2_000_000_000_000 }),
  },
  {
    name: 'an exact deadline in another second',
    change: (record) =>
      (record.milliseconds = { deadlineAt: 2_000_000_001_000, expiresAt: 2_000_000_000_000 }),
  },
  {
    name: 'an exact expiry in another second',
    change: (record) =>
      (record.milliseconds = { deadlineAt: 2_000_000_000_000, expiresAt: 1_999_999_999_999 }),
  },
])('a format 1 record with $name is invalid', ({ change }) => {
  expect(() => deserialize(version1(change), operation.id)).toThrow(invalidRecord)
})

test.each([
  { name: 'malformed JSON', value: '{broken', cause: expect.any(SyntaxError) },
  {
    name: 'an incomplete operation',
    value: corrupt(['quote', 'amountIn'], undefined),
    cause: undefined,
  },
])('browser $name is never interpreted as a missing record', async ({ value, cause }) => {
  const options = browserStorage()
  options.values.set(JSON.stringify(['machine-fetch:operations', operation.id]), value)
  const store = localStorageStore(options)
  const failure = { ...invalidRecord, message: invalidRecord.message, cause }
  await expect(store.get(operation.id)).rejects.toMatchObject(failure)
  await expect(store.get(operation.id)).rejects.toBeInstanceOf(OperationStoreError)
  expect(await store.claim(operation)).toBe(false)
  await expect(store.setReference(operation.id, 'tx')).rejects.toMatchObject(failure)
  await expect(store.release?.(operation.id)).rejects.toMatchObject(failure)
})

const prefix = '~machine-fetch:'
const tags = [prefix, `${prefix}bigint:`, `${prefix}string:`]
/** Strings including Unicode, `__proto__`, and values that look like serialization tags. */
const text = fc.oneof(
  fc.string({ unit: 'grapheme' }),
  fc.string({ unit: 'binary' }),
  fc.constantFrom('', '__proto__', ...tags),
  fc.tuple(fc.constantFrom(...tags), fc.string()).map(([tag, value]) => `${tag}${value}`),
  fc.bigInt().map((value) => `${prefix}bigint:${value}`),
)
/** JSON-compatible provider data with nested bigints, including zero and negatives. */
const { data } = fc.letrec<{ data: unknown }>((tie) => ({
  data: fc.oneof(
    { depthSize: 'small' },
    fc.constant(null),
    fc.boolean(),
    fc.integer(),
    fc.bigInt(),
    fc.constantFrom(0n, -1n),
    text,
    fc.array(tie('data'), { maxLength: 4 }),
    fc.dictionary(text, tie('data'), { maxKeys: 4, noNullPrototype: true }),
  ),
}))
const nonEmpty = text.filter((value) => value.trim() !== '')
const reference = text.filter((value) => value.trim() !== '' && !value.includes('\u0000'))
const fees = fc.array(
  fc.record(
    {
      network: nonEmpty,
      asset: nonEmpty,
      amount: fc.bigInt(),
      kind: fc.constantFrom('provider' as const, 'gas' as const),
      includedInAmountIn: fc.boolean(),
    },
    { noNullPrototype: true },
  ),
  { maxLength: 3 },
)
/** Valid operations varying every persisted field the schema constrains. */
const operations = fc
  .record({
    id: nonEmpty,
    route: nonEmpty,
    requirementKey: nonEmpty,
    reference: fc.option(reference, { nil: undefined }),
    amountOut: fc.bigInt(),
    deadlineAt: fc.maxSafeInteger(),
    maxSlippageBps: fc.integer(),
    amountIn: fc.bigInt(),
    quoteReference: nonEmpty,
    expiresAt: fc.maxSafeInteger(),
    bounds: fc.option(fc.record({ maxAmountIn: fc.bigInt(), fees }, { noNullPrototype: true }), {
      nil: undefined,
    }),
    data,
  })
  .map(
    ({ id, reference, amountOut, deadlineAt, maxSlippageBps, quoteReference, bounds, ...rest }) => {
      const {
        maxAmountIn: _max,
        fees: _fees,
        ...estimate
      } = operation.quote as BoundedCrossChainQuote
      return {
        id,
        route: rest.route,
        requirementKey: rest.requirementKey,
        request: { ...operation.request, operationId: id, amountOut, deadlineAt, maxSlippageBps },
        quote: {
          ...estimate,
          amountIn: rest.amountIn,
          reference: quoteReference,
          expiresAt: rest.expiresAt,
          data: rest.data,
          ...bounds,
        },
        ...(reference === undefined ? {} : { reference }),
      } as CrossChainOperation
    },
  )

test('round-trips every valid operation', () => {
  fc.assert(
    fc.property(operations, (generated) => {
      expect(deserialize(serialize(generated), generated.id)).toStrictEqual(generated)
    }),
    { numRuns: 300 },
  )
})

test('either returns a complete operation or throws OperationStoreError for arbitrary records', () => {
  const records = fc.oneof(
    fc.string(),
    fc.jsonValue().map((value) => JSON.stringify(value)),
    fc
      .record({ version: fc.oneof(fc.constant(1), fc.jsonValue()), operation: fc.jsonValue() })
      .map((value) => JSON.stringify(value)),
    text.map((value) => JSON.stringify({ version: 1, operation: { id: operation.id, value } })),
    fc.tuple(operations.map(serialize), fc.nat(), fc.string()).map(([record, index, inserted]) => {
      const at = index % (record.length + 1)
      return `${record.slice(0, at)}${inserted}${record.slice(at + 1)}`
    }),
  )
  fc.assert(
    fc.property(records, (record) => {
      let parsed: CrossChainOperation
      try {
        parsed = deserialize(record, operation.id)
      } catch (error) {
        expect(error).toBeInstanceOf(OperationStoreError)
        return
      }
      expect(parsed.id).toBe(operation.id)
      // Serialization of a parsed record is stable, so a loaded operation can be saved again.
      expect(serialize(deserialize(serialize(parsed), operation.id))).toBe(serialize(parsed))
    }),
    { numRuns: 300 },
  )
})

test.each([() => undefined, Symbol('opaque')])('rejects nonserializable provider data', (data) => {
  expect(() => serialize({ ...operation, quote: { ...operation.quote, data } })).toThrow(
    new OperationStoreError('Operation data must be JSON serializable'),
  )
})
