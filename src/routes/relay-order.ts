import { type Address, encodeFunctionData, erc20Abi, type Hex, hashStruct, parseAbi } from 'viem'
import { FundingError, InvalidConfigurationError } from '../core/errors.js'
import { isEvmAddress, isRecord } from '../core/validate.js'
import type { CrossChainRequest } from '../interfaces/cross-chain.js'
import type { RelayApiQuote, RelayItem, RelayStep } from './relay-protocol.js'
import { check, same } from './shared.js'

/** A chain in Relay's registry: its protocol name and the depository that receives deposits. */
export type RelayChain = Readonly<{ name: string; depository: Address }>

/** Looks up a chain in Relay's registry, fetched once per route. */
export type RelayChains = (chainId: number, signal: AbortSignal) => Promise<RelayChain>

/**
 * Verified calls, and the latest time, in Unix milliseconds, they may be submitted: the request or
 * order deadline.
 */
export type Verified = Readonly<{ calls: readonly Call[]; deadlineAt: number }>

/** A source transaction reconstructed locally, never copied from provider calldata. */
export type Call = Readonly<{ to: Address; data: Hex; value: bigint; gas: bigint | undefined }>

/** The chain registry is shared by every lookup, so its one request has its own bound. */
const registryTimeoutMs = 10_000
const depositAbi = parseAbi([
  'function depositErc20(address depositor,address token,uint256 amount,bytes32 id)',
])

/** EIP-712 order types whose struct hash is Relay's order ID for EVM chains. */
export const orderTypes = {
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
  viem: Readonly<{ chains: RelayChains; useDepositAddress: boolean }>,
  quote: RelayApiQuote,
  request: CrossChainRequest,
): Promise<Verified> {
  const amount = BigInt(quote.details.currencyIn.amount)
  if (viem.useDepositAddress)
    return { calls: depositAddressCalls(quote, request, amount), deadlineAt: request.deadlineAt }
  const [from, to] = await Promise.all([
    viem.chains(request.from.chainId, request.signal),
    viem.chains(request.to.chainId, request.signal),
  ])
  const { orderId, deadlineAt } = verifiedOrder(quote, request, amount, from, to)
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
  return { calls, deadlineAt: Math.min(request.deadlineAt, deadlineAt) }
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
): Readonly<{ orderId: Hex; deadlineAt: number }> {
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
        sameAddress(input.payment.currency, request.from.asset) &&
        BigInt(input.payment.amount) === amount,
      'Relay Protocol order input does not match the quote',
    )
    check(
      order.output.chainId === to.name &&
        output !== undefined &&
        sameAddress(output.recipient, request.to.owner) &&
        sameAddress(output.currency, request.to.asset) &&
        BigInt(output.minimumAmount) >= request.amountOut &&
        Number.isSafeInteger(order.output.deadline) &&
        order.output.deadline * 1_000 > Date.now(),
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
          sameAddress(refund.recipient, request.from.owner) &&
          sameAddress(refund.currency, asset),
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
    check(
      [order.output.extraData, ...input.refunds.map((refund) => refund.extraData)].every(
        isHexBytes,
      ),
      'Relay Protocol order extra data is not hex bytes',
    )
    const orderId = hashStruct({ types: orderTypes, primaryType: 'Order', data: order as never })
    check(same(protocol.orderId, orderId), 'Relay Protocol order ID does not match its order')
    check(
      isRecord(protocol.paymentDetails) &&
        same(protocol.paymentDetails.depository, from.depository),
      'Relay Protocol order pays an unexpected depository',
    )
    // Relay order deadlines are Unix seconds.
    return { orderId, deadlineAt: order.output.deadline * 1_000 }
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
      extraData: unknown
    }>[]
  }>[]
  output: Readonly<{
    chainId: string
    payments: readonly Readonly<{ recipient: string; currency: string; minimumAmount: string }>[]
    calls: readonly unknown[]
    deadline: number
    extraData: unknown
  }>
  fees: readonly unknown[]
}>

/**
 * Whether an order's `bytes` address is `expected`, spelled `0x` and 40 hex digits. Viem hashes
 * any other spelling, such as a `0X` prefix, as text, giving an ID Relay never computes.
 */
function sameAddress(value: unknown, expected: string): boolean {
  return same(value, expected) && isEvmAddress(value as string)
}

/** Whether `value` is `0x`-prefixed, even-length hex, the only `bytes` value Relay's order ID hashes. */
function isHexBytes(value: unknown): boolean {
  return typeof value === 'string' && /^0x(?:[\da-fA-F]{2})*$/.test(value)
}

/**
 * The output deadline, in Unix milliseconds, of a saved Relay quote's order, when it has a
 * well-formed one.
 */
export function orderDeadlineOf(data: unknown): number | undefined {
  const protocol = isRecord(data) && isRecord(data.protocol) ? data.protocol.v2 : undefined
  const order = isRecord(protocol) ? protocol.orderData : undefined
  const output = isRecord(order) ? order.output : undefined
  const deadline = isRecord(output) ? output.deadline : undefined
  return Number.isSafeInteger(deadline) ? (deadline as number) * 1_000 : undefined
}

function gasHint(value: string | undefined): bigint | undefined {
  return /^[1-9]\d*$/.test(String(value)) ? BigInt(value as string) : undefined
}

export function withoutGas({ gas: _gas, ...call }: Call) {
  return call
}
