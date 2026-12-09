import { getOrderId } from '@relay-protocol/settlement-sdk'
import {
  type Address,
  type Chain,
  createClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  parseAbi,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base, tempo } from 'viem/chains'
import type { CrossChainRequest } from '../../src/interfaces/cross-chain.js'
import type { RelayApiQuote } from '../../src/routes/relay-protocol.js'
import { baseUsdcAccount, tempoOusdAccount } from './accounts.js'

/** Local test key (Hardhat account 0); it never holds funds. */
export const relayAccount = privateKeyToAccount(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
)
export const depository = '0x4cd00e387622c35bddb9b4c962c136462338bc31' as Address
export const ousd = tempoOusdAccount(relayAccount.address).asset
export const tempoChain = tempo.extend({ feeToken: ousd })
export const requestId = `0x${'17'.repeat(32)}` as Hex
export const fillHash = `0x${'f1'.repeat(32)}` as Hex
/** Relay's chain names for the protocol registry. */
export const relayChainNames = { 1: 'ethereum', [tempo.id]: 'tempo', [base.id]: 'base' } as const

/** A request funding Base USDC for the test account from its Tempo OUSD. */
export function relayRequest(overrides: Partial<CrossChainRequest> = {}): CrossChainRequest {
  return {
    amountOut: 10_000n,
    deadlineAt: Date.now() + 120_000,
    from: tempoOusdAccount(relayAccount.address),
    maxSlippageBps: 50,
    operationId: 'operation',
    signal: new AbortController().signal,
    to: baseUsdcAccount(relayAccount.address),
    ...overrides,
  }
}

type RpcCall = Readonly<{ method: string; params: unknown }>

/** Responses the fake chain gives; every field can be changed between calls. */
export type FakeChainState = {
  gas: bigint
  baseFee: bigint
  priorityFee: bigint
  receiptStatus: 'success' | 'reverted'
  /** Hashes whose receipts are not yet visible. */
  missingReceipts: Set<string>
  balance: bigint
  nativeBalance: bigint
  /** Blocks carry no base fee, so Viem prepares legacy gas-price transactions. */
  legacy: boolean
  /** Chain head; each head read advances it by `headStep`, like a node catching up. */
  head: bigint
  headStep: bigint
  /** Block of each receipt by hash, defaulting to the head. */
  receiptBlocks: Map<string, bigint>
  /** Receipt reads fail like a flaky RPC. */
  failReceipts: boolean
  /** ERC-20 transfers each receipt logs, by hash; none by default. */
  receiptTransfers: Map<string, readonly Transfer[]>
  /** L1 data fee, in wei, the OP-stack gas price oracle reports for any transaction. */
  l1Fee: bigint
  /**
   * Gas limit `eth_fillTransaction` fills, like a node filling for an access key; when unset, the
   * method is unsupported and Viem estimates gas instead.
   */
  filledGas: bigint | undefined
}

/** The OP-stack gas price oracle predeploy, which an L1 data fee estimate calls. */
export const gasPriceOracle = '0x420000000000000000000000000000000000000f'

/** One ERC-20 `Transfer` a fake receipt logs. */
export type Transfer = Readonly<{
  token: Address
  from?: Address | undefined
  to: Address
  value: bigint
}>

/** The RPC log for a transfer in a receipt. */
function transferLog(transfer: Transfer, transactionHash: unknown, index: number) {
  return {
    address: transfer.token,
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: 'Transfer',
      args: { from: transfer.from ?? `0x${'0'.repeat(40)}`, to: transfer.to },
    }),
    data: encodeAbiParameters([{ type: 'uint256' }], [transfer.value]),
    blockNumber: '0x2',
    blockHash: `0x${'2'.repeat(64)}`,
    transactionHash,
    transactionIndex: '0x0',
    logIndex: `0x${index.toString(16)}`,
    removed: false,
  }
}

/**
 * A Viem client on `chain` over an in-memory EIP-1193 transport, so real Viem actions prepare,
 * sign, and send transactions without a node.
 */
