import type { Client } from 'viem'
import { type Account, type Address, type Chain, erc20Abi, getAddress, type Transport } from 'viem'
import { readContract } from 'viem/actions'
import type { Token } from 'viem/tokens'
import { FundingError, InsufficientFundsError, NoRouteError } from './errors.js'
import type {
  MaybePromise,
  PaymentPreparation,
  PaymentRequirement,
  PaymentSource,
  PaymentSourceContext,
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
  tokenIn: EvmToken
  tokenOut: EvmToken
}>

/** Parameters used to quote an exact target amount. */
export type EvmRouteQuoteParameters = EvmRouteSupportParameters &
  Readonly<{
    amountOut: bigint
  }>

/** Parameters used to execute a previously returned quote. */
export type EvmRouteExecutionParameters = EvmRouteQuoteParameters &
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

/** Options for the Viem-backed EVM payment source. */
export type EvmPayWithOptions = Readonly<{
  tokens: readonly Token[]
  payWith: readonly Token[]
  routes: readonly EvmRoute[]
  getClient(chainId: number): MaybePromise<EvmClient | undefined>
  account?: Address
  /** Maximum simultaneous route support and quote calls. @default 4 */
  quoteConcurrency?: number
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

/** Marks a caller-owned route as a stable, readonly machine-fetch route. */
export function defineEvmRoute<const route extends EvmRoute>(route: route): route {
  return Object.freeze(route)
}

/** Creates a source that acquires exact EVM payment assets through caller-trusted routes. */
export function evmPayWith(options: EvmPayWithOptions): PaymentSource {
  validateOptions(options)
  const locks = new Map<string, Promise<void>>()
  return {
    name: 'evm-pay-with',
    resolve(requirement) {
      const resolved = resolveRequirement(requirement, options.tokens)
      if (!resolved) return undefined
      return {
        ...requirement,
        asset: resolved.token.address,
        decimals: resolved.token.decimals,
        ...(resolved.token.currency ? { currency: resolved.token.currency } : {}),
        metadata: { ...requirement.metadata, chainId: resolved.chainId, token: resolved.token },
      }
    },
    async prepare(requirement, context) {
      const resolved = resolveRequirement(requirement, options.tokens)
      if (!resolved) throw new FundingError('EVM payment token is not configured')
      const client = await options.getClient(resolved.chainId)
      if (!client) throw new FundingError(`No Viem client configured for chain ${resolved.chainId}`)
      const account = options.account ?? client.account?.address
      if (!account) throw new FundingError('An EVM account address is required')
      const key = `${resolved.chainId}:${account.toLowerCase()}`
      return withLock(locks, key, () =>
        prepare(options, context, client, account, requirement, resolved),
      )
    },
  }
}

async function prepare(
  options: EvmPayWithOptions,
  context: PaymentSourceContext,
  client: EvmClient,
  account: Address,
  requirement: PaymentRequirement,
  resolved: Resolved,
): Promise<PaymentPreparation> {
  const targetBalance = await balanceOf(options, client, account, resolved.token)
  if (targetBalance >= requirement.amount)
    return {
      funding: {
        source: 'evm-pay-with',
        status: 'available',
        network: requirement.network,
        assetOut: resolved.token.address,
        amountOut: requirement.amount,
      },
    }
  const amountOut = requirement.amount - targetBalance

  const { sameCurrencyOnly, maxSlippageBps: slippageBps, deadlineSeconds } = context.policy
  const tokenInputs = resolveTokens(options.payWith, resolved.chainId).filter(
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
        const base = { chainId: resolved.chainId, client, tokenIn, tokenOut: resolved.token }
        if (!(await route.supports(base))) return undefined
        const quote = await route.quoteExactOutput({ ...base, amountOut })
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
  const selected = candidates.sort(compareCandidates)[0]
  if (!selected) throw new NoRouteError('No trusted route can acquire the required payment asset')

  const deadline = Math.min(
    nowSeconds() + deadlineSeconds,
    selected.quote.expiresAt ?? Number.POSITIVE_INFINITY,
  )
  const result = await selected.route.execute({
    chainId: resolved.chainId,
    client,
    account,
    tokenIn: selected.tokenIn,
    tokenOut: resolved.token,
    amountOut,
    quote: selected.quote,
    maxAmountIn: selected.maxAmountIn,
    deadline,
  })
  const fundedBalance = await balanceOf(options, client, account, resolved.token)
  if (fundedBalance < requirement.amount)
    throw new FundingError('Route completed without acquiring the required payment balance')
  return {
    funding: {
      source: selected.route.name,
      status: 'acquired',
      network: requirement.network,
      assetIn: selected.tokenIn.address,
      amountIn: selected.quote.amountIn,
      assetOut: resolved.token.address,
      amountOut,
      ...(result?.reference ? { reference: result.reference } : {}),
    },
  }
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
          {
            address: getAddress(address),
            decimals: token.decimals,
            currency: token.currency,
            name: token.name,
            symbol: token.symbol,
          },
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
  if (options.tokens.length === 0) throw new FundingError('At least one payment token is required')
  if (options.payWith.length === 0) throw new FundingError('At least one source token is required')
  if (options.routes.length === 0) throw new FundingError('At least one trusted route is required')
  if (
    options.quoteConcurrency !== undefined &&
    (!Number.isInteger(options.quoteConcurrency) || options.quoteConcurrency <= 0)
  )
    throw new FundingError('quoteConcurrency must be a positive integer')
}
