import { getEventListeners } from 'node:events'
import { readFileSync } from 'node:fs'
import {
  type Address,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  hashStruct,
  parseAbi,
  parseTransaction,
  zeroAddress,
} from 'viem'
import { base, baseSepolia, mainnet, optimism, optimismSepolia, tempo } from 'viem/chains'
import { chainConfig as opStackConfig } from 'viem/op-stack'
import { Transaction } from 'viem/tempo'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { baseUsdcAccount, tempoOusdAccount } from '../../test/fixtures/accounts.js'
import {
  depositAddressQuote,
  depository,
  fakeChain,
  fillHash,
  gasPriceOracle,
  ousd,
  relayAccount,
  relayApi,
  relayChainsBody,
  relayFees,
  relayQuote,
  relayRequest,
  requestId,
  tempoChain,
} from '../../test/fixtures/relay.js'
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
import type {
  BoundedCrossChainQuote,
  CrossChainOperation,
  CrossChainRequest,
} from '../interfaces/cross-chain.js'
import { memoryStore } from '../stores/memory.js'
import { viemBalance, viemDelivered } from './evm-delivery.js'
import { clientsOf, estimatingAccount, isOpStack } from './evm-tx.js'
import { depositoriesOf, orderTypes, relayChains } from './relay-order.js'
import { type RelayApiQuote, relayProtocolRoute } from './relay-protocol.js'
import { viemStatus } from './relay-status.js'

const now = 1_800_000_000
const other = '0x00000000000000000000000000000000000000aa' as Address
const error = (message: string) => new FundingError(message)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now * 1_000)
})
afterEach(() => vi.useRealTimers())

/** A Tempo-to-Base route over fake chains and a fake Relay API serving `quote`. */
function setup(
  options: Readonly<{
    request?: CrossChainRequest
    quote?: (request: CrossChainRequest) => unknown
    useDepositAddress?: boolean
    sourceAccount?: typeof relayAccount | undefined
    withDestination?: boolean
    depositories?: Readonly<Record<number, Address>>
    balance?: Parameters<typeof relayProtocolRoute>[0]['balance']
  }> = {},
) {
  const request = options.request ?? relayRequest()
  const source = fakeChain(request.from.chainId === base.id ? base : tempoChain, {
    account: 'sourceAccount' in options ? options.sourceAccount : relayAccount,
  })
  const destination = fakeChain(request.to.chainId === base.id ? base : tempoChain)
  const quote = options.quote?.(request) ?? relayQuote(request)
  const api = relayApi({ quote })
  const route = relayProtocolRoute({
    clients: {
      [request.from.chainId]: source.client,
      ...(options.withDestination === false ? {} : { [request.to.chainId]: destination.client }),
    },
    fetch: api.fetch,
    useDepositAddress: options.useDepositAddress,
    depositories: options.depositories,
    balance: options.balance,
  })
  return { request, source, destination, api, route }
}

/** The quote with one nested field replaced; `undefined` deletes it. */
function edit(quote: RelayApiQuote, path: readonly (string | number)[], value: unknown) {
  const copy = structuredClone(quote) as unknown as Record<string | number, unknown>
  let parent = copy
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>
  const last = path.at(-1) as string | number
  if (value === undefined) delete parent[last]
  else parent[last] = value
  return copy as unknown as RelayApiQuote
}

const order = ['protocol', 'v2', 'orderData'] as const
const approveTx = ['steps', 0, 'items', 0, 'data'] as const
const depositTx = ['steps', 1, 'items', 0, 'data'] as const

describe('clients', () => {
  test.each([
    ['a non-object', null],
    ['a client without a chain', { 8453: {} }],
    ['a client on another chain', { 8453: fakeChain(tempoChain).client }],
    ['a non-object client', { 8453: 'client' }],
  ])('rejects %s', (_name, clients) => {
    expect(() => clientsOf(clients)).toThrow(
      new InvalidConfigurationError(
        typeof clients === 'object' && clients !== null
          ? 'Relay Protocol client for chain 8453 must be a Viem client on that chain'
          : 'Relay Protocol clients are invalid',
      ),
    )
  })

  test('returns a frozen copy keyed by chain ID', () => {
    const { client } = fakeChain(base)
    const input = { [base.id]: client }
    const clients = clientsOf(input)
    expect(clients).toEqual(input)
    expect(clients).not.toBe(input)
    expect(Object.isFrozen(clients)).toBe(true)
  })
})

describe('chain registry', () => {
  const signal = new AbortController().signal

  test('fetches the registry once and finds each chain', async () => {
    const api = relayApi()
    const chains = relayChains(api.fetch, 'https://relay.test')
    await expect(chains(tempo.id, signal)).resolves.toEqual({ name: 'tempo', depository })
    await expect(chains(base.id, signal)).resolves.toEqual({ name: 'base', depository })
    expect(api.requests).toEqual(['https://relay.test/chains'])
  })

  test('rejects an unlisted chain', async () => {
    const chains = relayChains(relayApi().fetch, 'https://relay.test')
    await expect(chains(1, signal)).rejects.toThrow(error('Relay Protocol does not list chain 1'))
  })

  test('retries a failed registry read', async () => {
    const api = relayApi({ httpStatus: { chains: 503 } })
    const chains = relayChains(api.fetch, 'https://relay.test')
    await expect(chains(tempo.id, signal)).rejects.toThrow(
      error('Relay Protocol chain request failed with HTTP 503'),
    )
    api.options.httpStatus = {}
    await expect(chains(tempo.id, signal)).resolves.toEqual({ name: 'tempo', depository })
    expect(api.requests).toHaveLength(2)
  })

  test.each([
    ['a non-object body', 'chains'],
    ['a non-list chains field', { chains: {} }],
  ])('rejects a registry with %s', async (_name, body) => {
    const chains = relayChains(relayApi({ chains: body }).fetch, 'https://relay.test')
    await expect(chains(tempo.id, signal)).rejects.toThrow(
      error('Relay Protocol chain registry is malformed'),
    )
  })

  test('loads the registry under its own signal, never a caller signal', async () => {
    const fetch = vi.fn(relayApi().fetch)
    await relayChains(fetch, 'https://relay.test')(tempo.id, signal)
    const init = fetch.mock.calls[0]?.[1]
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(init?.signal).not.toBe(signal)
  })

  test('keeps the shared registry load alive when one caller aborts', async () => {
    let respond!: () => void
    const api = relayApi()
    const fetch = vi.fn(
      (url: string) =>
        new Promise<Response>((resolve) => {
          respond = () => resolve(api.fetch(url))
        }),
    ) as unknown as typeof globalThis.fetch
    const chains = relayChains(fetch, 'https://relay.test')
    const caller = new AbortController()
    const first = chains(tempo.id, caller.signal)
    const second = chains(base.id, signal)
    caller.abort(new Error('caller cancelled'))
    await expect(first).rejects.toThrow('caller cancelled')
    respond()
    await expect(second).resolves.toEqual({ name: 'base', depository })
    expect(fetch).toHaveBeenCalledOnce()
  })

  test('removes its abort listener once the lookup settles', async () => {
    const caller = new AbortController()
    const chains = relayChains(relayApi().fetch, 'https://relay.test')
    await chains(tempo.id, caller.signal)
    await expect(chains(1, caller.signal)).rejects.toThrow()
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
  })

  test('rejects a lookup whose signal already aborted', async () => {
    const caller = new AbortController()
    caller.abort(new Error('already cancelled'))
    const chains = relayChains(relayApi().fetch, 'https://relay.test')
    await expect(chains(tempo.id, caller.signal)).rejects.toThrow('already cancelled')
  })

  test.each([
    ['a non-object entry', { chains: ['tempo'] }],
    ['an entry without protocol data', { chains: [{ id: tempo.id }] }],
    ['an entry with non-object protocol data', { chains: [{ id: tempo.id, protocol: { v2: 1 } }] }],
    [
      'a non-numeric ID',
      relayChainsBody({
        [tempo.id]: { id: '4217', protocol: { v2: { chainId: 'tempo', depository } } },
      }),
    ],
    [
      'a non-string name',
      relayChainsBody({
        [tempo.id]: { id: tempo.id, protocol: { v2: { chainId: 1, depository } } },
      }),
    ],
    [
      'a non-string depository',
      relayChainsBody({
        [tempo.id]: { id: tempo.id, protocol: { v2: { chainId: 'tempo', depository: 1 } } },
      }),
    ],
    [
      'a depository list',
      relayChainsBody({
        [tempo.id]: {
          id: tempo.id,
          protocol: { v2: { chainId: 'tempo', depository: [depository] } },
        },
      }),
    ],
    [
      'an invalid depository',
      relayChainsBody({
        [tempo.id]: { id: tempo.id, protocol: { v2: { chainId: 'tempo', depository: '0x01' } } },
      }),
    ],
  ])('skips %s', async (_name, body) => {
    const chains = relayChains(relayApi({ chains: body }).fetch, 'https://relay.test')
    await expect(chains(tempo.id, signal)).rejects.toThrow(
      error(`Relay Protocol does not list chain ${tempo.id}`),
    )
  })
})

