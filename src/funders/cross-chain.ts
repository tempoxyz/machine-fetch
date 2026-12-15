import { failureCause, settleConcurrent } from '../core/concurrent.js'
import {
  BaseError,
  docsPath,
  type ErrorOptions,
  FundingError,
  FundingLimitError,
  InvalidConfigurationError,
  NoRouteError,
} from '../core/errors.js'
import { immutableSnapshot } from '../core/immutable.js'
import {
  addSlippage,
  assertDeadlineMs,
  assertRenamed,
  resolvePolicy,
  withDefaultDeadline,
} from '../core/policy.js'
import { acquiredReceipt, availableReceipt } from '../core/receipt.js'
import { neverAborted, sleep, untilDeadline, withTimeout } from '../core/time.js'
import {
  assertQuoteOptions,
  assetKey,
  isEvmAddress,
  isPayer,
  isPositive,
  isRecord,
  isText,
  isTokenDecimals,
  requirementKey as requirementKeyOf,
} from '../core/validate.js'
import type {
  BoundedCrossChainQuote,
  CrossChainFee,
  CrossChainFunder,
  CrossChainFunderOptions,
  CrossChainOperation,
  CrossChainOperationMetadata,
  CrossChainQuote,
  CrossChainRequest,
  CrossChainRoute,
  CrossChainStatus,
  DeliveredReader,
  EvmTokenAccount,
} from '../interfaces/cross-chain.js'
import type { AcquiredReceipt, FundingQuote, PaymentPreparation } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import type { AssetAmount, ResolvedPaymentPolicy } from '../interfaces/policy.js'
import { checkMetadata } from '../stores/serialization.js'
import { recoveryError, type Settlement, settleOperation } from './operation.js'

const defaultConcurrency = 4
const defaultTimeoutMs = 10_000
const defaultPollIntervalMs = 1_000
/** Bridges routinely take tens of seconds to deliver, well past the 30-second policy default. */
const defaultDeadlineMs = 300_000

/** Validated, frozen configuration shared by every operation of one funder. */
type Settings = Readonly<{
  /** Source accounts, in priority order. */
  sources: readonly EvmTokenAccount[]
  to: EvmTokenAccount
  metadata: CrossChainFunderOptions['metadata']
  routes: readonly CrossChainRoute[]
  store: CrossChainFunderOptions['operations']
  balance(account: EvmTokenAccount): bigint | Promise<bigint>
  delivered: DeliveredReader | undefined
  concurrency: number
  timeoutMs: number
  pollIntervalMs: number
  deadlineMs: number
}>

/** One funding operation after its identity and policy are fixed. */
type Attempt = Readonly<{
  requirement: PaymentRequirement
  requirementKey: string
  operationId: string
  policy: ResolvedPaymentPolicy
  /** Unix milliseconds by which funding must finish. */
  deadline: number
  signal: AbortSignal
  deferral: Deferral
  /** Sources eligible under the policy, in priority order. */
  sources: readonly EvmTokenAccount[]
  metadata: CrossChainOperationMetadata | undefined
}>

/**
 * Holds back cancellation from the moment a claim starts until its operation is submitted or
 * released: a claim cancelled before submission is released, then fails as a plain FundingError.
 */
type Deferral = Readonly<{
  /** The caller's own signal, which aborts even while cancellation is held back. */
  cancel: AbortSignal
  hold(): void
  resume(): void
}>

/** Where a confirmation stands: the operation, its provider completion, and its time budget. */
type Confirmation = Readonly<{
  operation: CrossChainOperation
  settlement: Settlement
  requiredBalance: bigint
  deadline: number
  signal: AbortSignal
  /** Whether named destination transactions confirm delivery without the balance (recovery). */
  acceptDelivery: boolean
}>

/** A validated quote, with the request, from one source, that it answers. */
type Candidate = Readonly<{
  quote: CrossChainQuote
  route: CrossChainRoute
  request: CrossChainRequest
}>

/**
 * An operation ID was reused for a different payment, or a different funder configuration: the
 * operation saved under it funds other terms. Nothing was quoted or submitted for this call.
 * `operation` is the saved operation and `status` its route's report, when it could be read.
 *
 * Recipe: reconcile the saved operation with `recover(error.operation.id)` (its funds may have
 * moved), then retry this payment under a new operation ID. Never reuse an ID for other terms.
 */
export class OperationMismatchError extends BaseError {
  /** The error's literal name, for narrowing without `instanceof`. */
  override readonly name = 'CrossChainFunder.OperationMismatchError' as const
  /** The operation saved under the reused ID. */
  readonly operation: CrossChainOperation
  /** What the saved operation's route reports, when it could be read. */
  readonly status: CrossChainStatus | undefined

