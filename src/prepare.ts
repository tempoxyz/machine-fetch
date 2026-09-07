import { assertRequirement, resolvePolicy } from './policy.js'
import type {
  BeforePayment,
  MachineFetchEvent,
  MachineFetchOptions,
  PaymentPlan,
  PaymentPreparation,
  PaymentRequirement,
  PaymentSource,
  ResolvedPaymentPolicy,
} from './types.js'

type PrepareOptions = Pick<MachineFetchOptions, 'onEvent' | 'policy' | 'sources'>

/** Resolves metadata, selects one source, and validates policy without moving funds. */
export async function createPaymentPlan(
  initial: PaymentRequirement,
  options: Readonly<{
    policy: ResolvedPaymentPolicy
    sources?: readonly PaymentSource[]
  }>,
): Promise<PaymentPlan> {
  let requirement = initial
  for (const source of options.sources ?? []) {
    if (source.resolve) {
      const resolved = await source.resolve(requirement)
      if (!resolved) continue
      requirement = resolved
    }
    assertRequirement(requirement, options.policy)
    return { kind: 'source', requirement, policy: options.policy, source }
  }
  assertRequirement(requirement, options.policy)
  return { kind: 'direct', requirement, policy: options.policy }
}

/** Executes a validated payment plan. Direct plans perform no funding work. */
export async function executePaymentPlan(
  plan: PaymentPlan,
): Promise<PaymentPreparation | undefined> {
  if (plan.kind === 'direct') return undefined
  return plan.source.prepare(plan.requirement, { policy: plan.policy })
}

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
    let requirement = initial
    await emit({ type: 'payment.challenge', requirement: initial })
    try {
      const plan = await createPaymentPlan(initial, { policy, sources })
      requirement = plan.requirement
      const prepared = await executePaymentPlan(plan)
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
