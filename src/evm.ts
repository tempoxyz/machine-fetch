import type { Client } from 'viem'
import { type Account, type Address, type Chain, erc20Abi, getAddress, type Transport } from 'viem'
import { readContract } from 'viem/actions'
import { defineToken, type Token } from 'viem/tokens'
import { mapConcurrent } from './concurrent.js'
import { FundingError, InsufficientFundsError, NoRouteError } from './errors.js'
import type {
  FundContext,
  Funder,
  MaybePromise,
  PaymentPreparation,
  PaymentRequirement,
} from './types.js'

/** Viem client shape accepted by EVM funders and routes. */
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
export type EvmQuote = Readonly<{
  /** Quoted input in atomic units of tokenIn. */
  amountIn: bigint
  /** Unix timestamp in seconds after which the quote is invalid. */
  expiresAt?: number
  /** Opaque route-owned quote data; execution must independently validate it. */
  data?: unknown
}>

/** Parameters used to quote an exact target amount. */
export type EvmQuoteRequest = Readonly<{
  /** Exact shortfall to acquire in atomic units of tokenOut. */
  amountOut: bigint
  chainId: number
  client: EvmClient
  /** Unix timestamp in seconds; execution must enforce this bound. */
  deadline: number
  /** Maximum provider-managed execution slippage from local policy. */
  maxSlippageBps?: number
  signal: AbortSignal
  tokenIn: EvmToken
  tokenOut: EvmToken
}>

/** Parameters used to execute a previously returned quote. */
export type EvmExec = Omit<EvmQuoteRequest, 'deadline' | 'signal'> &
  Readonly<{
    /** Payer whose funds the route may spend. */
    account: Address
    quote: EvmQuote
    /** Maximum atomic input including slippage; execution must enforce this bound. */
    maxAmountIn: bigint
    /** Unix timestamp in seconds; execution must enforce this bound. */
    deadline: number
    signal?: AbortSignal
  }>

/** Trusted swap or acquisition integration configured entirely by the caller. */
export type EvmRoute = Readonly<{
  name: string
  /** Omission requires execution to enforce maxAmountIn; provider-managed is estimate-only. */
  executionMode?: 'bounded' | 'provider-managed'
  quote(parameters: EvmQuoteRequest): MaybePromise<EvmQuote | undefined>
  execute(
    parameters: EvmExec,
  ): MaybePromise<Readonly<{ amountIn?: bigint; reference?: string }> | undefined>
}>

/** Options for the Viem-backed EVM funder. */
export type EvmFundOptions = Readonly<{
  /** Trusted metadata for payment assets the server may request. */
  outputs: readonly Token[]
  /** Trusted funding assets the account may spend. */
  inputs: readonly Token[]
  /** Caller-trusted exact-output integrations; never populate from server metadata. */
  routes: readonly EvmRoute[]
  /** Resolve a client for the requested chain; undefined means unavailable. */
  client(chainId: number): MaybePromise<EvmClient | undefined>
  /** Payer address override; defaults to the resolved client account. */
  account?: Address
  /** Maximum simultaneous route quote calls. @default 4 */
  concurrency?: number
  /** Maximum time allowed for one route quote. @default 10000 */
  timeoutMs?: number
  /** Override ERC-20 balanceOf reads; return atomic units for the requested token. */
  balance?(
    parameters: Readonly<{
      client: EvmClient
      account: Address
      token: EvmToken
    }>,
  ): MaybePromise<bigint>
}>

const defaultConcurrency = 4
const defaultTimeoutMs = 10_000

type Resolved = Readonly<{
  chainId: number
  token: EvmToken
}>

type Candidate = Readonly<{
  route: EvmRoute
  tokenIn: EvmToken
  quote: EvmQuote
  maxAmountIn: bigint
}>

/** Creates a stable, frozen snapshot of a caller-owned route. */
export function evmRoute<const route extends EvmRoute>(route: route): route {
  return Object.freeze({
    ...route,
    executionMode: route.executionMode ?? 'bounded',
    name: route.name,
    execute: route.execute.bind(route),
    quote: route.quote.bind(route),
  }) as route
}

