import type {
  Funder,
  FunderResolution,
  FundingQuote,
  PaymentPlan,
  PaymentPreparation,
  PaymentQuote,
  TrustedField,
} from '../interfaces/funder.js'
import type {
  BeforePayment,
  MachineFetchCreateOptions,
  PaymentAuthorization,
  PaymentContext,
  PaymentFailed,
  PaymentObservers,
  PaymentRequirement,
} from '../interfaces/payment.js'
import type { AssetAmount, PaymentPolicy, ResolvedPaymentPolicy } from '../interfaces/policy.js'
import { InvalidConfigurationError, InvalidPaymentError, LimitExceededError } from './errors.js'
import { immutableSnapshot } from './immutable.js'
import {
  assertDeadlineMs,
  assertRenamed,
  assertRequirement,
  resolvePolicy,
  withDefaultDeadline,
} from './policy.js'
import { readReceipt } from './receipt.js'
import { neverAborted } from './time.js'
import { type TokenMetadata, tokenMetadata } from './tokens.js'
import {
  assertOperationId,
  assertPayer,
  assetKey,
  canonicalIdentifier,
  isAssetAmount,
  isRecord,
} from './validate.js'

type PrepareOptions<context> = Pick<
  MachineFetchCreateOptions<context>,
  'allowRepay' | 'authorize' | 'funders' | 'tokens'
> &
  PaymentPolicy &
  PaymentObservers

/** Plans issued by this module; only these may be funded. */
const plans = new WeakSet<object>()

/** Operation IDs one wrapper remembers as paid; the oldest is forgotten beyond this bound. */
const maxPaidOperations = 10_000

const untrusted: ReadonlySet<TrustedField> = new Set()
const trustedFields: readonly TrustedField[] = ['currency', 'decimals']

/** Resolves metadata, selects one funder, and validates policy without moving funds. */
export async function planPayment<context = never>(
  initial: PaymentRequirement,
  options: Pick<PrepareOptions<context>, 'funders' | 'tokens'> & PaymentPolicy = {},
): Promise<PaymentPlan<context>> {
  return planSnapshot(
    immutableSnapshot(initial),
    resolvePolicy(options),
    funderSnapshots(options.funders),
    tokenMetadata(options.tokens),
  )
}

/** Plans an already-snapshotted requirement with validated configuration. */
async function planSnapshot<context>(
  selected: PaymentRequirement,
  policy: ResolvedPaymentPolicy,
  funders: readonly Funder<context>[],
  tokens: ReadonlyMap<string, TokenMetadata>,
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
    const { requirement: resolved, trusted: vouched } = resolution(result)
    if (resolved !== selected) assertSamePayment(selected, resolved)
    const { requirement, trusted } = withTokenMetadata(
      resolved === selected ? selected : immutableSnapshot(resolved),
      vouched,
      tokens,
    )
    assertRequirement(requirement, policy, trusted)
    return issue({ requirement, policy, funder, trusted: Object.freeze([...trusted]) })
  }
  const { requirement, trusted } = withTokenMetadata(selected, untrusted, tokens)
  assertRequirement(requirement, policy, trusted)
  return issue({ requirement, policy, trusted: Object.freeze([...trusted]) })
}

/**
 * Applies the integrator's configured token metadata when the funder vouched for less than both
 * currency and decimals. A server value that disagrees with the configuration makes the challenge
 * unpayable, as it does against a funder's.
 */
function withTokenMetadata(
  requirement: PaymentRequirement,
  trusted: ReadonlySet<TrustedField>,
  tokens: ReadonlyMap<string, TokenMetadata>,
): Readonly<{ requirement: PaymentRequirement; trusted: ReadonlySet<TrustedField> }> {
  const token =
    trusted.has('currency') && trusted.has('decimals')
      ? undefined
      : tokens.get(assetKey(requirement))
  if (!token) return { requirement, trusted }
  if (
    !sameOptional(requirement.currency, token.currency, sameCurrency) ||
    !sameOptional(requirement.decimals, token.decimals, (left, right) => left === right)
  )
    throw new InvalidPaymentError('Payment currency or decimals conflict with token configuration')
  return {
    requirement: immutableSnapshot({
      ...requirement,
      currency: token.currency,
      decimals: token.decimals,
    }),
    trusted: tokenTrusted,
  }
}

const tokenTrusted: ReadonlySet<TrustedField> = new Set(trustedFields)

function sameCurrency(left: string, right: string): boolean {
  return left.toUpperCase() === right.toUpperCase()
}

/** Whether a plan was issued by `Payment.plan` or the payment pipeline, unmodified. */
export function isPlan(plan: unknown): plan is PaymentPlan<unknown> {
  // WeakSet.has returns false for any non-object, so no type guard is needed before it.
  return plans.has(plan as object)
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
    !sameOptional(selected.currency, resolved.currency, sameCurrency) ||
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
  // Stryker disable next-line ConditionalExpression: callers never pass a set value against an unset one (assertSamePayment rejects that first; token metadata is always set)
  return selected === undefined || resolved === undefined || same(selected, resolved)
}

