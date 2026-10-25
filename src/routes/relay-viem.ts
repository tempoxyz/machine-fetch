import {
  type Account,
  type Address,
  type Chain,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  hashStruct,
  parseAbi,
  parseEventLogs,
  zeroAddress,
} from 'viem'
import {
  estimateFeesPerGas,
  estimateGas,
  getBalance,
  getBlockNumber,
  getTransactionReceipt,
  prepareTransactionRequest,
  sendTransaction,
  waitForTransactionReceipt,
} from 'viem/actions'
import { tempo } from 'viem/chains'
import { estimateL1Fee, chainConfig as opStackConfig } from 'viem/op-stack'
import { FundingError, InvalidConfigurationError } from '../core/errors.js'
import { readWithoutSender } from '../core/read.js'
import { nowSeconds, sleep, untilDeadline } from '../core/time.js'
import { isEvmAddress, isRecord } from '../core/validate.js'
import type {
  BoundedCrossChainQuote,
  CrossChainFee,
  CrossChainOperation,
  CrossChainRequest,
  CrossChainStatus,
  EvmTokenAccount,
} from '../interfaces/cross-chain.js'
import type { EvmClient } from '../interfaces/evm.js'
import type { RelayApiQuote, RelayItem, RelayProtocolLimits, RelayStep } from './relay-protocol.js'

/** Viem clients by chain ID: the source client signs, every other client only reads. */
export type RelayClients = Readonly<Record<number, EvmClient>>

/** A chain in Relay's registry: its protocol name and the depository that receives deposits. */
type RelayChain = Readonly<{ name: string; depository: Address }>

/** Looks up a chain in Relay's registry, fetched once per route. */
export type RelayChains = (chainId: number, signal: AbortSignal) => Promise<RelayChain>

/** Verified calls, and the latest time they may be submitted: the request or order deadline. */
type Verified = Readonly<{ calls: readonly Call[]; deadline: number }>

/** A source transaction reconstructed locally, never copied from provider calldata. */
type Call = Readonly<{ to: Address; data: Hex; value: bigint; gas: bigint | undefined }>

/** Shared configuration of the viem-backed defaults. */
export type RelayViem = Readonly<{
  clients: RelayClients
  chains: RelayChains
  fetch: typeof globalThis.fetch
  url: string
  useDepositAddress: boolean
  /** Highest delivery block seen per destination account, by status, for balance reads. */
  settled: Map<string, bigint>
}>

/**
 * Tempo source transactions expire with their quote; 25 seconds is the longest validity Tempo
 * accepts for an expiring nonce. Other chains send calls one at a time, so their quotes last until
 * the request deadline and an approval is never cut off from its deposit.
 */
const tempoQuoteValiditySeconds = 25
/** The chain registry is shared by every lookup, so its one request has its own bound. */
const registryTimeoutMs = 10_000
/** Relay fills with one or a few transactions; more is malformed, not more RPC work. */
const maxDestinationHashes = 8
/** A lagging destination RPC gets this many tries to reach the delivery block. */
const settledReadAttempts = 4
const settledReadPauseMs = 250
/**
 * Gas bound for a call that depends on an earlier one (a deposit after its approval) when the quote
 * gives none; it only sizes the declared fee, and signing still uses a fresh estimate.
 */
const dependentCallGas = 500_000n
/** Declared gas fees allow twice the estimated cost, so fee movement before signing still fits. */
const feeHeadroom = 2n
/** Tempo gas prices are in attodollars; TIP-20 fee tokens have six decimals. */
const tempoFeeScale = 10n ** 12n
const tempoSerializer = (tempo.serializers as NonNullable<Chain['serializers']>).transaction
const opStackSerializer = opStackConfig.serializers.transaction
/**
 * OP-stack chains a client may define without viem's OP-stack config: OP Mainnet, Base, and their
 * Sepolia testnets.
 */
const opStackChainIds: readonly number[] = [10, 8453, 84532, 11155420]
const depositAbi = parseAbi([
  'function depositErc20(address depositor,address token,uint256 amount,bytes32 id)',
])
const pendingStatuses: readonly unknown[] = [
  'waiting',
  'depositing',
  'pending',
  'submitted',
  'delayed',
]
const hash32 = /^0x[\da-fA-F]{64}$/
/**
 * Relay reports a request it has seen no deposit for as `waiting`. Once its order deadline, or a
 * Tempo deposit's expiry, is this far behind the local clock, no deposit can still be filled, so the
 * request is `refunded`: nothing was taken, or Relay refunds a late deposit.
 */
