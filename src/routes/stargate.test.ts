import {
  type Address,
  createClient,
  custom,
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  type Hex,
  keccak256,
  pad,
} from 'viem'
import { base, tempo } from 'viem/chains'
import { Transaction } from 'viem/tempo'
import { usdc, usdce } from 'viem/tokens'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { fakeChain, relayAccount, tempoChain } from '../../test/fixtures/relay.js'
import {
  FundingError,
  FundingLimitError,
  InvalidConfigurationError,
  NoRouteError,
  SourceBalanceError,
  UnsubmittedError,
} from '../core/errors.js'
import { cheapestRefusal } from '../core/refusals.js'
import { crossChainFunder } from '../funders/cross-chain.js'
import { evmTokenAccount } from '../funders/tokens.js'
import type {
  BoundedCrossChainQuote,
  CrossChainOperation,
  CrossChainRequest,
} from '../interfaces/cross-chain.js'
import { memoryStore } from '../stores/memory.js'
import { same } from './shared.js'
import { type StargateRouteOptions, stargateAbi, stargateRoute, tempoUsdce } from './stargate.js'

const now = 1_800_000_000
const owner = relayAccount.address
const token = getAddress(usdce.addresses[tempo.id])
const baseUsdc = usdc.addresses[base.id] as Address
const oft = '0x8c76e2F6C5ceDA9AA7772e7efF30280226c44392' as Address
const feeWrapper = '0x0cEb237E109eE22374a567c6b09F373C73FA4cBb' as Address
const other = '0x00000000000000000000000000000000000000aa' as Address
const dstEid = 30184
const scanUrl = 'https://scan.test'
const error = (message: string) => new FundingError(message)
const rejection = (work: unknown) => Promise.resolve(work).catch((failure: unknown) => failure)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now * 1_000)
})
afterEach(() => vi.useRealTimers())

/** A request for exact Base USDC funded from Tempo USDC.e. */
function request(overrides: Partial<CrossChainRequest> = {}): CrossChainRequest {
  return {
    amountOut: 10_000n,
    deadlineAt: (now + 120) * 1_000,
    from: evmTokenAccount({ token: usdce, chainId: tempo.id, owner }),
    to: evmTokenAccount({ token: usdc, chainId: base.id, owner }),
    maxSlippageBps: 50,
    operationId: 'operation',
    signal: new AbortController().signal,
    ...overrides,
  }
}

type Scan = { status: number; body?: unknown; json?: () => Promise<unknown> } | Error

/**
 * A fake Tempo chain whose OFT receives `received(amountLD)` and charges `nativeFee`, plus a
 * fake LayerZero Scan, and the route over both.
 */
function setup(
  options: Partial<StargateRouteOptions> &
    Readonly<{ withDestination?: boolean; sourceAccount?: typeof relayAccount | undefined }> = {},
) {
  const source = fakeChain(tempoChain, {
    account: 'sourceAccount' in options ? options.sourceAccount : relayAccount,
  })
  const destination = fakeChain(base)
  const oftState = {
    received: (amountLD: bigint) => amountLD - amountLD / 10_000n,
    maxAmountLD: 2n ** 128n,
    nativeFee: 1_000n,
    lzTokenFee: 0n,
    blockTime: BigInt(now),
    sentHash: undefined as Hex | undefined,
    failBlock: false,
  }
  const log: string[] = []
  const raw: Hex[] = []
  const quoted: bigint[] = []
  const reads: Record<string, unknown>[] = []
  const transport = custom(
    {
      async request({ method, params }: { method: string; params: unknown }) {
        const [first] = (params ?? []) as [Record<string, unknown> | string | undefined]
        log.push(method)
        if (method === 'eth_call') {
          reads.push(first as Record<string, unknown>)
          const { data } = first as { to: Address; data: Hex }
          const call = decodeFunctionData({ abi: [...stargateAbi, ...erc20Abi], data })
          if (call.functionName === 'quoteOFT') {
            const [send] = call.args as readonly [{ amountLD: bigint }]
            quoted.push(send.amountLD)
            return encodeFunctionResult({
              abi: stargateAbi,
              functionName: 'quoteOFT',
              result: [
                { minAmountLD: 1n, maxAmountLD: oftState.maxAmountLD },
                [],
                { amountSentLD: send.amountLD, amountReceivedLD: oftState.received(send.amountLD) },
              ],
            })
          }
          if (call.functionName === 'quoteSend')
            return encodeFunctionResult({
              abi: stargateAbi,
              functionName: 'quoteSend',
              result: { nativeFee: oftState.nativeFee, lzTokenFee: oftState.lzTokenFee },
            })
        }
        if (method === 'eth_sendRawTransaction') {
          raw.push(first as Hex)
          return oftState.sentHash ?? keccak256(first as Hex)
        }
        if (method === 'eth_getBlockByNumber') {
          if (oftState.failBlock) throw new Error('Block RPC failed')
          return {
            ...((await source.client.request({ method, params } as never)) as object),
            timestamp: `0x${oftState.blockTime.toString(16)}`,
          }
        }
        return source.client.request({ method, params } as never)
      },
    },
    // Viem first asks for `eth_fillTransaction`, which the fake rejects; retrying it waits ~1 s.
    { retryCount: 0 },
  )
  const client = createClient({
    account: 'sourceAccount' in options ? options.sourceAccount : relayAccount,
    chain: tempoChain,
    transport,
    pollingInterval: 1,
  })
  const scans = new Map<string, Scan>()
  const fetch = vi.fn(async function (this: unknown, url: string) {
    if (this !== undefined) throw new TypeError('Illegal invocation')
    const hash = url.slice(`${scanUrl}/v1/messages/tx/`.length)
    const scan = scans.get(hash) ?? { status: 404, body: {} }
    if (scan instanceof Error) throw scan
    return {
      ok: scan.status >= 200 && scan.status < 300,
      status: scan.status,
      json: scan.json ?? (async () => scan.body),
    } as Response
  })
  const { withDestination, sourceAccount: _sourceAccount, ...routeOptions } = options
  const route = stargateRoute({
    oft,
    token,
    feeWrapper,
    endpointIds: { [base.id]: dstEid },
    destinationTokens: { [base.id]: baseUsdc },
    scanUrl,
    fetch: fetch as unknown as typeof globalThis.fetch,
    clients: {
      [tempo.id]: client,
      ...(withDestination === false ? {} : { [base.id]: destination.client }),
    },
    ...routeOptions,
  })
  return { route, source, destination, oftState, log, raw, quoted, reads, scans, fetch }
}

/** Quotes, then submits that quote, saving references into `saved`. */
async function sent(f: ReturnType<typeof setup>, input: CrossChainRequest = request()) {
  const quote = await f.route.quote(input)
  const saved: string[] = []
  const result = await f.route.submit({
    quote,
    request: input,
    saveReference: async (reference) => {
      f.log.push('saveReference')
      saved.push(reference)
    },
  })
  return { quote, result, saved }
}

