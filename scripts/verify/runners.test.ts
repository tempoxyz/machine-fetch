import { expect, test, vi } from 'vitest'

test.each([
  { name: 'Relay', load: async () => (await import('./mainnet.js')).verify },
  { name: 'Tempo', load: async () => (await import('./tempo-runner.js')).verifyTempo },
])(
  'importing the $name runner starts nothing; running it requires a registry',
  async ({ load }) => {
    vi.stubEnv('WALLET_REGISTRY', '')
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    try {
      const run = await load()
      expect(fetch).not.toHaveBeenCalled()
      await expect(run()).rejects.toThrow('WALLET_REGISTRY')
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
    }
  },
)
