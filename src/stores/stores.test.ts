import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { browserStorage, storedOperation as operation } from '../../test/fixtures/store.js'
import { OperationStoreError } from '../core/errors.js'
import type { BoundedCrossChainQuote, CrossChainOperation } from '../interfaces/cross-chain.js'
import { fileStore } from './file.js'
import { localStorageStore } from './local-storage.js'
import { memoryStore } from './memory.js'
import { deserialize, serialize } from './serialization.js'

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
      return () => fileStore(path)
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

test('browser storage failures stop claims and preserve existing state on reference failure', async () => {
  const options = browserStorage()
  const store = localStorageStore(options)
  const write = vi.spyOn(options.storage, 'setItem')
  write.mockImplementationOnce(() => {
    throw new Error('Quota exceeded')
  })
  await expect(store.claim(operation)).rejects.toMatchObject({
    name: 'OperationStoreError',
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
  return serialize(copy as unknown as CrossChainOperation)
}

const address = operation.request.from.account
/** Accounts differing from a valid one in the given fields; `undefined` deletes a field. */
const corruptAccount = (side: 'from' | 'to') =>
  [
    { account: 'invalid' },
    { account: 1 },
    { account: [address] },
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
  { path: ['request', 'id'], value: 'other' },
  { path: ['request', 'id'], value: undefined },
  ...[undefined, 100, '100'].map((value) => ({ path: ['request', 'amountOut'], value })),
  ...[undefined, 1.5, '2000000000', 2 ** 53].map((value) => ({
    path: ['request', 'deadline'],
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
  '{"version":2}',
  '{"version":"1"}',
  '{"version":1}',
  '{"version":1,"operation":null}',
  '{"version":1,"operation":[]}',
  '{"version":1,"operation":{"id":"other"}}',
  serialize(operation).replace('"version":1', '"version":2'),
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
  const empty = { ...operation, id: '', request: { ...operation.request, id: '' } }
  expect(thrown(() => deserialize(serialize(empty), ''))).toStrictEqual(invalidRecord)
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
      request: { amountOut: '~machine-fetch:bigint:100' },
      quote: {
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
const nonEmpty = text.filter((value) => value !== '')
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
    deadline: fc.maxSafeInteger(),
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
    ({ id, reference, amountOut, deadline, maxSlippageBps, quoteReference, bounds, ...rest }) => {
      const {
        maxAmountIn: _max,
        fees: _fees,
        ...estimate
      } = operation.quote as BoundedCrossChainQuote
      return {
        id,
        route: rest.route,
        requirementKey: rest.requirementKey,
        request: { ...operation.request, id, amountOut, deadline, maxSlippageBps },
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
