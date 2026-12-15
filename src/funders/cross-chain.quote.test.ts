import type { Address } from 'viem'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { baseUsdcAccount, tempoOusdAccount } from '../../test/fixtures/accounts.js'
import { InvalidConfigurationError, NoRouteError } from '../core/errors.js'
import { resolvePolicy } from '../core/policy.js'
import type {
  BoundedCrossChainQuote,
  CrossChainFunderOptions,
  CrossChainOperation,
  CrossChainOperationStore,
  CrossChainRequest,
  CrossChainRoute,
  EvmTokenAccount,
} from '../interfaces/cross-chain.js'
import type { FundContext, QuoteContext } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import { memoryStore } from '../stores/memory.js'
import { crossChainFunder } from './cross-chain.js'

const now = 1_800_000_000_000
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
})
afterEach(() => vi.useRealTimers())

const account: Address = '0x0000000000000000000000000000000000000001'
const gas: Address = '0x0000000000000000000000000000000000000000'
const ousd = {
  ...tempoOusdAccount(account),
  asset: '0x00000000000000000000000000000000000000aB' as Address,
}
const usdt: EvmTokenAccount = {
  ...ousd,
  asset: '0x00000000000000000000000000000000000000cD',
  currency: 'usd',
  decimals: 18,
}
const eur: EvmTokenAccount = {
  ...ousd,
  asset: '0x00000000000000000000000000000000000000eF',
  currency: 'EUR',
}
const to = baseUsdcAccount(account)
const requirement: PaymentRequirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: to.network,
  asset: to.asset,
  amount: 100n,
}
const signal = new AbortController().signal
const policy = resolvePolicy({ maxSlippageBps: 50 })
const quoteContext = (overrides: Partial<QuoteContext> = {}): QuoteContext => ({
  signal,
  policy,
  ...overrides,
})
const fundContext = (overrides: Partial<FundContext> = {}): FundContext => ({
  operationId: 'attempt',
  signal,
  policy,
  ...overrides,
})

/** A bounded quote of `amountIn` from the request's source, with gas in the native asset. */
function bounded(request: CrossChainRequest, amountIn: bigint): BoundedCrossChainQuote {
  return {
    amountIn,
    maxAmountIn: amountIn,
    amountOut: request.amountOut,
    minAmountOut: request.amountOut,
    reference: `quote-${request.from.asset}`,
    expiresAt: now + 60_000,
    fees: [
      {
        kind: 'gas',
        network: request.from.network,
        asset: gas,
        amount: 3n,
        includedInAmountIn: false,
      },
      {
        kind: 'provider',
        network: request.from.network,
        asset: request.from.asset,
        amount: 1n,
        includedInAmountIn: true,
      },
    ],
  }
}

function route(
  name: string,
  price: (request: CrossChainRequest) => bigint | undefined,
  extra: Partial<CrossChainRoute> = {},
): CrossChainRoute {
  return {
    name,
    quote: vi.fn((request: CrossChainRequest) => {
      const amountIn = price(request)
      if (amountIn === undefined) throw new Error(`${name} cannot quote`)
      return bounded(request, amountIn)
    }),
    submit: vi.fn(() => ({ reference: `${name}-transfer` })),
    status: vi.fn(() => ({ status: 'completed' as const })),
    ...extra,
  }
}

function store(extra: Partial<CrossChainOperationStore> = {}) {
  const entries = new Map<string, CrossChainOperation>()
  const operations: CrossChainOperationStore = {
    get: (id) => entries.get(id),
    list: () => ({ operations: [...entries.values()], errors: [] }),
    claim: (operation) => {
      if (entries.has(operation.id)) return false
      entries.set(operation.id, structuredClone(operation))
      return true
    },
    setReference: (id, reference) => {
      entries.set(id, { ...(entries.get(id) as CrossChainOperation), reference })
    },
    ...extra,
  }
  return { entries, operations }
}

function funder(options: Partial<CrossChainFunderOptions> = {}) {
  const state = store()
  let funded = false
  const balance = vi.fn(() => (funded ? 100n : 0n))
  const routes = options.routes ?? [route('relay', () => 101n)]
  for (const each of routes)
    (each as { status: unknown }).status = vi.fn(() => {
      funded = true
      return { status: 'completed' }
    })
  return {
    ...state,
    balance,
    funder: crossChainFunder({
      from: ousd,
      to,
      routes,
      balance,
      operations: state.operations,
      pollIntervalMs: 1,
      ...options,
    }),
  }
}

