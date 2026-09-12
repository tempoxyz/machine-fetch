import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      'machine-fetch/presets': fileURLToPath(new URL('./src/presets.ts', import.meta.url)),
      'machine-fetch/relay': fileURLToPath(new URL('./src/relay.ts', import.meta.url)),
    },
  },
  test: {
    include: ['src/**/*.integration.test.ts'],
    testTimeout: 10_000,
  },
})
