import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/** Pins consumer installs to the versions locked for this repository. */
const pin = (name, modules = 'node_modules') =>
  `${name}@${JSON.parse(readFileSync(join(modules, name, 'package.json'), 'utf8')).version}`
// zod is an Mppx dependency rather than a direct one; pnpm stores it beside Mppx.
const mppxModules = dirname(realpathSync('node_modules/mppx'))
// npm ignores pnpm's minimumReleaseAge, so transitive dependencies would otherwise resolve to
// releases newer than the repository's cooldown, which the registry policy rejects.
const releaseAge = Number(
  /^minimumReleaseAge:\s*(\d+)\s*$/m.exec(readFileSync('pnpm-workspace.yaml', 'utf8'))?.[1],
)
assert(releaseAge > 0, 'pnpm-workspace.yaml must set minimumReleaseAge in minutes')
const before = new Date(Date.now() - releaseAge * 60_000).toISOString()

const root = mkdtempSync(join(tmpdir(), 'machine-fetch-package-'))
const npm = (args, cwd = root) =>
  execFileSync('npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
try {
  const [packed] = JSON.parse(
    npm(['pack', '--ignore-scripts', '--json', '--pack-destination', root], process.cwd()),
  )
  assert(packed.files.every(({ path }) => !/^(examples|test|scripts)\//.test(path)))
  assert(packed.files.every(({ path }) => !/\.test\./.test(path)))
  const variants = {
    core: { dependencies: [] },
    stores: { dependencies: [pin('viem'), pin('@types/node')] },
    mppx: {
      dependencies: [
        pin('mppx'),
        pin('viem'),
        pin('@modelcontextprotocol/sdk'),
        pin('@types/node'),
        pin('zod', mppxModules),
      ],
    },
    x402: {
      dependencies: [pin('@x402/core'), pin('@x402/fetch'), pin('@types/node')],
    },
  }
  for (const [name, variant] of Object.entries(variants)) {
    const directory = mkdtempSync(join(root, `${name}-`))
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({ type: 'module', private: true }),
    )
    npm(
      [
        'install',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--before',
        before,
        join(root, packed.filename),
        pin('typescript'),
        ...variant.dependencies,
      ],
      directory,
    )
    if (name === 'core')
      for (const peer of ['viem', 'mppx', '@x402/core', '@x402/fetch'])
        assert(!existsSync(join(directory, 'node_modules', peer)), `Unexpected core peer: ${peer}`)
    copyFileSync(
      new URL(`../test/consumers/${name}.ts`, import.meta.url),
      join(directory, 'consumer.ts'),
    )
    npm(
      [
        'exec',
        '--',
        'tsc',
        '--strict',
        '--target',
        'ES2022',
        '--module',
        'NodeNext',
        '--moduleResolution',
        'NodeNext',
        '--outDir',
        'build',
        ...(name === 'core' ? [] : ['--types', 'node']),
        'consumer.ts',
      ],
      directory,
    )
    execFileSync(process.execPath, ['build/consumer.js'], { cwd: directory, stdio: 'inherit' })
    const installed = JSON.parse(
      readFileSync(join(directory, 'node_modules/machine-fetch/package.json'), 'utf8'),
    )
    assert(installed.exports['./interfaces'])
    console.log(`Packed consumer passed: ${name}`)
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