describe('several sources', () => {
  test.each<{
    name: string
    from: readonly EvmTokenAccount[]
    prices: Readonly<Record<string, bigint | undefined>>
    winner: EvmTokenAccount
  }>([
    {
      name: 'the cheapest same-currency source, scaled to common decimals',
      from: [ousd, usdt],
      prices: { [ousd.asset]: 102n, [usdt.asset]: 101n * 10n ** 12n },
      winner: usdt,
    },
    {
      name: 'the earlier source on a tie',
      from: [usdt, ousd],
      prices: { [ousd.asset]: 101n, [usdt.asset]: 101n * 10n ** 12n },
      winner: usdt,
    },
    {
      name: 'the first currency group over a cheaper quote in another currency',
      from: [ousd, eur],
      prices: { [ousd.asset]: 101n, [eur.asset]: 50n },
      winner: ousd,
    },
    {
      name: 'a later source when an earlier one cannot quote',
      from: [ousd, usdt],
      prices: { [ousd.asset]: undefined, [usdt.asset]: 101n * 10n ** 12n },
      winner: usdt,
    },
  ])('funds from $name', async ({ from, prices, winner }) => {
    const relay = route('relay', (request) => prices[request.from.asset])
    const f = funder({ from, routes: [relay] })
    const prepared = await f.funder.prepare(
      requirement,
      fundContext({ policy: resolvePolicy({ sameCurrencyOnly: false }) }),
    )
    expect(prepared?.funding).toMatchObject({ input: { asset: winner.asset } })
    expect(f.entries.get('attempt')?.request.from).toStrictEqual(winner)
    expect(relay.quote).toHaveBeenCalledTimes(from.length)
  })

  test('quotes only same-currency sources when policy requires it', async () => {
    const relay = route('relay', () => 101n)
    const f = funder({ from: [eur, ousd], routes: [relay] })
    await f.funder.prepare(
      requirement,
      fundContext({ policy: resolvePolicy({ sameCurrencyOnly: true }) }),
    )
    expect(relay.quote).toHaveBeenCalledOnce()
    expect(vi.mocked(relay.quote).mock.calls[0]?.[0].from).toStrictEqual(ousd)
  })

  test('refuses when no source has the destination currency under that policy', async () => {
    const f = funder({ from: [eur] })
    await expect(
      f.funder.prepare(
        requirement,
        fundContext({ policy: resolvePolicy({ sameCurrencyOnly: true }) }),
      ),
    ).rejects.toStrictEqual(
      new NoRouteError('Cross-chain source and destination currencies do not match'),
    )
  })

  test('recovers an operation funded from any configured source', async () => {
    const f = funder({
      from: [ousd, usdt],
      routes: [route('relay', (r) => (r.from.asset === ousd.asset ? 101n : 200n * 10n ** 12n))],
    })
    await f.funder.prepare(requirement, fundContext())
    await expect(f.funder.recover('attempt')).resolves.toMatchObject({
      input: { asset: ousd.asset },
    })
  })

  test.each<[string, CrossChainFunderOptions['from'], string]>([
    ['no sources', [], 'At least one cross-chain source account is required'],
    [
      'a repeated source',
      [ousd, { ...ousd, owner: account }],
      'Cross-chain source accounts must be distinct',
    ],
  ])('rejects %s', (_name, from, message) => {
    expect(() => funder({ from })).toThrow(new InvalidConfigurationError(message))
  })
})

