import type { Address } from 'viem'
import { FundingError, InvalidConfigurationError, SourceBalanceError } from '../core/errors.js'
import { immutableSnapshot } from '../core/immutable.js'
import { isRecord } from '../core/validate.js'
import type {
  BoundedCrossChainQuote,
  CrossChainRequest,
  CrossChainRoute,
  EvmTokenAccount,
} from '../interfaces/cross-chain.js'
import type { EvmClient } from '../interfaces/evm.js'
import {
  clientsOf,
  depositoriesOf,
  type RelayViem,
  relayChains,
  viemBalance,
  viemDelivered,
  viemGuarantees,
  viemStatus,
  viemSubmit,
} from './relay-viem.js'

/** Transaction fields returned in a Relay Protocol step. Execution must validate them before use. */
export type RelayTx = Readonly<Record<string, unknown>> &
  Readonly<{
    chainId?: number | undefined
    data?: string | undefined
    from?: string | undefined
    /** Provider gas estimate; used only as an upper bound, never as the signed gas limit. */
    gas?: string | undefined
    to?: string | undefined
    value?: string | undefined
  }>

/** One executable or checkable item in a Relay Protocol step. */
export type RelayItem = Readonly<Record<string, unknown>> &
  Readonly<{
    check?:
      | (Readonly<Record<string, unknown>> &
          Readonly<{ endpoint?: string | undefined; method?: string | undefined }>)
      | undefined
    data?: RelayTx | undefined
    status?: string | undefined
  }>

/** One Relay Protocol execution step. */
export type RelayStep = Readonly<Record<string, unknown>> &
  Readonly<{
    id?: string | undefined
    items?: readonly RelayItem[] | undefined
    kind?: string | undefined
    requestId?: string | undefined
    depositAddress?: string | undefined
  }>

/** A source or destination amount in a Relay Protocol quote. */
export type RelayProtocolCurrencyAmount = Readonly<Record<string, unknown>> &
  Readonly<{
    /** Canonical decimal integer string in atomic units. */
    amount: string
    currency: Readonly<Record<string, unknown>> & Readonly<{ address: string; chainId: number }>
  }>

/**
 * A parsed Relay Protocol quote response. Typed fields are validated, and `details` matches the
 * request; other provider-specific fields are untrusted.
 */
export type RelayApiQuote = Readonly<Record<string, unknown>> &
  Readonly<{
    details: Readonly<Record<string, unknown>> &
      Readonly<{
        currencyIn: RelayProtocolCurrencyAmount
        currencyOut: RelayProtocolCurrencyAmount
        recipient: string
        sender: string
      }>
    steps: readonly RelayStep[]
  }>

/** Executable spending bounds; `submit` enforces them against the signed wallet actions. */
export type RelayProtocolLimits = Pick<BoundedCrossChainQuote, 'maxAmountIn' | 'fees' | 'expiresAt'>

/**
 * Relay Protocol route settings. With `clients`, the route signs, bounds, and tracks Relay steps
 * itself; each callback replaces one default, for custom signers or provider checks.
 */
