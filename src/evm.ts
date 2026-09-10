import type { Client } from 'viem'
import { type Account, type Address, type Chain, erc20Abi, getAddress, type Transport } from 'viem'
import { readContract } from 'viem/actions'
import { defineToken, type Token } from 'viem/tokens'
import { FundingError, InsufficientFundsError, NoRouteError } from './errors.js'
import type {
  FundingSource,
  FundingSourceContext,
  MaybePromise,
  PaymentPreparation,
  PaymentRequirement,
} from './types.js'

/** Viem client shape accepted by EVM funding sources and routes. */
export type EvmClient = Client<Transport, Chain | undefined, Account | undefined>

/** Chain-specific token metadata resolved from a Viem token definition. */
export type EvmToken = Readonly<{
  address: Address
  decimals: number
  currency?: string | undefined
  name?: string | undefined
  symbol?: string | undefined
}>

/** A trusted exact-output route quote. */
export type EvmRouteQuote = Readonly<{
  amountIn: bigint
  /** Unix timestamp in seconds after which the quote is invalid. */
  expiresAt?: number
  data?: unknown
}>

/** Parameters used to check whether a configured route supports a token pair. */
export type EvmRouteSupportParameters = Readonly<{
  chainId: number
  client: EvmClient
  deadline: number
  signal: AbortSignal
  tokenIn: EvmToken
  tokenOut: EvmToken
}>

/** Parameters used to quote an exact target amount. */
export type EvmRouteQuoteParameters = EvmRouteSupportParameters &
  Readonly<{
    amountOut: bigint
  }>

/** Parameters used to execute a previously returned quote. */
export type EvmRouteExecutionParameters = Omit<EvmRouteQuoteParameters, 'deadline' | 'signal'> &
  Readonly<{
    account: Address
    quote: EvmRouteQuote
    maxAmountIn: bigint
    deadline: number
  }>

/** Trusted swap or acquisition integration configured entirely by the caller. */
export type EvmRoute = Readonly<{
  name: string
  supports(parameters: EvmRouteSupportParameters): MaybePromise<boolean>
  quoteExactOutput(parameters: EvmRouteQuoteParameters): MaybePromise<EvmRouteQuote>
  execute(
    parameters: EvmRouteExecutionParameters,
  ): MaybePromise<Readonly<{ reference?: string }> | undefined>
}>

/** Options for the Viem-backed EVM funding source. */
export type EvmPayWithOptions = Readonly<{
  paymentTokens: readonly Token[]
  sourceTokens: readonly Token[]
  routes: readonly EvmRoute[]
  getClient(chainId: number): MaybePromise<EvmClient | undefined>
  account?: Address
  /** Maximum simultaneous route support and quote calls. @default 4 */
  quoteConcurrency?: number
  /** Maximum time allowed for one route support-and-quote operation. @default 10 */
  quoteTimeoutSeconds?: number
  readBalance?(
    parameters: Readonly<{
      client: EvmClient
      account: Address
      token: EvmToken
    }>,
  ): MaybePromise<bigint>
}>

/** Default maximum number of simultaneous EVM route quote operations. */
export const evmQuoteConcurrency = 4

/** Default timeout for one EVM route quote operation. */
export const evmQuoteTimeoutSeconds = 10

type Resolved = Readonly<{
  chainId: number
  token: EvmToken
}>

type Candidate = Readonly<{
  route: EvmRoute
  tokenIn: EvmToken
  quote: EvmRouteQuote
  maxAmountIn: bigint
}>

/** Creates a stable, frozen snapshot of a caller-owned route. */
export function defineEvmRoute<const route extends EvmRoute>(route: route): route {
  return Object.freeze({
    ...route,
    name: route.name,
    execute: route.execute.bind(route),
    quoteExactOutput: route.quoteExactOutput.bind(route),
    supports: route.supports.bind(route),
  }) as route
}

/** Creates a funding source that acquires exact EVM payment assets through caller-trusted routes. */
export function evmPayWith(options: EvmPayWithOptions): FundingSource {
  const configured = optionsSnapshot(options)
  validateOptions(configured)
  const locks = new Map<string, Promise<void>>()
  return Object.freeze({
    name: 'evm-pay-with',
    resolve(requirement) {
      const resolved = resolveRequirement(requirement, configured.paymentTokens)
      if (!resolved) return undefined
      return Object.freeze({
        ...requirement,
        asset: resolved.token.address,
        decimals: resolved.token.decimals,
        ...(resolved.token.currency ? { currency: resolved.token.currency } : {}),
        metadata: Object.freeze({
          ...requirement.metadata,
          chainId: resolved.chainId,
          token: resolved.token,
        }),
      })
    },
    async prepare(requirement, context) {
      const resolved = resolveRequirement(requirement, configured.paymentTokens)
      if (!resolved) throw new FundingError('EVM payment token is not configured')
      const client = await configured.getClient(resolved.chainId)
      if (!client) throw new FundingError(`No Viem client configured for chain ${resolved.chainId}`)
      const account = configured.account ?? client.account?.address
      if (!account) throw new FundingError('An EVM account address is required')
      const key = `${resolved.chainId}:${account.toLowerCase()}`
      return withLock(locks, key, () =>
        prepare(configured, context, client, account, requirement, resolved),
      )
    },
  })
}