  constructor(
    operation: CrossChainOperation,
    status: CrossChainStatus | undefined,
    options: ErrorOptions = {},
  ) {
    super(`Operation ID ${operation.id} belongs to a different funding intent`, {
      ...options,
      docsPath: docsPath('CrossChainFunder.OperationMismatchError'),
      hint: 'Reconcile `error.operation.id` with `recover`, then retry under a new operation ID.',
    })
    this.operation = operation
    this.status = status
  }
}

/** {@link OperationMismatchError} narrowed by `name`. */
export type OperationMismatchErrorType = OperationMismatchError & {
  name: 'CrossChainFunder.OperationMismatchError'
}

/**
 * Creates a funder that obtains an exact payment shortfall through trusted cross-chain routes.
 * Payment funding uses the request's operation ID as its durable operation ID.
 */
export function crossChainFunder(options: CrossChainFunderOptions): CrossChainFunder {
  const settings = settingsOf(options)
  const { to } = settings

  const fund = async (
    requirement: PaymentRequirement,
    policy: ResolvedPaymentPolicy,
    operationId: string,
    outerSignal: AbortSignal,
    metadata: CrossChainOperationMetadata | undefined,
  ): Promise<PaymentPreparation> => {
    outerSignal.throwIfAborted()
    if (!matchesDestination(requirement, to))
      throw new InvalidConfigurationError(
        'Cross-chain destination does not match the selected payment',
      )
    const sources = eligibleSources(settings, policy)
    if (sources.length === 0)
      throw new NoRouteError('Cross-chain source and destination currencies do not match')
    assertOperationId(operationId)
    const requirementKey = requirementKeyOf({ requirement })
    const deadline = Date.now() + policy.deadlineMs
    // Once funding work starts, another worker sharing this ID may claim and submit it at any time,
    // so expiry and cancellation always require reconciliation.
    return beforeDeadline(deadline, operationId, outerSignal, async (signal, deferral) => {
      const existing = await lookup(settings, operationId, signal)
      if (existing)
        return Object.freeze({
          funding: await reconcile(settings, existing, requirementKey, {
            requiredBalance: requirement.amount,
            deadline,
            signal,
            acceptDelivery: false,
          }),
        })
      return acquire(settings, {
        requirement,
        requirementKey,
        operationId,
        policy,
        deadline,
        signal,
        deferral,
        sources,
        metadata,
      })
    })
  }

  return Object.freeze({
    name: 'cross-chain',
    enforcesFundingSpend: true,
    defaultDeadlineMs: settings.deadlineMs,
    async recover(operationId, recovery = {}) {
      assertOperationId(operationId)
      assertRenamed(recovery, { deadlineSeconds: 'deadlineMs' })
      const { deadlineMs } = resolvePolicy({
        deadlineMs: recovery.deadlineMs ?? settings.deadlineMs,
      })
      const deadline = Date.now() + deadlineMs
      return beforeDeadline(deadline, operationId, recovery.signal, async (signal) => {
        const operation = await lookup(settings, operationId, signal)
        if (!operation) throw new FundingError('Unknown funding operation')
        return reconcile(settings, operation, operation.requirementKey, {
          requiredBalance: operation.request.amountOut,
          deadline,
          signal,
          acceptDelivery: true,
        })
      })
    },
    async ensureBalance(topUp) {
      const { minimum, target, operationId } = topUp
      if (
        typeof minimum !== 'bigint' ||
        typeof target !== 'bigint' ||
        minimum < 0n ||
        target < minimum
      )
        throw new InvalidConfigurationError('Invalid balance replenishment settings')
      assertOperationId(operationId)
      // Replenishment is not a payment, so a payment ceiling here would be silently meaningless.
      if (Object.hasOwn(topUp, 'maxPayment'))
        throw new InvalidConfigurationError('ensureBalance cannot include maxPayment')
      const policy = withDefaultDeadline(resolvePolicy(topUp), settings.deadlineMs)
      const signal = topUp.signal ?? neverAborted()
      signal.throwIfAborted()
      // An existing operation must be reconciled even if an unrelated deposit raised the balance.
      const existing = await settings.store.get(operationId)
      if (!existing && (await readBalance(settings.balance, to)) >= minimum) return undefined
      const prepared = await fund(
        {
          protocol: 'funding',
          method: 'balance',
          intent: 'fund',
          network: to.network,
          asset: to.asset,
          amount: target,
        },
        policy,
        operationId,
        signal,
        metadataOf(topUp.metadata),
      )
      return prepared.funding
    },
    resolve(requirement) {
      if (!matchesDestination(requirement, to)) return undefined
      // Currency and decimals come from the configured destination, never the server, so both are vouched for.
      return Object.freeze({
        requirement: Object.freeze({
          ...requirement,
          asset: to.asset,
          currency: to.currency,
          decimals: to.decimals,
        }),
        trusted: Object.freeze(['currency', 'decimals'] as const),
      })
    },
    async prepare(requirement, context) {
      // Funds delivered to an account that will not sign the payment cannot pay for it.
      if (!isPayer(context.payer, to.owner))
        throw new InvalidConfigurationError('Cross-chain destination account is not the payer')
      // Core applies the funder's default deadline too; a direct call with resolved policy gets it here.
      const policy = withDefaultDeadline(context.policy, settings.deadlineMs)
      const { metadata } = settings
      return fund(
        requirement,
        policy,
        context.operationId,
        context.signal,
        metadataOf(
          typeof metadata === 'function'
            ? metadata({ operationId: context.operationId, requirement })
            : metadata,
        ),
      )
    },
    async quote(requirement, context) {
      if (!matchesDestination(requirement, to)) return []
      if (!isPayer(context.payer, to.owner))
        throw new InvalidConfigurationError('Cross-chain destination account is not the payer')
      const policy = withDefaultDeadline(context.policy, settings.deadlineMs)
      const sources = eligibleSources(settings, policy)
      const { signal } = context
      signal.throwIfAborted()
      if (sources.length === 0) return []
      const balance = await readBalance(settings.balance, to)
      if (balance >= requirement.amount)
        return [Object.freeze({ route: 'cross-chain', maxDebit: Object.freeze([]) })]
      const deadline = Date.now() + policy.deadlineMs
      // Routes may key provider state by the ID, so each quote gets a fresh one no operation uses.
      const operationId = `quote:${globalThis.crypto.randomUUID()}`
      const requests = sources.map((from) =>
        Object.freeze({
          amountOut: requirement.amount - balance,
          deadlineAt: deadline,
          from,
          maxSlippageBps: policy.maxSlippageBps,
          operationId,
          signal,
          to,
        }),
      )
      const { ranked } = await rankedQuotes(settings, requests, policy.maxFundingSpend, false)
      return ranked.map(fundingQuoteOf)
    },
  })
}

