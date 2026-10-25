import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { CompilerState, Extractor, ExtractorConfig } from '@microsoft/api-extractor'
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
const subpaths = new Map()
const entries = Object.entries(exports).map(([subpath, { types }]) => {
  // api-documenter keys packages by name, so each entry point gets its own valid package name.
  const name =
    subpath === '.' ? 'machine-fetch' : `machine-fetch-${subpath.slice(2).replaceAll('/', '-')}`
  subpaths.set(name, subpath === '.' ? 'machine-fetch' : `machine-fetch/${subpath.slice(2)}`)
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
  return { subpath, name, apiJsonFilePath, config }
})
// Every entry point shares the compiler options, so one program serves them all.
const compilerState = CompilerState.create(entries[0].config, {
  additionalEntryPoints: entries.map(({ config }) => config.mainEntryPointFilePath),
})
for (const { subpath, name, apiJsonFilePath, config } of entries) {
  const invoked = Extractor.invoke(config, {
    localBuild: true,
    messageCallback: silence,
    compilerState,
  })
  if (!invoked.succeeded) {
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

const entryName = (pkg) => subpaths.get(pkg.name)

// Each entry point's source file, whose @packageDocumentation comment introduces its section.
const entrySources = new Map(
  Object.entries(exports).map(([subpath, { types }]) => [
    subpath === '.' ? 'machine-fetch' : `machine-fetch/${subpath.slice(2)}`,
    types.replace(/^\.\/dist\//, 'src/').replace(/\.d\.ts$/, '.ts'),
  ]),
)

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
      return `\`${node.linkText ?? target}\``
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

/** Summary, remarks, and examples, as Markdown paragraphs. */
function docs(item) {
  const comment = item.tsdocComment
  if (!comment) return []
  const blocks = [render(comment.summarySection), render(comment.remarksBlock?.content)]
  for (const block of comment.customBlocks)
    if (block.blockTag.tagName === '@example') blocks.push(render(block.content))
  return blocks.map((text) => text.trim()).filter(Boolean)
}

// Every type alias in the built output, by qualified name, so an alias can show the fields it
// stands for. API Extractor drops comments inside type literals, so read the declaration text.
// Top-level aliases are keyed by name; aliases inside a namespace, such as create.Options, by file
// too, because every module declares its own create namespace.
const declarations = new Map()
function visit(file, path, node, scope) {
  for (const statement of node.statements ?? []) {
    if (ts.isTypeAliasDeclaration(statement)) {
      const name = [...scope, statement.name.text].join('.')
      declarations.set(scope.length ? `${path}#${name}` : name, statement.getText(file))
    } else if (
      ts.isModuleDeclaration(statement) &&
      statement.body &&
      ts.isModuleBlock(statement.body)
    )
      visit(file, path, statement.body, [...scope, statement.name.text])
  }
}
for (const path of readdirSync(resolve('dist'), { recursive: true }))
  if (String(path).endsWith('.d.ts')) {
    const full = resolve('dist', String(path))
    const file = ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true)
    visit(file, `dist/${String(path)}`, file, [])
  }

/** The name a declaration had in source, before an entry point re-exported it. */
const sourceName = (item) =>
  /(?:class|type|interface|function)\s+(\w+)/.exec(item.excerpt?.text ?? '')?.[1] ??
  item.displayName

/** Matches a type alias that only renames another declaration, capturing that declaration. */
const ALIAS = /^(?:export )?type \w+(?:<.*?>)?\s*=\s*([A-Za-z_]\w*)(?:<[^;]*>)?;?$/s

// Internal declaration names, mapped to the public dotted names users import. An internal type
// that is public only through an attached alias, such as create.Options, maps to that alias.
const publicNames = new Map()
function collect(module) {
  for (const member of module.members)
    if ([ApiItemKind.Class, ApiItemKind.TypeAlias].includes(member.kind))
      publicNames.set(sourceName(member), `${module.displayName}.${member.displayName}`)
  for (const member of module.members)
    if (member.kind === ApiItemKind.Namespace)
      for (const type of member.members) {
        const text = declarations.get(
          `${member.fileUrlPath}#${member.displayName}.${type.displayName}`,
        )
        const target = ALIAS.exec(text ?? '')?.[1]
        if (target && declarations.has(target) && !publicNames.has(target))
          publicNames.set(target, `${module.displayName}.${member.displayName}.${type.displayName}`)
      }
}

/** Rewrites internal names in a signature to public dotted names; `own` is the item's own name. */
function publish(text, own) {
  const names = [...new Set([...publicNames.keys(), ...(own ? [own.source] : [])])].sort(
    (a, b) => b.length - a.length,
  )
  const pattern = new RegExp(`(?<![\\w.])(${names.join('|')})(?![\\w.])`, 'g')
  return text.replace(pattern, (name) =>
    own && name === own.source ? own.display : publicNames.get(name),
  )
}

/** Signature text for an item, expanding a type alias that only renames an internal declaration. */
function signature(item, scope) {
  const own = { source: sourceName(item), display: item.displayName }
  if (item.kind === ApiItemKind.TypeAlias) {
    let text = scope
      ? declarations.get(`${scope.file}#${scope.namespace}.${item.displayName}`)
      : declarations.get(own.source)
    const alias = ALIAS.exec(text ?? '')
    if (
      alias &&
      declarations.has(alias[1]) &&
      publicNames.get(alias[1])?.endsWith(`.${item.displayName}`)
    ) {
      text = declarations.get(alias[1])
      own.source = alias[1]
    }
    return text && publish(text.replace(/^export /, ''), own)
  }
  if (item.kind === ApiItemKind.Class) {
    const members = item.members
      .filter((m) => m.displayName !== 'name' && m.excerpt)
      .map((m) => `  ${m.excerpt.text.trim()}`)
    const head = item.excerpt.text.trim().replace(/^export (declare )?/, '')
    return publish([`${head} {`, ...members, '}'].join('\n'), own)
  }
  const text = item.excerpt?.text?.trim()
  if (!text) return undefined
  // A re-exported function keeps its declaration; a const alias is rendered as a const.
  return text.startsWith('export ')
    ? publish(text.replace(/^export (declare )?/, ''), own)
    : publish(`const ${text}`, own)
}

/** Replaces inline `{@link Target}` and `{@link Target | text}` tags with code spans, or plain names in code. */
const LINK = /\{@link\s+([^}|]+?)\s*(?:\|\s*([^}]+?)\s*)?\}/g
const inlineLinks = (text, code = false) =>
  text.replace(LINK, (_, target, label) => (code ? (label ?? target) : `\`${label ?? target}\``))

