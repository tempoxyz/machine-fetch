import { mapConcurrent } from '../core/concurrent.js'
import { CrossChainRecoveryError, FundingError, NoRouteError } from '../core/errors.js'
import { immutableSnapshot } from '../core/immutable.js'
import { settleOperation } from '../core/lifecycle.js'
import { resolvePolicy } from '../core/policy.js'
import type { CrossChainFunder, CrossChainFundOptions, EvmAccount } from '../interfaces/evm.js'
import type {
  BoundedCrossChainQuote,
  CrossChainOperation,
  CrossChainRoute,
  EstimatedCrossChainQuote,
} from '../interfaces/operation.js'
import type { FundingSpend } from '../interfaces/policy.js'
import type {
  CrossChainQuoteBase,
  CrossChainRequest,
  CrossChainResult,
} from '../interfaces/route.js'

const defaultConcurrency = 4
const defaultTimeoutMs = 10_000

/** Creates a funder that obtains an exact payment shortfall through trusted relay routes. */
export function crossChainFund(options: CrossChainFundOptions): CrossChainFunder {
  options = Object.freeze({ ...options })
  validateOptions(options)
  const from = accountSnapshot(options.from)
  const to = accountSnapshot(options.to)
  const routes = Object.freeze(options.routes.map(routeSnapshot))
  const concurrency = options.concurrency ?? defaultConcurrency
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs
  const store = options.operations
  const pollIntervalMs = options.pollIntervalMs ?? 1000
  return Object.freeze({
    name: 'relay',
    supportsFundingSpend: true,
    async recover(operationId, recovery = {}) {
      const policy = resolvePolicy({ deadlineSeconds: recovery.deadlineSeconds ?? 30 })
      return beforeDeadline(
        nowSeconds() + policy.deadlineSeconds,
        operationId,
        recovery.signal,
        async (signal) => {
          if (signal.aborted)
            throw new CrossChainRecoveryError(operationId, { cause: signal.reason })
          const operation = await store.get(operationId)
          signal.throwIfAborted()
          if (!operation) throw new FundingError('Unknown funding operation')
          assertOperation(operation, operation.requirementKey, from, to)
          const route = routes.find((route) => route.name === operation.route)
          if (!route) throw new CrossChainRecoveryError(operationId)
          const result = await settleOperation({
            operation,
            route,
            store,
            signal,
            submit: false,
            pollIntervalMs,
          })
          if (
            (await readFundedBalance(options.balance, to, operationId)) <
            operation.request.amountOut
          )
            throw new CrossChainRecoveryError(operationId)
          return {
            route: route.name,
            status: 'acquired',
            network: to.network,
            assetIn: from.asset,
            amountIn: result.amountIn ?? operation.quote.amountIn,
            ...(route.executionMode === 'provider-managed'
              ? { estimatedAmountIn: operation.quote.amountIn }
              : {}),
            assetOut: to.asset,
            amountOut: operation.request.amountOut,
            reference: result.reference,
          }
        },
      )
    },
    async ensureBalance(topUp) {
      if (topUp.minimum < 0n || topUp.target < topUp.minimum || !topUp.operationId.trim())
        throw new FundingError('Invalid balance replenishment settings')
      topUp.signal?.throwIfAborted()
      // An existing operation must be reconciled even if an unrelated deposit raised the balance.
      const existing = await store.get(topUp.operationId)
      if (!existing && (await readBalance(options.balance, to)) >= topUp.minimum) return undefined
      const prepared = await crossChainFund({
        ...options,
        from,
        to,
        routes,
        id: () => topUp.operationId,
      }).prepare(
        {
          protocol: 'funding',
          method: 'balance',
          intent: 'fund',
          network: to.network,
          asset: to.asset,
          amount: topUp.target,
        },
        { policy: resolvePolicy(topUp.policy), ...(topUp.signal ? { signal: topUp.signal } : {}) },
      )
      return prepared?.funding
    },
    resolve(requirement) {
      if (
        requirement.network !== to.network ||
        requirement.asset.toLowerCase() !== to.asset.toLowerCase()
      )
        return undefined
      return Object.freeze({
        ...requirement,
        asset: to.asset,
        currency: to.currency,
        decimals: to.decimals,
      })
    },
    async prepare(requirement, { policy, signal: outerSignal }) {
      outerSignal?.throwIfAborted()
      if (
        requirement.network !== to.network ||
        requirement.asset.toLowerCase() !== to.asset.toLowerCase()
      )
        throw new FundingError('Relay destination does not match the selected payment')
      if (policy.sameCurrencyOnly && from.currency.toUpperCase() !== to.currency.toUpperCase())
        throw new NoRouteError('Relay source and destination currencies do not match')

      const requirementKey = [
        requirement.protocol,
        requirement.method,
        requirement.network,
        requirement.asset.toLowerCase(),
        requirement.amount,
        requirement.recipient ?? '',
        requirement.resource ?? '',
      ].join(':')
      const operationId = options.id(requirementKey)
      if (typeof operationId !== 'string' || !operationId.trim())
        throw new FundingError('Relay operation ID must be a non-empty string')
      const deadline = nowSeconds() + policy.deadlineSeconds

      return beforeDeadline(deadline, operationId, outerSignal, async (signal) => {
        const existing = await store.get(operationId)
        if (existing) {
          assertOperation(existing, requirementKey, from, to)
          const route = routes.find((route) => route.name === existing.route)
          if (!route) throw new CrossChainRecoveryError(operationId)
          const result = await settleOperation({
            operation: existing,
            route,
            store,
            signal,
            submit: false,
            pollIntervalMs,
          })
          const balance = await readFundedBalance(options.balance, to, operationId)
          if (balance < requirement.amount) throw new CrossChainRecoveryError(operationId)
          return {
            funding: {
              route: route.name,
              status: 'acquired' as const,
              network: to.network,
              assetIn: from.asset,
              amountIn: result.amountIn ?? existing.quote.amountIn,
              ...(route.executionMode === 'provider-managed'
                ? { estimatedAmountIn: existing.quote.amountIn }
                : {}),
              assetOut: to.asset,
              amountOut: existing.request.amountOut,
              reference: result.reference,
            },
          }
        }
        const balance = await readBalance(options.balance, to)
        signal.throwIfAborted()
        if (balance >= requirement.amount)
          return Object.freeze({
            funding: Object.freeze({
              status: 'available' as const,
              network: to.network,
              assetOut: to.asset,
              amountOut: requirement.amount,
            }),
          })
        const amountOut = requirement.amount - balance
        const failures: unknown[] = []
        const request: CrossChainRequest = Object.freeze({
          amountOut,
          deadline,
          from,
          maxSlippageBps: policy.maxSlippageBps,
          id: operationId,
          signal,
          to,
        })
        const candidates = (
          await mapConcurrent(routes, concurrency, async (route) => {
            try {
              signal.throwIfAborted()
              const quoted = await quoteRoute(route, request, timeoutMs)
              const quote = immutableSnapshot(quoted)
              return validQuote(quote, request) &&
                validGuarantees(quote, request, route, policy.maxFundingSpend)
                ? { quote, route }
                : undefined
            } catch (cause) {
              failures.push(cause)
              return undefined
            }
          })
        ).filter(
          (
            candidate,
          ): candidate is Readonly<{
            quote: CrossChainQuoteBase
            route: CrossChainRoute
          }> => candidate !== undefined,
        )
        const liveCandidates = candidates.filter(({ quote }) => validQuote(quote, request))
        const selected = liveCandidates.sort((left, right) =>
          compareQuotes(left.quote, right.quote),
        )[0]
        if (!selected)
          throw new NoRouteError('No trusted relay can fund the payment', {
            cause:
              failures.length === 1
                ? failures[0]
                : failures.length > 1
                  ? new AggregateError(failures, 'Relay quote failures')
                  : undefined,
          })

        let result: CrossChainResult
        try {
          signal.throwIfAborted()
          const { signal: _signal, ...savedRequest } = request
          const operation: CrossChainOperation = immutableSnapshot({
            id: operationId,
            route: selected.route.name,
            requirementKey,
            request: savedRequest,
            quote: selected.quote as BoundedCrossChainQuote | EstimatedCrossChainQuote,
          })
          const claimed = await store.claim(operation)
          if (!claimed) throw new CrossChainRecoveryError(operationId)
          result = await settleOperation({
            operation,
            route: selected.route,
            store,
            signal,
            submit: true,
            pollIntervalMs,
          })
        } catch (cause) {
          if (cause instanceof CrossChainRecoveryError) throw cause
          throw new CrossChainRecoveryError(operationId, { cause })
        }
        signal.throwIfAborted()
        const fundedBalance = await readFundedBalance(options.balance, to, operationId)
        if (fundedBalance < requirement.amount)
          throw new CrossChainRecoveryError(operationId, {
            message: `Relay confirmation did not acquire the required balance; reconcile operation ${operationId} before retrying`,
          })
        return Object.freeze({
          funding: Object.freeze({
            route: selected.route.name,
            status: 'acquired',
            network: to.network,
            assetIn: from.asset,
            amountIn: result.amountIn ?? selected.quote.amountIn,
            ...(selected.route.executionMode === 'provider-managed'
              ? { estimatedAmountIn: selected.quote.amountIn }
              : {}),
            assetOut: to.asset,
            amountOut,
            reference: result.reference,
          }),
        })
      })
    },
  })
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

async function quoteRoute(
  route: CrossChainRoute,
  request: CrossChainRequest,
  timeoutMs: number,
): Promise<CrossChainQuoteBase> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  request.signal.addEventListener('abort', abort, { once: true })
  const routeRequest = Object.freeze({ ...request, signal: controller.signal })
  const timeoutMilliseconds = Math.max(
    0,
    Math.min(timeoutMs, request.deadline * 1_000 - Date.now()),
  )
  let rejectTimeout!: (error: Error) => void
  const timedOut = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject
  })
  const timeout = setTimeout(() => {
    controller.abort()
    rejectTimeout(new FundingError(`Relay route ${route.name} quote timed out`))
  }, timeoutMilliseconds)
  try {
    return await Promise.race([route.quote(routeRequest), timedOut])
  } finally {
    clearTimeout(timeout)
    request.signal.removeEventListener('abort', abort)
  }
}

