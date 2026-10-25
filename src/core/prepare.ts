import type {
  Funder,
  FunderResolution,
  PaymentPlan,
  PaymentPreparation,
  TrustedField,
} from '../interfaces/funder.js'
import type {
  BeforePayment,
  MachineFetchOptions,
  PaymentContext,
  PaymentObservers,
  PaymentRequirement,
} from '../interfaces/payment.js'
import type { PaymentPolicy, ResolvedPaymentPolicy } from '../interfaces/policy.js'
import { InvalidConfigurationError, InvalidPaymentError, LimitExceededError } from './errors.js'
import { immutableSnapshot } from './immutable.js'
import {
  assertDeadlineSeconds,
  assertRequirement,
  resolvePolicy,
  withDefaultDeadline,
} from './policy.js'
import { neverAborted } from './time.js'
import { assertOperationId, assertPayer, canonicalIdentifier, isRecord } from './validate.js'

type PrepareOptions<context> = Pick<MachineFetchOptions<context>, 'allowRepay' | 'funders'> &
  PaymentPolicy &
  PaymentObservers

/** Plans issued by this module; only these may be funded. */
const plans = new WeakSet<object>()

/** Operation IDs one wrapper remembers as paid; the oldest is forgotten beyond this bound. */
const maxPaidOperations = 10_000

/**
 * Releases, by the payment context that prepared it, an operation ID whose preparation succeeded
 * but whose credential was never produced. Keyed by context identity, so only the request that
 * reserved an ID can release it.
 */
const unsigned = new WeakMap<PaymentContext, () => void>()

/**
 * Lets an operation ID pay again after its preparation succeeded but credential creation failed or
 * was cancelled. Adapters call it only when no credential was produced; a later preparation under
 * the same ID, or one already released or evicted, is unaffected.
 */
export function releaseUnsigned(context: PaymentContext): void {
  const release = unsigned.get(context)
  unsigned.delete(context)
  release?.()
}

const untrusted: ReadonlySet<TrustedField> = new Set()
const trustedFields: readonly TrustedField[] = ['currency', 'decimals']

/** Resolves metadata, selects one funder, and validates policy without moving funds. */
export async function planPayment<context = never>(
  initial: PaymentRequirement,
  options: Readonly<{ funders?: readonly Funder<context>[] | undefined }> & PaymentPolicy = {},
): Promise<PaymentPlan<context>> {
  return planSnapshot(
    immutableSnapshot(initial),
    resolvePolicy(options),
    funderSnapshots(options.funders),
  )
}

/** Plans an already-snapshotted requirement with validated configuration. */
async function planSnapshot<context>(
  selected: PaymentRequirement,
  policy: ResolvedPaymentPolicy,
  funders: readonly Funder<context>[],
): Promise<PaymentPlan<context>> {
  // Policy bounds one charge. A session or subscription amount is per unit or per period, so its
  // total cannot be bounded before signing.
  if (selected.intent !== 'charge')
    throw new InvalidPaymentError('Only charge payments can be checked against policy')
  // The client's own funding runs whichever funder matches, so no funder can enforce a ceiling on it.
  if (policy.maxFundingSpend && selected.unboundedFunding === true)
    throw new LimitExceededError("maxFundingSpend cannot bound the payment client's own funding")
  for (const funder of funders) {
    const result = funder.resolve ? await funder.resolve(selected) : selected
    if (!result) continue
    const { requirement: resolved, trusted } = resolution(result)
    if (resolved !== selected) assertSamePayment(selected, resolved)
    const requirement = resolved === selected ? selected : immutableSnapshot(resolved)
    assertRequirement(requirement, policy, trusted)
    return issue({ requirement, policy, funder })
  }
  assertRequirement(selected, policy, untrusted)
  return issue({ requirement: selected, policy })
}