describe('pinned depositories', () => {
  const signal = new AbortController().signal

  test('validates pins and keys them by numeric chain ID', () => {
    expect(depositoriesOf(undefined)).toEqual(new Map())
    expect(depositoriesOf({ [tempo.id]: depository, [base.id]: other })).toEqual(
      new Map([
        [tempo.id, depository],
        [base.id, other],
      ]),
    )
  })

  test.each([
    ['a non-object', null],
    ['a string', depository],
    ['chain ID zero', { 0: depository }],
    ['a padded chain ID', { '04217': depository }],
    ['a named chain', { tempo: depository }],
    ['an unsafe chain ID', { '9007199254740993': depository }],
    ['an exponent chain ID', { '1e3': depository }],
    ['a non-string address', { [tempo.id]: 1 }],
    ['an address-like object', { [tempo.id]: { toString: () => depository } }],
    ['an invalid address', { [tempo.id]: '0x01' }],
  ])('rejects %s', (_name, depositories) => {
    expect(() => depositoriesOf(depositories)).toThrow(
      new InvalidConfigurationError('Relay Protocol depositories must map chain IDs to addresses'),
    )
  })

  test('accepts a registry entry naming the pinned depository in any letter case', async () => {
    const pins = new Map([[tempo.id, depository.toUpperCase().replace('0X', '0x') as Address]])
    const chains = relayChains(relayApi().fetch, 'https://relay.test', pins)
    await expect(chains(tempo.id, signal)).resolves.toEqual({ name: 'tempo', depository })
    await expect(chains(base.id, signal)).resolves.toEqual({ name: 'base', depository })
  })

  test('refuses a registry entry naming another depository', async () => {
    const chains = relayChains(relayApi().fetch, 'https://relay.test', new Map([[base.id, other]]))
    await expect(chains(tempo.id, signal)).resolves.toEqual({ name: 'tempo', depository })
    await expect(chains(base.id, signal)).rejects.toThrow(
      error(
        `Relay Protocol lists depository ${depository} for chain ${base.id}, not the pinned ${other}`,
      ),
    )
  })

  test('quotes only while the registry agrees with the pin', async () => {
    const pinned = setup({ depositories: { [tempo.id]: depository } })
    await expect(pinned.route.quote(pinned.request)).resolves.toMatchObject({ amountIn: 36_014n })
    const moved = setup({ depositories: { [tempo.id]: other } })
    await expect(moved.route.quote(moved.request)).rejects.toThrow(
      error(
        `Relay Protocol lists depository ${depository} for chain ${tempo.id}, not the pinned ${other}`,
      ),
    )
    expect(moved.source.sent).toEqual([])
  })

  test('refuses an order paying a depository other than the pinned one', async () => {
    const { route, request } = setup({
      depositories: { [tempo.id]: depository },
      quote: (request) =>
        edit(relayQuote(request), ['protocol', 'v2', 'paymentDetails', 'depository'], other),
    })
    await expect(route.quote(request)).rejects.toThrow(
      error('Relay Protocol order pays an unexpected depository'),
    )
  })

  test('holds pins with custom guarantees and submit, before either runs', async () => {
    const request = relayRequest()
    const guarantees = vi.fn(() => ({
      maxAmountIn: 36_014n,
      fees: [],
      expiresAt: (now + 25) * 1_000,
    }))
    const route = relayProtocolRoute({
      fetch: relayApi({ quote: relayQuote(request) }).fetch,
      depositories: { [tempo.id]: other },
      guarantees,
      submit: () => ({ reference: 'x' }),
    })
    await expect(route.quote(request)).rejects.toThrow(
      error(
        `Relay Protocol lists depository ${depository} for chain ${tempo.id}, not the pinned ${other}`,
      ),
    )
    expect(guarantees).not.toHaveBeenCalled()
  })

  test('looks up only pinned chains, and none for deposit addresses', async () => {
    // Chain 1 is not in the registry: looking it up would fail.
    const request = relayRequest({
      to: { ...baseUsdcAccount(relayAccount.address), chainId: mainnet.id, network: 'eip155:1' },
    })
    const api = relayApi({ quote: relayQuote(request) })
    const limits = () => ({ maxAmountIn: 36_014n, fees: [], expiresAt: (now + 25) * 1_000 })
    const route = relayProtocolRoute({
      fetch: api.fetch,
      depositories: { [tempo.id]: depository },
      guarantees: limits,
      submit: () => ({ reference: 'x' }),
    })
    await expect(route.quote(request)).resolves.toMatchObject({ maxAmountIn: 36_014n })
    const deposit = relayApi({ quote: depositAddressQuote(relayRequest(), other) })
    const unregistered = relayProtocolRoute({
      fetch: deposit.fetch,
      useDepositAddress: true,
      depositories: { [tempo.id]: other },
      guarantees: limits,
      submit: () => ({ reference: 'x' }),
    })
    await expect(unregistered.quote(relayRequest())).resolves.toMatchObject({ amountIn: 36_014n })
    expect(deposit.requests.some((url) => url.endsWith('/chains'))).toBe(false)
  })

  test.each([
    ['a Map', new Map([[4217, depository]])],
    ['a class instance', new (class Pins {})()],
  ])('rejects pins given as %s', (_name, depositories) => {
    expect(() => depositoriesOf(depositories)).toThrow(
      new InvalidConfigurationError('Relay Protocol depositories must map chain IDs to addresses'),
    )
  })

  test('accepts pins on a null-prototype object', () => {
    const pins = Object.assign(Object.create(null), { [tempo.id]: depository })
    expect(depositoriesOf(pins)).toEqual(new Map([[tempo.id, depository]]))
  })

  test('rejects invalid pins when the route is created', () => {
    expect(() =>
      relayProtocolRoute({ clients: {}, depositories: { [tempo.id]: '0x01' as Address } }),
    ).toThrow(
      new InvalidConfigurationError('Relay Protocol depositories must map chain IDs to addresses'),
    )
  })
})

describe('source balance', () => {
  const short = (held: bigint) =>
    new SourceBalanceError(
      { network: 'eip155:4217', asset: ousd, required: 36_014n, held },
      {
        message: `Relay Protocol deposit needs 36014 atomic units of ${ousd}; the funding account holds ${held}`,
      },
    )

  test('refuses a deposit the source client reads as uncovered, before estimating gas', async () => {
    const { route, request, source } = setup({
      balance: true,
      quote: (request) => relayQuote(request, 36_014n, { gas: [undefined, undefined] }),
    })
    source.state.balance = 36_013n
    const refusal = await Promise.resolve(route.quote(request)).catch((failure: unknown) => failure)
    expect(refusal).toStrictEqual(short(36_013n))
    expect(refusal).toMatchObject({ required: 36_014n, held: 36_013n, network: 'eip155:4217' })
    const methods = source.calls.map(({ method }) => method)
    expect(methods).toContain('eth_call')
    expect(methods).not.toContain('eth_estimateGas')
  })

  test('refuses a deposit whose Tempo gas the source token cannot also cover', async () => {
    const { route, request, source } = setup({ balance: true })
    // The chain charges fees in the source token: 36_014 of input and 4_850 of declared gas.
    source.state.balance = 40_863n
    await expect(route.quote(request)).rejects.toStrictEqual(
      new SourceBalanceError(
        { network: 'eip155:4217', asset: ousd, required: 40_864n, held: 40_863n },
        {
          message: `Relay Protocol deposit needs 40864 atomic units of ${ousd}, gas included; the funding account holds 40863`,
        },
      ),
    )
    source.state.balance = 40_864n
    await expect(route.quote(request)).resolves.toMatchObject({ maxAmountIn: 36_014n })
  })

  test('counts only gas charged in the source asset, outside the input', async () => {
    const request = relayRequest()
    const fee = (changes: Record<string, unknown>) => ({
      kind: 'gas' as const,
      network: request.from.network,
      asset: request.from.asset.toUpperCase().replace('0X', '0x'),
      amount: 10n,
      includedInAmountIn: false,
      ...changes,
    })
    const route = relayProtocolRoute({
      fetch: relayApi({ quote: relayQuote(request) }).fetch,
      balance: () => 36_024n,
      guarantees: () => ({
        maxAmountIn: 36_014n,
        fees: [
          fee({}),
          fee({ includedInAmountIn: true }),
          fee({ asset: other }),
          fee({ network: 'eip155:1' }),
        ],
        expiresAt: (now + 25) * 1_000,
      }),
      submit: () => ({ reference: 'x' }),
    })
    await expect(route.quote(request)).resolves.toMatchObject({ maxAmountIn: 36_014n })
  })

  test('never adds native gas to the source token balance', async () => {
    const request = relayRequest({
      from: { ...baseUsdcAccount(relayAccount.address), chainId: mainnet.id, network: 'eip155:1' },
      to: tempoOusdAccount(relayAccount.address),
    })
    const source = fakeChain(mainnet, { account: relayAccount })
    source.state.balance = 36_014n
    const registry = relayChainsBody()
    registry.chains.push({ id: 1, protocol: { v2: { chainId: 'ethereum', depository } } })
    const route = relayProtocolRoute({
      clients: { [mainnet.id]: source.client },
      fetch: relayApi({ quote: relayQuote(request), chains: registry }).fetch,
      balance: true,
    })
    await expect(route.quote(request)).resolves.toMatchObject({ maxAmountIn: 36_014n })
  })

  test('calls a balance method with its options as this', async () => {
    const request = relayRequest()
    const options = {
      held: 0n,
      fetch: relayApi({ quote: relayQuote(request) }).fetch,
      balance(this: { held: bigint }) {
        return this.held
      },
      guarantees: () => ({ maxAmountIn: 36_014n, fees: [], expiresAt: (now + 25) * 1_000 }),
      submit: () => ({ reference: 'x' }),
    }
    await expect(relayProtocolRoute(options).quote(request)).rejects.toStrictEqual(short(0n))
  })

  test.each([false, undefined])('reads no balance with balance %s', async (balance) => {
    const { route, request, source } = setup({ balance })
    await expect(route.quote(request)).resolves.toMatchObject({ amountIn: 36_014n })
    expect(source.calls.map(({ method }) => method)).not.toContain('eth_call')
  })

  test('reads through a balance function with the source account', async () => {
    const read = vi.fn(() => 1n)
    const { route, request } = setup({ balance: read })
    await expect(route.quote(request)).rejects.toStrictEqual(short(1n))
    expect(read).toHaveBeenCalledWith(request.from)
  })

  test('reads through a balance function without clients', async () => {
    const request = relayRequest()
    const route = relayProtocolRoute({
      fetch: relayApi({ quote: relayQuote(request) }).fetch,
      balance: async () => 0n,
      guarantees: () => ({ maxAmountIn: 36_014n, fees: [], expiresAt: (now + 25) * 1_000 }),
      submit: () => ({ reference: 'x' }),
    })
    await expect(route.quote(request)).rejects.toStrictEqual(short(0n))
  })

  test.each([-1n, 1, undefined])('rejects a malformed balance %s', async (held) => {
    const { route, request } = setup({ balance: () => held as bigint })
    await expect(route.quote(request)).rejects.toStrictEqual(
      error('Relay Protocol source balance must be a non-negative bigint'),
    )
  })

  test.each<[string, Parameters<typeof relayProtocolRoute>[0], string]>([
    [
      'a balance that is neither a boolean nor a function',
      { clients: {}, balance: 'yes' as never },
      'Relay Protocol balance must be a boolean or a function',
    ],
    [
      'balance: true without clients',
      { balance: true, guarantees: () => ({}) as never, submit: () => ({ reference: 'x' }) },
      'Relay Protocol balance: true needs Viem clients',
    ],
  ])('rejects %s', (_name, options, message) => {
    expect(() => relayProtocolRoute(options)).toThrow(new InvalidConfigurationError(message))
  })

  test('reaches the funder as a refusal it can report', async () => {
    const { route, request, source } = setup({ balance: true })
    source.state.balance = 10n
    const funder = crossChainFunder({
      from: request.from,
      to: request.to,
      routes: [route],
      operations: memoryStore(),
      balance: () => 0n,
    })
    const failure = await Promise.resolve(
      funder.prepare(
        {
          protocol: 'x402',
          method: 'exact',
          intent: 'charge',
          network: request.to.network,
          asset: request.to.asset,
          amount: request.amountOut,
        },
        {
          operationId: request.operationId,
          signal: new AbortController().signal,
          policy: {
            sameCurrencyOnly: true,
            maxSlippageBps: request.maxSlippageBps,
            deadlineMs: 30_000,
          },
        },
      ),
    ).catch((rejection: unknown) => rejection)
    expect(failure).toBeInstanceOf(NoRouteError)
    expect(cheapestRefusal(failure)).toStrictEqual(short(10n))
  })
})