export type RelayProtocolRouteOptions = Readonly<{
  /**
   * Viem clients by chain ID. The source chain's client signs as the `from` owner; the destination
   * chain's client confirms delivery receipts and reads balances. Required unless both
   * `guarantees` and `submit` are supplied.
   */
  clients?: Readonly<Record<number, EvmClient>> | undefined
  /** Route name; set distinct names to configure several Relay endpoints. @default relay-protocol */
  name?: string | undefined
  /** Relay API base URL. @default https://api.relay.link */
  url?: string | undefined
  /** Fetch implementation override. @default globalThis.fetch */
  fetch?: typeof globalThis.fetch | undefined
  /** Request a strict single-use deposit address; unsupported origins reject the quote. */
  useDepositAddress?: boolean | undefined
  /**
   * Relay depository addresses the application trusts, by chain ID. A chain listed here is used
   * only while Relay's `/chains` registry names the same depository for it, so a changed or
   * tampered registry cannot redirect an approval or a deposit; an order paying any other
   * depository is refused too. Unlisted chains use the registry's depository. Applies to contract
   * deposits; deposit-address quotes read no registry.
   * @default {}
   */
  depositories?: Readonly<Record<number, Address>> | undefined
  /**
   * Reads the funding account's balance of the source asset before a quote is returned, and
   * refuses the quote with `Funder.SourceBalanceError` when it holds less than the quoted input,
   * rather than sign a deposit that reverts. `true` reads it through the source chain's client
   * in `clients`; a function reads it itself, in atomic units. Gas is not included.
   * @default false
   */
  balance?: boolean | ((account: EvmTokenAccount) => bigint | Promise<bigint>) | undefined
  /**
   * Validate executable source debits, gas maxima, and quote validity before submission.
   * @default verifies the steps against a recomputed Relay order and bounds gas with the source client
   */
  guarantees?:
    | ((
        input: Readonly<{ quote: RelayApiQuote; request: CrossChainRequest }>,
      ) => RelayProtocolLimits | Promise<RelayProtocolLimits>)
    | undefined
  /**
   * Sign and submit the revalidated quote within the saved `limits`.
   * @default signs the verified steps with the source client, refusing any transaction whose gas could exceed `limits`
   */
  submit?:
    | ((
        input: Readonly<{
          quote: RelayApiQuote
          limits: RelayProtocolLimits
          request: CrossChainRequest
        }>,
      ) => { reference: string } | Promise<{ reference: string }>)
    | undefined
  /**
   * Recover via operation.quote.reference even when no submission reference was saved.
   * @default polls Relay's intent status and checks destination receipts with the destination client
   */
  status?: CrossChainRoute<BoundedCrossChainQuote>['status'] | undefined
}>

/** Provider endpoint and quote settings. */
type RelayQuoteOptions = Readonly<{
  url: string
  fetch: typeof globalThis.fetch
  useDepositAddress?: boolean | undefined
}>

type Parsed = Readonly<{ quote: RelayApiQuote; amountIn: bigint; reference: string }>

/** Field types of Relay steps; nested objects describe records and one-element arrays lists. */
type Shape = Readonly<{ [field: string]: 'string' | 'number' | Shape | readonly [Shape] }>

const stepShape: Shape = {
  id: 'string',
  kind: 'string',
  requestId: 'string',
  depositAddress: 'string',
  items: [
    {
      status: 'string',
      check: { endpoint: 'string', method: 'string' },
      data: {
        chainId: 'number',
        data: 'string',
        from: 'string',
        gas: 'string',
        to: 'string',
        value: 'string',
      },
    },
  ],
}

/**
 * Creates a resumable Relay route. Callbacks default to Viem implementations over `clients`; a
 * route with clients also reads balances and delivered amounts for `CrossChainFunder.create`.
 */