function operation(
  quote: BoundedCrossChainQuote,
  reference: string | undefined,
  input = request(),
): CrossChainOperation<BoundedCrossChainQuote> {
  const { signal: _signal, ...saved } = input
  return {
    id: input.operationId,
    route: 'stargate',
    requirementKey: 'key',
    request: saved,
    quote,
    ...(reference === undefined ? {} : { reference }),
  }
}

const signal = new AbortController().signal

describe('options', () => {
  const valid = {
    oft,
    token,
    feeWrapper,
    endpointIds: { [base.id]: dstEid },
    destinationTokens: { [base.id]: baseUsdc },
    clients: {},
  } satisfies StargateRouteOptions

  test('creates a frozen bounded route named stargate with balance and delivery readers', () => {
    const route = stargateRoute(valid)
    expect(route.name).toBe('stargate')
    expect(route.executionMode).toBe('bounded')
    expect(Object.isFrozen(route)).toBe(true)
    expect(typeof route.balance).toBe('function')
    expect(typeof route.delivered).toBe('function')
    expect(stargateRoute({ ...valid, name: 'stargate-usdce' }).name).toBe('stargate-usdce')
  })

  test.each<[string, Record<string, unknown>, string]>([
    ['a non-object', null as never, 'Stargate route options are invalid'],
    ['an invalid OFT', { oft: '0x01' }, 'Stargate oft must be an EVM address'],
    ['a non-string token', { token: 1 }, 'Stargate token must be an EVM address'],
    ['an invalid fee wrapper', { feeWrapper: 'x' }, 'Stargate feeWrapper must be an EVM address'],
    [
      'an address-like OFT',
      { oft: { toString: () => oft } },
      'Stargate oft must be an EVM address',
    ],
    ['an empty name', { name: ' ' }, 'Stargate route name must be a non-empty string'],
    ['a non-string name', { name: 1 }, 'Stargate route name must be a non-empty string'],
    [
      'the renamed quoteTtlSeconds',
      { quoteTtlSeconds: 20 },
      'quoteTtlSeconds was renamed quoteTtlMs; pass the duration in milliseconds',
    ],
    ...[0, 999, 25_001, 1_000.5, '25000'].map((ttl): [string, Record<string, unknown>, string] => [
      `a quote TTL of ${ttl}`,
      { quoteTtlMs: ttl },
      'Stargate quoteTtlMs must be an integer from 1000 to 25000',
    ]),
    [
      'a non-function balance',
      { balance: 'yes' },
      'Stargate balance must be a boolean or a function',
    ],
    ['a non-function fetch', { fetch: 'fetch' }, 'Stargate fetch must be a function'],
    ['a non-function spendLimit', { spendLimit: 1n }, 'Stargate spendLimit must be a function'],
    ...[
      '',
      '/scan',
      'ftp://scan.test',
      'scan.test',
      1,
      { toString: () => 'https://scan.test' },
    ].map((scanUrl): [string, Record<string, unknown>, string] => [
      `the scan URL ${JSON.stringify(scanUrl)}`,
      { scanUrl },
      'Stargate scanUrl must be an absolute HTTP(S) URL',
    ]),
    ...(
      [
        ['a non-object', null],
        ['chain ID zero', { 0: dstEid }],
        ['a padded chain ID', { '08453': dstEid }],
        ['an unsafe chain ID', { '9007199254740993': dstEid }],
        ['an exponent chain ID', { '1e3': dstEid }],
        ['a zero endpoint', { [base.id]: 0 }],
        ['a fractional endpoint', { [base.id]: 1.5 }],
        ['an endpoint above uint32', { [base.id]: 2 ** 32 }],
      ] as const
    ).map(([name, endpointIds]): [string, Record<string, unknown>, string] => [
      `endpoint IDs with ${name}`,
      { endpointIds },
      'Stargate endpointIds must map chain IDs to valid values',
    ]),
    ...(
      [
        ['a non-object', 'usdc'],
        ['a Map', new Map([[base.id, baseUsdc]])],
        ['an invalid address', { [base.id]: '0x01' }],
        ['a non-string address', { [base.id]: 1 }],
        ['an address-like object', { [base.id]: { toString: () => baseUsdc } }],
      ] as const
    ).map(([name, destinationTokens]): [string, Record<string, unknown>, string] => [
      `destination tokens with ${name}`,
      { destinationTokens },
      'Stargate destinationTokens must map chain IDs to valid values',
    ]),
    [
      'a client on another chain',
      { clients: { [tempo.id]: fakeChain(base).client } },
      `Relay Protocol client for chain ${tempo.id} must be a Viem client on that chain`,
    ],
  ])('rejects %s', (_name, changes, message) => {
    const options = changes === null ? null : { ...valid, ...changes }
    expect(() => stargateRoute(options as never)).toThrow(new InvalidConfigurationError(message))
  })

  test('accepts the largest endpoint ID, a one-second TTL, and null-prototype maps', () => {
    expect(() => stargateRoute({ ...valid, endpointIds: { [base.id]: 2 ** 32 - 1 } })).not.toThrow()
    expect(() => stargateRoute({ ...valid, quoteTtlMs: 1_000 })).not.toThrow()
    const endpointIds = Object.assign(Object.create(null), { [base.id]: dstEid })
    expect(() => stargateRoute({ ...valid, endpointIds })).not.toThrow()
    expect(() => stargateRoute({ ...valid, scanUrl: 'http://127.0.0.1:8080/' })).not.toThrow()
  })

  test('tracks delivery on LayerZero Scan by default', async () => {
    const f = setup({ scanUrl: undefined })
    const { quote, result } = await sent(f)
    await f.route.status(operation(quote, result.reference), { signal })
    expect(f.fetch).toHaveBeenCalledWith(
      `https://scan.layerzero-api.com/v1/messages/tx/${result.reference}`,
      { signal },
    )
  })
})

