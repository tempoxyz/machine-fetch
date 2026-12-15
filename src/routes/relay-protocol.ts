import type { Address } from 'viem'
import { FundingError, InvalidConfigurationError } from '../core/errors.js'
import { immutableSnapshot } from '../core/immutable.js'
import { assetKey, isRecord } from '../core/validate.js'
import type {
  BoundedCrossChainQuote,
  CrossChainFee,
  CrossChainRequest,
  CrossChainRoute,
  EvmTokenAccount,
} from '../interfaces/cross-chain.js'
import type { EvmClient } from '../interfaces/evm.js'
import { viemBalance, viemDelivered } from './evm-delivery.js'
import { clientsOf } from './evm-tx.js'
import { depositoriesOf, relayChains } from './relay-order.js'
import { viemStatus } from './relay-status.js'
import { type RelayViem, viemGuarantees, viemSubmit } from './relay-viem.js'
import {
  assertCovers,
  assertSpendLimit,
  readSourceBalance,
  type SpendLimit,
  same,
} from './shared.js'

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
 * request; other provider-specific fields are untrusted. The `relayer` and `app` entries of
 * `fees` are validated too, and `quote` declares them as provider fees inside the input.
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
   * Relay depository addresses the application trusts, by chain ID, as a plain object. A chain
   * listed here is used only while Relay's `/chains` registry names the same depository for it, so
   * a changed or tampered registry cannot redirect an approval or a deposit. `quote` checks the
   * pins before any callback runs, so they hold with custom `guarantees` and `submit`; the default
   * `guarantees` also refuses an order paying any other depository. Unlisted chains use the
   * registry's depository. Applies to contract deposits; deposit-address quotes read no registry.
   * @default {}
   */
  depositories?: Readonly<Record<number, Address>> | undefined
  /**
   * Reads the funding account's balance of the source asset before a quote is returned, and
   * refuses the quote with `Funder.SourceBalanceError` when it holds less than the quoted input,
   * before gas is estimated, or less than `maxAmountIn` plus the fees `guarantees` charges in the
   * source asset, such as Tempo gas paid in the source token, rather than sign a deposit that
   * reverts. `true` reads it through the source chain's client in `clients`; a function, called
   * with these options as `this`, reads it itself, in atomic units.
   * @default false
   */
  balance?: boolean | ((account: EvmTokenAccount) => bigint | Promise<bigint>) | undefined
  /**
   * Reads how much of a token the source account's signer may still spend, in atomic units, or
   * `undefined` when it is unrestricted, such as an access key's remaining spending limit from
   * Viem's `Actions.accessKey.getRemainingLimit`; called with these options as `this`. Each
   * approval of the input and each pull of it counts against the limit, so a contract deposit
   * with its approval needs twice the quoted input and a deposit-address transfer once. A quote
   * the limit cannot cover is refused with `Funder.FundingLimitError` (`setting: 'spendLimit'`)
   * before gas is estimated.
   */
  spendLimit?: SpendLimit | undefined
  /**
   * Validate executable source debits, gas maxima, and quote validity before submission. Return
   * gas and other fees outside Relay's itemization: `quote` adds the relayer and app fees Relay
   * itemizes in the source asset as provider fees inside the input.
   * @default verifies the steps against a recomputed Relay order and bounds gas with the source client
   */
  guarantees?:
    | ((
        input: Readonly<{ quote: RelayApiQuote; request: CrossChainRequest }>,
      ) => RelayProtocolLimits | Promise<RelayProtocolLimits>)
    | undefined
  /**
   * Sign and submit the revalidated quote within the saved `limits`. With the default `status`,
   * which polls Relay by request ID, Relay's request ID is saved before this callback runs and
   * names the submission, so the `reference` it returns is not saved. With a custom `status`, the
   * returned `reference` names the submission for `status` and recovery, such as a custody
   * transaction ID, and is saved once this callback returns, so a crash while it broadcasts leaves
   * the operation without a reference.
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

type Parsed = Readonly<{
  quote: RelayApiQuote
  amountIn: bigint
  reference: string
  /** Relay's itemized fees inside `amountIn`, validated against the source asset. */
  fees: readonly CrossChainFee[]
}>