/**
 * Runs the plan's funder, if any. Only plans returned by `Payment.plan` are accepted, so a
 * modified copy cannot bypass the policy it was validated against.
 */
export async function fundPayment<context = never>(
  paymentPlan: PaymentPlan<context>,
  context: Partial<PaymentContext> = {},
): Promise<PaymentPreparation<context> | undefined> {
  assertPlan(paymentPlan)
  const operationId = context.operationId ?? crypto.randomUUID()
  assertOperationId(operationId)
  if (context.payer !== undefined) assertPayer(context.payer)
  return fund(paymentPlan, {
    operationId,
    signal: context.signal ?? neverAborted(),
    // Stryker disable next-line ConditionalExpression: fund drops an explicit undefined payer exactly like an omitted one
    ...(context.payer === undefined ? {} : { payer: context.payer }),
  })
}

/**
 * Validates funders and funding policy once, and returns a function that plans each payment
 * against them and runs the first matching funder, as `Payment.plan` then `Payment.fund` would.
 * It neither authorizes nor tracks payments: the protocol client that calls it owns both.
 */
export function createFunding<context = never>(
  options: Pick<PrepareOptions<context>, 'funders'> & PaymentPolicy,
): (
  requirement: PaymentRequirement,
  context: PaymentContext,
) => Promise<PaymentPreparation<context> | undefined> {
  const policy = resolvePolicy(options)
  const funders = funderSnapshots(options.funders)
  const tokens: ReadonlyMap<string, TokenMetadata> = new Map()
  return async (requirement, context) =>
    fund(await planSnapshot(immutableSnapshot(requirement), policy, funders, tokens), context)
}

function assertPlan(plan: PaymentPlan<unknown>): void {
  if (!plans.has(plan))
    throw new InvalidConfigurationError('Payment plans must come from Payment.plan')
}

/**
 * Quotes how the plan's funder would fund it, without claiming an operation or moving funds.
 * Quotes that exceed `maxFundingSpend` or have expired are dropped. The rest are ranked: quotes
 * that debit nothing first, then each group of quotes whose first debit is in the same asset, in
 * the order the groups first appear, cheapest first within a group.
 */
export async function quotePayment<context = never>(
  paymentPlan: PaymentPlan<context>,
  context: Partial<Pick<PaymentContext, 'payer' | 'signal'>> = {},
): Promise<readonly PaymentQuote[]> {
  assertPlan(paymentPlan)
  if (context.payer !== undefined) assertPayer(context.payer)
  const signal = context.signal ?? neverAborted()
  signal.throwIfAborted()
  const { funder, policy, requirement } = paymentPlan
  if (!funder?.quote) return Object.freeze([])
  const quotes: unknown = await funder.quote(
    requirement,
    Object.freeze({
      policy: withDefaultDeadline(policy, funder.defaultDeadlineMs),
      signal,
      ...(context.payer === undefined ? {} : { payer: context.payer }),
    }),
  )
  signal.throwIfAborted()
  if (!Array.isArray(quotes) || !quotes.every(isFundingQuote))
    throw new InvalidConfigurationError('Invalid funder quote')
  const now = Date.now()
  const valid = quotes
    .filter((quote) => quote.expiresAt === undefined || quote.expiresAt > now)
    .filter((quote) => withinFundingSpend(quote, policy.maxFundingSpend))
    .map((quote) => immutableSnapshot({ ...quote, funder: funder.name }))
  return Object.freeze(rankQuotes(valid))
}

function isFundingQuote(quote: unknown): quote is FundingQuote {
  if (!isRecord(quote)) return false
  const { expiresAt, fees, maxDebit, route } = quote
  return (
    typeof route === 'string' &&
    Array.isArray(maxDebit) &&
    maxDebit.every(isAssetAmount) &&
    (fees === undefined || (Array.isArray(fees) && fees.every(isAssetAmount))) &&
    (expiresAt === undefined || Number.isFinite(expiresAt))
  )
}

function withinFundingSpend(
  quote: FundingQuote,
  limits: readonly AssetAmount[] | undefined,
): boolean {
  if (limits === undefined) return true
  return quote.maxDebit.every((debit) => {
    const limit = limits.find((limit) => assetKey(limit) === assetKey(debit))
    return limit !== undefined && debit.amount <= limit.amount
  })
}