async function prepare(
  options: EvmPayWithOptions,
  context: FundingSourceContext,
  client: EvmClient,
  account: Address,
  requirement: PaymentRequirement,
  resolved: Resolved,
): Promise<PaymentPreparation> {
  const operationDeadline = nowSeconds() + context.policy.deadlineSeconds
  const targetBalance = await balanceOf(options, client, account, resolved.token)
  if (targetBalance >= requirement.amount)
    return Object.freeze({
      funding: Object.freeze({
        fundingSource: 'evm-pay-with',
        status: 'available',
        network: requirement.network,
        assetOut: resolved.token.address,
        amountOut: requirement.amount,
      }),
    })
  const amountOut = requirement.amount - targetBalance

  const { sameCurrencyOnly, maxSlippageBps: slippageBps } = context.policy
  const tokenInputs = resolveTokens(options.sourceTokens, resolved.chainId).filter(
    (token) => token.address.toLowerCase() !== resolved.token.address.toLowerCase(),
  )
  const eligible = sameCurrencyOnly
    ? tokenInputs.filter(
        (token) =>
          token.currency && token.currency.toUpperCase() === resolved.token.currency?.toUpperCase(),
      )
    : tokenInputs
  if (eligible.length === 0) throw new NoRouteError('No eligible payment asset is configured')

  const fundedInputs = (
    await Promise.all(
      eligible.map(async (tokenIn) => ({
        balance: await balanceOf(options, client, account, tokenIn),
        tokenIn,
      })),
    )
  ).filter(({ balance }) => balance > 0n)
  if (fundedInputs.length === 0)
    throw new InsufficientFundsError('No configured payment asset has a balance')

  const quoteJobs = fundedInputs.flatMap(({ balance, tokenIn }) =>
    options.routes.map((route) => ({ balance, route, tokenIn })),
  )
  const candidates = (
    await mapConcurrent(quoteJobs, options.quoteConcurrency ?? evmQuoteConcurrency, async (job) => {
      try {
        const { balance, route, tokenIn } = job
        const quoted = await quoteRoute(
          route,
          {
            amountOut,
            chainId: resolved.chainId,
            client,
            deadline: operationDeadline,
            tokenIn,
            tokenOut: resolved.token,
          },
          options.quoteTimeoutSeconds ?? evmQuoteTimeoutSeconds,
        )
        if (!quoted) return undefined
        const quote = Object.freeze(quoted)
        if (
          quote.amountIn <= 0n ||
          (quote.expiresAt !== undefined && quote.expiresAt <= nowSeconds())
        )
          return undefined
        const maxAmountIn = addSlippage(quote.amountIn, slippageBps)
        return maxAmountIn <= balance ? { route, tokenIn, quote, maxAmountIn } : undefined
      } catch {
        return undefined
      }
    })
  ).filter((candidate): candidate is Candidate => candidate !== undefined)
  const selected = candidates.filter(isLiveCandidate).sort(compareCandidates)[0]
  if (!selected || operationDeadline <= nowSeconds())
    throw new NoRouteError('No trusted route can acquire the required payment asset')

  const deadline = Math.min(operationDeadline, selected.quote.expiresAt ?? Number.POSITIVE_INFINITY)
  const result = await selected.route.execute(
    Object.freeze({
      chainId: resolved.chainId,
      client,
      account,
      tokenIn: selected.tokenIn,
      tokenOut: resolved.token,
      amountOut,
      quote: selected.quote,
      maxAmountIn: selected.maxAmountIn,
      deadline,
    }),
  )
  const fundedBalance = await balanceOf(options, client, account, resolved.token)
  if (fundedBalance < requirement.amount)
    throw new FundingError('Route completed without acquiring the required payment balance')
  return Object.freeze({
    funding: Object.freeze({
      route: selected.route.name,
      fundingSource: 'evm-pay-with',
      status: 'acquired',
      network: requirement.network,
      assetIn: selected.tokenIn.address,
      amountIn: selected.quote.amountIn,
      assetOut: resolved.token.address,
      amountOut,
      ...(result?.reference ? { reference: result.reference } : {}),
    }),
  })
}