/** Creates a funder that acquires exact EVM payment assets through caller-trusted routes. */
export function evmFund(options: EvmFundOptions): Funder {
  const configured = optionsSnapshot(options)
  validateOptions(configured)
  const locks = new Map<string, Promise<void>>()
  return Object.freeze({
    name: 'evm',
    resolve(requirement) {
      const resolved = resolveRequirement(requirement, configured.outputs)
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
      context.signal?.throwIfAborted()
      if (context.policy.maxFundingSpend)
        throw new FundingError('EVM funder does not support maxFundingSpend')
      const resolved = resolveRequirement(requirement, configured.outputs)
      if (!resolved) throw new FundingError('EVM payment token is not configured')
      const client = await configured.client(resolved.chainId)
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
  options: EvmFundOptions,
  context: FundContext,
  client: EvmClient,
  account: Address,
  requirement: PaymentRequirement,
  resolved: Resolved,
): Promise<PaymentPreparation> {
  context.signal?.throwIfAborted()
  const operationDeadline = nowSeconds() + context.policy.deadlineSeconds
  const targetBalance = await balanceOf(options, client, account, resolved.token)
  if (targetBalance >= requirement.amount)
    return Object.freeze({
      funding: Object.freeze({
        status: 'available',
        network: requirement.network,
        assetOut: resolved.token.address,
        amountOut: requirement.amount,
      }),
    })
  const amountOut = requirement.amount - targetBalance

  const { sameCurrencyOnly, maxSlippageBps: slippageBps } = context.policy
  const tokenInputs = resolveTokens(options.inputs, resolved.chainId).filter(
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
  const failures: unknown[] = []
  const candidates = (
    await mapConcurrent(quoteJobs, options.concurrency ?? defaultConcurrency, async (job) => {
      try {
        const { balance, route, tokenIn } = job
        const quoted = await quoteRoute(
          route,
          {
            amountOut,
            chainId: resolved.chainId,
            client,
            deadline: operationDeadline,
            maxSlippageBps: slippageBps,
            tokenIn,
            tokenOut: resolved.token,
          },
          options.timeoutMs ?? defaultTimeoutMs,
          context.signal,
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
      } catch (cause) {
        failures.push(cause)
        return undefined
      }
    })
  ).filter((candidate): candidate is Candidate => candidate !== undefined)
  context.signal?.throwIfAborted()
  const selected = candidates.filter(isLiveCandidate).sort(compareCandidates)[0]
  if (!selected || operationDeadline <= nowSeconds())
    throw new NoRouteError('No trusted route can acquire the required payment asset', {
      cause:
        failures.length === 1
          ? failures[0]
          : failures.length > 1
            ? new AggregateError(failures, 'Route quote failures')
            : undefined,
    })

  const deadline = Math.min(operationDeadline, selected.quote.expiresAt ?? Number.POSITIVE_INFINITY)
  const result = await selected.route.execute(
    Object.freeze({
      chainId: resolved.chainId,
      client,
      account,
      tokenIn: selected.tokenIn,
      tokenOut: resolved.token,
      amountOut,
      maxSlippageBps: slippageBps,
      quote: selected.quote,
      maxAmountIn: selected.maxAmountIn,
      deadline,
      ...(context.signal ? { signal: context.signal } : {}),
    }),
  )
  const fundedBalance = await balanceOf(options, client, account, resolved.token)
  if (fundedBalance < requirement.amount)
    throw new FundingError('Route completed without acquiring the required payment balance')
  return Object.freeze({
    funding: Object.freeze({
      route: selected.route.name,
      status: 'acquired',
      network: requirement.network,
      assetIn: selected.tokenIn.address,
      amountIn: result?.amountIn ?? selected.quote.amountIn,
      ...(selected.route.executionMode === 'provider-managed'
        ? { estimatedAmountIn: selected.quote.amountIn }
        : {}),
      assetOut: resolved.token.address,
      amountOut,
      ...(result?.reference ? { reference: result.reference } : {}),
    }),
  })
}

async function quoteRoute(
  route: EvmRoute,
  parameters: Omit<EvmQuoteRequest, 'signal'>,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<EvmQuote | undefined> {
  outerSignal?.throwIfAborted()
  const controller = new AbortController()
  const immutableParameters = Object.freeze({ ...parameters, signal: controller.signal })
  const timeoutMilliseconds = Math.max(
    0,
    Math.min(timeoutMs, parameters.deadline * 1_000 - Date.now()),
  )
  let rejectTimeout!: (error: Error) => void
  const timedOut = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject
  })
  const abort = () => {
    controller.abort(outerSignal?.reason)
    rejectTimeout(outerSignal?.reason)
  }
  outerSignal?.addEventListener('abort', abort, { once: true })
  const timeout = setTimeout(() => {
    controller.abort()
    rejectTimeout(new FundingError(`EVM route ${route.name} quote timed out`))
  }, timeoutMilliseconds)
  try {
    return await Promise.race([route.quote(immutableParameters), timedOut])
  } finally {
    clearTimeout(timeout)
    outerSignal?.removeEventListener('abort', abort)
  }
}

function isLiveCandidate(candidate: Candidate): boolean {
  return candidate.quote.expiresAt === undefined || candidate.quote.expiresAt > nowSeconds()
}

async function balanceOf(
  options: EvmFundOptions,
  client: EvmClient,
  account: Address,
  token: EvmToken,
): Promise<bigint> {
  if (options.balance) return options.balance({ client, account, token })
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

function nowSeconds(): number {
  return Math.floor(Date.now() / 1_000)
}

function validateOptions(options: EvmFundOptions): void {
  if (options.outputs.length === 0) throw new FundingError('At least one payment token is required')
  if (options.inputs.length === 0) throw new FundingError('At least one source token is required')
  if (options.routes.length === 0) throw new FundingError('At least one trusted route is required')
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
  for (const token of [...options.outputs, ...options.inputs]) {
    if (!Number.isSafeInteger(token.decimals) || token.decimals < 0 || token.decimals > 255)
      throw new FundingError('Token decimals must be an integer from 0 to 255')
  }
}

function optionsSnapshot(options: EvmFundOptions): EvmFundOptions {
  return Object.freeze({
    ...options,
    outputs: Object.freeze(options.outputs.map(tokenSnapshot)),
    routes: Object.freeze(options.routes.map(evmRoute)),
    inputs: Object.freeze(options.inputs.map(tokenSnapshot)),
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
