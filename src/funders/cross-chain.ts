import { failureCause, settleConcurrent } from '../core/concurrent.js'
import {
  FundingError,
  FundingLimitError,
  InvalidConfigurationError,
  NoRouteError,
} from '../core/errors.js'
import { immutableSnapshot } from '../core/immutable.js'
import {
  addSlippage,
  assertDeadlineSeconds,
  resolvePolicy,
  withDefaultDeadline,
} from '../core/policy.js'
import { acquiredReceipt, availableReceipt } from '../core/receipt.js'
import { neverAborted, nowSeconds, sleep, untilDeadline, withTimeout } from '../core/time.js'
import {
  assertQuoteOptions,
  assetKey,
  canonicalIdentifier,
  isEvmAddress,
  isPayer,
  isPositive,
  isRecord,
  isTokenDecimals,
} from '../core/validate.js'
import type {
  BoundedCrossChainQuote,
  CrossChainFee,
  CrossChainFunder,
  CrossChainFunderOptions,
  CrossChainOperation,
  CrossChainQuote,
  CrossChainRequest,
  CrossChainRoute,
  DeliveredReader,
  EvmTokenAccount,
} from '../interfaces/cross-chain.js'
import type { AcquiredReceipt, PaymentPreparation } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import type { AssetAmount, ResolvedPaymentPolicy } from '../interfaces/policy.js'
import { recoveryError, type Settlement, settleOperation } from './operation.js'

const defaultConcurrency = 4
const defaultTimeoutMs = 10_000
const defaultPollIntervalMs = 1_000
/** Bridges routinely take tens of seconds to deliver, well past the 30-second policy default. */
const defaultDeadlineSeconds = 300

/** Validated, frozen configuration shared by every operation of one funder. */
type Settings = Readonly<{
  from: EvmTokenAccount
  to: EvmTokenAccount
  routes: readonly CrossChainRoute[]
  store: CrossChainFunderOptions['operations']
  balance(account: EvmTokenAccount): bigint | Promise<bigint>
  delivered: DeliveredReader | undefined
  concurrency: number
  timeoutMs: number
  pollIntervalMs: number
  deadlineSeconds: number
}>

