import { execFileSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Checks the packed tarball as consumers install it. publint lints its manifest and attw checks
 * that every export resolves to types under ESM resolution. Then, for each peer set (the declared
 * range floors and the newest in-range releases, or the one named by `--peers lowest|highest`), a
 * clean project outside this repository installs the tarball and the real peers from the npm
 * registry, audits them, and each supported TypeScript compiles an import of every entry point plus
 * the contracts in `test/types/` against the packed declarations, emitting declarations so an
 * inferred type a consumer cannot name fails (TS2742). Last, in a project with the same peers but
 * without the optional `mppx` peer, every other entry point must type-check, and every entry point
 * must import (`machine-fetch/mppx` imports only Mppx's types).
 * Needs the npm registry. Run after `pnpm build`.
 */
const root = process.cwd()
const manifest = JSON.parse(readFileSync('package.json', 'utf8'))

/**
 * High and critical advisories in the installed peers fail the check unless accepted here with the
 * reason they cannot be fixed by raising a peer floor. Every advisory is printed either way.
 */
const accepted = {
  // @x402/core 2.x depends on zod ^3, and only zod 4.6.6 is patched; machine-fetch has no zod.
  'GHSA-mrhx-c7xc-m3w5': '@x402/core depends on zod 3, which has no patched release',
}

// Peer ranges are `>=floor <ceiling`: the floor is the lowest supported release, and the range
// itself resolves to the newest one.
const peerSets = {
  lowest: Object.fromEntries(
    Object.entries(manifest.peerDependencies).map(([name, range]) => {
      const floor = /^>=(\d+\.\d+\.\d+)\s+<\S+$/.exec(range)?.[1]
      if (!floor) throw Error(`${name} peer range ${range} is not ">=floor <ceiling"`)
      return [name, floor]
    }),
  ),
  highest: { ...manifest.peerDependencies },
}
const flag = process.argv.indexOf('--peers')
const selected = flag === -1 ? Object.keys(peerSets) : process.argv[flag + 1]?.split(',')
for (const name of selected ?? []) if (!(name in peerSets)) throw Error(`Unknown peer set ${name}`)
if (!selected?.length) throw Error('--peers needs lowest, highest, or both')

const work = mkdtempSync(join(tmpdir(), 'machine-fetch-check-package-'))
const run = (command, args, options = {}) =>
  execFileSync(command, args, { stdio: 'inherit', ...options })
const bin = (name) => join(root, 'node_modules/.bin', name)

let failed = false
try {
  run('pnpm', ['pack', '--pack-destination', work], { stdio: 'ignore' })
  const tarball = join(
    work,
    readdirSync(work).find((file) => file.endsWith('.tgz')),
  )
  const packed = join(work, 'package')
  mkdirSync(packed)
  run('tar', ['-xzf', tarball, '-C', packed, '--strip-components=1'])
  run(bin('publint'), ['run', '--strict', '--pack', 'false', packed])
  // The package is ESM only, so CommonJS and node10 resolution are out of scope.
  run(bin('attw'), [tarball, '--profile', 'esm-only'])
  const { exports } = JSON.parse(readFileSync(join(packed, 'package.json'), 'utf8'))

  /** Creates a project outside this repository with the tarball and peers installed. */
  const project = (name, peers) => {
    const directory = join(work, name)
    mkdirSync(directory)
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({
        name: `check-${name}`,
        private: true,
        type: 'module',
        dependencies: { 'machine-fetch': `file:${tarball}`, ...peers },
        devDependencies: { '@types/node': manifest.devDependencies['@types/node'] },
      }),
    )
    // A flat layout, as npm installs, keeps diagnostics under node_modules/machine-fetch/. The
    // release age matches this repository's pnpm-workspace.yaml.
    run(
      'pnpm',
      [
        'install',
        '--ignore-scripts',
        '--config.node-linker=hoisted',
        '--config.minimum-release-age=1440',
        '--config.auto-install-peers=false',
        '--reporter=append-only',
      ],
      { cwd: directory, stdio: ['ignore', 'ignore', 'inherit'] },
    )
    const versions = Object.keys(peers).map((peer) => {
      const { version } = JSON.parse(
        readFileSync(join(directory, 'node_modules', peer, 'package.json'), 'utf8'),
      )
      return `${peer}@${version}`
    })
    console.log(`${name}: installed ${versions.join(', ')}`)
    return directory
  }

  /** Audits a project's production dependencies, printing every advisory. */
  const audit = (name, directory) => {
    let output
    try {
      output = execFileSync('pnpm', ['audit', '--prod', '--json'], {
        cwd: directory,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      // pnpm audit exits non-zero when it finds advisories; anything else is a failed audit.
      output = error.stdout
    }
    let advisories
    try {
      advisories = Object.values(JSON.parse(output).advisories ?? {})
    } catch {
      throw Error(`${name}: pnpm audit returned no report`)
    }
    const blocking = advisories.filter(
      (advisory) =>
        ['high', 'critical'].includes(advisory.severity) &&
        accepted[advisory.github_advisory_id] === undefined,
    )
    console.log(
      `${name}, audit: ${blocking.length ? 'failed' : 'ok'} (${advisories.length} advisories)`,
    )
    for (const advisory of advisories) {
      const paths = [...new Set(advisory.findings.flatMap((finding) => finding.paths))]
      const note = accepted[advisory.github_advisory_id]
      console.log(
        `  ${advisory.severity} ${advisory.github_advisory_id} ${advisory.module_name} ` +
          `${advisory.vulnerable_versions} via ${paths.join(', ')}${note ? ` (accepted: ${note})` : ''}`,
      )
    }
    if (blocking.length) failed = true
  }

  /** Runs a compiler in a project and returns its diagnostics in the package or the project. */
  const typeCheck = (directory, compiler) => {
    let output = ''
    try {
      execFileSync('node', [join(root, 'node_modules', compiler, 'bin/tsc'), '--pretty', 'false'], {
        cwd: directory,
        encoding: 'utf8',
      })
    } catch (error) {
      // A compiler that exits without diagnostics crashed rather than finding type errors.
      if (!/error TS\d+:/.test(error.stdout)) throw error
      output = error.stdout
    }
    // Peers type-check with errors of their own on older compilers, so only errors in the packed
    // declarations or the project's files fail the check.
    return output
      .split('\n')
      .filter((line) => /error TS\d+:/.test(line))
      .filter((line) => /^(error|entries\.ts|types\/|node_modules\/machine-fetch\/)/.test(line))
  }

  // The oldest is Viem's floor; the newest is the build compiler.
  const compilers = ['typescript-5.0', 'typescript-5.9', 'typescript-6.0', 'typescript']
  const resolutions = [
    { module: 'NodeNext', moduleResolution: 'NodeNext' },
    { module: 'ESNext', moduleResolution: 'Bundler' },
  ]

  for (const name of selected) {
    const peers = peerSets[name]
    const consumer = project(name, peers)
    audit(name, consumer)
    writeFileSync(
      join(consumer, 'entries.ts'),
      Object.keys(exports)
        .map((subpath, i) => `export * as Entry${i} from 'machine-fetch${subpath.slice(1)}'\n`)
        .join(''),
    )
    cpSync('test/types', join(consumer, 'types'), { recursive: true })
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
        const errors = typeCheck(consumer, compiler)
        console.log(
          `${name}, TypeScript ${version}, ${resolution.moduleResolution}: ${errors.length ? 'failed' : 'ok'}`,
        )
        for (const error of errors) console.error(`  ${error}`)
        if (errors.length) failed = true
      }
    }

    // The same peers without Mppx: every other entry point must type-check, and every entry point,
    // including `machine-fetch/mppx`, which imports only Mppx's types, must import.
    const { mppx: _, ...withoutMppx } = peers
    const bare = project(`${name}-without-mppx`, withoutMppx)
    const subpaths = Object.keys(exports)
      .filter((subpath) => subpath !== './mppx')
      .map((subpath) => `machine-fetch${subpath.slice(1)}`)
    writeFileSync(
      join(bare, 'entries.ts'),
      subpaths.map((subpath, i) => `export * as Entry${i} from '${subpath}'\n`).join(''),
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
    const errors = typeCheck(bare, 'typescript')
    console.log(`${name} without mppx, types: ${errors.length ? 'failed' : 'ok'}`)
    for (const error of errors) console.error(`  ${error}`)
    if (errors.length) failed = true

    writeFileSync(
      join(bare, 'import.mjs'),
      `// Mppx must fail to load here, or this project resolved it after all.
const mppx = await import('mppx/client').then(() => undefined, (error) => error.code)
if (mppx !== 'ERR_MODULE_NOT_FOUND') throw Error('mppx is installed in the project without mppx')
for (const name of ${JSON.stringify([...subpaths, 'machine-fetch/mppx'])}) {
  const entry = await import(name)
  if (!Object.keys(entry).length) throw Error(\`\${name} exports nothing\`)
}
`,
    )
    try {
      execFileSync('node', ['import.mjs'], { cwd: bare, encoding: 'utf8', stdio: 'pipe' })
      console.log(`${name} without mppx, imports: ok`)
    } catch (error) {
      console.log(`${name} without mppx, imports: failed`)
      console.error(
        `  ${String(error.stderr)
          .split('\n')
          .find((line) => /Error/.test(line))}`,
      )
      failed = true
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
if (failed) process.exit(1)