describe('spend limit', () => {
  const custom = (
    quote: RelayApiQuote,
    spendLimit: Parameters<typeof relayProtocolRoute>[0]['spendLimit'],
  ) =>
    relayProtocolRoute({
      fetch: relayApi({ quote }).fetch,
      spendLimit,
      guarantees: () => ({ maxAmountIn: 36_014n, fees: [], expiresAt: (now + 25) * 1_000 }),
      submit: () => ({ reference: 'x' }),
    })
  const limited = (required: bigint, limit: bigint) =>
    new FundingLimitError(
      { network: 'eip155:4217', asset: ousd, required, limit, setting: 'spendLimit' },
      {
        message: `Relay Protocol deposit needs ${required} atomic units of the spending limit for ${ousd}; ${limit} remains`,
      },
    )

  test.each<[string, (request: CrossChainRequest) => RelayApiQuote, bigint]>([
    ['an approval and a deposit', (request) => relayQuote(request), 72_028n],
    ['a deposit-address transfer', (request) => depositAddressQuote(request, other), 36_014n],
    [
      'steps without transactions',
      (request) =>
        edit(
          edit(relayQuote(request), ['steps', 0, 'items'], undefined),
          ['steps', 1, 'items'],
          undefined,
        ),
      36_014n,
    ],
    [
      'an approval without transaction data and a deposit',
      (request) => edit(relayQuote(request), ['steps', 0, 'items', 0, 'data'], undefined),
      36_014n,
    ],
  ])('counts every transaction of %s against the limit', async (_name, build, required) => {
    const request = relayRequest()
    const quote = build(request)
    const read = vi.fn(async () => required - 1n)
    await expect(custom(quote, read).quote(request)).rejects.toStrictEqual(
      limited(required, required - 1n),
    )
    expect(read).toHaveBeenCalledWith({
      network: request.from.network,
      token: request.from.asset,
      owner: request.from.owner,
    })
    await expect(custom(quote, () => required).quote(request)).resolves.toMatchObject({
      maxAmountIn: 36_014n,
    })
    await expect(custom(quote, () => undefined).quote(request)).resolves.toMatchObject({
      maxAmountIn: 36_014n,
    })
  })

  test('calls the reader with its options as this', async () => {
    const request = relayRequest()
    const options = {
      remaining: 0n,
      fetch: relayApi({ quote: relayQuote(request) }).fetch,
      spendLimit(this: { remaining: bigint }) {
        return this.remaining
      },
      guarantees: () => ({ maxAmountIn: 36_014n, fees: [], expiresAt: (now + 25) * 1_000 }),
      submit: () => ({ reference: 'x' }),
    }
    await expect(relayProtocolRoute(options).quote(request)).rejects.toStrictEqual(
      limited(72_028n, 0n),
    )
  })

  test('rejects a reader that is not a function', () => {
    expect(() => relayProtocolRoute({ clients: {}, spendLimit: 1n as never })).toThrow(
      new InvalidConfigurationError('Relay Protocol spendLimit must be a function'),
    )
  })
})

describe('guarantees', () => {
  test('bounds a Tempo quote by its exact input and twice the quoted gas in the fee token', async () => {
    const { route, request, source } = setup()
    const quote = await route.quote(request)
    // (689850 + 412383) gas at 2.2 gwei-equivalent, doubled, in six-decimal fee-token units.
    expect(quote).toMatchObject({
      amountIn: 36_014n,
      maxAmountIn: 36_014n,
      expiresAt: (now + 25) * 1_000,
      fees: [
        {
          kind: 'gas',
          network: request.from.network,
          asset: ousd,
          amount: 4_850n,
          includedInAmountIn: false,
        },
      ],
    })
    expect(source.calls.map(({ method }) => method)).not.toContain('eth_estimateGas')
  })

  test('expires with the request deadline when it comes first', async () => {
    const { route, request } = setup({ request: relayRequest({ deadlineAt: (now + 10) * 1_000 }) })
    await expect(route.quote(request)).resolves.toMatchObject({ expiresAt: (now + 10) * 1_000 })
  })

  test.each([
    ['no gas', [undefined, '0']],
    ['malformed gas', ['a1', '1a']],
    ['gas for only one call', ['689850', undefined]],
  ] as const)('estimates a Tempo quote with %s as one transaction', async (_name, gas) => {
    const { route, request, source } = setup({
      quote: (request) => relayQuote(request, 36_014n, { gas }),
    })
    source.state.gas = 100_000n
    await expect(route.quote(request)).resolves.toMatchObject({ fees: [{ amount: 440n }] })
    const estimates = source.calls.filter(({ method }) => method === 'eth_estimateGas')
    expect(estimates).toHaveLength(1)
    expect(estimates[0]?.params).toMatchObject([
      {
        from: relayAccount.address,
        feeToken: ousd,
        calls: [{ to: request.from.asset }, { to: depository }],
      },
    ])
  })

  test('sizes a Tempo quote without gas as the signing client prepares it', async () => {
    const { route, request, source } = setup({
      quote: (request) => relayQuote(request, 36_014n, { gas: [undefined, undefined] }),
    })
    // A node filling for an access key returns more gas than it estimates for the owner.
    source.state.filledGas = 120_000n
    const quote = (await route.quote(request)) as BoundedCrossChainQuote
    // 120,000 gas at 2.2 gwei-equivalent, doubled: an estimate's 50,000 would declare 220, less
    // than the 288 the filled transaction can charge.
    expect(quote.fees).toMatchObject([{ amount: 528n }])
    await expect(route.submit({ quote, request })).resolves.toEqual({ reference: requestId })
    const fills = source.calls.filter(({ method }) => method === 'eth_fillTransaction')
    expect(fills).toHaveLength(2)
    expect(fills[0]?.params).toMatchObject([
      {
        from: relayAccount.address,
        feeToken: ousd,
        validBefore: `0x${(now + 25).toString(16)}`,
        calls: [{ to: request.from.asset }, { to: depository }],
      },
    ])
    expect(source.calls.map(({ method }) => method)).not.toContain('eth_estimateGas')
    expect(Transaction.deserialize(source.sent[0] as never)).toMatchObject({ gas: 120_000n })
  })

  test('estimates a Tempo quote without gas as the owner with a client that only reads', async () => {
    const { route, request, source } = setup({
      sourceAccount: undefined,
      quote: (request) => relayQuote(request, 36_014n, { gas: [undefined, undefined] }),
    })
    source.state.filledGas = 120_000n
    await expect(route.quote(request)).resolves.toMatchObject({ fees: [{ amount: 220n }] })
    const methods = source.calls.map(({ method }) => method)
    expect(methods).not.toContain('eth_fillTransaction')
    expect(source.calls.find(({ method }) => method === 'eth_estimateGas')?.params).toMatchObject([
      { from: relayAccount.address },
    ])
  })

  test('estimates as the signing account when it signs for the owner, else as the owner', () => {
    const signing = fakeChain(base, { account: relayAccount })
    const other = '0x00000000000000000000000000000000000000b2' as Address
    // The account's own estimate covers what its transactions carry, such as an unpublished
    // access key's authorization on its first transaction.
    expect(estimatingAccount(signing.client, relayAccount.address)).toBe(signing.client.account)
    expect(estimatingAccount(signing.client, other)).toBe(other)
    expect(estimatingAccount(fakeChain(base).client, relayAccount.address)).toBe(
      relayAccount.address,
    )
  })

  test('estimates the first call on other chains and bounds a dependent one', async () => {
    const request = relayRequest({
      from: baseUsdcAccount(relayAccount.address),
      to: tempoOusdAccount(relayAccount.address),
    })
    const { route, source } = setup({
      request,
      quote: (request) => relayQuote(request, 36_014n, { gas: [undefined, undefined] }),
    })
    source.state.gas = 100_000n
    // (100,000 estimated + 500,000 bound) gas at 2.2 gwei, doubled.
    await expect(route.quote(request)).resolves.toMatchObject({
      fees: [{ amount: 2_640_000_000_000_000n }],
    })
    const estimates = source.calls.filter(({ method }) => method === 'eth_estimateGas')
    expect(estimates.map(({ params }) => params)).toMatchObject([
      [{ from: relayAccount.address, to: request.from.asset }],
    ])
  })

  test("charges Tempo fees in the chain's fee token", async () => {
    const request = relayRequest()
    const pathUsd = '0x20c0000000000000000000000000000000000000' as Address
    const source = fakeChain(tempo.extend({ feeToken: pathUsd }), { account: relayAccount })
    const route = relayProtocolRoute({
      clients: { [tempo.id]: source.client },
      fetch: relayApi({ quote: relayQuote(request) }).fetch,
    })
    const quote = (await route.quote(request)) as BoundedCrossChainQuote
    expect(quote.fees).toMatchObject([{ asset: pathUsd, amount: 4_850n }])
    await route.submit({ quote, request })
    expect(Transaction.deserialize(source.sent[0] as never)).toMatchObject({ feeToken: pathUsd })
  })

  test('charges Tempo fees in the source token when the chain has no fee-token address', async () => {
    const request = relayRequest()
    const source = fakeChain(tempo.extend({ feeToken: 1n }), { account: relayAccount })
    const route = relayProtocolRoute({
      clients: { [tempo.id]: source.client },
      fetch: relayApi({ quote: relayQuote(request) }).fetch,
    })
    await expect(route.quote(request)).resolves.toMatchObject({
      fees: [{ asset: request.from.asset, amount: 4_850n }],
    })
  })

  test('charges native gas on chains without custom serializers', async () => {
    const request = relayRequest({
      from: { ...baseUsdcAccount(relayAccount.address), chainId: mainnet.id, network: 'eip155:1' },
      to: tempoOusdAccount(relayAccount.address),
    })
    const source = fakeChain(mainnet, { account: relayAccount })
    const registry = relayChainsBody()
    registry.chains.push({ id: 1, protocol: { v2: { chainId: 'ethereum', depository } } })
    const route = relayProtocolRoute({
      clients: { [mainnet.id]: source.client },
      fetch: relayApi({ quote: relayQuote(request), chains: registry }).fetch,
    })
    await expect(route.quote(request)).resolves.toMatchObject({
      fees: [{ asset: zeroAddress, amount: 4_849_825_200_000_000n }],
    })
  })

  test.each([
    ['Base', base, true],
    ['OP Mainnet', optimism, true],
    ['Base Sepolia', baseSepolia, true],
    ['OP Sepolia', optimismSepolia, true],
    ['Base without its OP-stack config', { ...mainnet, id: base.id }, true],
    ['another chain on the OP-stack config', { ...mainnet, ...opStackConfig, id: 7_777_777 }, true],
    ['Ethereum', mainnet, false],
    ['Tempo', tempoChain, false],
  ] as const)('treats %s as OP-stack: %s', (_name, chain, expected) => {
    expect(isOpStack(fakeChain(chain as never).client)).toBe(expected)
  })

  test('adds the L1 data fee of every call on OP-stack chains', async () => {
    const request = relayRequest({
      from: baseUsdcAccount(relayAccount.address),
      to: tempoOusdAccount(relayAccount.address),
    })
    const { route, source } = setup({ request })
    source.state.l1Fee = 1_000_000_000_000n
    // (689,850 + 412,383) gas at 2.2 gwei plus two L1 data fees, doubled.
    await expect(route.quote(request)).resolves.toMatchObject({
      fees: [{ asset: zeroAddress, amount: 4_849_825_200_000_000n + 4_000_000_000_000n }],
    })
    const oracle = source.calls.filter(
      ({ method, params }) =>
        method === 'eth_call' &&
        String((params as [{ to: string }])[0].to).toLowerCase() === gasPriceOracle,
    )
    expect(oracle).toHaveLength(2)
  })

  test('reads no L1 data fee on other chains', async () => {
    const request = relayRequest({
      from: { ...baseUsdcAccount(relayAccount.address), chainId: mainnet.id, network: 'eip155:1' },
      to: tempoOusdAccount(relayAccount.address),
    })
    const source = fakeChain(mainnet, { account: relayAccount })
    source.state.l1Fee = 1_000_000_000_000n
    const registry = relayChainsBody()
    registry.chains.push({ id: 1, protocol: { v2: { chainId: 'ethereum', depository } } })
    const route = relayProtocolRoute({
      clients: { [mainnet.id]: source.client },
      fetch: relayApi({ quote: relayQuote(request), chains: registry }).fetch,
    })
    await expect(route.quote(request)).resolves.toMatchObject({
      fees: [{ amount: 4_849_825_200_000_000n }],
    })
    expect(source.calls.map(({ method }) => method)).not.toContain('eth_call')
  })

  test('expires no later than the verified order', async () => {
    const request = relayRequest({
      from: baseUsdcAccount(relayAccount.address),
      to: tempoOusdAccount(relayAccount.address),
    })
    const { route } = setup({
      request,
      quote: (request) => relayQuote(request, 36_014n, { orderDeadline: now + 50 }),
    })
    await expect(route.quote(request)).resolves.toMatchObject({ expiresAt: (now + 50) * 1_000 })
  })

  test('charges native gas, in wei, on other chains', async () => {
    const request = relayRequest({
      from: { ...baseUsdcAccount(relayAccount.address) },
      to: tempoOusdAccount(relayAccount.address),
    })
    const { route } = setup({ request })
    // One-at-a-time calls must not expire between an approval and its deposit.
    await expect(route.quote(request)).resolves.toMatchObject({
      expiresAt: request.deadlineAt,
      fees: [{ asset: zeroAddress, network: 'eip155:8453', amount: 4_849_825_200_000_000n }],
    })
  })

  test.each([['no source client', undefined, 'No Viem client configured for chain 4217']])(
    'rejects %s',
    async (_name, _client, message) => {
      const request = relayRequest()
      const route = relayProtocolRoute({
        clients: {},
        fetch: relayApi({ quote: relayQuote(request) }).fetch,
      })
      await expect(route.quote(request)).rejects.toThrow(new InvalidConfigurationError(message))
    },
  )

  test('needs only a reading source client', async () => {
    const { route, request } = setup({ sourceAccount: undefined })
    await expect(route.quote(request)).resolves.toMatchObject({ maxAmountIn: 36_014n })
  })
})