/** The summary of a source file's leading comment, without its block tags. */
function fileSummary(path) {
  try {
    const text = readFileSync(resolve(path), 'utf8')
    const block = /^\/\*\*([\s\S]*?)\*\//.exec(text)?.[1] ?? ''
    return inlineLinks(
      block
        .split('\n')
        .map((line) => line.replace(/^\s*\* ?/, ''))
        .filter((line) => !/^@(module|packageDocumentation)\b/.test(line))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim(),
    )
  } catch {
    return ''
  }
}

/** A module's summary, from the leading comment of its source file. */
const moduleSummary = (name) => fileSummary(`src/modules/${name}.ts`)

const ORDER = [ApiItemKind.Function, ApiItemKind.Variable, ApiItemKind.Class, ApiItemKind.TypeAlias]
const rank = (item) => (ORDER.indexOf(item.kind) + ORDER.length + 1) % (ORDER.length + 1)
const byName = (a, b) => a.displayName.localeCompare(b.displayName)

// Namespaces a signature may reference: the public modules, plus Mppx's own types.
const EXTERNAL_NAMESPACES = new Set(['Challenge', 'Mppx', 'Transport'])
const publicModules = new Set()

/** Fails when a signature names a namespace users cannot import, such as a private import alias. */
function assertPublic(text, name) {
  const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
  for (const [, qualifier] of code.matchAll(/(?<![\w.])([A-Z]\w*)\.(?=[A-Za-z])/g))
    if (!publicModules.has(qualifier) && !EXTERNAL_NAMESPACES.has(qualifier))
      throw new Error(`${name} references ${qualifier}, which is not a public module`)
}

