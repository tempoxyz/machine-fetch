import { FundingError, NoRouteError, RelayReconciliationError } from './errors.js'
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

/** Proof that provider execution reached a terminal, successful destination state. */
export type RelayExecutionResult = Readonly<{
  reference: string
  status: 'confirmed'
}>

/** A relay provider explicitly trusted by the application. */
export type RelayProvider = Readonly<{
  name: string
  quoteExactOutput(request: RelayQuoteRequest): MaybePromise<RelayQuote>
  execute(request: RelayExecutionRequest): MaybePromise<RelayExecutionResult>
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
  /** Maximum time allowed for one provider quote. @default 10 */
  quoteTimeoutSeconds?: number
}>

/** Default maximum number of simultaneous relay-provider quote operations. */
export const relayQuoteConcurrency = 4

/** Default timeout for one relay-provider quote. */
export const relayQuoteTimeoutSeconds = 10

/** Creates a source that obtains an exact payment shortfall through trusted relay providers. */
export function relayPayWith(options: RelayPayWithOptions): PaymentSource {
  validateOptions(options)
  const source = fundingAccountSnapshot(options.source)
  const destination = fundingAccountSnapshot(options.destination)
  const providers = Object.freeze(options.providers.map(providerSnapshot))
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
            source: 'relay-pay-with',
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
          await mapConcurrent(providers, quoteConcurrency, async (provider) => {
            try {
              const quote = Object.freeze(
                await quoteProvider(provider, request, quoteTimeoutSeconds),
              )
              return validQuote(quote, provider, request) ? { provider, quote } : undefined
            } catch {
              return undefined
            }
          })
        ).filter(
          (candidate): candidate is Readonly<{ provider: RelayProvider; quote: RelayQuote }> =>
            candidate !== undefined,
        )
        const liveCandidates = candidates.filter(({ provider, quote }) =>
          validQuote(quote, provider, request),
        )
        const selected = liveCandidates.sort((left, right) =>
          compareQuotes(left.quote, right.quote),
        )[0]
        if (!selected) throw new NoRouteError('No trusted relay can fund the payment')

        let result: RelayExecutionResult
        try {
          const candidate: unknown = await selected.provider.execute(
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
            source: selected.provider.name,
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

function validQuote(
  quote: RelayQuote,
  provider: RelayProvider,
  request: RelayQuoteRequest,
): boolean {
  return (
    typeof quote.amountIn === 'bigint' &&
    typeof quote.provider === 'string' &&
    typeof quote.operationId === 'string' &&
    typeof quote.reference === 'string' &&
    quote.provider === provider.name &&
    quote.operationId === request.operationId &&
    quote.amountIn > 0n &&
    quote.reference.length > 0 &&
    (quote.expiresAt === undefined || Number.isSafeInteger(quote.expiresAt)) &&
    Math.min(quote.expiresAt ?? request.deadline, request.deadline) > nowSeconds()
  )
}

async function quoteProvider(
  provider: RelayProvider,
  request: RelayQuoteRequest,
  timeoutSeconds: number,
): Promise<RelayQuote> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  request.signal.addEventListener('abort', abort, { once: true })
  const providerRequest = Object.freeze({ ...request, signal: controller.signal })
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
    rejectTimeout(new FundingError(`Relay provider ${provider.name} quote timed out`))
  }, timeoutMilliseconds)
  try {
    return await Promise.race([provider.quoteExactOutput(providerRequest), timedOut])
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
  if (options.providers.length === 0)
    throw new FundingError('At least one trusted relay provider is required')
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
  for (const provider of options.providers) {
    if (typeof provider.name !== 'string' || !provider.name.trim())
      throw new FundingError('Relay provider name must be a non-empty string')
    if (names.has(provider.name))
      throw new FundingError(`Duplicate relay provider: ${provider.name}`)
    names.add(provider.name)
  }
  fundingAccountSnapshot(options.source)
  fundingAccountSnapshot(options.destination)
}

function fundingAccountSnapshot(account: FundingAccount): FundingAccount {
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

function providerSnapshot(provider: RelayProvider): RelayProvider {
  return Object.freeze({
    name: provider.name,
    execute: provider.execute.bind(provider),
    quoteExactOutput: provider.quoteExactOutput.bind(provider),
  })
}

async function readBalance(
  read: RelayPayWithOptions['readDestinationBalance'],
  account: FundingAccount,
): Promise<bigint> {
  const balance = await read(account)
  if (typeof balance !== 'bigint' || balance < 0n)
    throw new FundingError('Destination balance must be a non-negative bigint')
  return balance
}