const noDepositGraceSeconds = 60

/** EIP-712 order types whose struct hash is Relay's order ID for EVM chains. */
const orderTypes = {
  Order: [
    { name: 'version', type: 'string' },
    { name: 'solverChainId', type: 'string' },
    { name: 'solver', type: 'address' },
    { name: 'salt', type: 'uint256' },
    { name: 'inputs', type: 'Input[]' },
    { name: 'output', type: 'Output' },
    { name: 'fees', type: 'Fee[]' },
  ],
  Input: [
    { name: 'payment', type: 'InputPayment' },
    { name: 'refunds', type: 'InputRefund[]' },
  ],
  InputPayment: [
    { name: 'chainId', type: 'string' },
    { name: 'currency', type: 'bytes' },
    { name: 'amount', type: 'uint256' },
    { name: 'weight', type: 'uint256' },
  ],
  InputRefund: [
    { name: 'chainId', type: 'string' },
    { name: 'recipient', type: 'bytes' },
    { name: 'currency', type: 'bytes' },
    { name: 'minimumAmount', type: 'uint256' },
    { name: 'deadline', type: 'uint32' },
    { name: 'extraData', type: 'bytes' },
  ],
  Output: [
    { name: 'chainId', type: 'string' },
    { name: 'payments', type: 'OutputPayment[]' },
    { name: 'deadline', type: 'uint32' },
    { name: 'calls', type: 'bytes[]' },
    { name: 'extraData', type: 'bytes' },
  ],
  OutputPayment: [
    { name: 'recipient', type: 'bytes' },
    { name: 'currency', type: 'bytes' },
    { name: 'minimumAmount', type: 'uint256' },
    { name: 'expectedAmount', type: 'uint256' },
  ],
  Fee: [
    { name: 'recipientChainId', type: 'string' },
    { name: 'recipient', type: 'bytes' },
    { name: 'currencyChainId', type: 'string' },
    { name: 'currency', type: 'bytes' },
    { name: 'amount', type: 'uint256' },
  ],
} as const

/** Validates clients by chain ID and returns a frozen copy. */
export function clientsOf(clients: unknown): RelayClients {
  if (!isRecord(clients)) throw new InvalidConfigurationError('Relay Protocol clients are invalid')
  for (const [chainId, client] of Object.entries(clients))
    if (!isRecord(client) || !isRecord(client.chain) || String(client.chain.id) !== chainId)
      throw new InvalidConfigurationError(
        `Relay Protocol client for chain ${chainId} must be a Viem client on that chain`,
      )
  return Object.freeze({ ...(clients as RelayClients) })
}

/** Depositories the application pins, by chain ID; a registry entry must name the same one. */
export type RelayDepositories = ReadonlyMap<number, Address>

/** Validates pinned depositories by chain ID and returns them as a map. */
export function depositoriesOf(depositories: unknown): RelayDepositories {
  if (depositories === undefined) return new Map()
  // Only a plain object's own keys are pins; a Map or class instance would silently pin nothing.
  const prototype = isRecord(depositories) ? Object.getPrototypeOf(depositories) : undefined
  if (prototype !== Object.prototype && prototype !== null)
    throw new InvalidConfigurationError(
      'Relay Protocol depositories must map chain IDs to addresses',
    )
  const pinned = new Map<number, Address>()
  for (const [key, address] of Object.entries(depositories as Record<string, unknown>)) {
    const chainId = Number(key)
    if (
      !/^[1-9]\d*$/.test(key) ||
      !Number.isSafeInteger(chainId) ||
      typeof address !== 'string' ||
      !isEvmAddress(address)
    )
      throw new InvalidConfigurationError(
        'Relay Protocol depositories must map chain IDs to addresses',
      )
    pinned.set(chainId, address as Address)
  }
  return pinned
}

/**
 * Reads Relay's chain registry lazily; a failed read is retried by the next lookup. A chain whose
 * registry entry names a depository other than the one pinned for it is refused.
 */
