import { PaymentPolicyError } from './errors.js'
import { immutableSnapshot } from './immutable.js'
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
  const selected = immutableSnapshot(initial)
  const policy = resolvePolicy(options.policy)
  const sources = sourceSnapshots(options.sources)
  for (const source of sources) {
    if (source.resolve) {
      const resolved = await source.resolve(selected)
      if (!resolved) continue
      assertSamePayment(selected, resolved)
      const requirement = immutableSnapshot(resolved)
      assertRequirement(requirement, policy)
      return Object.freeze({ kind: 'source', requirement, policy, source })
    }
    assertRequirement(selected, policy)
    return Object.freeze({ kind: 'source', requirement: selected, policy, source })
  }
  assertRequirement(selected, policy)
  return Object.freeze({ kind: 'direct', requirement: selected, policy })
}

function assertSamePayment(selected: PaymentRequirement, resolved: PaymentRequirement): void {
  const changed =
    selected.protocol !== resolved.protocol ||
    selected.method !== resolved.method ||
    selected.intent !== resolved.intent ||
    selected.network !== resolved.network ||
    !sameIdentifier(selected.asset, resolved.asset, selected.network) ||
    selected.amount !== resolved.amount ||
    !sameOptionalIdentifier(selected.recipient, resolved.recipient, selected.network) ||
    selected.resource !== resolved.resource ||
    (selected.currency !== undefined &&
      selected.currency.toUpperCase() !== resolved.currency?.toUpperCase()) ||
    (selected.decimals !== undefined && selected.decimals !== resolved.decimals)
  if (changed)
    throw new PaymentPolicyError('Payment source resolution changed the selected payment')
}

function sameOptionalIdentifier(
  left: string | undefined,
  right: string | undefined,
  network: string,
): boolean {
  return left === undefined || right === undefined
    ? left === right
    : sameIdentifier(left, right, network)
}

function sameIdentifier(left: string, right: string, network: string): boolean {
  return /^eip155:\d+$/.test(network) && isEvmAddress(left) && isEvmAddress(right)
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

function isEvmAddress(value: string): boolean {
  return /^0x[\da-f]{40}$/i.test(value)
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
  const sources = sourceSnapshots(options.sources)
  const onEvent = options.onEvent
  const emit = async (event: MachineFetchEvent) => {
    try {
      await onEvent?.(event)
    } catch {
      // Observers cannot alter payment control flow.
    }
  }

  return async (initial) => {
    let requirement = immutableSnapshot(initial)
    await emit(Object.freeze({ type: 'payment.challenge', requirement }))
    try {
      const plan = await createPaymentPlan(initial, { policy, sources })
      requirement = plan.requirement
      const prepared = await executePaymentPlan(plan)
      if (prepared?.funding)
        await emit(
          Object.freeze({
            type: 'funding.complete',
            requirement,
            receipt: immutableSnapshot(prepared.funding),
          }),
        )
      await emit(Object.freeze({ type: 'payment.ready', requirement }))
      return prepared
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error('Payment preparation failed')
      await emit(Object.freeze({ type: 'payment.failed', requirement, error }))
      throw error
    }
  }
}

function sourceSnapshots(sources: readonly PaymentSource[] = []): readonly PaymentSource[] {
  return Object.freeze(
    sources.map((source) => {
      const resolve = source.resolve?.bind(source)
      return Object.freeze({
        name: source.name,
        ...(resolve ? { resolve } : {}),
        prepare: source.prepare.bind(source),
      })
    }),
  )
}
