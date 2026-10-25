import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'

/**
 * Type-checks every ```ts snippet in the user-facing guides against the package source, so the docs
 * cannot drift from the API. Each snippet is its own module: it must import what it uses, and may
 * read the application-owned values declared in `scripts/docs/snippets.d.ts` (an account, a
 * configured client, a store). Mark a deliberately partial snippet, such as an options fragment,
 * ```ts skip-check`.
 */
const files = ['README.md', 'docs/INTEGRATIONS.md']
const root = process.cwd()
const folder = resolve('node_modules/.cache/doc-snippets')
rmSync(folder, { recursive: true, force: true })
mkdirSync(folder, { recursive: true })

const FENCE = /^```(ts|typescript)([^\n]*)\n([\s\S]*?)^```$/gm
/** Snippet module path to its Markdown file and the line its code starts on. */
const sources = new Map()
let count = 0
for (const file of files) {
  const text = readFileSync(file, 'utf8')
  for (const match of text.matchAll(FENCE)) {
    if (/\bskip-check\b/.test(match[2])) continue
    const line = text.slice(0, match.index).split('\n').length + 1
    const name = `${file.replace(/\W+/g, '-')}-${line}.ts`
    // `export {}` makes a snippet without imports a module, so its names stay local.
    writeFileSync(resolve(folder, name), `${match[3]}\nexport {}\n`)
    sources.set(name, { file, line })
    count++
  }
}

writeFileSync(
  resolve(folder, 'tsconfig.json'),
  JSON.stringify({
    extends: relative(folder, resolve('tsconfig.json')),
    compilerOptions: { noUnusedLocals: false, skipLibCheck: true },
    include: ['./*.ts', relative(folder, resolve('scripts/docs/snippets.d.ts'))],
  }),
)
const result = spawnSync(
  resolve('node_modules/.bin/tsc'),
  ['-p', resolve(folder, 'tsconfig.json'), '--pretty', 'false'],
  { encoding: 'utf8' },
)
const output = `${result.stdout}${result.stderr}`.trim()
if (result.status !== 0) {
  // Point each error at its Markdown line.
  for (const line of output.split('\n')) {
    const error = /^(?:.*[\\/])?([^\\/(]+\.ts)\((\d+),(\d+)\): (.*)$/.exec(line)
    const source = error && sources.get(error[1])
    console.error(
      source
        ? `${source.file}:${source.line + Number(error[2]) - 1}:${error[3]} ${error[4]}`
        : line,
    )
  }
  console.error('A documentation snippet does not type-check. Fix it, or mark it ts skip-check.')
  process.exit(1)
}
console.log(`checked ${count} snippets in ${files.join(', ')} (${relative(root, folder)})`)