describe('tempoUsdce', () => {
  test('pins Stargate USDC.e on Tempo to native USDC on Base', () => {
    expect(tempoUsdce).toStrictEqual({
      oft,
      token: '0x20c000000000000000000000b9537d11c60e8b50',
      feeWrapper,
      endpointIds: { 8453: 30184 },
      destinationTokens: { 8453: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
    })
    expect(Object.isFrozen(tempoUsdce)).toBe(true)
    expect(Object.isFrozen(tempoUsdce.endpointIds)).toBe(true)
    expect(Object.isFrozen(tempoUsdce.destinationTokens)).toBe(true)
  })

  test('configures a working route', async () => {
    const f = setup({ ...tempoUsdce })
    await expect(f.route.quote(request())).resolves.toMatchObject({ amountOut: 10_000n })
  })
})

describe('quote', () => {
  test('reads its quotes without the signing account as sender', async () => {
    // An unpublished access key fails an eth_call it sends with KeyNotFound.
    const f = setup()
    await f.route.quote(request())
    expect(f.reads.length).toBeGreaterThan(0)
    for (const read of f.reads) expect(read).not.toHaveProperty('from')
  })

  test('sizes the send to cover the exact output and bounds every debit in the source token', async () => {
    const f = setup()
    const quote = await f.route.quote(request())
    // 1 bps: 10_000 receives 9_999, so the send scales to 10_002, then steps down to 10_001.
    expect(f.quoted).toEqual([10_000n, 10_002n, 10_001n, 10_000n])
    // Gas: 50_000 at a 2.2 gwei-equivalent fee cap, doubled, in six-decimal units.
    expect(quote).toStrictEqual({
      amountIn: 11_001n,
      maxAmountIn: 11_001n,
      amountOut: 10_000n,
      minAmountOut: 10_000n,
      expiresAt: (now + 25) * 1_000,
      reference: 'stargate:operation',
      data: { dstEid, amountLD: 10_001n, nativeFee: 1_000n, validBefore: now + 25 },
      fees: [
        {
          kind: 'provider',
          network: 'eip155:4217',
          asset: token,
          amount: 1_000n,
          includedInAmountIn: true,
        },
        {
          kind: 'gas',
          network: 'eip155:4217',
          asset: token,
          amount: 220n,
          includedInAmountIn: false,
        },
        {
          kind: 'provider',
          network: 'eip155:4217',
          asset: token,
          amount: 1n,
          includedInAmountIn: true,
        },
      ],
    })
    expect(Object.isFrozen(quote)).toBe(true)
  })

  test('declares no pool fee when the pool charges none', async () => {
    const f = setup()
    f.oftState.received = (amountLD) => amountLD
    const quote = await f.route.quote(request())
    expect(quote.fees.map(({ kind, amount }) => [kind, amount])).toStrictEqual([
      ['provider', 1_000n],
      ['gas', 220n],
    ])
  })

  test.each<{ name: string; received: (amountLD: bigint) => bigint }>([
    { name: 'its declared pool fee', received: (amountLD) => amountLD - amountLD / 10_000n },
    { name: 'no pool fee', received: (amountLD) => amountLD },
  ])('passes the same-currency cap with $name at zero slippage', async ({ received }) => {
    const f = setup({ sourceAccount: undefined })
    f.oftState.received = received
    const input = request()
    const funder = crossChainFunder({
      from: input.from,
      to: input.to,
      routes: [f.route],
      operations: memoryStore(),
      balance: () => 0n,
    })
    const failure = await rejection(
      funder.prepare(
        {
          protocol: 'x402',
          method: 'exact',
          intent: 'charge',
          network: input.to.network,
          asset: input.to.asset,
          amount: input.amountOut,
        },
        {
          operationId: 'operation',
          signal,
          policy: { sameCurrencyOnly: true, maxSlippageBps: 0, deadlineMs: 30_000 },
        },
      ),
    )
    // Selected and submitted: only the missing signer stops it.
    expect(failure).not.toBeInstanceOf(NoRouteError)
    expect(failure).toMatchObject({
      cause: { shortMessage: 'Stargate source client must sign as the funding account' },
    })
  })

  test('estimates gas for the five calls together, paying fees in the source token', async () => {
    const f = setup()
    await f.route.quote(request())
    const estimate = f.source.calls.find(({ method }) => method === 'eth_estimateGas')
    const [tx] = (estimate as { params: unknown }).params as [
      { calls: { to: Address }[]; feeToken: Address },
    ]
    expect(tx.calls.map(({ to }) => to.toLowerCase())).toEqual(
      [token, feeWrapper, feeWrapper, token, oft].map((address) => address.toLowerCase()),
    )
    expect(tx.feeToken.toLowerCase()).toBe(token.toLowerCase())
  })

  test('sizes gas as the signing client prepares the send, which may fill more than an estimate', async () => {
    const f = setup()
    // A node filling for an access key returns more gas than it estimates for the owner.
    f.source.state.filledGas = 120_000n
    const { quote, result } = await sent(f)
    // 120,000 gas at a 2.2 gwei-equivalent fee cap, doubled, in six-decimal units; the 50,000 an
    // estimate gives would declare 220, less than the 288 the filled send can charge.
    expect(quote.fees[1]).toMatchObject({ kind: 'gas', amount: 528n })
    expect(result).toStrictEqual({ reference: expect.any(String) })
    // The quote fills the same request the submission signs, but for the random expiring nonce
    // and the `validAfter` that older viem releases set at each prepare.
    const fills = f.source.calls
      .filter(({ method }) => method === 'eth_fillTransaction')
      .map(({ params }) => {
        const [{ nonce: _nonce, validAfter: _validAfter, ...filled }] = params as [
          Record<string, unknown>,
        ]
        return filled
      })
    expect(fills).toHaveLength(2)
    expect(fills[0]).toStrictEqual(fills[1])
    expect(fills[0]).toMatchObject({
      from: owner,
      feeToken: token,
      validBefore: `0x${(now + 25).toString(16)}`,
      calls: { length: 5 },
    })
    expect(f.log).not.toContain('eth_estimateGas')
    const signed = Transaction.deserialize(f.raw[0] as never) as Record<string, unknown>
    expect(signed).toMatchObject({ gas: 120_000n, validBefore: now + 25 })
  })

  test('estimates gas as the owner with a client that only reads', async () => {
    const f = setup({ sourceAccount: undefined })
    f.source.state.filledGas = 120_000n
    const quote = await f.route.quote(request())
    expect(quote.fees[1]).toMatchObject({ kind: 'gas', amount: 220n })
    expect(f.log).not.toContain('eth_fillTransaction')
    const estimate = f.source.calls.find(({ method }) => method === 'eth_estimateGas')
    expect(estimate?.params).toMatchObject([{ from: owner }])
  })

  test.each<[string, (amountLD: bigint) => bigint, readonly bigint[], bigint]>([
    ['no fee', (amountLD) => amountLD, [10_000n], 10_000n],
    // 9_900 scales to 10_102, which steps down twice, the most it may.
    [
      'a flat fee, stepping down at most twice',
      (amountLD) => amountLD - 100n,
      [10_000n, 10_102n, 10_101n, 10_100n],
      10_100n,
    ],
    // 9_995 scales to 10_006, and 10_004 no longer covers the output.
    [
      'a flat fee, stepping down until it stops covering',
      (amountLD) => amountLD - 5n,
      [10_000n, 10_006n, 10_005n, 10_004n],
      10_005n,
    ],
    // 10_000 receives 5_000 and 20_000 still only 8_000, so a second round scales to 25_000.
    [
      'several rounds',
      (amountLD) => (amountLD <= 10_000n ? amountLD / 2n : amountLD - 12_000n),
      [10_000n, 20_000n, 25_000n, 24_999n, 24_998n],
      24_998n,
    ],
  ])('sizes a send with %s', async (_name, received, quotedAmounts, amountLD) => {
    const f = setup()
    f.oftState.received = received
    const quote = await f.route.quote(request())
    expect(f.quoted).toEqual(quotedAmounts)
    expect((quote.data as { amountLD: bigint }).amountLD).toBe(amountLD)
  })

  test.each<[string, (amountLD: bigint) => bigint, number]>([
    ['a receipt that never covers the output', () => 9_000n, 4],
    ['a zero receipt', () => 0n, 1],
  ])('refuses %s', async (_name, received, rounds) => {
    const f = setup()
    f.oftState.received = received
    await expect(f.route.quote(request())).rejects.toStrictEqual(
      error('Stargate quote does not cover the requested output'),
    )
    expect(f.quoted).toHaveLength(rounds)
  })

  test('refuses an amount above what the OFT can bridge now', async () => {
    const f = setup()
    f.oftState.maxAmountLD = 10_001n
    await expect(f.route.quote(request())).rejects.toStrictEqual(
      error('Stargate cannot bridge this amount right now'),
    )
    f.oftState.maxAmountLD = 10_002n
    await expect(f.route.quote(request())).resolves.toMatchObject({ maxAmountIn: 11_001n })
  })

  test.each([
    ['a LayerZero token fee', { lzTokenFee: 1n }],
    ['a zero messaging fee', { nativeFee: 0n }],
  ])('refuses %s', async (_name, fee) => {
    const f = setup()
    Object.assign(f.oftState, fee)
    await expect(f.route.quote(request())).rejects.toStrictEqual(
      error('Stargate messaging fee quote is malformed'),
    )
  })

  test.each([
    ['the request deadline', { deadlineAt: (now + 10) * 1_000 }, {}, now + 10],
    ['a mid-second request deadline', { deadlineAt: (now + 10) * 1_000 + 500 }, {}, now + 10],
    ['its TTL', {}, { quoteTtlMs: 5_000 }, now + 5],
    ['a mid-second TTL', {}, { quoteTtlMs: 5_500 }, now + 5],
  ])('expires with %s when it comes first', async (_name, changes, options, validBefore) => {
    const f = setup(options)
    const quote = await f.route.quote(request(changes))
    expect(quote.expiresAt).toBe(validBefore * 1_000)
    expect((quote.data as { validBefore: number }).validBefore).toBe(validBefore)
  })

  test.each<[string, Partial<CrossChainRequest>, unknown]>([
    [
      'another source token',
      { from: { ...request().from, asset: other } },
      error("Stargate route declined: the source token is not the OFT's token"),
    ],
    [
      'an unconfigured destination chain',
      { to: { ...request().to, chainId: 1, network: 'eip155:1' } },
      error('Stargate route declined: the destination chain is not configured'),
    ],
    [
      'another destination token',
      { to: { ...request().to, asset: other } },
      error('Stargate route declined: Stargate does not deliver the requested token'),
    ],
  ])('declines %s before reading', async (_name, changes, expected) => {
    const f = setup()
    await expect(f.route.quote(request(changes))).rejects.toStrictEqual(expected)
    expect(f.log).toEqual([])
  })

  test('declines a destination with a delivered token but no endpoint', async () => {
    const f = setup({ destinationTokens: { [base.id]: baseUsdc, 1: baseUsdc } })
    await expect(
      f.route.quote(request({ to: { ...request().to, chainId: 1, network: 'eip155:1' } })),
    ).rejects.toStrictEqual(
      error('Stargate route declined: the destination chain is not configured'),
    )
  })

  test('declines a destination with an endpoint but no delivered token', async () => {
    const f = setup({ endpointIds: { [base.id]: dstEid, 1: 30101 } })
    await expect(
      f.route.quote(request({ to: { ...request().to, chainId: 1, network: 'eip155:1' } })),
    ).rejects.toStrictEqual(
      error('Stargate route declined: the destination chain is not configured'),
    )
  })

  test('declines tokens with different decimals before reading', async () => {
    const f = setup()
    await expect(
      f.route.quote(request({ to: { ...request().to, decimals: 18 } })),
    ).rejects.toStrictEqual(
      error('Stargate route declined: the source and destination tokens have different decimals'),
    )
    expect(f.log).toEqual([])
  })

  test('declines a source chain other than Tempo', async () => {
    const baseToken = other
    const route = stargateRoute({
      oft,
      token: baseToken,
      feeWrapper,
      endpointIds: { [tempo.id]: 30410 },
      destinationTokens: { [tempo.id]: token },
      clients: { [base.id]: fakeChain(base).client },
    })
    const reversed = request({
      from: { ...request().to, asset: baseToken },
      to: request().from,
    })
    await expect(route.quote(reversed)).rejects.toStrictEqual(
      error('Stargate route declined: the source chain is not Tempo'),
    )
  })

  test('needs a client for the source chain', async () => {
    const route = stargateRoute({ ...tempoUsdce, clients: {} })
    await expect(route.quote(request())).rejects.toStrictEqual(
      new InvalidConfigurationError(`No Viem client configured for chain ${tempo.id}`),
    )
  })
})

describe('spend limit', () => {
  test.each<{
    name: string
    limits: Record<string, bigint | undefined>
    refused?: [string, bigint, bigint]
  }>([
    { name: 'unrestricted tokens', limits: {} },
    { name: 'limits that cover both approvals and pulls', limits: { token: 22_002n, fee: 2_000n } },
    {
      name: 'a token limit below twice the debit',
      limits: { token: 22_001n },
      refused: ['token', 22_002n, 22_001n],
    },
    {
      name: 'a fee token limit below twice the fee',
      limits: { fee: 1_999n },
      refused: ['fee', 2_000n, 1_999n],
    },
  ])('checks $name before estimating gas', async ({ limits, refused }) => {
    const reads: unknown[] = []
    const f = setup({
      spendLimit(this: unknown, input) {
        reads.push({ ...input, self: this })
        return same(input.token, token) ? limits.token : limits.fee
      },
    })
    const result = await Promise.resolve(f.route.quote(request())).catch((e: unknown) => e)
    if (refused) {
      const [which, required, limit] = refused
      const asset = which === 'token' ? token : feeWrapper
      expect(result).toStrictEqual(
        new FundingLimitError(
          { network: 'eip155:4217', asset, required, limit, setting: 'spendLimit' },
          {
            message: `Stargate send needs ${required} atomic units of the spending limit for ${asset}; ${limit} remains`,
          },
        ),
      )
      expect(f.log).not.toContain('eth_estimateGas')
    } else expect(result).toMatchObject({ maxAmountIn: 11_001n })
    expect(reads[0]).toMatchObject({
      network: 'eip155:4217',
      token,
      owner: request().from.owner,
    })
  })
})

describe('source balance', () => {
  const short = (held: bigint) =>
    new SourceBalanceError(
      { network: 'eip155:4217', asset: token, required: 11_001n, held },
      {
        message: `Stargate send needs 11001 atomic units of ${token}, the messaging fee included; the funding account holds ${held}`,
      },
    )

  test('refuses a send the source client reads as uncovered, before estimating gas', async () => {
    const f = setup({ balance: true })
    f.source.state.balance = 11_000n
    await expect(f.route.quote(request())).rejects.toStrictEqual(short(11_000n))
    expect(f.log).not.toContain('eth_estimateGas')
  })

  test('refuses a send whose gas, paid in the source token, the account cannot also cover', async () => {
    const f = setup({ balance: true })
    // 11_001 for the send and fee, and 220 of declared gas.
    f.source.state.balance = 11_220n
    await expect(f.route.quote(request())).rejects.toStrictEqual(
      new SourceBalanceError(
        { network: 'eip155:4217', asset: token, required: 11_221n, held: 11_220n },
        {
          message: `Stargate send needs 11221 atomic units of ${token}, the messaging fee and gas included; the funding account holds 11220`,
        },
      ),
    )
    f.source.state.balance = 11_221n
    await expect(f.route.quote(request())).resolves.toMatchObject({ maxAmountIn: 11_001n })
  })

  test('calls a balance method with its options as this', async () => {
    const f = setup({
      held: 3n,
      balance(this: { held: bigint }) {
        return this.held
      },
    } as never)
    await expect(f.route.quote(request())).rejects.toStrictEqual(short(3n))
  })

  test.each([false, undefined])('reads no balance with balance %s', async (balance) => {
    const f = setup({ balance })
    await f.route.quote(request())
    const calls = f.source.calls.filter(({ method }) => method === 'eth_call')
    expect(calls).toEqual([])
  })

  test('reads through a balance function', async () => {
    const read = vi.fn(async () => 7n)
    const f = setup({ balance: read })
    await expect(f.route.quote(request())).rejects.toStrictEqual(short(7n))
    expect(read).toHaveBeenCalledWith(request().from)
  })

  test.each([-1n, 1, undefined])('rejects a malformed balance %s', async (held) => {
    const f = setup({ balance: () => held as bigint })
    await expect(f.route.quote(request())).rejects.toStrictEqual(
      error('Stargate source balance must be a non-negative bigint'),
    )
  })

  test('reaches the funder as a refusal it can report', async () => {
    const f = setup({ balance: true })
    const input = request()
    const funder = crossChainFunder({
      from: input.from,
      to: input.to,
      routes: [f.route],
      operations: memoryStore(),
      balance: () => 0n,
    })
    const failure = await rejection(
      funder.prepare(
        {
          protocol: 'x402',
          method: 'exact',
          intent: 'charge',
          network: input.to.network,
          asset: input.to.asset,
          amount: input.amountOut,
        },
        {
          operationId: 'operation',
          signal,
          policy: { sameCurrencyOnly: true, maxSlippageBps: 50, deadlineMs: 30_000 },
        },
      ),
    )
    expect(failure).toBeInstanceOf(NoRouteError)
    expect(cheapestRefusal(failure)).toStrictEqual(short(0n))
  })
})

describe('submit', () => {
  test('saves the signed transaction hash, then broadcasts one expiring Tempo batch', async () => {
    const f = setup()
    const { quote, result, saved } = await sent(f)
    expect(f.raw).toHaveLength(1)
    const hash = keccak256(f.raw[0] as Hex)
    expect(result).toEqual({ reference: hash })
    expect(saved).toEqual([hash])
    expect(f.log.indexOf('saveReference')).toBeLessThan(f.log.indexOf('eth_sendRawTransaction'))
    expect(
      f.source.calls.filter(({ method }) => method === 'eth_getTransactionReceipt').at(-1)?.params,
    ).toEqual([hash])
    const tx = Transaction.deserialize(f.raw[0] as `0x76${string}`) as unknown as {
      calls: { to: Address; data: Hex }[]
      feeToken: Address
      validBefore: number
    }
    expect(tx.feeToken.toLowerCase()).toBe(token.toLowerCase())
    expect(tx.validBefore * 1_000).toBe(quote.expiresAt)
    const approve = (spender: Address, amount: bigint) =>
      encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] })
    expect(
      tx.calls.map(({ to, data }) => ({ to: to.toLowerCase(), data: data.toLowerCase() })),
    ).toEqual(
      [
        { to: token.toLowerCase(), data: approve(feeWrapper, 1_000n) },
        {
          to: feeWrapper.toLowerCase(),
          data: encodeFunctionData({
            abi: [
              {
                type: 'function',
                name: 'wrap',
                stateMutability: 'nonpayable',
                inputs: [
                  { name: 'token', type: 'address' },
                  { name: 'to', type: 'address' },
                  { name: 'amount', type: 'uint256' },
                ],
                outputs: [],
              },
            ],
            functionName: 'wrap',
            args: [token, owner, 1_000n],
          }),
        },
        { to: feeWrapper.toLowerCase(), data: approve(oft, 1_000n) },
        { to: token.toLowerCase(), data: approve(oft, 10_001n) },
        {
          to: oft.toLowerCase(),
          data: encodeFunctionData({
            abi: stargateAbi,
            functionName: 'sendToken',
            args: [
              {
                dstEid,
                to: pad(owner),
                amountLD: 10_001n,
                minAmountLD: 10_000n,
                extraOptions: '0x',
                composeMsg: '0x',
                oftCmd: '0x',
              },
              { nativeFee: 1_000n, lzTokenFee: 0n },
              owner,
            ],
          }),
        },
      ].map(({ to, data }) => ({ to, data: data.toLowerCase() })),
    )
  })

  test('signs when the prepared cost equals the declared gas fee', async () => {
    const f = setup()
    const quote = await f.route.quote(request())
    const exact = {
      ...quote,
      fees: [quote.fees[0], { ...quote.fees[1], amount: 110n }],
    } as BoundedCrossChainQuote
    await expect(
      f.route.submit({ quote: exact, request: request(), saveReference: async () => undefined }),
    ).resolves.toMatchObject({ reference: expect.any(String) })
    const under = {
      ...quote,
      fees: [quote.fees[0], { ...quote.fees[1], amount: 109n }],
    } as BoundedCrossChainQuote
    await expect(
      f.route.submit({ quote: under, request: request(), saveReference: async () => undefined }),
    ).rejects.toStrictEqual(new UnsubmittedError('Stargate gas exceeds the quoted fee'))
  })

  test('sums every gas fee in the source token on the source network into the budget', async () => {
    const f = setup()
    const quote = await f.route.quote(request())
    const gas = quote.fees[1] as BoundedCrossChainQuote['fees'][number]
    const split = {
      ...quote,
      fees: [
        quote.fees[0],
        { ...gas, amount: 75n },
        { ...gas, amount: 75n, asset: token.toUpperCase().replace('0X', '0x') },
        { ...gas, amount: 1_000n, network: 'eip155:1' },
        { ...gas, amount: 1_000n, asset: other },
        { ...gas, amount: 1_000n, kind: 'provider' },
      ],
    } as BoundedCrossChainQuote
    await expect(
      f.route.submit({ quote: split, request: request(), saveReference: async () => undefined }),
    ).resolves.toMatchObject({ reference: expect.any(String) })
    const short = { ...split, fees: split.fees.filter((_fee, index) => index !== 2) }
    await expect(
      f.route.submit({
        quote: short as BoundedCrossChainQuote,
        request: request(),
        saveReference: async () => undefined,
      }),
    ).rejects.toStrictEqual(new UnsubmittedError('Stargate gas exceeds the quoted fee'))
  })

  test('refuses to sign when gas exceeds the quoted fee', async () => {
    const f = setup()
    const quote = await f.route.quote(request())
    f.source.state.gas = 100_001n
    const save = vi.fn(async () => undefined)
    await expect(
      f.route.submit({ quote, request: request(), saveReference: save }),
    ).rejects.toStrictEqual(new UnsubmittedError('Stargate gas exceeds the quoted fee'))
    expect(save).not.toHaveBeenCalled()
    expect(f.raw).toEqual([])
  })

  test('refuses a prepared transaction without a fee cap', async () => {
    const quote = await setup().route.quote(request())
    // A fresh client, which has not prepared a fee-capped transaction for this chain, so viem
    // prepares the legacy one the chain now asks for, and the fee check refuses it.
    const f = setup()
    f.source.state.legacy = true
    await expect(
      f.route.submit({ quote, request: request(), saveReference: async () => undefined }),
    ).rejects.toStrictEqual(new UnsubmittedError('Stargate gas exceeds the quoted fee'))
    expect(f.source.calls.some(({ method }) => method === 'eth_sendRawTransaction')).toBe(false)
  })

  test('refuses to sign an expired quote', async () => {
    const f = setup()
    const quote = await f.route.quote(request())
    vi.setSystemTime((now + 25) * 1_000)
    const save = vi.fn(async () => undefined)
    await expect(
      f.route.submit({ quote, request: request(), saveReference: save }),
    ).rejects.toStrictEqual(new UnsubmittedError('Stargate quote expired before signing'))
    expect(save).not.toHaveBeenCalled()
  })

  test('signs a quote in its last valid second', async () => {
    const f = setup()
    const quote = await f.route.quote(request())
    vi.setSystemTime((now + 24) * 1_000)
    await expect(
      f.route.submit({ quote, request: request(), saveReference: async () => undefined }),
    ).resolves.toMatchObject({ reference: expect.any(String) })
  })

  test.each([
    { when: 'before', signs: false, saves: false },
    { when: 'after preparing', signs: false, saves: false },
    { when: 'while signing', signs: true, saves: false },
    { when: 'while saving the reference', signs: true, saves: true },
  ])('never broadcasts once cancelled $when', async ({ when, signs, saves }) => {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    let signatures = 0
    const f = setup({
      sourceAccount: {
        ...relayAccount,
        signTransaction: async (...args: Parameters<typeof relayAccount.signTransaction>) => {
          signatures++
          const signed = await relayAccount.signTransaction(...args)
          if (when === 'while signing') controller.abort(reason)
          return signed
        },
      },
    })
    const quote = await f.route.quote(request())
    if (when === 'before') controller.abort(reason)
    const save = vi.fn(async () => {
      if (when === 'while saving the reference') controller.abort(reason)
    })
    const work = f.route.submit({
      quote,
      request: request({ signal: controller.signal }),
      saveReference: save,
    })
    // Cancelled while the transaction is prepared.
    if (when === 'after preparing') controller.abort(reason)
    const calls = f.log.length
    await expect(work).rejects.toBe(reason)
    expect(signatures).toBe(signs ? 1 : 0)
    expect(save).toHaveBeenCalledTimes(saves ? 1 : 0)
    expect(f.raw).toEqual([])
    expect(f.log).not.toContain('eth_sendRawTransaction')
    // Cancelled before submission, it prepares nothing.
    if (when === 'before') expect(f.log.length).toBe(calls)
  })

  test('never broadcasts when saving the hash fails', async () => {
    const f = setup()
    const quote = await f.route.quote(request())
    const failure = new Error('store down')
    await expect(
      f.route.submit({
        quote,
        request: request(),
        saveReference: async () => {
          throw failure
        },
      }),
    ).rejects.toBe(failure)
    expect(f.raw).toEqual([])
  })

  test('requires saveReference', async () => {
    const f = setup()
    const quote = await f.route.quote(request())
    await expect(f.route.submit({ quote, request: request() })).rejects.toStrictEqual(
      error('The Stargate route must save its send before broadcasting it'),
    )
  })

  test('requires a source client that signs as the funding account', async () => {
    for (const sourceAccount of [undefined, { ...relayAccount, address: other }]) {
      const f = setup({ sourceAccount: sourceAccount as typeof relayAccount | undefined })
      const quote = await setup().route.quote(request())
      await expect(
        f.route.submit({ quote, request: request(), saveReference: async () => undefined }),
      ).rejects.toStrictEqual(
        new InvalidConfigurationError('Stargate source client must sign as the funding account'),
      )
    }
  })

  test.each<[string, (data: Record<string, unknown>) => unknown]>([
    ['missing data', () => undefined],
    ['another endpoint', (data) => ({ ...data, dstEid: 1 })],
    ['a non-bigint amount', (data) => ({ ...data, amountLD: 10_001 })],
    ['a non-bigint fee', (data) => ({ ...data, nativeFee: 1_000 })],
    ['a zero amount', (data) => ({ ...data, amountLD: 0n, nativeFee: 11_001n })],
    ['a zero fee', (data) => ({ ...data, amountLD: 11_001n, nativeFee: 0n })],
    ['a debit other than the maximum input', (data) => ({ ...data, nativeFee: 999n })],
    ['a validity other than the expiry', (data) => ({ ...data, validBefore: now + 24 })],
    ['a validity that is not a number', (data) => ({ ...data, validBefore: String(now + 25) })],
  ])('refuses quote data with %s', async (_name, change) => {
    const f = setup()
    const quote = await f.route.quote(request())
    const changed = { ...quote, data: change(quote.data as Record<string, unknown>) }
    await expect(
      f.route.submit({
        quote: changed as BoundedCrossChainQuote,
        request: request(),
        saveReference: async () => undefined,
      }),
    ).rejects.toStrictEqual(error('Stargate quote data is malformed'))
    expect(f.raw).toEqual([])
  })

  test('declines a request it cannot fund', async () => {
    const f = setup()
    const quote = await f.route.quote(request())
    await expect(
      f.route.submit({
        quote,
        request: request({ from: { ...request().from, asset: other } }),
        saveReference: async () => undefined,
      }),
    ).rejects.toStrictEqual(
      error("Stargate route declined: the source token is not the OFT's token"),
    )
  })

  test('fails when the broadcast hash is not the saved one', async () => {
    const f = setup()
    f.oftState.sentHash = `0x${'ab'.repeat(32)}`
    await expect(sent(f)).rejects.toStrictEqual(error('Stargate send hash is not the one saved'))
  })

  test('fails when the source transaction reverts', async () => {
    const f = setup()
    f.source.state.receiptStatus = 'reverted'
    await expect(sent(f)).rejects.toStrictEqual(error('Stargate source transaction reverted'))
  })
})

