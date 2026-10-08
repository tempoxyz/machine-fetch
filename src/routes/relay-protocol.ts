import { FundingError } from '../core/errors.js'
import { immutableSnapshot } from '../core/immutable.js'
import type { MaybePromise } from '../interfaces/common.js'
import type {
  GuaranteedRelayQuote,
  GuaranteedResumableRelayRoute,
  RelayOperation,
} from '../interfaces/operation.js'
import type { RelayQuote, RelayRequest, RelayRoute } from '../interfaces/route.js'

/** Transaction fields returned in a Relay Protocol step. Execution must validate them before use. */
type RelayTx = Readonly<Record<string, unknown>> &
  Readonly<{
    chainId?: number
    data?: string
    from?: string
    to?: string
    value?: string
  }>

/** One executable or checkable item in a Relay Protocol step. */
type RelayItem = Readonly<Record<string, unknown>> &
  Readonly<{
    check?: Readonly<{ endpoint?: string; method?: string }>
    data?: RelayTx
    status?: string
  }>

/** One Relay Protocol execution step. */
type RelayStep = Readonly<Record<string, unknown>> &
  Readonly<{
    id?: string
    items?: readonly RelayItem[]
    kind?: string
    requestId?: string
    depositAddress?: string
  }>

/** Relevant, validated fields plus provider-specific data from a Relay Protocol quote response. */
export type RelayApiQuote = Readonly<Record<string, unknown>> &
  Readonly<{
    details?: Readonly<{
      currencyIn?: RelayProtocolCurrencyAmount
      currencyOut?: RelayProtocolCurrencyAmount
      recipient?: string
      sender?: string
    }>
    steps?: readonly RelayStep[]
  }>

type RelayProtocolCurrencyAmount = Readonly<{
  amount?: string
  currency?: Readonly<{ address?: string; chainId?: number }>
}>

/** Configuration for the explicitly trusted Relay Protocol route. */
export type RelayProtocolOptions = Readonly<{
  /** Executes every step and waits for Relay to report terminal success. */
  execute(
    quote: RelayApiQuote,
    context: Readonly<{ request: RelayRequest; signal: AbortSignal }>,
  ): MaybePromise<Readonly<{ reference?: string; status: 'confirmed' }>>
  /** Relay API base URL. @default https://api.relay.link */
  url?: string
  /** Fetch implementation override. @default globalThis.fetch */
  fetch?: typeof globalThis.fetch
  /** Request a single-use strict deposit address. Unsupported origin chains reject the quote. */
  useDepositAddress?: boolean
}>

/** Wallet-owned spending bounds and recoverable execution for Relay Protocol. */
export type ResumableRelayProtocolOptions = Pick<
  RelayProtocolOptions,
  'fetch' | 'url' | 'useDepositAddress'
> &
  Readonly<{
    /** Validate executable source debits, gas maxima, and quote validity before submission. */
    guarantees(
      quote: RelayApiQuote,
      request: RelayRequest,
    ): MaybePromise<Pick<GuaranteedRelayQuote, 'maxAmountIn' | 'fees' | 'expiresAt'>>
    submit(quote: RelayApiQuote, request: RelayRequest): MaybePromise<{ reference: string }>
    /** Recover via operation.quote.reference even when no submission reference was saved. */
    status: GuaranteedResumableRelayRoute['status']
  }>

/** Creates a resumable Relay route with application-supplied signing and status lookup. */
export function resumableRelayProtocol(
  options: ResumableRelayProtocolOptions,
): GuaranteedResumableRelayRoute {
  return Object.freeze({
    name: 'relay-protocol',
    async quote(request) {
      const quote = await fetchRelayQuote(options, request)
      const guarantees = await options.guarantees(quote.data as RelayApiQuote, request)
      return immutableSnapshot({
        ...guarantees,
        ...quote,
        expiresAt: guarantees.expiresAt,
        amountOut: request.amountOut,
        minAmountOut: request.amountOut,
      })
    },
    async submit({ quote, request }) {
      request.signal.throwIfAborted()
      const providerQuote = quote.data as RelayApiQuote
      validateProviderQuote(providerQuote, request)
      return options.submit(providerQuote, request)
    },
    status(operation: RelayOperation, context) {
      return options.status(operation, context)
    },
  })
}

