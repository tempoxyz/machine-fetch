import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { Extractor, ExtractorConfig } from '@microsoft/api-extractor'
import { ApiItemKind, ApiModel } from '@microsoft/api-extractor-model'

/**
 * Generates `docs/API.md` from the TSDoc comments in the built declarations: one section per
 * package entry point, one entry per export with its summary, remarks, and signature. `--check`
 * fails when the committed file is stale. Run `pnpm build` first.
 */
const check = process.argv.includes('--check')
const output = resolve('docs/API.md')
const modelFolder = resolve('node_modules/.cache/api-model')
const { exports } = JSON.parse(readFileSync('package.json', 'utf8'))

// API Extractor bundles TypeScript 5; the TypeScript 7 build has no compiler API to parse with.
const ts = createRequire(createRequire(import.meta.url).resolve('@microsoft/api-extractor'))(
  'typescript',
)

mkdirSync(modelFolder, { recursive: true })
const model = new ApiModel()
for (const [subpath, { types }] of Object.entries(exports)) {
  // api-documenter keys packages by name, so each entry point gets its own valid package name.
  const name =
    subpath === '.' ? 'machine-fetch' : `machine-fetch-${subpath.slice(2).replaceAll('/', '-')}`
  const apiJsonFilePath = resolve(modelFolder, `${name}.api.json`)
  const config = ExtractorConfig.prepare({
    configObject: {
      projectFolder: process.cwd(),
      mainEntryPointFilePath: resolve(types),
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
      apiReport: { enabled: false },
      docModel: { enabled: true, apiJsonFilePath },
      dtsRollup: { enabled: false },
      tsdocMetadata: { enabled: false },
      messages: { extractorMessageReporting: { default: { logLevel: 'none' } } },
    },
    packageJsonFullPath: resolve('package.json'),
  })
  if (!Extractor.invoke(config, { localBuild: true, messageCallback: silence }).succeeded) {
    throw new Error(`API Extractor failed for ${subpath}`)
  }
  const json = JSON.parse(readFileSync(apiJsonFilePath, 'utf8'))
  json.name = name
  writeFileSync(apiJsonFilePath, JSON.stringify(json))
  model.loadPackage(apiJsonFilePath)
}

function silence(message) {
  message.handled = true
}

const entryName = (pkg) =>
  pkg.name === 'machine-fetch'
    ? 'machine-fetch'
    : `machine-fetch/${pkg.name.slice('machine-fetch-'.length).replace('-', '/')}`

/** Renders TSDoc nodes to inline Markdown. */
function render(node) {
  if (!node) return ''
  switch (node.kind) {
    case 'PlainText':
      return node.text
    case 'CodeSpan':
      return `\`${node.code}\``
    case 'SoftBreak':
      return ' '
    case 'LinkTag': {
      if (node.urlDestination)
        return `[${node.linkText ?? node.urlDestination}](${node.urlDestination})`
      const target = node.codeDestination?.memberReferences.at(-1)?.memberIdentifier?.identifier
      const text = node.linkText ?? target
      return target ? `[\`${text}\`](#${target.toLowerCase()})` : `\`${text}\``
    }
    case 'Paragraph':
      return `${node.nodes.map(render).join('').trim()}\n\n`
    case 'FencedCode':
      return `\`\`\`${node.language}\n${node.code.trimEnd()}\n\`\`\`\n\n`
    case 'EscapedText':
      return node.decodedText
    case 'HtmlStartTag':
    case 'HtmlEndTag':
      return node.emitAsHtml()
    default:
      return node.getChildNodes?.().map(render).join('') ?? ''
  }
}

// API Extractor drops comments inside type literals, so type aliases are read from the declarations.
const sources = new Map()
function declarationText(item) {
  if (item.kind !== ApiItemKind.TypeAlias || !item.fileUrlPath) return undefined
  const path = resolve(item.fileUrlPath)
  if (!sources.has(path)) {
    sources.set(
      path,
      ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true),
    )
  }
  const file = sources.get(path)
  const node = file.statements.find(
    (statement) => ts.isTypeAliasDeclaration(statement) && statement.name.text === item.displayName,
  )
  return node?.getText(file)
}

const KINDS = new Set([
  ApiItemKind.Class,
  ApiItemKind.Enum,
  ApiItemKind.Function,
  ApiItemKind.Interface,
  ApiItemKind.TypeAlias,
  ApiItemKind.Variable,
])

function title(item) {
  if (item.kind === ApiItemKind.Function) {
    const params = item.parameters.map((p) => `${p.name}${p.isOptional ? '?' : ''}`).join(', ')
    return `\`${item.displayName}(${params})\``
  }
  if (item.kind === ApiItemKind.Class) return `\`class ${item.displayName}\``
  return `\`${item.displayName}\``
}

const exportsOf = (pkg) =>
  pkg.entryPoints[0].members
    .filter((m) => KINDS.has(m.kind))
    // Functions first: they are what people call. Types follow.
    .sort((a, b) => {
      const fa = a.kind === ApiItemKind.Function
      const fb = b.kind === ApiItemKind.Function
      return fa === fb ? a.displayName.localeCompare(b.displayName) : fa ? -1 : 1
    })

const packages = [...model.packages].sort((a, b) =>
  a.name === 'machine-fetch' ? -1 : b.name === 'machine-fetch' ? 1 : a.name.localeCompare(b.name),
)

const lines = [
  '# API reference',
  '',
  '<!-- Generated from TSDoc comments by API Extractor. Do not edit; run `pnpm docs:api`. -->',
  '',
  'Behavior is specified in [SPEC.md](../SPEC.md); guides are in [INTEGRATIONS.md](./INTEGRATIONS.md).',
  '',
  '| Entry point | Exports |',
  '| --- | --- |',
]
for (const pkg of packages) {
  // GitHub heading anchors keep hyphens and drop slashes and backticks.
  lines.push(
    `| [\`${entryName(pkg)}\`](#${entryName(pkg).replaceAll('/', '')}) | ${exportsOf(pkg).length} |`,
  )
}
lines.push('')

for (const pkg of packages) {
  lines.push(`## \`${entryName(pkg)}\``, '')
  for (const item of exportsOf(pkg)) {
    lines.push(`### ${title(item)}`, '')
    const summary = render(item.tsdocComment?.summarySection).trim()
    if (summary) lines.push(summary, '')
    const remarks = render(item.tsdocComment?.remarksBlock?.content).trim()
    if (remarks) lines.push(remarks, '')
    const signature = declarationText(item) ?? item.excerpt?.text?.trim()
    if (signature) lines.push('```ts', signature, '```', '')
    if (item.kind === ApiItemKind.Function && item.parameters.some((p) => p.tsdocParamBlock)) {
      lines.push('| Parameter | Description |', '| --- | --- |')
      for (const p of item.parameters) {
        const description = render(p.tsdocParamBlock?.content).trim().replaceAll('\n', ' ')
        lines.push(`| \`${p.name}\` | ${description} |`)
      }
      lines.push('')
    }
  }
}

const markdown = `${lines.join('\n').trimEnd()}\n`
if (check) {
  if (readFileSync(output, 'utf8') !== markdown) {
    console.error('docs/API.md is stale. Run `pnpm docs:api` and commit it.')
    process.exit(1)
  }
} else {
  writeFileSync(output, markdown)
  console.log('wrote docs/API.md')
}