/** Reads a saved operation; a result arriving after cancellation is never inspected. */
async function lookup(
  settings: Settings,
  operationId: string,
  signal: AbortSignal,
): Promise<CrossChainOperation | undefined> {
  const operation = await settings.store.get(operationId)
  signal.throwIfAborted()
  return operation
}

/**
 * Waits for a saved operation without quoting or submitting, then independently confirms that the
 * destination holds at least `requiredBalance`.
 */
async function reconcile(
  settings: Settings,
  operation: CrossChainOperation,
  requirementKey: string,
  bounds: Omit<Confirmation, 'operation' | 'settlement'>,
): Promise<AcquiredReceipt> {
  const { signal } = bounds
  const route = settings.routes.find((route) => route.name === operation.route)
  if (!matchesIntent(operation, requirementKey, settings))
    throw new OperationMismatchError(operation, await statusOf(route, operation, signal))
  if (!route) throw recoveryError(operation.id, operation.reference)
  const settlement = await settleOperation({
    operation,
    route,
    store: settings.store,
    signal,
    submit: false,
    pollIntervalMs: settings.pollIntervalMs,
  })
  const receipt = await confirm(settings, { ...bounds, operation, settlement })
  await markComplete(settings, operation.id)
  return receipt
}

/** What a saved operation's route reports, or undefined when it cannot be read now. */
async function statusOf(
  route: CrossChainRoute | undefined,
  operation: CrossChainOperation,
  signal: AbortSignal,
): Promise<CrossChainStatus | undefined> {
  try {
    // Stryker disable next-line OptionalChaining: a missing route throws here, and the catch below reports undefined either way
    const status: unknown = await route?.status(operation, { signal })
    return isRecord(status) ? immutableSnapshot(status as CrossChainStatus) : undefined
  } /* Stryker disable next-line BlockStatement: an empty catch falls through to the same implicit undefined */ catch {
    return undefined
  }
}

/**
 * Records a confirmed operation as settled so the store can prune it, including one recovered
 * without a submission reference. The funds are already confirmed, so a store that fails to
 * record it loses nothing: the operation stays listed for `recover`, which confirms it again.
 */
async function markComplete(settings: Settings, operationId: string): Promise<void> {
  // Stryker disable next-line ConditionalExpression: calling a missing complete throws, which the catch below ignores
  if (!settings.store.complete) return
  try {
    await settings.store.complete(operationId)
  } catch {
    // Kept for reconciliation, as above.
  }
}

/** Validated metadata to save, or an InvalidConfigurationError before anything is quoted. */
function metadataOf(metadata: unknown): CrossChainOperationMetadata | undefined {
  if (metadata === undefined) return undefined
  try {
    checkMetadata(metadata)
  } catch (cause) {
    throw new InvalidConfigurationError('Cross-chain operation metadata is invalid', { cause })
  }
  return immutableSnapshot(metadata)
}

