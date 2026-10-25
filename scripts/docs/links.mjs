import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

/**
 * Checks every link in the repository's Markdown that points inside it: relative paths, `#anchors`,
 * and `https://github.com/tempoxyz/machine-fetch/(blob|tree)/main/…` links, which must name a file
 * that exists and a heading that exists in it. External links are not fetched.
 */
const REPOSITORY = 'https://github.com/tempoxyz/machine-fetch/'
const IGNORED = new Set(['.git', 'node_modules', 'dist', 'coverage', '.changeset', 'api'])

/** Markdown files to check, skipping generated and vendored folders and the changelog. */
function markdownFiles(folder = '.') {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) return IGNORED.has(entry.name) ? [] : markdownFiles(path)
    return entry.name.endsWith('.md') && entry.name !== 'CHANGELOG.md' ? [path] : []
  })
}

/** Text outside fenced code blocks and inline code spans, so code is never read as a link. */
const prose = (text) =>
  text.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, '').replace(/`[^`\n]*`/g, '')

/** GitHub's anchor for a heading: lowercase, punctuation dropped, spaces as hyphens. */
const slug = (heading) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-')

const anchorCache = new Map()
/** Every anchor a Markdown file defines: its headings, numbered like GitHub's, and HTML ids. */
function anchors(file) {
  if (anchorCache.has(file)) return anchorCache.get(file)
  const text = readFileSync(file, 'utf8').replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, '')
  const found = new Set()
  const seen = new Map()
  for (const [, heading] of text.matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)) {
    const base = slug(heading.replaceAll('`', ''))
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    found.add(count ? `${base}-${count}` : base)
  }
  for (const [, id] of text.matchAll(/<[^>]+\b(?:id|name)="([^"]+)"/g)) found.add(id)
  anchorCache.set(file, found)
  return found
}

const LINK = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|\b(?:href|src|srcset)="([^"]+)"/g
const errors = []
for (const file of markdownFiles()) {
  const text = prose(readFileSync(file, 'utf8'))
  for (const match of text.matchAll(LINK)) {
    let target = match[1] ?? match[2]
    if (target.startsWith(REPOSITORY)) {
      const path = /^(?:blob|tree)\/main\/(.*)$/.exec(target.slice(REPOSITORY.length))?.[1]
      if (path === undefined) continue
      target = `/${path}`
    } else if (/^[a-z][a-z\d+.-]*:/i.test(target)) continue
    const [path, anchor] = target.split('#')
    const resolved = path
      ? path.startsWith('/')
        ? resolve(path.slice(1))
        : resolve(dirname(file), path)
      : resolve(file)
    const where = `${file}: ${match[1] ?? match[2]}`
    if (!existsSync(resolved)) {
      errors.push(`${where} (no ${relative('.', resolved) || '.'})`)
      continue
    }
    if (anchor === undefined || anchor === '') continue
    if (statSync(resolved).isDirectory() || !resolved.endsWith('.md')) {
      // Line anchors (#L42) point into source files; only Markdown headings are checked.
      if (!/^L\d+(-L\d+)?$/.test(anchor)) errors.push(`${where} (anchor in a non-Markdown file)`)
      continue
    }
    if (!anchors(resolved).has(decodeURIComponent(anchor)))
      errors.push(`${where} (no heading #${anchor} in ${relative('.', resolved)})`)
  }
}
for (const error of errors) console.error(`broken link: ${error}`)
if (errors.length) process.exit(1)
console.log('links ok')
