import { failureCause, settleConcurrent } from '../core/concurrent.js'
import { CrossChainRecoveryError, FundingError, NoRouteError } from '../core/errors.js'
import { immutableSnapshot } from '../core/immutable.js'
import { settleOperation } from '../core/lifecycle.js'
import { addSlippage, resolvePolicy, spendKey } from '../core/policy.js'
import { acquiredReceipt, availableReceipt } from '../core/receipt.js'
import { nowSeconds, untilDeadline, withTimeout } from '../core/time.js'
import { assertQuoteOptions, isEvmAddress, isPositive, isTokenDecimals } from '../core/validate.js'
import type { CrossChainFunder, CrossChainFundOptions, EvmAccount } from '../interfaces/evm.js'
import type { FundContext, FundingReceipt, PaymentPreparation } from '../interfaces/funder.js'
import type {
  BoundedCrossChainQuote,
  CrossChainOperation,
  CrossChainRoute,
  EstimatedCrossChainQuote,
} from '../interfaces/operation.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import type { FundingSpend, ResolvedPaymentPolicy } from '../interfaces/policy.js'
import type { CrossChainQuoteBase, CrossChainRequest } from '../interfaces/route.js'

const defaultConcurrency = 4
const defaultTimeoutMs = 10_000
const defaultPollIntervalMs = 1_000

/** Validated, frozen configuration shared by every operation of one funder. */
type Settings = Readonly<{
  from: EvmAccount
  to: EvmAccount
  routes: readonly CrossChainRoute[]
  store: CrossChainFundOptions['operations']
  balance: CrossChainFundOptions['balance']
  operationId: CrossChainFundOptions['id']
  concurrency: number
  timeoutMs: number
  pollIntervalMs: number
}>

/** One funding attempt after its identity and policy are fixed. */
type Attempt = Readonly<{
  requirement: PaymentRequirement
  requirementKey: string
  operationId: string
  policy: ResolvedPaymentPolicy
  deadline: number
  signal: AbortSignal
  /** Marks the point after which failures may leave a durable operation to reconcile. */
  onClaim(): void
}>

type Candidate = Readonly<{ quote: CrossChainQuoteBase; route: CrossChainRoute }>

/** Creates a funder that obtains an exact payment shortfall through trusted relay routes. */
export function crossChainFund(options: CrossChainFundOptions): CrossChainFunder {
  validateOptions(options)
  const settings: Settings = Object.freeze({
    from: accountSnapshot(options.from),
    to: accountSnapshot(options.to),
    routes: Object.freeze(options.routes.map(routeSnapshot)),
    store: options.operations,
    balance: options.balance,
    operationId: options.id,
    concurrency: options.concurrency ?? defaultConcurrency,
    timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
    pollIntervalMs: options.pollIntervalMs ?? defaultPollIntervalMs,
  })
  const { from, to } = settings

  const fund = async (
    requirement: PaymentRequirement,
    { policy, signal: outerSignal }: FundContext,
    operationIdFor: (requirementKey: string) => string,
  ): Promise<PaymentPreparation> => {
    outerSignal?.throwIfAborted()
    if (!matchesDestination(requirement, to))
      throw new FundingError('Relay destination does not match the selected payment')
    if (policy.sameCurrencyOnly && from.currency.toUpperCase() !== to.currency.toUpperCase())
      throw new NoRouteError('Relay source and destination currencies do not match')
    const requirementKey = requirementKeyOf(requirement)
    const operationId = operationIdFor(requirementKey)
    if (typeof operationId !== 'string' || !operationId.trim())
      throw new FundingError('Relay operation ID must be a non-empty string')
    outerSignal?.throwIfAborted()
    const deadline = nowSeconds() + policy.deadlineSeconds
    // An earlier attempt may have saved this operation, so failures stay ambiguous until the lookup
    // proves none exists. From then until a claim is attempted, nothing durable can exist.
    let ambiguous = true
    const onClaim = () => {
      ambiguous = true
    }
    return beforeDeadline(
      deadline,
      operationId,
      outerSignal,
      async (signal) => {
        const existing = await settings.store.get(operationId)
        if (existing)
          return Object.freeze({
            funding: await reconcile(
              settings,
              existing,
              [requirementKey, legacyRequirementKeyOf(requirement)],
              requirement.amount,
              signal,
            ),
          })
        ambiguous = false
        return acquire(settings, {
          requirement,
          requirementKey,
          operationId,
          policy,
          deadline,
          signal,
          onClaim,
        })
      },
      () => ambiguous,
    )
  }

  return Object.freeze({
    name: 'relay',
    supportsFundingSpend: true,
    async recover(operationId, recovery = {}) {
      const { deadlineSeconds } = resolvePolicy(
        recovery.deadlineSeconds === undefined ? {} : { deadlineSeconds: recovery.deadlineSeconds },
      )
      return beforeDeadline(
        nowSeconds() + deadlineSeconds,
        operationId,
        recovery.signal,
        async (signal) => {
          const operation = await settings.store.get(operationId)
          signal.throwIfAborted()
          if (!operation) throw new FundingError('Unknown funding operation')
          return reconcile(
            settings,
            operation,
            [operation.requirementKey],
            operation.request.amountOut,
            signal,
          )
        },
      )
    },
    async ensureBalance(topUp) {
      if (topUp.minimum < 0n || topUp.target < topUp.minimum || !topUp.operationId.trim())
        throw new FundingError('Invalid balance replenishment settings')
      topUp.signal?.throwIfAborted()
      // An existing operation must be reconciled even if an unrelated deposit raised the balance.
      const existing = await settings.store.get(topUp.operationId)
      if (!existing && (await readBalance(settings.balance, to)) >= topUp.minimum) return undefined
      const prepared = await fund(
        {
          protocol: 'funding',
          method: 'balance',
          intent: 'fund',
          network: to.network,
          asset: to.asset,
          amount: topUp.target,
        },
        { policy: resolvePolicy(topUp.policy), ...(topUp.signal ? { signal: topUp.signal } : {}) },
        () => topUp.operationId,
      )
      return prepared.funding
    },
    resolve(requirement) {
      if (!matchesDestination(requirement, to)) return undefined
      return Object.freeze({
        ...requirement,
        asset: to.asset,
        currency: to.currency,
        decimals: to.decimals,
      })
    },
    prepare(requirement, context) {
      return fund(requirement, context, settings.operationId)
    },
  })
}