function section(item, path, depth, lines, scope) {
  const prefix = item.kind === ApiItemKind.Class ? 'class ' : ''
  lines.push(`${'#'.repeat(depth)} \`${prefix}${[...path, item.displayName].join('.')}\``, '')
  // Prose keeps plain words; only code spans get public names.
  for (const text of docs(item))
    lines.push(
      text.replace(/`[^`\n]+`/g, (span) => publish(span)),
      '',
    )
  const raw = signature(item, scope)
  const text = raw && inlineLinks(raw, true)
  if (text) {
    assertPublic(text, [...path, item.displayName].join('.'))
    lines.push('```ts', text, '```', '')
  }
}

function moduleSections(module, lines) {
  const members = [...module.members].sort((a, b) => rank(a) - rank(b) || byName(a, b))
  const attached = new Map(
    members.filter((m) => m.kind === ApiItemKind.Namespace).map((m) => [m.displayName, m]),
  )
  for (const member of members) {
    if (member.kind === ApiItemKind.Namespace) continue
    section(member, [module.displayName], 4, lines)
    // Types attached to a function, such as create.Options, follow the function.
    const namespace = attached.get(member.displayName)
    for (const type of [...(namespace?.members ?? [])].sort(byName))
      section(type, [module.displayName, member.displayName], 4, lines, {
        file: namespace.fileUrlPath,
        namespace: member.displayName,
      })
  }
}

const packages = [...model.packages].sort((a, b) =>
  a.name === 'machine-fetch' ? -1 : b.name === 'machine-fetch' ? 1 : a.name.localeCompare(b.name),
)
for (const pkg of packages)
  for (const member of pkg.entryPoints[0].members)
    if (member.kind === ApiItemKind.Namespace) {
      publicModules.add(member.displayName)
      collect(member)
    } else publicNames.set(sourceName(member), member.displayName)

// GitHub heading anchors drop backticks, dots, and slashes, and keep hyphens.
const anchor = (text) =>
  text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s/g, '-')

const lines = [
  '# API reference',
  '',
  '<!-- Generated from TSDoc comments by API Extractor. Do not edit; run `pnpm docs:api`. -->',
  '',
  'Behavior is specified in [SPEC.md](../SPEC.md); guides are in [INTEGRATIONS.md](./INTEGRATIONS.md).',
  '',
  '| Entry point | Modules |',
  '| --- | --- |',
]
for (const pkg of packages) {
  const modules = pkg.entryPoints[0].members
    .filter((m) => m.kind === ApiItemKind.Namespace)
    .sort(byName)
    .map((m) => `[\`${m.displayName}\`](#${anchor(m.displayName)})`)
  lines.push(`| [\`${entryName(pkg)}\`](#${anchor(entryName(pkg))}) | ${modules.join(', ')} |`)
}
lines.push('')

for (const pkg of packages) {
  lines.push(`## \`${entryName(pkg)}\``, '')
  const intro = fileSummary(entrySources.get(entryName(pkg)))
  if (intro) lines.push(intro, '')
  for (const member of [...pkg.entryPoints[0].members].sort(byName)) {
    if (member.kind !== ApiItemKind.Namespace) {
      section(member, [], 3, lines)
      continue
    }
    lines.push(`### \`${member.displayName}\``, '')
    const summary = moduleSummary(member.displayName)
    if (summary) lines.push(summary, '')
    moduleSections(member, lines)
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
