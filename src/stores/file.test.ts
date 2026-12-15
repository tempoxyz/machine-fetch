import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as promises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, test, vi } from 'vitest'
import { storedOperation as operation } from '../../test/fixtures/store.js'
import {
  deserialize as deserializeVersion04,
  fileStore as fileStoreVersion04,
} from '../../test/fixtures/store-v0-4.js'
import { InvalidConfigurationError, OperationStoreError } from '../core/errors.js'
import type { CrossChainOperationStore } from '../interfaces/cross-chain.js'
import { fileStore } from './file.js'
import { encode, releasedReference, serialize } from './serialization.js'

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof fs>()
  return { ...actual, unlinkSync: vi.fn(actual.unlinkSync) }
})
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof promises>()
  return {
    ...actual,
    link: vi.fn(actual.link),
    open: vi.fn(actual.open),
    readdir: vi.fn(actual.readdir),
    readFile: vi.fn(actual.readFile),
    unlink: vi.fn(actual.unlink),
  }
})
const actual = await vi.importActual<typeof promises>('node:fs/promises')
const { unlinkSync: actualUnlinkSync } = await vi.importActual<typeof fs>('node:fs')

/** Opens real handles, failing one method on the nth open call (none for 0); returns them all. */
function failOnOpen(nth: number, method: 'writeFile' | 'sync', error: Error) {
  let calls = 0
  const handles: promises.FileHandle[] = []
  vi.mocked(promises.open).mockImplementation(async (...args) => {
    const handle = await actual.open(...args)
    handles.push(handle)
    if (++calls === nth) Object.assign(handle, { [method]: () => Promise.reject(error) })
    return handle
  })
  return handles
}
const directories: string[] = []
function directory() {
  const path = fs.mkdtempSync(join(tmpdir(), 'machine-fetch-files-'))
  directories.push(path)
  return path
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(fs.unlinkSync).mockReset().mockImplementation(actualUnlinkSync)
  vi.mocked(promises.link).mockReset().mockImplementation(actual.link)
  vi.mocked(promises.open).mockReset().mockImplementation(actual.open)
  vi.mocked(promises.readdir).mockReset().mockImplementation(actual.readdir)
  vi.mocked(promises.readFile).mockReset().mockImplementation(actual.readFile)
  vi.mocked(promises.unlink).mockReset().mockImplementation(actual.unlink)
  for (const path of directories.splice(0)) fs.rmSync(path, { recursive: true, force: true })
})

test.each<{ name: string; options: unknown }>([
  { name: 'missing options', options: undefined },
  { name: 'a bare path', options: '/tmp/machine-fetch' },
  { name: 'a missing directory', options: {} },
  { name: 'a blank directory', options: { directory: ' ' } },
  { name: 'a non-string directory', options: { directory: 1 } },
])('$name is rejected before touching the filesystem', ({ options }) => {
  expect(() => fileStore(options as never)).toThrow(
    new InvalidConfigurationError('FileStore directory must be a non-empty path'),
  )
})

test('private files use opaque names and persist across store recreation', async () => {
  const path = join(directory(), 'new')
  const store = fileStore({ directory: path })
  await store.claim(operation)
  await store.setReference(operation.id, 'tx')
  expect(fs.statSync(path).mode & 0o777).toBe(0o700)
  for (const name of fs.readdirSync(path)) {
    expect(name).toMatch(/^[a-f0-9]{64}\.(json|reference)$/)
    expect(fs.statSync(join(path, name)).mode & 0o777).toBe(0o600)
  }
  expect(await fileStore({ directory: path }).get(operation.id)).toEqual({
    ...operation,
    reference: 'tx',
  })
})

test('corruption and filesystem errors are not treated as absent state', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  const record = fs.readdirSync(path)[0]
  if (!record) throw new Error('Missing record')
  fs.writeFileSync(join(path, record), '{broken')
  await expect(store.get(operation.id)).rejects.toMatchObject({
    name: 'Errors.OperationStoreError',
    shortMessage: 'Invalid operation record',
    cause: expect.any(SyntaxError),
  })
  expect(await store.claim(operation)).toBe(false)
  const { quote: _quote, ...incomplete } = operation
  fs.writeFileSync(join(path, record), encode(incomplete as typeof operation))
  await expect(store.get(operation.id)).rejects.toStrictEqual(
    new OperationStoreError('Invalid operation record'),
  )
  await expect(store.setReference(operation.id, 'tx')).rejects.toStrictEqual(
    new OperationStoreError('Invalid operation record'),
  )
  expect(await store.claim(operation)).toBe(false)
  fs.unlinkSync(join(path, record))
  fs.mkdirSync(join(path, record))
  await expect(store.get(operation.id)).rejects.toThrow(OperationStoreError)
})