/**
 * Waits for a saved operation without quoting or submitting, then independently confirms that the
 * destination holds at least `requiredBalance`.
 */
async function reconcile(
  settings: Settings,
  operation: CrossChainOperation,
  requirementKeys: readonly string[],
  requiredBalance: bigint,
  signal: AbortSignal,
): Promise<FundingReceipt> {
  assertOperation(operation, requirementKeys, settings.from, settings.to)
  const route = settings.routes.find((route) => route.name === operation.route)
  if (!route) throw new CrossChainRecoveryError(operation.id)
  const result = await settleOperation({
    operation,
    route,
    store: settings.store,
    signal,
    submit: false,
    pollIntervalMs: settings.pollIntervalMs,
  })
  if ((await readFundedBalance(settings.balance, settings.to, operation.id)) < requiredBalance)
    throw new CrossChainRecoveryError(operation.id)
  return acquiredReceipt({
    route,
    network: settings.to.network,
    assetIn: settings.from.asset,
    assetOut: settings.to.asset,
    amountOut: operation.request.amountOut,
    quotedAmountIn: operation.quote.amountIn,
    amountIn: result.amountIn,
    reference: result.reference,
  })
}

/** Quotes every route for the destination shortfall, then claims and settles the cheapest. */
async function acquire(settings: Settings, attempt: Attempt): Promise<PaymentPreparation> {
  const { from, to } = settings
  const { requirement, operationId, policy, signal } = attempt
  const balance = await readBalance(settings.balance, to)
  signal.throwIfAborted()
  if (balance >= requirement.amount)
    return Object.freeze({ funding: availableReceipt(to.network, to.asset, requirement.amount) })
  const amountOut = requirement.amount - balance
  const request: CrossChainRequest = Object.freeze({
    amountOut,
    deadline: attempt.deadline,
    from,
    maxSlippageBps: policy.maxSlippageBps,
    id: operationId,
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
    quote: selected.quote as BoundedCrossChainQuote | EstimatedCrossChainQuote,
  })
  attempt.onClaim()
  let claimed: boolean
  try {
    claimed = await settings.store.claim(operation)
  } catch (cause) {
    // The write may have landed even though it reported failure.
    throw new CrossChainRecoveryError(operationId, { cause })
  }
  if (!claimed) throw new CrossChainRecoveryError(operationId)
  const result = await settleOperation({
    operation,
    route: selected.route,
    store: settings.store,
    signal,
    submit: true,
    pollIntervalMs: settings.pollIntervalMs,
  })
  signal.throwIfAborted()
  if ((await readFundedBalance(settings.balance, to, operationId)) < requirement.amount)
    throw new CrossChainRecoveryError(operationId, {
      message: `Relay confirmation did not acquire the required balance; reconcile operation ${operationId} before retrying`,
    })
  return Object.freeze({
    funding: acquiredReceipt({
      route: selected.route,
      network: to.network,
      assetIn: from.asset,
      assetOut: to.asset,
      amountOut,
      quotedAmountIn: selected.quote.amountIn,
      amountIn: result.amountIn,
      reference: result.reference,
    }),
  })
}

