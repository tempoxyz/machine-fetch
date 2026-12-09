import {
  type Address,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  keccak256,
  pad,
  parseAbi,
  TransactionReceiptNotFoundError,
} from 'viem'
import {
  estimateFeesPerGas,
  getBlock,
  getTransactionReceipt,
  prepareTransactionRequest,
  sendRawTransaction,
  signTransaction,
  waitForTransactionReceipt,
} from 'viem/actions'
import { FundingError, InvalidConfigurationError, UnsubmittedError } from '../core/errors.js'
import { immutableSnapshot } from '../core/immutable.js'
import { assertRenamed } from '../core/policy.js'
import { readWithoutSender } from '../core/read.js'
import { untilDeadline } from '../core/time.js'
import { isEvmAddress, isRecord } from '../core/validate.js'
import type {
  BoundedCrossChainQuote,
  CrossChainOperation,
  CrossChainRequest,
  CrossChainRoute,
  CrossChainStatus,
  EvmTokenAccount,
} from '../interfaces/cross-chain.js'
import type { EvmClient } from '../interfaces/evm.js'
import {
  confirmedDelivery,
  type DeliveryState,
  hash32,
  viemBalance,
  viemDelivered,
} from './evm-delivery.js'
import {
  clientFor,
  clientsOf,
  feeAmount,
  feeHeadroom,
  gasBudget,
  isTempo,
  preparedCost,
  tempoSourceGas,
} from './evm-tx.js'
import {
  assertCovers,
  assertSpendLimit,
  check,
  readSourceBalance,
  type SpendLimit,
  same,
} from './shared.js'

/** Stargate's OFT entry points the route reads and calls. */
// Stryker disable StringLiteral: ABI signatures are checked by the calldata the tests decode
export const stargateAbi = parseAbi([
  'struct SendParam { uint32 dstEid; bytes32 to; uint256 amountLD; uint256 minAmountLD; bytes extraOptions; bytes composeMsg; bytes oftCmd; }',
  'struct MessagingFee { uint256 nativeFee; uint256 lzTokenFee; }',
  'struct OFTLimit { uint256 minAmountLD; uint256 maxAmountLD; }',
  'struct OFTFeeDetail { int256 feeAmountLD; string description; }',
  'struct OFTReceipt { uint256 amountSentLD; uint256 amountReceivedLD; }',
  'function quoteSend(SendParam _sendParam, bool _payInLzToken) view returns (MessagingFee)',
  'function quoteOFT(SendParam _sendParam) view returns (OFTLimit, OFTFeeDetail[], OFTReceipt)',
  'function sendToken(SendParam _sendParam, MessagingFee _fee, address _refundAddress) payable',
])

/** LZEndpointDollar's wrap, which turns the bridged token into the LayerZero fee token on Tempo. */
const feeWrapperAbi = parseAbi(['function wrap(address token, address to, uint256 amount)'])
// Stryker restore StringLiteral