describe('step verification', () => {
  const approval = (amount: bigint, spender: Address = depository) =>
    encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] })
  const notSourceTx = 'Relay Protocol step is not a source transaction from the funding account'
  const steps = 'Relay Protocol steps must be at most one approval followed by one deposit'
  const outputMismatch = 'Relay Protocol order output does not pay the destination account'
  const inputMismatch = 'Relay Protocol order input does not match the quote'
  const refundMismatch = 'Relay Protocol order refunds an unexpected account'
  const refundTerms = 'Relay Protocol order refund has an invalid minimum or deadline'
  type OrderQuote = { protocol: { v2: { orderData: { output: { deadline: number } } } } }

  test.each<[string, (quote: RelayApiQuote) => RelayApiQuote, string]>([
    [
      'a quote without protocol data',
      (q) => edit(q, ['protocol'], undefined),
      'Relay Protocol quote has no order',
    ],
    [
      'a quote without an order',
      (q) => edit(q, ['protocol', 'v2'], 'order'),
      'Relay Protocol quote has no order',
    ],
    ['malformed order data', (q) => edit(q, order, 'order'), 'Relay Protocol order is malformed'],
    [
      'an unparsable input amount',
      (q) => edit(q, [...order, 'inputs', 0, 'payment', 'amount'], 'x'),
      'Relay Protocol order is malformed',
    ],
    [
      'a second input',
      (q) =>
        edit(
          q,
          [...order, 'inputs', 1],
          (q.protocol as never as { v2: { orderData: { inputs: unknown[] } } }).v2.orderData
            .inputs[0],
        ),
      'Relay Protocol order has unexpected inputs, outputs, calls, or fees',
    ],
    [
      'a second output',
      (q) => edit(q, [...order, 'output', 'payments', 1], {}),
      'Relay Protocol order has unexpected inputs, outputs, calls, or fees',
    ],
    [
      'a destination call',
      (q) => edit(q, [...order, 'output', 'calls'], ['0x']),
      'Relay Protocol order has unexpected inputs, outputs, calls, or fees',
    ],
    [
      'an order fee',
      (q) => edit(q, [...order, 'fees'], [{}]),
      'Relay Protocol order has unexpected inputs, outputs, calls, or fees',
    ],
    ['no input', (q) => edit(q, [...order, 'inputs'], []), inputMismatch],
    [
      'another input chain',
      (q) => edit(q, [...order, 'inputs', 0, 'payment', 'chainId'], 'base'),
      inputMismatch,
    ],
    [
      'another input currency',
      (q) => edit(q, [...order, 'inputs', 0, 'payment', 'currency'], other),
      inputMismatch,
    ],
    [
      'another input amount',
      (q) => edit(q, [...order, 'inputs', 0, 'payment', 'amount'], '36015'),
      inputMismatch,
    ],
    [
      'another output chain',
      (q) => edit(q, [...order, 'output', 'chainId'], 'tempo'),
      outputMismatch,
    ],
    ['no output', (q) => edit(q, [...order, 'output', 'payments'], []), outputMismatch],
    [
      'another recipient',
      (q) => edit(q, [...order, 'output', 'payments', 0, 'recipient'], other),
      outputMismatch,
    ],
    [
      'another output currency',
      (q) => edit(q, [...order, 'output', 'payments', 0, 'currency'], other),
      outputMismatch,
    ],
    [
      'a short minimum output',
      (q) => edit(q, [...order, 'output', 'payments', 0, 'minimumAmount'], '9999'),
      outputMismatch,
    ],
    ['an expired order', (q) => edit(q, [...order, 'output', 'deadline'], now), outputMismatch],
    [
      'a non-integer order deadline',
      (q) => edit(q, [...order, 'output', 'deadline'], String(now + 600)),
      outputMismatch,
    ],
    [
      'no refund on the source chain',
      (q) => edit(q, [...order, 'inputs', 0, 'refunds', 0, 'chainId'], 'ethereum'),
      'Relay Protocol order has no refund to the sender on the source chain',
    ],
    [
      'a destination-shaped refund on another chain',
      (q) => edit(q, [...order, 'inputs', 0, 'refunds', 1, 'chainId'], 'ethereum'),
      refundMismatch,
    ],
    [
      'a source refund to another account',
      (q) => edit(q, [...order, 'inputs', 0, 'refunds', 0, 'recipient'], other),
      refundMismatch,
    ],
    [
      'a source refund in another currency',
      (q) => edit(q, [...order, 'inputs', 0, 'refunds', 0, 'currency'], other),
      refundMismatch,
    ],
    [
      'a destination refund to another account',
      (q) => edit(q, [...order, 'inputs', 0, 'refunds', 1, 'recipient'], other),
      refundMismatch,
    ],
    [
      'a destination refund in another currency',
      (q) => edit(q, [...order, 'inputs', 0, 'refunds', 1, 'currency'], other),
      refundMismatch,
    ],
    [
      'an order ID for another order',
      (q) => edit(q, ['protocol', 'v2', 'orderId'], `0x${'00'.repeat(32)}`),
      'Relay Protocol order ID does not match its order',
    ],
    [
      'no payment details',
      (q) => edit(q, ['protocol', 'v2', 'paymentDetails'], undefined),
      'Relay Protocol order pays an unexpected depository',
    ],
    [
      'another depository',
      (q) => edit(q, ['protocol', 'v2', 'paymentDetails', 'depository'], other),
      'Relay Protocol order pays an unexpected depository',
    ],
    ['a non-transaction step', (q) => edit(q, ['steps', 0, 'kind'], 'signature'), notSourceTx],
    ['an item without a transaction', (q) => edit(q, approveTx, undefined), notSourceTx],
    [
      'a transaction on another chain',
      (q) => edit(q, [...approveTx, 'chainId'], base.id),
      notSourceTx,
    ],
    [
      'a transaction from another account',
      (q) => edit(q, [...approveTx, 'from'], other),
      notSourceTx,
    ],
    ['a transaction with value', (q) => edit(q, [...depositTx, 'value'], '1'), notSourceTx],
    [
      'a transaction without calldata',
      (q) => edit(q, [...approveTx, 'data'], undefined),
      notSourceTx,
    ],
    [
      'a transaction without a target',
      (q) => edit(q, [...depositTx, 'to'], undefined),
      notSourceTx,
    ],
    [
      'an approval above the input',
      (q) => edit(q, [...approveTx, 'data'], approval(36_015n)),
      'Relay Protocol approval is not exactly the quoted input',
    ],
    [
      'an approval to another spender',
      (q) => edit(q, [...approveTx, 'data'], approval(36_014n, other)),
      'Relay Protocol approval is not exactly the quoted input',
    ],
    [
      'a deposit to another contract',
      (q) => edit(q, [...depositTx, 'to'], other),
      'Relay Protocol deposit does not match the verified order',
    ],
    [
      'a deposit with other calldata',
      (q) => edit(q, [...depositTx, 'data'], approval(1n)),
      'Relay Protocol deposit does not match the verified order',
    ],
    [
      'a refund minimum that is not an integer string',
      (q) => edit(q, [...order, 'inputs', 0, 'refunds', 0, 'minimumAmount'], '1.5'),
      refundTerms,
    ],
    [
      'a numeric refund minimum',
      (q) => edit(q, [...order, 'inputs', 0, 'refunds', 1, 'minimumAmount'], 0),
      refundTerms,
    ],
    [
      'a refund that closes before the order',
      (q) =>
        edit(
          q,
          [...order, 'inputs', 0, 'refunds', 0, 'deadline'],
          (q as never as OrderQuote).protocol.v2.orderData.output.deadline - 1,
        ),
      refundTerms,
    ],
    [
      'a non-integer refund deadline',
      (q) => edit(q, [...order, 'inputs', 0, 'refunds', 1, 'deadline'], String(now + 1_000)),
      refundTerms,
    ],
    [
      'extra data that is not a string',
      (q) => edit(q, [...order, 'output', 'extraData'], ['0x']),
      'Relay Protocol order extra data is not hex bytes',
    ],
    [
      'no extra data',
      (q) => edit(q, [...order, 'inputs', 0, 'refunds', 1, 'extraData'], undefined),
      'Relay Protocol order extra data is not hex bytes',
    ],
    ['no deposit', (q) => edit(q, ['steps', 1, 'items'], []), steps],
    ['two deposits', (q) => edit(q, ['steps', 0], q.steps[1]), steps],
    ['two approvals', (q) => edit(q, ['steps'], [q.steps[0], q.steps[0], q.steps[1]]), steps],
    ['a deposit before its approval', (q) => edit(q, ['steps'], [q.steps[1], q.steps[0]]), steps],
  ])('rejects %s', async (_name, change, message) => {
    const { route, request } = setup({ quote: (request) => change(relayQuote(request)) })
    await expect(route.quote(request)).rejects.toThrow(error(message))
  })

  describe('an order Relay cannot hash, with an ID and deposit Viem would accept for it', () => {
    const depositAbi = parseAbi([
      'function depositErc20(address depositor,address token,uint256 amount,bytes32 id)',
    ])
    /** Rewrites the order ID and the deposit to Viem's hash of the order as written. */
    const withRawOrderId = (quote: RelayApiQuote): RelayApiQuote => {
      const v2 = (quote.protocol as { v2: { orderData: unknown } }).v2
      const orderId = hashStruct({
        types: orderTypes,
        primaryType: 'Order',
        data: v2.orderData as never,
      })
      const deposit = quote.steps[1]?.items?.[0]?.data as { data: Hex }
      const { args } = decodeFunctionData({ abi: depositAbi, data: deposit.data })
      const data = encodeFunctionData({
        abi: depositAbi,
        args: [args[0], args[1], args[2], orderId],
      })
      return edit(edit(quote, ['protocol', 'v2', 'orderId'], orderId), [...depositTx, 'data'], data)
    }
    const upper = (address: string) => `0X${address.slice(2)}`
    const extraData = 'Relay Protocol order extra data is not hex bytes'
    const output = [...order, 'output'] as const
    const refund = [...order, 'inputs', 0, 'refunds'] as const
    test.each<
      [string, readonly (string | number)[], (request: CrossChainRequest) => unknown, string]
    >([
      [
        'an input currency spelled 0X',
        [...order, 'inputs', 0, 'payment', 'currency'],
        (r) => upper(r.from.asset),
        inputMismatch,
      ],
      [
        'an output recipient spelled 0X',
        [...output, 'payments', 0, 'recipient'],
        (r) => upper(r.to.owner),
        outputMismatch,
      ],
      [
        'an output currency spelled 0X',
        [...output, 'payments', 0, 'currency'],
        (r) => upper(r.to.asset),
        outputMismatch,
      ],
      [
        'a refund recipient spelled 0X',
        [...refund, 0, 'recipient'],
        (r) => upper(r.from.owner),
        refundMismatch,
      ],
      [
        'a refund currency spelled 0X',
        [...refund, 1, 'currency'],
        (r) => upper(r.to.asset),
        refundMismatch,
      ],
      ['output extra data that is text', [...output, 'extraData'], () => 'extra', extraData],
      ['output extra data without 0x', [...output, 'extraData'], () => '00', extraData],
      ['output extra data after text', [...output, 'extraData'], () => 'x0x00', extraData],
      [
        'source refund extra data of odd length',
        [...refund, 0, 'extraData'],
        () => '0x123',
        extraData,
      ],
      [
        'destination refund extra data that is text',
        [...refund, 1, 'extraData'],
        () => 'extra',
        extraData,
      ],
    ])('rejects %s', async (_name, path, value, message) => {
      const { route, request, source } = setup({
        quote: (request) => withRawOrderId(edit(relayQuote(request), path, value(request))),
      })
      await expect(route.quote(request)).rejects.toThrow(error(message))
      expect(source.sent).toEqual([])
    })

    test('accepts an order whose bytes are hex in any letter case', async () => {
      const { route, request } = setup({
        quote: (request) =>
          withRawOrderId(
            edit(relayQuote(request), [...output, 'extraData'], `0x${'AB'.repeat(32)}`),
          ),
      })
      await expect(route.quote(request)).resolves.toMatchObject({ maxAmountIn: 36_014n })
    })

    test('accepts a refund minimum of several digits', async () => {
      const { route, request } = setup({
        quote: (request) =>
          withRawOrderId(edit(relayQuote(request), [...refund, 0, 'minimumAmount'], '10')),
      })
      await expect(route.quote(request)).resolves.toMatchObject({ maxAmountIn: 36_014n })
    })
  })

  test('refuses a destination refund to the recipient rather than the sender', async () => {
    const { route, request } = setup({
      request: relayRequest({ to: baseUsdcAccount(other) }),
      quote: (request) =>
        edit(relayQuote(request), [...order, 'inputs', 0, 'refunds', 1, 'recipient'], other),
    })
    await expect(route.quote(request)).rejects.toThrow(error(refundMismatch))
  })

  test('accepts refunds on both chains to the sender when the recipient differs', async () => {
    const { route, request } = setup({ request: relayRequest({ to: baseUsdcAccount(other) }) })
    await expect(route.quote(request)).resolves.toMatchObject({ maxAmountIn: 36_014n })
  })

  test('keeps the cause of a malformed order', async () => {
    const { route, request } = setup({
      quote: (request) => edit(relayQuote(request), order, 'order'),
    })
    const failure = await Promise.resolve(route.quote(request)).catch((cause: unknown) => cause)
    expect((failure as Error).cause).toBeInstanceOf(TypeError)
  })

  test.each([
    ['without an approval', (q: RelayApiQuote) => edit(q, ['steps'], [q.steps[1]]), 1],
    ['with step items omitted', (q: RelayApiQuote) => edit(q, ['steps', 0, 'items'], undefined), 1],
    [
      'with a transaction value of zero omitted',
      (q: RelayApiQuote) => edit(q, [...depositTx, 'value'], undefined),
      2,
    ],
  ])('accepts a deposit %s', async (_name, change, calls) => {
    const { route, request, source } = setup({ quote: (request) => change(relayQuote(request)) })
    const quote = await route.quote(request)
    await route.submit({ quote, request })
    const [sent] = source.sent
    expect((Transaction.deserialize(sent as never) as { calls: unknown[] }).calls).toHaveLength(
      calls,
    )
  })

  test('accepts a production Relay quote', async () => {
    // Captured from api.relay.link: 0.01 Base USDC for Tempo OUSD, both owned by 0x…dEaD.
    vi.setSystemTime(1_792_500_000_000)
    const quote = JSON.parse(
      readFileSync(new URL('../../test/fixtures/relay-quote.json', import.meta.url), 'utf8'),
    ) as RelayApiQuote
    const owner = '0x000000000000000000000000000000000000dEaD' as Address
    const request = relayRequest({
      from: tempoOusdAccount(owner),
      to: baseUsdcAccount(owner),
      deadlineAt: 1_792_500_100_000,
    })
    const source = fakeChain(tempoChain, { account: { ...relayAccount, address: owner } })
    const route = relayProtocolRoute({
      clients: { [tempo.id]: source.client },
      fetch: relayApi({ quote }).fetch,
    })
    const quoted = (await route.quote(request)) as BoundedCrossChainQuote
    expect(quoted).toMatchObject({
      amountIn: 36_014n,
      maxAmountIn: 36_014n,
      reference: '0x17925106278411cc08135b1fbfa2c95bb7498aa6cfe02ea6311b23e718c2e373',
    })
    // Relay's relayer fee, its gas and service parts together, is declared inside the input.
    expect(quoted.fees.slice(1)).toStrictEqual([
      {
        kind: 'provider',
        network: request.from.network,
        asset: request.from.asset,
        amount: 25_915n,
        includedInAmountIn: true,
      },
    ])
  })
})

