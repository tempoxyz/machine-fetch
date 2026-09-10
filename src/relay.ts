import { FundingError, NoRouteError, RelayReconciliationError } from './errors.js'
import type { EvmFundingAccount } from './presets.js'
import type { FundingSource, MaybePromise } from './types.js'

/** Inputs shared by every quote for one exact-output relay operation. */
export type RelayQuoteRequest = Readonly<{
  amountOut: bigint
  deadline: number
  destination: EvmFundingAccount
  maxSlippageBps: number
  operationId: string
  signal: AbortSignal
  source: EvmFundingAccount
}>

/** A route-bound exact-output quote. */
export type RelayQuote = Readonly<{
  amountIn: bigint
  data?: unknown
  expiresAt?: number
  operationId: string
  route: string
  reference: string
}>

/** Inputs used to execute a previously validated relay quote. */
export type RelayExecutionRequest = Readonly<{
  quote: RelayQuote
  request: RelayQuoteRequest
}>

/** Proof that route execution reached a terminal, successful destination state. */
export type RelayExecutionResult = Readonly<{
  reference: string
  status: 'confirmed'
}>

/** A relay route explicitly trusted by the application. */
export type RelayRoute = Readonly<{
  name: string
  quoteExactOutput(request: RelayQuoteRequest): MaybePromise<RelayQuote>
  execute(request: RelayExecutionRequest): MaybePromise<RelayExecutionResult>
}>

/** Options for exact-output cross-network payment funding. */
export type RelayPayWithOptions = Readonly<{
  destination: EvmFundingAccount
  routes: readonly RelayRoute[]
  source: EvmFundingAccount
  readDestinationBalance(account: EvmFundingAccount): MaybePromise<bigint>
  /** Stable operation identity override for durable reconciliation. */
  createOperationId?(requirementKey: string): string
  /** Maximum simultaneous route quote calls. @default 4 */
  quoteConcurrency?: number
  /** Maximum time allowed for one route quote. @default 10 */
  quoteTimeoutSeconds?: number
}>

/** Default maximum number of simultaneous relay-route quote operations. */
export const relayQuoteConcurrency = 4

/** Default timeout for one relay-route quote. */
export const relayQuoteTimeoutSeconds = 10