/** Stargate route settings: the OFT, its token and fee wrapper, and where it delivers. */
export type StargateRouteOptions = Readonly<{
  /**
   * Viem clients by chain ID. The Tempo source chain's client reads quotes and signs as the `from`
   * owner; a destination chain's client confirms delivery receipts and reads balances.
   */
  clients: Readonly<Record<number, EvmClient>>
  /** Stargate's OFT for `token` on the source chain. */
  oft: Address
  /** The source token the OFT bridges, such as USDC.e on Tempo. */
  token: Address
  /** LZEndpointDollar, which wraps `token` into the token LayerZero's messaging fee is paid in. */
  feeWrapper: Address
  /** LayerZero endpoint ID of each destination chain, by chain ID. */
  endpointIds: Readonly<Record<number, number>>
  /** The token Stargate delivers on each destination chain, by chain ID, such as native USDC. */
  destinationTokens: Readonly<Record<number, Address>>
  /** Route name; set distinct names to configure several OFTs. @default stargate */
  name?: string | undefined
  /**
   * LayerZero Scan API base URL, which reports delivery; an absolute HTTP(S) URL.
   * @default https://scan.layerzero-api.com
   */
  scanUrl?: string | undefined
  /** Fetch implementation override. @default globalThis.fetch */
  fetch?: typeof globalThis.fetch | undefined
  /**
   * Validity of a quote, and of the transaction signed for it, in milliseconds, an integer from
   * 1000 to 25000: messaging fees move with gas prices, and 25 seconds is the longest an expiring
   * nonce allows. The transaction's `validBefore` rounds it down to a whole second.
   * @default 25000
   */
  quoteTtlMs?: number | undefined
  /**
   * Reads the funding account's balance of `token`, and refuses a quote with
   * `Funder.SourceBalanceError` when it holds less than the amount plus the messaging fee, before
   * gas is estimated, or less than that plus the declared gas fee, which is also paid in `token`.
   * `true` reads it through the source client; a function, called with these options as `this`,
   * reads it itself, in atomic units.
   * @default false
   */
  balance?: boolean | ((account: EvmTokenAccount) => bigint | Promise<bigint>) | undefined
  /**
   * Reads how much of a token the source account's signer may still spend, in atomic units, or
   * `undefined` when it is unrestricted, such as an access key's remaining spending limit from
   * Viem's `Actions.accessKey.getRemainingLimit`; called with these options as `this`. A send
   * approves and pulls both the amount and the messaging fee in `token`, so it needs twice the
   * quoted input of `token`, and approves and pulls the wrapped fee in `feeWrapper`, twice the
   * fee. A quote either limit cannot cover is refused with `Funder.FundingLimitError`
   * (`setting: 'spendLimit'`) before gas is estimated.
   */
  spendLimit?: SpendLimit | undefined
}>

/** The checked values a quote saves, so submission and status reuse them. */
type StargateQuoteData = Readonly<{
  dstEid: number
  /** Amount sent, sized so the receipt covers the exact output. */
  amountLD: bigint
  /** LayerZero messaging fee, paid in the source token through the fee wrapper. */
  nativeFee: bigint
  /** When the signed transaction stops being valid, in Unix seconds: the quote's expiry. */
  validBefore: number
}>

type Call = Readonly<{ to: Address; data: Hex }>

const defaultScanUrl = 'https://scan.layerzero-api.com'
const maxQuoteTtlMs = 25_000
/** Rounds of scaling the sent amount by the quoted fee ratio before giving up. */
const sizingRounds = 4
/** Units the sized amount may step down while its receipt still covers the output. */
const sizingSteps = 2
/**
 * How long past a send's `validBefore` the source chain must be before a send with no receipt
 * counts as dropped, so a load-balanced RPC whose receipts lag its head cannot refund one that
 * landed.
 */
const droppedAfterSeconds = 60
/** Base's chain ID, the preset's destination; a literal keeps `viem/chains` out of the bundle. */
const baseChainId = 8453
const scanStatuses: Readonly<Record<string, CrossChainStatus['status']>> = {
  INFLIGHT: 'pending',
  CONFIRMING: 'pending',
  DELIVERED: 'completed',
  PAYLOAD_STORED: 'actionRequired',
  FAILED: 'actionRequired',
  BLOCKED: 'actionRequired',
  APPLICATION_BURNED: 'actionRequired',
  APPLICATION_SKIPPED: 'actionRequired',
  UNRESOLVABLE_COMMAND: 'actionRequired',
  MALFORMED_COMMAND: 'actionRequired',
}

/**
 * Stargate's USDC.e OFT on Tempo mainnet, its LZEndpointDollar, and native USDC on Base (LayerZero
 * endpoint 30184). Spread into {@link stargateRoute} options with `clients`.
 */