export function relayChains(
  fetch: typeof globalThis.fetch,
  url: string,
  depositories: RelayDepositories = new Map(),
): RelayChains {
  let registry: Promise<ReadonlyMap<number, RelayChain>> | undefined
  return async (chainId, signal) => {
    signal.throwIfAborted()
    // Shared by every lookup, so it runs under its own timeout; each caller stops waiting on abort.
    registry ??= loadChains(fetch, url, AbortSignal.timeout(registryTimeoutMs)).catch(
      (cause: unknown) => {
        registry = undefined
        throw cause
      },
    )
    let abort!: () => void
    const aborted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason)
    })
    signal.addEventListener('abort', abort)
    let loaded: ReadonlyMap<number, RelayChain>
    try {
      loaded = await Promise.race([registry, aborted])
    } finally {
      // Long-lived signals would otherwise keep one listener per lookup.
      signal.removeEventListener('abort', abort)
    }
    const chain = loaded.get(chainId)
    if (!chain) throw new FundingError(`Relay Protocol does not list chain ${chainId}`)
    const pinned = depositories.get(chainId)
    if (pinned !== undefined && !same(chain.depository, pinned))
      throw new FundingError(
        `Relay Protocol lists depository ${chain.depository} for chain ${chainId}, not the pinned ${pinned}`,
      )
    return chain
  }
}

async function loadChains(
  fetch: typeof globalThis.fetch,
  url: string,
  signal: AbortSignal,
): Promise<ReadonlyMap<number, RelayChain>> {
  const response = await fetch(`${url}/chains`, { signal })
  if (!response.ok)
    throw new FundingError(`Relay Protocol chain request failed with HTTP ${response.status}`)
  const body: unknown = await response.json()
  check(isRecord(body) && Array.isArray(body.chains), 'Relay Protocol chain registry is malformed')
  const registry = new Map<number, RelayChain>()
  for (const chain of body.chains) {
    const v2 = isRecord(chain) && isRecord(chain.protocol) ? chain.protocol.v2 : undefined
    // Lookups use numeric chain IDs, so entries keyed any other way are never found.
    if (
      isRecord(v2) &&
      typeof v2.chainId === 'string' &&
      typeof v2.depository === 'string' &&
      isEvmAddress(v2.depository)
    )
      registry.set(chain.id as number, { name: v2.chainId, depository: v2.depository as Address })
  }
  return registry
}

/**
 * Verifies a quote's executable steps against the request and returns only locally reconstructed
 * calls. Contract deposits must carry an order whose recomputed ID, input, output, and refunds
 * match the request; deposit-address quotes must be one exact token transfer.
 */
export async function relayCalls(
  viem: RelayViem,
  quote: RelayApiQuote,
  request: CrossChainRequest,
): Promise<Verified> {
  const amount = BigInt(quote.details.currencyIn.amount)
  if (viem.useDepositAddress)
    return { calls: depositAddressCalls(quote, request, amount), deadline: request.deadline }
  const [from, to] = await Promise.all([
    viem.chains(request.from.chainId, request.signal),
    viem.chains(request.to.chainId, request.signal),
  ])
  const { orderId, deadline } = verifiedOrder(quote, request, amount, from, to)
  const calls: Call[] = []
  for (const step of quote.steps)
    for (const item of step.items ?? []) {
      const tx = item.data
      check(
        step.kind === 'transaction' &&
          tx !== undefined &&
          tx.chainId === request.from.chainId &&
          same(tx.from, request.from.owner) &&
          (tx.value === undefined || tx.value === '0') &&
          typeof tx.data === 'string' &&
          typeof tx.to === 'string',
        'Relay Protocol step is not a source transaction from the funding account',
      )
      const gas = gasHint(tx.gas)
      if (same(tx.to, request.from.asset)) {
        const approval = encodeFunctionData({
          abi: erc20Abi,
          functionName: 'approve',
          args: [from.depository, amount],
        })
        check(same(tx.data, approval), 'Relay Protocol approval is not exactly the quoted input')
        calls.push({ to: request.from.asset, data: approval, value: 0n, gas })
      } else {
        const deposit = encodeFunctionData({
          abi: depositAbi,
          args: [request.from.owner, request.from.asset, amount, orderId],
        })
        check(
          same(tx.to, from.depository) && same(tx.data, deposit),
          'Relay Protocol deposit does not match the verified order',
        )
        calls.push({ to: from.depository, data: deposit, value: 0n, gas })
      }
    }
  check(
    calls.length <= 2 &&
      calls.filter((call) => call.to === from.depository).length === 1 &&
      (calls.at(-1) as Call).to === from.depository,
    'Relay Protocol steps must be at most one approval followed by one deposit',
  )
  return { calls, deadline: Math.min(request.deadline, deadline) }
}

