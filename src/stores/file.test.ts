import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, test, vi } from 'vitest'
import { storedOperation as operation } from '../../test/store.js'
import { fileStore } from './file.js'

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof fs>()
  return {
    ...actual,
    linkSync: vi.fn(actual.linkSync),
    fsyncSync: vi.fn(actual.fsyncSync),
    writeFileSync: vi.fn(actual.writeFileSync),
  }
})
const directories: string[] = []
function directory() {
  const path = fs.mkdtempSync(join(tmpdir(), 'machine-fetch-files-'))
  directories.push(path)
  return path
}
afterEach(() => {
  vi.mocked(fs.linkSync).mockClear()
  vi.mocked(fs.fsyncSync).mockClear()
  vi.mocked(fs.writeFileSync).mockClear()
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
  expect(() => store.get(operation.id)).toThrow()
  expect(await store.claim(operation)).toBe(false)
  fs.unlinkSync(join(path, record))
  fs.mkdirSync(join(path, record))
  expect(() => store.get(operation.id)).toThrow()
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
    if (stage === 'write') vi.mocked(fs.writeFileSync).mockImplementationOnce(fail)
    if (stage === 'sync') vi.mocked(fs.fsyncSync).mockImplementationOnce(fail)
    if (stage === 'link') vi.mocked(fs.linkSync).mockImplementationOnce(fail)
    expect(() => store.claim(operation)).toThrow(error)
    expect(await store.get(operation.id)).toBeUndefined()
    expect(fs.readdirSync(path)).toEqual([])
  },
)

test('an error after publication leaves the claim available for recovery and blocks resubmission', async () => {
  const path = directory()
  const store = fileStore(path)
  const actual = await vi.importActual<typeof fs>('node:fs')
  vi.mocked(fs.fsyncSync)
    .mockImplementationOnce(actual.fsyncSync)
    .mockImplementationOnce(() => {
      throw new Error('Directory sync failed')
    })
  expect(() => store.claim(operation)).toThrow('Directory sync failed')
  expect(await fileStore(path).get(operation.id)).toEqual(operation)
  expect(await store.claim(operation)).toBe(false)
})

test('a competing reference published after the read cannot be overwritten', async () => {
  const path = directory()
  const store = fileStore(path)
  await store.claim(operation)
  const actual = await vi.importActual<typeof fs>('node:fs')
  vi.mocked(fs.linkSync).mockImplementationOnce((temporary, destination) => {
    actual.writeFileSync(destination, 'other', { mode: 0o600, flag: 'wx' })
    actual.linkSync(temporary, destination)
  })
  expect(() => store.setReference(operation.id, 'tx')).toThrow('Conflicting')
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
