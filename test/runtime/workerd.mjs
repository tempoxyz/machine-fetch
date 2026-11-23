import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'

/**
 * Loads every entry point a Cloudflare Worker can import in workerd, the Workers runtime, which
 * rejects timers, random values, and I/O in global scope. Each entry is bundled from source with its
 * peers under the `workerd` and `browser` conditions, so `machine-fetch/stores` resolves to its
 * portable build, whose `FileStore` is a stand-in that throws when called. Runs offline.
 */
const { exports } = JSON.parse(readFileSync('package.json', 'utf8'))
const source = (path) => path.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')

const worker = `import * as entry from './entry.js'
export default {
  async fetch() {
    const modules = Object.fromEntries(
      Object.entries(entry).map(([name, module]) => [name, Object.keys(module).sort()]),
    )
    let fileStore
    try {
      entry.FileStore?.create({ directory: '/tmp' })
    } catch (error) {
      fileStore = error.name
    }
    return Response.json({ modules, fileStore })
  },
}`

let failed = false
for (const [subpath, target] of Object.entries(exports)) {
  const name = `machine-fetch${subpath.slice(1)}`
  const bundle = await build({
    entryPoints: [source(target.default)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser'],
    target: 'es2022',
    logLevel: 'error',
  })
  const mf = new Miniflare({
    compatibilityDate: '2025-09-01',
    modules: [
      { type: 'ESModule', path: 'worker.js', contents: worker },
      { type: 'ESModule', path: 'entry.js', contents: bundle.outputFiles[0].contents },
    ],
  })
  try {
    const response = await mf.dispatchFetch('http://localhost/')
    const { modules, fileStore } = await response.json()
    const problems = []
    if (!Object.keys(modules).length) problems.push('exports nothing')
    if (subpath === './stores' && fileStore !== 'Errors.InvalidConfigurationError')
      problems.push(`FileStore.create threw ${fileStore}`)
    console.log(
      `${name}: ${problems.length ? problems.join(', ') : `loads (${Object.keys(modules).join(', ')})`}`,
    )
    if (problems.length) failed = true
  } catch (error) {
    // Startup errors name the failing global-scope operation; they carry no secrets.
    console.error(`${name}: fails to load in workerd: ${String(error.message).split('\n')[0]}`)
    failed = true
  } finally {
    // A worker that failed to start rejects disposal with the same startup error.
    await mf.dispose().catch(() => {})
  }
}
if (failed) process.exit(1)
