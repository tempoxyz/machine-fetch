import { readFileSync, renameSync, writeFileSync } from 'node:fs'

/** Serializes persisted evidence, preserving bigint values. */
export const stringify = (value: unknown) =>
  `${JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? { bigint: item.toString() } : item), 2)}\n`
/** Reads evidence written with the verification bigint encoding. */
export const read = <T>(path: string): T =>
  JSON.parse(readFileSync(path, 'utf8'), (_key, item) =>
    item &&
    typeof item === 'object' &&
    Object.keys(item).length === 1 &&
    typeof item.bigint === 'string'
      ? BigInt(item.bigint)
      : item,
  )
/** Atomically replaces a private evidence file. */
export function save(path: string, data: unknown) {
  writeFileSync(`${path}.tmp`, stringify(data), { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
}