function depositAddressCalls(
  quote: RelayApiQuote,
  request: Omit<CrossChainRequest, 'signal'>,
  amount: bigint,
): readonly Call[] {
  // Quote parsing guarantees a step carrying the request ID.
  const [step, ...others] = quote.steps as readonly [RelayStep, ...RelayStep[]]
  const tx = step.items?.length === 1 ? (step.items[0] as RelayItem).data : undefined
  const { depositAddress } = step
  check(
    others.length === 0 &&
      tx !== undefined &&
      // Quote parsing already rejects a non-string address.
      isEvmAddress(depositAddress as string),
    'Relay Protocol deposit address quote must be one transfer',
  )
  const transfer = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [depositAddress as Address, amount],
  })
  check(
    tx.chainId === request.from.chainId &&
      same(tx.from, request.from.owner) &&
      same(tx.to, request.from.asset) &&
      (tx.value === undefined || tx.value === '0') &&
      same(tx.data, transfer),
    'Relay Protocol deposit address transfer does not match the quote',
  )
  return [{ to: request.from.asset, data: transfer, value: 0n, gas: gasHint(tx.gas) }]
}

/** Recomputes the order ID and checks the order pays exactly this request's accounts. */
function verifiedOrder(
  quote: RelayApiQuote,
  request: Omit<CrossChainRequest, 'signal'>,
  amount: bigint,
  from: RelayChain,
  to: RelayChain,
): Readonly<{ orderId: Hex; deadline: number }> {
  const protocol = isRecord(quote.protocol) ? quote.protocol.v2 : undefined
  check(isRecord(protocol), 'Relay Protocol quote has no order')
  // Provider order data is untrusted; any shape error below is a malformed order.
  try {
    const order = protocol.orderData as RelayOrder
    const [input, ...inputs] = order.inputs
    const [output, ...outputs] = order.output.payments
    check(
      inputs.length === 0 &&
        outputs.length === 0 &&
        order.output.calls.length === 0 &&
        order.fees.length === 0,
      'Relay Protocol order has unexpected inputs, outputs, calls, or fees',
    )
    check(
      input?.payment.chainId === from.name &&
        same(input.payment.currency, request.from.asset) &&
        BigInt(input.payment.amount) === amount,
      'Relay Protocol order input does not match the quote',
    )
    check(
      order.output.chainId === to.name &&
        output !== undefined &&
        same(output.recipient, request.to.owner) &&
        same(output.currency, request.to.asset) &&
        BigInt(output.minimumAmount) >= request.amountOut &&
        Number.isSafeInteger(order.output.deadline) &&
        order.output.deadline > nowSeconds(),
      'Relay Protocol order output does not pay the destination account',
    )
    // Refunds go to the sender, the quote's `refundTo`, and stay claimable while the order is open.
    check(
      input.refunds.some((refund) => refund.chainId === from.name),
      'Relay Protocol order has no refund to the sender on the source chain',
    )
    for (const refund of input.refunds) {
      const asset =
        refund.chainId === from.name
          ? request.from.asset
          : refund.chainId === to.name
            ? request.to.asset
            : undefined
      check(
        asset !== undefined &&
          same(refund.recipient, request.from.owner) &&
          same(refund.currency, asset),
        'Relay Protocol order refunds an unexpected account',
      )
      check(
        typeof refund.minimumAmount === 'string' &&
          /^\d+$/.test(refund.minimumAmount) &&
          Number.isSafeInteger(refund.deadline) &&
          refund.deadline >= order.output.deadline,
        'Relay Protocol order refund has an invalid minimum or deadline',
      )
    }
    const orderId = hashStruct({ types: orderTypes, primaryType: 'Order', data: order as never })
    check(same(protocol.orderId, orderId), 'Relay Protocol order ID does not match its order')
    check(
      isRecord(protocol.paymentDetails) &&
        same(protocol.paymentDetails.depository, from.depository),
      'Relay Protocol order pays an unexpected depository',
    )
    return { orderId, deadline: order.output.deadline }
  } catch (cause) {
    if (cause instanceof FundingError) throw cause
    throw new FundingError('Relay Protocol order is malformed', { cause })
  }
}