export function relayProtocolRoute(
  options: RelayProtocolRouteOptions,
): CrossChainRoute<BoundedCrossChainQuote> {
  for (const callback of [options.guarantees, options.submit, options.status])
    if (callback !== undefined && typeof callback !== 'function')
      throw new InvalidConfigurationError('Relay Protocol callbacks must be functions')
  if (options.clients === undefined && (!options.guarantees || !options.submit))
    throw new InvalidConfigurationError(
      'Relay Protocol needs Viem clients, or guarantees and submit callbacks',
    )
  if (
    options.balance !== undefined &&
    typeof options.balance !== 'boolean' &&
    typeof options.balance !== 'function'
  )
    throw new InvalidConfigurationError('Relay Protocol balance must be a boolean or a function')
  if (options.balance === true && options.clients === undefined)
    throw new InvalidConfigurationError('Relay Protocol balance: true needs Viem clients')
  const clients = clientsOf(options.clients ?? {})
  const fetch = options.fetch ?? globalThis.fetch
  const url = (options.url ?? 'https://api.relay.link').replace(/\/$/, '')
  const viem: RelayViem = Object.freeze({
    clients,
    chains: relayChains(fetch, url, depositoriesOf(options.depositories)),
    fetch,
    url,
    useDepositAddress: options.useDepositAddress === true,
    settled: new Map(),
  })
  const guarantees = options.guarantees?.bind(options) ?? viemGuarantees.bind(undefined, viem)
  const submit = options.submit?.bind(options) ?? viemSubmit.bind(undefined, viem)
  const quoteOptions: RelayQuoteOptions = Object.freeze({ ...options, fetch, url })
  const sourceBalance =
    options.balance === true
      ? (account: EvmTokenAccount) => viemBalance(viem, account)
      : options.balance || undefined
  return Object.freeze({
    name: options.name ?? 'relay-protocol',
    executionMode: 'bounded',
    async quote(request) {
      const { quote, amountIn, reference } = await fetchRelayQuote(quoteOptions, request)
      // Before guarantees: estimating gas for a deposit the account cannot cover would revert.
      if (sourceBalance) await assertSourceBalance(sourceBalance, request, amountIn)
      const limits = limitsOf(await guarantees({ quote, request }))
      // The funder validates these bounds against the quote and policy before claiming.
      return immutableSnapshot({
        amountIn,
        data: quote,
        reference,
        amountOut: request.amountOut,
        minAmountOut: request.amountOut,
        ...limits,
      })
    },
    async submit({ quote, request }) {
      request.signal.throwIfAborted()
      const limits = limitsOf(quote)
      const parsed = parseQuote(immutableSnapshot(quote.data), request)
      if (parsed.amountIn > limits.maxAmountIn)
        throw new FundingError('Relay Protocol quote exceeds its maximum input')
      return submit({ quote: parsed.quote, limits, request })
    },
    status: options.status?.bind(options) ?? viemStatus.bind(undefined, viem),
    ...(options.clients === undefined
      ? {}
      : {
          balance: (account: EvmTokenAccount) => viemBalance(viem, account),
          delivered: (input: Readonly<{ account: EvmTokenAccount; transaction: string }>) =>
            viemDelivered(viem, input),
        }),
  })
}

/** Refuses a quote whose input the funding account does not hold, before anything is signed. */
async function assertSourceBalance(
  read: (account: EvmTokenAccount) => bigint | Promise<bigint>,
  request: CrossChainRequest,
  amountIn: bigint,
): Promise<void> {
  const held: unknown = await read(request.from)
  if (typeof held !== 'bigint' || held < 0n)
    throw new FundingError('Relay Protocol source balance must be a non-negative bigint')
  if (held < amountIn)
    throw new SourceBalanceError(
      { network: request.from.network, asset: request.from.asset, required: amountIn, held },
      {
        message: `Relay Protocol deposit needs ${amountIn} atomic units of ${request.from.asset}; the funding account holds ${held}`,
      },
    )
}