test.each(['write', 'sync', 'link'] as const)(
  'failed %s never publishes an incomplete claim',
  async (stage) => {
    const path = directory()
    const store = fileStore({ directory: path })
    const error = new Error('Injected I/O failure')
    const fail = () => {
      throw error
    }
    if (stage === 'write') failOnOpen(1, 'writeFile', error)
    if (stage === 'sync') failOnOpen(1, 'sync', error)
    if (stage === 'link') vi.mocked(promises.link).mockImplementationOnce(fail)
    await expect(store.claim(operation)).rejects.toMatchObject({
      name: 'Errors.OperationStoreError',
      shortMessage: 'Operation store failed',
      cause: error,
    })
    expect(await store.get(operation.id)).toBeUndefined()
    expect(fs.readdirSync(path)).toEqual([])
  },
)

test.each([
  { name: 'a successful claim', nth: 0, method: 'sync', status: 'fulfilled', opened: 2 },
  { name: 'a failed record write', nth: 1, method: 'writeFile', status: 'rejected', opened: 1 },
  { name: 'a failed record sync', nth: 1, method: 'sync', status: 'rejected', opened: 1 },
  { name: 'a failed directory sync', nth: 2, method: 'sync', status: 'rejected', opened: 2 },
] as const)('closes every file handle after $name', async ({ nth, method, status, opened }) => {
  const handles = failOnOpen(nth, method, new Error('Injected I/O failure'))
  const [result] = await Promise.allSettled([
    fileStore({ directory: directory() }).claim(operation),
  ])
  expect(result.status).toBe(status)
  expect(handles.map((handle) => handle.fd)).toEqual(Array(opened).fill(-1))
})

test('an error after publication leaves the claim available for recovery and blocks resubmission', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  failOnOpen(2, 'sync', new Error('Directory sync failed'))
  await expect(store.claim(operation)).rejects.toMatchObject({
    name: 'Errors.OperationStoreError',
    cause: new Error('Directory sync failed'),
  })
  vi.mocked(promises.open).mockImplementation(actual.open)
  expect(await fileStore({ directory: path }).get(operation.id)).toEqual(operation)
  expect(await store.claim(operation)).toBe(false)
})

test('a competing reference published after the read cannot be overwritten', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  vi.mocked(promises.link).mockImplementationOnce(async (temporary, destination) => {
    fs.writeFileSync(destination, 'other', { mode: 0o600, flag: 'wx' })
    await actual.link(temporary, destination)
  })
  await expect(store.setReference(operation.id, 'tx')).rejects.toThrow('Conflicting')
  expect((await store.get(operation.id))?.reference).toBe('other')
})

test('a reference published after a concurrent release is rejected', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  vi.mocked(promises.link).mockImplementationOnce(async (temporary, destination) => {
    fs.writeFileSync(destination, releasedReference, { mode: 0o600, flag: 'wx' })
    await actual.link(temporary, destination)
  })
  await expect(store.setReference(operation.id, 'tx')).rejects.toThrow('Unknown operation')
  expect(await store.get(operation.id)).toBeUndefined()
})

test('a release that loses to a concurrent reference is rejected', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  vi.mocked(promises.link).mockImplementationOnce(async (temporary, destination) => {
    fs.writeFileSync(destination, 'tx', { mode: 0o600, flag: 'wx' })
    await actual.link(temporary, destination)
  })
  await expect(store.release?.(operation.id)).rejects.toThrow(
    'Cannot release a submitted operation',
  )
  expect(await store.get(operation.id)).toEqual({ ...operation, reference: 'tx' })
})

test('releasing a submitted operation fails before writing a release marker', async () => {
  const store = fileStore({ directory: directory() })
  await store.claim(operation)
  await store.setReference(operation.id, 'tx')
  vi.mocked(promises.open).mockClear()
  vi.mocked(promises.link).mockClear()
  await expect(store.release?.(operation.id)).rejects.toStrictEqual(
    new OperationStoreError('Cannot release a submitted operation'),
  )
  expect(promises.open).not.toHaveBeenCalled()
  expect(promises.link).not.toHaveBeenCalled()
})

test('orphaned temporary files never count as claimed operations', async () => {
  const path = directory()
  fs.writeFileSync(join(path, 'interrupted.tmp'), '{partial')
  expect(await fileStore({ directory: path }).claim(operation)).toBe(true)
  expect(await fileStore({ directory: path }).get(operation.id)).toEqual(operation)
})

test('independent processes have exactly one claim winner and one reference winner', async () => {
  const path = directory()
  const storeUrl = new URL('./file.ts', import.meta.url).href
  const fixtureUrl = new URL('../../test/fixtures/store.ts', import.meta.url).href
  const run = promisify(execFile)
  const script = `
    import { fileStore } from ${JSON.stringify(storeUrl)};
    import { storedOperation } from ${JSON.stringify(fixtureUrl)};
    const store = fileStore({ directory: process.argv[1] });
    if (process.argv[2] === 'claim') console.log(await store.claim(storedOperation));
    else {
      try { await store.setReference(storedOperation.id, process.argv[2]); console.log('true'); }
      catch { console.log('false'); }
    }
  `
  const batch = (values: string[]) =>
    Promise.all(
      values.map((value) =>
        run(process.execPath, [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          script,
          path,
          value,
        ]),
      ),
    )
  const claims = await batch(Array.from({ length: 4 }, () => 'claim'))
  expect(claims.filter((result) => result.stdout.trim() === 'true')).toHaveLength(1)
  const references = await batch(['tx-a', 'tx-b', 'tx-c', 'tx-d'])
  expect(references.filter((result) => result.stdout.trim() === 'true')).toHaveLength(1)
  expect((await fileStore({ directory: path }).get(operation.id))?.reference).toMatch(/^tx-[abcd]$/)
}, 15_000)

