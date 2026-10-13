import type { Funder, PaymentPlan, PaymentPreparation } from '../interfaces/funder.js'
import type {
  BeforePayment,
  MachineFetchEvent,
  MachineFetchOptions,
  PaymentRequirement,
} from '../interfaces/payment.js'
import type { PaymentPolicy, ResolvedPaymentPolicy } from '../interfaces/policy.js'
import { PaymentPolicyError } from './errors.js'
import { immutableSnapshot } from './immutable.js'
import { assertRequirement, resolvePolicy } from './policy.js'
import { isEvmAddress } from './validate.js'

type PrepareOptions = Pick<MachineFetchOptions, 'funders' | 'onEvent' | 'policy'>

/** Resolves metadata, selects one funder, and validates policy without moving funds. */
export async function planPayment(
  initial: PaymentRequirement,
  options: Readonly<{
    /** Partial policy; omitted fields receive the standard funding defaults. */
    policy?: PaymentPolicy
    funders?: readonly Funder[]
  }> = {},
): Promise<PaymentPlan> {
  return planSnapshot(
    immutableSnapshot(initial),
    resolvePolicy(options.policy),
    funderSnapshots(options.funders),
  )
}

/** Plans an already-snapshotted requirement with validated configuration. */
async function planSnapshot(
  selected: PaymentRequirement,
  policy: ResolvedPaymentPolicy,
  funders: readonly Funder[],
): Promise<PaymentPlan> {
  for (const funder of funders) {
    const resolved = funder.resolve ? await funder.resolve(selected) : selected
    if (!resolved) continue
    if (resolved !== selected) assertSamePayment(selected, resolved)
    const requirement = resolved === selected ? selected : immutableSnapshot(resolved)
    assertRequirement(requirement, policy)
    return Object.freeze({ requirement, policy, funder })
  }
  assertRequirement(selected, policy)
  return Object.freeze({ requirement: selected, policy })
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
  if (changed) throw new PaymentPolicyError('Funder resolution changed the selected payment')
}

function sameOptionalIdentifier(
  left: string | undefined,
  right: string | undefined,
  network: string,
): boolean {
  // Stryker disable next-line ConditionalExpression,LogicalOperator: isEvmAddress rejects undefined, so sameIdentifier already compares it strictly; this guard only narrows types
  return left === undefined || right === undefined
    ? left === right
    : sameIdentifier(left, right, network)
}

function sameIdentifier(left: string, right: string, network: string): boolean {
  return /^eip155:\d+$/.test(network) && isEvmAddress(left) && isEvmAddress(right)
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

/** Runs the plan's funder, if any. A plan without a funder performs no funding work. */
export async function fundPayment(
  paymentPlan: PaymentPlan,
  context: Readonly<{ signal?: AbortSignal | undefined }> = {},
): Promise<PaymentPreparation | undefined> {
  const signal = context.signal ?? new AbortController().signal
  signal.throwIfAborted()
  const { funder, requirement, policy } = paymentPlan
  if (!funder) return undefined
  if (policy.maxFundingSpend && !funder.enforcesFundingSpend)
    throw new PaymentPolicyError('Funder does not enforce maxFundingSpend')
  const prepared = await funder.prepare(requirement, { policy, signal })
  signal.throwIfAborted()
  return prepared
}

/** Builds the shared fail-closed policy and funding pipeline. */
export function createBeforePayment(options: PrepareOptions): BeforePayment {
  const policy = resolvePolicy(options.policy)
  const funders = funderSnapshots(options.funders)
  const onEvent = options.onEvent
  // Observers run beside the payment, never in front of it, and cannot alter its control flow.
  const emit = (event: MachineFetchEvent) => {
    // Stryker disable next-line ConditionalExpression: then(undefined) passes the event through unobserved; the guard only skips allocating promises
    if (onEvent)
      void Promise.resolve(event)
        .then(onEvent)
        .catch(() => undefined)
  }

  return async (initial, context = {}) => {
    let requirement = immutableSnapshot(initial)
    emit(Object.freeze({ type: 'payment.challenge', requirement }))
    try {
      context.signal?.throwIfAborted()
      const paymentPlan = await planSnapshot(requirement, policy, funders)
      requirement = paymentPlan.requirement
      const prepared = await fundPayment(paymentPlan, context)
      if (prepared?.funding && paymentPlan.funder)
        emit(
          Object.freeze({
            type: 'funding.complete',
            funder: paymentPlan.funder.name,
            requirement,
            receipt: immutableSnapshot(prepared.funding),
          }),
        )
      emit(Object.freeze({ type: 'payment.ready', requirement }))
      context.signal?.throwIfAborted()
      return prepared
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error('Payment preparation failed')
      emit(Object.freeze({ type: 'payment.failed', requirement, error }))
      throw error
    }
  }
}

function funderSnapshots(funders: readonly Funder[] = []): readonly Funder[] {
  return Object.freeze(
    funders.map((funder) => {
      const resolve = funder.resolve?.bind(funder)
      return Object.freeze({
        name: funder.name,
        enforcesFundingSpend: funder.enforcesFundingSpend === true,
        ...(resolve ? { resolve } : {}),
        prepare: funder.prepare.bind(funder),
      })
    }),
  )
}