/**
 * Relay's fee entries charged inside the input: `relayer`, its gas and service fees together
 * (`relayerGas` and `relayerService` itemize it again), and `app`. Its `gas` entry is the
 * source transaction's own gas, which `guarantees` bounds.
 */
const includedFees = ['relayer', 'app'] as const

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
  if (options.spendLimit !== undefined && typeof options.spendLimit !== 'function')
    throw new InvalidConfigurationError('Relay Protocol spendLimit must be a function')
  if (options.balance === true && options.clients === undefined)
    throw new InvalidConfigurationError('Relay Protocol balance: true needs Viem clients')
  const clients = clientsOf(options.clients ?? {})
  const pinned = depositoriesOf(options.depositories)
  const fetch = options.fetch ?? globalThis.fetch
  const url = (options.url ?? 'https://api.relay.link').replace(/\/$/, '')
  const viem: RelayViem = Object.freeze({
    clients,
    chains: relayChains(fetch, url, pinned),
    fetch,
    url,
    useDepositAddress: options.useDepositAddress === true,
    settled: new Map(),
  })
  const guarantees = options.guarantees?.bind(options) ?? viemGuarantees.bind(undefined, viem)
  const submit = options.submit?.bind(options)
  // The default status polls Relay by request ID, so it must never see another reference.
  const relayStatus = options.status === undefined
  const quoteOptions: RelayQuoteOptions = Object.freeze({ ...options, fetch, url })
  const sourceBalance =
    options.balance === true
      ? (account: EvmTokenAccount) => viemBalance(viem, account)
      : typeof options.balance === 'function'
        ? options.balance.bind(options)
        : undefined
  const spendLimit = options.spendLimit?.bind(options)
  return Object.freeze({
    name: options.name ?? 'relay-protocol',
    executionMode: 'bounded',
    async quote(request) {
      const { quote, amountIn, reference, fees } = await fetchRelayQuote(quoteOptions, request)
      // Pins hold whatever signs: a registry that disagrees refuses the quote before any callback.
      if (!viem.useDepositAddress)
        await Promise.all(
          [request.from.chainId, request.to.chainId]
            .filter((chainId) => pinned.has(chainId))
            .map((chainId) => viem.chains(chainId, request.signal)),
        )
      const held = sourceBalance
        ? await readSourceBalance(sourceBalance, request, 'Relay Protocol')
        : undefined
      // Before guarantees: estimating gas for a deposit the account cannot cover would revert.
      assertCovers(request, held, amountIn, 'Relay Protocol deposit', '')
      // Each approval of the input and each pull of it counts against a spending limit.
      if (spendLimit)
        await assertSpendLimit(
          spendLimit,
          request,
          request.from.asset,
          amountIn * BigInt(Math.max(1, transactionCount(quote))),
          'Relay Protocol deposit',
        )
      const limits = limitsOf(await guarantees({ quote, request }))
      // Then with the gas the guarantees charge in the source asset, which the same balance pays.
      assertCovers(
        request,
        held,
        limits.maxAmountIn + sourceFees(limits, request),
        'Relay Protocol deposit',
        ', gas included',
      )
      // The funder validates these bounds against the quote and policy before claiming.
      return immutableSnapshot({
        amountIn,
        data: quote,
        reference,
        amountOut: request.amountOut,
        minAmountOut: request.amountOut,
        ...limits,
        // Declared inside the input, so the funder's same-currency cap admits exactly these.
        fees: [...limits.fees, ...fees],
      })
    },
    async submit({ quote, request, saveReference }) {
      request.signal.throwIfAborted()
      const limits = limitsOf(quote)
      const parsed = parseQuote(immutableSnapshot(quote.data), request)
      if (parsed.amountIn > limits.maxAmountIn)
        throw new FundingError('Relay Protocol quote exceeds its maximum input')
      // Relay's request ID names the submission before anything is signed, so it is saved first:
      // a crash after broadcasting stays reconcilable, and one before it resolves as `refunded`.
      // Only a custom submit with a custom status names its own submission.
      const save = async () => {
        await saveReference?.(parsed.reference)
      }
      const input = { quote: parsed.quote, limits, request }
      // The default submit saves it once its checks pass, so a refusal leaves the claim releasable.
      if (!submit) return viemSubmit(viem, { ...input, save })
      if (relayStatus) await save()
      const submitted = await submit(input)
      return relayStatus ? { reference: parsed.reference } : submitted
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

/** Fees outside the input that the source account pays in the source asset, such as Tempo gas. */
function sourceFees(limits: RelayProtocolLimits, request: CrossChainRequest): bigint {
  const source = assetKey(request.from)
  return limits.fees
    .filter((fee) => !fee.includedInAmountIn && assetKey(fee) === source)
    .reduce((total, fee) => total + fee.amount, 0n)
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
    !same(input.currency.address, request.from.asset)
  )
    throw new FundingError('Relay Protocol quote changed the source asset')
  if (
    output.currency.chainId !== request.to.chainId ||
    !same(output.currency.address, request.to.asset)
  )
    throw new FundingError('Relay Protocol quote changed the destination asset')
  if (!same(sender, request.from.owner))
    throw new FundingError('Relay Protocol quote changed the source account')
  if (!same(recipient, request.to.owner))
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
  const amountIn = BigInt(input.amount)
  return Object.freeze({
    quote: value as RelayApiQuote,
    amountIn,
    reference,
    fees: providerFees(value.fees, request, amountIn),
  })
}

/**
 * Relay's relayer and app fees as provider fees inside the input. Each must be a canonical
 * amount in the source asset, and together they cannot exceed the input. A zero fee is dropped,
 * and so is a negative one, a solver's rebate: declared fees only raise the parity cap, so a
 * dropped rebate keeps it tighter.
 */
function providerFees(
  value: unknown,
  request: CrossChainRequest,
  amountIn: bigint,
): readonly CrossChainFee[] {
  if (value === undefined) return []
  if (!isRecord(value)) throw new FundingError('Relay Protocol quote fees are malformed')
  const fees: CrossChainFee[] = []
  for (const name of includedFees) {
    const fee = value[name]
    if (fee === undefined) continue
    if (
      !isRecord(fee) ||
      !isRecord(fee.currency) ||
      typeof fee.amount !== 'string' ||
      !/^(0|-?[1-9]\d*)$/.test(fee.amount)
    )
      throw new FundingError(`Relay Protocol ${name} fee is malformed`)
    const amount = BigInt(fee.amount)
    if (amount <= 0n) continue
    if (
      fee.currency.chainId !== request.from.chainId ||
      !same(fee.currency.address, request.from.asset)
    )
      throw new FundingError(`Relay Protocol ${name} fee is not in the source asset`)
    fees.push({
      kind: 'provider',
      network: request.from.network,
      asset: request.from.asset,
      amount,
      includedInAmountIn: true,
    })
  }
  if (fees.reduce((total, fee) => total + fee.amount, 0n) > amountIn)
    throw new FundingError('Relay Protocol fees exceed the quoted input')
  return fees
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

/** Source transactions the quote's steps ask for: one per item carrying transaction data. */
function transactionCount(quote: RelayApiQuote): number {
  return quote.steps.reduce(
    // Stryker disable next-line ArrayDeclaration: a placeholder item in the fallback has no data, so the filter drops it
    (count, step) => count + (step.items ?? []).filter((item) => item.data !== undefined).length,
    0,
  )
}