/** A funder's resolution; a bare requirement vouches for no field. */
function resolution(result: PaymentRequirement | FunderResolution): Readonly<{
  requirement: PaymentRequirement
  trusted: ReadonlySet<TrustedField>
}> {
  if (!('requirement' in result)) return { requirement: result, trusted: untrusted }
  const { requirement, trusted } = result
  if (
    !isRecord(requirement) ||
    !Array.isArray(trusted) ||
    !trusted.every((field) => trustedFields.includes(field))
  )
    throw new InvalidConfigurationError('Invalid funder resolution')
  return { requirement, trusted: new Set(trusted) }
}

function issue<context>(plan: PaymentPlan<context>): PaymentPlan<context> {
  const frozen = Object.freeze(plan)
  plans.add(frozen)
  return frozen
}

function assertSamePayment(selected: PaymentRequirement, resolved: PaymentRequirement): void {
  const identifier = (value: string | undefined) => canonicalIdentifier(selected.network, value)
  const changed =
    selected.protocol !== resolved.protocol ||
    selected.method !== resolved.method ||
    selected.intent !== resolved.intent ||
    selected.network !== resolved.network ||
    identifier(selected.asset) !== identifier(resolved.asset) ||
    selected.amount !== resolved.amount ||
    identifier(selected.recipient) !== identifier(resolved.recipient) ||
    selected.resource !== resolved.resource ||
    (selected.unboundedFunding === true) !== (resolved.unboundedFunding === true) ||
    (selected.currency !== undefined && resolved.currency === undefined) ||
    (selected.decimals !== undefined && resolved.decimals === undefined)
  if (changed) throw new InvalidConfigurationError('Funder resolution changed the selected payment')
  // A value the payment did not specify may be filled in. One the server sent that disagrees with
  // the funder's configuration makes the challenge unpayable, not the configuration invalid.
  if (
    !sameOptional(
      selected.currency,
      resolved.currency,
      (left, right) => left.toUpperCase() === right.toUpperCase(),
    ) ||
    !sameOptional(selected.decimals, resolved.decimals, (left, right) => left === right)
  )
    throw new InvalidPaymentError('Payment currency or decimals conflict with funder configuration')
}

/** Whether two values agree; either side may be unset. */
function sameOptional<value>(
  selected: value | undefined,
  resolved: value | undefined,
  same: (left: value, right: value) => boolean,
): boolean {
  return selected === undefined || resolved === undefined || same(selected, resolved)
}

/**
 * Runs the plan's funder, if any. Only plans returned by {@link planPayment} are accepted, so a
 * modified copy cannot bypass the policy it was validated against.
 */
export async function fundPayment<context = never>(
  paymentPlan: PaymentPlan<context>,
  context: Partial<PaymentContext> = {},
): Promise<PaymentPreparation<context> | undefined> {
  if (!plans.has(paymentPlan))
    throw new InvalidConfigurationError('Payment plans must come from planPayment')
  const operationId = context.operationId ?? crypto.randomUUID()
  assertOperationId(operationId)
  if (context.payer !== undefined) assertPayer(context.payer)
  return fund(paymentPlan, {
    operationId,
    signal: context.signal ?? neverAborted,
    // Stryker disable next-line ConditionalExpression: fund drops an explicit undefined payer exactly like an omitted one
    ...(context.payer === undefined ? {} : { payer: context.payer }),
  })
}

async function fund<context>(
  { funder, requirement, policy }: PaymentPlan<context>,
  { operationId, signal, payer }: PaymentContext,
): Promise<PaymentPreparation<context> | undefined> {
  signal.throwIfAborted()
  if (!funder) return undefined
  if (policy.maxFundingSpend && !funder.enforcesFundingSpend)
    throw new InvalidConfigurationError('Funder does not enforce maxFundingSpend')
  const prepared = await funder.prepare(
    requirement,
    Object.freeze({
      operationId,
      policy: withDefaultDeadline(policy, funder.defaultDeadlineSeconds),
      signal,
      ...(payer === undefined ? {} : { payer }),
    }),
  )
  signal.throwIfAborted()
  return prepared
}