/** Relay's order data, as far as validation reads it; everything is untrusted. */
type RelayOrder = Readonly<{
  inputs: readonly Readonly<{
    payment: Readonly<{ chainId: string; currency: string; amount: string }>
    refunds: readonly Readonly<{
      chainId: string
      recipient: string
      currency: string
      minimumAmount: string
      deadline: number
    }>[]
  }>[]
  output: Readonly<{
    chainId: string
    payments: readonly Readonly<{ recipient: string; currency: string; minimumAmount: string }>[]
    calls: readonly unknown[]
    deadline: number
  }>
  fees: readonly unknown[]
}>

/**
 * Default `guarantees`: verifies the steps, then bounds gas by twice the estimated cost of every
 * source transaction, priced in the asset the source chain charges.
 */
export async function viemGuarantees(
  viem: RelayViem,
  { quote, request }: Readonly<{ quote: RelayApiQuote; request: CrossChainRequest }>,
): Promise<RelayProtocolLimits> {
  const { calls, deadline } = await relayCalls(viem, quote, request)
  const client = clientFor(viem.clients, request.from.chainId)
  const account = estimatingAccount(client, request.from.owner)
  const tempoChain = isTempo(client)
  let gas = 0n
  // OP-stack chains charge an L1 data fee on top of gas, in wei; zero on other chains.
  let l1Fee = 0n
  if (tempoChain && calls.some((call) => call.gas === undefined))
    // Tempo sends every call as one transaction, so the approval is in effect when the deposit runs.
    gas = await estimateGas(client, {
      account,
      calls: calls.map(withoutGas),
      feeToken: feeAsset(client, request),
    } as never)
  else
    for (const [index, call] of calls.entries()) {
      // A later call depends on the approval before it, which estimation cannot see.
      gas +=
        call.gas ??
        (index === 0
          ? await estimateGas(client, { account, ...withoutGas(call) })
          : dependentCallGas)
      l1Fee += await l1DataFee(client, withoutGas(call))
    }
  const { maxFeePerGas } = await estimateFeesPerGas(client)
  const fee: CrossChainFee = {
    kind: 'gas',
    network: request.from.network,
    asset: feeAsset(client, request),
    amount: feeAmount(client, (gas * maxFeePerGas + l1Fee) * feeHeadroom),
    includedInAmountIn: false,
  }
  return {
    maxAmountIn: BigInt(quote.details.currencyIn.amount),
    fees: [fee],
    expiresAt: tempoChain ? Math.min(deadline, nowSeconds() + tempoQuoteValiditySeconds) : deadline,
  }
}

/**
 * Default `submit`: signs the reconstructed calls with the source client. Before each signature,
 * the prepared gas limit and fee cap must fit in the declared gas fee, so no signed transaction can
 * spend more than the quote allows. Tempo calls are one atomic transaction that expires with the
 * quote.
 */