function compareQuotes(left: CrossChainQuoteBase, right: CrossChainQuoteBase): number {
  return left.amountIn < right.amountIn ? -1 : left.amountIn > right.amountIn ? 1 : 0
}

async function beforeDeadline<result>(
  deadline: number,
  operationId: string,
  outerSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<result>,
): Promise<result> {
  const controller = new AbortController()
  let rejectExpired!: (error: Error) => void
  const expired = new Promise<never>((_resolve, reject) => {
    rejectExpired = reject
  })
  const abort = () => {
    controller.abort(outerSignal?.reason)
    rejectExpired(new CrossChainRecoveryError(operationId, { cause: outerSignal?.reason }))
  }
  outerSignal?.addEventListener('abort', abort, { once: true })
  if (outerSignal?.aborted) abort()
  const timeout = setTimeout(
    () => {
      controller.abort()
      rejectExpired(
        new CrossChainRecoveryError(operationId, {
          message: `Relay funding timed out; reconcile operation ${operationId} before retrying`,
        }),
      )
    },
    Math.max(0, deadline * 1_000 - Date.now()),
  )
  try {
    return await Promise.race([run(controller.signal), expired])
  } finally {
    clearTimeout(timeout)
    outerSignal?.removeEventListener('abort', abort)
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1_000)
}

