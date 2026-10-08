import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const source = (path: string) => fileURLToPath(new URL(`../src/${path}`, import.meta.url))
const alias = {
  'machine-fetch/stores/memory': source('stores/memory.ts'),
  'machine-fetch/stores/local-storage': source('stores/local-storage.ts'),
  'machine-fetch/stores/file': source('stores/file.ts'),

  'machine-fetch/interfaces/evm': source('interfaces/evm.ts'),
  'machine-fetch/interfaces': source('interfaces/index.ts'),
  'machine-fetch/presets': source('presets.ts'),
  'machine-fetch/adapters/mppx': source('adapters/mppx.ts'),
  'machine-fetch/adapters/x402': source('adapters/x402.ts'),
  'machine-fetch/funders/evm': source('funders/evm.ts'),
  'machine-fetch/funders/cross-chain': source('funders/cross-chain.ts'),
  'machine-fetch/funders/tempo': source('funders/tempo.ts'),
  'machine-fetch/routes/privy': source('routes/privy.ts'),
  'machine-fetch/routes/relay-protocol': source('routes/relay-protocol.ts'),
  'machine-fetch': source('index.ts'),
}
export default defineConfig({
  resolve: { alias },
  test: {
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['src/**/*.ts', 'examples/tempo-base-relay.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.test-d.ts', 'src/interfaces/**'],
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['src/**/*.test.ts'],
          exclude: ['src/**/*.integration.test.ts'],
          typecheck: { include: ['src/**/*.test-d.ts'] },
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['src/**/*.integration.test.ts'],
          testTimeout: 10000,
        },
      },
      { extends: true, test: { name: 'fixtures', include: ['test/**/*.test.ts'] } },
      { extends: true, test: { name: 'verification', include: ['scripts/verify/**/*.test.ts'] } },
    ],
  },
})