export async function viemSubmit(
  viem: RelayViem,
  {
    quote,
    limits,
    request,
  }: Readonly<{ quote: RelayApiQuote; limits: RelayProtocolLimits; request: CrossChainRequest }>,
): Promise<{ reference: string }> {
  const { calls } = await relayCalls(viem, quote, request)
  const client = signer(viem, request)
  const tempoChain = isTempo(client)
  const asset = feeAsset(client, request)
  let budget = limits.fees
    .filter(
      (fee) => fee.kind === 'gas' && fee.network === request.from.network && same(fee.asset, asset),
    )
    .reduce((total, fee) => total + fee.amount, 0n)
  const batches = tempoChain ? [calls] : calls.map((call) => [call])
  for (const [index, batch] of batches.entries()) {
    const prepared = (await prepareTransactionRequest(
      client,
      (tempoChain
        ? {
            account: client.account,
            calls: batch.map(({ to, data, value }) => ({ to, data, value })),
            feeToken: asset,
            nonceKey: 'expiring',
            validBefore: limits.expiresAt,
          }
        : { account: client.account, ...withoutGas(batch[0] as Call) }) as never,
    )) as unknown as { gas: bigint; maxFeePerGas?: bigint }
    // Gas limit times fee cap is the most a signed transaction can charge in gas; Viem always fills
    // the limit, and a legacy transaction without a fee cap costs zero here and is refused. An
    // OP-stack chain adds its L1 data fee, priced now: the L1 base fee bounds it, not the signature.
    const gasCost = feeAmount(client, prepared.gas * (prepared.maxFeePerGas ?? 0n))
    const cost = gasCost + (tempoChain ? 0n : await l1DataFee(client, withoutGas(batch[0] as Call)))
    check(gasCost > 0n && cost <= budget, 'Relay Protocol gas exceeds the quoted fee')
    budget -= cost
    request.signal.throwIfAborted()
    // Once an approval is out, its deposit must follow, so only the first signature checks expiry.
    check(
      index > 0 || limits.expiresAt > nowSeconds(),
      'Relay Protocol quote expired before signing',
    )
    const hash = await sendTransaction(client, prepared as never)
    const receipt = await waitForTransactionReceipt(client, {
      hash,
      timeout: untilDeadline(request.deadline),
    })
    check(receipt.status === 'success', 'Relay Protocol source transaction reverted')
  }
  // Quote parsing guarantees one request ID across the steps that carry one.
  return { reference: quote.steps.find((step) => step.requestId)?.requestId as string }
}

/**
 * Default `status`: reads Relay's intent status. Success also needs every reported destination
 * transaction to have a successful receipt when a destination client is configured.
 */
export async function viemStatus(
  viem: Pick<RelayViem, 'clients' | 'fetch' | 'url' | 'settled'>,
  operation: CrossChainOperation<BoundedCrossChainQuote>,
  { signal }: Readonly<{ signal: AbortSignal }>,
): Promise<CrossChainStatus> {
  const reference = operation.reference ?? operation.quote.reference
  const { fetch } = viem
  let response: Response
  try {
    response = await fetch(
      `${viem.url}/intents/status/v3?requestId=${encodeURIComponent(reference)}`,
      { signal },
    )
  } catch {
    // A network failure is polled again until the deadline; cancellation is not.
    signal.throwIfAborted()
    return { status: 'pending' }
  }
  if (response.status === 429 || response.status >= 500) return { status: 'pending' }
  if (!response.ok)
    throw new FundingError(`Relay Protocol status request failed with HTTP ${response.status}`)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    // The connection can fail while the body streams; poll again unless cancelled.
    signal.throwIfAborted()
    return { status: 'pending' }
  }
  const status = isRecord(body) ? body.status : undefined
  if (status === 'refund') return { status: 'refunded' }
  if (status === 'failure') return { status: 'actionRequired' }
  if (status === 'waiting' && noDepositPossible(viem, operation)) return { status: 'refunded' }
  if (pendingStatuses.includes(status)) return { status: 'pending' }
  check(status === 'success', 'Relay Protocol reported an unknown status')
  // A success status means the body is an object.
  const hashes = (body as Record<string, unknown>).txHashes
  check(
    Array.isArray(hashes) &&
      hashes.length > 0 &&
      hashes.length <= maxDestinationHashes &&
      hashes.every((hash) => typeof hash === 'string' && hash32.test(hash)),
    'Relay Protocol success has no destination transaction',
  )
  return confirmedDelivery(
    viem,
    operation.request.to,
    Object.freeze([...(hashes as Hex[])]),
    signal,
  )
}

/**
 * Whether a request Relay has seen no deposit for can no longer receive one that fills: its saved
 * order's deadline passed, or, for a deposit-address quote on Tempo, the quote expired, after which
 * the expiring-nonce transfer cannot land. A deposit-address transfer elsewhere has no such bound.
 */
