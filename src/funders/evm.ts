import { type Address, erc20Abi, getAddress } from 'viem'

import { defineToken, type Token } from 'viem/tokens'
import { failureCause, settleConcurrent } from '../core/concurrent.js'
import {
  FundingError,
  FundingLimitError,
  FundingRecoveryError,
  InsufficientFundsError,
  InvalidConfigurationError,
  NoRouteError,
} from '../core/errors.js'
import { addSlippage } from '../core/policy.js'
import { readWithoutSender } from '../core/read.js'
import { acquiredReceipt, availableReceipt } from '../core/receipt.js'
import { untilDeadline, withTimeout } from '../core/time.js'
import {
  assertQuoteOptions,
  assetKey,
  isEvmAddress,
  isEvmNetwork,
  isPayer,
  isTokenDecimals,
} from '../core/validate.js'
import type {
  EvmClient,
  EvmFunderOptions,
  EvmQuote,
  EvmQuoteRequest,
  EvmRoute,
  EvmToken,
} from '../interfaces/evm.js'
import type {
  FundContext,
  Funder,
  FunderResolution,
  PaymentPreparation,
} from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'

const defaultConcurrency = 4
const defaultTimeoutMs = 10_000
const executionModes: readonly unknown[] = ['bounded', 'providerManaged']

type Resolved = Readonly<{
  chainId: number
  token: EvmToken
}>

/** Everything one locked acquisition needs; resolved once per payment. */
type Acquisition = Readonly<{
  options: EvmFunderOptions
  context: FundContext
  client: EvmClient
  account: Address
  requirement: PaymentRequirement
  resolved: Resolved
  /** Unix milliseconds by which route execution must land, fixed before waiting for the lock. */
  deadlineAt: number
  /** Marks the moment a route may move funds, so a later timeout reports recovery. */
  onExecute(): void
}>

type Candidate = Readonly<{
  route: EvmRoute
  tokenIn: EvmToken
  quote: EvmQuote
  maxAmountIn: bigint
}>

/** Validates a caller-owned route and returns a frozen snapshot of its route fields. */
export function evmRoute(route: EvmRoute): EvmRoute {
  if (typeof route.name !== 'string' || !route.name.trim())
    throw new InvalidConfigurationError('EVM route name must be a non-empty string')
  if ((route.executionMode as unknown) === 'provider-managed')
    throw new InvalidConfigurationError(
      "EVM route executionMode 'provider-managed' was renamed 'providerManaged'",
    )
  if (route.executionMode !== undefined && !executionModes.includes(route.executionMode))
    throw new InvalidConfigurationError(
      'EVM route executionMode must be bounded or providerManaged',
    )
  if (typeof route.quote !== 'function' || typeof route.execute !== 'function')
    throw new InvalidConfigurationError('EVM route quote and execute must be functions')
  return Object.freeze({
    // Reads prototype getters too, so class-based routes keep their name.
    name: route.name,
    executionMode: route.executionMode ?? 'bounded',
    quote: route.quote.bind(route),
    execute: route.execute.bind(route),
  })
}

/**
 * Creates a funder that acquires exact EVM payment assets through caller-trusted routes. It enforces
 * `maxFundingSpend` on each bounded route's `maxAmountIn` in the source asset; provider-managed
 * routes are ineligible under it, and route gas, paid in the chain's native asset, is not counted.
 *
 * Acquisitions are serialized per chain and account, but nothing reserves a balance between a
 * finished preparation and the payment it funds: two payments prepared back to back can both count
 * the same balance, and the second then fails at signing or settlement.
 */