describe('deposit addresses', () => {
  const address = '0x00000000000000000000000000000000000000dd' as Address
  const transfer = (amount: bigint, to = address) =>
    encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] })
  const notOne = 'Relay Protocol deposit address quote must be one transfer'
  const mismatch = 'Relay Protocol deposit address transfer does not match the quote'
  const tx = ['steps', 0, 'items', 0, 'data'] as const

  test('transfers exactly the input to the deposit address, without a chain registry', async () => {
    const { route, request, source, api } = setup({
      useDepositAddress: true,
      quote: (request) => depositAddressQuote(request, address),
    })
    const quote = await route.quote(request)
    await route.submit({ quote, request })
    const sent = Transaction.deserialize(source.sent[0] as never) as { calls: unknown[] }
    expect(sent.calls).toEqual([{ to: ousd.toLowerCase(), data: transfer(36_014n) }])
    expect(api.requests.some((url) => url.endsWith('/chains'))).toBe(false)
  })

  test.each<[string, (quote: RelayApiQuote) => RelayApiQuote, string]>([
    ['two steps', (q) => edit(q, ['steps', 1], q.steps[0]), notOne],
    ['two items', (q) => edit(q, ['steps', 0, 'items', 1], q.steps[0]?.items?.[0]), notOne],
    ['no items', (q) => edit(q, ['steps', 0, 'items'], undefined), notOne],
    ['no transaction', (q) => edit(q, tx, undefined), notOne],
    ['no deposit address', (q) => edit(q, ['steps', 0, 'depositAddress'], undefined), notOne],
    ['an invalid deposit address', (q) => edit(q, ['steps', 0, 'depositAddress'], '0x01'), notOne],
    ['another chain', (q) => edit(q, [...tx, 'chainId'], base.id), mismatch],
    ['another sender', (q) => edit(q, [...tx, 'from'], other), mismatch],
    ['another token', (q) => edit(q, [...tx, 'to'], other), mismatch],
    ['value', (q) => edit(q, [...tx, 'value'], '1'), mismatch],
    ['another amount', (q) => edit(q, [...tx, 'data'], transfer(36_015n)), mismatch],
    ['another recipient', (q) => edit(q, [...tx, 'data'], transfer(36_014n, other)), mismatch],
  ])('rejects %s', async (_name, change, message) => {
    const { route, request } = setup({
      useDepositAddress: true,
      quote: (request) => change(depositAddressQuote(request, address)),
    })
    await expect(route.quote(request)).rejects.toThrow(error(message))
  })

  test('accepts an omitted zero value', async () => {
    const { route, request } = setup({
      useDepositAddress: true,
      quote: (request) => edit(depositAddressQuote(request, address), [...tx, 'value'], undefined),
    })
    await expect(route.quote(request)).resolves.toMatchObject({ maxAmountIn: 36_014n })
  })
})