export function fakeChain(
  chain: Chain,
  options: Readonly<{ account?: typeof relayAccount | undefined }> = {},
) {
  const state: FakeChainState = {
    gas: 50_000n,
    baseFee: 1_000_000_000n,
    priorityFee: 1_000_000_000n,
    receiptStatus: 'success',
    missingReceipts: new Set(),
    balance: 0n,
    nativeBalance: 0n,
    legacy: false,
    head: 2n,
    headStep: 0n,
    receiptBlocks: new Map(),
    failReceipts: false,
    receiptTransfers: new Map(),
    l1Fee: 0n,
    filledGas: undefined,
  }
  const calls: RpcCall[] = []
  const sent: Hex[] = []
  const hex = (value: bigint) => `0x${value.toString(16)}`
  const transport = custom(
    {
      async request({ method, params }: { method: string; params: unknown }) {
        calls.push({ method, params })
        const [first] = (params ?? []) as [Record<string, unknown> | string | undefined]
        switch (method) {
          case 'eth_chainId':
            return hex(BigInt(chain.id))
          case 'eth_estimateGas':
            return hex(state.gas)
          case 'eth_fillTransaction':
            if (state.filledGas === undefined) break
            return {
              raw: '0x',
              tx: {
                ...(first as Record<string, unknown>),
                chainId: hex(BigInt(chain.id)),
                gas: hex(state.filledGas),
                maxFeePerGas: hex(state.baseFee + state.priorityFee),
                maxPriorityFeePerGas: hex(state.priorityFee),
              },
            }
          case 'eth_gasPrice':
            return hex(state.baseFee)
          case 'eth_maxPriorityFeePerGas':
            return hex(state.priorityFee)
          case 'eth_getBlockByNumber':
            return {
              number: '0x1',
              hash: `0x${'1'.repeat(64)}`,
              ...(state.legacy ? {} : { baseFeePerGas: hex(state.baseFee) }),
              timestamp: '0x1',
              transactions: [],
            }
          case 'eth_getTransactionCount':
            return hex(BigInt(sent.length))
          case 'eth_sendRawTransaction': {
            sent.push(first as Hex)
            return `0x${sent.length.toString(16).padStart(64, '0')}`
          }
          case 'eth_getTransactionReceipt':
            if (state.failReceipts) throw new Error('Receipt RPC failed')
            return state.missingReceipts.has(first as string)
              ? null
              : {
                  status: state.receiptStatus === 'success' ? '0x1' : '0x0',
                  blockNumber: hex(state.receiptBlocks.get(first as string) ?? state.head),
                  blockHash: `0x${'2'.repeat(64)}`,
                  transactionHash: first,
                  logs: (state.receiptTransfers.get(first as string) ?? []).map((transfer, index) =>
                    transferLog(transfer, first, index),
                  ),
                  type: '0x2',
                }
          case 'eth_blockNumber': {
            const head = state.head
            state.head += state.headStep
            return hex(head)
          }
          case 'eth_getBalance':
            return hex(state.nativeBalance)
          case 'eth_call':
            return encodeAbiParameters(
              [{ type: 'uint256' }],
              [
                String((first as { to?: unknown }).to).toLowerCase() === gasPriceOracle
                  ? state.l1Fee
                  : state.balance,
              ],
            )
        }
        throw new Error(`Unsupported fake RPC method ${method}`)
      },
    },
    { retryCount: 0 },
  )
  const client = createClient({ account: options.account, chain, transport, pollingInterval: 1 })
  return { client, state, calls, sent }
}

/** Relay's chain registry response for Tempo and Base. */
export function relayChainsBody(overrides: Readonly<Record<number, unknown>> = {}) {
  return {
    chains: [tempo.id, base.id].map(
      (id) =>
        overrides[id] ?? {
          id,
          protocol: { v2: { chainId: relayChainNames[id], depository } },
        },
    ),
  }
}

const depositAbi = parseAbi([
  'function depositErc20(address depositor,address token,uint256 amount,bytes32 id)',
])