/** One funding operation after its identity and policy are fixed. */
type Attempt = Readonly<{
  requirement: PaymentRequirement
  requirementKey: string
  operationId: string
  policy: ResolvedPaymentPolicy
  deadline: number
  signal: AbortSignal
  deferral: Deferral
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

type Candidate = Readonly<{ quote: CrossChainQuote; route: CrossChainRoute }>

/**
 * Creates a funder that obtains an exact payment shortfall through trusted cross-chain routes.
 * Payment funding uses the request's operation ID as its durable operation ID.
 */
export function crossChainFunder(options: CrossChainFunderOptions): CrossChainFunder {
  const settings = settingsOf(options)
  const { from, to } = settings

  const fund = async (
    requirement: PaymentRequirement,
    policy: ResolvedPaymentPolicy,
    operationId: string,
    outerSignal: AbortSignal,
  ): Promise<PaymentPreparation> => {
    outerSignal.throwIfAborted()
    if (!matchesDestination(requirement, to))
      throw new InvalidConfigurationError(
        'Cross-chain destination does not match the selected payment',
      )
    if (policy.sameCurrencyOnly && from.currency.toUpperCase() !== to.currency.toUpperCase())
      throw new NoRouteError('Cross-chain source and destination currencies do not match')
    assertOperationId(operationId)
    const requirementKey = requirementKeyOf(requirement)
    const deadline = nowSeconds() + policy.deadlineSeconds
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
      })
    })
  }

  return Object.freeze({
    name: 'cross-chain',
    enforcesFundingSpend: true,
    defaultDeadlineSeconds: settings.deadlineSeconds,
    async recover(operationId, recovery = {}) {
      assertOperationId(operationId)
      const { deadlineSeconds } = resolvePolicy({
        deadlineSeconds: recovery.deadlineSeconds ?? settings.deadlineSeconds,
      })
      const deadline = nowSeconds() + deadlineSeconds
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
      const policy = withDefaultDeadline(resolvePolicy(topUp), settings.deadlineSeconds)
      const signal = topUp.signal ?? neverAborted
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
      const policy = withDefaultDeadline(context.policy, settings.deadlineSeconds)
      return fund(requirement, policy, context.operationId, context.signal)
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
  assertOperation(operation, requirementKey, settings)
  const route = settings.routes.find((route) => route.name === operation.route)
  if (!route) throw recoveryError(operation.id, operation.reference)
  const settlement = await settleOperation({
    operation,
    route,
    store: settings.store,
    signal,
    submit: false,
    pollIntervalMs: settings.pollIntervalMs,
  })
  return confirm(settings, { ...bounds, operation, settlement })
}

/** Quotes every route for the destination shortfall, then claims and settles the cheapest. */
async function acquire(settings: Settings, attempt: Attempt): Promise<PaymentPreparation> {
  const { from, to } = settings
  const { requirement, operationId, policy, signal, deferral } = attempt
  const balance = await readBalance(settings.balance, to)
  if (balance >= requirement.amount)
    return Object.freeze({ funding: availableReceipt(to.network, to.asset, requirement.amount) })
  const request: CrossChainRequest = Object.freeze({
    amountOut: requirement.amount - balance,
    deadline: attempt.deadline,
    from,
    maxSlippageBps: policy.maxSlippageBps,
    operationId,
    signal,
    to,
  })
  const selected = await selectQuote(settings, request, policy.maxFundingSpend)
  signal.throwIfAborted()
  const { signal: _signal, ...savedRequest } = request
  const operation: CrossChainOperation = immutableSnapshot({
    id: operationId,
    route: selected.route.name,
    requirementKey: attempt.requirementKey,
    request: savedRequest,
    quote: selected.quote,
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
  return Object.freeze({
    funding: await confirm(settings, {
      operation,
      settlement,
      requiredBalance: requirement.amount,
      deadline: attempt.deadline,
      signal,
      acceptDelivery: false,
    }),
  })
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
  const { from, to } = settings
  const { operation, settlement, requiredBalance, deadline, signal } = confirmation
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

async function selectQuote(
  settings: Settings,
  request: CrossChainRequest,
  limits: readonly AssetAmount[] | undefined,
): Promise<Candidate> {
  const { results, failures } = await settleConcurrent(
    settings.routes,
    settings.concurrency,
    async (route): Promise<Candidate | undefined> => {
      const quote: unknown = immutableSnapshot(await quoteRoute(route, request, settings.timeoutMs))
      if (!validQuote(quote, request) || !validGuarantees(quote, request, route, limits))
        return undefined
      // A quote over a ceiling is reported, so the caller can learn what raising it would allow.
      const refusal =
        limits && fundingLimitRefusal(quote as BoundedCrossChainQuote, request, limits)
      if (refusal) throw refusal
      return { quote, route }
    },
  )
  // Quotes may expire while slower routes finish. The first configured route wins ties.
  const selected = results
    .filter(({ quote }) => validQuote(quote, request))
    .map((candidate) => ({ candidate, cost: sourceCost(candidate.quote, request) }))
    .reduce<{ candidate: Candidate; cost: bigint } | undefined>(
      (best, next) => (!best || next.cost < best.cost ? next : best),
      undefined,
    )?.candidate
  if (!selected)
    throw new NoRouteError('No trusted cross-chain route can fund the payment', {
      cause: failureCause(failures, 'Cross-chain quote failures'),
    })
  return selected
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
    Math.min(quote.expiresAt as number, request.deadline) > nowSeconds()
  )
}

function quoteRoute(
  route: CrossChainRoute,
  request: CrossChainRequest,
  timeoutMs: number,
): Promise<CrossChainQuote> {
  return withTimeout(async (signal) => route.quote(Object.freeze({ ...request, signal })), {
    milliseconds: Math.min(timeoutMs, untilDeadline(request.deadline)),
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
  const cancel = outer ?? neverAborted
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

/** Encodes payment terms unambiguously; network and resource values themselves contain colons. */
function requirementKeyOf(requirement: PaymentRequirement): string {
  const { network } = requirement
  return JSON.stringify([
    requirement.protocol,
    requirement.method,
    requirement.intent,
    network,
    canonicalIdentifier(network, requirement.asset),
    requirement.amount.toString(),
    canonicalIdentifier(network, requirement.recipient) ?? null,
    requirement.resource ?? null,
  ])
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
  if (options.deadlineSeconds !== undefined)
    assertDeadlineSeconds(options.deadlineSeconds, 'deadlineSeconds')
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
  return Object.freeze({
    from: accountSnapshot(options.from),
    to: accountSnapshot(options.to),
    routes: Object.freeze(routes.map(routeSnapshot)),
    store,
    balance,
    delivered,
    concurrency: options.concurrency ?? defaultConcurrency,
    timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
    pollIntervalMs: options.pollIntervalMs ?? defaultPollIntervalMs,
    deadlineSeconds: options.deadlineSeconds ?? defaultDeadlineSeconds,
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

function routeSnapshot(route: CrossChainRoute): CrossChainRoute {
  return Object.freeze({
    ...route,
    quote: route.quote.bind(route),
    submit: route.submit.bind(route),
    status: route.status.bind(route),
  })
}

function assertOperation(
  operation: CrossChainOperation,
  requirementKey: string,
  { from, to }: Settings,
): void {
  const sameAccount = (account: EvmTokenAccount, expected: EvmTokenAccount) =>
    assetKey(account) === assetKey(expected) &&
    account.owner.toLowerCase() === expected.owner.toLowerCase()
  if (
    operation.requirementKey !== requirementKey ||
    !sameAccount(operation.request.from, from) ||
    !sameAccount(operation.request.to, to)
  )
    throw new InvalidConfigurationError('Operation ID belongs to a different funding intent')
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
  if (route.executionMode === 'provider-managed')
    return (
      limits === undefined &&
      (fees === undefined || validFees(fees)) &&
      (maxAmountIn === undefined ||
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
  const totals = new Map<string, AssetAmount>()
  for (const debit of [
    { network: request.from.network, asset: request.from.asset, amount: quote.maxAmountIn },
    ...quote.fees.filter((fee) => !fee.includedInAmountIn),
  ]) {
    const key = assetKey(debit)
    const total = totals.get(key)
    totals.set(key, { ...debit, amount: (total?.amount ?? 0n) + debit.amount })
  }
  for (const [key, debit] of totals) {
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

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}
