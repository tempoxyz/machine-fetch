// Writes package.json's version into src/version.ts, so errors can name it without importing JSON.
// `pnpm changeset:version` runs it after bumping the version.
import { readFileSync, writeFileSync } from 'node:fs'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const file = new URL('../src/version.ts', import.meta.url)
const source = readFileSync(file, 'utf8')
const next = source.replace(/export const version = '[^']*'/, `export const version = '${version}'`)
if (!next.includes(`'${version}'`)) throw new Error('src/version.ts has no version constant')
writeFileSync(file, next)