function noDepositPossible(
  viem: Pick<RelayViem, 'clients'>,
  operation: CrossChainOperation<BoundedCrossChainQuote>,
): boolean {
  const client = viem.clients[operation.request.from.chainId]
  const deadline =
    orderDeadlineOf(operation.quote.data) ??
    (client && isTempo(client) ? operation.quote.expiresAt : undefined)
  return deadline !== undefined && nowSeconds() > deadline + noDepositGraceSeconds
}

/** The output deadline of a saved Relay quote's order, when it has a well-formed one. */
function orderDeadlineOf(data: unknown): number | undefined {
  const protocol = isRecord(data) && isRecord(data.protocol) ? data.protocol.v2 : undefined
  const order = isRecord(protocol) ? protocol.orderData : undefined
  const output = isRecord(order) ? order.output : undefined
  const deadline = isRecord(output) ? output.deadline : undefined
  return Number.isSafeInteger(deadline) ? (deadline as number) : undefined
}

/**
 * Completes a delivery the provider reported. With a destination client, every destination
 * transaction needs a successful receipt, and later balance reads for the account wait for the
 * latest of their blocks; a receipt that cannot be read yet keeps the operation pending.
 */
export async function confirmedDelivery(
  viem: Pick<RelayViem, 'clients' | 'settled'>,
  destination: EvmTokenAccount,
  destinationTxs: readonly Hex[],
  signal: AbortSignal,
): Promise<CrossChainStatus> {
  const client = viem.clients[destination.chainId]
  if (!client) return { status: 'completed', destinationTxs }
  let delivered = 0n
  for (const hash of destinationTxs) {
    signal.throwIfAborted()
    let receipt: Awaited<ReturnType<typeof getTransactionReceipt>>
    try {
      receipt = await getTransactionReceipt(client, { hash })
    } catch {
      // The destination RPC may lag Relay or fail transiently; poll again until the deadline.
      return { status: 'pending' }
    }
    if (receipt.status !== 'success') return { status: 'actionRequired' }
    // Stryker disable next-line EqualityOperator: on equal blocks either comparison keeps the same value
    if (receipt.blockNumber > delivered) delivered = receipt.blockNumber
  }
  // Balance reads for this account wait for this block, so a lagging RPC node cannot hide delivery.
  const key = accountKey(destination)
  // Stryker disable next-line EqualityOperator: on equal blocks either comparison stores the same value
  if (delivered > (viem.settled.get(key) ?? 0n)) viem.settled.set(key, delivered)
  return { status: 'completed', destinationTxs }
}

/**
 * Reads how much of an ERC-20 one destination transaction transferred to an account, from its
 * receipt's `Transfer` logs. A failed transaction, a value that is not a transaction hash, and the
 * native asset, whose transfers leave no log, count as nothing delivered.
 */
export async function viemDelivered(
  viem: Pick<RelayViem, 'clients'>,
  { account, transaction }: Readonly<{ account: EvmTokenAccount; transaction: string }>,
): Promise<bigint> {
  const client = clientFor(viem.clients, account.chainId)
  if (!hash32.test(transaction) || same(account.asset, zeroAddress)) return 0n
  const receipt = await getTransactionReceipt(client, { hash: transaction as Hex })
  if (receipt.status !== 'success') return 0n
  // Stryker disable next-line StringLiteral: Approval logs have no `to`, so the filter drops them anyway
  return parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: receipt.logs })
    .filter((log) => same(log.address, account.asset) && same(log.args.to, account.owner))
    .reduce((total, log) => total + log.args.value, 0n)
}

/** `account`'s balance of its token, read without a sender (see {@link readWithoutSender}). */
async function tokenBalance(
  client: EvmClient,
  account: EvmTokenAccount,
  blockNumber: bigint | undefined,
): Promise<bigint> {
  return (await readWithoutSender(client, {
    address: account.asset,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [account.owner],
    blockNumber,
  })) as bigint
}

/**
 * The account to estimate a source transaction as: the client's own when it signs for `owner`, so
 * the estimate covers what that account's transactions carry, such as the authorization an
 * unpublished access key attaches to its first transaction; otherwise `owner`'s address.
 */
export function estimatingAccount(client: EvmClient, owner: Address): Account | Address {
  const signer = client.account
  return signer !== undefined && same(signer.address, owner) ? signer : owner
}