function rankQuotes(quotes: readonly PaymentQuote[]): PaymentQuote[] {
  const groups = new Map<string, number>()
  const group = (quote: PaymentQuote) => {
    const [first] = quote.maxDebit
    if (!first) return -1
    const key = assetKey(first)
    if (!groups.has(key)) groups.set(key, groups.size)
    return groups.get(key) as number
  }
  const ranked = quotes.map((quote) => ({
    quote,
    group: group(quote),
    amount: quote.maxDebit[0]?.amount ?? 0n,
  }))
  // Number() of a nonzero bigint difference keeps its sign, which is all the sort reads.
  ranked.sort((left, right) => left.group - right.group || Number(left.amount - right.amount))
  return ranked.map(({ quote }) => quote)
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
      policy: withDefaultDeadline(policy, funder.defaultDeadlineMs),
      signal,
      ...(payer === undefined ? {} : { payer }),
    }),
  )
  signal.throwIfAborted()
  return prepared
}

/**
 * The shared fail-closed payment pipeline a protocol client is bound to. `beforePayment` plans,
 * authorizes, and funds a payment; `paymentFailed` releases one whose signing failed; and
 * `paymentSettled` reports how a paid request ended.
 */
export type PaymentLifecycle<context> = Readonly<{
  beforePayment: BeforePayment<context>
  paymentFailed: PaymentFailed
  /**
   * Settles every payment prepared under `context`: each authorization commits, since its
   * credential may have reached the server. A response fires `onPaymentComplete`, an error
   * `onPaymentFailed`; with no outcome the credential was handed to a host and no event fires.
   */
  paymentSettled(
    context: PaymentContext,
    outcome?: Readonly<{ response: Response }> | Readonly<{ error: unknown }> | undefined,
  ): void
}>

/** One payment that passed preparation and has not settled. */
type Prepared = Readonly<{
  requirement: PaymentRequirement
  authorization: PaymentAuthorization | undefined
  /** Forgets the operation ID this payment reserved, while it still owns it. */
  release: (() => void) | undefined
}>

/** Builds the shared fail-closed policy, authorization, and funding pipeline. */
export function createPaymentLifecycle<context>(
  options: PrepareOptions<context>,
): PaymentLifecycle<context> {
  const policy = resolvePolicy(options)
  const funders = funderSnapshots(options.funders)
  const tokens = tokenMetadata(options.tokens)
  const { allowRepay = false, authorize } = options
  if (typeof allowRepay !== 'boolean')
    throw new InvalidConfigurationError('allowRepay must be a boolean')
  if (authorize !== undefined && typeof authorize !== 'function')
    throw new InvalidConfigurationError('authorize must be a function')
  // In memory and per wrapper: operation IDs whose payment passed preparation, in insertion order,
  // each with the token of the preparation that committed it. Protocol clients retry a 402 by
  // signing again; without allowRepay one ID signs at most once.
  const paid = new Map<string, symbol>()
  // IDs whose preparation is in flight. Kept apart from \`paid\` so that only a successful
  // preparation evicts an older paid ID: a reservation that later fails forgets nothing.
  const inFlight = new Set<string>()
  // Payments prepared per request and not yet settled, keyed by the request's frozen context.
  const unsettled = new WeakMap<PaymentContext, Prepared[]>()
  // Requests whose failure `onPaymentFailed` already reported, so settlement reports it no more.
  const reported = new WeakSet<PaymentContext>()
  // Captured once, like policy and funders: mutating the options later changes nothing.
  const {
    onFundingComplete,
    onPaymentComplete,
    onPaymentFailed,
    onPaymentReady,
    onPaymentRequired,
  } = options
  // Observers run beside the payment, never in front of it, and cannot alter its control flow.
  const notify = <event>(observer: ((event: event) => unknown) | undefined, event: event) => {
    // Stryker disable next-line ConditionalExpression: then(undefined) passes the event through unobserved; the guard only skips allocating promises
    if (observer)
      void Promise.resolve(Object.freeze(event))
        .then(observer)
        .catch(() => undefined)
  }
  const failed = (
    operationId: string,
    requirement: PaymentRequirement,
    cause: unknown,
    credentials: number,
  ) => {
    const error = cause instanceof Error ? cause : new Error('Payment preparation failed')
    notify(onPaymentFailed, { operationId, requirement, error, credentials })
    return error
  }

  /**
   * Records a prepared ID as paid; only now may the oldest paid ID be forgotten. Returns the
   * release for a credential that is never produced, which forgets the ID only while this
   * preparation still owns it.
   */
  const commit = (operationId: string) => {
    const token = Symbol(operationId)
    inFlight.delete(operationId)
    paid.set(operationId, token)
    if (paid.size > maxPaidOperations) paid.delete(paid.keys().next().value as string)
    return () => {
      if (paid.get(operationId) === token) paid.delete(operationId)
    }
  }

  const beforePayment: BeforePayment<context> = async (initial, context) => {
    const { operationId, signal } = context
    let requirement = immutableSnapshot(initial)
    notify(onPaymentRequired, { operationId, requirement })
    let reserved = false
    let authorization: PaymentAuthorization | undefined
    try {
      signal.throwIfAborted()
      if (!allowRepay) {
        if (paid.has(operationId) || inFlight.has(operationId))
          throw new LimitExceededError(
            'Operation already prepared a payment; set allowRepay to pay again',
            { hint: 'Set `allowRepay` to pay again under this operation ID, or skip the request.' },
          )
        // Reserved before any await, so concurrent payments under one ID cannot both pass.
        inFlight.add(operationId)
        reserved = true
      }
      const paymentPlan = await planSnapshot(requirement, policy, funders, tokens)
      requirement = paymentPlan.requirement
      authorization = authorizationOf(await authorize?.(paymentPlan, context))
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
      const entries = unsettled.get(context) ?? []
      entries.push({
        requirement,
        authorization,
        release: reserved ? commit(operationId) : undefined,
      })
      unsettled.set(context, entries)
      return prepared
    } catch (cause) {
      // Nothing was signed, so the operation may pay later.
      if (reserved) inFlight.delete(operationId)
      settle(authorization, 'release')
      reported.add(context)
      throw failed(operationId, requirement, cause, unsettled.get(context)?.length ?? 0)
    }
  }

  const paymentFailed: PaymentFailed = (error, context) => {
    const entries = unsettled.get(context) ?? []
    const entry = entries.pop()
    if (!entry) return
    // Nothing was signed or sent for this payment, so the operation may pay later.
    entry.release?.()
    settle(entry.authorization, 'release')
    reported.add(context)
    failed(context.operationId, entry.requirement, error, entries.length)
  }

  const paymentSettled: PaymentLifecycle<context>['paymentSettled'] = (context, outcome) => {
    const entries = unsettled.get(context)
    unsettled.delete(context)
    const failureReported = reported.delete(context)
    const last = entries?.at(-1)
    if (!entries || !last) return
    for (const entry of entries) settle(entry.authorization, 'commit')
    const { operationId } = context
    const { requirement } = last
    const credentials = entries.length
    if (outcome === undefined) return
    if ('error' in outcome) {
      // One event per request: a rejected retry or signing failure was already reported.
      if (!failureReported) failed(operationId, requirement, outcome.error, credentials)
      return
    }
    const receipt = readReceipt(outcome.response)
    notify(onPaymentComplete, {
      operationId,
      requirement,
      amount: requirement.amount,
      credentials,
      status: outcome.response.status,
      ...(receipt ? { receipt } : {}),
      ...(receipt?.transactionHash ? { transactionHash: receipt.transactionHash } : {}),
    })
  }

  return Object.freeze({ beforePayment, paymentFailed, paymentSettled })
}

