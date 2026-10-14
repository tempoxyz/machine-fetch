import type { MachineFetch, MachineFetchOptions } from '../interfaces/payment.js'
import { MachineFetchError } from './errors.js'
import { createBeforePayment } from './prepare.js'
import { neverAborted } from './time.js'

/** Creates a Fetch-compatible client that prepares funds before payment signing. */
export function machineFetch<context = never>(options: MachineFetchOptions<context>): MachineFetch {
  const bound = options.client.bind({ beforePayment: createBeforePayment(options) })
  let disposed = false
  const attempt =
    (attemptId: string): typeof globalThis.fetch =>
    async (input, init) => {
      if (disposed)
        throw new MachineFetchError('machine-fetch wrapper was disposed', { code: 'DISPOSED' })
      return bound.fetch(
        input,
        init,
        Object.freeze({ attemptId, signal: requestSignal(input, init) }),
      )
    }

  const fetcher = ((input: RequestInfo | URL, init?: RequestInit) =>
    attempt(crypto.randomUUID())(input, init)) as MachineFetch
  Object.defineProperties(fetcher, {
    withAttempt: {
      value: (attemptId: string) => {
        if (typeof attemptId !== 'string' || !attemptId.trim())
          throw new MachineFetchError('Attempt ID must be a non-empty string', {
            code: 'INVALID_CONFIGURATION',
          })
        return attempt(attemptId)
      },
      enumerable: true,
    },
    raw: { value: bound.raw, enumerable: true },
    dispose: {
      value: () => {
        disposed = true
        bound.dispose?.()
      },
      enumerable: true,
    },
  })
  return Object.freeze(fetcher)
}

/** The abort signal governing a Fetch call; an explicit `init.signal: null` opts out. */
export function requestSignal(input: RequestInfo | URL, init?: RequestInit): AbortSignal {
  if (init?.signal === null) return neverAborted
  return init?.signal ?? (input instanceof Request ? input.signal : neverAborted)
}