/** A valid contract-deposit quote for `request`, with an order ID computed by Relay's SDK. */
export function relayQuote(
  request: CrossChainRequest,
  amountIn = 36_014n,
  options: Readonly<{
    gas?: readonly (string | undefined)[]
    /** Order output deadline. @default the request deadline plus ten minutes */
    orderDeadline?: number
    /** Relay's fee breakdown, such as {@link relayFees}. @default none */
    fees?: unknown
  }> = {},
): RelayApiQuote {
  const { from, to } = request
  const order = {
    version: 'v1',
    solverChainId: relayChainNames[to.chainId as 1 | 4217 | 8453],
    solver: '0xf70da97812cb96acdf810712aa562db8dfa3dbef',
    salt: `0x${'b9'.repeat(32)}`,
    inputs: [
      {
        payment: {
          chainId: relayChainNames[from.chainId as 1 | 4217 | 8453],
          currency: from.asset,
          amount: amountIn.toString(),
          weight: '1',
        },
        // Relay refunds to the quote's refundTo, the sender, on either chain.
        refunds: [from, to].map((account) => ({
          chainId: relayChainNames[account.chainId as 1 | 4217 | 8453],
          recipient: from.owner,
          currency: account.asset,
          minimumAmount: '0',
          deadline: Math.floor(request.deadlineAt / 1_000) + 600,
          extraData: `0x${'00'.repeat(12)}b92fe925dc43a0ecde6c8b1a2709c170ec4fff4f`,
        })),
      },
    ],
    output: {
      chainId: relayChainNames[to.chainId as 1 | 4217 | 8453],
      payments: [
        {
          recipient: to.owner,
          currency: to.asset,
          minimumAmount: request.amountOut.toString(),
          expectedAmount: request.amountOut.toString(),
        },
      ],
      calls: [],
      deadline: options.orderDeadline ?? Math.floor(request.deadlineAt / 1_000) + 600,
      extraData: `0x${'00'.repeat(12)}b92fe925dc43a0ecde6c8b1a2709c170ec4fff4f`,
    },
    fees: [],
  }
  const orderId = getOrderId(order as never, {
    ethereum: 'ethereum-vm',
    tempo: 'ethereum-vm',
    base: 'ethereum-vm',
  })
  const [approveGas, depositGas] = options.gas ?? ['689850', '412383']
  const tx = (to: Address, data: Hex, gas: string | undefined) => ({
    from: from.owner,
    to,
    data,
    value: '0',
    chainId: from.chainId,
    ...(gas === undefined ? {} : { gas }),
  })
  return {
    requestId,
    ...(options.fees === undefined ? {} : { fees: options.fees }),
    steps: [
      {
        id: 'approve',
        kind: 'transaction',
        requestId,
        items: [
          {
            status: 'incomplete',
            data: tx(
              from.asset,
              encodeFunctionData({
                abi: erc20Abi,
                functionName: 'approve',
                args: [depository, amountIn],
              }),
              approveGas,
            ),
          },
        ],
      },
      {
        id: 'deposit',
        kind: 'transaction',
        requestId,
        depositAddress: '',
        items: [
          {
            status: 'incomplete',
            data: tx(
              depository,
              encodeFunctionData({
                abi: depositAbi,
                functionName: 'depositErc20',
                args: [from.owner, from.asset, amountIn, orderId],
              }),
              depositGas,
            ),
            check: { endpoint: `/intents/status/v3?requestId=${requestId}`, method: 'GET' },
          },
        ],
      },
    ],
    details: {
      sender: from.owner,
      recipient: to.owner,
      currencyIn: {
        amount: amountIn.toString(),
        currency: { address: from.asset, chainId: from.chainId },
      },
      currencyOut: {
        amount: request.amountOut.toString(),
        currency: { address: to.asset, chainId: to.chainId },
      },
    },
    protocol: {
      v2: {
        orderId,
        orderData: order,
        paymentDetails: {
          chainId: relayChainNames[from.chainId as 1 | 4217 | 8453],
          depository,
          currency: from.asset,
          amount: amountIn.toString(),
        },
      },
    },
  }
}

/**
 * Relay's fee breakdown, shaped like the captured quote in relay-quote.json: `relayer` is
 * `relayerGas` plus `relayerService` in the source asset, and `gas` is the source
 * transaction's own gas in Tempo's 18-decimal native unit.
 */
export function relayFees(
  request: Pick<CrossChainRequest, 'from'>,
  relayerGas: bigint,
  relayerService: bigint,
  app = 0n,
) {
  const source = { chainId: request.from.chainId, address: request.from.asset, decimals: 6 }
  const amount = (value: bigint) => ({ currency: source, amount: value.toString() })
  return {
    gas: {
      currency: { chainId: request.from.chainId, address: zero, decimals: 18 },
      amount: '684555780000000',
    },
    relayer: amount(relayerGas + relayerService),
    relayerGas: amount(relayerGas),
    relayerService: amount(relayerService),
    app: amount(app),
    subsidized: amount(0n),
  }
}

const zero = '0x0000000000000000000000000000000000000000'

/** A deposit-address quote: one exact transfer to a single-use address. */
export function depositAddressQuote(
  request: CrossChainRequest,
  depositAddress: Address,
  amountIn = 36_014n,
): RelayApiQuote {
  const { from, to } = request
  return {
    steps: [
      {
        id: 'deposit',
        kind: 'transaction',
        requestId,
        depositAddress,
        items: [
          {
            status: 'incomplete',
            data: {
              from: from.owner,
              to: from.asset,
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: 'transfer',
                args: [depositAddress, amountIn],
              }),
              value: '0',
              chainId: from.chainId,
            },
          },
        ],
      },
    ],
    details: {
      sender: from.owner,
      recipient: to.owner,
      currencyIn: {
        amount: amountIn.toString(),
        currency: { address: from.asset, chainId: from.chainId },
      },
      currencyOut: {
        amount: request.amountOut.toString(),
        currency: { address: to.asset, chainId: to.chainId },
      },
    },
  }
}

/** A fake Relay API: quote, chain registry, and status endpoints, recording every request. */
export function relayApi(
  options: {
    quote?: unknown
    chains?: unknown
    status?: unknown
    httpStatus?: Partial<Record<'quote' | 'chains' | 'status', number>>
  } = {},
) {
  const requests: string[] = []
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const fetch = async (input: string | URL | Request) => {
    const url = String(input)
    requests.push(url)
    const { pathname } = new URL(url)
    if (pathname.endsWith('/quote/v2')) return json(options.quote, options.httpStatus?.quote ?? 200)
    if (pathname.endsWith('/chains'))
      return json(options.chains ?? relayChainsBody(), options.httpStatus?.chains ?? 200)
    return json(
      options.status ?? { status: 'success', txHashes: [fillHash] },
      options.httpStatus?.status ?? 200,
    )
  }
  return { fetch: fetch as typeof globalThis.fetch, requests, options }
}
