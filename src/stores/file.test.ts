import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as promises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, test, vi } from 'vitest'
import { storedOperation as operation } from '../../test/store.js'
import { OperationStoreError } from '../core/errors.js'
import { fileStore } from './file.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof promises>()
  return {
    ...actual,
    link: vi.fn(actual.link),
    open: vi.fn(actual.open),
    unlink: vi.fn(actual.unlink),
  }
})
const actual = await vi.importActual<typeof promises>('node:fs/promises')

/** Opens real handles, failing one method on the nth open call. */
function failOnOpen(nth: number, method: 'writeFile' | 'sync', error: Error) {
  let calls = 0
  vi.mocked(promises.open).mockImplementation(async (...args) => {
    const handle = await actual.open(...args)
    if (++calls === nth) Object.assign(handle, { [method]: () => Promise.reject(error) })
    return handle
  })
}
const directories: string[] = []
function directory() {
  const path = fs.mkdtempSync(join(tmpdir(), 'machine-fetch-files-'))
  directories.push(path)
  return path
}
afterEach(() => {
  vi.mocked(promises.link).mockReset().mockImplementation(actual.link)
  vi.mocked(promises.open).mockReset().mockImplementation(actual.open)
  vi.mocked(promises.unlink).mockReset().mockImplementation(actual.unlink)
  for (const path of directories.splice(0)) fs.rmSync(path, { recursive: true, force: true })
})

test('private files use opaque names and persist across store recreation', async () => {
  const path = join(directory(), 'new')
  const store = fileStore(path)
  await store.claim(operation)
  await store.setReference(operation.id, 'tx')
  expect(fs.statSync(path).mode & 0o777).toBe(0o700)
  for (const name of fs.readdirSync(path)) {
    expect(name).toMatch(/^[a-f0-9]{64}\.(json|reference)$/)
    expect(fs.statSync(join(path, name)).mode & 0o777).toBe(0o600)
  }
  expect(await fileStore(path).get(operation.id)).toEqual({ ...operation, reference: 'tx' })
})

test('corruption and filesystem errors are not treated as absent state', async () => {
  const path = directory()
  const store = fileStore(path)
  await store.claim(operation)
  const record = fs.readdirSync(path)[0]
  if (!record) throw new Error('Missing record')
  fs.writeFileSync(join(path, record), '{broken')
  await expect(store.get(operation.id)).rejects.toMatchObject({
    name: 'OperationStoreError',
    cause: expect.any(SyntaxError),
  })
  expect(await store.claim(operation)).toBe(false)
  fs.unlinkSync(join(path, record))
  fs.mkdirSync(join(path, record))
  await expect(store.get(operation.id)).rejects.toThrow(OperationStoreError)
})

test.each(['write', 'sync', 'link'] as const)(
  'failed %s never publishes an incomplete claim',
  async (stage) => {
    const path = directory()
    const store = fileStore(path)
    const error = new Error('Injected I/O failure')
    const fail = () => {
      throw error
    }
    if (stage === 'write') failOnOpen(1, 'writeFile', error)
    if (stage === 'sync') failOnOpen(1, 'sync', error)
    if (stage === 'link') vi.mocked(promises.link).mockImplementationOnce(fail)
    await expect(store.claim(operation)).rejects.toMatchObject({
      name: 'OperationStoreError',
      cause: error,
    })
    expect(await store.get(operation.id)).toBeUndefined()
    expect(fs.readdirSync(path)).toEqual([])
  },
)

test('an error after publication leaves the claim available for recovery and blocks resubmission', async () => {
  const path = directory()
  const store = fileStore(path)
  failOnOpen(2, 'sync', new Error('Directory sync failed'))
  await expect(store.claim(operation)).rejects.toMatchObject({
    name: 'OperationStoreError',
    cause: new Error('Directory sync failed'),
  })
  vi.mocked(promises.open).mockImplementation(actual.open)
  expect(await fileStore(path).get(operation.id)).toEqual(operation)
  expect(await store.claim(operation)).toBe(false)
})

test('a competing reference published after the read cannot be overwritten', async () => {
  const path = directory()
  const store = fileStore(path)
  await store.claim(operation)
  vi.mocked(promises.link).mockImplementationOnce(async (temporary, destination) => {
    fs.writeFileSync(destination, 'other', { mode: 0o600, flag: 'wx' })
    await actual.link(temporary, destination)
  })
  await expect(store.setReference(operation.id, 'tx')).rejects.toThrow('Conflicting')
  expect((await store.get(operation.id))?.reference).toBe('other')
})

test('orphaned temporary files never count as claimed operations', async () => {
  const path = directory()
  fs.writeFileSync(join(path, 'interrupted.tmp'), '{partial')
  expect(await fileStore(path).claim(operation)).toBe(true)
  expect(await fileStore(path).get(operation.id)).toEqual(operation)
})

test('independent processes have exactly one claim winner and one reference winner', async () => {
  const path = directory()
  const storeUrl = new URL('./file.ts', import.meta.url).href
  const fixtureUrl = new URL('../../test/store.ts', import.meta.url).href
  const run = promisify(execFile)
  const script = `
    import { fileStore } from ${JSON.stringify(storeUrl)};
    import { storedOperation } from ${JSON.stringify(fixtureUrl)};
    const store = fileStore(process.argv[1]);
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
  expect((await fileStore(path).get(operation.id))?.reference).toMatch(/^tx-[abcd]$/)
}, 15_000)

function recordPaths(path: string) {
  const record = fs.readdirSync(path).find((name) => name.endsWith('.json'))
  if (!record) throw new Error('Missing record')
  const base = join(path, record.slice(0, -'.json'.length))
  return { json: `${base}.json`, reference: `${base}.reference` }
}

test('a reference cannot attach while a release holds the reference slot', async () => {
  const path = directory()
  const store = fileStore(path)
  await store.claim(operation)
  fs.writeFileSync(recordPaths(path).reference, '\u0000released', { mode: 0o600 })
  expect(await store.get(operation.id)).toBeUndefined()
  await expect(store.setReference(operation.id, 'tx')).rejects.toThrow('Unknown operation')
})

test('release rejects a reference published after its initial read', async () => {
  const path = directory()
  const store = fileStore(path)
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

test.each([
  { name: 'after taking the reference slot', removeRecord: false },
  { name: 'after removing the record', removeRecord: true },
])('a release interrupted $name lets the ID be claimed again', async ({ removeRecord }) => {
  const path = directory()
  const store = fileStore(path)
  await store.claim(operation)
  const paths = recordPaths(path)
  fs.writeFileSync(paths.reference, '\u0000released', { mode: 0o600 })
  if (removeRecord) fs.unlinkSync(paths.json)
  expect(await store.claim(operation)).toBe(true)
  expect(await store.get(operation.id)).toEqual(operation)
  await store.setReference(operation.id, 'tx')
  expect(await store.get(operation.id)).toEqual({ ...operation, reference: 'tx' })
})

test('a failed release reports a store error and leaves the claim released', async () => {
  const path = directory()
  const store = fileStore(path)
  await store.claim(operation)
  const error = Object.assign(new Error('Permission denied'), { code: 'EACCES' })
  vi.mocked(promises.unlink)
    .mockImplementationOnce(actual.unlink)
    .mockImplementationOnce(() => Promise.reject(error))
  await expect(store.release?.(operation.id)).rejects.toMatchObject({
    name: 'OperationStoreError',
    cause: error,
  })
  expect(await store.get(operation.id)).toBeUndefined()
  expect(await store.claim(operation)).toBe(true)
})
