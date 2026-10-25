import { execFileSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/**
 * Checks the packed tarball as consumers install it: publint lints its manifest, attw checks that
 * every export resolves to types under ESM resolution, and each supported TypeScript compiles an
 * import of every entry point plus the contracts in `test/types/` against the packed declarations,
 * emitting declarations so an inferred type a consumer cannot name fails (TS2742). Then, in a
 * project without the optional `mppx` peer, every other entry point must type-check and import.
 * Run after `pnpm build`.
 */
const root = process.cwd()
const work = resolve('node_modules/.cache/check-package')
const consumer = join(work, 'consumer')
const installed = join(consumer, 'node_modules/machine-fetch')
rmSync(work, { recursive: true, force: true })
mkdirSync(installed, { recursive: true })

const run = (command, args, stdio = 'inherit') => execFileSync(command, args, { stdio })
const bin = (name) => join(root, 'node_modules/.bin', name)

run('pnpm', ['pack', '--pack-destination', work], 'ignore')
const tarball = join(
  work,
  readdirSync(work).find((file) => file.endsWith('.tgz')),
)
run('tar', ['-xzf', tarball, '-C', installed, '--strip-components=1'])

run(bin('publint'), ['run', '--strict', '--pack', 'false', installed])
// The package is ESM only, so CommonJS and node10 resolution are out of scope.
run(bin('attw'), [tarball, '--profile', 'esm-only'])

// Its own package.json keeps the consumer from resolving `machine-fetch` to this repository by
// self-reference; peers resolve from the repository's node_modules.
writeFileSync(join(consumer, 'package.json'), '{ "type": "module" }\n')
const { exports } = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
writeFileSync(
  join(consumer, 'entries.ts'),
  Object.keys(exports)
    .map((subpath, i) => `export * as Entry${i} from 'machine-fetch${subpath.slice(1)}'\n`)
    .join(''),
)
cpSync('test/types', join(consumer, 'types'), { recursive: true })

// The oldest is Viem's floor; the newest is the build compiler.
const compilers = ['typescript-5.0', 'typescript-5.9', 'typescript-6.0', 'typescript']
const resolutions = [
  { module: 'NodeNext', moduleResolution: 'NodeNext' },
  { module: 'ESNext', moduleResolution: 'Bundler' },
]
let failed = false
for (const compiler of compilers) {
  const { version } = JSON.parse(
    readFileSync(join(root, 'node_modules', compiler, 'package.json'), 'utf8'),
  )
  // A dependency update must not move an aliased compiler off the release line it names.
  const release = compiler.slice('typescript-'.length)
  if (release && !version.startsWith(`${release}.`))
    throw Error(`${compiler} resolved to TypeScript ${version}`)
  for (const resolution of resolutions) {
    writeFileSync(
      join(consumer, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          ...resolution,
          exactOptionalPropertyTypes: true,
          // Emitting declarations reports public types a consumer's exports cannot name (TS2742).
          declaration: true,
          emitDeclarationOnly: true,
          lib: ['ES2022', 'DOM'],
          noUncheckedIndexedAccess: true,
          outDir: 'out',
          strict: true,
          target: 'ES2022',
          types: ['node'],
        },
        include: ['./**/*.ts'],
        exclude: ['node_modules', 'out'],
      }),
    )
    let output = ''
    try {
      execFileSync('node', [join(root, 'node_modules', compiler, 'bin/tsc'), '--pretty', 'false'], {
        cwd: consumer,
        encoding: 'utf8',
      })
    } catch (error) {
      // A compiler that exits without diagnostics crashed rather than finding type errors.
      if (!/error TS\d+:/.test(error.stdout)) throw error
      output = error.stdout
    }
    // Peers type-check with errors of their own on older compilers, so only errors in the packed
    // declarations or the consumer files fail the check.
    const errors = output
      .split('\n')
      .filter((line) => /error TS\d+:/.test(line))
      .filter((line) => /^(error|entries\.ts|types\/|node_modules\/machine-fetch\/)/.test(line))
    console.log(
      `TypeScript ${version}, ${resolution.moduleResolution}: ${errors.length ? 'failed' : 'ok'}`,
    )
    for (const error of errors) console.error(`  ${error}`)
    if (errors.length) failed = true
  }
}

// A project without Mppx: outside this repository, so nothing resolves to its node_modules, with
// the package copied in and every other peer linked.
const bare = mkdtempSync(join(tmpdir(), 'machine-fetch-without-mppx-'))
try {
  cpSync(installed, join(bare, 'node_modules/machine-fetch'), { recursive: true })
  for (const peer of ['viem', '@x402/core', '@x402/fetch', '@types/node']) {
    mkdirSync(dirname(join(bare, 'node_modules', peer)), { recursive: true })
    symlinkSync(realpathSync(join(root, 'node_modules', peer)), join(bare, 'node_modules', peer))
  }
  const subpaths = Object.keys(exports)
    .filter((subpath) => subpath !== './mppx')
    .map((subpath) => `machine-fetch${subpath.slice(1)}`)
  writeFileSync(join(bare, 'package.json'), '{ "type": "module" }\n')
  writeFileSync(
    join(bare, 'entries.ts'),
    subpaths.map((name, i) => `export * as Entry${i} from '${name}'\n`).join(''),
  )
  writeFileSync(
    join(bare, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        noEmit: true,
        strict: true,
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        types: ['node'],
      },
      files: ['entries.ts'],
    }),
  )
  let output = ''
  try {
    execFileSync('node', [join(root, 'node_modules/typescript/bin/tsc'), '--pretty', 'false'], {
      cwd: bare,
      encoding: 'utf8',
    })
  } catch (error) {
    if (!/error TS\d+:/.test(error.stdout)) throw error
    output = error.stdout
  }
  const errors = output
    .split('\n')
    .filter((line) => /^(entries\.ts|node_modules\/machine-fetch\/).*error TS\d+:/.test(line))
  console.log(`Without mppx, types: ${errors.length ? 'failed' : 'ok'}`)
  for (const error of errors) console.error(`  ${error}`)
  if (errors.length) failed = true

  writeFileSync(
    join(bare, 'import.mjs'),
    `for (const name of ${JSON.stringify(subpaths)}) {
  const entry = await import(name)
  if (!Object.keys(entry).length) throw Error(\`\${name} exports nothing\`)
}
// The Mppx entry must fail here, or this project resolved Mppx after all.
const mppx = await import('machine-fetch/mppx').then(() => undefined, (error) => error.code)
if (mppx !== 'ERR_MODULE_NOT_FOUND') throw Error('machine-fetch/mppx loaded without mppx')
`,
  )
  try {
    execFileSync('node', ['import.mjs'], { cwd: bare, encoding: 'utf8', stdio: 'pipe' })
    console.log('Without mppx, imports: ok')
  } catch (error) {
    console.log('Without mppx, imports: failed')
    console.error(
      `  ${String(error.stderr)
        .split('\n')
        .find((line) => /Error/.test(line))}`,
    )
    failed = true
  }
} finally {
  rmSync(bare, { recursive: true, force: true })
}
if (failed) process.exit(1)
