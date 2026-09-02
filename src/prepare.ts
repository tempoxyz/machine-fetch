import { assertRequirement, resolvePolicy } from './policy.js'
import type {
  BeforePayment,
  MachineFetchEvent,
  MachineFetchOptions,
  PaymentRequirement,
  PaymentSource,
} from './types.js'

type PrepareOptions = Pick<MachineFetchOptions, 'onEvent' | 'policy' | 'sources'>

/** Builds the shared fail-closed policy and funding pipeline. */
export function createBeforePayment(options: PrepareOptions): BeforePayment {
  const policy = resolvePolicy(options.policy)
  const sources = options.sources ?? []
  const emit = async (event: MachineFetchEvent) => {
    try {
      await options.onEvent?.(event)
    } catch {
      // Observers cannot alter payment control flow.
    }
  }

  return async (initial) => {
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
  }
}