/** Sources the policy allows, in priority order: same-currency ones only when it requires that. */
function eligibleSources(
  settings: Settings,
  policy: Pick<ResolvedPaymentPolicy, 'sameCurrencyOnly'>,
): readonly EvmTokenAccount[] {
  const currency = settings.to.currency.toUpperCase()
  return policy.sameCurrencyOnly
    ? settings.sources.filter((source) => source.currency.toUpperCase() === currency)
    : settings.sources
}

/** A ranked candidate as a read-only funding quote. */
function fundingQuoteOf({ quote, request, route }: Candidate): FundingQuote {
  const fees = ((quote as Partial<BoundedCrossChainQuote>).fees ?? []).map(
    ({ network, asset, amount }) => Object.freeze({ network, asset, amount }),
  )
  return Object.freeze({
    route: route.name,
    maxDebit: Object.freeze(debitsOf(quote, request)),
    fees: Object.freeze(fees),
    expiresAt: Math.min(quote.expiresAt as number, request.deadlineAt),
  })
}

/** Quotes every route for the destination shortfall, then claims and settles the cheapest. */
async function acquire(settings: Settings, attempt: Attempt): Promise<PaymentPreparation> {
  const { to } = settings
  const { requirement, operationId, policy, signal, deferral } = attempt
  const balance = await readBalance(settings.balance, to)
  if (balance >= requirement.amount)
    return Object.freeze({ funding: availableReceipt(to.network, to.asset, requirement.amount) })
  const requests: readonly CrossChainRequest[] = attempt.sources.map((from) =>
    Object.freeze({
      amountOut: requirement.amount - balance,
      deadlineAt: attempt.deadline,
      from,
      maxSlippageBps: policy.maxSlippageBps,
      operationId,
      signal,
      to,
    }),
  )
  const selected = await selectQuote(settings, requests, policy.maxFundingSpend)
  signal.throwIfAborted()
  const { signal: _signal, ...savedRequest } = selected.request
  const operation: CrossChainOperation = immutableSnapshot({
    id: operationId,
    route: selected.route.name,
    requirementKey: attempt.requirementKey,
    request: savedRequest,
    quote: selected.quote,
    ...(attempt.metadata === undefined ? {} : { metadata: attempt.metadata }),
  })
  let claimed: boolean
  // From here until submission or release, cancellation must not abandon a claim that may land.
  deferral.hold()
  try {
    claimed = await settings.store.claim(operation)
  } catch (cause) {
    // The write may have landed even though it reported failure.
    throw recoveryError(operationId, undefined, { cause })
  }
  if (!claimed) throw recoveryError(operationId, undefined)
  const settlement = await settleOperation({
    operation,
    route: selected.route,
    store: settings.store,
    signal,
    submit: true,
    pollIntervalMs: settings.pollIntervalMs,
    cancel: deferral.cancel,
    onSubmit: deferral.resume,
  })
  const funding = await confirm(settings, {
    operation,
    settlement,
    requiredBalance: requirement.amount,
    deadline: attempt.deadline,
    signal,
    acceptDelivery: false,
  })
  await markComplete(settings, operation.id)
  return Object.freeze({ funding })
}

/**
 * Accepts provider completion only once the destination balance independently covers the need.
 * Providers report completion before every destination RPC node shows the transfer, so the balance
 * is polled until the deadline; a read that rejects, such as from a lagging node, is retried.
 *
 * With `acceptDelivery` (recovery), destination transactions the provider named that transferred
 * at least the operation's output also confirm it, because a payment may already have spent the
 * delivered balance. Payment funding still needs the balance itself.
 */
async function confirm(settings: Settings, confirmation: Confirmation): Promise<AcquiredReceipt> {
  const { to } = settings
  const { operation, settlement, requiredBalance, deadline, signal } = confirmation
  const { from } = operation.request
  const { reference, destinationTxs } = settlement
  const read = (what: string, work: () => unknown) =>
    readAmount(what, work, operation.id, reference)
  const receipt = () =>
    acquiredReceipt({
      route: operation.route,
      input: {
        network: from.network,
        asset: from.asset,
        quotedAmount: operation.quote.amountIn,
        amount: settlement.amountIn,
      },
      output: { network: to.network, asset: to.asset, amount: operation.request.amountOut },
      reference,
    })
  let delivered = false
  while (true) {
    signal.throwIfAborted()
    const balance = await read('Destination balance', () => settings.balance(to))
    if ('amount' in balance && balance.amount >= requiredBalance) return receipt()
    let failure = 'cause' in balance ? balance : undefined
    if (!delivered && settings.delivered && destinationTxs) {
      const transferred = await deliveredBy(settings.delivered, to, destinationTxs, read)
      if ('cause' in transferred) failure = transferred
      else delivered = transferred.amount >= operation.request.amountOut
    }
    if (delivered && confirmation.acceptDelivery) return receipt()
    // Stop while there is still time to report the reference, rather than at the deadline itself.
    if (untilDeadline(deadline) <= settings.pollIntervalMs)
      throw recoveryError(operation.id, reference, {
        ...failure,
        ...(delivered
          ? {
              message: `Cross-chain operation ${operation.id} delivered, but the destination balance did not cover the payment; reconcile operation ${operation.id} before retrying`,
            }
          : failure
            ? {}
            : {
                message: `Cross-chain confirmation did not acquire the required balance; reconcile operation ${operation.id} before retrying`,
              }),
      })
    await sleep(settings.pollIntervalMs, signal)
  }
}