export function evmFunder(options: EvmFunderOptions): Funder {
  validateOptions(options)
  const configured = optionsSnapshot(options)
  // One settled tail per chain and account; the set of keys is bounded by the configured accounts.
  const locks = new Map<string, Promise<void>>()
  return Object.freeze({
    name: 'evm',
    // Every bounded route's maxAmountIn is checked against the policy before execution.
    enforcesFundingSpend: true,
    resolve(requirement): FunderResolution | undefined {
      const resolved = resolveRequirement(requirement, configured.outputs)
      if (!resolved) return undefined
      const { currency, decimals } = resolved.token
      // Vouch only for configured metadata: a currency the server sent for a token configured
      // without one passes through untrusted, so a currency maxPayment rejects the payment.
      return Object.freeze({
        requirement: Object.freeze({
          ...requirement,
          asset: resolved.token.address,
          decimals,
          ...(currency ? { currency } : {}),
        }),
        trusted: Object.freeze(
          currency ? (['currency', 'decimals'] as const) : (['decimals'] as const),
        ),
      })
    },
    async prepare(requirement, context) {
      context.signal.throwIfAborted()
      const resolved = resolveRequirement(requirement, configured.outputs)
      if (!resolved) throw new InvalidConfigurationError('EVM payment token is not configured')
      const client = await configured.client(resolved.chainId)
      if (!client)
        throw new InvalidConfigurationError(
          `No Viem client configured for chain ${resolved.chainId}`,
        )
      const account = configured.account ?? client.account?.address
      if (!account) throw new InvalidConfigurationError('An EVM account address is required')
      // Funds acquired by an account that will not sign the payment cannot pay for it.
      if (!isPayer(context.payer, account))
        throw new InvalidConfigurationError('EVM funding account is not the payer')
      // Stryker disable next-line MethodExpression: any consistent case fold yields equal lock keys
      const key = `${resolved.chainId}:${account.toLowerCase()}`
      const { deadlineMs } = context.policy
      const deadlineAt = Date.now() + deadlineMs
      let executing = false
      // Funds may be moving once a route executes: cancellation and timeout then report recovery.
      const recovery = (cause: unknown) =>
        new FundingRecoveryError(context.operationId, {
          cause,
          message: `EVM funding stopped after route execution started; reconcile operation ${context.operationId} before retrying`,
        })
      // The whole acquisition, including the wait for the account lock, settles by the funding
      // deadline plus one route timeout for confirmation and verification. Cancellation or the
      // timeout aborts the linked signal, which releases the lock only before a route executes:
      // afterwards the account stays locked until the route settles, so no later payment buys the
      // same shortfall again while this one's funds may still arrive.
      return withTimeout(
        (signal) =>
          withLock(
            locks,
            key,
            signal,
            () => executing,
            () =>
              acquire({
                options: configured,
                context: Object.freeze({ ...context, signal }),
                client,
                account,
                requirement,
                resolved,
                deadlineAt,
                onExecute: () => {
                  executing = true
                },
              }),
          ),
        {
          milliseconds: deadlineMs + (configured.timeoutMs ?? defaultTimeoutMs),
          signal: context.signal,
          abortError: (reason) => (executing ? recovery(reason) : reason),
          timeoutError: () =>
            executing
              ? new FundingRecoveryError(context.operationId, {
                  message: `EVM funding timed out after route execution started; reconcile operation ${context.operationId} before retrying`,
                })
              : new FundingError('EVM funding timed out before route execution'),
        },
      )
    },
  })
}