function validateOptions(options: CrossChainFundOptions): void {
  if (typeof options.id !== 'function')
    throw new FundingError('A stable operation ID resolver is required')
  if (!options.operations) throw new FundingError('A durable operation store is required')
  if (
    options.pollIntervalMs !== undefined &&
    (!Number.isFinite(options.pollIntervalMs) || options.pollIntervalMs <= 0)
  )
    throw new FundingError('pollIntervalMs must be positive')
  if (options.routes.length === 0)
    throw new FundingError('At least one trusted relay route is required')
  if (
    options.concurrency !== undefined &&
    (!Number.isInteger(options.concurrency) || options.concurrency <= 0)
  )
    throw new FundingError('concurrency must be a positive integer')
  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
  )
    throw new FundingError('timeoutMs must be a positive number')
  const names = new Set<string>()
  for (const route of options.routes) {
    if (typeof route.name !== 'string' || !route.name.trim())
      throw new FundingError('Relay route name must be a non-empty string')
    if (names.has(route.name)) throw new FundingError(`Duplicate relay route: ${route.name}`)
    names.add(route.name)
  }
  accountSnapshot(options.from)
  accountSnapshot(options.to)
}

function accountSnapshot(account: EvmAccount): EvmAccount {
  if (!Number.isSafeInteger(account.chainId) || account.chainId <= 0)
    throw new FundingError('Funding account chainId must be a positive safe integer')
  if (account.network !== `eip155:${account.chainId}`)
    throw new FundingError('Funding account network must match chainId')
  if (!/^0x[\da-f]{40}$/i.test(account.account) || !/^0x[\da-f]{40}$/i.test(account.asset))
    throw new FundingError('Funding account and asset must be EVM addresses')
  if (typeof account.currency !== 'string' || !account.currency.trim())
    throw new FundingError('Funding account currency must be a non-empty string')
  if (!Number.isSafeInteger(account.decimals) || account.decimals < 0 || account.decimals > 255)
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
  key: string,
  from: EvmAccount,
  to: EvmAccount,
): void {
  if (
    operation.requirementKey !== key ||
    [operation.request.from, operation.request.to].some((account, index) => {
      const expected = index === 0 ? from : to
      return (
        account.network !== expected.network ||
        account.asset.toLowerCase() !== expected.asset.toLowerCase() ||
        account.account.toLowerCase() !== expected.account.toLowerCase()
      )
    })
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
    guaranteed.maxAmountIn >
      (quote.amountIn * BigInt(10000 + request.maxSlippageBps) + 9999n) / 10000n ||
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
  for (const debit of spend) {
    const key = `${debit.network}:${debit.asset.toLowerCase()}`
    totals.set(key, (totals.get(key) ?? 0n) + debit.amount)
  }
  return [...totals].every(([key, amount]) =>
    limits.some(
      (limit) => `${limit.network}:${limit.asset.toLowerCase()}` === key && amount <= limit.amount,
    ),
  )
}

async function readBalance(
  read: CrossChainFundOptions['balance'],
  account: EvmAccount,
): Promise<bigint> {
  const balance = await read(account)
  if (typeof balance !== 'bigint' || balance < 0n)
    throw new FundingError('Destination balance must be a non-negative bigint')
  return balance
}

async function readFundedBalance(
  read: CrossChainFundOptions['balance'],
  account: EvmAccount,
  operationId: string,
): Promise<bigint> {
  try {
    return await readBalance(read, account)
  } catch (cause) {
    throw new CrossChainRecoveryError(operationId, { cause })
  }
}