describe('submit', () => {
  async function quoted(options: Parameters<typeof setup>[0] = {}) {
    const context = setup(options)
    const quote = (await context.route.quote(context.request)) as BoundedCrossChainQuote
    return { ...context, quote }
  }

  test('signs one expiring Tempo transaction paying fees in the declared token', async () => {
    const { route, request, quote, source } = await quoted()
    await expect(route.submit({ quote, request })).resolves.toEqual({ reference: requestId })
    expect(source.sent).toHaveLength(1)
    expect(
      source.calls.filter(({ method }) => method === 'eth_getTransactionReceipt'),
    ).toMatchObject([{ params: [`0x${'1'.padStart(64, '0')}`] }])
    const sent = Transaction.deserialize(source.sent[0] as never) as Record<string, unknown>
    expect(sent).toMatchObject({
      feeToken: ousd.toLowerCase(),
      gas: 50_000n,
      maxFeePerGas: 2_200_000_000n,
      validBefore: now + 25,
      calls: [{ to: ousd.toLowerCase() }, { to: depository }],
    })
  })

  test('saves the request ID as the reference before signing', async () => {
    const { route, request, quote, source } = await quoted()
    const sent: number[] = []
    const saveReference = vi.fn(async (_reference: string) => {
      sent.push(source.sent.length)
    })
    await expect(route.submit({ quote, request, saveReference })).resolves.toEqual({
      reference: requestId,
    })
    expect(saveReference).toHaveBeenCalledExactlyOnceWith(requestId)
    expect(sent).toStrictEqual([0])
    expect(source.sent).toHaveLength(1)
  })

  test('submits nothing when the request ID cannot be saved', async () => {
    const { route, request, quote, source } = await quoted()
    const cause = new Error('storage down')
    await expect(
      route.submit({ quote, request, saveReference: () => Promise.reject(cause) }),
    ).rejects.toBe(cause)
    expect(source.sent).toHaveLength(0)
  })

  test('signs each call in order on other chains, within one gas budget', async () => {
    const request = relayRequest({
      from: baseUsdcAccount(relayAccount.address),
      to: tempoOusdAccount(relayAccount.address),
    })
    const { route, quote, source } = await quoted({ request })
    await route.submit({ quote, request })
    expect(source.sent.map((raw) => parseTransaction(raw).to)).toEqual([
      request.from.asset.toLowerCase(),
      depository,
    ])
    // The budget is spent per transaction: one more gas unit than it covers fails the second.
    const budget = quote.fees[0]?.amount as bigint
    source.state.gas = budget / 2n / 2_200_000_000n + 1n
    source.sent.length = 0
    // Once the approval is out, the refusal is no longer one before signing.
    await expect(route.submit({ quote, request })).rejects.toStrictEqual(
      error('Relay Protocol gas exceeds the quoted fee'),
    )
    expect(source.sent).toHaveLength(1)
  })

  test('counts the L1 data fee of each OP-stack transaction against the budget', async () => {
    const request = relayRequest({
      from: baseUsdcAccount(relayAccount.address),
      to: tempoOusdAccount(relayAccount.address),
    })
    const { route, quote, source } = await quoted({ request })
    // Each transaction costs 50,000 gas at 2.2 gwei: 110,000,000,000,000 wei before its L1 fee.
    const budget = quote.fees[0]?.amount as bigint
    source.state.l1Fee = budget - 110_000_000_000_000n + 1n
    await expect(route.submit({ quote, request })).rejects.toStrictEqual(
      new UnsubmittedError('Relay Protocol gas exceeds the quoted fee'),
    )
    expect(source.sent).toHaveLength(0)
    source.state.l1Fee = budget / 2n - 110_000_000_000_000n
    await route.submit({ quote, request })
    expect(source.sent).toHaveLength(2)
  })

  test.each([
    [
      'gas above the declared fee',
      (q: BoundedCrossChainQuote) => ({ ...q, fees: [{ ...q.fees[0], amount: 109n }] }),
    ],
    ['no gas fee', (q: BoundedCrossChainQuote) => ({ ...q, fees: [] })],
    [
      'a provider fee only',
      (q: BoundedCrossChainQuote) => ({ ...q, fees: [{ ...q.fees[0], kind: 'provider' }] }),
    ],
    [
      'a fee on another network',
      (q: BoundedCrossChainQuote) => ({ ...q, fees: [{ ...q.fees[0], network: 'eip155:1' }] }),
    ],
    [
      'a fee in another asset',
      (q: BoundedCrossChainQuote) => ({ ...q, fees: [{ ...q.fees[0], asset: other }] }),
    ],
  ])('refuses to sign with %s, before saving the request ID', async (_name, change) => {
    const { route, request, quote, source } = await quoted()
    const saveReference = vi.fn(async () => undefined)
    await expect(
      route.submit({ quote: change(quote) as BoundedCrossChainQuote, request, saveReference }),
    ).rejects.toStrictEqual(new UnsubmittedError('Relay Protocol gas exceeds the quoted fee'))
    expect(saveReference).not.toHaveBeenCalled()
    expect(source.sent).toHaveLength(0)
  })

  test.each([
    ['without an account', undefined],
    ['as another account', { ...relayAccount, address: other }],
  ])('refuses a source client %s', async (_name, sourceAccount) => {
    const { request, quote } = await quoted()
    const signer = setup({ sourceAccount: sourceAccount as typeof relayAccount })
    await expect(signer.route.submit({ quote, request })).rejects.toThrow(
      new InvalidConfigurationError(
        'Relay Protocol source client must sign as the funding account',
      ),
    )
    expect(signer.source.sent).toHaveLength(0)
  })

  test('signs when the prepared cost equals the declared fee', async () => {
    const { route, request, quote } = await quoted()
    // 50,000 gas at 2.2 gwei-equivalent costs 110 fee-token units.
    const exact = { ...quote, fees: [{ ...quote.fees[0], amount: 110n }] } as BoundedCrossChainQuote
    await expect(route.submit({ quote: exact, request })).resolves.toEqual({ reference: requestId })
  })

  test('sums every matching gas fee into the budget', async () => {
    const { route, request, quote } = await quoted()
    const fee = quote.fees[0] as BoundedCrossChainQuote['fees'][number]
    const split = {
      ...quote,
      fees: [
        { ...fee, amount: 55n },
        { ...fee, asset: fee.asset.toUpperCase().replace('0X', '0x'), amount: 55n },
      ],
    } as BoundedCrossChainQuote
    await expect(route.submit({ quote: split, request })).resolves.toEqual({ reference: requestId })
  })

  test('refuses a prepared transaction without a gas limit', async () => {
    const { route, request, quote, source } = await quoted()
    source.state.gas = 0n
    await expect(route.submit({ quote, request })).rejects.toThrow(
      error('Relay Protocol gas exceeds the quoted fee'),
    )
  })

  test('refuses a prepared transaction without a fee cap', async () => {
    const request = relayRequest({
      from: baseUsdcAccount(relayAccount.address),
      to: tempoOusdAccount(relayAccount.address),
    })
    const { quote } = await quoted({ request })
    // A fresh client, which has not prepared a fee-capped transaction for this chain, so viem
    // prepares the legacy one the chain now asks for, and the fee check refuses it.
    const { route, source } = setup({ request })
    source.state.legacy = true
    await expect(route.submit({ quote, request })).rejects.toThrow(
      error('Relay Protocol gas exceeds the quoted fee'),
    )
    expect(source.sent).toHaveLength(0)
  })

  test('refuses to sign after cancellation', async () => {
    const { route, request, quote, source } = await quoted()
    const controller = new AbortController()
    const signal = controller.signal
    source.state.priorityFee = 1_000_000_000n
    const submitting = route.submit({ quote, request: { ...request, signal } })
    controller.abort(new Error('stop'))
    await expect(submitting).rejects.toThrow('stop')
    expect(source.sent).toHaveLength(0)
  })

  test('refuses to sign the deposit after cancellation once its approval is out', async () => {
    const request = relayRequest({
      from: baseUsdcAccount(relayAccount.address),
      to: tempoOusdAccount(relayAccount.address),
    })
    const { route, quote, source } = await quoted({ request })
    const controller = new AbortController()
    const cause = new Error('stop')
    const client = source.client as unknown as {
      request(args: { method: string }): Promise<unknown>
    }
    const send = client.request
    vi.spyOn(client, 'request').mockImplementation(async (args) => {
      if (args.method === 'eth_sendRawTransaction') controller.abort(cause)
      return send(args)
    })
    await expect(
      route.submit({ quote, request: { ...request, signal: controller.signal } }),
    ).rejects.toBe(cause)
    expect(source.sent).toHaveLength(1)
  })

  test('sends the deposit after its approval even once the quote expires', async () => {
    const request = relayRequest({
      from: baseUsdcAccount(relayAccount.address),
      to: tempoOusdAccount(relayAccount.address),
    })
    const { route, quote, source } = await quoted({ request })
    const client = source.client as unknown as {
      request(args: { method: string }): Promise<unknown>
    }
    const send = client.request
    vi.spyOn(client, 'request').mockImplementation(async (args) => {
      if (args.method === 'eth_sendRawTransaction') vi.setSystemTime((now + 60) * 1_000)
      return send(args)
    })
    await route.submit({ quote: { ...quote, expiresAt: (now + 30) * 1_000 }, request })
    expect(source.sent).toHaveLength(2)
  })

  test('refuses to sign an expired quote, before saving the request ID', async () => {
    const { route, request, quote, source } = await quoted()
    vi.setSystemTime((now + 25) * 1_000)
    const saveReference = vi.fn(async () => undefined)
    await expect(route.submit({ quote, request, saveReference })).rejects.toStrictEqual(
      new UnsubmittedError('Relay Protocol quote expired before signing'),
    )
    expect(saveReference).not.toHaveBeenCalled()
    expect(source.sent).toHaveLength(0)
  })

  test('refuses to sign after cancellation while saving the request ID', async () => {
    const { route, request, quote, source } = await quoted()
    const controller = new AbortController()
    const cause = new Error('stop')
    const saveReference = vi.fn(async () => controller.abort(cause))
    await expect(
      route.submit({ quote, request: { ...request, signal: controller.signal }, saveReference }),
    ).rejects.toBe(cause)
    expect(saveReference).toHaveBeenCalledOnce()
    expect(source.sent).toHaveLength(0)
  })

  test('fails when a source transaction reverts', async () => {
    const { route, request, quote, source } = await quoted()
    source.state.receiptStatus = 'reverted'
    await expect(route.submit({ quote, request })).rejects.toThrow(
      error('Relay Protocol source transaction reverted'),
    )
  })
})

