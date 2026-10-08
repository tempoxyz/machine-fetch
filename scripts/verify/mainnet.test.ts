import { expect, test, vi } from 'vitest'

test('importing mainnet verification does not require wallets or start a run', async () => {
  vi.stubEnv('WALLET_REGISTRY', '')
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  try {
    const { verify } = await import('./mainnet.js')
    expect(verify).toBeTypeOf('function')
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  }
})