test('a released claim reads as absent and the next claim starts a new generation', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  await store.release?.(operation.id)
  expect(await store.get(operation.id)).toBeUndefined()
  await expect(store.setReference(operation.id, 'tx')).rejects.toThrow('Unknown operation')
  await expect(store.release?.(operation.id)).rejects.toThrow('Unknown operation')
  expect(await store.claim(operation)).toBe(true)
  await store.setReference(operation.id, 'tx')
  expect(await fileStore({ directory: path }).get(operation.id)).toEqual({
    ...operation,
    reference: 'tx',
  })
  await expect(store.release?.(operation.id)).rejects.toThrow(
    'Cannot release a submitted operation',
  )
  expect(fs.readdirSync(path).sort()).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/\.1\.json$/),
      expect.stringMatching(/\.1\.reference$/),
    ]),
  )
})

test('release and reference publication exclude each other', async () => {
  const path = directory()
  await fileStore({ directory: path }).claim(operation)
  const results = await Promise.allSettled([
    fileStore({ directory: path }).setReference(operation.id, 'tx'),
    fileStore({ directory: path }).release?.(operation.id),
  ])
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
  const stored = await fileStore({ directory: path }).get(operation.id)
  if (results[0].status === 'fulfilled') expect(stored).toEqual({ ...operation, reference: 'tx' })
  else expect(stored).toBeUndefined()
})

test('only one claimant reuses a released ID', async () => {
  const path = directory()
  await fileStore({ directory: path }).claim(operation)
  await fileStore({ directory: path }).release?.(operation.id)
  const claims = await Promise.all(
    Array.from({ length: 8 }, () => fileStore({ directory: path }).claim(operation)),
  )
  expect(claims.filter(Boolean)).toHaveLength(1)
})

test('provider references round-trip, including the word released', async () => {
  const store = fileStore({ directory: directory() })
  await store.claim(operation)
  await store.setReference(operation.id, 'released')
  expect(await store.get(operation.id)).toEqual({ ...operation, reference: 'released' })
  expect(await store.claim(operation)).toBe(false)
})

test.each([
  { name: 'empty', reference: '' },
  { name: 'NUL-containing', reference: 'tx\u0000' },
])('a corrupt $name persisted reference is reported', async ({ reference }) => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  const record = fs.readdirSync(path).find((name) => name.endsWith('.json'))
  if (!record) throw new Error('Missing record')
  fs.writeFileSync(join(path, record.replace(/json$/, 'reference')), reference, { mode: 0o600 })
  await expect(store.get(operation.id)).rejects.toThrow(OperationStoreError)
})

test('a reference containing NUL is rejected before it is stored', async () => {
  const store = fileStore({ directory: directory() })
  await store.claim(operation)
  await expect(store.setReference(operation.id, releasedReference)).rejects.toThrow('NUL')
  expect(await store.get(operation.id)).toEqual(operation)
})

test('a claim snapshots the operation before reading the store', async () => {
  const store = fileStore({ directory: directory() })
  const mutable = structuredClone(operation)
  const claimed = store.claim(mutable)
  Object.assign(mutable.quote, { amountIn: 999n })
  expect(await claimed).toBe(true)
  expect(await store.get(operation.id)).toEqual(operation)
})

test('a failed release reports a store error and keeps the claim', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  const error = new Error('Injected I/O failure')
  failOnOpen(1, 'sync', error)
  await expect(store.release?.(operation.id)).rejects.toMatchObject({
    name: 'Errors.OperationStoreError',
    cause: error,
  })
  vi.mocked(promises.open).mockImplementation(actual.open)
  expect(await store.get(operation.id)).toEqual(operation)
})

test('stores written by earlier versions share the same claim and reference files', async () => {
  const path = directory()
  const base = join(path, createHash('sha256').update(operation.id).digest('hex'))
  // An earlier-version worker's claim.
  fs.writeFileSync(`${base}.json`, serialize(operation), { mode: 0o600, flag: 'wx' })
  const store = fileStore({ directory: path })
  expect(await store.get(operation.id)).toEqual(operation)
  expect(await store.claim(operation)).toBe(false)
  await store.setReference(operation.id, 'tx')
  expect(fs.readFileSync(`${base}.reference`, 'utf8')).toBe('tx')
  expect(await fileStore({ directory: path }).get(operation.id)).toEqual({
    ...operation,
    reference: 'tx',
  })
  await expect(store.setReference(operation.id, 'other')).rejects.toThrow('Conflicting')
})