/** Builds only the pre-signing hook of {@link createPaymentLifecycle}. */
export function createBeforePayment<context>(
  options: PrepareOptions<context>,
): BeforePayment<context> {
  return createPaymentLifecycle(options).beforePayment
}

/** An authorize result as an authorization; anything else authorizes without settlement hooks. */
function authorizationOf(value: unknown): PaymentAuthorization | undefined {
  if (!isRecord(value)) return undefined
  const { commit, release } = value
  return Object.freeze({
    ...(typeof commit === 'function' ? { commit: commit.bind(value) } : {}),
    ...(typeof release === 'function' ? { release: release.bind(value) } : {}),
  }) as PaymentAuthorization
}

/** Runs one settlement hook; its errors cannot change the payment's outcome. */
function settle(authorization: PaymentAuthorization | undefined, kind: 'commit' | 'release'): void {
  try {
    // Stryker disable next-line OptionalChaining: the catch below swallows the TypeError a missing authorization or hook would throw
    authorization?.[kind]?.()
  } catch {
    // Settlement is bookkeeping beside a payment that already succeeded or failed.
  }
}

function funderSnapshots<context>(
  funders: readonly Funder<context>[] = [],
): readonly Funder<context>[] {
  return Object.freeze(
    funders.map((funder) => {
      const resolve = funder.resolve?.bind(funder)
      const quote = funder.quote?.bind(funder)
      assertRenamed(funder, { defaultDeadlineSeconds: 'defaultDeadlineMs' })
      const { defaultDeadlineMs } = funder
      if (defaultDeadlineMs !== undefined) assertDeadlineMs(defaultDeadlineMs, 'defaultDeadlineMs')
      return Object.freeze({
        name: funder.name,
        enforcesFundingSpend: funder.enforcesFundingSpend === true,
        ...(defaultDeadlineMs === undefined ? {} : { defaultDeadlineMs }),
        ...(resolve ? { resolve } : {}),
        ...(quote ? { quote } : {}),
        prepare: funder.prepare.bind(funder),
      })
    }),
  )
}
