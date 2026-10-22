import { mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CompilerState, Extractor, ExtractorConfig } from '@microsoft/api-extractor'

/**
 * Compares each package entry point's built declarations with its committed report in `api/`, so
 * every public API change is reviewed. `--update` rewrites the reports after an intended change.
 */
const update = process.argv.includes('--update')
const { exports } = JSON.parse(readFileSync('package.json', 'utf8'))
mkdirSync('api', { recursive: true })
const configs = Object.entries(exports).map(([subpath, { types }]) =>
  ExtractorConfig.prepare({
    configObject: {
      projectFolder: process.cwd(),
      mainEntryPointFilePath: resolve(types),
      // Declarations are already checked by the TypeScript 7 build; this bundled compiler only reads
      // them, so library checks are skipped.
      compiler: {
        overrideTsconfig: {
          compilerOptions: {
            lib: ['ES2022', 'DOM'],
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            skipLibCheck: true,
            types: ['node'],
          },
        },
      },
      apiReport: {
        enabled: true,
        reportFileName: `${subpath === '.' ? 'index' : subpath.slice(2).replaceAll('/', '-')}.api.md`,
        reportFolder: resolve('api'),
        reportTempFolder: resolve('node_modules/.cache/api-report'),
      },
      docModel: { enabled: false },
      dtsRollup: { enabled: false },
      tsdocMetadata: { enabled: false },
      messages: { extractorMessageReporting: { 'ae-missing-release-tag': { logLevel: 'none' } } },
    },
    packageJsonFullPath: resolve('package.json'),
  }),
)
// Every entry point shares the compiler options, so one program serves them all.
const compilerState = CompilerState.create(configs[0], {
  additionalEntryPoints: configs.map((config) => config.mainEntryPointFilePath),
})
let changed = false
for (const config of configs)
  if (!Extractor.invoke(config, { localBuild: update, compilerState }).succeeded) changed = true
if (changed) {
  console.error('The public API changed. Review it, run `pnpm api:update`, and commit api/.')
  process.exit(1)
}
