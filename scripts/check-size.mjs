import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'

/**
 * Bundles every package entry point from source with its peers, as an app bundler would, and fails
 * when one grows past its minified and gzipped budget or an entry other than `machine-fetch/mppx`
 * pulls in Mppx. Budgets leave about 20% headroom; raise one only for a reviewed reason.
 * `--verbose` lists each entry's largest inputs.
 */
const budgets = {
  '.': 7_700,
  './mppx': 142_900,
  './x402': 25_700,
  './evm': 18_900,
  './cross-chain': 10_000,
  './relay': 83_200,
  './stargate': 75_300,
  './privy': 3_400,
  './stores/memory': 2_600,
  './stores/local-storage': 3_000,
  './stores/file': 4_200,
}
const verbose = process.argv.includes('--verbose')
const { exports } = JSON.parse(readFileSync('package.json', 'utf8'))
const source = (path) => path.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')

let failed = false
for (const [subpath, target] of Object.entries(exports)) {
  // The file store needs Node.js; every other entry must also run in browsers and workers.
  const node = target.node !== undefined
  const result = await build({
    entryPoints: [source(target.node ?? target.default)],
    bundle: true,
    minify: true,
    write: false,
    metafile: true,
    format: 'esm',
    platform: node ? 'node' : 'browser',
    target: 'es2022',
    logLevel: 'error',
  })
  const bytes = gzipSync(result.outputFiles[0].contents).length
  const budget = budgets[subpath]
  const mppx = Object.keys(result.metafile.inputs).filter((input) =>
    /node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?mppx\//.test(input),
  )
  const problems = []
  if (budget === undefined) problems.push('has no budget')
  else if (bytes > budget) problems.push(`exceeds its budget of ${budget} bytes`)
  if (subpath !== './mppx' && mppx.length) problems.push(`bundles mppx (${mppx[0]})`)
  console.log(
    `machine-fetch${subpath.slice(1)}: ${bytes} bytes gzipped${problems.length ? `, ${problems.join(', ')}` : ''}`,
  )
  if (problems.length) failed = true
  if (verbose) {
    const output = Object.values(result.metafile.outputs)[0]
    const largest = Object.entries(output.inputs)
      .sort(([, a], [, b]) => b.bytesInOutput - a.bytesInOutput)
      .slice(0, 15)
    for (const [input, { bytesInOutput }] of largest) console.log(`  ${bytesInOutput}\t${input}`)
  }
}
if (failed) process.exit(1)