async function selectQuote(
  settings: Settings,
  request: CrossChainRequest,
  limits: readonly FundingSpend[] | undefined,
): Promise<Candidate> {
  const { results, failures } = await settleConcurrent(
    settings.routes,
    settings.concurrency,
    async (route): Promise<Candidate | undefined> => {
      request.signal.throwIfAborted()
      const quote = immutableSnapshot(await quoteRoute(route, request, settings.timeoutMs))
      return validQuote(quote, request) && validGuarantees(quote, request, route, limits)
        ? { quote, route }
        : undefined
    },
  )
  const selected = results
    .filter(({ quote }) => validQuote(quote, request))
    .sort((left, right) => compareQuotes(left.quote, right.quote))[0]
  if (!selected)
    throw new NoRouteError('No trusted relay can fund the payment', {
      cause: failureCause(failures, 'Relay quote failures'),
    })
  return selected
}

function validQuote(quote: CrossChainQuoteBase, request: CrossChainRequest): boolean {
  return (
    typeof quote.amountIn === 'bigint' &&
    typeof quote.reference === 'string' &&
    quote.amountIn > 0n &&
    quote.reference.length > 0 &&
    (quote.expiresAt === undefined || Number.isSafeInteger(quote.expiresAt)) &&
    Math.min(quote.expiresAt ?? request.deadline, request.deadline) > nowSeconds()
  )
}

function quoteRoute(
  route: CrossChainRoute,
  request: CrossChainRequest,
  timeoutMs: number,
): Promise<CrossChainQuoteBase> {
  return withTimeout(async (signal) => route.quote(Object.freeze({ ...request, signal })), {
    milliseconds: Math.min(timeoutMs, untilDeadline(request.deadline)),
    signal: request.signal,
    timeoutError: () => new FundingError(`Relay route ${route.name} quote timed out`),
  })
}

function compareQuotes(left: CrossChainQuoteBase, right: CrossChainQuoteBase): number {
  return left.amountIn < right.amountIn ? -1 : left.amountIn > right.amountIn ? 1 : 0
}

/**
 * Bounds funding work by its deadline. Once an operation may exist durably, expiry and cancellation
 * raise CrossChainRecoveryError so the caller reconciles instead of retrying blindly.
 */
function beforeDeadline<result>(
  deadline: number,
  operationId: string,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<result>,
  ambiguous: () => boolean = () => true,
): Promise<result> {
  return withTimeout(run, {
    milliseconds: untilDeadline(deadline),
    signal,
    timeoutError: () =>
      ambiguous()
        ? new CrossChainRecoveryError(operationId, {
            message: `Relay funding timed out; reconcile operation ${operationId} before retrying`,
          })
        : new FundingError('Relay funding timed out before submission'),
    abortError: (cause) =>
      ambiguous() ? new CrossChainRecoveryError(operationId, { cause }) : cause,
  })
}

function matchesDestination(requirement: PaymentRequirement, to: EvmAccount): boolean {
  return (
    requirement.network === to.network && requirement.asset.toLowerCase() === to.asset.toLowerCase()
  )
}

/**
 * Colon-delimited key written by earlier development builds. Accepted only to reconcile records that
 * already use it; new operations use the unambiguous {@link requirementKeyOf}.
 */
function legacyRequirementKeyOf(requirement: PaymentRequirement): string {
  return [
    requirement.protocol,
    requirement.method,
    requirement.network,
    requirement.asset.toLowerCase(),
    requirement.amount,
    requirement.recipient ?? '',
    requirement.resource ?? '',
  ].join(':')
}

/** Encodes payment terms unambiguously; network and resource values themselves contain colons. */
function requirementKeyOf(requirement: PaymentRequirement): string {
  return JSON.stringify([
    requirement.protocol,
    requirement.method,
    requirement.network,
    requirement.asset.toLowerCase(),
    requirement.amount.toString(),
    requirement.recipient ?? null,
    requirement.resource ?? null,
  ])
}

function validateOptions(options: CrossChainFundOptions): void {
  if (typeof options.id !== 'function')
    throw new FundingError('A stable operation ID resolver is required')
  if (!options.operations) throw new FundingError('A durable operation store is required')
  if (options.pollIntervalMs !== undefined && !isPositive(options.pollIntervalMs))
    throw new FundingError('pollIntervalMs must be positive')
  if (options.routes.length === 0)
    throw new FundingError('At least one trusted relay route is required')
  assertQuoteOptions(options)
  const names = new Set<string>()
  for (const route of options.routes) {
    if (typeof route.name !== 'string' || !route.name.trim())
      throw new FundingError('Relay route name must be a non-empty string')
    if (names.has(route.name)) throw new FundingError(`Duplicate relay route: ${route.name}`)
    names.add(route.name)
  }
}

