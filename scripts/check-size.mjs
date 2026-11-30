import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'

/**
 * Bundles every package entry point from source with its peers, as an app bundler would, and fails
 * when one grows past its minified and gzipped budget or an entry other than `machine-fetch/mppx`
 * pulls in Mppx. Each module of an entry with several is also bundled alone, as a consumer importing
 * only it, against its own budget, so entries stay tree-shakable: importing `CrossChainFunder` must
 * not bundle the Relay or Stargate routes. Budgets leave about 10% headroom over measured sizes;
 * raise one only for a reviewed reason. `--verbose` lists each bundle's largest inputs.
 */
const budgets = {
  '.': 8_100,
  './mppx': 4_900,
  // Most of it is zod 4, which @x402/core 2.29 and later bundle for their own schemas.
  './x402': 107_900,
  './evm': 19_600,
  './evm#Evm': 6_600,
  './evm#EvmFunder': 19_100,
  './evm#EvmRoute': 1_000,
  './cross-chain': 95_200,
  './cross-chain#CrossChain': 100,
  './cross-chain#CrossChainFunder': 8_900,
  './cross-chain#PrivyRoute': 3_300,
  './cross-chain#RelayProtocolRoute': 82_900,
  './cross-chain#StargateRoute': 77_700,
  './stores': 5_500,
  './stores#FileStore': 4_700,
  './stores#LocalStorageStore': 3_200,
  './stores#MemoryStore': 2_900,
  './stores#OperationStore': 2_200,
}
const verbose = process.argv.includes('--verbose')
const { exports } = JSON.parse(readFileSync('package.json', 'utf8'))
const source = (path) => path.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')

/** Bundles `options` for `platform` as an app would, minified. */
const bundle = (options, platform) =>
  build({
    ...options,
    bundle: true,
    minify: true,
    write: false,
    metafile: true,
    format: 'esm',
    platform,
    target: 'es2022',
    logLevel: 'error',
  })

let failed = false
/** Checks one bundle against its budget, and that only `machine-fetch/mppx` bundles Mppx. */
function check(name, result) {
  const bytes = gzipSync(result.outputFiles[0].contents).length
  const budget = budgets[name]
  const mppx = Object.keys(result.metafile.inputs).filter((input) =>
    /node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?mppx\//.test(input),
  )
  const problems = []
  if (budget === undefined) problems.push('has no budget')
  else if (bytes > budget) problems.push(`exceeds its budget of ${budget} bytes`)
  if (!name.startsWith('./mppx') && mppx.length) problems.push(`bundles mppx (${mppx[0]})`)
  console.log(
    `machine-fetch${name.slice(1)}: ${bytes} bytes gzipped${problems.length ? `, ${problems.join(', ')}` : ''}`,
  )
  if (problems.length) failed = true
  if (verbose) {
    const output = Object.values(result.metafile.outputs)[0]
    const largest = Object.entries(output.inputs)
      .sort(([, a], [, b]) => b.bytesInOutput - a.bytesInOutput)
      .slice(0, 15)
    for (const [input, { bytesInOutput }] of largest) console.log(`  ${bytesInOutput}\t${input}`)
  }
  return result
}

for (const [subpath, target] of Object.entries(exports)) {
  // Node.js resolves the `node` condition; every entry must also run in browsers and workers.
  const node = target.node !== undefined
  const entry = resolve(source(target.node ?? target.default))
  const platform = node ? 'node' : 'browser'
  const whole = check(subpath, await bundle({ entryPoints: [entry] }, platform))
  const [output] = Object.values(whole.metafile.outputs)
  if (subpath === '.' || output.exports.length < 2) continue
  for (const name of output.exports.sort())
    check(
      `${subpath}#${name}`,
      await bundle(
        {
          stdin: {
            contents: `import { ${name} } from ${JSON.stringify(entry)}\nexport default ${name}`,
            resolveDir: process.cwd(),
            loader: 'js',
          },
        },
        platform,
      ),
    )
}
if (failed) process.exit(1)