export const tempoUsdce = Object.freeze({
  oft: '0x8c76e2F6C5ceDA9AA7772e7efF30280226c44392',
  // USDC.e on Tempo mainnet; literals keep `viem/tokens` out of the bundle.
  token: '0x20c000000000000000000000b9537d11c60e8b50',
  feeWrapper: '0x0cEb237E109eE22374a567c6b09F373C73FA4cBb',
  endpointIds: Object.freeze({ [baseChainId]: 30184 }),
  destinationTokens: Object.freeze({ [baseChainId]: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' }), // native USDC on Base
} as const satisfies Omit<StargateRouteOptions, 'clients'>)

/**
 * Creates a bounded route that bridges `token` from Tempo through Stargate's OFT, delivering the
 * exact output. Every call is built locally from checked values, and the five calls of a send go
 * in one atomic Tempo transaction that expires with its quote.
 */
export function stargateRoute(
  options: StargateRouteOptions,
): CrossChainRoute<BoundedCrossChainQuote> {
  const settings = settingsOf(options)
  const viem: DeliveryState = Object.freeze({
    clients: settings.clients,
    settled: new Map(),
  })
  const sourceBalance =
    options.balance === true
      ? (account: EvmTokenAccount) => viemBalance(viem, account)
      : typeof options.balance === 'function'
        ? options.balance.bind(options)
        : undefined
  const spendLimit = options.spendLimit?.bind(options)
  return Object.freeze({
    name: settings.name,
    executionMode: 'bounded',
    async quote(request) {
      const { client, dstEid } = checked(settings, request)
      const amountLD = await sizedAmount(settings, client, request, dstEid)
      const { nativeFee, lzTokenFee } = (await readWithoutSender(client, {
        address: settings.oft,
        abi: stargateAbi,
        functionName: 'quoteSend',
        args: [sendParam(request, dstEid, amountLD), false],
      })) as Readonly<{ nativeFee: bigint; lzTokenFee: bigint }>
      if (lzTokenFee !== 0n || nativeFee <= 0n)
        throw new FundingError('Stargate messaging fee quote is malformed')
      const debit = amountLD + nativeFee
      const held = sourceBalance
        ? await readSourceBalance(sourceBalance, request, 'Stargate')
        : undefined
      // Before estimating gas: a send the account cannot cover would revert in estimation.
      assertCovers(request, held, debit, 'Stargate send', ', the messaging fee included')
      if (spendLimit) {
        // The fee's approve and wrap pull, and the amount's approve and send pull, each count
        // against the source token's limit; the wrapped fee's approve and pull against LZD's.
        await assertSpendLimit(spendLimit, request, settings.token, 2n * debit, 'Stargate send')
        await assertSpendLimit(
          spendLimit,
          request,
          settings.feeWrapper,
          2n * nativeFee,
          'Stargate send',
        )
      }
      // `validBefore` is in Unix seconds, so the quote expires on the same whole second.
      const validBefore = Math.floor(
        Math.min(Date.now() + settings.quoteTtlMs, request.deadlineAt) / 1_000,
      )
      const expiresAt = validBefore * 1_000
      const data: StargateQuoteData = { dstEid, amountLD, nativeFee, validBefore }
      // Fees are paid in the source token, which the account holds by construction.
      const asset = request.from.asset
      const gas = await tempoSourceGas(
        client,
        { calls: sendCalls(settings, request, data), feeToken: asset, validBefore },
        request,
        debit,
      )
      const { maxFeePerGas } = await estimateFeesPerGas(client)
      const gasFee = feeAmount(client, gas * maxFeePerGas * feeHeadroom)
      // The same balance pays the gas, in the source token.
      assertCovers(
        request,
        held,
        debit + gasFee,
        'Stargate send',
        ', the messaging fee and gas included',
      )
      // The messaging fee is debited in the source token on top of the amount sent, so it is part
      // of the input, and ranks routes like any other input.
      // The pool's fee is what the send carries beyond the exact output; both tokens have the same
      // decimals. Declared inside the input, so the funder's same-currency cap admits exactly it.
      const poolFee = amountLD - request.amountOut
      return immutableSnapshot({
        amountIn: debit,
        maxAmountIn: debit,
        amountOut: request.amountOut,
        minAmountOut: request.amountOut,
        expiresAt,
        reference: `stargate:${request.operationId}`,
        data,
        fees: [
          {
            kind: 'provider',
            network: request.from.network,
            asset: request.from.asset,
            amount: nativeFee,
            includedInAmountIn: true,
          },
          {
            kind: 'gas',
            network: request.from.network,
            asset,
            amount: gasFee,
            includedInAmountIn: false,
          },
          ...(poolFee > 0n
            ? [
                {
                  kind: 'provider' as const,
                  network: request.from.network,
                  asset,
                  amount: poolFee,
                  includedInAmountIn: true,
                },
              ]
            : []),
        ],
      })
    },
    async submit({ quote, request, saveReference }) {
      request.signal.throwIfAborted()
      const { client, dstEid } = checked(settings, request)
      const data = quoteData(quote, dstEid)
      if (!saveReference)
        throw new FundingError('The Stargate route must save its send before broadcasting it')
      if (!same(client.account?.address, request.from.owner))
        throw new InvalidConfigurationError(
          'Stargate source client must sign as the funding account',
        )
      const asset = request.from.asset
      const budget = gasBudget(quote.fees, request, asset)
      const prepared = (await prepareTransactionRequest(client, {
        account: client.account,
        calls: sendCalls(settings, request, data),
        feeToken: asset,
        nonceKey: 'expiring',
        validBefore: data.validBefore,
      } as never)) as unknown as { gas: bigint; maxFeePerGas?: bigint }
      // Gas limit times fee cap is the most the signed transaction can charge. Refused before
      // anything is signed or saved, so the funder can release the claim.
      const cost = preparedCost(client, prepared)
      if (cost <= 0n || cost > budget)
        throw new UnsubmittedError('Stargate gas exceeds the quoted fee')
      request.signal.throwIfAborted()
      if (data.validBefore * 1_000 <= Date.now())
        throw new UnsubmittedError('Stargate quote expired before signing')
      const serialized = await signTransaction(client, prepared as never)
      request.signal.throwIfAborted()
      const hash = keccak256(serialized)
      // Saved before broadcasting: a run killed in between leaves the hash for `status`, and a send
      // that never lands is dropped once the source chain passes `validBefore`.
      await saveReference(hash)
      // A saved hash that is never broadcast is reported `refunded` once it can no longer land.
      request.signal.throwIfAborted()
      const sent = await sendRawTransaction(client, { serializedTransaction: serialized })
      check(same(sent, hash), 'Stargate send hash is not the one saved')
      const receipt = await waitForTransactionReceipt(client, {
        hash,
        timeout: untilDeadline(request.deadlineAt),
      })
      check(receipt.status === 'success', 'Stargate source transaction reverted')
      return { reference: hash }
    },
    status: (operation, context) => stargateStatus(settings, viem, operation, context),
    balance: (account) => viemBalance(viem, account),
    delivered: (input) => viemDelivered(viem, input),
  })
}

/** Validated, frozen settings. */
type Settings = Readonly<{
  clients: Readonly<Record<number, EvmClient>>
  oft: Address
  token: Address
  feeWrapper: Address
  endpointIds: ReadonlyMap<number, number>
  destinationTokens: ReadonlyMap<number, Address>
  name: string
  scanUrl: string
  fetch: typeof globalThis.fetch
  quoteTtlMs: number
}>

function settingsOf(options: StargateRouteOptions): Settings {
  if (!isRecord(options)) throw new InvalidConfigurationError('Stargate route options are invalid')
  for (const field of ['oft', 'token', 'feeWrapper'] as const)
    if (typeof options[field] !== 'string' || !isEvmAddress(options[field]))
      throw new InvalidConfigurationError(`Stargate ${field} must be an EVM address`)
  const name = options.name ?? 'stargate'
  if (typeof name !== 'string' || !name.trim())
    throw new InvalidConfigurationError('Stargate route name must be a non-empty string')
  assertRenamed(options, { quoteTtlSeconds: 'quoteTtlMs' })
  const ttl = options.quoteTtlMs ?? maxQuoteTtlMs
  if (!Number.isSafeInteger(ttl) || ttl < 1_000 || ttl > maxQuoteTtlMs)
    throw new InvalidConfigurationError('Stargate quoteTtlMs must be an integer from 1000 to 25000')
  if (
    options.balance !== undefined &&
    typeof options.balance !== 'boolean' &&
    typeof options.balance !== 'function'
  )
    throw new InvalidConfigurationError('Stargate balance must be a boolean or a function')
  if (options.spendLimit !== undefined && typeof options.spendLimit !== 'function')
    throw new InvalidConfigurationError('Stargate spendLimit must be a function')
  if (options.fetch !== undefined && typeof options.fetch !== 'function')
    throw new InvalidConfigurationError('Stargate fetch must be a function')
  return Object.freeze({
    clients: clientsOf(options.clients),
    oft: options.oft,
    token: options.token,
    feeWrapper: options.feeWrapper,
    endpointIds: chainMap(options.endpointIds, 'endpointIds', (value) =>
      Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 0xffff_ffff
        ? (value as number)
        : undefined,
    ),
    destinationTokens: chainMap(options.destinationTokens, 'destinationTokens', (value) =>
      typeof value === 'string' && isEvmAddress(value) ? (value as Address) : undefined,
    ),
    name,
    scanUrl: scanUrlOf(options.scanUrl ?? defaultScanUrl),
    fetch: options.fetch ?? globalThis.fetch,
    quoteTtlMs: ttl,
  })
}

/** An absolute HTTP(S) base URL without a trailing slash; a relative one would query the app. */
function scanUrlOf(value: unknown): string {
  let url: URL | undefined
  try {
    url = new URL(value as string)
  } catch {
    // Reported below.
  }
  if (typeof value !== 'string' || (url?.protocol !== 'https:' && url?.protocol !== 'http:'))
    throw new InvalidConfigurationError('Stargate scanUrl must be an absolute HTTP(S) URL')
  return value.replace(/\/$/, '')
}

/** A record keyed by chain ID, each value checked by `parse`, as a map. */
function chainMap<value>(
  record: unknown,
  field: string,
  parse: (value: unknown) => value | undefined,
): ReadonlyMap<number, value> {
  const invalid = () =>
    new InvalidConfigurationError(`Stargate ${field} must map chain IDs to valid values`)
  // Only a plain object's own keys count; a Map or class instance would configure nothing.
  const prototype = isRecord(record) ? Object.getPrototypeOf(record) : undefined
  if (prototype !== Object.prototype && prototype !== null) throw invalid()
  const map = new Map<number, value>()
  for (const [key, raw] of Object.entries(record as Record<string, unknown>)) {
    const parsed = parse(raw)
    if (!/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(Number(key)) || parsed === undefined)
      throw invalid()
    map.set(Number(key), parsed)
  }
  return map
}

/** The source client and endpoint ID for a request this route can fund, or a FundingError. */
function checked(
  settings: Settings,
  request: Omit<CrossChainRequest, 'signal'>,
): Readonly<{ client: EvmClient; dstEid: number }> {
  if (!same(request.from.asset, settings.token))
    throw new FundingError("Stargate route declined: the source token is not the OFT's token")
  const dstEid = settings.endpointIds.get(request.to.chainId)
  const delivered = settings.destinationTokens.get(request.to.chainId)
  if (dstEid === undefined || delivered === undefined)
    throw new FundingError('Stargate route declined: the destination chain is not configured')
  if (!same(request.to.asset, delivered))
    throw new FundingError('Stargate route declined: Stargate does not deliver the requested token')
  // Stargate sizes sends in the source token's units; the exact output is in the destination's.
  if (request.from.decimals !== request.to.decimals)
    throw new FundingError(
      'Stargate route declined: the source and destination tokens have different decimals',
    )
  const client = clientFor(settings.clients, request.from.chainId)
  // The LayerZero fee is wrapped from the source token, which only Tempo's fee wrapper does.
  if (!isTempo(client))
    throw new FundingError('Stargate route declined: the source chain is not Tempo')
  return { client, dstEid }
}

function sendParam(request: Omit<CrossChainRequest, 'signal'>, dstEid: number, amountLD: bigint) {
  return {
    dstEid,
    to: pad(request.to.owner),
    amountLD,
    // Stargate reverts rather than deliver less than the exact output.
    minAmountLD: request.amountOut,
    extraOptions: '0x',
    composeMsg: '0x',
    // Taxi: sent at once.
    oftCmd: '0x',
  } as const
}

/**
 * The smallest amount whose receipt covers the exact output: scale up by the quoted fee ratio,
 * then step down while the receipt still covers it, since the ratio's rounding can overshoot.
 */
async function sizedAmount(
  settings: Settings,
  client: EvmClient,
  request: CrossChainRequest,
  dstEid: number,
): Promise<bigint> {
  const received = async (amountLD: bigint): Promise<bigint> => {
    const [limit, , receipt] = (await readWithoutSender(client, {
      address: settings.oft,
      abi: stargateAbi,
      functionName: 'quoteOFT',
      args: [sendParam(request, dstEid, amountLD)],
    })) as readonly [{ maxAmountLD: bigint }, unknown, { amountReceivedLD: bigint }]
    if (amountLD > limit.maxAmountLD)
      throw new FundingError('Stargate cannot bridge this amount right now')
    return receipt.amountReceivedLD
  }
  const { amountOut } = request
  let amountLD = amountOut
  for (let round = 1; ; round++) {
    const got = await received(amountLD)
    if (got >= amountOut) break
    if (round === sizingRounds || got === 0n)
      throw new FundingError('Stargate quote does not cover the requested output')
    amountLD = (amountLD * amountOut + got - 1n) / got
  }
  for (let step = 0; step < sizingSteps && amountLD > amountOut; step++) {
    if ((await received(amountLD - 1n)) < amountOut) break
    amountLD -= 1n
  }
  return amountLD
}

/**
 * The five calls of one send, in order: approve and wrap the messaging fee into LZD, approve the
 * LZD to the OFT, approve the amount to the OFT, and `sendToken`.
 */
function sendCalls(
  settings: Settings,
  request: Omit<CrossChainRequest, 'signal'>,
  { dstEid, amountLD, nativeFee }: StargateQuoteData,
): readonly Call[] {
  const approve = (token: Address, spender: Address, amount: bigint): Call => ({
    to: token,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }),
  })
  return [
    approve(settings.token, settings.feeWrapper, nativeFee),
    {
      to: settings.feeWrapper,
      data: encodeFunctionData({
        abi: feeWrapperAbi,
        // Stryker disable next-line StringLiteral: a one-function ABI encodes that function either way
        functionName: 'wrap',
        args: [settings.token, request.from.owner, nativeFee],
      }),
    },
    approve(settings.feeWrapper, settings.oft, nativeFee),
    approve(settings.token, settings.oft, amountLD),
    {
      to: settings.oft,
      data: encodeFunctionData({
        abi: stargateAbi,
        functionName: 'sendToken',
        args: [
          sendParam(request, dstEid, amountLD),
          { nativeFee, lzTokenFee: 0n },
          request.from.owner,
        ],
      }),
    },
  ]
}