/** Checks the target balance, then acquires only the shortfall through the cheapest live route. */
async function acquire(acquisition: Acquisition): Promise<PaymentPreparation> {
  const { options, context, client, account, requirement, resolved, deadlineAt } = acquisition
  context.signal.throwIfAborted()
  const targetBalance = await balanceOf(options, client, account, resolved.token)
  if (targetBalance >= requirement.amount)
    return Object.freeze({
      funding: availableReceipt(requirement.network, resolved.token.address, requirement.amount),
    })
  const amountOut = requirement.amount - targetBalance
  const selected = await selectCandidate(acquisition, amountOut)
  // An abort that already released the account lock must not execute a route without it.
  context.signal.throwIfAborted()
  acquisition.onExecute()
  const result = await selected.route.execute(
    Object.freeze({
      account,
      operationId: context.operationId,
      chainId: resolved.chainId,
      client,
      tokenIn: selected.tokenIn,
      tokenOut: resolved.token,
      amountOut,
      maxSlippageBps: context.policy.maxSlippageBps,
      quote: selected.quote,
      maxAmountIn: selected.maxAmountIn,
      deadlineAt: Math.min(deadlineAt, selected.quote.expiresAt ?? Number.POSITIVE_INFINITY),
      signal: context.signal,
    }),
  )
  // The route has executed, so funds may have moved even if verification fails.
  const recovery = (detail: Readonly<{ cause?: unknown; message?: string | undefined }>) =>
    new FundingRecoveryError(context.operationId, {
      ...detail,
      ...(result?.reference ? { reference: result.reference } : {}),
    })
  const amountIn = result?.amountIn
  // A reported spend that is not a non-negative amount, or a bounded route's spend above its
  // bound, broke the route's contract after funds moved. A provider-managed route's maxAmountIn
  // comes from an estimate, so its actual spend may exceed it.
  if (amountIn !== undefined && (typeof amountIn !== 'bigint' || amountIn < 0n))
    throw recovery({
      message: `Route ${selected.route.name} reported an invalid amountIn; reconcile operation ${context.operationId} before retrying`,
    })
  if (
    selected.route.executionMode === 'bounded' &&
    // Stryker disable next-line ConditionalExpression: undefined > bigint is false, so the guard only documents intent
    amountIn !== undefined &&
    amountIn > selected.maxAmountIn
  )
    throw recovery({
      message: `Route ${selected.route.name} reported spending more than maxAmountIn; reconcile operation ${context.operationId} before retrying`,
    })
  const fundedBalance = await balanceOf(options, client, account, resolved.token).catch(
    (cause: unknown) => {
      throw recovery({ cause })
    },
  )
  if (fundedBalance < requirement.amount)
    throw recovery({
      message: `Route completed without acquiring the required payment balance; reconcile operation ${context.operationId} before retrying`,
    })
  return Object.freeze({
    funding: acquiredReceipt({
      route: selected.route.name,
      input: {
        network: requirement.network,
        asset: selected.tokenIn.address,
        quotedAmount: selected.quote.amountIn,
        amount: amountIn,
      },
      output: { network: requirement.network, asset: resolved.token.address, amount: amountOut },
      reference: result?.reference,
    }),
  })
}

/** Quotes every funded input against every route and returns the cheapest live candidate. */
async function selectCandidate(acquisition: Acquisition, amountOut: bigint): Promise<Candidate> {
  const { options, context, client, account, requirement, resolved, deadlineAt } = acquisition
  const slippageBps = context.policy.maxSlippageBps
  const limits = context.policy.maxFundingSpend
  const jobs = (await fundedInputs(acquisition)).flatMap(({ balance, tokenIn }) =>
    options.routes.map((route) => ({ balance, route, tokenIn })),
  )
  const { results, failures } = await settleConcurrent(
    jobs,
    options.concurrency ?? defaultConcurrency,
    async ({ balance, route, tokenIn }): Promise<Candidate | undefined> => {
      // A provider-managed quote is an estimate, so it cannot meet a hard spending ceiling.
      if (limits && route.executionMode === 'providerManaged')
        throw new FundingError(
          `EVM route ${route.name} is provider-managed and cannot enforce maxFundingSpend`,
        )
      const quoted = await quoteRoute(
        route,
        {
          account,
          operationId: context.operationId,
          amountOut,
          chainId: resolved.chainId,
          client,
          deadlineAt,
          maxSlippageBps: slippageBps,
          tokenIn,
          tokenOut: resolved.token,
        },
        options.timeoutMs ?? defaultTimeoutMs,
        context.signal,
      )
      if (!quoted) return undefined
      const quote = Object.freeze(quoted)
      if (quote.amountIn <= 0n || !isLive(quote)) return undefined
      // Within one currency, a route's own quote cannot raise the price above par plus slippage:
      // a quote above that bound is refused, and the on-chain maximum input is clamped to it, so
      // fees and price impact use up the slippage allowance rather than adding to it.
      const parityBound = isSameCurrency(tokenIn, resolved.token)
        ? addSlippage(atDecimals(amountOut, resolved.token, tokenIn), slippageBps)
        : undefined
      // Stryker disable next-line ConditionalExpression: bigint > undefined is false, so the guard only documents intent
      if (parityBound !== undefined && quote.amountIn > parityBound)
        throw new FundingError(
          `EVM route ${route.name} quote exceeds the same-currency price bound`,
        )
      const slipped = addSlippage(quote.amountIn, slippageBps)
      // Stryker disable next-line ConditionalExpression,EqualityOperator: undefined < bigint is false, and at equality both branches yield the same amount
      const maxAmountIn = parityBound !== undefined && parityBound < slipped ? parityBound : slipped
      if (limits) {
        const debit = { network: requirement.network, asset: tokenIn.address }
        const limit = limits.find((entry) => assetKey(entry) === assetKey(debit))?.amount ?? 0n
        if (maxAmountIn > limit)
          throw new FundingLimitError({ ...debit, required: maxAmountIn, limit })
      }
      return maxAmountIn <= balance ? { route, tokenIn, quote, maxAmountIn } : undefined
    },
  )
  // Stryker disable next-line CallExpression: acquire rechecks the signal before executing, and an abort already settled the caller; this only skips ranking
  context.signal.throwIfAborted()
  const preferred = isPreferred(currencyOf(resolved.token))
  // The first configured candidate wins ties.
  const selected = results
    .filter(({ quote }) => isLive(quote))
    .reduce<Candidate | undefined>(
      (best, candidate) => (!best || preferred(candidate, best) ? candidate : best),
      undefined,
    )
  if (!selected)
    throw new NoRouteError('No trusted route can acquire the required payment asset', {
      cause: failureCause(failures, 'Route quote failures'),
    })
  if (deadlineAt <= Date.now())
    throw new FundingError('EVM funding deadline expired before route execution')
  return selected
}

