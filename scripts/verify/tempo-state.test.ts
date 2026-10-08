import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { read, save } from './store.js'
import { saveFailure, withRunLock } from './tempo-state.js'

test.each(['ledger', 'results', 'limit', 'keystore'])(
  'releases the lock after %s initialization failure',
  async (stage) => {
    const root = mkdtempSync(join(tmpdir(), 'tempo-lock-'))
    const path = join(root, 'mainnet-run.lock')
    try {
      await expect(
        withRunLock(path, async () => {
          expect(existsSync(path)).toBe(true)
          throw new Error(stage)
        }),
      ).rejects.toThrow(stage)
      expect(existsSync(path)).toBe(false)
      await expect(withRunLock(path, async () => 'retry')).resolves.toBe('retry')
      expect(existsSync(path)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test('a competing run cannot remove the active lock', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tempo-lock-'))
  const path = join(root, 'mainnet-run.lock')
  try {
    await withRunLock(path, async () => {
      await expect(withRunLock(path, async () => undefined)).rejects.toMatchObject({
        code: 'EEXIST',
      })
      expect(existsSync(path)).toBe(true)
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.each([true, false])(
  'persists a signed retry guard before optional snapshot (RPC failure: %s)',
  async (rpcFails) => {
    const root = mkdtempSync(join(tmpdir(), 'tempo-failure-'))
    const path = join(root, 'mainnet-results.json')
    const failure = { case: 'direct payment', status: 'FAIL', signatures: 1 }
    try {
      await saveFailure(
        failure,
        () => save(path, [failure]),
        async () => {
          expect(read(path)).toEqual([failure])
          if (rpcFails) throw new Error('RPC unavailable')
          return { block: '123' }
        },
      )
      const results = read<Record<string, unknown>[]>(path)
      expect(
        results.some((result) => result.status === 'FAIL' && Number(result.signatures) > 0),
      ).toBe(true)
      expect(results[0]?.after).toEqual(rpcFails ? undefined : { block: '123' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test('persistence failure stops before collecting RPC evidence', async () => {
  const snapshot = vi.fn()
  await expect(
    saveFailure(
      { status: 'FAIL', signatures: 1 },
      () => {
        throw new Error('disk unavailable')
      },
      snapshot,
    ),
  ).rejects.toThrow('disk unavailable')
  expect(snapshot).not.toHaveBeenCalled()
})
