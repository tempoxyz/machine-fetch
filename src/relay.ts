import { FundingError, NoRouteError } from './errors.js'
import type { FundingAccount } from './presets.js'
import type { MaybePromise, PaymentSource } from './types.js'

/** Inputs shared by every quote for one exact-output relay operation. */
export type RelayQuoteRequest = Readonly<{
  amountOut: bigint
  deadline: number
  destination: FundingAccount
  maxSlippageBps: number
  operationId: string
  signal: AbortSignal
  source: FundingAccount
}>

/** A provider-bound exact-output quote. */
export type RelayQuote = Readonly<{
  amountIn: bigint
  data?: unknown
  expiresAt?: number
  operationId: string
  provider: string
  reference: string
}>

/** Inputs used to execute a previously validated relay quote. */
export type RelayExecutionRequest = Readonly<{
  quote: RelayQuote
  request: RelayQuoteRequest
}>

/** A relay provider explicitly trusted by the application. */
export type RelayProvider = Readonly<{
  name: string
  quoteExactOutput(request: RelayQuoteRequest): MaybePromise<RelayQuote>
  execute(request: RelayExecutionRequest): MaybePromise<Readonly<{ reference: string }>>
}>

/** Options for exact-output cross-network payment funding. */
export type RelayPayWithOptions = Readonly<{
  destination: FundingAccount
  providers: readonly RelayProvider[]
  source: FundingAccount
  readDestinationBalance(account: FundingAccount): MaybePromise<bigint>
  /** Stable operation identity override for durable reconciliation. */
  createOperationId?(requirementKey: string): string
  /** Maximum simultaneous provider quote calls. @default 4 */
  quoteConcurrency?: number
}>

/** Default maximum number of simultaneous relay-provider quote operations. */
export const relayQuoteConcurrency = 4

/** Creates a source that obtains an exact payment shortfall through trusted relay providers. */
export function relayPayWith(options: RelayPayWithOptions): PaymentSource {
  validateOptions(options)
  return {
    name: 'relay-pay-with',
    resolve(requirement) {
      if (
        requirement.network !== options.destination.network ||
        requirement.asset.toLowerCase() !== options.destination.asset.toLowerCase()
      )
        return undefined
      return {
        ...requirement,
        asset: options.destination.asset,
        currency: options.destination.currency,
        decimals: options.destination.decimals,
      }
    },
    async prepare(requirement, { policy }) {
      if (
        requirement.network !== options.destination.network ||
        requirement.asset.toLowerCase() !== options.destination.asset.toLowerCase()
      )
        throw new FundingError('Relay destination does not match the selected payment')
      if (
        policy.sameCurrencyOnly &&
        options.source.currency.toUpperCase() !== options.destination.currency.toUpperCase()
      )
        throw new NoRouteError('Relay source and destination currencies do not match')

      const balance = await options.readDestinationBalance(options.destination)
      if (balance >= requirement.amount)
        return {
          funding: {
            source: 'relay-pay-with',
            status: 'available',
            network: options.destination.network,
            assetOut: options.destination.asset,
            amountOut: requirement.amount,
          },
        }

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
      const deadline = nowSeconds() + policy.deadlineSeconds

      return beforeDeadline(deadline, operationId, async (signal) => {
        const request: RelayQuoteRequest = {
          amountOut,
          deadline,
          destination: options.destination,
          maxSlippageBps: policy.maxSlippageBps,
          operationId,
          signal,
          source: options.source,
        }
        const candidates = (
          await mapConcurrent(
            options.providers,
            options.quoteConcurrency ?? relayQuoteConcurrency,
            async (provider) => {
              try {
                const quote = await provider.quoteExactOutput(request)
                return validQuote(quote, provider, request) ? { provider, quote } : undefined
              } catch {
                return undefined
              }
            },
          )
        ).filter(
          (candidate): candidate is Readonly<{ provider: RelayProvider; quote: RelayQuote }> =>
            candidate !== undefined,
        )
        const selected = candidates.sort((left, right) => compareQuotes(left.quote, right.quote))[0]
        if (!selected) throw new NoRouteError('No trusted relay can fund the payment')

        const result = await selected.provider.execute({ quote: selected.quote, request })
        const fundedBalance = await options.readDestinationBalance(options.destination)
        if (fundedBalance < requirement.amount)
          throw new FundingError('Relay completed without acquiring the required payment balance')
        return {
          funding: {
            source: selected.provider.name,
            status: 'acquired',
            network: options.destination.network,
            assetIn: options.source.asset,
            amountIn: selected.quote.amountIn,
            assetOut: options.destination.asset,
            amountOut,
            reference: result.reference,
          },
        }
      })
    },
  }
}

function validQuote(
  quote: RelayQuote,
  provider: RelayProvider,
  request: RelayQuoteRequest,
): boolean {
  return (
    quote.provider === provider.name &&
    quote.operationId === request.operationId &&
    quote.amountIn > 0n &&
    quote.reference.length > 0 &&
    (quote.expiresAt === undefined || quote.expiresAt > nowSeconds())
  )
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
        new FundingError(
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
  if (options.providers.length === 0)
    throw new FundingError('At least one trusted relay provider is required')
  if (
    options.quoteConcurrency !== undefined &&
    (!Number.isInteger(options.quoteConcurrency) || options.quoteConcurrency <= 0)
  )
    throw new FundingError('quoteConcurrency must be a positive integer')
}