describe('quote', () => {
  test('ranks every route and source without claiming an operation', async () => {
    const f = funder({
      from: [ousd, usdt],
      routes: [
        route('relay', (r) => (r.from.asset === ousd.asset ? 102n : 100n * 10n ** 12n + 1n)),
        route('stargate', (r) => (r.from.asset === ousd.asset ? 101n : undefined)),
      ],
    })
    const quotes = await f.funder.quote(requirement, quoteContext())
    expect(quotes.map(({ route, maxDebit }) => [route, maxDebit[0]?.asset])).toStrictEqual([
      ['relay', usdt.asset],
      ['stargate', ousd.asset],
      ['relay', ousd.asset],
    ])
    expect(quotes[2]).toStrictEqual({
      route: 'relay',
      maxDebit: [
        { network: ousd.network, asset: ousd.asset, amount: 102n },
        { network: ousd.network, asset: gas, amount: 3n },
      ],
      fees: [
        { network: ousd.network, asset: gas, amount: 3n },
        { network: ousd.network, asset: ousd.asset, amount: 1n },
      ],
      expiresAt: now + 60_000,
    })
    expect(f.entries.size).toBe(0)
    expect(Object.isFrozen(quotes[0])).toBe(true)
  })

  test('uses a fresh operation ID per quote and bounds expiry by the deadline', async () => {
    const relay = route('relay', () => 101n)
    const f = funder({ routes: [relay] })
    const [first] = await f.funder.quote(
      requirement,
      quoteContext({ policy: resolvePolicy({ deadlineMs: 10_000 }) }),
    )
    await f.funder.quote(requirement, quoteContext())
    const ids = vi.mocked(relay.quote).mock.calls.map(([request]) => request.operationId)
    expect(ids[0]).toMatch(/^quote:/)
    expect(ids[0]).not.toBe(ids[1])
    expect(first?.expiresAt).toBe(now + 10_000)
  })

  test('reports an estimate by its input, and keeps quotes over a funding ceiling', async () => {
    const estimate = route('estimate', () => 101n, {
      executionMode: 'providerManaged',
      quote: (request: CrossChainRequest) => ({
        amountIn: 101n,
        amountOut: request.amountOut,
        minAmountOut: request.amountOut,
        reference: 'estimate',
        expiresAt: now + 60_000,
      }),
    })
    const f = funder({ routes: [estimate, route('relay', () => 101n)] })
    await expect(f.funder.quote(requirement, quoteContext())).resolves.toMatchObject([
      { route: 'estimate', maxDebit: [{ asset: ousd.asset, amount: 101n }], fees: [] },
      { route: 'relay' },
    ])
    const capped = resolvePolicy({
      maxFundingSpend: [{ network: ousd.network, asset: ousd.asset, amount: 1n }],
    })
    await expect(
      f.funder.quote(requirement, quoteContext({ policy: capped })),
    ).resolves.toMatchObject([{ route: 'relay', maxDebit: [{ amount: 101n }, { amount: 3n }] }])
  })

  test.each<[string, Partial<QuoteContext>, PaymentRequirement, EvmTokenAccount]>([
    ['another destination', {}, { ...requirement, asset: ousd.asset }, ousd],
    [
      'no same-currency source',
      { policy: resolvePolicy({ sameCurrencyOnly: true }) },
      requirement,
      eur,
    ],
  ])(
    'returns nothing for %s without reading the balance',
    async (_name, context, payment, from) => {
      const f = funder({ from: [from] })
      await expect(f.funder.quote(payment, quoteContext(context))).resolves.toStrictEqual([])
      expect(f.balance).not.toHaveBeenCalled()
    },
  )

  test('quotes only the shortfall the destination does not already hold', async () => {
    const relay = route('relay', () => 61n)
    const f = funder({ routes: [relay], balance: () => 40n })
    await expect(f.funder.quote(requirement, quoteContext())).resolves.toMatchObject([
      { route: 'relay' },
    ])
    expect(vi.mocked(relay.quote).mock.calls.map(([request]) => request.amountOut)).toStrictEqual([
      60n,
    ])
  })

  test('drops a quote that expires at the moment it is ranked', async () => {
    const expiring = route('expiring', () => 101n, {
      quote: (request: CrossChainRequest) => ({ ...bounded(request, 101n), expiresAt: now }),
    })
    const f = funder({ routes: [expiring] })
    await expect(f.funder.quote(requirement, quoteContext())).resolves.toStrictEqual([])
  })

  test('ranks routes by cost within each currency group, in source order', async () => {
    const f = funder({
      from: [ousd, eur],
      routes: [route('expensive', () => 102n), route('cheap', () => 101n)],
    })
    const quotes = await f.funder.quote(
      requirement,
      quoteContext({ policy: resolvePolicy({ sameCurrencyOnly: false }) }),
    )
    expect(quotes.map(({ route, maxDebit }) => [route, maxDebit[0]?.asset])).toStrictEqual([
      ['cheap', ousd.asset],
      ['expensive', ousd.asset],
      ['cheap', eur.asset],
      ['expensive', eur.asset],
    ])
  })

  test('returns an empty debit when the destination already holds the payment', async () => {
    const f = funder({ balance: () => 100n })
    await expect(f.funder.quote(requirement, quoteContext())).resolves.toStrictEqual([
      { route: 'cross-chain', maxDebit: [] },
    ])
  })

  test('rejects a payer that is not the destination account', async () => {
    const f = funder()
    await expect(
      f.funder.quote(
        requirement,
        quoteContext({ payer: '0x0000000000000000000000000000000000000002' }),
      ),
    ).rejects.toStrictEqual(
      new InvalidConfigurationError('Cross-chain destination account is not the payer'),
    )
  })

  test('rejects a cancelled quote', async () => {
    const controller = new AbortController()
    controller.abort(new Error('stop'))
    await expect(
      funder().funder.quote(requirement, quoteContext({ signal: controller.signal })),
    ).rejects.toThrow('stop')
  })
})

