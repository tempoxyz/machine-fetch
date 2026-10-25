import { mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CompilerState, Extractor, ExtractorConfig } from '@microsoft/api-extractor'
// The TypeScript release API Extractor bundles, so its program and this checker agree.
import ts from 'typescript-5.9'

/**
 * Compares each package entry point's built declarations with its committed report in `api/`, so
 * every public API change is reviewed. `--update` rewrites the reports after an intended change.
 *
 * It also fails when a public signature references a type no entry point exports by name
 * (ae-forgotten-export). API Extractor checks one entry point at a time, so a type another entry
 * exports, such as `Errors` from the root, counts as exported.
 *
 * Every public declaration and member must carry a TSDoc comment (ae-undocumented), so
 * `docs/API.md` never lists an export without a description.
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
      messages: {
        extractorMessageReporting: {
          'ae-missing-release-tag': { logLevel: 'none' },
          'ae-forgotten-export': { logLevel: 'error', addToApiReportFile: false },
        },
      },
    },
    packageJsonFullPath: resolve('package.json'),
  }),
)
// Every entry point shares the compiler options, so one program serves them all.
const compilerState = CompilerState.create(configs[0], {
  additionalEntryPoints: configs.map((config) => config.mainEntryPointFilePath),
})
const forgotten = []
const undocumented = new Set()
let changed = false
let errors = 0
for (const config of configs) {
  const result = Extractor.invoke(config, {
    localBuild: update,
    compilerState,
    messageCallback(message) {
      if (message.messageId !== 'ae-forgotten-export') return
      forgotten.push(message)
      message.logLevel = 'none'
      message.handled = true
    },
  })
  errors += result.errorCount
  // API Extractor marks a public declaration or member without a TSDoc comment "(undocumented)" in
  // the report it writes, without routing a message for it, so read the report.
  const report = readFileSync(
    resolve('node_modules/.cache/api-report', config.reportConfigs[0].fileName),
    'utf8',
  ).split('\n')
  report.forEach((line, i) => {
    if (line.includes('(undocumented)'))
      undocumented.add(`${config.reportConfigs[0].fileName}: ${report[i + 1]?.trim()}`)
  })
  if (result.apiReportChanged && !update) changed = true
}

/** @type {import('typescript').Program} */
const program = compilerState.program
const checker = program.getTypeChecker()
// A file's own exported declaration is in scope as a local symbol; compare the exported one.
const resolveAlias = (symbol) =>
  checker.getExportSymbolOfSymbol(
    symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol,
  )

// Declarations reachable by name from some entry point: its exports, the members of exported module
// namespaces and function namespaces, and the target of an exported alias that only renames another
// type (`type Options<a> = Internal<a>`).
const exported = new Set()
const visit = (symbol) => {
  symbol = resolveAlias(symbol)
  if (exported.has(symbol)) return
  exported.add(symbol)
  if (
    symbol.flags & ts.SymbolFlags.ValueModule &&
    symbol.valueDeclaration &&
    ts.isSourceFile(symbol.valueDeclaration)
  )
    for (const member of checker.getExportsOfModule(symbol)) visit(member)
  if (symbol.flags & ts.SymbolFlags.Namespace)
    for (const member of checker.getExportsOfModule(symbol)) visit(member)
  for (const declaration of symbol.declarations ?? []) {
    if (!ts.isTypeAliasDeclaration(declaration) || !ts.isTypeReferenceNode(declaration.type))
      continue
    const parameters = (declaration.typeParameters ?? []).map((parameter) => parameter.name.text)
    const forwarded = (declaration.type.typeArguments ?? []).map((argument) =>
      ts.isTypeReferenceNode(argument) ? argument.typeName.getText() : undefined,
    )
    if (
      forwarded.length !== parameters.length ||
      forwarded.some((name, i) => name !== parameters[i])
    )
      continue
    const target = checker.getSymbolAtLocation(declaration.type.typeName)
    if (target) visit(target)
  }
}
for (const config of configs) {
  const entry = checker.getSymbolAtLocation(program.getSourceFile(config.mainEntryPointFilePath))
  for (const symbol of checker.getExportsOfModule(entry)) visit(symbol)
}

const unexported = new Set()
for (const message of forgotten) {
  // API Extractor suffixes a name it had to disambiguate, such as Funder_2.
  const name = /The symbol "([^"]+)"/.exec(message.text)[1].replace(/_\d+$/, '')
  // With declaration maps, API Extractor reports the source file; the program holds its declaration.
  const file =
    program.getSourceFile(message.sourceFilePath) ??
    program.getSourceFile(
      message.sourceFilePath.replace(/\/src\//, '/dist/').replace(/\.ts$/, '.d.ts'),
    )
  const symbol = checker
    .getSymbolsInScope(
      file,
      ts.SymbolFlags.Type | ts.SymbolFlags.Value | ts.SymbolFlags.Namespace | ts.SymbolFlags.Alias,
    )
    .find((candidate) => candidate.name === name)
  if (symbol && exported.has(resolveAlias(symbol))) continue
  unexported.add(`${message.sourceFilePath.replace(`${process.cwd()}/`, '')}: ${name}`)
}
for (const line of [...unexported].sort())
  console.error(`ae-forgotten-export: ${line} is not exported by any entry point`)
for (const line of [...undocumented].sort()) console.error(`ae-undocumented: ${line}`)
if (undocumented.size) {
  console.error('Document every public declaration and member with a TSDoc comment.')
  process.exit(1)
}
if (errors || unexported.size) {
  console.error('Export every type a public signature references from its module.')
  process.exit(1)
}
if (changed) {
  console.error('The public API changed. Review it, run `pnpm api:update`, and commit api/.')
  process.exit(1)
}