/** The saved quote's data, checked against the quote's own bounds and the request. */
function quoteData(quote: BoundedCrossChainQuote, dstEid: number): StargateQuoteData {
  const data = quote.data as Partial<StargateQuoteData> | undefined
  if (
    !isRecord(data) ||
    data.dstEid !== dstEid ||
    typeof data.amountLD !== 'bigint' ||
    typeof data.nativeFee !== 'bigint' ||
    data.amountLD <= 0n ||
    data.nativeFee <= 0n ||
    data.amountLD + data.nativeFee !== quote.maxAmountIn ||
    typeof data.validBefore !== 'number' ||
    data.validBefore * 1_000 !== quote.expiresAt
  )
    throw new FundingError('Stargate quote data is malformed')
  return data as StargateQuoteData
}

/**
 * Where a send stands. A send with no saved hash was never broadcast, and a reverted or dropped
 * one moved nothing: each is `refunded`. A landed send is then tracked on LayerZero Scan.
 */
async function stargateStatus(
  settings: Settings,
  viem: DeliveryState,
  operation: CrossChainOperation<BoundedCrossChainQuote>,
  { signal }: Readonly<{ signal: AbortSignal }>,
): Promise<CrossChainStatus> {
  const hash = operation.reference
  const client = clientFor(settings.clients, operation.request.from.chainId)
  const { validBefore } = operation.quote.data as StargateQuoteData
  /** Whether the source chain is well past the send's validity, so it can no longer land. */
  const expired = async () => {
    const head = await getBlock(client).catch(() => undefined)
    return head !== undefined && head.timestamp > BigInt(validBefore + droppedAfterSeconds)
  }
  // The hash is saved before broadcasting, so without one nothing was sent yet; a live submitter
  // can still sign and send until the quote expires.
  if (hash === undefined) return (await expired()) ? { status: 'refunded' } : { status: 'pending' }
  if (!hash32.test(hash)) return { status: 'actionRequired' }
  let receipt: Awaited<ReturnType<typeof getTransactionReceipt>> | undefined
  try {
    receipt = await getTransactionReceipt(client, { hash: hash as Hex })
  } catch (cause) {
    // Any other read failure is transient: poll again until the deadline.
    if (!(cause instanceof TransactionReceiptNotFoundError)) return { status: 'pending' }
  }
  if (receipt?.status === 'reverted') return { status: 'refunded' }
  // A send the chain is well past the validity of, with no receipt, can no longer land.
  if (receipt === undefined)
    return (await expired()) ? { status: 'refunded' } : { status: 'pending' }
  let response: Response
  try {
    // Called without a receiver: browser and Workers fetch rejects any `this` but the global.
    const { fetch } = settings
    response = await fetch(`${settings.scanUrl}/v1/messages/tx/${hash}`, { signal })
  } catch {
    signal.throwIfAborted()
    return { status: 'pending' }
  }
  // LayerZero Scan indexes a send some seconds after it lands.
  if (response.status === 404 || response.status === 429 || response.status >= 500)
    return { status: 'pending' }
  if (!response.ok)
    throw new FundingError(`LayerZero Scan request failed with HTTP ${response.status}`)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    signal.throwIfAborted()
    return { status: 'pending' }
  }
  const messages = isRecord(body) ? body.data : undefined
  check(Array.isArray(messages), 'LayerZero Scan response is malformed')
  if (messages.length === 0) return { status: 'pending' }
  const [message] = messages as unknown[]
  const state = isRecord(message) ? message.status : undefined
  const name = isRecord(state) ? state.name : undefined
  // Own keys only: an inherited name such as `toString` is not a status.
  const status = Object.hasOwn(scanStatuses, name as PropertyKey)
    ? scanStatuses[name as string]
    : undefined
  check(status !== undefined, 'LayerZero Scan reported an unknown status')
  if (status !== 'completed') return { status }
  const destination = (message as Record<string, unknown>).destination
  const tx = isRecord(destination) && isRecord(destination.tx) ? destination.tx.txHash : undefined
  check(
    // Stryker disable next-line ConditionalExpression: JSON has no non-string value a hash pattern matches
    typeof tx === 'string' && hash32.test(tx),
    'LayerZero Scan delivery has no destination transaction',
  )
  return confirmedDelivery(viem, operation.request.to, Object.freeze([tx as Hex]), signal)
}