describe('status', () => {
  const delivered = `0x${'d1'.repeat(32)}`
  async function landed(f = setup()) {
    const { quote, result } = await sent(f)
    return { f, quote, hash: result.reference, op: operation(quote, result.reference) }
  }
  const scanned = (status: string, extra: Record<string, unknown> = {}) => ({
    status: 200,
    body: { data: [{ status: { name: status }, ...extra }] },
  })

  test.each<[string, bigint, boolean, string]>([
    ['while a live submitter may still send it', BigInt(now + 25 + 60), false, 'pending'],
    [
      'once its validity has passed: it was never broadcast',
      BigInt(now + 25 + 61),
      false,
      'refunded',
    ],
    ['while the chain head cannot be read', BigInt(now + 1_000), true, 'pending'],
  ])('reports a send with no saved hash %s', async (_name, blockTime, failBlock, expected) => {
    const f = setup()
    const quote = await f.route.quote(request())
    Object.assign(f.oftState, { blockTime, failBlock })
    await expect(f.route.status(operation(quote, undefined), { signal })).resolves.toEqual({
      status: expected,
    })
    expect(f.fetch).not.toHaveBeenCalled()
  })

  test.each(['stargate:1', `0x${'ab'.repeat(32)}0`, `00x${'ab'.repeat(32)}`])(
    'requires action for the malformed reference %s',
    async (reference) => {
      const f = setup()
      const quote = await f.route.quote(request())
      await expect(f.route.status(operation(quote, reference), { signal })).resolves.toEqual({
        status: 'actionRequired',
      })
    },
  )

  test('reports a reverted send as refunded', async () => {
    const { f, op } = await landed()
    f.source.state.receiptStatus = 'reverted'
    await expect(f.route.status(op, { signal })).resolves.toEqual({ status: 'refunded' })
    expect(f.fetch).not.toHaveBeenCalled()
  })

  test.each<[string, bigint, string]>([
    ['within its validity margin', BigInt(now + 25 + 60), 'pending'],
    ['past its validity margin', BigInt(now + 25 + 61), 'refunded'],
  ])('reports a send with no receipt %s', async (_name, blockTime, expected) => {
    const { f, op, hash } = await landed()
    f.source.state.missingReceipts.add(hash)
    f.oftState.blockTime = blockTime
    await expect(f.route.status(op, { signal })).resolves.toEqual({ status: expected })
  })

  test('keeps a send with no receipt pending when the chain head cannot be read', async () => {
    const { f, op, hash } = await landed()
    f.source.state.missingReceipts.add(hash)
    f.oftState.blockTime = BigInt(now + 1_000)
    f.oftState.failBlock = true
    await expect(f.route.status(op, { signal })).resolves.toEqual({ status: 'pending' })
  })

  test('stays pending while the receipt cannot be read, however late', async () => {
    const { f, op } = await landed()
    f.source.state.failReceipts = true
    f.oftState.blockTime = BigInt(now + 1_000)
    await expect(f.route.status(op, { signal })).resolves.toEqual({ status: 'pending' })
  })

  test.each<[string, Scan | undefined, string]>([
    ['not indexed yet', undefined, 'pending'],
    ['rate limited', { status: 429 }, 'pending'],
    ['unavailable', { status: 500 }, 'pending'],
    ['unreachable', new TypeError('fetch failed'), 'pending'],
    [
      'a body that fails to arrive',
      { status: 200, json: () => Promise.reject(new Error('reset')) },
      'pending',
    ],
    ['no messages yet', { status: 200, body: { data: [] } }, 'pending'],
    ['in flight', scanned('INFLIGHT'), 'pending'],
    ['confirming', scanned('CONFIRMING'), 'pending'],
    ['a stored payload', scanned('PAYLOAD_STORED'), 'actionRequired'],
    ['failed', scanned('FAILED'), 'actionRequired'],
    ['blocked', scanned('BLOCKED'), 'actionRequired'],
    ['burned by the application', scanned('APPLICATION_BURNED'), 'actionRequired'],
    ['skipped by the application', scanned('APPLICATION_SKIPPED'), 'actionRequired'],
    ['an unresolvable command', scanned('UNRESOLVABLE_COMMAND'), 'actionRequired'],
    ['a malformed command', scanned('MALFORMED_COMMAND'), 'actionRequired'],
  ])('reports a landed send %s on LayerZero Scan', async (_name, scan, expected) => {
    const { f, op, hash } = await landed()
    if (scan) f.scans.set(hash, scan)
    await expect(f.route.status(op, { signal })).resolves.toEqual({ status: expected })
    expect(f.fetch).toHaveBeenCalledWith(`${scanUrl}/v1/messages/tx/${hash}`, { signal })
  })

  test.each<[string, Scan, string]>([
    ['a client error', { status: 400 }, 'LayerZero Scan request failed with HTTP 400'],
    ['a non-object body', { status: 200, body: 'ok' }, 'LayerZero Scan response is malformed'],
    [
      'no message list',
      { status: 200, body: { data: {} } },
      'LayerZero Scan response is malformed',
    ],
    ['an unknown status', scanned('LOST'), 'LayerZero Scan reported an unknown status'],
    [
      'a non-object message',
      { status: 200, body: { data: ['DELIVERED'] } },
      'LayerZero Scan reported an unknown status',
    ],
    [
      'a null message',
      { status: 200, body: { data: [null] } },
      'LayerZero Scan reported an unknown status',
    ],
    [
      'a null message status',
      { status: 200, body: { data: [{ status: null }] } },
      'LayerZero Scan reported an unknown status',
    ],
    [
      'a message without a status',
      { status: 200, body: { data: [{ status: 'DELIVERED' }] } },
      'LayerZero Scan reported an unknown status',
    ],
    ['a non-string status', scanned(1 as never), 'LayerZero Scan reported an unknown status'],
    ['an inherited status name', scanned('toString'), 'LayerZero Scan reported an unknown status'],
    [
      'a delivery without a destination',
      scanned('DELIVERED'),
      'LayerZero Scan delivery has no destination transaction',
    ],
    [
      'a delivery without a transaction',
      scanned('DELIVERED', { destination: { tx: 'x' } }),
      'LayerZero Scan delivery has no destination transaction',
    ],
    [
      'a delivery with a malformed hash',
      scanned('DELIVERED', { destination: { tx: { txHash: '0x01' } } }),
      'LayerZero Scan delivery has no destination transaction',
    ],
  ])('rejects %s', async (_name, scan, message) => {
    const { f, op, hash } = await landed()
    f.scans.set(hash, scan)
    await expect(f.route.status(op, { signal })).rejects.toStrictEqual(error(message))
  })

  test('completes a delivery once its destination receipt succeeded', async () => {
    const { f, op, hash } = await landed()
    f.scans.set(hash, scanned('DELIVERED', { destination: { tx: { txHash: delivered } } }))
    await expect(f.route.status(op, { signal })).resolves.toEqual({
      status: 'completed',
      destinationTxs: [delivered],
    })
    f.destination.state.receiptStatus = 'reverted'
    await expect(f.route.status(op, { signal })).resolves.toEqual({ status: 'actionRequired' })
  })

  test('completes on LayerZero Scan alone without a destination client', async () => {
    const { f, op, hash } = await landed(setup({ withDestination: false }))
    f.scans.set(hash, scanned('DELIVERED', { destination: { tx: { txHash: delivered } } }))
    await expect(f.route.status(op, { signal })).resolves.toEqual({
      status: 'completed',
      destinationTxs: [delivered],
    })
  })

  test.each(['request', 'body'])('rejects a %s cancelled in flight', async (stage) => {
    const { f, op, hash } = await landed()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const abort = () => {
      controller.abort(reason)
      return Promise.reject(new Error('aborted'))
    }
    if (stage === 'request') f.fetch.mockImplementationOnce(abort as never)
    else f.scans.set(hash, { status: 200, json: abort })
    await expect(f.route.status(op, { signal: controller.signal })).rejects.toBe(reason)
  })

  test('trims a trailing slash from the scan URL', async () => {
    const { f, op, hash } = await landed(setup({ scanUrl: `${scanUrl}/` }))
    await f.route.status(op, { signal })
    expect(f.fetch).toHaveBeenCalledWith(`${scanUrl}/v1/messages/tx/${hash}`, { signal })
  })

  test('reads balances and deliveries through the destination client', async () => {
    const f = setup()
    f.destination.state.balance = 42n
    await expect(f.route.balance?.(request().to)).resolves.toBe(42n)
    f.destination.state.receiptTransfers.set(delivered, [
      { token: baseUsdc, to: owner, value: 10_000n },
    ])
    await expect(
      f.route.delivered?.({ account: request().to, transaction: delivered }),
    ).resolves.toBe(10_000n)
  })
})