/**
 * Reads an account's token balance on its chain, or its native balance for the zero address. After
 * a delivery to the account, the read waits until the RPC reaches the delivery block and reads at
 * that height or later.
 */
export async function viemBalance(
  viem: Pick<RelayViem, 'clients' | 'settled'>,
  account: EvmTokenAccount,
): Promise<bigint> {
  const client = clientFor(viem.clients, account.chainId)
  const read = (blockNumber: bigint | undefined): Promise<bigint> =>
    same(account.asset, zeroAddress)
      ? getBalance(client, { address: account.owner, blockNumber } as never)
      : tokenBalance(client, account, blockNumber)
  const delivered = viem.settled.get(accountKey(account))
  if (delivered === undefined) return read(undefined)
  let failure: unknown
  for (let attempt = 1; ; attempt++) {
    try {
      const head = await getBlockNumber(client, { cacheTime: 0 })
      if (head >= delivered) return await read(head)
    } catch (cause) {
      // A load-balanced backend behind the head may not serve that block yet.
      failure = cause
    }
    if (attempt === settledReadAttempts)
      throw new FundingError('Destination RPC has not reached the delivery block', {
        cause: failure,
      })
    await sleep(settledReadPauseMs)
  }
}

function accountKey(account: EvmTokenAccount): string {
  return `${account.chainId}:${account.asset.toLowerCase()}:${account.owner.toLowerCase()}`
}

export function clientFor(clients: RelayClients, chainId: number): EvmClient {
  const client = clients[chainId]
  if (!client) throw new InvalidConfigurationError(`No Viem client configured for chain ${chainId}`)
  return client
}

/** The source client, which must sign as the funding account. */
function signer(viem: RelayViem, request: CrossChainRequest): EvmClient {
  const client = clientFor(viem.clients, request.from.chainId)
  if (!same(client.account?.address, request.from.owner))
    throw new InvalidConfigurationError(
      'Relay Protocol source client must sign as the funding account',
    )
  return client
}

export function isTempo(client: EvmClient): boolean {
  // Clients are validated to have a chain.
  return (client.chain as Chain).serializers?.transaction === tempoSerializer
}

/**
 * Whether a client's chain is an OP-stack chain, which charges an L1 data fee on top of gas: one
 * built from viem's OP-stack config, or a known OP-stack chain ID.
 */
export function isOpStack(client: EvmClient): boolean {
  // Clients are validated to have a chain.
  const chain = client.chain as Chain
  return chain.serializers?.transaction === opStackSerializer || opStackChainIds.includes(chain.id)
}

/**
 * The L1 data fee an OP-stack chain charges for a call, in wei, read from its gas price oracle
 * predeploy; zero on other chains.
 */
export async function l1DataFee(
  client: EvmClient,
  call: Readonly<{ to: Address; data: Hex; value: bigint }>,
): Promise<bigint> {
  if (!isOpStack(client)) return 0n
  // The predeploy address is the same on every OP-stack chain, also one defined without it.
  return estimateL1Fee(client, {
    ...call,
    gasPriceOracleAddress: opStackConfig.contracts.gasPriceOracle.address,
  } as never)
}

/** Tempo charges the chain's fee token, or else the source token; other chains charge native gas. */
export function feeAsset(client: EvmClient, request: CrossChainRequest): Address {
  if (!isTempo(client)) return zeroAddress
  const token = (client.chain as { feeToken?: unknown }).feeToken
  return typeof token === 'string' ? (token as Address) : request.from.asset
}

/** Converts gas times fee per gas to atomic units of the fee asset, rounding up. */
export function feeAmount(client: EvmClient, cost: bigint): bigint {
  return isTempo(client) ? (cost + tempoFeeScale - 1n) / tempoFeeScale : cost
}

function gasHint(value: string | undefined): bigint | undefined {
  return /^[1-9]\d*$/.test(String(value)) ? BigInt(value as string) : undefined
}

function withoutGas({ gas: _gas, ...call }: Call) {
  return call
}

export function same(value: unknown, expected: string): boolean {
  return typeof value === 'string' && value.toLowerCase() === expected.toLowerCase()
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new FundingError(message)
}
