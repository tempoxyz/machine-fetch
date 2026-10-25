import type { Address } from 'viem'
import { FundingError, FundingRecoveryError, InvalidConfigurationError } from '../core/errors.js'
import { sleep, untilDeadline } from '../core/time.js'
import { isEvmAddress, isPositive, isRecord } from '../core/validate.js'
import { evmRoute } from '../funders/evm.js'
import type {
  CrossChainRequest,
  CrossChainRoute,
  EstimatedCrossChainQuote,
} from '../interfaces/cross-chain.js'
import type { EvmQuoteRequest, EvmRoute } from '../interfaces/evm.js'

/** Wallet-action statuses Privy documents; any other status fails closed. */
const actionStatuses: readonly unknown[] = [
  'pending',
  'succeeded',
  'rejected',
  'failed',
] satisfies readonly PrivyAction['status'][]

/** Longest upstream text copied into an error message. */
const maxUpstreamText = 200

/** Narrow Privy SDK surface consumed by the adapters. */
export type PrivyClient = Readonly<{
  wallets(): Readonly<{
    swaps(): Readonly<{
      quote(walletId: string, parameters: PrivySwapRequest): Promise<PrivyQuoteResponse>
      execute(walletId: string, parameters: PrivySwapRequest): Promise<PrivyAction>
    }>
    actions: Readonly<{
      get(actionId: string, parameters: Readonly<{ wallet_id: string }>): Promise<unknown>
    }>
  }>
}>

/**
 * Privy request authorization material passed directly to the SDK. Like the other request types
 * here, it mirrors the SDK's shape exactly, so optional fields do not accept `undefined`.
 */
export type PrivyAuthorizationContext = Readonly<{
  authorization_private_keys?: string[]
  user_jwts?: string[]
  signatures?: string[]
  sign_fns?: ((payload: Uint8Array) => Promise<string>)[]
}>

/** Exact-output request body shared by Privy quote and execution calls. */
export type PrivySwapRequest = Readonly<{
  base_amount: string
  amount_type: 'exact_output'
  source: Readonly<{ asset_address: string; caip2: string }>
  destination: Readonly<{
    asset_address: string
    caip2: string
    destination_address?: string
  }>
  slippage_bps: number
  authorization_context?: PrivyAuthorizationContext
  idempotency_key?: string
}>

/** Privy quote fields validated by machine-fetch. */
export type PrivyQuoteResponse = Readonly<{
  caip2: string
  destination_caip2?: string
  input_token: string
  output_token: string
  input_amount: string
  est_output_amount: string
  minimum_output_amount: string
  expires_at?: number | undefined
}>

/** Privy wallet-action fields used for reconciliation and actual-spend reporting. */
export type PrivyAction = Readonly<{
  id: string
  type: string
  status: 'pending' | 'succeeded' | 'rejected' | 'failed'
  wallet_id: string
  caip2: string
  destination_caip2?: string
  input_token: string
  output_token: string
  input_amount: string | null
  output_amount: string | null
}>

/** Privy wallet identity used for signing and wallet actions. */
export type PrivyWallet = Readonly<{
  id: string
  address: Address
}>

/** Configuration for Privy-managed swap routes. */
export type PrivyRouteOptions = Readonly<{
  client: PrivyClient
  wallet: PrivyWallet
  /** Privy signer authorization; retained privately and never copied into quotes or receipts. */
  authorizationContext?: PrivyAuthorizationContext | undefined
  /** Status polling interval for same-chain swaps. @default 1000 */
  pollIntervalMs?: number | undefined
}>

/**
 * Creates an estimate-only, exact-output EVM route executed as a Privy wallet action. The request's
 * `operationId` is Privy's idempotency key, so retrying an operation resumes its action rather than
 * swapping again. Once Privy execution may have started, failures are `FundingRecoveryError`s for
 * the operation, with the wallet-action ID as `reference` when it is known.
 */