async function quoteRoute(
  route: EvmRoute,
  parameters: Omit<EvmRouteQuoteParameters, 'signal'>,
  timeoutSeconds: number,
): Promise<EvmRouteQuote | undefined> {
  const controller = new AbortController()
  const immutableParameters = Object.freeze({ ...parameters, signal: controller.signal })
  const timeoutMilliseconds = Math.max(
    0,
    Math.min(timeoutSeconds * 1_000, parameters.deadline * 1_000 - Date.now()),
  )
  let rejectTimeout!: (error: Error) => void
  const timedOut = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject
  })
  const timeout = setTimeout(() => {
    controller.abort()
    rejectTimeout(new FundingError(`EVM route ${route.name} quote timed out`))
  }, timeoutMilliseconds)
  try {
    return await Promise.race([
      (async () => {
        if (!(await route.supports(immutableParameters))) return undefined
        return route.quoteExactOutput(immutableParameters)
      })(),
      timedOut,
    ])
  } finally {
    clearTimeout(timeout)
  }
}

function isLiveCandidate(candidate: Candidate): boolean {
  return candidate.quote.expiresAt === undefined || candidate.quote.expiresAt > nowSeconds()
}

async function balanceOf(
  options: EvmPayWithOptions,
  client: EvmClient,
  account: Address,
  token: EvmToken,
): Promise<bigint> {
  if (options.readBalance) return options.readBalance({ client, account, token })
  return readContract(client, {
    abi: erc20Abi,
    address: token.address,
    functionName: 'balanceOf',
    args: [account],
  })
}

function resolveRequirement(
  requirement: PaymentRequirement,
  tokens: readonly Token[],
): Resolved | undefined {
  const match = /^eip155:(\d+)$/.exec(requirement.network)
  if (!match) return undefined
  const chainId = Number(match[1])
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return undefined
  const token = resolveTokens(tokens, chainId).find(
    (candidate) => candidate.address.toLowerCase() === requirement.asset.toLowerCase(),
  )
  return token ? { chainId, token } : undefined
}

function resolveTokens(tokens: readonly Token[], chainId: number): EvmToken[] {
  return tokens.flatMap((token) => {
    const address = token.addresses[chainId]
    return address
      ? [
          Object.freeze({
            address: getAddress(address),
            decimals: token.decimals,
            currency: token.currency,
            name: token.name,
            symbol: token.symbol,
          }),
        ]
      : []
  })
}

function addSlippage(amount: bigint, basisPoints: number): bigint {
  return (amount * BigInt(10_000 + basisPoints) + 9_999n) / 10_000n
}

function compareCandidates(left: Candidate, right: Candidate): number {
  if (left.tokenIn.currency?.toUpperCase() !== right.tokenIn.currency?.toUpperCase()) return 0
  const leftScaled = left.quote.amountIn * 10n ** BigInt(right.tokenIn.decimals)
  const rightScaled = right.quote.amountIn * 10n ** BigInt(left.tokenIn.decimals)
  return leftScaled < rightScaled ? -1 : leftScaled > rightScaled ? 1 : 0
}

async function withLock<value>(
  locks: Map<string, Promise<void>>,
  key: string,
  run: () => Promise<value>,
): Promise<value> {
  const previous = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current)
  locks.set(key, tail)
  await previous
  try {
    return await run()
  } finally {
    release()
    if (locks.get(key) === tail) locks.delete(key)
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

function validateOptions(options: EvmPayWithOptions): void {
  if (options.paymentTokens.length === 0)
    throw new FundingError('At least one payment token is required')
  if (options.sourceTokens.length === 0)
    throw new FundingError('At least one source token is required')
  if (options.routes.length === 0) throw new FundingError('At least one trusted route is required')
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
  for (const token of [...options.paymentTokens, ...options.sourceTokens]) {
    if (!Number.isSafeInteger(token.decimals) || token.decimals < 0 || token.decimals > 255)
      throw new FundingError('Token decimals must be an integer from 0 to 255')
  }
}

function optionsSnapshot(options: EvmPayWithOptions): EvmPayWithOptions {
  return Object.freeze({
    ...options,
    paymentTokens: Object.freeze(options.paymentTokens.map(tokenSnapshot)),
    routes: Object.freeze(options.routes.map(defineEvmRoute)),
    sourceTokens: Object.freeze(options.sourceTokens.map(tokenSnapshot)),
  })
}

function tokenSnapshot(token: Token): Token {
  return Object.freeze(
    defineToken({
      addresses: Object.freeze({ ...token.addresses }),
      currency: token.currency,
      decimals: token.decimals,
      name: token.name,
      popular: token.popular,
      symbol: token.symbol,
    }),
  ) as unknown as Token
}