test.each([
  { name: 'group-writable', mode: 0o770 },
  { name: 'world-writable', mode: 0o702 },
])('a $name directory is rejected', ({ mode }) => {
  const path = directory()
  fs.chmodSync(path, mode)
  expect(() => fileStore({ directory: path })).toThrow(
    new InvalidConfigurationError(
      'The operation store directory must not be writable by group or others',
    ),
  )
})

test('a group-readable directory is accepted', async () => {
  const path = directory()
  fs.chmodSync(path, 0o750)
  expect(await fileStore({ directory: path }).claim(operation)).toBe(true)
})

test('a directory owned by another user is rejected', () => {
  const path = directory()
  const uid = fs.statSync(path).uid
  vi.spyOn(process, 'getuid').mockReturnValue(uid + 1)
  expect(() => fileStore({ directory: path })).toThrow(
    new InvalidConfigurationError('The operation store directory must be owned by this user'),
  )
})

test('a platform without user IDs is rejected', () => {
  const getuid = process.getuid
  Reflect.set(process, 'getuid', undefined)
  try {
    expect(() => fileStore({ directory: directory() })).toThrow(
      new InvalidConfigurationError('The file store requires a POSIX platform'),
    )
  } finally {
    Reflect.set(process, 'getuid', getuid)
  }
})

test('creation removes only stale temporary files it wrote', () => {
  const path = directory()
  const stale = new Date(Date.now() - 2 * 60 * 60 * 1000)
  const names = {
    stale: '00000000-0000-4000-8000-000000000000.tmp',
    fresh: '11111111-1111-4111-8111-111111111111.tmp',
    foreign: 'interrupted.tmp',
    prefixed: 'x00000000-0000-4000-8000-000000000000.tmp',
    suffixed: '00000000-0000-4000-8000-000000000000.tmp.old',
  }
  for (const name of Object.values(names)) fs.writeFileSync(join(path, name), '{partial')
  for (const name of [names.stale, names.foreign, names.prefixed, names.suffixed])
    fs.utimesSync(join(path, name), stale, stale)

  fileStore({ directory: path })

  expect(fs.readdirSync(path).sort()).toEqual(
    [names.fresh, names.foreign, names.prefixed, names.suffixed].sort(),
  )
})

test('creation removes a temporary file only once it is more than an hour old', () => {
  const path = directory()
  const now = 1_700_000_000_000
  const hour = 60 * 60 * 1000
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const names = {
    hour: '22222222-2222-4222-8222-222222222222.tmp',
    older: '33333333-3333-4333-8333-333333333333.tmp',
  }
  for (const name of Object.values(names)) fs.writeFileSync(join(path, name), '{partial')
  fs.utimesSync(join(path, names.hour), (now - hour) / 1000, (now - hour) / 1000)
  fs.utimesSync(join(path, names.older), (now - hour - 1) / 1000, (now - hour - 1) / 1000)
  expect(fs.statSync(join(path, names.hour)).mtimeMs).toBe(now - hour)

  fileStore({ directory: path })

  expect(fs.readdirSync(path)).toEqual([names.hour])
})

test.each([
  { name: 'removed by another store', code: 'ENOENT', error: undefined },
  {
    name: 'not removable',
    code: 'EACCES',
    error: new OperationStoreError('Cannot remove stale temporary files'),
  },
])('a stale temporary file $name', ({ code, error }) => {
  const path = directory()
  const name = join(path, '00000000-0000-4000-8000-000000000000.tmp')
  fs.writeFileSync(name, '')
  const stale = new Date(0)
  fs.utimesSync(name, stale, stale)
  const failure = Object.assign(new Error('unlink failed'), { code })
  vi.mocked(fs.unlinkSync).mockImplementationOnce(() => {
    throw failure
  })
  if (error) {
    expect(() => fileStore({ directory: path })).toThrow(error)
    vi.mocked(fs.unlinkSync).mockImplementationOnce(() => {
      throw failure
    })
    expect(() => fileStore({ directory: path })).toThrow(
      expect.objectContaining({ cause: failure }),
    )
  } else expect(() => fileStore({ directory: path })).not.toThrow()
})

test('an ID stops accepting claims at its generation limit', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  const digest = createHash('sha256').update(operation.id).digest('hex')
  for (let generation = 0; generation < 100; generation++) {
    const name = generation ? [digest, generation].join('.') : digest
    fs.writeFileSync(join(path, [name, 'json'].join('.')), serialize(operation))
    fs.writeFileSync(join(path, [name, 'reference'].join('.')), releasedReference)
  }

  await expect(store.claim(operation)).rejects.toStrictEqual(
    new OperationStoreError('Operation ID has reached its generation limit'),
  )
  expect(await store.get(operation.id)).toBeUndefined()
})