export function privyEvmRoute(options: PrivyRouteOptions): EvmRoute {
  const configured = validateOptions(options)
  return evmRoute({
    name: 'privy',
    executionMode: 'providerManaged',
    async quote(request) {
      assertWallet(request.account, configured.wallet.address)
      const response = await configured.client
        .wallets()
        .swaps()
        .quote(
          configured.wallet.id,
          withAuthorization(configured.authorizationContext, sameChainSwapParameters(request)),
        )
      const quote = parseQuote(response, sameChainTerms(request))
      return Object.freeze({
        amountIn: quote.amountIn,
        ...(quote.expiresAt === undefined ? {} : { expiresAt: quote.expiresAt }),
      })
    },
    async execute(request) {
      assertWallet(request.account, configured.wallet.address)
      const parameters = withAuthorization(configured.authorizationContext, {
        ...sameChainSwapParameters(request),
        idempotency_key: idempotencyKey(request.operationId),
      })
      const swaps = configured.client.wallets().swaps()
      assertSubmittable(request)
      // From here on Privy may have started the swap, so every failure requires recovery.
      let actionId: string
      try {
        const action = parseAction(await swaps.execute(configured.wallet.id, parameters))
        validateActionIdentity(action, configured.wallet.id)
        actionId = action.id
      } catch (cause) {
        throw new FundingRecoveryError(request.operationId, { cause })
      }
      try {
        const completed = await waitForAction(
          configured,
          actionId,
          request.deadlineAt,
          request.signal,
        )
        const amounts = validateAction(completed, sameChainTerms(request))
        return Object.freeze({ amountIn: amounts.amountIn, reference: actionId })
      } catch (cause) {
        throw new FundingRecoveryError(request.operationId, { cause, reference: actionId })
      }
    },
  })
}

/**
 * Creates a resumable, estimate-only Privy route for cross-network exact-output funding. The
 * request ID is Privy's idempotency key, and every accepted wallet action, even a failed one, is
 * returned for persistence so its status is reconciled rather than resubmitted.
 */
export function privyCrossChainRoute(
  options: PrivyRouteOptions,
): CrossChainRoute<EstimatedCrossChainQuote> {
  const configured = validateOptions(options)
  return Object.freeze({
    name: 'privy',
    executionMode: 'providerManaged' as const,
    async quote(request) {
      assertWallet(request.from.owner, configured.wallet.address)
      const response = await configured.client
        .wallets()
        .swaps()
        .quote(
          configured.wallet.id,
          withAuthorization(configured.authorizationContext, swapParameters(request)),
        )
      const quote = parseQuote(response, operationTerms(request))
      return Object.freeze({
        amountIn: quote.amountIn,
        amountOut: quote.amountOut,
        minAmountOut: quote.minAmountOut,
        expiresAt: Math.min(quote.expiresAt ?? request.deadlineAt, request.deadlineAt),
        reference: request.operationId,
      })
    },
    async submit({ request }) {
      assertWallet(request.from.owner, configured.wallet.address)
      const parameters = withAuthorization(configured.authorizationContext, {
        ...swapParameters(request),
        idempotency_key: idempotencyKey(request.operationId),
      })
      const swaps = configured.client.wallets().swaps()
      assertSubmittable(request)
      const action = parseAction(await swaps.execute(configured.wallet.id, parameters))
      validateActionIdentity(action, configured.wallet.id)
      return Object.freeze({ reference: action.id })
    },
    async status(operation, { signal }) {
      signal.throwIfAborted()
      if (!operation.reference)
        throw new FundingError(
          `Privy action ID is unavailable for operation ${operation.id}; reconcile it in Privy`,
        )
      const action = parseAction(
        await configured.client.wallets().actions.get(operation.reference, {
          wallet_id: configured.wallet.id,
        }),
      )
      validateActionIdentity(action, configured.wallet.id, operation.reference)
      checkStatus(action)
      if (action.status === 'pending') return Object.freeze({ status: 'pending' as const })
      if (action.status !== 'succeeded') return Object.freeze({ status: 'actionRequired' as const })
      const amounts = validateAction(action, operationTerms(operation.request))
      return Object.freeze({
        status: 'completed' as const,
        amountIn: amounts.amountIn,
        amountOut: amounts.amountOut,
      })
    },
  })
}

type Terms = Readonly<{
  amountOut: bigint
  fromAsset: string
  fromNetwork: string
  toAsset: string
  toNetwork: string
}>

type QuoteValues = Readonly<{
  amountIn: bigint
  amountOut: bigint
  minAmountOut: bigint
  expiresAt: number | undefined
}>