/**
 * Creates the Relay Protocol route for `relayFund`.
 *
 * This adapter fetches and validates exact-output quotes. The required `execute`
 * callback keeps wallet and service trust, signing, and terminal status confirmation explicit.
 */
export function relayProtocol(options: RelayProtocolOptions): RelayRoute {
  const providerQuotes = new WeakMap<RelayQuote, RelayApiQuote>()
  return Object.freeze({
    name: 'relay-protocol',
    async quote(request) {
      const quote = await fetchRelayQuote(options, request)
      providerQuotes.set(quote, quote.data as RelayApiQuote)
      return quote
    },
    async execute({ quote, request }) {
      const providerQuote = providerQuotes.get(quote)
      if (!providerQuote)
        throw new FundingError('Relay Protocol can execute only quotes created by this route')
      if (request.signal.aborted) throw new FundingError('Relay Protocol execution was aborted')
      const result = await options.execute(
        providerQuote,
        Object.freeze({ request, signal: request.signal }),
      )
      if (result.status !== 'confirmed')
        throw new FundingError('Relay Protocol execution did not reach terminal success')
      return Object.freeze({
        reference: result.reference ?? quote.reference,
        status: 'confirmed' as const,
      })
    },
  })
}

async function fetchRelayQuote(
  options: Pick<RelayProtocolOptions, 'fetch' | 'url' | 'useDepositAddress'>,
  request: RelayRequest,
): Promise<RelayQuote> {
  const fetchQuote = options.fetch ?? globalThis.fetch
  const url = (options.url ?? 'https://api.relay.link').replace(/\/$/, '')
  const response = await fetchQuote(`${url}/quote/v2`, {
    body: JSON.stringify({
      amount: request.amountOut.toString(),
      destinationChainId: request.to.chainId,
      destinationCurrency: request.to.asset,
      enableTrueExactOutput: true,
      includeProtocolData: true,
      ...(options.useDepositAddress ? { useDepositAddress: true, strict: true } : {}),
      originChainId: request.from.chainId,
      originCurrency: request.from.asset,
      recipient: request.to.account,
      refundTo: request.from.account,
      slippageTolerance: request.maxSlippageBps.toString(),
      tradeType: 'EXACT_OUTPUT',
      user: request.from.account,
    }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
    signal: request.signal,
  })
  if (!response.ok)
    throw new FundingError(`Relay Protocol quote request failed with HTTP ${response.status}`)
  const providerQuote = immutableSnapshot((await response.json()) as RelayApiQuote)
  const amountIn = validateProviderQuote(providerQuote, request)
  const reference = providerQuote.steps?.find((step) => step.requestId)?.requestId
  if (!reference) throw new FundingError('Relay Protocol quote has no request ID')
  return Object.freeze({
    amountIn,
    data: providerQuote,
    expiresAt: request.deadline,
    reference,
  })
}

function validateProviderQuote(quote: RelayApiQuote, request: RelayRequest): bigint {
  const input = quote.details?.currencyIn
  const output = quote.details?.currencyOut
  if (!input?.currency || !output?.currency)
    throw new FundingError('Relay Protocol quote is missing currency details')
  if (
    input.currency.chainId !== request.from.chainId ||
    input.currency.address?.toLowerCase() !== request.from.asset.toLowerCase()
  )
    throw new FundingError('Relay Protocol quote changed the source asset')
  if (
    output.currency.chainId !== request.to.chainId ||
    output.currency.address?.toLowerCase() !== request.to.asset.toLowerCase()
  )
    throw new FundingError('Relay Protocol quote changed the destination asset')
  if (quote.details?.sender?.toLowerCase() !== request.from.account.toLowerCase())
    throw new FundingError('Relay Protocol quote changed the source account')
  if (quote.details?.recipient?.toLowerCase() !== request.to.account.toLowerCase())
    throw new FundingError('Relay Protocol quote changed the destination account')
  if (output.amount !== request.amountOut.toString())
    throw new FundingError('Relay Protocol quote changed the exact output amount')
  if (!input.amount || !/^\d+$/.test(input.amount) || BigInt(input.amount) <= 0n)
    throw new FundingError('Relay Protocol quote has an invalid input amount')
  return BigInt(input.amount)
}