/** One reading, or the rejection to retry; a malformed value is a broken reader, never retried. */
type Reading = Readonly<{ amount: bigint }> | Readonly<{ cause: unknown }>

async function readAmount(
  what: string,
  work: () => unknown,
  operationId: string,
  reference: string | undefined,
): Promise<Reading> {
  let amount: unknown
  try {
    amount = await work()
  } catch (cause) {
    return { cause }
  }
  if (typeof amount !== 'bigint' || amount < 0n)
    throw recoveryError(operationId, reference, {
      cause: new FundingError(`${what} must be a non-negative bigint`),
    })
  return { amount }
}

/** What the named destination transactions transferred to the account, together. */
async function deliveredBy(
  delivered: DeliveredReader,
  account: EvmTokenAccount,
  transactions: readonly string[],
  read: (what: string, work: () => unknown) => Promise<Reading>,
): Promise<Reading> {
  let total = 0n
  for (const transaction of transactions) {
    const reading = await read('Delivered amount', () => delivered({ account, transaction }))
    if ('cause' in reading) return reading
    total += reading.amount
  }
  return { amount: total }
}

/** The cheapest eligible candidate across every source and route, or a NoRouteError. */
async function selectQuote(
  settings: Settings,
  requests: readonly CrossChainRequest[],
  limits: readonly AssetAmount[] | undefined,
): Promise<Candidate> {
  const { ranked, failures } = await rankedQuotes(settings, requests, limits, true)
  const [selected] = ranked
  if (!selected)
    throw new NoRouteError('No trusted cross-chain route can fund the payment', {
      cause: failureCause(failures, 'Cross-chain quote failures'),
    })
  return selected
}

/**
 * Quotes every route from every source and ranks the valid, eligible quotes, cheapest first. With
 * `refuse`, a quote over a `maxFundingSpend` ceiling becomes a failure that reports it; without,
 * it is kept for the caller to weigh. Sources rank by currency group, in the order each currency
 * first appears, then by source cost scaled to the largest source decimals; ties keep source
 * order, then route order.
 */
async function rankedQuotes(
  settings: Settings,
  requests: readonly CrossChainRequest[],
  limits: readonly AssetAmount[] | undefined,
  refuse: boolean,
): Promise<Readonly<{ ranked: readonly Candidate[]; failures: unknown[] }>> {
  const pairs = requests.flatMap((request) => settings.routes.map((route) => ({ request, route })))
  const { results, failures } = await settleConcurrent(
    pairs,
    settings.concurrency,
    async ({ request, route }): Promise<Candidate | undefined> => {
      const quote: unknown = immutableSnapshot(await quoteRoute(route, request, settings.timeoutMs))
      if (!validQuote(quote, request) || !validGuarantees(quote, request, route, limits))
        return undefined
      // A quote over a ceiling is reported, so the caller can learn what raising it would allow.
      const refusal =
        refuse && limits && fundingLimitRefusal(quote as BoundedCrossChainQuote, request, limits)
      if (refusal) throw refusal
      return { quote, route, request }
    },
  )
  const currencies = requests.map(({ from }) => from.currency.toUpperCase())
  // Stryker disable next-line ArrayDeclaration: requests is never empty, so the seed never decides
  const decimals = Math.max(...requests.map(({ from }) => from.decimals))
  const rank = (candidate: Candidate) => {
    const { from } = candidate.request
    return {
      group: currencies.indexOf(from.currency.toUpperCase()),
      cost:
        sourceCost(candidate.quote, candidate.request) * 10n ** BigInt(decimals - from.decimals),
    }
  }
  // Quotes may expire while slower routes finish. Sorting is stable, so earlier pairs win ties.
  const ranked = results
    .filter(({ quote, request }) => validQuote(quote, request))
    .map((candidate) => ({ candidate, ...rank(candidate) }))
    // Number() of a nonzero bigint difference keeps its sign, which is all the sort reads.
    .sort((a, b) => a.group - b.group || Number(a.cost - b.cost))
    .map(({ candidate }) => candidate)
  return { ranked, failures }
}