function validateOptions(value: PrivyRouteOptions): PrivyRouteOptions {
  if (typeof value.wallet.id !== 'string' || !value.wallet.id.trim())
    throw new InvalidConfigurationError('Privy wallet ID is required')
  if (!isEvmAddress(value.wallet.address))
    throw new InvalidConfigurationError('Privy wallet address must be an EVM address')
  if (value.pollIntervalMs !== undefined && !isPositive(value.pollIntervalMs))
    throw new InvalidConfigurationError('pollIntervalMs must be positive')
  return Object.freeze({ ...value, wallet: Object.freeze({ ...value.wallet }) })
}

/** An empty key would let Privy treat a retry as a new swap. */
function idempotencyKey(id: string): string {
  if (typeof id !== 'string' || !id.trim())
    throw new InvalidConfigurationError('Privy idempotency key must be a non-empty string')
  return id
}

/**
 * Checked synchronously immediately before Privy execute, so no await lets cancellation or the
 * deadline pass in between.
 */
function assertSubmittable(request: Readonly<{ deadlineAt: number; signal: AbortSignal }>): void {
  request.signal.throwIfAborted()
  if (request.deadlineAt <= Date.now())
    throw new FundingError('Privy swap deadline expired before execution')
}

function withAuthorization<const value extends object>(
  authorizationContext: PrivyAuthorizationContext | undefined,
  value: value,
): value & Readonly<{ authorization_context?: PrivyAuthorizationContext }> {
  return authorizationContext
    ? Object.freeze({ ...value, authorization_context: authorizationContext })
    : Object.freeze(value)
}

/** Same-chain exact-output swap with policy slippage. */
function sameChainSwapParameters(request: EvmQuoteRequest) {
  const network = `eip155:${request.chainId}`
  return {
    base_amount: request.amountOut.toString(),
    amount_type: 'exact_output' as const,
    source: { asset_address: request.tokenIn.address, caip2: network },
    destination: { asset_address: request.tokenOut.address, caip2: network },
    slippage_bps: request.maxSlippageBps,
  }
}

function sameChainTerms(request: EvmQuoteRequest): Terms {
  const network = `eip155:${request.chainId}`
  return {
    amountOut: request.amountOut,
    fromAsset: request.tokenIn.address,
    fromNetwork: network,
    toAsset: request.tokenOut.address,
    toNetwork: network,
  }
}

function swapParameters(request: CrossChainRequest) {
  return {
    base_amount: request.amountOut.toString(),
    amount_type: 'exact_output' as const,
    source: { asset_address: request.from.asset, caip2: request.from.network },
    destination: {
      asset_address: request.to.asset,
      caip2: request.to.network,
      destination_address: request.to.owner,
    },
    slippage_bps: request.maxSlippageBps,
  }
}

function operationTerms(request: Omit<CrossChainRequest, 'signal'>): Terms {
  return {
    amountOut: request.amountOut,
    fromAsset: request.from.asset,
    fromNetwork: request.from.network,
    toAsset: request.to.asset,
    toNetwork: request.to.network,
  }
}

function parseQuote(response: unknown, terms: Terms): QuoteValues {
  if (!isRecord(response)) throw new FundingError('Invalid Privy quote')
  const amountIn = parseAmount(response.input_amount, 'input amount')
  const amountOut = parseAmount(response.est_output_amount, 'estimated output amount')
  const minAmountOut = parseAmount(response.minimum_output_amount, 'minimum output amount')
  if (
    response.caip2 !== terms.fromNetwork ||
    !sameDestinationNetwork(response.destination_caip2, terms) ||
    !sameAsset(response.input_token, terms.fromAsset) ||
    !sameAsset(response.output_token, terms.toAsset) ||
    minAmountOut < terms.amountOut ||
    amountOut < minAmountOut
  )
    throw new FundingError('Privy quote does not match the requested exact output')
  let expiresAt: number | undefined
  if (response.expires_at !== undefined) {
    if (
      // Stryker disable next-line ConditionalExpression: Number.isSafeInteger also rejects non-numbers; typeof only narrows the type
      typeof response.expires_at !== 'number' ||
      !Number.isSafeInteger(response.expires_at) ||
      response.expires_at * 1_000 <= Date.now()
    )
      throw new FundingError('Privy quote expiry is invalid')
    // Privy reports Unix seconds; machine-fetch times are Unix milliseconds.
    expiresAt = response.expires_at * 1_000
  }
  return { amountIn, amountOut, minAmountOut, expiresAt }
}

