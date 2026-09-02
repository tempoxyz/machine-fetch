import { assertOrigin, assertRequirement, resolvePolicy } from './policy.js'
import type {
  MachineFetch,
  MachineFetchEvent,
  MachineFetchOptions,
  MachineFetchRequestInit,
  PaymentRequirement,
  PaymentSource,
} from './types.js'

export * from './errors.js'
export type * from './types.js'

/** Creates a Fetch-compatible client that prepares funds before payment signing. */
export function machineFetch(options: MachineFetchOptions): MachineFetch {
  const policy = resolvePolicy(options.policy)
  const sources = options.sources ?? []
  const emit = async (event: MachineFetchEvent) => {
    try {
      await options.onEvent?.(event)
    } catch {
      // Observers cannot alter payment control flow.
    }
  }
  const bound = options.payment.bind({
    async beforePayment(initial) {
      let requirement: PaymentRequirement = initial
      await emit({ type: 'payment.challenge', requirement })
      try {
        let selected: PaymentSource | undefined
        for (const source of sources) {
          if (source.resolve) {
            const resolved = await source.resolve(requirement)
            if (!resolved) continue
            requirement = resolved
          }
          selected = source
          break
        }
        assertRequirement(requirement, policy)
        const preparation = selected?.prepare(requirement, { policy })
        const prepared = preparation ? await preparation : undefined
        if (prepared?.funding)
          await emit({ type: 'funding.complete', requirement, receipt: prepared.funding })
        await emit({ type: 'payment.ready', requirement })
        return prepared
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error('Payment preparation failed')
        await emit({ type: 'payment.failed', requirement, error })
        throw error
      }
    },
  })

  const fetcher = (async (input: RequestInfo | URL, init?: MachineFetchRequestInit) => {
    const { payment = true, ...requestInit } = init ?? {}
    if (!payment) return bound.raw(input, requestInit)
    assertOrigin(input, policy)
    return bound.fetch(input, requestInit)
  }) as MachineFetch
  Object.defineProperties(fetcher, {
    raw: { value: bound.raw, enumerable: true },
    dispose: { value: () => bound.dispose?.(), enumerable: true },
  })
  return fetcher
}