/** Returns configured inputs that are eligible under policy and currently hold a balance. */
async function fundedInputs(
  acquisition: Acquisition,
): Promise<readonly Readonly<{ balance: bigint; tokenIn: EvmToken }>[]> {
  const { options, context, client, account, resolved } = acquisition
  const target = resolved.token
  const eligible = resolveTokens(options.inputs, resolved.chainId).filter(
    (token) =>
      token.address !== target.address &&
      (!context.policy.sameCurrencyOnly ||
        (!!token.currency && token.currency.toUpperCase() === target.currency?.toUpperCase())),
  )
  if (eligible.length === 0) throw new NoRouteError('No eligible payment asset is configured')
  // Unlike quotes, a failed balance read fails the acquisition at once rather than one candidate.
  const funded = (
    await Promise.all(
      eligible.map(async (tokenIn) => ({
        balance: await balanceOf(options, client, account, tokenIn),
        tokenIn,
      })),
    )
  ).filter(({ balance }) => balance > 0n)
  if (funded.length === 0)
    throw new InsufficientFundsError('No configured payment asset has a balance')
  return funded
}

function quoteRoute(
  route: EvmRoute,
  parameters: Omit<EvmQuoteRequest, 'signal'>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<EvmQuote | undefined> {
  return withTimeout(
    async (routeSignal) => route.quote(Object.freeze({ ...parameters, signal: routeSignal })),
    {
      milliseconds: Math.min(timeoutMs, untilDeadline(parameters.deadlineAt)),
      signal,
      timeoutError: () => new FundingError(`EVM route ${route.name} quote timed out`),
    },
  )
}

function isLive(quote: EvmQuote): boolean {
  return quote.expiresAt === undefined || quote.expiresAt > Date.now()
}

async function balanceOf(
  options: EvmFunderOptions,
  client: EvmClient,
  account: Address,
  token: EvmToken,
): Promise<bigint> {
  if (options.balance) return options.balance({ client, account, token })
  // No sender: an access key the chain has not published yet fails a call it sends.
  return (await readWithoutSender(client, {
    abi: erc20Abi,
    address: token.address,
    functionName: 'balanceOf',
    args: [account],
  })) as bigint
}

function resolveRequirement(
  requirement: PaymentRequirement,
  tokens: readonly Token[],
): Resolved | undefined {
  const { network } = requirement
  if (!isEvmNetwork(network)) return undefined
  const chainId = Number(network.slice('eip155:'.length))
  if (!Number.isSafeInteger(chainId)) return undefined
  const key = assetKey(requirement)
  const token = resolveTokens(tokens, chainId).find(
    (candidate) => assetKey({ network, asset: candidate.address }) === key,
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

/**
 * Whether `left` strictly precedes `right`: inputs in the target currency first, then other
 * currencies by code, then the lowest decimal-normalized input. Amounts are compared only within one
 * currency because no exchange rate is known.
 */
function isPreferred(targetCurrency: string) {
  return (left: Candidate, right: Candidate): boolean => {
    const leftCurrency = currencyOf(left.tokenIn)
    const rightCurrency = currencyOf(right.tokenIn)
    if (leftCurrency !== rightCurrency) {
      if (leftCurrency === targetCurrency) return true
      if (rightCurrency === targetCurrency) return false
      // Stryker disable next-line EqualityOperator: the currencies differ here, so < and <= agree
      return leftCurrency < rightCurrency
    }
    return (
      left.quote.amountIn * 10n ** BigInt(right.tokenIn.decimals) <
      right.quote.amountIn * 10n ** BigInt(left.tokenIn.decimals)
    )
  }
}

function currencyOf(token: EvmToken): string {
  return token.currency?.toUpperCase() ?? ''
}

/** Whether both tokens carry the same configured reference currency. */
function isSameCurrency(left: EvmToken, right: EvmToken): boolean {
  const currency = currencyOf(left)
  return currency !== '' && currency === currencyOf(right)
}

/** Converts an atomic amount of `from` to atomic units of `to` at par, rounding up. */
function atDecimals(amount: bigint, from: EvmToken, to: EvmToken): bigint {
  const scaled = amount * 10n ** BigInt(to.decimals)
  const unit = 10n ** BigInt(from.decimals)
  return (scaled + unit - 1n) / unit
}

/**
 * Runs work after every earlier holder of `key` releases it. Aborting `signal` while `holding`
 * is false releases this holder's turn at once, so a cancelled or timed-out acquisition waiting
 * for the lock or quoting does not block the account; work that has not executed yet then sees
 * the aborted signal and stops. Once `holding` is true, the turn is released only when the work
 * settles.
 */
async function withLock<value>(
  locks: Map<string, Promise<void>>,
  key: string,
  signal: AbortSignal,
  holding: () => boolean,
  run: () => Promise<value>,
): Promise<value> {
  const previous = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current)
  locks.set(key, tail)
  const abort = () => {
    if (!holding()) release()
  }
  // Stryker disable next-line ObjectLiteral,BooleanLiteral: a signal aborts at most once, and a repeated release is a no-op
  signal.addEventListener('abort', abort, { once: true })
  try {
    await previous
    return await run()
  } finally {
    // Stryker disable next-line CallExpression,StringLiteral: the linked signal never aborts after the work settles, and a left-behind listener would only repeat a no-op release
    signal.removeEventListener('abort', abort)
    release()
  }
}

function validateOptions(options: EvmFunderOptions): void {
  if (options.outputs.length === 0)
    throw new InvalidConfigurationError('At least one payment token is required')
  if (options.inputs.length === 0)
    throw new InvalidConfigurationError('At least one source token is required')
  if (options.routes.length === 0)
    throw new InvalidConfigurationError('At least one trusted route is required')
  assertQuoteOptions(options)
  for (const token of [...options.outputs, ...options.inputs]) {
    if (!isTokenDecimals(token.decimals))
      throw new InvalidConfigurationError('Token decimals must be an integer from 0 to 255')
    if (!Object.values(token.addresses).every(isEvmAddress))
      throw new InvalidConfigurationError('Token addresses must be EVM addresses')
  }
}

function optionsSnapshot(options: EvmFunderOptions): EvmFunderOptions {
  return Object.freeze({
    ...options,
    outputs: Object.freeze(options.outputs.map(tokenSnapshot)),
    routes: Object.freeze(options.routes.map(evmRoute)),
    inputs: Object.freeze(options.inputs.map(tokenSnapshot)),
  })
}

function tokenSnapshot(token: Token): Token {
  const snapshot = defineToken({
    addresses: Object.freeze({ ...token.addresses }),
    currency: token.currency,
    decimals: token.decimals,
    name: token.name,
    popular: token.popular,
    symbol: token.symbol,
  })
  // Viem tokens are callable; freezing in place keeps the call signature in the type.
  // Stryker disable next-line CallExpression: defense in depth; routes get resolved copies
  Object.freeze(snapshot)
  return snapshot
}
