/** Current Unix time in whole seconds. */
export function nowSeconds(): number {
  return Math.floor(Date.now() / 1_000)
}

/** Milliseconds remaining until a Unix-seconds deadline, never negative. */
export function untilDeadline(deadline: number): number {
  return Math.max(0, deadline * 1_000 - Date.now())
}

/** Resolves after a delay, or rejects with the signal's reason when it aborts first. */
export function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const abort = () => {
      clearTimeout(timer)
      // Stryker disable next-line OptionalChaining: abort only runs as a listener on signal, so signal is defined
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, milliseconds)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/**
 * Runs work with a linked abort signal and settles when the work finishes, the timeout elapses, or
 * the outer signal aborts, whichever comes first. Late work results are ignored.
 */
export async function withTimeout<value>(
  run: (signal: AbortSignal) => Promise<value>,
  options: Readonly<{
    milliseconds: number
    signal?: AbortSignal | undefined
    timeoutError(): Error
    /** Maps the outer abort reason to the rejection value. Defaults to the reason itself. */
    abortError?(reason: unknown): unknown
  }>,
): Promise<value> {
  const { signal } = options
  const abortError = options.abortError ?? ((reason: unknown) => reason)
  if (signal?.aborted) throw abortError(signal.reason)
  const controller = new AbortController()
  let rejectEarly!: (error: unknown) => void
  const early = new Promise<never>((_resolve, reject) => {
    rejectEarly = reject
  })
  // Reject before aborting so work that rejects on abort cannot win the race.
  // Stryker disable OptionalChaining: abort only runs as a listener on signal, so signal is defined
  const abort = () => {
    rejectEarly(abortError(signal?.reason))
    controller.abort(signal?.reason)
  }
  // Stryker restore OptionalChaining
  signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => {
    const error = options.timeoutError()
    rejectEarly(error)
    controller.abort(error)
  }, options.milliseconds)
  try {
    return await Promise.race([run(controller.signal), early])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}
