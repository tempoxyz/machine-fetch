import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
    stores: { dependencies: ['viem@2.57.1', '@types/node@24.13.3'] },
    mppx: {
      dependencies: [
        'mppx@0.12.0',
        'viem@2.57.1',
        '@modelcontextprotocol/sdk@1.30.0',
        '@types/node@24.13.3',
        'zod@4.5.4',
      ],
    },
    x402: {
      dependencies: ['@x402/core@2.25.0', '@x402/fetch@2.25.0', '@types/node@24.13.3'],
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
        join(root, packed.filename),
        'typescript@7.0.2',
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