function validateAction(
  action: PrivyAction,
  terms: Terms,
): Readonly<{
  amountIn: bigint
  amountOut: bigint
}> {
  if (
    action.type !== 'swap' ||
    // Stryker disable next-line ConditionalExpression: both callers pass only succeeded actions
    action.status !== 'succeeded' ||
    action.caip2 !== terms.fromNetwork ||
    !sameDestinationNetwork(action.destination_caip2, terms) ||
    !sameAsset(action.input_token, terms.fromAsset) ||
    !sameAsset(action.output_token, terms.toAsset)
  )
    throw new FundingError('Privy action does not match the funding operation')
  const amountIn = parseAmount(action.input_amount, 'actual input amount')
  const amountOut = parseAmount(action.output_amount, 'actual output amount')
  if (amountOut < terms.amountOut)
    throw new FundingError('Privy action delivered less than the requested exact output')
  return { amountIn, amountOut }
}

function validateActionIdentity(action: PrivyAction, walletId: string, actionId?: string): void {
  if (
    typeof action.id !== 'string' ||
    !action.id.trim() ||
    action.wallet_id !== walletId ||
    (actionId !== undefined && action.id !== actionId)
  )
    throw new FundingError('Privy action does not match the configured wallet or action ID')
}

async function waitForAction(
  options: PrivyRouteOptions,
  actionId: string,
  deadlineAt: number,
  signal: AbortSignal,
): Promise<PrivyAction> {
  while (true) {
    signal.throwIfAborted()
    if (deadlineAt <= Date.now()) throw new FundingError('Privy swap confirmation timed out')
    const action = parseAction(
      await options.client.wallets().actions.get(actionId, {
        wallet_id: options.wallet.id,
      }),
    )
    validateActionIdentity(action, options.wallet.id, actionId)
    checkStatus(action)
    if (action.status !== 'pending') {
      if (action.status !== 'succeeded')
        throw new FundingError(`Privy swap was ${action.status}${failureReason(action)}`)
      return action
    }
    await sleep(Math.min(options.pollIntervalMs ?? 1_000, untilDeadline(deadlineAt)), signal)
  }
}

function checkStatus(action: PrivyAction): void {
  if (!actionStatuses.includes(action.status))
    throw new FundingError(`Privy action status ${upstreamText(action.status)} is not recognized`)
}

/** Privy's failure message for a terminal action, when it sent one. */
function failureReason(action: PrivyAction): string {
  const reason = (action as Readonly<{ failure_reason?: unknown }>).failure_reason
  return isRecord(reason) && typeof reason.message === 'string'
    ? `: ${upstreamText(reason.message)}`
    : ''
}

/** Quotes untrusted provider text and bounds its length, so errors stay single-line and small. */
function upstreamText(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value)
  return text.length > maxUpstreamText ? `${text.slice(0, maxUpstreamText)}…` : text
}

function assertWallet(actual: Address, expected: Address): void {
  if (actual.toLowerCase() !== expected.toLowerCase())
    throw new FundingError('Privy wallet does not match the funding account')
}

function parseAmount(value: unknown, label: string): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value))
    throw new FundingError(`Privy ${label} is invalid`)
  const amount = BigInt(value)
  if (amount <= 0n) throw new FundingError(`Privy ${label} must be positive`)
  return amount
}

function parseAction(value: unknown): PrivyAction {
  if (!isRecord(value)) throw new FundingError('Invalid Privy wallet action')
  return value as PrivyAction
}

function sameAsset(actual: unknown, expected: string): boolean {
  return typeof actual === 'string' && actual.toLowerCase() === expected.toLowerCase()
}

function sameDestinationNetwork(actual: unknown, terms: Terms): boolean {
  return terms.fromNetwork === terms.toNetwork
    ? actual === undefined || actual === terms.toNetwork
    : actual === terms.toNetwork
}