/**
 * What a quote costs in the source asset, which ranks routes: its input plus every provider fee in
 * the source asset that is not already part of it. Gas fees are maxima rather than estimates, and
 * fees in other assets have no exchange rate, so neither counts.
 */
function sourceCost(quote: CrossChainQuote, request: CrossChainRequest): bigint {
  const source = assetKey(request.from)
  // Guarantees were validated, so `fees` is absent only on a provider-managed estimate.
  // Stryker disable next-line ArrayDeclaration: a non-fee entry has no provider kind, so it is filtered out
  const fees = (quote as Partial<BoundedCrossChainQuote>).fees ?? []
  return fees
    .filter((fee) => fee.kind === 'provider' && !fee.includedInAmountIn && assetKey(fee) === source)
    .reduce((total, fee) => total + fee.amount, quote.amountIn)
}

function validQuote(quote: unknown, request: CrossChainRequest): quote is CrossChainQuote {
  return (
    isRecord(quote) &&
    typeof quote.amountIn === 'bigint' &&
    quote.amountIn > 0n &&
    isText(quote.reference) &&
    Number.isSafeInteger(quote.expiresAt) &&
    Math.min(quote.expiresAt as number, request.deadlineAt) > Date.now()
  )
}

function quoteRoute(
  route: CrossChainRoute,
  request: CrossChainRequest,
  timeoutMs: number,
): Promise<CrossChainQuote> {
  return withTimeout(async (signal) => route.quote(Object.freeze({ ...request, signal })), {
    milliseconds: Math.min(timeoutMs, untilDeadline(request.deadlineAt)),
    signal: request.signal,
    timeoutError: () => new FundingError(`Cross-chain route ${route.name} quote timed out`),
  })
}

/**
 * Bounds funding work by its deadline. Expiry and cancellation raise FundingRecoveryError so the
 * caller reconciles instead of retrying blindly. While `run` holds its deferral, cancellation is
 * only visible through `deferral.cancel`, and takes effect when it resumes.
 */
async function beforeDeadline<result>(
  deadline: number,
  operationId: string,
  outer: AbortSignal | undefined,
  run: (signal: AbortSignal, deferral: Deferral) => Promise<result>,
): Promise<result> {
  const cancel = outer ?? neverAborted()
  const deferred = new AbortController()
  let held = false
  const forward = () => {
    if (!held) deferred.abort(cancel.reason)
  }
  const deferral: Deferral = Object.freeze({
    cancel,
    hold: () => {
      held = true
    },
    // Resumed synchronously after checking `cancel`, so no cancellation can be pending here.
    resume: () => {
      held = false
    },
  })
  if (cancel.aborted) forward()
  // Stryker disable next-line ObjectLiteral,BooleanLiteral: a signal aborts at most once, and the listener is removed when the work settles
  cancel.addEventListener('abort', forward, { once: true })
  try {
    return await withTimeout((signal) => run(signal, deferral), {
      milliseconds: untilDeadline(deadline),
      signal: deferred.signal,
      timeoutError: () =>
        recoveryError(operationId, undefined, {
          message: `Cross-chain funding timed out; reconcile operation ${operationId} before retrying`,
        }),
      abortError: (cause) => recoveryError(operationId, undefined, { cause }),
    })
  } finally {
    cancel.removeEventListener('abort', forward)
  }
}

function matchesDestination(requirement: PaymentRequirement, to: EvmTokenAccount): boolean {
  return assetKey(requirement) === assetKey(to)
}

function assertOperationId(operationId: string): void {
  if (typeof operationId !== 'string' || !operationId.trim())
    throw new InvalidConfigurationError('Cross-chain operation ID must be a non-empty string')
}