/** Builds the shared fail-closed policy and funding pipeline. */
export function createBeforePayment<context>(
  options: PrepareOptions<context>,
): BeforePayment<context> {
  const policy = resolvePolicy(options)
  const funders = funderSnapshots(options.funders)
  const { allowRepay = false } = options
  if (typeof allowRepay !== 'boolean')
    throw new InvalidConfigurationError('allowRepay must be a boolean')
  // In memory and per wrapper: operation IDs whose payment passed preparation, in insertion order,
  // each with the token of the preparation that committed it. Protocol clients retry a 402 by
  // signing again; without allowRepay one ID signs at most once.
  const paid = new Map<string, symbol>()
  // IDs whose preparation is in flight. Kept apart from `paid` so that only a successful
  // preparation evicts an older paid ID: a reservation that later fails forgets nothing.
  const pending = new Set<string>()
  // Captured once, like policy and funders: mutating the options later changes nothing.
  const { onFundingComplete, onPaymentFailed, onPaymentReady, onPaymentRequired } = options
  // Observers run beside the payment, never in front of it, and cannot alter its control flow.
  const notify = <event>(observer: ((event: event) => unknown) | undefined, event: event) => {
    // Stryker disable next-line ConditionalExpression: then(undefined) passes the event through unobserved; the guard only skips allocating promises
    if (observer)
      void Promise.resolve(Object.freeze(event))
        .then(observer)
        .catch(() => undefined)
  }

  /** Records a prepared ID as paid; only now may the oldest paid ID be forgotten. */
  const commit = (operationId: string, context: PaymentContext) => {
    const token = Symbol(operationId)
    pending.delete(operationId)
    paid.set(operationId, token)
    if (paid.size > maxPaidOperations) paid.delete(paid.keys().next().value as string)
    unsigned.set(context, () => {
      if (paid.get(operationId) === token) paid.delete(operationId)
    })
  }

  return async (initial, context) => {
    const { operationId, signal } = context
    let requirement = immutableSnapshot(initial)
    notify(onPaymentRequired, { operationId, requirement })
    let reserved = false
    try {
      signal.throwIfAborted()
      if (!allowRepay) {
        if (paid.has(operationId) || pending.has(operationId))
          throw new LimitExceededError(
            'Operation already prepared a payment; set allowRepay to pay again',
          )
        // Reserved before any await, so concurrent payments under one ID cannot both pass.
        pending.add(operationId)
        reserved = true
      }
      const paymentPlan = await planSnapshot(requirement, policy, funders)
      requirement = paymentPlan.requirement
      const prepared = await fund(paymentPlan, context)
      if (prepared?.funding && paymentPlan.funder)
        notify(onFundingComplete, {
          operationId,
          funder: paymentPlan.funder.name,
          requirement,
          receipt: immutableSnapshot(prepared.funding),
        })
      notify(onPaymentReady, { operationId, requirement })
      signal.throwIfAborted()
      if (reserved) commit(operationId, context)
      return prepared
    } catch (cause) {
      // Nothing was signed, so the operation may pay later.
      if (reserved) pending.delete(operationId)
      const error = cause instanceof Error ? cause : new Error('Payment preparation failed')
      notify(onPaymentFailed, { operationId, requirement, error })
      throw error
    }
  }
}

function funderSnapshots<context>(
  funders: readonly Funder<context>[] = [],
): readonly Funder<context>[] {
  return Object.freeze(
    funders.map((funder) => {
      const resolve = funder.resolve?.bind(funder)
      const { defaultDeadlineSeconds } = funder
      if (defaultDeadlineSeconds !== undefined)
        assertDeadlineSeconds(defaultDeadlineSeconds, 'defaultDeadlineSeconds')
      return Object.freeze({
        name: funder.name,
        enforcesFundingSpend: funder.enforcesFundingSpend === true,
        ...(defaultDeadlineSeconds === undefined ? {} : { defaultDeadlineSeconds }),
        ...(resolve ? { resolve } : {}),
        prepare: funder.prepare.bind(funder),
      })
    }),
  )
}