test('a prune interrupted while deleting hides the operation and the next prune finishes', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  await store.release?.(operation.id)
  await store.claim(operation)
  await store.setReference(operation.id, 'tx')
  await store.complete?.(operation.id)
  const error = Object.assign(new Error('Permission denied'), { code: 'EACCES' })
  vi.mocked(promises.unlink).mockImplementation(async (file) => {
    if (String(file).endsWith('.1.completed')) throw error
    await actual.unlink(file)
  })
  await expect(store.prune?.({ completedBefore: new Date(Date.now() + 1) })).rejects.toMatchObject({
    name: 'Errors.OperationStoreError',
    shortMessage: 'Operation store failed',
    cause: error,
  })
  vi.mocked(promises.unlink).mockImplementation(actual.unlink)
  // The marker came first, so the half-deleted generations are never read.
  expect(await store.get(operation.id)).toBeUndefined()
  expect(await store.list()).toStrictEqual({ operations: [], errors: [] })
  expect(fs.readdirSync(path).filter((name) => name.endsWith('.json'))).toHaveLength(2)
  expect(await store.prune?.({ completedBefore: new Date(Date.now() + 1) })).toEqual([])
  expect(fs.readdirSync(path)).toEqual([`${digest}.pruned`])
  // The next claim starts after the pruned generations.
  expect(await store.claim(operation)).toBe(true)
  expect(fs.existsSync(join(path, `${digest}.2.json`))).toBe(true)
  expect(await store.get(operation.id)).toStrictEqual(operation)
})

test('a sweep after a finished prune reads nothing from the first live generation', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  await store.complete?.(operation.id)
  expect(await store.prune?.({ completedBefore: new Date(Date.now() + 1) })).toEqual([operation.id])
  await store.claim(operation)
  const reads: string[] = []
  vi.mocked(promises.readFile).mockImplementation(async (file, options) => {
    reads.push(String(file))
    return actual.readFile(file, options)
  })
  expect(await store.prune?.({ completedBefore: new Date(0) })).toEqual([])
  // Only the live read touches generation 1's record; the sweep stops before it.
  expect(reads.filter((file) => file === join(path, `${digest}.1.json`))).toHaveLength(1)
})

/** The opaque file-name stem of `operation`. */
const digest = createHash('sha256').update(operation.id).digest('hex')

/** Publishes the marker a concurrent prune writes first, naming the generation reads start at. */
function concurrentPrune(path: string, next: number, at = '') {
  fs.writeFileSync(join(path, `${digest}${at}.pruned`), String(next), { flag: 'wx' })
}

test('a read that a prune overtakes reads again past it instead of a half-deleted generation', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  await store.setReference(operation.id, 'tx')
  await store.complete?.(operation.id)
  const reference = join(path, `${digest}.reference`)
  vi.mocked(promises.readFile).mockImplementation(async (file, options) => {
    // A prune publishes its marker and deletes the reference while this read walks.
    if (file === reference && !fs.existsSync(join(path, `${digest}.pruned`))) {
      concurrentPrune(path, 1)
      fs.unlinkSync(reference)
    }
    return actual.readFile(file, options)
  })
  expect(await store.get(operation.id)).toBeUndefined()
})

test('a claim that a prune overtakes claims again past the pruned generations', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  await store.release?.(operation.id)
  vi.mocked(promises.link).mockImplementationOnce(async (temporary, destination) => {
    concurrentPrune(path, 3)
    await actual.link(temporary, destination)
  })
  expect(await store.claim(operation)).toBe(true)
  expect(fs.existsSync(join(path, `${digest}.3.json`))).toBe(true)
  expect(await store.get(operation.id)).toStrictEqual(operation)
  expect(await store.claim(operation)).toBe(false)
})

test.each<{ name: string; write: (store: CrossChainOperationStore) => Promise<void> }>([
  {
    name: 'a reference',
    write: async (store) => {
      await store.setReference(operation.id, 'tx')
    },
  },
  {
    name: 'a release',
    write: async (store) => {
      await store.release?.(operation.id)
    },
  },
  {
    name: 'a completion',
    write: async (store) => {
      await store.complete?.(operation.id)
    },
  },
])('$name that a prune overtakes reports the operation unknown', async ({ write }) => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  vi.mocked(promises.link).mockImplementationOnce(async (temporary, destination) => {
    concurrentPrune(path, 1)
    await actual.link(temporary, destination)
  })
  await expect(write(store)).rejects.toStrictEqual(new OperationStoreError('Unknown operation'))
  expect(await store.get(operation.id)).toBeUndefined()
})

