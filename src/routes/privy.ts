import { type Address, getAddress } from 'viem'
import { FundingError } from '../core/errors.js'
import { evmRoute } from '../funders/evm.js'
import type { MaybePromise } from '../interfaces/common.js'
import type {
  CrossChainOperation,
  EstimatedCrossChainQuote,
  EstimatedCrossChainRoute,
} from '../interfaces/operation.js'
import type { CrossChainRequest, EvmExec, EvmRoute } from '../interfaces/route.js'

/** Narrow Privy SDK surface consumed by the adapters. */
export type PrivyClient = Readonly<{
  wallets(): Readonly<{
    swaps(): Readonly<{
      quote(walletId: string, parameters: PrivySwapParameters): Promise<PrivyQuoteResponse>
      execute(walletId: string, parameters: PrivySwapParameters): Promise<PrivyAction>
    }>
    actions: Readonly<{
      get(actionId: string, parameters: Readonly<{ wallet_id: string }>): Promise<unknown>
    }>
  }>
}>

/** Privy request authorization material passed directly to the SDK. */
export type PrivyAuthorizationContext = Readonly<{
  authorization_private_keys?: string[]
  user_jwts?: string[]
  signatures?: string[]
  sign_fns?: ((payload: Uint8Array) => Promise<string>)[]
}>