describe('status', () => {
  const operation = (reference?: string): CrossChainOperation<BoundedCrossChainQuote> => {
    const { signal: _signal, ...request } = relayRequest()
    return {
      id: 'operation',
      route: 'relay-protocol',
      requirementKey: 'key',
      request,
      quote: {
        amountIn: 1n,
        amountOut: 1n,
        minAmountOut: 1n,
        maxAmountIn: 1n,
        expiresAt: (now + 25) * 1_000,
        fees: [],
        reference: 'quote/request',
      },
      ...(reference === undefined ? {} : { reference }),
    }
  }
  const context = { signal: new AbortController().signal }
  function check(status: unknown, options: { client?: boolean; httpStatus?: number } = {}) {
    const destination = fakeChain(base)
    const api = relayApi({ status, httpStatus: { status: options.httpStatus ?? 200 } })
    const viem = {
      clients: options.client === false ? {} : { [base.id]: destination.client },
      fetch: api.fetch,
      url: 'https://relay.test',
      useDepositAddress: false,
      settled: new Map<string, bigint>(),
    }
    return { destination, api, viem }
  }

  test.each([
    ['refund', 'refunded'],
    ['failure', 'actionRequired'],
    ['waiting', 'pending'],
    ['depositing', 'pending'],
    ['pending', 'pending'],
    ['submitted', 'pending'],
    ['delayed', 'pending'],
  ])('maps Relay %s to %s', async (relay, expected) => {
    const { viem } = check({ status: relay })
    await expect(viemStatus(viem, operation(), context)).resolves.toEqual({ status: expected })
  })

  const orderData = (deadline: unknown) => ({
    protocol: { v2: { orderData: { output: { deadline } } } },
  })
  test.each<{
    name: string
    data?: unknown
    expiresAt?: number
    source?: 'tempo' | 'base'
    depositAddress?: boolean
    expected: 'refunded' | 'pending'
  }>([
    {
      name: 'an order past its deadline and grace',
      data: orderData(now - 61),
      expected: 'refunded',
    },
    { name: 'an order within the grace', data: orderData(now - 60), expected: 'pending' },
    {
      name: 'an order with a non-integer deadline',
      data: orderData(String(now - 61)),
      expected: 'pending',
    },
    {
      name: 'non-object order output',
      data: { protocol: { v2: { orderData: { output: 1 } } } },
      expected: 'pending',
    },
    {
      name: 'non-object order data',
      data: { protocol: { v2: { orderData: 1 } } },
      expected: 'pending',
    },
    { name: 'non-object protocol data', data: { protocol: { v2: 1 } }, expected: 'pending' },
    { name: 'a quote without protocol data', data: { protocol: 1 }, expected: 'pending' },
    {
      name: 'a Tempo deposit-address quote past its expiry and grace',
      source: 'tempo',
      expiresAt: (now - 61) * 1_000,
      depositAddress: true,
      expected: 'refunded',
    },
    {
      name: 'a Tempo deposit-address quote within the grace',
      source: 'tempo',
      expiresAt: (now - 60) * 1_000,
      depositAddress: true,
      expected: 'pending',
    },
    {
      name: 'a deposit-address quote on another chain',
      source: 'base',
      expiresAt: (now - 1_000) * 1_000,
      depositAddress: true,
      expected: 'pending',
    },
    {
      name: 'a deposit-address quote without a source client',
      expiresAt: (now - 1_000) * 1_000,
      depositAddress: true,
      expected: 'pending',
    },
    {
      name: 'a deposit-address quote whose order data deadline lapsed',
      data: orderData(now - 1_000),
      depositAddress: true,
      expected: 'pending',
    },
    {
      name: 'a Tempo deposit-address quote within its expiry whose order data deadline lapsed',
      data: orderData(now - 1_000),
      source: 'tempo',
      depositAddress: true,
      expected: 'pending',
    },
  ])(
    'treats a request with no deposit for $name as $expected',
    async ({ data, expiresAt, source, depositAddress, expected }) => {
      const { viem: options } = check({ status: 'waiting' })
      const viem = { ...options, useDepositAddress: depositAddress === true }
      const base = operation()
      const from = source === 'base' ? baseUsdcAccount(relayAccount.address) : base.request.from
      const clients = {
        ...viem.clients,
        ...(source === 'tempo' ? { [tempo.id]: fakeChain(tempoChain).client } : {}),
      }
      const waiting = {
        ...base,
        request: { ...base.request, from },
        quote: { ...base.quote, data, expiresAt: expiresAt ?? (now + 25) * 1_000 },
      }
      await expect(viemStatus({ ...viem, clients }, waiting, context)).resolves.toEqual({
        status: expected,
      })
    },
  )

  test.each(['depositing', 'pending', 'submitted', 'delayed'])(
    'keeps Relay %s pending for an order past its deadline and grace',
    async (relay) => {
      const { viem } = check({ status: relay })
      const base = operation()
      const late = { ...base, quote: { ...base.quote, data: orderData(now - 61) } }
      await expect(viemStatus(viem, late, context)).resolves.toEqual({ status: 'pending' })
    },
  )

  test('polls by the saved reference, or else the quoted request ID', async () => {
    const { viem, api } = check({ status: 'waiting' })
    await viemStatus(viem, operation(), context)
    await viemStatus(viem, operation('saved'), context)
    expect(api.requests).toEqual([
      'https://relay.test/intents/status/v3?requestId=quote%2Frequest',
      'https://relay.test/intents/status/v3?requestId=saved',
    ])
  })

  test('completes once every destination receipt succeeded', async () => {
    const { viem, destination } = check({ status: 'success', txHashes: [fillHash, fillHash] })
    await expect(viemStatus(viem, operation(), context)).resolves.toStrictEqual({
      status: 'completed',
      destinationTxs: [fillHash, fillHash],
    })
    expect(
      destination.calls.filter(({ method }) => method === 'eth_getTransactionReceipt'),
    ).toHaveLength(2)
  })

  test('completes on Relay success alone without a destination client', async () => {
    const { viem } = check({ status: 'success', txHashes: [fillHash] }, { client: false })
    await expect(viemStatus(viem, operation(), context)).resolves.toStrictEqual({
      status: 'completed',
      destinationTxs: [fillHash],
    })
  })

  test('stays pending until the destination receipt is visible', async () => {
    const { viem, destination } = check({ status: 'success', txHashes: [fillHash] })
    destination.state.missingReceipts.add(fillHash)
    await expect(viemStatus(viem, operation(), context)).resolves.toEqual({ status: 'pending' })
  })

  test('requires action when a destination transaction reverted', async () => {
    const { viem, destination } = check({ status: 'success', txHashes: [fillHash] })
    destination.state.receiptStatus = 'reverted'
    await expect(viemStatus(viem, operation(), context)).resolves.toEqual({
      status: 'actionRequired',
    })
  })

  test('stays pending while destination receipt reads fail', async () => {
    const { viem, destination } = check({ status: 'success', txHashes: [fillHash] })
    destination.state.failReceipts = true
    await expect(viemStatus(viem, operation(), context)).resolves.toEqual({ status: 'pending' })
  })

  test('stops checking receipts once cancelled', async () => {
    const { viem, destination } = check({ status: 'success', txHashes: [fillHash] })
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(viemStatus(viem, operation(), { signal: controller.signal })).rejects.toThrow(
      'cancelled',
    )
    expect(destination.calls.some(({ method }) => method === 'eth_getTransactionReceipt')).toBe(
      false,
    )
  })

  test('checks at most eight destination transactions', async () => {
    const { viem } = check({ status: 'success', txHashes: Array(8).fill(fillHash) })
    await expect(viemStatus(viem, operation(), context)).resolves.toMatchObject({
      status: 'completed',
    })
    const { viem: many } = check({ status: 'success', txHashes: Array(9).fill(fillHash) })
    await expect(viemStatus(many, operation(), context)).rejects.toThrow(
      error('Relay Protocol success has no destination transaction'),
    )
  })

  test('records the latest delivery block for the destination account', async () => {
    const { viem, destination } = check({ status: 'success', txHashes: [fillHash, requestId] })
    destination.state.receiptBlocks.set(fillHash, 7n).set(requestId, 5n)
    await viemStatus(viem, operation(), context)
    const key = `8453:${baseUsdcAccount(relayAccount.address).asset.toLowerCase()}:${relayAccount.address.toLowerCase()}`
    expect(viem.settled.get(key)).toBe(7n)
    // An older delivery never lowers the recorded block.
    destination.state.receiptBlocks.set(fillHash, 3n).set(requestId, 3n)
    await viemStatus(viem, operation(), context)
    expect(viem.settled.get(key)).toBe(7n)
  })

  test.each([
    ['an unknown status', { status: 'lost' }, 'Relay Protocol reported an unknown status'],
    ['a non-object body', 'success', 'Relay Protocol reported an unknown status'],
    [
      'success without hashes',
      { status: 'success' },
      'Relay Protocol success has no destination transaction',
    ],
    [
      'success with no hashes',
      { status: 'success', txHashes: [] },
      'Relay Protocol success has no destination transaction',
    ],
    [
      'success with a malformed hash',
      { status: 'success', txHashes: [fillHash, '0x01'] },
      'Relay Protocol success has no destination transaction',
    ],
    [
      'success with a hash list',
      { status: 'success', txHashes: [[fillHash]] },
      'Relay Protocol success has no destination transaction',
    ],
    [
      'success with a prefixed hash',
      { status: 'success', txHashes: [`x${fillHash}`] },
      'Relay Protocol success has no destination transaction',
    ],
    [
      'success with a suffixed hash',
      { status: 'success', txHashes: [`${fillHash}0`] },
      'Relay Protocol success has no destination transaction',
    ],
    [
      'success with a non-string hash',
      { status: 'success', txHashes: [1] },
      'Relay Protocol success has no destination transaction',
    ],
  ])('rejects %s', async (_name, body, message) => {
    const { viem } = check(body)
    await expect(viemStatus(viem, operation(), context)).rejects.toThrow(error(message))
  })

  test('rejects a failed status request', async () => {
    const { viem } = check({}, { httpStatus: 404 })
    await expect(viemStatus(viem, operation(), context)).rejects.toThrow(
      error('Relay Protocol status request failed with HTTP 404'),
    )
  })

  test.each([429, 500, 503])('stays pending after a transient HTTP %i', async (httpStatus) => {
    const { viem } = check({}, { httpStatus })
    await expect(viemStatus(viem, operation(), context)).resolves.toEqual({ status: 'pending' })
  })

  test('stays pending when the status body fails to arrive', async () => {
    const { viem } = check({})
    const failing = { ...viem, fetch: () => Promise.resolve(new Response('{"status":')) }
    await expect(viemStatus(failing, operation(), context)).resolves.toEqual({ status: 'pending' })
  })

  test('rejects a status body cancelled in flight', async () => {
    const { viem } = check({})
    const controller = new AbortController()
    const failing = {
      ...viem,
      fetch: () => {
        controller.abort(new Error('cancelled'))
        return Promise.resolve(new Response('{"status":'))
      },
    }
    await expect(viemStatus(failing, operation(), { signal: controller.signal })).rejects.toThrow(
      'cancelled',
    )
  })

  test('stays pending after a network failure', async () => {
    const { viem } = check({})
    const failing = { ...viem, fetch: () => Promise.reject(new TypeError('fetch failed')) }
    await expect(viemStatus(failing, operation(), context)).resolves.toEqual({ status: 'pending' })
  })

  test('rejects a status request cancelled in flight', async () => {
    const { viem } = check({})
    const controller = new AbortController()
    const failing = {
      ...viem,
      fetch: () => {
        controller.abort(new Error('cancelled'))
        return Promise.reject(new DOMException('aborted', 'AbortError'))
      },
    }
    await expect(viemStatus(failing, operation(), { signal: controller.signal })).rejects.toThrow(
      'cancelled',
    )
  })

  test('calls fetch without a receiver', async () => {
    const { viem } = check({})
    const api = relayApi({ status: { status: 'waiting' } })
    // Browser and Workers fetch throw unless called on the global or with no receiver.
    const fetch = function (this: unknown, input: string) {
      if (this !== undefined) throw new TypeError('Illegal invocation')
      return api.fetch(input)
    } as typeof globalThis.fetch
    await expect(viemStatus({ ...viem, fetch }, operation(), context)).resolves.toEqual({
      status: 'pending',
    })
  })
})

