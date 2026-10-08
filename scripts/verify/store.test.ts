import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { read, save } from './store.js'

test.each([0n, 10000n, 4990000n])(
  'preserves bigint evidence and private permissions: %s',
  (amount) => {
    const dir = mkdtempSync(join(tmpdir(), 'verification-store-'))
    try {
      const path = join(dir, 'results.json')
      save(path, { amount, cases: ['PASS'] })
      expect(read(path)).toEqual({ amount, cases: ['PASS'] })
      expect(statSync(path).mode & 0o777).toBe(0o600)
      save(path, { amount: amount + 1n })
      expect(read(path)).toEqual({ amount: amount + 1n })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
