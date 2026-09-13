import { fileURLToPath } from 'node:url'
import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      'machine-fetch/presets': fileURLToPath(new URL('./src/presets.ts', import.meta.url)),
      'machine-fetch/relay': fileURLToPath(new URL('./src/relay.ts', import.meta.url)),
      'machine-fetch/evm': fileURLToPath(new URL('./src/evm.ts', import.meta.url)),
    },
  },
  test: {
    exclude: [...configDefaults.exclude, 'src/**/*.integration.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['src/**/*.ts', 'examples/tempo-base-relay.ts'],
      exclude: ['src/**/*.test.ts'],
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
    },
  },
})
