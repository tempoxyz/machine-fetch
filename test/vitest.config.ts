import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const packageJson = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { exports: Record<string, { node?: string; default: string }> }

/**
 * Maps every published subpath to its source module, so tests import the public package names. Tests
 * run in Node.js, so a subpath's `node` condition wins.
 */
const alias = Object.entries(packageJson.exports).map(([subpath, target]) => ({
  find: new RegExp(`^machine-fetch${subpath.slice(1).replace(/[/.-]/g, '\\$&')}$`),
  replacement: fileURLToPath(
    new URL(
      `../${(target.node ?? target.default).replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')}`,
      import.meta.url,
    ),
  ),
}))

export default defineConfig({
  resolve: { alias },
  test: {
    setupFiles: [fileURLToPath(new URL('./fast-check.ts', import.meta.url))],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/interfaces/**'],
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['src/**/*.test.ts', 'examples/**/*.test.ts'],
          exclude: ['src/**/*.integration.test.ts'],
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
