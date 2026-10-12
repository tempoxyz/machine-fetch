import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { storedOperation as operation } from '../../test/fixtures/store.js'
import { OperationStoreError } from '../core/errors.js'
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
function browser() {
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value)
    },
    removeItem: (key: string) => {
      values.delete(key)
    },
  }
  const tails = new Map<string, Promise<unknown>>()
  // Model origin-scoped exclusive lock queues; two store instances share this manager.
  const locks = {
    request(name: string, callback: () => unknown) {
      const next = (tails.get(name) ?? Promise.resolve()).then(callback)
      tails.set(
        name,
        next.catch(() => undefined),
      )
      return next
    },
  } as Pick<LockManager, 'request'>
  return { values, storage, locks }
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
      const options = browser()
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
  const options = browser()
  vi.stubGlobal('localStorage', options.storage)
  vi.stubGlobal('navigator', { locks: options.locks })
  const store = localStorageStore()
  await store.claim(operation)
  expect(await localStorageStore().get(operation.id)).toEqual(operation)
  expect(await localStorageStore({ prefix: 'other' }).get(operation.id)).toBeUndefined()
})

test.each(['storage', 'locks', 'navigator'])('browser rejects unavailable %s', (missing) => {
  const options = browser()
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
  const options = browser()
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

test('browser corruption is never interpreted as a missing record', async () => {
  const options = browser()
  options.values.set(JSON.stringify(['machine-fetch:operations', operation.id]), '{broken')
  const store = localStorageStore(options)
  await expect(store.get(operation.id)).rejects.toMatchObject({
    name: 'OperationStoreError',
    cause: expect.any(SyntaxError),
  })
  expect(await store.claim(operation)).toBe(false)
  await expect(store.setReference(operation.id, 'tx')).rejects.toThrow()
})

test.each(['null', '{}', '{"version":2}', '{"version":1,"operation":{"id":"other"}}'])(
  'rejects incompatible persisted records: %s',
  (value) => {
    expect(() => deserialize(value, operation.id)).toThrow('Invalid operation record')
  },
)

test.each([() => undefined, Symbol('opaque')])('rejects nonserializable provider data', (data) => {
  expect(() => serialize({ ...operation, quote: { ...operation.quote, data } })).toThrow(
    'JSON serializable',
  )
})