/** Exact-output parameters shared by Privy quote and execution calls. */
export type PrivySwapParameters = Readonly<{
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
  expires_at?: number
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

/** Shared configuration for Privy-managed swap routes. */
export type PrivyRouteOptions = Readonly<{
  client: PrivyClient
  wallet: PrivyWallet
  /** Privy signer authorization; retained privately and never copied into quotes or receipts. */
  authorizationContext?: PrivyAuthorizationContext
  /** Status polling interval for same-chain swaps. @default 1000 */
  pollIntervalMs?: number
}>

/** Configuration for same-chain Privy swaps with retry-safe provider idempotency. */
export type PrivySwapOptions = PrivyRouteOptions &
  Readonly<{
    /** Return one stable ID per intended acquisition; reuse it only to recover that acquisition. */
    id(request: EvmExec): MaybePromise<string>
  }>

/** Creates an estimate-only, exact-output EVM route executed as a Privy wallet action. */
export function privySwap(options: PrivySwapOptions): EvmRoute {
  const configured = validateOptions(options)
  return evmRoute({
    name: 'privy',
    executionMode: 'provider-managed',
    async quote(request) {
      const response = await configured.client
        .wallets()
        .swaps()
        .quote(
          configured.wallet.id,
          withAuthorization(configured.authorizationContext, {
            base_amount: request.amountOut.toString(),
            amount_type: 'exact_output' as const,
            source: { asset_address: request.tokenIn.address, caip2: `eip155:${request.chainId}` },
            destination: {
              asset_address: request.tokenOut.address,
              caip2: `eip155:${request.chainId}`,
            },
            slippage_bps: request.maxSlippageBps ?? 100,
          }),
        )
      const quote = parseQuote(response, {
        amountOut: request.amountOut,
        fromAsset: request.tokenIn.address,
        fromNetwork: `eip155:${request.chainId}`,
        toAsset: request.tokenOut.address,
        toNetwork: `eip155:${request.chainId}`,
      })
      return Object.freeze({
        amountIn: quote.amountIn,
        ...(quote.expiresAt === undefined ? {} : { expiresAt: quote.expiresAt }),
        data: Object.freeze({
          estimatedAmountOut: quote.amountOut,
          minimumAmountOut: quote.minAmountOut,
        }),
      })
    },
    async execute(request) {
      request.signal?.throwIfAborted()
      assertWallet(request.account, configured.wallet.address)
      const operationId = await configured.id(request)
      if (typeof operationId !== 'string' || !operationId.trim())
        throw new FundingError('Privy operation ID must be a non-empty string')
      const network = `eip155:${request.chainId}`
      const action = parseAction(
        await configured.client
          .wallets()
          .swaps()
          .execute(
            configured.wallet.id,
            withAuthorization(configured.authorizationContext, {
              base_amount: request.amountOut.toString(),
              amount_type: 'exact_output' as const,
              source: { asset_address: request.tokenIn.address, caip2: network },
              destination: { asset_address: request.tokenOut.address, caip2: network },
              idempotency_key: operationId,
              slippage_bps: request.maxSlippageBps ?? 100,
            }),
          ),
      )
      validateActionIdentity(action, configured.wallet.id)
      const completed = await waitForAction(configured, action.id, request.deadline, request.signal)
      const amounts = validateAction(completed, {
        amountOut: request.amountOut,
        fromAsset: request.tokenIn.address,
        fromNetwork: network,
        toAsset: request.tokenOut.address,
        toNetwork: network,
      })
      return Object.freeze({ amountIn: amounts.amountIn, reference: completed.id })
    },
  })
}

/** Creates a resumable, estimate-only Privy route for cross-network exact-output funding. */
export function privyRoute(options: PrivyRouteOptions): EstimatedCrossChainRoute {
  const configured = validateOptions(options)
  return Object.freeze({
    name: 'privy',
    executionMode: 'provider-managed' as const,
    async quote(request) {
      assertRelayWallet(request, configured.wallet.address)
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
        expiresAt: Math.min(quote.expiresAt ?? request.deadline, request.deadline),
        reference: request.id,
      })
    },
    async submit({ request }) {
      request.signal.throwIfAborted()
      assertRelayWallet(request, configured.wallet.address)
      const action = parseAction(
        await configured.client
          .wallets()
          .swaps()
          .execute(
            configured.wallet.id,
            withAuthorization(configured.authorizationContext, {
              ...swapParameters(request),
              idempotency_key: request.id,
            }),
          ),
      )
      validateActionIdentity(action, configured.wallet.id)
      if (action.status === 'failed' || action.status === 'rejected')
        throw new FundingError(`Privy swap was ${action.status}`)
      return Object.freeze({ reference: action.id })
    },
    async status(operation: CrossChainOperation<EstimatedCrossChainQuote>, { signal }) {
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
      const identity = { actionId: operation.reference, walletId: configured.wallet.id }
      validateActionIdentity(action, identity.walletId, identity.actionId)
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
  expiresAt?: number
}>

function validateOptions<const options extends PrivyRouteOptions>(value: options): options {
  if (!value.wallet.id.trim()) throw new FundingError('Privy wallet ID is required')
  if (
    value.pollIntervalMs !== undefined &&
    (!Number.isFinite(value.pollIntervalMs) || value.pollIntervalMs <= 0)
  )
    throw new FundingError('pollIntervalMs must be positive')
  return Object.freeze({
    ...value,
    wallet: Object.freeze({ ...value.wallet, address: getAddress(value.wallet.address) }),
  }) as options
}

function withAuthorization<const value extends object>(
  authorizationContext: PrivyAuthorizationContext | undefined,
  value: value,
): value & Readonly<{ authorization_context?: PrivyAuthorizationContext }> {
  return authorizationContext
    ? Object.freeze({ ...value, authorization_context: authorizationContext })
    : Object.freeze(value)
}

function swapParameters(request: CrossChainRequest) {
  return {
    base_amount: request.amountOut.toString(),
    amount_type: 'exact_output' as const,
    source: { asset_address: request.from.asset, caip2: request.from.network },
    destination: {
      asset_address: request.to.asset,
      caip2: request.to.network,
      destination_address: request.to.account,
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
      typeof response.expires_at !== 'number' ||
      !Number.isSafeInteger(response.expires_at) ||
      response.expires_at <= nowSeconds()
    )
      throw new FundingError('Privy quote expiry is invalid')
    expiresAt = response.expires_at
  }
  return { amountIn, amountOut, minAmountOut, ...(expiresAt === undefined ? {} : { expiresAt }) }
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
  deadline: number,
  signal?: AbortSignal,
): Promise<PrivyAction> {
  while (true) {
    signal?.throwIfAborted()
    if (deadline <= nowSeconds()) throw new FundingError('Privy swap confirmation timed out')
    const action = parseAction(
      await options.client.wallets().actions.get(actionId, {
        wallet_id: options.wallet.id,
      }),
    )
    validateActionIdentity(action, options.wallet.id, actionId)
    if (action.status !== 'pending') {
      if (action.status !== 'succeeded') throw new FundingError(`Privy swap was ${action.status}`)
      return action
    }
    await pause(options.pollIntervalMs ?? 1_000, deadline, signal)
  }
}

function pause(milliseconds: number, deadline: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const duration = Math.max(0, Math.min(milliseconds, deadline * 1_000 - Date.now()))
    const abort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, duration)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

function assertRelayWallet(request: Omit<CrossChainRequest, 'signal'>, wallet: Address): void {
  assertWallet(request.from.account, wallet)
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

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1_000)
}