function settingsOf(options: CrossChainFunderOptions): Settings {
  const { operations: store, routes } = options
  if (
    !isRecord(store) ||
    typeof store.get !== 'function' ||
    typeof store.claim !== 'function' ||
    typeof store.setReference !== 'function'
  )
    throw new InvalidConfigurationError('A durable operation store is required')
  if (options.pollIntervalMs !== undefined && !isPositive(options.pollIntervalMs))
    throw new InvalidConfigurationError('pollIntervalMs must be positive')
  assertRenamed(options, { deadlineSeconds: 'deadlineMs' })
  if (options.deadlineMs !== undefined) assertDeadlineMs(options.deadlineMs, 'deadlineMs')
  if (!Array.isArray(routes) || routes.length === 0)
    throw new InvalidConfigurationError('At least one trusted cross-chain route is required')
  assertQuoteOptions(options)
  const names = new Set<string>()
  for (const route of routes) {
    if (!isRecord(route) || typeof route.name !== 'string' || !route.name.trim())
      throw new InvalidConfigurationError('Cross-chain route name must be a non-empty string')
    if (names.has(route.name))
      throw new InvalidConfigurationError(`Duplicate cross-chain route: ${route.name}`)
    if (
      typeof route.quote !== 'function' ||
      typeof route.submit !== 'function' ||
      typeof route.status !== 'function'
    )
      throw new InvalidConfigurationError(
        `Cross-chain route ${route.name} must implement quote, submit, and status`,
      )
    assertExecutionMode(route)
    names.add(route.name)
  }
  const reader = routes.find(
    (route): route is CrossChainRoute & Readonly<{ balance: Settings['balance'] }> =>
      typeof route.balance === 'function',
  )
  const balance = options.balance ?? reader?.balance.bind(reader)
  if (typeof balance !== 'function')
    throw new InvalidConfigurationError('A destination balance reader is required')
  if (options.delivered !== undefined && typeof options.delivered !== 'function')
    throw new InvalidConfigurationError('The delivered reader must be a function')
  const deliveryReader = routes.find(
    (route): route is CrossChainRoute & Readonly<{ delivered: DeliveredReader }> =>
      typeof route.delivered === 'function',
  )
  const delivered = options.delivered ?? deliveryReader?.delivered.bind(deliveryReader)
  const from = options.from
  const sources = (Array.isArray(from) ? from : [from]).map(accountSnapshot)
  if (sources.length === 0)
    throw new InvalidConfigurationError('At least one cross-chain source account is required')
  // Stryker disable next-line MethodExpression: any consistent case fold yields equal keys for equal owners
  const keys = sources.map((source) => `${assetKey(source)}:${source.owner.toLowerCase()}`)
  if (new Set(keys).size !== keys.length)
    throw new InvalidConfigurationError('Cross-chain source accounts must be distinct')
  const { metadata } = options
  return Object.freeze({
    sources: Object.freeze(sources),
    metadata: typeof metadata === 'function' ? metadata : metadataOf(metadata),
    to: accountSnapshot(options.to),
    routes: Object.freeze(routes.map(routeSnapshot)),
    store,
    balance,
    delivered,
    concurrency: options.concurrency ?? defaultConcurrency,
    timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
    pollIntervalMs: options.pollIntervalMs ?? defaultPollIntervalMs,
    deadlineMs: options.deadlineMs ?? defaultDeadlineMs,
  })
}

function accountSnapshot(account: EvmTokenAccount): EvmTokenAccount {
  if (!Number.isSafeInteger(account?.chainId) || account.chainId <= 0)
    throw new InvalidConfigurationError('Funding account chainId must be a positive safe integer')
  if (account.network !== `eip155:${account.chainId}`)
    throw new InvalidConfigurationError('Funding account network must match chainId')
  if (!isEvmAddress(account.owner) || !isEvmAddress(account.asset))
    throw new InvalidConfigurationError('Funding account and asset must be EVM addresses')
  if (typeof account.currency !== 'string' || !account.currency.trim())
    throw new InvalidConfigurationError('Funding account currency must be a non-empty string')
  if (!isTokenDecimals(account.decimals))
    throw new InvalidConfigurationError('Funding account decimals must be an integer from 0 to 255')
  return Object.freeze({ ...account })
}

/**
 * Rejects an execution mode other than `'bounded'` and `'providerManaged'`. The removed
 * `'provider-managed'` spelling would otherwise read as bounded and treat an estimate as a hard
 * spending bound.
 */
function assertExecutionMode(route: Readonly<Record<string, unknown>>): void {
  const mode = route.executionMode
  if (mode === 'provider-managed')
    throw new InvalidConfigurationError(
      `Cross-chain route ${String(route.name)} executionMode 'provider-managed' was renamed 'providerManaged'`,
    )
  if (mode !== undefined && mode !== 'bounded' && mode !== 'providerManaged')
    throw new InvalidConfigurationError(
      `Cross-chain route ${String(route.name)} executionMode must be bounded or providerManaged`,
    )
}

function routeSnapshot(route: CrossChainRoute): CrossChainRoute {
  return Object.freeze({
    ...route,
    quote: route.quote.bind(route),
    submit: route.submit.bind(route),
    status: route.status.bind(route),
  })
}

/** Whether a saved operation funds these payment terms between this funder's accounts. */
function matchesIntent(
  operation: CrossChainOperation,
  requirementKey: string,
  { sources, to }: Settings,
): boolean {
  const sameAccount = (account: EvmTokenAccount, expected: EvmTokenAccount) =>
    assetKey(account) === assetKey(expected) &&
    account.owner.toLowerCase() === expected.owner.toLowerCase()
  return (
    operation.requirementKey === requirementKey &&
    sources.some((source) => sameAccount(operation.request.from, source)) &&
    sameAccount(operation.request.to, to)
  )
}