function accountSnapshot(account: EvmAccount): EvmAccount {
  if (!Number.isSafeInteger(account.chainId) || account.chainId <= 0)
    throw new FundingError('Funding account chainId must be a positive safe integer')
  if (account.network !== `eip155:${account.chainId}`)
    throw new FundingError('Funding account network must match chainId')
  if (!isEvmAddress(account.account) || !isEvmAddress(account.asset))
    throw new FundingError('Funding account and asset must be EVM addresses')
  if (typeof account.currency !== 'string' || !account.currency.trim())
    throw new FundingError('Funding account currency must be a non-empty string')
  if (!isTokenDecimals(account.decimals))
    throw new FundingError('Funding account decimals must be an integer from 0 to 255')
  return Object.freeze({ ...account })
}

function routeSnapshot(route: CrossChainRoute): CrossChainRoute {
  if (route.executionMode === 'provider-managed')
    return Object.freeze({
      ...route,
      quote: route.quote.bind(route),
      submit: route.submit.bind(route),
      status: route.status.bind(route),
    })
  return Object.freeze({
    ...route,
    quote: route.quote.bind(route),
    submit: route.submit.bind(route),
    status: route.status.bind(route),
  })
}

function assertOperation(
  operation: CrossChainOperation,
  keys: readonly string[],
  from: EvmAccount,
  to: EvmAccount,
): void {
  const sameAccount = (account: EvmAccount, expected: EvmAccount) =>
    account.network === expected.network &&
    account.asset.toLowerCase() === expected.asset.toLowerCase() &&
    account.account.toLowerCase() === expected.account.toLowerCase()
  if (
    !keys.includes(operation.requirementKey) ||
    !sameAccount(operation.request.from, from) ||
    !sameAccount(operation.request.to, to)
  )
    throw new FundingError('Operation ID belongs to a different funding intent')
}

function validGuarantees(
  quote: CrossChainQuoteBase,
  request: CrossChainRequest,
  route: CrossChainRoute,
  limits: readonly FundingSpend[] | undefined,
): boolean {
  const value = quote as Partial<EstimatedCrossChainQuote>
  if (route.executionMode === 'provider-managed')
    return (
      limits === undefined &&
      typeof value.amountOut === 'bigint' &&
      typeof value.minAmountOut === 'bigint' &&
      value.minAmountOut >= request.amountOut &&
      value.amountOut >= value.minAmountOut &&
      Number.isSafeInteger(value.expiresAt)
    )
  const guaranteed = quote as Partial<BoundedCrossChainQuote>
  if (
    typeof guaranteed.amountOut !== 'bigint' ||
    typeof guaranteed.minAmountOut !== 'bigint' ||
    guaranteed.minAmountOut < request.amountOut ||
    guaranteed.amountOut < guaranteed.minAmountOut ||
    typeof guaranteed.maxAmountIn !== 'bigint' ||
    guaranteed.maxAmountIn < quote.amountIn ||
    guaranteed.maxAmountIn > addSlippage(quote.amountIn, request.maxSlippageBps) ||
    !Number.isSafeInteger(guaranteed.expiresAt) ||
    !Array.isArray(guaranteed.fees)
  )
    return false
  const spend: FundingSpend[] = [
    { network: request.from.network, asset: request.from.asset, amount: guaranteed.maxAmountIn },
  ]
  for (const fee of guaranteed.fees) {
    if (
      !fee.network ||
      !fee.asset ||
      typeof fee.amount !== 'bigint' ||
      fee.amount < 0n ||
      typeof fee.includedInAmountIn !== 'boolean' ||
      !['provider', 'gas'].includes(fee.kind)
    )
      return false
    if (fee.includedInAmountIn) {
      if (
        fee.network !== request.from.network ||
        fee.asset.toLowerCase() !== request.from.asset.toLowerCase() ||
        fee.amount > guaranteed.maxAmountIn
      )
        return false
    } else spend.push(fee)
  }
  if (!limits) return true
  const totals = new Map<string, bigint>()
  for (const debit of spend)
    totals.set(spendKey(debit), (totals.get(spendKey(debit)) ?? 0n) + debit.amount)
  return [...totals].every(([key, amount]) =>
    limits.some((limit) => spendKey(limit) === key && amount <= limit.amount),
  )
}

async function readBalance(read: Settings['balance'], account: EvmAccount): Promise<bigint> {
  const balance = await read(account)
  if (typeof balance !== 'bigint' || balance < 0n)
    throw new FundingError('Destination balance must be a non-negative bigint')
  return balance
}

async function readFundedBalance(
  read: Settings['balance'],
  account: EvmAccount,
  operationId: string,
): Promise<bigint> {
  try {
    return await readBalance(read, account)
  } catch (cause) {
    throw new CrossChainRecoveryError(operationId, { cause })
  }
}