test.each([
  { name: 'a different one deletes nothing', marker: 7, pruned: false },
  { name: 'the same one still deletes and reports the ID', marker: 1, pruned: true },
])('a prune that loses its marker to $name', async ({ marker, pruned }) => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  await store.setReference(operation.id, 'tx')
  await store.complete?.(operation.id)
  vi.mocked(promises.link).mockImplementationOnce(async (temporary, destination) => {
    concurrentPrune(path, marker)
    await actual.link(temporary, destination)
  })
  expect(await store.prune?.({ completedBefore: new Date(Date.now() + 1) })).toEqual(
    pruned ? [operation.id] : [],
  )
  expect(fs.existsSync(join(path, `${digest}.json`))).toBe(!pruned)
})

test.each(['reference', 'completed'])(
  'an unreadable %s file without a record is never read',
  async (suffix) => {
    const path = directory()
    const store = fileStore({ directory: path })
    fs.mkdirSync(join(path, `${digest}.${suffix}`))
    expect(await store.get(operation.id)).toBeUndefined()
    expect(await store.claim(operation)).toBe(true)
  },
)

test.each([
  { name: 'a prefixed', file: `0${digest}.json` },
  { name: 'a suffixed', file: `${digest}.json.bak` },
])('a stray file with $name record name is not an ID', async ({ file }) => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  fs.writeFileSync(join(path, `${digest}.json`), '{broken')
  fs.writeFileSync(join(path, file), '{broken')
  vi.mocked(promises.readdir).mockImplementation(async () => [file, `${digest}.json`] as never)
  expect((await store.list()).errors.map(({ key }) => key)).toEqual([`${digest}.json`])
})

test('a sweep deletes only the generations an interrupted prune left, once', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  await store.setReference(operation.id, 'tx')
  await store.complete?.(operation.id)
  const error = Object.assign(new Error('Permission denied'), { code: 'EACCES' })
  vi.mocked(promises.unlink).mockImplementation(async (file) => {
    if (file === join(path, `${digest}.json`)) throw error
    await actual.unlink(file)
  })
  await expect(store.prune?.({ completedBefore: new Date(Date.now() + 1) })).rejects.toMatchObject({
    cause: error,
  })
  vi.mocked(promises.unlink).mockImplementation(actual.unlink)
  expect(await store.claim(operation)).toBe(true)

  expect(await store.prune?.({ completedBefore: new Date(0) })).toEqual([])
  expect(fs.readdirSync(path).sort()).toEqual([`${digest}.1.json`, `${digest}.pruned`])
  expect(await store.get(operation.id)).toStrictEqual(operation)
  // The pruned range is gone now, so later sweeps delete nothing.
  vi.mocked(promises.unlink).mockClear()
  expect(await store.prune?.({ completedBefore: new Date(0) })).toEqual([])
  expect(promises.unlink).not.toHaveBeenCalled()
})

test.each([
  { name: 'nothing', completedBefore: new Date(0), pruned: [] as string[], syncs: 0 },
  {
    name: 'an operation',
    completedBefore: new Date(Date.now() + 60_000),
    pruned: [operation.id],
    syncs: 2,
  },
])(
  'a prune of $name syncs the directory after deleting',
  async ({ completedBefore, pruned, syncs }) => {
    const path = directory()
    const store = fileStore({ directory: path })
    await store.claim(operation)
    await store.complete?.(operation.id)
    vi.mocked(promises.open).mockClear()
    expect(await store.prune?.({ completedBefore })).toEqual(pruned)
    // Publishing the marker syncs once; the deletions sync once more.
    expect(vi.mocked(promises.open).mock.calls.filter(([, flags]) => flags === 'r')).toEqual(
      Array(syncs).fill([path, 'r']),
    )
  },
)

test('completing a completed operation writes nothing', async () => {
  const store = fileStore({ directory: directory() })
  await store.claim(operation)
  vi.spyOn(Date, 'now').mockReturnValue(5)
  await store.complete?.(operation.id)
  vi.mocked(promises.link).mockClear()
  vi.mocked(promises.open).mockClear()
  await store.complete?.(operation.id)
  expect(promises.link).not.toHaveBeenCalled()
  expect(promises.open).not.toHaveBeenCalled()
  expect(await store.get(operation.id)).toStrictEqual({ ...operation, completedAt: 5 })
})

test('a released reference whose completion file cannot be read back fails closed', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  fs.writeFileSync(join(path, `${digest}.reference`), releasedReference)
  fs.writeFileSync(join(path, `${digest}.completed`), '9')
  const completed = join(path, `${digest}.completed`)
  vi.mocked(promises.readFile).mockImplementation(async (file, options) => {
    if (file === completed) throw Object.assign(new Error('Vanished'), { code: 'ENOENT' })
    return actual.readFile(file, options)
  })
  await expect(store.get(operation.id)).rejects.toThrow(OperationStoreError)
})

test('reading a release that lost to a completion writes nothing', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  fs.writeFileSync(join(path, `${digest}.reference`), releasedReference)
  fs.writeFileSync(join(path, `${digest}.completed`), '9')
  vi.mocked(promises.link).mockClear()
  vi.mocked(promises.open).mockClear()
  expect(await store.get(operation.id)).toStrictEqual({ ...operation, completedAt: 9 })
  expect(promises.link).not.toHaveBeenCalled()
  expect(promises.open).not.toHaveBeenCalled()
})

