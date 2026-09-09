import { FundingError } from '../errors.js'
import { immutableSnapshot } from '../immutable.js'
import type { RelayProvider, RelayQuote, RelayQuoteRequest } from '../relay.js'
import type { MaybePromise } from '../types.js'

/** Transaction fields returned in a Relay Protocol step. Execution must validate them before use. */
export type RelayProtocolTransactionData = Readonly<Record<string, unknown>> &
  Readonly<{
    chainId?: number
    data?: string
    from?: string
    to?: string
    value?: string
  }>

/** One executable or checkable item in a Relay Protocol step. */
export type RelayProtocolStepItem = Readonly<Record<string, unknown>> &
  Readonly<{
    check?: Readonly<{ endpoint?: string; method?: string }>
    data?: RelayProtocolTransactionData
    status?: string
  }>

/** One Relay Protocol execution step. */
export type RelayProtocolStep = Readonly<Record<string, unknown>> &
  Readonly<{
    id?: string
    items?: readonly RelayProtocolStepItem[]
    kind?: string
    requestId?: string
  }>

/** Relevant, validated fields plus provider-specific data from a Relay Protocol quote response. */
export type RelayProtocolQuote = Readonly<Record<string, unknown>> &
  Readonly<{
    details?: Readonly<{
      currencyIn?: RelayProtocolCurrencyAmount
      currencyOut?: RelayProtocolCurrencyAmount
      recipient?: string
      sender?: string
    }>
    steps?: readonly RelayProtocolStep[]
  }>

type RelayProtocolCurrencyAmount = Readonly<{
  amount?: string
  currency?: Readonly<{ address?: string; chainId?: number }>
}>

/** Configuration for the explicitly trusted Relay Protocol adapter. */
export type RelayProtocolOptions = Readonly<{
  /** Executes every step and waits for Relay to report terminal success. */
  executeQuoteAndWait(
    quote: RelayProtocolQuote,
    context: Readonly<{ request: RelayQuoteRequest; signal: AbortSignal }>,
  ): MaybePromise<Readonly<{ reference?: string; status: 'confirmed' }>>
  /** Relay API base URL. @default https://api.relay.link */
  apiUrl?: string
  /** Fetch implementation override. @default globalThis.fetch */
  fetch?: typeof globalThis.fetch
}>

/**
 * Creates the Relay Protocol provider for `relayPayWith`.
 *
 * This adapter fetches and validates exact-output quotes. The required `executeQuoteAndWait`
 * callback keeps wallet/provider trust, signing, and terminal status confirmation explicit.
 */
export function relayProtocol(options: RelayProtocolOptions): RelayProvider {
  const fetchQuote = options.fetch ?? globalThis.fetch
  const apiUrl = (options.apiUrl ?? 'https://api.relay.link').replace(/\/$/, '')
  const providerQuotes = new WeakMap<RelayQuote, RelayProtocolQuote>()
  return Object.freeze({
    name: 'relay-protocol',
    async quoteExactOutput(request) {
      const response = await fetchQuote(`${apiUrl}/quote/v2`, {
        body: JSON.stringify({
          amount: request.amountOut.toString(),
          destinationChainId: request.destination.chainId,
          destinationCurrency: request.destination.asset,
          enableTrueExactOutput: true,
          originChainId: request.source.chainId,
          originCurrency: request.source.asset,
          recipient: request.destination.account,
          refundTo: request.source.account,
          slippageTolerance: request.maxSlippageBps.toString(),
          tradeType: 'EXACT_OUTPUT',
          user: request.source.account,
        }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
        signal: request.signal,
      })
      if (!response.ok)
        throw new FundingError(`Relay Protocol quote request failed with HTTP ${response.status}`)
      const providerQuote = immutableSnapshot((await response.json()) as RelayProtocolQuote)
      const amountIn = validateProviderQuote(providerQuote, request)
      const reference = providerQuote.steps?.find((step) => step.requestId)?.requestId
      if (!reference) throw new FundingError('Relay Protocol quote has no request ID')
      const quote = Object.freeze({
        amountIn,
        data: providerQuote,
        expiresAt: request.deadline,
        operationId: request.operationId,
        provider: 'relay-protocol',
        reference,
      })
      providerQuotes.set(quote, providerQuote)
      return quote
    },
    async execute({ quote, request }) {
      const providerQuote = providerQuotes.get(quote)
      if (!providerQuote)
        throw new FundingError('Relay Protocol can execute only quotes created by this provider')
      if (request.signal.aborted) throw new FundingError('Relay Protocol execution was aborted')
      const result = await options.executeQuoteAndWait(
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

function validateProviderQuote(quote: RelayProtocolQuote, request: RelayQuoteRequest): bigint {
  const input = quote.details?.currencyIn
  const output = quote.details?.currencyOut
  if (!input?.currency || !output?.currency)
    throw new FundingError('Relay Protocol quote is missing currency details')
  if (
    input.currency.chainId !== request.source.chainId ||
    input.currency.address?.toLowerCase() !== request.source.asset.toLowerCase()
  )
    throw new FundingError('Relay Protocol quote changed the source asset')
  if (
    output.currency.chainId !== request.destination.chainId ||
    output.currency.address?.toLowerCase() !== request.destination.asset.toLowerCase()
  )
    throw new FundingError('Relay Protocol quote changed the destination asset')
  if (quote.details?.sender?.toLowerCase() !== request.source.account.toLowerCase())
    throw new FundingError('Relay Protocol quote changed the source account')
  if (quote.details?.recipient?.toLowerCase() !== request.destination.account.toLowerCase())
    throw new FundingError('Relay Protocol quote changed the destination account')
  if (output.amount !== request.amountOut.toString())
    throw new FundingError('Relay Protocol quote changed the exact output amount')
  if (!input.amount || !/^\d+$/.test(input.amount) || BigInt(input.amount) <= 0n)
    throw new FundingError('Relay Protocol quote has an invalid input amount')
  return BigInt(input.amount)
}
