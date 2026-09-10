import { FundingError, NoRouteError, RelayReconciliationError } from './errors.js'
import type { EvmAccount } from './presets.js'
import type { Funder, MaybePromise } from './types.js'

/** Inputs shared by every quote for one exact-output relay operation. */
export type RelayRequest = Readonly<{
  amountOut: bigint
  deadline: number
  from: EvmAccount
  maxSlippageBps: number
  id: string
  signal: AbortSignal
  to: EvmAccount
}>

/** A route-bound exact-output quote. */
export type RelayQuote = Readonly<{
  amountIn: bigint
  data?: unknown
  expiresAt?: number
  reference: string
}>

/** Inputs used to execute a previously validated relay quote. */
export type RelayExec = Readonly<{
  quote: RelayQuote
  request: RelayRequest
}>

/** Proof that route execution reached a terminal, successful destination state. */
export type RelayResult = Readonly<{
  reference: string
  status: 'confirmed'
}>

/** A relay route explicitly trusted by the application. */
export type RelayRoute = Readonly<{
  name: string
  quote(request: RelayRequest): MaybePromise<RelayQuote>
  execute(request: RelayExec): MaybePromise<RelayResult>
}>

/** Options for exact-output cross-network payment funding. */
export type RelayFundOptions = Readonly<{
  balance(account: EvmAccount): MaybePromise<bigint>
  from: EvmAccount
  routes: readonly RelayRoute[]
  to: EvmAccount
  /** Stable operation identity override for durable reconciliation. */
  id?(requirementKey: string): string
  /** Maximum simultaneous route quote calls. @default 4 */
  concurrency?: number
  /** Maximum time allowed for one route quote. @default 10000 */
  timeoutMs?: number
}>

const defaultConcurrency = 4
const defaultTimeoutMs = 10_000

/** Creates a funder that obtains an exact payment shortfall through trusted relay routes. */
export function relayFund(options: RelayFundOptions): Funder {
  validateOptions(options)
  const from = accountSnapshot(options.from)
  const to = accountSnapshot(options.to)
  const routes = Object.freeze(options.routes.map(routeSnapshot))
  const concurrency = options.concurrency ?? defaultConcurrency
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs
  return Object.freeze({
    name: 'relay',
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
    async prepare(requirement, { policy }) {
      if (
        requirement.network !== to.network ||
        requirement.asset.toLowerCase() !== to.asset.toLowerCase()
      )
        throw new FundingError('Relay destination does not match the selected payment')
      if (policy.sameCurrencyOnly && from.currency.toUpperCase() !== to.currency.toUpperCase())
        throw new NoRouteError('Relay source and destination currencies do not match')

      const balance = await readBalance(options.balance, to)
      if (balance >= requirement.amount)
        return Object.freeze({
          funding: Object.freeze({
            status: 'available',
            network: to.network,
            assetOut: to.asset,
            amountOut: requirement.amount,
          }),
        })

      const amountOut = requirement.amount - balance
      const requirementKey = [
        requirement.protocol,
        requirement.method,
        requirement.network,
        requirement.asset.toLowerCase(),
        requirement.amount,
        requirement.recipient ?? '',
        requirement.resource ?? '',
      ].join(':')
      const operationId = options.id?.(requirementKey) ?? crypto.randomUUID()
      if (typeof operationId !== 'string' || !operationId.trim())
        throw new FundingError('Relay operation ID must be a non-empty string')
      const deadline = nowSeconds() + policy.deadlineSeconds

      return beforeDeadline(deadline, operationId, async (signal) => {
        const failures: unknown[] = []
        const request: RelayRequest = Object.freeze({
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
              const quote = Object.freeze(await quoteRoute(route, request, timeoutMs))
              return validQuote(quote, request) ? { quote, route } : undefined
            } catch (cause) {
              failures.push(cause)
              return undefined
            }
          })
        ).filter(
          (candidate): candidate is Readonly<{ quote: RelayQuote; route: RelayRoute }> =>
            candidate !== undefined,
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

        let result: RelayResult
        try {
          const candidate: unknown = await selected.route.execute(
            Object.freeze({ quote: selected.quote, request }),
          )
          if (!validExecutionResult(candidate)) throw new Error('Invalid relay execution result')
          result = candidate
        } catch (cause) {
          throw new RelayReconciliationError(operationId, { cause })
        }
        let fundedBalance: bigint
        try {
          fundedBalance = await readBalance(options.balance, to)
        } catch (cause) {
          throw new RelayReconciliationError(operationId, { cause })
        }
        if (fundedBalance < requirement.amount)
          throw new RelayReconciliationError(operationId, {
            message: `Relay confirmation did not acquire the required balance; reconcile operation ${operationId} before retrying`,
          })
        return Object.freeze({
          funding: Object.freeze({
            route: selected.route.name,
            status: 'acquired',
            network: to.network,
            assetIn: from.asset,
            amountIn: selected.quote.amountIn,
            assetOut: to.asset,
            amountOut,
            reference: result.reference,
          }),
        })
      })
    },
  })
}

function validExecutionResult(result: unknown): result is RelayResult {
  return (
    typeof result === 'object' &&
    result !== null &&
    'status' in result &&
    result.status === 'confirmed' &&
    'reference' in result &&
    typeof result.reference === 'string' &&
    result.reference.trim().length > 0
  )
}

function validQuote(quote: RelayQuote, request: RelayRequest): boolean {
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
  route: RelayRoute,
  request: RelayRequest,
  timeoutMs: number,
): Promise<RelayQuote> {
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

function compareQuotes(left: RelayQuote, right: RelayQuote): number {
  return left.amountIn < right.amountIn ? -1 : left.amountIn > right.amountIn ? 1 : 0
}

async function beforeDeadline<result>(
  deadline: number,
  operationId: string,
  run: (signal: AbortSignal) => Promise<result>,
): Promise<result> {
  const controller = new AbortController()
  let rejectExpired!: (error: Error) => void
  const expired = new Promise<never>((_resolve, reject) => {
    rejectExpired = reject
  })
  const timeout = setTimeout(
    () => {
      controller.abort()
      rejectExpired(
        new RelayReconciliationError(operationId, {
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
  }
}

async function mapConcurrent<input, output>(
  values: readonly input[],
  concurrency: number,
  map: (value: input) => Promise<output>,
): Promise<output[]> {
  const results = new Array<output>(values.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (next < values.length) {
        const index = next++
        results[index] = await map(values[index] as input)
      }
    }),
  )
  return results
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1_000)
}

function validateOptions(options: RelayFundOptions): void {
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

function routeSnapshot(route: RelayRoute): RelayRoute {
  return Object.freeze({
    name: route.name,
    execute: route.execute.bind(route),
    quote: route.quote.bind(route),
  })
}

async function readBalance(
  read: RelayFundOptions['balance'],
  account: EvmAccount,
): Promise<bigint> {
  const balance = await read(account)
  if (typeof balance !== 'bigint' || balance < 0n)
    throw new FundingError('Destination balance must be a non-negative bigint')
  return balance
}