test.each(['soon', '0', ''])(
  'a corrupt prune marker %j is reported, not read as absent',
  async (marker) => {
    const path = directory()
    const store = fileStore({ directory: path })
    await store.claim(operation)
    fs.writeFileSync(join(path, `${digest}.pruned`), marker)
    await expect(store.get(operation.id)).rejects.toStrictEqual(
      new OperationStoreError('Invalid operation record'),
    )
    await expect(store.claim(operation)).rejects.toThrow(OperationStoreError)
    expect((await store.list()).errors.map(({ key }) => key)).toEqual([`${digest}.json`])
    expect(await store.prune?.({ completedBefore: new Date(Date.now() + 1) })).toEqual([])
  },
)

test('an ID claimed again after a prune is listed through its marker', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  await store.setReference(operation.id, 'tx')
  await store.complete?.(operation.id)
  expect(await store.prune?.({ completedBefore: new Date(Date.now() + 1) })).toEqual([operation.id])
  expect(await store.claim(operation)).toBe(true)
  await store.setReference(operation.id, 'second')
  expect(await store.list()).toStrictEqual({
    operations: [{ ...operation, reference: 'second' }],
    errors: [],
  })
  // A second prune chains a second marker.
  await store.complete?.(operation.id)
  expect(await store.prune?.({ completedBefore: new Date(Date.now() + 1) })).toEqual([operation.id])
  expect(fs.readFileSync(join(path, `${digest}.1.pruned`), 'utf8')).toBe('2')
  expect(await store.get(operation.id)).toBeUndefined()
  expect(await store.claim(operation)).toBe(true)
  expect(fs.existsSync(join(path, `${digest}.2.json`))).toBe(true)
})

test('the generation limit counts only generations since the last prune', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  concurrentPrune(path, 500)
  for (let generation = 500; generation < 599; generation++) {
    fs.writeFileSync(join(path, `${digest}.${generation}.json`), serialize(operation))
    fs.writeFileSync(join(path, `${digest}.${generation}.reference`), releasedReference)
  }
  expect(await store.claim(operation)).toBe(true)
  await store.release?.(operation.id)
  await expect(store.claim(operation)).rejects.toStrictEqual(
    new OperationStoreError('Operation ID has reached its generation limit'),
  )
})

/** Publishes `value` at `destination` first, as a racing worker would, then lets the write continue. */
function raceTo(suffix: string, value: string, before?: () => void) {
  vi.mocked(promises.link).mockImplementation(async (temporary, destination) => {
    if (String(destination).endsWith(suffix) && !fs.existsSync(destination)) {
      before?.()
      fs.writeFileSync(destination, value, { mode: 0o600, flag: 'wx' })
    }
    await actual.link(temporary, destination)
  })
}

test.each<{ name: string; reference?: string; slot: string; expected: unknown }>([
  { name: 'another completion', slot: '9', expected: { ...operation, completedAt: 9 } },
  {
    name: 'another completion of a submitted operation',
    reference: 'tx',
    slot: '9',
    expected: { ...operation, reference: 'tx', completedAt: 9 },
  },
  { name: 'a release', slot: releasedReference, expected: undefined },
])(
  'a completion that loses the completion file to $name settles what won',
  async ({ reference, slot, expected }) => {
    const path = directory()
    const store = fileStore({ directory: path })
    await store.claim(operation)
    if (reference) await store.setReference(operation.id, reference)
    vi.spyOn(Date, 'now').mockReturnValue(1)
    raceTo('.completed', slot, () => {
      if (slot === releasedReference)
        fs.writeFileSync(join(path, `${digest}.reference`), releasedReference)
    })
    const completion = store.complete?.(operation.id)
    if (expected === undefined)
      await expect(completion).rejects.toStrictEqual(new OperationStoreError('Unknown operation'))
    else await completion
    expect(await store.get(operation.id)).toStrictEqual(expected)
  },
)

test('a release that loses the completion file to a completion is rejected and stays settled', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  raceTo('.completed', '4')
  await expect(store.release?.(operation.id)).rejects.toStrictEqual(
    new OperationStoreError('Cannot release a completed operation'),
  )
  expect(fs.readFileSync(join(path, `${digest}.reference`), 'utf8')).toBe(releasedReference)
  expect(await store.get(operation.id)).toStrictEqual({ ...operation, completedAt: 4 })
  expect(await store.claim(operation)).toBe(false)
  await expect(store.complete?.(operation.id)).resolves.toBeUndefined()
  await expect(store.setReference(operation.id, 'tx')).rejects.toStrictEqual(
    new OperationStoreError('Cannot attach a reference to a completed operation'),
  )
})