function validGuarantees(
  quote: CrossChainQuote,
  request: CrossChainRequest,
  route: CrossChainRoute,
  limits: readonly AssetAmount[] | undefined,
): boolean {
  const { amountOut, minAmountOut, maxAmountIn, fees } = quote as Partial<BoundedCrossChainQuote>
  if (
    typeof amountOut !== 'bigint' ||
    typeof minAmountOut !== 'bigint' ||
    minAmountOut < request.amountOut ||
    amountOut < minAmountOut
  )
    return false
  // Estimates are saved like bounded quotes, so optional bounds must still be well-formed.
  if (route.executionMode === 'providerManaged')
    return (
      limits === undefined &&
      (fees === undefined || validFees(fees)) &&
      (maxAmountIn === undefined ||
        // Stryker disable next-line ArrayDeclaration: a non-fee entry has no provider kind, so withinParity filters it out
        (typeof maxAmountIn === 'bigint' && withinParity(maxAmountIn, fees ?? [], request)))
    )
  if (
    typeof maxAmountIn !== 'bigint' ||
    maxAmountIn < quote.amountIn ||
    maxAmountIn > addSlippage(quote.amountIn, request.maxSlippageBps) ||
    !validFees(fees)
  )
    return false
  const source = assetKey(request.from)
  return (
    fees.every(
      (fee) => !fee.includedInAmountIn || (assetKey(fee) === source && fee.amount <= maxAmountIn),
    ) && withinParity(maxAmountIn, fees, request)
  )
}

/**
 * Whether a same-currency maximum input stays within the output plus slippage, rounded up and
 * converted to the source decimals at parity, rounded up again, plus the provider fees the quote
 * declares inside its input. Currencies that differ have no rate, so nothing bounds them here.
 */
function withinParity(
  maxAmountIn: bigint,
  fees: readonly CrossChainFee[],
  request: CrossChainRequest,
): boolean {
  const { from, to } = request
  if (from.currency.toUpperCase() !== to.currency.toUpperCase()) return true
  const output = addSlippage(request.amountOut, request.maxSlippageBps)
  const scale = 10n ** BigInt(Math.abs(from.decimals - to.decimals))
  // Stryker disable next-line EqualityOperator: at equal decimals the scale is 1, so both branches return the output
  const parity = from.decimals >= to.decimals ? output * scale : (output + scale - 1n) / scale
  const source = assetKey(from)
  const declared = fees
    .filter((fee) => fee.kind === 'provider' && fee.includedInAmountIn && assetKey(fee) === source)
    .reduce((total, fee) => total + fee.amount, 0n)
  return maxAmountIn <= parity + declared
}

/**
 * The refusal for the first debited asset, the source first, whose maximum debit exceeds its
 * `maxFundingSpend` ceiling, or zero for an asset with none; undefined when every debit fits.
 */
function fundingLimitRefusal(
  quote: BoundedCrossChainQuote,
  request: CrossChainRequest,
  limits: readonly AssetAmount[],
): FundingLimitError | undefined {
  for (const debit of debitsOf(quote, request)) {
    const key = assetKey(debit)
    const limit = limits.find((entry) => assetKey(entry) === key)?.amount ?? 0n
    if (debit.amount > limit)
      return new FundingLimitError({
        network: debit.network,
        asset: debit.asset,
        required: debit.amount,
        limit,
      })
  }
  return undefined
}

/**
 * The most a quote debits of each asset, the source first: its maximum input, or its input for an
 * estimate without one, plus every fee outside the input.
 */
function debitsOf(quote: CrossChainQuote, request: CrossChainRequest): AssetAmount[] {
  const { maxAmountIn, fees } = quote as Partial<BoundedCrossChainQuote>
  const totals = new Map<string, AssetAmount>()
  for (const debit of [
    {
      network: request.from.network,
      asset: request.from.asset,
      amount: maxAmountIn ?? quote.amountIn,
    },
    ...(fees ?? []).filter((fee) => !fee.includedInAmountIn),
  ]) {
    const key = assetKey(debit)
    const total = totals.get(key)
    totals.set(key, {
      network: debit.network,
      asset: debit.asset,
      amount: (total?.amount ?? 0n) + debit.amount,
    })
  }
  return [...totals.values()]
}

function validFees(fees: unknown): fees is readonly CrossChainFee[] {
  return (
    Array.isArray(fees) &&
    fees.every(
      (fee: unknown) =>
        isRecord(fee) &&
        isText(fee.network) &&
        isText(fee.asset) &&
        typeof fee.amount === 'bigint' &&
        fee.amount >= 0n &&
        typeof fee.includedInAmountIn === 'boolean' &&
        (fee.kind === 'provider' || fee.kind === 'gas'),
    )
  )
}

async function readBalance(read: Settings['balance'], account: EvmTokenAccount): Promise<bigint> {
  const balance = await read(account)
  if (typeof balance !== 'bigint' || balance < 0n)
    throw new FundingError('Destination balance must be a non-negative bigint')
  return balance
}