describe('metadata and completion', () => {
  test.each<[string, CrossChainFunderOptions['metadata'], unknown]>([
    ['an object', { order: 'o-1' }, { order: 'o-1' }],
    ['a function', ({ operationId }) => ({ operationId }), { operationId: 'attempt' }],
    ['a function returning nothing', () => undefined, undefined],
    ['no metadata', undefined, undefined],
  ])('saves %s with the operation', async (_name, metadata, saved) => {
    const f = funder({ metadata })
    await f.funder.prepare(requirement, fundContext())
    expect(f.entries.get('attempt')?.metadata).toStrictEqual(saved)
  })

  test('saves replenishment metadata', async () => {
    const f = funder()
    await f.funder.ensureBalance({
      minimum: 1n,
      target: 100n,
      operationId: 'top-up',
      metadata: { why: 'top-up' },
    })
    expect(f.entries.get('top-up')?.metadata).toStrictEqual({ why: 'top-up' })
  })

  test.each<[string, () => unknown]>([
    ['invalid metadata', () => funder({ metadata: { bad: 1n } as never })],
    [
      'invalid metadata from a function',
      () => funder({ metadata: () => 'order' as never }).funder.prepare(requirement, fundContext()),
    ],
  ])('rejects %s before quoting', async (_name, work) => {
    const error = await Promise.resolve()
      .then(work)
      .catch((failure: unknown) => failure)
    expect(error).toStrictEqual(
      new InvalidConfigurationError('Cross-chain operation metadata is invalid'),
    )
    expect((error as Error).cause).toBeDefined()
  })

  test.each<[string, Partial<CrossChainOperationStore>['complete']]>([
    ['records', vi.fn()],
    [
      'ignores a store that fails to record',
      vi.fn(() => {
        throw new Error('disk full')
      }),
    ],
  ])('%s a settled operation as complete', async (_name, complete) => {
    const state = store({ complete })
    let funded = false
    const relay = route('relay', () => 101n, {
      status: () => {
        funded = true
        return { status: 'completed' }
      },
    })
    const f = crossChainFunder({
      from: ousd,
      to,
      routes: [relay],
      balance: () => (funded ? 100n : 0n),
      operations: state.operations,
      pollIntervalMs: 1,
    })
    await expect(f.prepare(requirement, fundContext())).resolves.toMatchObject({
      funding: { status: 'acquired' },
    })
    await expect(f.recover('attempt')).resolves.toMatchObject({ status: 'acquired' })
    expect(complete).toHaveBeenCalledTimes(2)
    expect(complete).toHaveBeenCalledWith('attempt')
  })

  test.each([
    { name: 'a recording store', persistent: false },
    { name: 'a memory store, which prunes it afterwards', persistent: true },
  ])(
    'records a recovered operation that saved no submission reference in $name',
    async ({ persistent }) => {
      const complete = vi.fn()
      const state = store({ complete })
      const operations = persistent ? memoryStore() : state.operations
      const f = crossChainFunder({
        from: ousd,
        to,
        routes: [route('relay', () => 101n)],
        balance: () => 100n,
        operations,
        pollIntervalMs: 1,
      })
      const request = {
        amountOut: 100n,
        deadlineAt: now + 60_000,
        from: ousd,
        maxSlippageBps: 50,
        operationId: 'attempt',
        to,
      }
      await operations.claim({
        id: 'attempt',
        route: 'relay',
        requirementKey: 'key',
        request,
        quote: bounded({ ...request, signal }, 101n),
      })
      await expect(f.recover('attempt')).resolves.toMatchObject({ status: 'acquired' })
      if (!persistent) {
        expect(complete).toHaveBeenCalledWith('attempt')
        return
      }
      const completed = await operations.get('attempt')
      expect(completed?.reference).toBeUndefined()
      expect(completed?.completedAt).toEqual(expect.any(Number))
      expect(await operations.prune?.({ completedBefore: new Date(Date.now() + 1) })).toEqual([
        'attempt',
      ])
    },
  )
})