test('a reference that races a completion attaches to the completed operation', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  raceTo('.reference', 'tx', () => fs.writeFileSync(join(path, `${digest}.completed`), '4'))
  await expect(store.setReference(operation.id, 'tx')).resolves.toBeUndefined()
  expect(await store.get(operation.id)).toStrictEqual({
    ...operation,
    reference: 'tx',
    completedAt: 4,
  })
})

test('a read finishes a release that left no completion file, so no completion follows it', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  // As a 0.4 worker, or one interrupted between the two files, leaves it.
  fs.writeFileSync(join(path, `${digest}.reference`), releasedReference)
  expect(await store.get(operation.id)).toBeUndefined()
  expect(fs.readFileSync(join(path, `${digest}.completed`), 'utf8')).toBe(releasedReference)
  await expect(store.complete?.(operation.id)).rejects.toStrictEqual(
    new OperationStoreError('Unknown operation'),
  )
  expect(await store.claim(operation)).toBe(true)
  expect(await store.get(operation.id)).toStrictEqual(operation)
})

test('a release finishes a release of the same operation interrupted before its completion file', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  raceTo('.completed', releasedReference)
  await store.release?.(operation.id)
  expect(await store.get(operation.id)).toBeUndefined()
})

test.each<{ name: string; reference?: string; completed: string }>([
  { name: 'a time that is not a number', reference: 'tx', completed: 'soon' },
  { name: 'a time with a leading non-digit', reference: 'tx', completed: 'x9' },
  { name: 'a time with a trailing non-digit', reference: 'tx', completed: '9x' },
  { name: 'a release marker without a released reference', completed: releasedReference },
  { name: 'a release marker beside a reference', reference: 'tx', completed: releasedReference },
])('a completion file with $name is reported', async ({ reference, completed }) => {
  const path = directory()
  const store = fileStore({ directory: path })
  await store.claim(operation)
  if (reference) fs.writeFileSync(join(path, `${digest}.reference`), reference)
  fs.writeFileSync(join(path, `${digest}.completed`), completed)
  await expect(store.get(operation.id)).rejects.toStrictEqual(
    new OperationStoreError('Invalid operation record'),
  )
})

/** `operation` under another ID. */
function withId(id: string): typeof operation {
  return { ...operation, id, request: { ...operation.request, operationId: id } }
}

test('a directory this version writes stays readable and writable by 0.4 workers', async () => {
  const path = directory()
  const store = fileStore({ directory: path })
  const old = fileStoreVersion04(path)
  const other = withId(`${operation.id}-other`)
  const third = withId(`${operation.id}-third`)
  await store.claim(operation)
  // Recovery completes a submission that saved no reference.
  await store.complete?.(operation.id)
  await store.claim(other)
  await store.setReference(other.id, 'tx')
  await store.complete?.(other.id)
  await store.claim(third)
  await store.release?.(third.id)
  const listed = await old.list()
  expect(listed.map(({ id, reference }) => ({ id, reference }))).toEqual(
    expect.arrayContaining([
      { id: operation.id, reference: undefined },
      { id: other.id, reference: 'tx' },
    ]),
  )
  expect(listed).toHaveLength(2)
  expect(await old.get(operation.id)).toMatchObject({ id: operation.id })
  expect(await old.get(third.id)).toBeUndefined()
  expect(await old.claim(operation)).toBe(false)
  // 0.4 ignores completions, as before; this version still reads the operation as completed.
  await old.release(operation.id)
  expect(await store.get(operation.id)).toStrictEqual({
    ...operation,
    completedAt: expect.any(Number),
  })
  expect(await store.claim(operation)).toBe(false)
  // A 0.4 claim after this version's release starts the next generation, which both read.
  const claimed = deserializeVersion04(serialize(third), third.id)
  expect(await old.claim(claimed)).toBe(true)
  expect(await store.get(third.id)).toStrictEqual(third)
  expect(await old.get(third.id)).toStrictEqual(claimed)
})

test.each<{ name: string; live: boolean }>([
  { name: 'a live operation', live: true },
  { name: 'only released operations', live: false },
])(
  'an ID with generations beyond the limit from earlier versions shows $name',
  async ({ live }) => {
    const path = directory()
    const store = fileStore({ directory: path })
    const digest = createHash('sha256').update(operation.id).digest('hex')
    const latest = 149
    for (let generation = 0; generation <= latest; generation++) {
      const name = generation ? [digest, generation].join('.') : digest
      fs.writeFileSync(join(path, [name, 'json'].join('.')), serialize(operation))
      if (generation < latest || !live)
        fs.writeFileSync(join(path, [name, 'reference'].join('.')), releasedReference)
    }

    if (live) {
      expect(await store.get(operation.id)).toStrictEqual(operation)
      expect(await store.list()).toStrictEqual({ operations: [operation], errors: [] })
      await expect(store.claim(operation)).resolves.toBe(false)
    } else {
      expect(await store.get(operation.id)).toBeUndefined()
      await expect(store.claim(operation)).rejects.toStrictEqual(
        new OperationStoreError('Operation ID has reached its generation limit'),
      )
    }
  },
)
