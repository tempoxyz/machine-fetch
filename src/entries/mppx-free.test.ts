import { describe, expect, test, vi } from 'vitest'

// Every Mppx specifier the source imports fails to load, as when the optional peer is not installed.
vi.mock('mppx', () => {
  throw Error('mppx is not installed')
})
vi.mock('mppx/client', () => {
  throw Error('mppx is not installed')
})
vi.mock('mppx/x402', () => {
  throw Error('mppx is not installed')
})

describe('entries without Mppx', () => {
  test.each<{ name: string; load: () => Promise<Record<string, unknown>> }>([
    { name: 'machine-fetch', load: () => import('../index.js') },
    { name: 'machine-fetch/x402', load: () => import('./x402.js') },
    { name: 'machine-fetch/evm', load: () => import('./evm.js') },
    { name: 'machine-fetch/cross-chain', load: () => import('./cross-chain.js') },
    { name: 'machine-fetch/relay', load: () => import('./relay.js') },
    { name: 'machine-fetch/stargate', load: () => import('./stargate.js') },
    { name: 'machine-fetch/privy', load: () => import('./privy.js') },
    { name: 'machine-fetch/stores/memory', load: () => import('./stores/memory.js') },
    { name: 'machine-fetch/stores/local-storage', load: () => import('./stores/local-storage.js') },
    { name: 'machine-fetch/stores/file', load: () => import('./stores/file.js') },
  ])('$name loads without mppx', async ({ load }) => {
    expect(Object.keys(await load()).length).toBeGreaterThan(0)
  })

  test('machine-fetch/mppx needs mppx', async () => {
    await expect(import('./mppx.js')).rejects.toThrow()
  })
})