/** Creates a funding source that obtains an exact payment shortfall through trusted relay routes. */
export function relayPayWith(options: RelayPayWithOptions): FundingSource {
  validateOptions(options)
  const source = fundingAccountSnapshot(options.source)
  const destination = fundingAccountSnapshot(options.destination)
  const routes = Object.freeze(options.routes.map(routeSnapshot))
  const quoteConcurrency = options.quoteConcurrency ?? relayQuoteConcurrency
  const quoteTimeoutSeconds = options.quoteTimeoutSeconds ?? relayQuoteTimeoutSeconds
  return Object.freeze({
    name: 'relay-pay-with',
    resolve(requirement) {
      if (
        requirement.network !== destination.network ||
        requirement.asset.toLowerCase() !== destination.asset.toLowerCase()
      )
        return undefined
      return Object.freeze({
        ...requirement,
        asset: destination.asset,
        currency: destination.currency,
        decimals: destination.decimals,
      })
    },
    async prepare(requirement, { policy }) {
      if (
        requirement.network !== destination.network ||
        requirement.asset.toLowerCase() !== destination.asset.toLowerCase()
      )
        throw new FundingError('Relay destination does not match the selected payment')
      if (
        policy.sameCurrencyOnly &&
        source.currency.toUpperCase() !== destination.currency.toUpperCase()
      )
        throw new NoRouteError('Relay source and destination currencies do not match')

      const balance = await readBalance(options.readDestinationBalance, destination)
      if (balance >= requirement.amount)
        return Object.freeze({
          funding: Object.freeze({
            fundingSource: 'relay-pay-with',
            status: 'available',
            network: destination.network,
            assetOut: destination.asset,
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
      const operationId = options.createOperationId?.(requirementKey) ?? crypto.randomUUID()
      if (typeof operationId !== 'string' || !operationId.trim())
        throw new FundingError('Relay operation ID must be a non-empty string')
      const deadline = nowSeconds() + policy.deadlineSeconds

      return beforeDeadline(deadline, operationId, async (signal) => {
        const request: RelayQuoteRequest = Object.freeze({
          amountOut,
          deadline,
          destination,
          maxSlippageBps: policy.maxSlippageBps,
          operationId,
          signal,
          source,
        })
        const candidates = (
          await mapConcurrent(routes, quoteConcurrency, async (route) => {
            try {
              const quote = Object.freeze(await quoteRoute(route, request, quoteTimeoutSeconds))
              return validQuote(quote, route, request) ? { quote, route } : undefined
            } catch {
              return undefined
            }
          })
        ).filter(
          (candidate): candidate is Readonly<{ quote: RelayQuote; route: RelayRoute }> =>
            candidate !== undefined,
        )
        const liveCandidates = candidates.filter(({ quote, route }) =>
          validQuote(quote, route, request),
        )
        const selected = liveCandidates.sort((left, right) =>
          compareQuotes(left.quote, right.quote),
        )[0]
        if (!selected) throw new NoRouteError('No trusted relay can fund the payment')

        let result: RelayExecutionResult
        try {
          const candidate: unknown = await selected.route.execute(
            Object.freeze({ quote: selected.quote, request }),
          )
          if (!validExecutionResult(candidate)) throw new Error('Invalid relay execution result')
          result = candidate
        } catch {
          throw new RelayReconciliationError(operationId)
        }
        let fundedBalance: bigint
        try {
          fundedBalance = await readBalance(options.readDestinationBalance, destination)
        } catch {
          throw new RelayReconciliationError(operationId)
        }
        if (fundedBalance < requirement.amount)
          throw new RelayReconciliationError(
            operationId,
            `Relay confirmation did not acquire the required balance; reconcile operation ${operationId} before retrying`,
          )
        return Object.freeze({
          funding: Object.freeze({
            route: selected.route.name,
            fundingSource: 'relay-pay-with',
            status: 'acquired',
            network: destination.network,
            assetIn: source.asset,
            amountIn: selected.quote.amountIn,
            assetOut: destination.asset,
            amountOut,
            reference: result.reference,
          }),
        })
      })
    },
  })
}

function validExecutionResult(result: unknown): result is RelayExecutionResult {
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

function validQuote(quote: RelayQuote, route: RelayRoute, request: RelayQuoteRequest): boolean {
  return (
    typeof quote.amountIn === 'bigint' &&
    typeof quote.route === 'string' &&
    typeof quote.operationId === 'string' &&
    typeof quote.reference === 'string' &&
    quote.route === route.name &&
    quote.operationId === request.operationId &&
    quote.amountIn > 0n &&
    quote.reference.length > 0 &&
    (quote.expiresAt === undefined || Number.isSafeInteger(quote.expiresAt)) &&
    Math.min(quote.expiresAt ?? request.deadline, request.deadline) > nowSeconds()
  )
}

async function quoteRoute(
  route: RelayRoute,
  request: RelayQuoteRequest,
  timeoutSeconds: number,
): Promise<RelayQuote> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  request.signal.addEventListener('abort', abort, { once: true })
  const routeRequest = Object.freeze({ ...request, signal: controller.signal })
  const timeoutMilliseconds = Math.max(
    0,
    Math.min(timeoutSeconds * 1_000, request.deadline * 1_000 - Date.now()),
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
    return await Promise.race([route.quoteExactOutput(routeRequest), timedOut])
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
        new RelayReconciliationError(
          operationId,
          `Relay funding timed out; reconcile operation ${operationId} before retrying`,
        ),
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

function validateOptions(options: RelayPayWithOptions): void {
  if (options.routes.length === 0)
    throw new FundingError('At least one trusted relay route is required')
  if (
    options.quoteConcurrency !== undefined &&
    (!Number.isInteger(options.quoteConcurrency) || options.quoteConcurrency <= 0)
  )
    throw new FundingError('quoteConcurrency must be a positive integer')
  if (
    options.quoteTimeoutSeconds !== undefined &&
    (!Number.isFinite(options.quoteTimeoutSeconds) || options.quoteTimeoutSeconds <= 0)
  )
    throw new FundingError('quoteTimeoutSeconds must be a positive number')
  const names = new Set<string>()
  for (const route of options.routes) {
    if (typeof route.name !== 'string' || !route.name.trim())
      throw new FundingError('Relay route name must be a non-empty string')
    if (names.has(route.name)) throw new FundingError(`Duplicate relay route: ${route.name}`)
    names.add(route.name)
  }
  fundingAccountSnapshot(options.source)
  fundingAccountSnapshot(options.destination)
}

function fundingAccountSnapshot(account: EvmFundingAccount): EvmFundingAccount {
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
    quoteExactOutput: route.quoteExactOutput.bind(route),
  })
}

async function readBalance(
  read: RelayPayWithOptions['readDestinationBalance'],
  account: EvmFundingAccount,
): Promise<bigint> {
  const balance = await read(account)
  if (typeof balance !== 'bigint' || balance < 0n)
    throw new FundingError('Destination balance must be a non-negative bigint')
  return balance
}
