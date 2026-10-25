/** Milliseconds remaining until a deadline in Unix milliseconds, never negative. */
export function untilDeadline(deadlineAt: number): number {
  return Math.max(0, deadlineAt - Date.now())
}

let never: AbortSignal | undefined

/**
 * Stands in for an omitted signal, so cancellation paths need no undefined checks. Created on first
 * use: workerd rejects `new AbortController()` in global scope, so importing must not create one.
 */
export function neverAborted(): AbortSignal {
  never ??= new AbortController().signal
  return never
}

/** Resolves after a delay, or rejects with the signal's reason when it aborts first. */
export function sleep(milliseconds: number, signal = neverAborted()): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, milliseconds)
    signal.addEventListener('abort', abort, { once: true })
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
  const signal = options.signal ?? neverAborted()
  const abortError = options.abortError ?? ((reason: unknown) => reason)
  if (signal.aborted) throw abortError(signal.reason)
  const controller = new AbortController()
  let rejectEarly!: (error: unknown) => void
  const early = new Promise<never>((_resolve, reject) => {
    rejectEarly = reject
  })
  // Reject before aborting so work that rejects on abort cannot win the race.
  const abort = () => {
    rejectEarly(abortError(signal.reason))
    controller.abort(signal.reason)
  }
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => {
    const error = options.timeoutError()
    rejectEarly(error)
    controller.abort(error)
  }, options.milliseconds)
  try {
    return await Promise.race([run(controller.signal), early])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}