describe('balance', () => {
  test('reads a token balance without the signing account as sender', async () => {
    // An unpublished access key fails an eth_call it sends with KeyNotFound; a balance read
    // needs no sender, so it names none even when the client signs.
    const chain = fakeChain(base, { account: relayAccount })
    chain.state.balance = 7n
    const account = baseUsdcAccount(relayAccount.address)
    await expect(
      viemBalance({ clients: { [base.id]: chain.client }, settled: new Map() }, account),
    ).resolves.toBe(7n)
    const call = chain.calls.find(({ method }) => method === 'eth_call')
    expect(call?.params).toMatchObject([{ to: account.asset }, 'latest'])
    const [sent] = (call?.params ?? []) as [Record<string, unknown>?]
    expect(sent).not.toHaveProperty('from')
  })

  test('reads a token balance with the account chain client', async () => {
    const chain = fakeChain(base)
    chain.state.balance = 7n
    const account = baseUsdcAccount(relayAccount.address)
    await expect(
      viemBalance({ clients: { [base.id]: chain.client }, settled: new Map() }, account),
    ).resolves.toBe(7n)
    expect(chain.calls.find(({ method }) => method === 'eth_call')?.params).toMatchObject([
      { to: account.asset },
      'latest',
    ])
  })

  test('reads a native balance for the zero address', async () => {
    const chain = fakeChain(base)
    chain.state.nativeBalance = 9n
    const account = { ...baseUsdcAccount(relayAccount.address), asset: zeroAddress }
    await expect(
      viemBalance({ clients: { [base.id]: chain.client }, settled: new Map() }, account),
    ).resolves.toBe(9n)
    expect(chain.calls.find(({ method }) => method === 'eth_getBalance')?.params).toEqual([
      relayAccount.address,
      'latest',
    ])
  })

  describe('after a delivery', () => {
    const account = baseUsdcAccount(relayAccount.address)
    const delivered = (block: bigint) => {
      const chain = fakeChain(base)
      chain.state.balance = 7n
      const settled = new Map([
        [`8453:${account.asset.toLowerCase()}:${account.owner.toLowerCase()}`, block],
      ])
      return { chain, viem: { clients: { [base.id]: chain.client }, settled } }
    }
    const heads = (chain: ReturnType<typeof fakeChain>) =>
      chain.calls.filter(({ method }) => method === 'eth_blockNumber').length

    test('reads at the head once it reaches the delivery block', async () => {
      const { chain, viem } = delivered(5n)
      chain.state.head = 3n
      chain.state.headStep = 1n
      await expect(viemBalance(viem, account)).resolves.toBe(7n)
      expect(heads(chain)).toBe(3)
      expect(chain.calls.find(({ method }) => method === 'eth_call')?.params).toMatchObject([
        {},
        '0x5',
      ])
    })

    test('reads immediately when the head is at the delivery block', async () => {
      const { chain, viem } = delivered(2n)
      await expect(viemBalance(viem, account)).resolves.toBe(7n)
      expect(heads(chain)).toBe(1)
    })

    test('retries a read pinned to a block the backend cannot serve yet', async () => {
      const { chain, viem } = delivered(2n)
      const client = chain.client as unknown as {
        request(args: { method: string }): Promise<unknown>
      }
      const send = client.request
      let failures = 1
      vi.spyOn(client, 'request').mockImplementation(async (args) => {
        if (args.method === 'eth_call' && failures-- > 0) throw new Error('header not found')
        return send(args)
      })
      await expect(viemBalance(viem, account)).resolves.toBe(7n)
      expect(heads(chain)).toBe(2)
    })

    test('fails with the last RPC error after four failed reads', async () => {
      const { chain, viem } = delivered(2n)
      const client = chain.client as unknown as { request(): Promise<unknown> }
      vi.spyOn(client, 'request').mockRejectedValue(new Error('header not found'))
      const failure = await viemBalance(viem, account).catch((cause: unknown) => cause)
      expect(failure).toStrictEqual(error('Destination RPC has not reached the delivery block'))
      expect(((failure as Error).cause as Error).message).toContain('header not found')
    })

    test('fails after four reads that never reach the delivery block', async () => {
      const { chain, viem } = delivered(9n)
      await expect(viemBalance(viem, account)).rejects.toThrow(
        error('Destination RPC has not reached the delivery block'),
      )
      expect(heads(chain)).toBe(4)
      expect(chain.calls.some(({ method }) => method === 'eth_call')).toBe(false)
    })
  })

  test('requires a client for the account chain', async () => {
    await expect(
      viemBalance({ clients: {}, settled: new Map() }, baseUsdcAccount(relayAccount.address)),
    ).rejects.toThrow(new InvalidConfigurationError('No Viem client configured for chain 8453'))
  })
})

describe('delivered', () => {
  const account = baseUsdcAccount(relayAccount.address)
  const reader = () => {
    const chain = fakeChain(base)
    return { chain, viem: { clients: { [base.id]: chain.client } } }
  }
  const receipts = (chain: ReturnType<typeof fakeChain>) =>
    chain.calls.filter(({ method }) => method === 'eth_getTransactionReceipt').length

  test("sums the transaction's transfers of the account's token to its owner", async () => {
    const { chain, viem } = reader()
    chain.state.receiptTransfers.set(fillHash, [
      { token: account.asset, to: account.owner, value: 6n },
      { token: account.asset, to: other, value: 100n },
      { token: other, to: account.owner, value: 100n },
      { token: account.asset.toLowerCase() as Address, to: account.owner, value: 4n },
    ])
    await expect(viemDelivered(viem, { account, transaction: fillHash })).resolves.toBe(10n)
  })

  test('counts a failed transaction as nothing delivered', async () => {
    const { chain, viem } = reader()
    chain.state.receiptStatus = 'reverted'
    chain.state.receiptTransfers.set(fillHash, [
      { token: account.asset, to: account.owner, value: 6n },
    ])
    await expect(viemDelivered(viem, { account, transaction: fillHash })).resolves.toBe(0n)
  })

  test.each([
    { name: 'a value that is not a transaction hash', transaction: 'fill', asset: account.asset },
    { name: 'the native asset', transaction: fillHash, asset: zeroAddress },
  ])('reads nothing for $name', async ({ transaction, asset }) => {
    const { chain, viem } = reader()
    await expect(
      viemDelivered(viem, { account: { ...account, asset }, transaction }),
    ).resolves.toBe(0n)
    expect(receipts(chain)).toBe(0)
  })

  test('rejects when the receipt cannot be read', async () => {
    const { chain, viem } = reader()
    chain.state.failReceipts = true
    await expect(viemDelivered(viem, { account, transaction: fillHash })).rejects.toThrow()
  })

  test('requires a client for the account chain', async () => {
    await expect(
      viemDelivered({ clients: {} }, { account, transaction: fillHash }),
    ).rejects.toThrow(new InvalidConfigurationError('No Viem client configured for chain 8453'))
  })
})

describe('with CrossChainFunder', () => {
  // Same-currency funding takes at most the output plus slippage: 10,050 for 10,000 at 50 bps.
  const atParity = (request: CrossChainRequest) => relayQuote(request, 10_050n)

  // At the default 100 bps the cap is 10,100 plus the fees Relay itemizes, and nothing more.
  test.each<[string, (request: CrossChainRequest) => RelayApiQuote, boolean]>([
    [
      'the output, slippage, and itemized relayer and app fees',
      (request) =>
        relayQuote(request, 10_100n + 25_915n + 7n, {
          fees: relayFees(request, 5_907n, 20_008n, 7n),
        }),
      true,
    ],
    [
      'a unit more than its itemized fees',
      (request) =>
        relayQuote(request, 10_101n + 25_915n, { fees: relayFees(request, 5_907n, 20_008n) }),
      false,
    ],
    ['a fee it does not itemize', (request) => relayQuote(request, 36_014n), false],
  ])('caps a quote taking %s', async (_name, quote, funded) => {
    const { route, source, destination, api } = setup({ quote })
    api.options.status = { status: 'success', txHashes: [fillHash] }
    const client = source.client as unknown as {
      request(args: { method: string }): Promise<unknown>
    }
    const send = client.request
    vi.spyOn(client, 'request').mockImplementation(async (args) => {
      if (args.method === 'eth_sendRawTransaction') destination.state.balance = 10_000n
      return send(args)
    })
    const funding = crossChainFunder({
      from: tempoOusdAccount(relayAccount.address),
      to: baseUsdcAccount(relayAccount.address),
      routes: [route],
      operations: memoryStore(),
      pollIntervalMs: 1,
    }).ensureBalance({ minimum: 10_000n, target: 10_000n, operationId: 'top-up' })
    if (funded) await expect(funding).resolves.toMatchObject({ status: 'acquired' })
    else await expect(funding).rejects.toBeInstanceOf(NoRouteError)
    expect(source.sent).toHaveLength(funded ? 1 : 0)
  })

  test('funds from a Tempo client to a Base client with no other configuration', async () => {
    const { route, source, destination, api } = setup({ quote: atParity })
    api.options.status = { status: 'success', txHashes: [fillHash] }
    const funder = crossChainFunder({
      from: tempoOusdAccount(relayAccount.address),
      to: baseUsdcAccount(relayAccount.address),
      routes: [route],
      operations: memoryStore(),
      pollIntervalMs: 1,
    })
    // Delivery lands when the source transaction is broadcast.
    const client = source.client as unknown as {
      request(args: { method: string }): Promise<unknown>
    }
    const send = client.request
    vi.spyOn(client, 'request').mockImplementation(async (args) => {
      if (args.method === 'eth_sendRawTransaction') destination.state.balance = 10_000n
      return send(args)
    })
    await expect(
      funder.ensureBalance({ minimum: 10_000n, target: 10_000n, operationId: 'top-up' }),
    ).resolves.toMatchObject({
      status: 'acquired',
      route: 'relay-protocol',
      reference: requestId,
      input: { quotedAmount: 10_050n },
    })
    expect(source.sent).toHaveLength(1)
  })

  test('releases the claim of a deposit refused before signing, then fails plainly', async () => {
    const { route, source } = setup({ quote: atParity })
    const store = memoryStore()
    const operations = {
      ...store,
      // Gas rises between the quote and the submission it claims for.
      claim: async (operation: CrossChainOperation) => {
        source.state.gas = 3_000_000n
        return store.claim(operation)
      },
    }
    const funding = crossChainFunder({
      from: tempoOusdAccount(relayAccount.address),
      to: baseUsdcAccount(relayAccount.address),
      routes: [route],
      operations,
      pollIntervalMs: 1,
    }).ensureBalance({ minimum: 10_000n, target: 10_000n, operationId: 'top-up' })
    await expect(funding).rejects.toStrictEqual(error('Relay Protocol gas exceeds the quoted fee'))
    expect(source.sent).toHaveLength(0)
    await expect(store.get('top-up')).resolves.toBeUndefined()
  })

  test('recovers a delivery a payment already spent from its destination transaction', async () => {
    const { route, source, destination, api } = setup({ quote: atParity })
    api.options.status = { status: 'success', txHashes: [fillHash] }
    const operations = memoryStore()
    const options = {
      from: tempoOusdAccount(relayAccount.address),
      to: baseUsdcAccount(relayAccount.address),
      routes: [route],
      operations,
      pollIntervalMs: 1,
    }
    const client = source.client as unknown as {
      request(args: { method: string }): Promise<unknown>
    }
    const send = client.request
    vi.spyOn(client, 'request').mockImplementation(async (args) => {
      if (args.method === 'eth_sendRawTransaction') destination.state.balance = 10_000n
      return send(args)
    })
    await crossChainFunder(options).ensureBalance({
      minimum: 10_000n,
      target: 10_000n,
      operationId: 'top-up',
    })
    // A payment spent the delivery before the process recorded it.
    destination.state.balance = 0n
    destination.state.receiptTransfers.set(fillHash, [
      { token: options.to.asset, to: options.to.owner, value: 10_000n },
    ])
    await expect(
      crossChainFunder(options).recover('top-up', { deadlineMs: 5_000 }),
    ).resolves.toMatchObject({ status: 'acquired', reference: requestId })
    expect(source.sent).toHaveLength(1)
  })
})