async function fetchRelayQuote(
  options: RelayQuoteOptions,
  request: CrossChainRequest,
): Promise<Parsed> {
  // Called without a receiver: browser and Workers fetch rejects any `this` but the global.
  const { fetch } = options
  const response = await fetch(`${options.url}/quote/v2`, {
    body: JSON.stringify({
      amount: request.amountOut.toString(),
      destinationChainId: request.to.chainId,
      destinationCurrency: request.to.asset,
      enableTrueExactOutput: true,
      includeProtocolData: true,
      ...(options.useDepositAddress ? { useDepositAddress: true, strict: true } : {}),
      originChainId: request.from.chainId,
      originCurrency: request.from.asset,
      recipient: request.to.owner,
      refundTo: request.from.owner,
      slippageTolerance: request.maxSlippageBps.toString(),
      tradeType: 'EXACT_OUTPUT',
      user: request.from.owner,
    }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
    signal: request.signal,
  })
  if (!response.ok)
    throw new FundingError(`Relay Protocol quote request failed with HTTP ${response.status}`)
  let body: unknown
  try {
    body = await response.json()
  } catch (cause) {
    throw new FundingError('Relay Protocol quote response is not JSON', { cause })
  }
  return parseQuote(immutableSnapshot(body), request)
}

/**
 * Strictly parses an untrusted provider quote against the request it must fulfil. Every typed field
 * is checked before use, so malformed data fails with FundingError rather than a TypeError.
 */
function parseQuote(value: unknown, request: CrossChainRequest): Parsed {
  if (!isRecord(value)) throw new FundingError('Relay Protocol quote must be an object')
  const details = isRecord(value.details) ? value.details : {}
  const { currencyIn: input, currencyOut: output, sender, recipient } = details
  if (
    !isRecord(input) ||
    !isRecord(output) ||
    !isRecord(input.currency) ||
    !isRecord(output.currency)
  )
    throw new FundingError('Relay Protocol quote is missing currency details')
  if (
    input.currency.chainId !== request.from.chainId ||
    !sameAddress(input.currency.address, request.from.asset)
  )
    throw new FundingError('Relay Protocol quote changed the source asset')
  if (
    output.currency.chainId !== request.to.chainId ||
    !sameAddress(output.currency.address, request.to.asset)
  )
    throw new FundingError('Relay Protocol quote changed the destination asset')
  if (!sameAddress(sender, request.from.owner))
    throw new FundingError('Relay Protocol quote changed the source account')
  if (!sameAddress(recipient, request.to.owner))
    throw new FundingError('Relay Protocol quote changed the destination account')
  if (output.amount !== request.amountOut.toString())
    throw new FundingError('Relay Protocol quote changed the exact output amount')
  if (typeof input.amount !== 'string' || !/^[1-9]\d*$/.test(input.amount))
    throw new FundingError('Relay Protocol quote has an invalid input amount')
  if (!conforms(value, { steps: [stepShape] }))
    throw new FundingError('Relay Protocol quote has malformed steps')
  const steps = value.steps as readonly RelayStep[] | undefined
  const reference = steps?.find((step) => step.requestId)?.requestId
  if (!reference) throw new FundingError('Relay Protocol quote has no request ID')
  // Status is polled by this ID, so every step that names a request, and the quote, must name it.
  if (
    (steps as readonly RelayStep[]).some(
      (step) => step.requestId !== undefined && step.requestId !== reference,
    ) ||
    (value.requestId !== undefined && value.requestId !== reference)
  )
    throw new FundingError('Relay Protocol quote steps belong to different requests')
  return Object.freeze({
    quote: value as RelayApiQuote,
    amountIn: BigInt(input.amount),
    reference,
  })
}

/** Spending bounds with the types execution relies on; fee details are validated by the funder. */
function limitsOf(value: unknown): RelayProtocolLimits {
  if (
    !isRecord(value) ||
    typeof value.maxAmountIn !== 'bigint' ||
    !Array.isArray(value.fees) ||
    !Number.isSafeInteger(value.expiresAt)
  )
    throw new FundingError('Relay Protocol spending limits are invalid')
  return Object.freeze({
    maxAmountIn: value.maxAmountIn,
    fees: value.fees,
    expiresAt: value.expiresAt as number,
  })
}

/** Whether every present field of `value` has the type its shape declares. */
function conforms(value: unknown, shape: Shape): boolean {
  return (
    isRecord(value) &&
    Object.entries(shape).every(([field, expected]) => {
      const actual = value[field]
      if (actual === undefined) return true
      if (typeof expected === 'string') return typeof actual === expected
      if (isList(expected))
        return Array.isArray(actual) && actual.every((item) => conforms(item, expected[0]))
      return conforms(actual, expected)
    })
  )
}

function isList(shape: Shape | readonly [Shape]): shape is readonly [Shape] {
  return Array.isArray(shape)
}

function sameAddress(value: unknown, expected: string): boolean {
  return typeof value === 'string' && value.toLowerCase() === expected.toLowerCase()
}