describe('through CrossChainFunder', () => {
  test('funds the exact output once, saving the hash before broadcasting', async () => {
    const f = setup()
    const store = memoryStore()
    const order: string[] = []
    const operations = {
      get: store.get.bind(store),
      list: store.list.bind(store),
      claim: store.claim.bind(store),
      release: store.release?.bind(store),
      setReference: async (id: string, reference: string) => {
        order.push('saved')
        await store.setReference(id, reference)
      },
    }
    let delivered = false
    const funder = crossChainFunder({
      from: request().from,
      to: request().to,
      routes: [f.route],
      operations,
      pollIntervalMs: 1,
      balance: () => (delivered ? 10_000n : 0n),
    })
    const fetch = f.fetch.getMockImplementation()
    f.fetch.mockImplementation(async function (this: unknown, url: string, init?: RequestInit) {
      order.push('scan')
      const hash = url.slice(-66)
      f.scans.set(hash, {
        status: 200,
        body: {
          data: [
            {
              status: { name: 'DELIVERED' },
              destination: { tx: { txHash: `0x${'d1'.repeat(32)}` } },
            },
          ],
        },
      })
      delivered = true
      return (fetch as (url: string, init?: RequestInit) => Promise<Response>).call(
        undefined,
        url,
        init,
      )
    } as never)
    const prepared = await funder.prepare(
      {
        protocol: 'x402',
        method: 'exact',
        intent: 'charge',
        network: request().to.network,
        asset: request().to.asset,
        amount: 10_000n,
      },
      {
        operationId: 'operation',
        signal,
        policy: { sameCurrencyOnly: true, maxSlippageBps: 50, deadlineMs: 30_000 },
      },
    )
    const hash = keccak256(f.raw[0] as Hex)
    expect(prepared?.funding).toStrictEqual({
      status: 'acquired',
      route: 'stargate',
      input: { network: 'eip155:4217', asset: token, quotedAmount: 11_001n },
      output: { network: 'eip155:8453', asset: baseUsdc, amount: 10_000n },
      reference: hash,
    })
    expect(order[0]).toBe('saved')
    expect(f.log.indexOf('eth_sendRawTransaction')).toBeGreaterThan(-1)
    await expect(operations.get('operation')).resolves.toMatchObject({ reference: hash })
  })

  test('releases the claim of a send refused before signing, then fails plainly', async () => {
    const f = setup()
    const store = memoryStore()
    const operations = {
      ...store,
      // Gas rises between the quote and the submission it claims for.
      claim: async (operation: CrossChainOperation) => {
        f.source.state.gas = 100_001n
        return store.claim(operation)
      },
    }
    const funder = crossChainFunder({
      from: request().from,
      to: request().to,
      routes: [f.route],
      operations,
      pollIntervalMs: 1,
      balance: () => 0n,
    })
    const failure = await rejection(
      funder.prepare(
        {
          protocol: 'x402',
          method: 'exact',
          intent: 'charge',
          network: request().to.network,
          asset: request().to.asset,
          amount: 10_000n,
        },
        {
          operationId: 'operation',
          signal,
          policy: { sameCurrencyOnly: true, maxSlippageBps: 50, deadlineMs: 30_000 },
        },
      ),
    )
    expect(failure).toStrictEqual(error('Stargate gas exceeds the quoted fee'))
    expect(f.raw).toEqual([])
    await expect(store.get('operation')).resolves.toBeUndefined()
  })
})
