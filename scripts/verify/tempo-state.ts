import { closeSync, openSync, unlinkSync } from 'node:fs'

/** Holds the exclusive run lock through initialization and execution. */
export async function withRunLock<T>(path: string, run: () => Promise<T>): Promise<T> {
  const lock = openSync(path, 'wx', 0o600)
  try {
    return await run()
  } finally {
    try {
      closeSync(lock)
    } finally {
      unlinkSync(path)
    }
  }
}

/** Persists the retry guard before collecting optional RPC evidence. */
export async function saveFailure(
  failure: Record<string, unknown>,
  save: () => void,
  snapshot: () => Promise<unknown>,
) {
  save()
  let after: unknown
  try {
    after = await snapshot()
  } catch {
    return
  }
  failure.after = after
  save()
}
