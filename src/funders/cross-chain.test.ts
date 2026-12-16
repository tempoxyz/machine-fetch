import fc from 'fast-check'
import type { Address } from 'viem'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { baseUsdcAccount, tempoOusdAccount } from '../../test/fixtures/accounts.js'
import { fundingState } from '../../test/fixtures/cross-chain.js'
import {
  FundingError,
  FundingLimitError,
  InvalidConfigurationError,
  NoRouteError,
} from '../core/errors.js'
import { addSlippage, resolvePolicy } from '../core/policy.js'
import { acquiredReceipt, availableReceipt } from '../core/receipt.js'
import { cheapestRefusal } from '../core/refusals.js'
import type {
  BoundedCrossChainQuote,
  CrossChainFee,
  CrossChainFunderOptions,
  CrossChainOperation,
  CrossChainOperationStore,
  CrossChainRequest,
  CrossChainRoute,
  EnsureBalanceOptions,
} from '../interfaces/cross-chain.js'
import type { FundContext } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import type { AssetAmount, ResolvedPaymentPolicy } from '../interfaces/policy.js'
import { crossChainFunder, OperationMismatchError } from './cross-chain.js'

const signal = new AbortController().signal
const account: Address = '0x0000000000000000000000000000000000000001'
const ousd: Address = '0x00000000000000000000000000000000000000aB'
/** The source asset with different letter case. */
const ousdUpper = '0x00000000000000000000000000000000000000AB'
const gas: Address = '0x0000000000000000000000000000000000000000'
const from = { ...tempoOusdAccount(account), asset: ousd }
const to = baseUsdcAccount(account)
const requirement: PaymentRequirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: to.network,
  asset: to.asset,
  amount: 100n,
}
const uncapped = resolvePolicy({ maxSlippageBps: 50 })
const capped = resolvePolicy({
  maxSlippageBps: 50,
  maxFundingSpend: [
    { network: from.network, asset: from.asset, amount: 105n },
    { network: from.network, asset: gas, amount: 3n },
  ],
})
const noRoute = new NoRouteError('No trusted cross-chain route can fund the payment')

const configuration = (message: string) => new InvalidConfigurationError(message)
const thrown = (work: () => unknown) => {
  try {
    work()
  } catch (error) {
    return error
  }
  throw new Error('Expected a synchronous failure')
}
const rejectionOf = (work: unknown) => Promise.resolve(work).catch((error: unknown) => error)
const context = (overrides: Partial<FundContext> = {}): FundContext => ({
  operationId: 'attempt',
  signal,
  policy: uncapped,
  ...overrides,
})

const gasFee = (amount: bigint): CrossChainFee => ({
  network: from.network,
  asset: gas,
  amount,
  kind: 'gas',
  includedInAmountIn: false,
})
const inputFee = (amount: bigint): CrossChainFee => ({
  network: from.network,
  asset: from.asset,
  amount,
  kind: 'provider',
  includedInAmountIn: true,
})

function quote(
  request: CrossChainRequest,
  overrides: Readonly<Record<string, unknown>> = {},
): BoundedCrossChainQuote {
  // Same-currency quotes cost the output at parity, plus slippage at most.
  return {
    amountIn: request.amountOut,
    maxAmountIn: addSlippage(request.amountOut, 50),
    amountOut: request.amountOut,
    minAmountOut: request.amountOut,
    reference: 'quote-id',
    expiresAt: request.deadlineAt,
    fees: [gasFee(3n), inputFee(1n)],
    ...overrides,
  } as BoundedCrossChainQuote
}

/** One route and an inspectable store; the destination is funded once the route completes. */
function setup(
  overrides: Partial<CrossChainRoute<BoundedCrossChainQuote>> = {},
  options: Partial<CrossChainFunderOptions> = {},
) {
  const entries = new Map<string, CrossChainOperation>()
  const store: CrossChainOperationStore = {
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
  }
  let balance = 0n
  const readBalance = vi.fn((_account: unknown) => balance)
  const quoted = vi.fn((request: CrossChainRequest) => quote(request))
  const submit = vi.fn(
    (_input: Readonly<{ quote: BoundedCrossChainQuote; request: CrossChainRequest }>) => ({
      reference: 'transfer-id',
    }),
  )
  const status = vi.fn((): ReturnType<CrossChainRoute['status']> => {
    balance = 100n
    return { status: 'completed' }
  })
  const route: CrossChainRoute<BoundedCrossChainQuote> = {
    name: 'relay',
    quote: quoted,
    submit,
    status,
    ...overrides,
  }
  const funder = crossChainFunder({
    from,
    to,
    routes: [route],
    balance: readBalance,
    operations: store,
    pollIntervalMs: 1,
    ...options,
  })
  return {
    funder,
    entries,
    store,
    balance: readBalance,
    quote: quoted,
    submit,
    status,
    setBalance: (amount: bigint) => {
      balance = amount
    },
  }
}

/** A route whose quote is fully specified by the test and whose execution always completes. */
function quoting(
  name: string,
  build: (request: CrossChainRequest) => unknown,
  extra: Partial<CrossChainRoute> = {},
): CrossChainRoute {
  return {
    name,
    quote: build as CrossChainRoute['quote'],
    submit: () => ({ reference: `${name}-transfer` }),
    status: () => ({ status: 'completed' }),
    ...extra,
  }
}

/** Funds once quoting is done: the first balance read is empty, later reads are funded. */
function fundedAfterQuote() {
  const balances = [0n]
  return () => balances.shift() ?? 100n
}

/** Matches a rejection exactly, including an absent cause, which toStrictEqual alone ignores. */
async function rejectsExactly(work: unknown, expected: unknown): Promise<void> {
  const error = await Promise.resolve(work).catch((failure: unknown) => failure)
  expect(error).toStrictEqual(expected)
  expect((error as Error).cause).toStrictEqual((expected as Error).cause)
}

afterEach(() => vi.useRealTimers())

describe('balance reader', () => {
  /** A route reading balances through `this`, like a class-based route. */
  function reading(name: string, amount: bigint | string) {
    return {
      ...quoting(name, quote),
      amount,
      balance(this: { amount: bigint }) {
        return this.amount
      },
    }
  }
  const prepare = (funder: ReturnType<typeof crossChainFunder>) =>
    funder.prepare(requirement, context())

  test('defaults to the first route that reads balances, bound to that route', async () => {
    const funder = crossChainFunder({
      ...fundingState(),
      from,
      to,
      routes: [
        quoting('first', quote, { balance: 'reader' } as never),
        reading('second', 100n),
        reading('third', 0n),
      ],
    })
    await expect(prepare(funder)).resolves.toMatchObject({ funding: { status: 'available' } })
  })

  test('prefers an explicit balance reader', async () => {
    const balance = vi.fn(() => 100n)
    const funder = crossChainFunder({
      ...fundingState(),
      from,
      to,
      routes: [reading('relay', 'unread')],
      balance,
    })
    await expect(prepare(funder)).resolves.toMatchObject({ funding: { status: 'available' } })
    expect(balance).toHaveBeenCalledWith(to)
  })

  test('requires a reader when no route has one', () => {
    expect(() =>
      crossChainFunder({ ...fundingState(), from, to, routes: [quoting('relay', quote)] }),
    ).toThrow(configuration('A destination balance reader is required'))
  })
})

describe('configuration', () => {
  const valid: CrossChainFunderOptions = {
    ...fundingState(),
    from,
    to,
    routes: [quoting('relay', quote)],
    balance: () => 0n,
  }
  const route = valid.routes[0] as CrossChainRoute
  const { quote: _quote, ...withoutQuote } = route
  const { submit: _submit, ...withoutSubmit } = route
  const { status: _status, ...withoutStatus } = route
  const methods = 'Cross-chain route relay must implement quote, submit, and status'

  const store = valid.operations
  const invalidStores = [
    undefined,
    null,
    'store',
    { ...store, get: undefined },
    { ...store, claim: undefined },
    { ...store, setReference: undefined },
  ]
  const invalidNames = [
    null,
    { ...route, name: '' },
    { ...route, name: ' ' },
    { ...route, name: 1 },
  ]

  test.each<{ name: string; options: Readonly<Record<string, unknown>>; error: Error }>([
    ...invalidStores.map((operations, index) => ({
      name: `operation store ${index}`,
      options: { operations },
      error: configuration('A durable operation store is required'),
    })),
    {
      name: 'missing balance reader',
      options: { balance: undefined },
      error: configuration('A destination balance reader is required'),
    },
    ...[0, -1, Number.NaN, Number.POSITIVE_INFINITY].map((pollIntervalMs) => ({
      name: `poll interval ${pollIntervalMs}`,
      options: { pollIntervalMs },
      error: configuration('pollIntervalMs must be positive'),
    })),
    ...[[], undefined, {}].map((routes, index) => ({
      name: `routes ${index}`,
      options: { routes },
      error: configuration('At least one trusted cross-chain route is required'),
    })),
    ...[0, 86_400_001, 1.5, Number.NaN, '300000'].map((deadlineMs) => ({
      name: `deadline ${deadlineMs}`,
      options: { deadlineMs },
      error: configuration('deadlineMs must be an integer from 1 to 86400000'),
    })),
    ...[20, undefined].map((deadlineSeconds) => ({
      name: `the renamed deadlineSeconds ${deadlineSeconds}`,
      options: { deadlineSeconds },
      error: configuration(
        'deadlineSeconds was renamed deadlineMs; pass the duration in milliseconds',
      ),
    })),
    {
      name: "the renamed 'provider-managed' execution mode",
      options: { routes: [{ ...route, executionMode: 'provider-managed' }] },
      error: configuration(
        "Cross-chain route relay executionMode 'provider-managed' was renamed 'providerManaged'",
      ),
    },
    ...['estimate', null, 1].map((executionMode) => ({
      name: `execution mode ${executionMode}`,
      options: { routes: [{ ...route, executionMode }] },
      error: configuration(
        'Cross-chain route relay executionMode must be bounded or providerManaged',
      ),
    })),
    {
      name: 'zero concurrency',
      options: { concurrency: 0 },
      error: configuration('concurrency must be a positive integer'),
    },
    {
      name: 'zero timeout',
      options: { timeoutMs: 0 },
      error: configuration('timeoutMs must be a positive number'),
    },
    ...invalidNames.map((invalid, index) => ({
      name: `route name ${index}`,
      options: { routes: [invalid] },
      error: configuration('Cross-chain route name must be a non-empty string'),
    })),
    {
      name: 'duplicate route',
      options: { routes: [route, route] },
      error: configuration('Duplicate cross-chain route: relay'),
    },
    ...[withoutQuote, withoutSubmit, withoutStatus].map((invalid, index) => ({
      name: `route methods ${index}`,
      options: { routes: [invalid] },
      error: configuration(methods),
    })),
    ...[
      undefined,
      { ...from, chainId: 0 },
      { ...from, chainId: -1 },
      { ...from, chainId: 1.5 },
    ].map((invalid, index) => ({
      name: `source chain ${index}`,
      options: { from: invalid },
      error: configuration('Funding account chainId must be a positive safe integer'),
    })),
    {
      name: 'destination chain',
      options: { to: { ...to, chainId: 0 } },
      error: configuration('Funding account chainId must be a positive safe integer'),
    },
    {
      name: 'source network',
      options: { from: { ...from, network: 'eip155:1' } },
      error: configuration('Funding account network must match chainId'),
    },
    ...[
      { ...from, owner: 'invalid' },
      { ...from, asset: 'invalid' },
    ].map((invalid, index) => ({
      name: `source address ${index}`,
      options: { from: invalid },
      error: configuration('Funding account and asset must be EVM addresses'),
    })),
    ...[' ', 1].map((currency) => ({
      name: `source currency ${currency}`,
      options: { from: { ...from, currency } },
      error: configuration('Funding account currency must be a non-empty string'),
    })),
    {
      name: 'source decimals',
      options: { from: { ...from, decimals: 256 } },
      error: configuration('Funding account decimals must be an integer from 0 to 255'),
    },
  ])('rejects invalid options: $name', ({ options, error }) => {
    expect(
      thrown(() => crossChainFunder({ ...valid, ...options } as CrossChainFunderOptions)),
    ).toStrictEqual(error)
  })

  test('snapshots routes and accounts at construction, keeping route methods bound', async () => {
    class Route {
      readonly name = 'relay'
      readonly reference = 'bound-transfer'
      quote(request: CrossChainRequest) {
        return quote(request)
      }
      submit() {
        return { reference: this.reference }
      }
      status() {
        return { status: 'completed' as const }
      }
    }
    const routes = [new Route()]
    const source = { ...from }
    const funder = crossChainFunder({
      ...fundingState(),
      from: source,
      to,
      routes,
      balance: fundedAfterQuote(),
    })
    routes.length = 0
    source.chainId = 1
    await expect(funder.prepare(requirement, context())).resolves.toMatchObject({
      funding: { route: 'relay', reference: 'bound-transfer', input: { network: from.network } },
    })
  })
})

describe('payment resolution', () => {
  test('resolves only its configured destination and fills trusted metadata', () => {
    const { funder } = setup()
    expect(funder).toMatchObject({ name: 'cross-chain', enforcesFundingSpend: true })
    expect(Object.isFrozen(funder)).toBe(true)
    for (const asset of [to.asset, to.asset.toLowerCase()]) {
      const resolved = funder.resolve?.({ ...requirement, asset })
      expect(resolved).toStrictEqual({
        requirement: { ...requirement, asset: to.asset, currency: 'USD', decimals: 6 },
        trusted: ['currency', 'decimals'],
      })
      expect(Object.isFrozen(resolved)).toBe(true)
      expect(Object.isFrozen((resolved as { requirement: object }).requirement)).toBe(true)
    }
    expect(funder.resolve?.({ ...requirement, network: 'eip155:1' })).toBeUndefined()
    expect(funder.resolve?.({ ...requirement, asset: ousd })).toBeUndefined()
  })

  test.each<{ name: string; payment: PaymentRequirement; policy?: ResolvedPaymentPolicy }>([
    { name: 'another asset', payment: { ...requirement, asset: ousd } },
    { name: 'another network', payment: { ...requirement, network: 'eip155:1' } },
  ])('rejects preparing $name', async ({ payment }) => {
    const f = setup()
    await rejectsExactly(
      f.funder.prepare(payment, context()),
      configuration('Cross-chain destination does not match the selected payment'),
    )
    expect(f.balance).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'another account', payer: '0x0000000000000000000000000000000000000002' },
    { name: 'a non-EVM payer', payer: 'payer' },
  ])('rejects a payment signed by $name before any funding work', async ({ payer }) => {
    const f = setup()
    await rejectsExactly(
      f.funder.prepare(requirement, context({ payer })),
      configuration('Cross-chain destination account is not the payer'),
    )
    expect(f.balance).not.toHaveBeenCalled()
    expect(f.quote).not.toHaveBeenCalled()
    expect(f.entries.size).toBe(0)
  })

  test.each([
    { name: 'the destination account', payer: account },
    { name: 'its lowercase spelling', payer: account.toLowerCase() },
  ])('funds a payment signed by $name', async ({ payer }) => {
    const f = setup()
    await expect(f.funder.prepare(requirement, context({ payer }))).resolves.toMatchObject({
      funding: { status: 'acquired' },
    })
  })

  test('requires matching currencies unless the policy allows conversion', async () => {
    const f = setup({}, { from: { ...from, currency: 'EUR' } })
    await rejectsExactly(
      f.funder.prepare(requirement, context()),
      new NoRouteError('Cross-chain source and destination currencies do not match'),
    )
    expect(f.balance).not.toHaveBeenCalled()
    const policy = resolvePolicy({ sameCurrencyOnly: false })
    await expect(f.funder.prepare(requirement, context({ policy }))).resolves.toMatchObject({
      funding: { status: 'acquired' },
    })
    const lowercase = setup({}, { from: { ...from, currency: 'usd' } })
    await expect(lowercase.funder.prepare(requirement, context())).resolves.toMatchObject({
      funding: { status: 'acquired' },
    })
  })

  test.each(['', ' ', 1 as unknown as string])(
    'rejects an invalid operation ID %# before any funding work',
    async (operationId) => {
      const f = setup()
      const get = vi.spyOn(f.store, 'get')
      await rejectsExactly(
        f.funder.prepare(requirement, context({ operationId })),
        configuration('Cross-chain operation ID must be a non-empty string'),
      )
      expect(get).not.toHaveBeenCalled()
      expect(f.balance).not.toHaveBeenCalled()
    },
  )

  test('rejects an already-cancelled preparation before reading storage', async () => {
    const f = setup()
    const get = vi.spyOn(f.store, 'get')
    const cause = new Error('cancelled')
    await expect(
      f.funder.prepare(requirement, context({ signal: AbortSignal.abort(cause) })),
    ).rejects.toBe(cause)
    expect(get).not.toHaveBeenCalled()
  })
})

describe('receipts and operation identity', () => {
  test('reports an available balance without quoting', async () => {
    const f = setup()
    f.setBalance(150n)
    const prepared = await f.funder.prepare(requirement, context())
    expect(prepared).toStrictEqual({ funding: availableReceipt(to.network, to.asset, 100n) })
    expect(Object.isFrozen(prepared)).toBe(true)
    expect(f.quote).not.toHaveBeenCalled()
    expect(f.entries.size).toBe(0)
  })

  test.each([
    { name: 'without a reported spend', status: { status: 'completed' as const }, amount: {} },
    {
      name: 'with a reported spend',
      status: { status: 'completed' as const, amountIn: 59n },
      amount: { amount: 59n },
    },
  ])('acquires the shortfall $name under the operation ID', async ({ status, amount }) => {
    const f = setup()
    f.setBalance(40n)
    f.status.mockImplementation(() => {
      f.setBalance(100n)
      return status
    })
    const prepared = await f.funder.prepare(requirement, context({ operationId: 'attempt-1' }))
    expect(prepared).toStrictEqual({
      funding: acquiredReceipt({
        route: 'relay',
        input: { network: from.network, asset: from.asset, quotedAmount: 60n, ...amount },
        output: { network: to.network, asset: to.asset, amount: 60n },
        reference: 'transfer-id',
      }),
    })
    expect(Object.isFrozen(prepared)).toBe(true)
    const quoted = f.quote.mock.calls[0]?.[0] as CrossChainRequest
    const { signal: _signal, ...saved } = quoted
    expect(saved).toStrictEqual({
      amountOut: 60n,
      deadlineAt: expect.any(Number),
      from,
      maxSlippageBps: 50,
      operationId: 'attempt-1',
      to,
    })
    expect(f.submit.mock.calls[0]?.[0].request).toMatchObject(saved)
    expect(f.entries.get('attempt-1')).toStrictEqual({
      id: 'attempt-1',
      route: 'relay',
      requirementKey: JSON.stringify([
        'x402',
        'exact',
        'charge',
        to.network,
        to.asset.toLowerCase(),
        '100',
        null,
        null,
      ]),
      request: saved,
      quote: quote(quoted),
      reference: 'transfer-id',
    })
  })

  test.each([
    {
      name: 'an explicit policy deadline',
      policy: { deadlineMs: 7_000 },
      options: {},
      ms: 7_000,
    },
    {
      name: 'an explicit policy deadline over its own',
      policy: { deadlineMs: 30_000 },
      options: { deadlineMs: 60_000 },
      ms: 30_000,
    },
    { name: 'its 300-second default when policy sets none', policy: {}, options: {}, ms: 300_000 },
    {
      name: 'its configured deadline when policy sets none',
      policy: {},
      options: { deadlineMs: 60_000 },
      ms: 60_000,
    },
  ])('bounds funding by $name', async ({ policy, options, ms }) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-01T00:00:00Z'))
    const f = setup({}, options)
    await f.funder.prepare(requirement, context({ policy: resolvePolicy(policy) }))
    expect(f.quote.mock.calls[0]?.[0].deadlineAt).toBe(Date.now() + ms)
  })

  test.each([
    { options: {}, ms: 300_000 },
    { options: { deadlineMs: 60_000 }, ms: 60_000 },
  ])('declares a default deadline of $ms ms', ({ options, ms }) => {
    expect(setup({}, options).funder.defaultDeadlineMs).toBe(ms)
  })

  test('keys operations by every payment term, normalizing EVM identifiers', async () => {
    const f = setup()
    const recipient = '0x00000000000000000000000000000000000000Ab'
    const terms = { ...requirement, recipient, resource: 'https://api.example/paid' }
    await f.funder.prepare(terms, context())
    expect(f.entries.get('attempt')?.requirementKey).toBe(
      JSON.stringify([
        'x402',
        'exact',
        'charge',
        to.network,
        to.asset.toLowerCase(),
        '100',
        recipient.toLowerCase(),
        'https://api.example/paid',
      ]),
    )
    await expect(
      f.funder.prepare(
        { ...terms, asset: to.asset.toLowerCase(), recipient: recipient.toLowerCase() },
        context(),
      ),
    ).resolves.toMatchObject({ funding: { status: 'acquired' } })
    expect(f.submit).toHaveBeenCalledOnce()
  })

  test.each<{ name: string; changes: Partial<PaymentRequirement> }>([
    { name: 'protocol', changes: { protocol: 'mpp' } },
    { name: 'method', changes: { method: 'tempo' } },
    { name: 'intent', changes: { intent: 'session' } },
    { name: 'amount', changes: { amount: 101n } },
    { name: 'recipient', changes: { recipient: account } },
    { name: 'resource', changes: { resource: 'https://api.example/other' } },
  ])('rejects reusing an attempt for another $name', async ({ changes }) => {
    const f = setup()
    await f.funder.prepare(requirement, context())
    f.status.mockClear()
    const error = await rejectionOf(f.funder.prepare({ ...requirement, ...changes }, context()))
    expect(error).toBeInstanceOf(OperationMismatchError)
    expect(error).toMatchObject({
      name: 'CrossChainFunder.OperationMismatchError',
      shortMessage: 'Operation ID attempt belongs to a different funding intent',
      hint: 'Reconcile `error.operation.id` with `recover`, then retry under a new operation ID.',
      docsUrl:
        'https://github.com/tempoxyz/machine-fetch/blob/main/docs/API.md#class-crosschainfunderoperationmismatcherror',
      operation: f.entries.get('attempt'),
      status: { status: 'completed' },
    })
    expect(f.status).toHaveBeenCalledOnce()
    expect(f.status).toHaveBeenCalledWith(f.entries.get('attempt'), {
      signal: expect.any(AbortSignal),
    })
    expect(f.submit).toHaveBeenCalledOnce()
  })

  test.each<{ name: string; status: () => unknown }>([
    {
      name: 'a status read that rejects',
      status: () => {
        throw new Error('offline')
      },
    },
    { name: 'a malformed status', status: () => 'completed' },
  ])('reports no status after $name', async ({ status }) => {
    const f = setup()
    await f.funder.prepare(requirement, context())
    f.status.mockImplementation(status as never)
    const error = await rejectionOf(f.funder.prepare({ ...requirement, amount: 101n }, context()))
    expect(error).toMatchObject({ operation: { id: 'attempt' }, status: undefined })
  })

  test('reports no status when the saved route is no longer configured', async () => {
    const f = setup()
    await f.funder.prepare(requirement, context())
    const other = crossChainFunder({
      from,
      to,
      routes: [quoting('other', (request) => quote(request))],
      balance: () => 0n,
      operations: f.store,
    })
    const error = await rejectionOf(other.prepare({ ...requirement, amount: 101n }, context()))
    expect(error).toMatchObject({ operation: { route: 'relay' }, status: undefined })
  })
})

test('removes its cancellation listener from the caller signal once funding settles', async () => {
  const f = setup()
  const controller = new AbortController()
  const add = vi.spyOn(controller.signal, 'addEventListener')
  const remove = vi.spyOn(controller.signal, 'removeEventListener')
  await expect(
    f.funder.prepare(requirement, context({ signal: controller.signal })),
  ).resolves.toMatchObject({ funding: { status: 'acquired' } })
  expect(add).toHaveBeenCalled()
  expect(remove.mock.calls.map(([type, listener]) => [type, listener])).toStrictEqual(
    add.mock.calls.map(([type, listener]) => [type, listener]),
  )
})

describe('quote selection', () => {
  test('isolates quote failures and submits the cheapest valid route', async () => {
    const submit = vi.fn(() => ({ reference: 'fill' }))
    const funder = crossChainFunder({
      ...fundingState(),
      from,
      to,
      routes: [
        quoting('offline', () => Promise.reject(new Error('offline'))),
        quoting('expensive', (request) => quote(request, { amountIn: 60n, maxAmountIn: 60n })),
        quoting('cheap', (request) => quote(request, { amountIn: 40n, maxAmountIn: 40n }), {
          submit,
        }),
      ],
      balance: fundedAfterQuote(),
    })
    await expect(funder.prepare(requirement, context())).resolves.toMatchObject({
      funding: { route: 'cheap', reference: 'fill', input: { quotedAmount: 40n } },
    })
    expect(submit).toHaveBeenCalledOnce()
  })

  const providerFee = (amount: bigint, changes: Partial<CrossChainFee> = {}): CrossChainFee => ({
    network: from.network,
    asset: from.asset,
    amount,
    kind: 'provider',
    includedInAmountIn: false,
    ...changes,
  })
  test.each<{
    name: string
    fees?: readonly CrossChainFee[] | undefined
    executionMode?: 'providerManaged'
    first?: 'flat' | 'fee'
    selected: 'flat' | 'fee'
  }>([
    { name: 'a provider fee outside its input', fees: [providerFee(6n)], selected: 'flat' },
    {
      name: 'a provider fee outside its input, listed first',
      fees: [providerFee(6n)],
      first: 'fee',
      selected: 'flat',
    },
    {
      name: 'a provider fee still below the other input',
      fees: [providerFee(4n)],
      selected: 'fee',
    },
    {
      name: 'provider fees summing above the other input',
      fees: [providerFee(3n), providerFee(3n)],
      selected: 'flat',
    },
    {
      name: 'a provider fee in the source asset in another letter case',
      fees: [providerFee(6n, { asset: ousdUpper })],
      selected: 'flat',
    },
    { name: 'an equal total, listed first', fees: [providerFee(5n)], selected: 'flat' },
    {
      name: 'an equal total, listed second',
      fees: [providerFee(5n)],
      first: 'fee',
      selected: 'fee',
    },
    {
      name: 'a provider fee already in its input',
      fees: [providerFee(6n, { includedInAmountIn: true })],
      selected: 'fee',
    },
    {
      name: 'a gas fee, which is a maximum',
      fees: [providerFee(6n, { kind: 'gas' })],
      selected: 'fee',
    },
    {
      name: 'a provider fee in another asset',
      fees: [providerFee(6n, { asset: gas })],
      selected: 'fee',
    },
    {
      name: 'a provider-managed estimate without fees',
      fees: undefined,
      executionMode: 'providerManaged',
      selected: 'fee',
    },
    {
      name: 'a provider-managed estimate with a provider fee',
      fees: [providerFee(6n)],
      executionMode: 'providerManaged',
      selected: 'flat',
    },
  ])(
    'ranks by input plus source provider fees: $name',
    async ({ fees, executionMode, first = 'flat', selected }) => {
      const submitted: string[] = []
      const route = (name: 'flat' | 'fee') =>
        quoting(
          name,
          (request) =>
            name === 'flat'
              ? quote(request, { amountIn: 100n, maxAmountIn: 100n, fees: [] })
              : quote(request, { amountIn: 95n, maxAmountIn: 95n, fees }),
          {
            ...(name === 'fee' && executionMode ? { executionMode } : {}),
            submit: () => {
              submitted.push(name)
              return { reference: name }
            },
          },
        )
      const funder = crossChainFunder({
        ...fundingState(),
        from,
        to,
        routes: first === 'flat' ? [route('flat'), route('fee')] : [route('fee'), route('flat')],
        balance: fundedAfterQuote(),
      })
      await funder.prepare(requirement, context())
      expect(submitted).toEqual([selected])
    },
  )

  test('submits the first cheapest route for any quote order', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.bigInt({ min: 1n, max: 3n }), { minLength: 1, maxLength: 5 }),
        async (amounts) => {
          const submitted: string[] = []
          const funder = crossChainFunder({
            ...fundingState(),
            from,
            to,
            routes: amounts.map((amountIn, index) =>
              quoting(
                `route-${index}`,
                (request) => quote(request, { amountIn, maxAmountIn: amountIn, fees: [] }),
                {
                  submit: () => {
                    submitted.push(`route-${index}`)
                    return { reference: `route-${index}` }
                  },
                },
              ),
            ),
            balance: fundedAfterQuote(),
          })
          await funder.prepare(requirement, context())
          const cheapest = amounts.reduce((min, amount) => (amount < min ? amount : min))
          expect(submitted).toEqual([`route-${amounts.indexOf(cheapest)}`])
        },
      ),
      { numRuns: 50 },
    )
  })

  test.each([
    {
      name: 'rejection',
      quote: () => Promise.reject(new Error('relay offline')),
      cause: new Error('relay offline'),
    },
    {
      name: 'timeout',
      quote: () => new Promise<never>(() => undefined),
      cause: new FundingError('Cross-chain route offline quote timed out'),
    },
  ])('preserves the only route quote $name as the cause', async ({ quote, cause }) => {
    vi.useFakeTimers()
    const funder = crossChainFunder({
      ...fundingState(),
      from,
      to,
      routes: [quoting('offline', quote)],
      timeoutMs: 1_000,
      balance: () => 0n,
    })
    const failure = rejectionOf(funder.prepare(requirement, context()))
    await vi.advanceTimersByTimeAsync(1_000)
    const error = await failure
    expect(error).toStrictEqual(noRoute)
    expect((error as Error).cause).toStrictEqual(cause)
  })

  test('collects multiple route quote failures', async () => {
    const one = new Error('one')
    const two = new Error('two')
    const funder = crossChainFunder({
      ...fundingState(),
      from,
      to,
      routes: [
        quoting('one', () => Promise.reject(one)),
        quoting('two', () => Promise.reject(two)),
      ],
      balance: () => 0n,
    })
    const error = await rejectionOf(funder.prepare(requirement, context()))
    expect(error).toStrictEqual(noRoute)
    expect((error as Error).cause).toStrictEqual(
      new AggregateError([one, two], 'Cross-chain quote failures'),
    )
  })

  test('bounds concurrent route quotes, with a default of four', async () => {
    for (const { concurrency, expected } of [
      { concurrency: 2, expected: 2 },
      { concurrency: undefined, expected: 4 },
    ]) {
      let active = 0
      let maximum = 0
      const releases: (() => void)[] = []
      const funder = crossChainFunder({
        ...fundingState(),
        from,
        to,
        routes: Array.from({ length: 6 }, (_, index) =>
          quoting(`relay-${index}`, async (request) => {
            active++
            maximum = Math.max(maximum, active)
            await new Promise<void>((resolve) => releases.push(resolve))
            active--
            return quote(request)
          }),
        ),
        ...(concurrency === undefined ? {} : { concurrency }),
        balance: fundedAfterQuote(),
      })
      const preparation = funder.prepare(requirement, context())
      for (let released = 0; released < 6; released++) {
        await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0))
        releases.shift()?.()
      }
      await expect(preparation).resolves.toMatchObject({ funding: { route: 'relay-0' } })
      expect(maximum).toBe(expected)
    }
  })

  test('drops quotes that expire while slower routes finish', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-02T18:00:00Z'))
    const expiring = vi.fn(() => ({ reference: 'expired' }))
    const live = vi.fn(() => ({ reference: 'live' }))
    const funder = crossChainFunder({
      ...fundingState(),
      from,
      to,
      routes: [
        quoting(
          'expiring',
          (request) =>
            quote(request, { amountIn: 1n, maxAmountIn: 1n, expiresAt: 1_788_372_001_000 }),
          { submit: expiring },
        ),
        quoting(
          'slow-live',
          async (request) => {
            await new Promise((resolve) => setTimeout(resolve, 1_500))
            return quote(request)
          },
          { submit: live },
        ),
      ],
      balance: fundedAfterQuote(),
    })
    const preparation = funder.prepare(requirement, context())
    await vi.advanceTimersByTimeAsync(1_500)
    await expect(preparation).resolves.toMatchObject({ funding: { route: 'slow-live' } })
    expect(expiring).not.toHaveBeenCalled()
    expect(live).toHaveBeenCalledOnce()
  })

  test('times out one hung quote, at ten seconds by default, and still tries queued routes', async () => {
    for (const { timeoutMs, elapsed } of [
      { timeoutMs: 1_000, elapsed: 1_000 },
      { timeoutMs: undefined, elapsed: 10_000 },
    ]) {
      vi.useFakeTimers()
      const healthy = vi.fn(quote)
      const funder = crossChainFunder({
        ...fundingState(),
        from,
        to,
        routes: [quoting('hung', () => new Promise(() => undefined)), quoting('healthy', healthy)],
        concurrency: 1,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        balance: fundedAfterQuote(),
      })
      const preparation = funder.prepare(requirement, context())
      await vi.advanceTimersByTimeAsync(elapsed - 1)
      expect(healthy).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await expect(preparation).resolves.toMatchObject({ funding: { route: 'healthy' } })
      vi.useRealTimers()
    }
  })

  test('passes immutable request snapshots with a linked signal to routes', async () => {
    const outer = new AbortController()
    const inspected = vi.fn((request: CrossChainRequest) => {
      expect(Object.isFrozen(request)).toBe(true)
      expect(Object.isFrozen(request.from)).toBe(true)
      expect(Object.isFrozen(request.to)).toBe(true)
      expect(request.signal).not.toBe(outer.signal)
      expect(request).toMatchObject({
        amountOut: 100n,
        maxSlippageBps: 50,
        operationId: 'attempt',
        from,
        to,
      })
      return quote(request)
    })
    const funder = crossChainFunder({
      ...fundingState(),
      from: { ...from },
      to: { ...to },
      routes: [quoting('relay', inspected)],
      balance: fundedAfterQuote(),
    })
    await funder.prepare(requirement, context({ signal: outer.signal }))
    expect(inspected).toHaveBeenCalledOnce()
  })

  test.each([-1n, 1 as unknown as bigint, undefined as unknown as bigint])(
    'rejects an invalid destination balance %# before quoting',
    async (balance) => {
      const f = setup({}, { balance: () => balance })
      await rejectsExactly(
        f.funder.prepare(requirement, context()),
        new FundingError('Destination balance must be a non-negative bigint'),
      )
      expect(f.quote).not.toHaveBeenCalled()
    },
  )
})

describe('quote guarantees and funding limits', () => {
  const declined: {
    name: string
    changes?: Readonly<Record<string, unknown>>
    quote?: unknown
    executionMode?: 'bounded' | 'providerManaged'
    policy?: ResolvedPaymentPolicy
  }[] = [
    { name: 'no quote', quote: undefined },
    { name: 'a null quote', quote: null },
    { name: 'zero input', changes: { amountIn: 0n } },
    { name: 'non-bigint input', changes: { amountIn: 100 } },
    { name: 'empty reference', changes: { reference: '' } },
    { name: 'non-string reference', changes: { reference: ['quote'] } },
    { name: 'past expiry', changes: { expiresAt: 1 } },
    { name: 'fractional expiry', changes: { expiresAt: 1.5 } },
    { name: 'bigint expiry', changes: { expiresAt: 4_000_000_000_000n } },
    { name: 'missing expiry', changes: { expiresAt: undefined } },
    { name: 'minimum output below the shortfall', changes: { minAmountOut: 99n } },
    { name: 'output below its minimum', changes: { amountOut: 99n } },
    { name: 'non-bigint output', changes: { amountOut: 100 } },
    { name: 'non-bigint minimum output', changes: { minAmountOut: 100 } },
  ]
  const boundedOnly: typeof declined = [
    { name: 'maximum input below the quote', changes: { maxAmountIn: 99n } },
    { name: 'maximum input above slippage', changes: { maxAmountIn: 102n } },
    { name: 'non-bigint maximum input', changes: { maxAmountIn: 101 } },
    { name: 'missing fees', changes: { fees: undefined } },
    { name: 'non-array fees', changes: { fees: { length: 0 } } },
    { name: 'a null fee', changes: { fees: [null] } },
    ...[
      { name: 'empty network', fee: { network: '' } },
      { name: 'non-string network', fee: { network: 1 } },
      { name: 'empty asset', fee: { asset: '' } },
      { name: 'non-string asset', fee: { asset: 1 } },
      { name: 'non-bigint amount', fee: { amount: 1 } },
      { name: 'negative amount', fee: { amount: -1n } },
      { name: 'unknown kind', fee: { kind: 'bridge' } },
      { name: 'missing inclusion flag', fee: { includedInAmountIn: undefined } },
    ].map(({ name, fee }) => ({
      name: `a fee with ${name}`,
      changes: { fees: [{ ...gasFee(0n), ...fee }] },
    })),
    {
      name: 'an included fee in another asset',
      changes: { fees: [{ ...gasFee(1n), includedInAmountIn: true }] },
    },
    {
      name: 'an included fee on another network',
      changes: { fees: [{ ...inputFee(1n), network: 'eip155:1' }] },
    },
    { name: 'an included fee above the maximum input', changes: { fees: [inputFee(102n)] } },
  ]
  const managedOnly: typeof declined = [
    { name: 'a spend cap', policy: capped },
    { name: 'a non-bigint maximum input', changes: { maxAmountIn: 101 } },
    { name: 'non-array fees', changes: { fees: 'none' } },
    { name: 'a malformed fee', changes: { fees: [{ ...gasFee(0n), kind: 'bridge' }] } },
  ]

  test.each([
    ...[...declined, ...boundedOnly].map((row) => ({ ...row, executionMode: 'bounded' as const })),
    ...[...declined, ...managedOnly].map((row) => ({
      ...row,
      executionMode: 'providerManaged' as const,
    })),
  ])(
    'declines a $executionMode quote with $name',
    async ({ changes = {}, executionMode, policy = uncapped, ...row }) => {
      const f = setup({
        executionMode,
        quote: (request) =>
          ('quote' in row ? row.quote : quote(request, changes)) as BoundedCrossChainQuote,
      })
      const error = await rejectionOf(f.funder.prepare(requirement, context({ policy })))
      expect(error).toStrictEqual(noRoute)
      expect((error as Error).cause).toBeUndefined()
      expect(f.submit).not.toHaveBeenCalled()
      expect(f.entries.size).toBe(0)
    },
  )

  // The shortfall is 100 destination units; at 50 basis points the parity bound is 101 of them.
  test.each<{
    name: string
    source?: Partial<typeof from>
    fees?: readonly CrossChainFee[]
    maxSlippageBps?: number
    maxAmountIn: bigint
    accepted: boolean
  }>([
    {
      name: 'more source decimals at the bound',
      source: { decimals: 18 },
      maxAmountIn: 101n * 10n ** 12n,
      accepted: true,
    },
    {
      name: 'more source decimals above the bound',
      source: { decimals: 18 },
      maxAmountIn: 101n * 10n ** 12n + 1n,
      accepted: false,
    },
    {
      name: 'fewer source decimals at the rounded-up bound',
      source: { decimals: 2 },
      maxAmountIn: 1n,
      accepted: true,
    },
    {
      name: 'fewer source decimals above the bound',
      source: { decimals: 2 },
      maxAmountIn: 2n,
      accepted: false,
    },
    // Without slippage the output is exactly 10 source units, so rounding up must not add one.
    {
      name: 'fewer source decimals at an exact bound',
      source: { decimals: 5 },
      maxSlippageBps: 0,
      maxAmountIn: 10n,
      accepted: true,
    },
    {
      name: 'fewer source decimals above an exact bound',
      source: { decimals: 5 },
      maxSlippageBps: 0,
      maxAmountIn: 11n,
      accepted: false,
    },
    {
      name: 'another currency, which has no parity bound',
      source: { currency: 'EUR' },
      maxAmountIn: 1_000n,
      accepted: true,
    },
    {
      name: 'provider fees declared in the input',
      fees: [inputFee(9n)],
      maxAmountIn: 110n,
      accepted: true,
    },
    {
      name: 'provider fees declared in the input above the bound',
      fees: [inputFee(8n)],
      maxAmountIn: 110n,
      accepted: false,
    },
    {
      name: 'an included gas fee, which is not a provider fee',
      fees: [{ ...inputFee(9n), kind: 'gas' }],
      maxAmountIn: 110n,
      accepted: false,
    },
  ])(
    'bounds a same-currency input by the output plus slippage: $name',
    async ({ source = {}, fees = [], maxSlippageBps = 50, maxAmountIn, accepted }) => {
      const f = setup(
        { quote: (request) => quote(request, { amountIn: maxAmountIn, maxAmountIn, fees }) },
        { from: { ...from, ...source } },
      )
      const work = f.funder.prepare(
        requirement,
        context({ policy: resolvePolicy({ maxSlippageBps, sameCurrencyOnly: false }) }),
      )
      if (accepted) await expect(work).resolves.toMatchObject({ funding: { status: 'acquired' } })
      else await rejectsExactly(work, noRoute)
    },
  )

  test.each<{ name: string; fees?: readonly CrossChainFee[] }>([
    { name: 'no fees' },
    {
      name: 'a provider fee outside its input',
      fees: [{ ...inputFee(9n), includedInAmountIn: false }],
    },
    { name: 'a provider fee in another asset', fees: [{ ...inputFee(9n), asset: gas }] },
  ])('bounds the input of a provider-managed estimate with $name', async ({ fees }) => {
    const f = setup({
      executionMode: 'providerManaged',
      quote: (request) => quote(request, { maxAmountIn: 102n, fees }),
    })
    await rejectsExactly(f.funder.prepare(requirement, context()), noRoute)
  })

  const sourceCap = (amount: bigint) => ({ network: from.network, asset: from.asset, amount })
  const gasCap = (amount: bigint) => ({ network: from.network, asset: gas, amount })
  const overSource = { network: from.network, asset: from.asset, required: 101n, limit: 100n }
  test.each<{
    name: string
    changes?: Readonly<Record<string, unknown>>
    limits: readonly AssetAmount[]
    refusal: ConstructorParameters<typeof FundingLimitError>[0]
  }>([
    {
      name: 'a fee above its cap',
      changes: { fees: [gasFee(4n)] },
      limits: [sourceCap(105n), gasCap(3n)],
      refusal: { network: from.network, asset: gas, required: 4n, limit: 3n },
    },
    {
      name: 'a maximum input above its cap, counting no included fee',
      limits: [sourceCap(100n), gasCap(3n)],
      refusal: overSource,
    },
    {
      name: 'the source over its cap before a fee over its own',
      changes: { fees: [gasFee(4n)] },
      limits: [gasCap(3n), sourceCap(100n)],
      refusal: overSource,
    },
    {
      name: 'a fee asset without a cap',
      limits: [sourceCap(1_000n)],
      refusal: { network: from.network, asset: gas, required: 3n, limit: 0n },
    },
    {
      name: 'duplicate fee entries summing above a cap',
      changes: { fees: [gasFee(2n), gasFee(2n)] },
      limits: [sourceCap(105n), gasCap(3n)],
      refusal: { network: from.network, asset: gas, required: 4n, limit: 3n },
    },
    {
      name: 'a cap naming the asset in another letter case',
      limits: [{ ...sourceCap(100n), asset: ousdUpper }, gasCap(3n)],
      refusal: overSource,
    },
  ])(
    'refuses a bounded quote with $name, reporting what it needs',
    async ({ changes, limits, refusal }) => {
      const f = setup({ quote: (request) => quote(request, changes) })
      const policy = resolvePolicy({ maxSlippageBps: 50, maxFundingSpend: limits })
      const error = await rejectionOf(f.funder.prepare(requirement, context({ policy })))
      expect(error).toStrictEqual(noRoute)
      expect((error as Error).cause).toStrictEqual(new FundingLimitError(refusal))
      expect(f.submit).not.toHaveBeenCalled()
      expect(f.entries.size).toBe(0)
    },
  )

  test('keeps every route refusal, so the cheapest can be found', async () => {
    const funder = crossChainFunder({
      ...fundingState(),
      from,
      to,
      routes: [
        quoting('relay', (request) => quote(request, { amountIn: 100n, maxAmountIn: 101n })),
        quoting('stargate', (request) =>
          quote(request, { amountIn: 99n, maxAmountIn: 99n, fees: [gasFee(4n)] }),
        ),
      ],
      balance: () => 0n,
    })
    const policy = resolvePolicy({
      maxSlippageBps: 50,
      maxFundingSpend: [sourceCap(98n), gasCap(3n)],
    })
    const error = await rejectionOf(funder.prepare(requirement, context({ policy })))
    expect(error).toStrictEqual(noRoute)
    expect((error as Error).cause).toStrictEqual(
      new AggregateError(
        [
          new FundingLimitError({ ...overSource, limit: 98n }),
          new FundingLimitError({ ...overSource, required: 99n, limit: 98n }),
        ],
        'Cross-chain quote failures',
      ),
    )
    expect(cheapestRefusal(error)).toMatchObject({ required: 99n, limit: 98n })
  })

  test.each<{
    name: string
    changes?: Readonly<Record<string, unknown>>
    executionMode?: 'bounded' | 'providerManaged'
    policy?: ResolvedPaymentPolicy
  }>([
    { name: 'zero fees', changes: { fees: [gasFee(0n), inputFee(0n)] } },
    { name: 'no fees', changes: { fees: [] }, policy: capped },
    {
      name: 'an included fee equal to the maximum input',
      changes: { fees: [gasFee(3n), inputFee(101n)] },
    },
    {
      name: 'an included fee naming the source asset in another letter case',
      changes: { fees: [gasFee(3n), { ...inputFee(1n), asset: ousdUpper }] },
    },
    {
      name: 'spend equal to its caps',
      policy: resolvePolicy({
        maxSlippageBps: 50,
        maxFundingSpend: [
          { network: from.network, asset: from.asset, amount: 101n },
          { network: from.network, asset: gas, amount: 3n },
        ],
      }),
    },
    {
      name: 'duplicate fee entries summing to a cap',
      changes: { fees: [gasFee(1n), gasFee(2n)] },
      policy: capped,
    },
    {
      name: 'caps naming assets in checksum case',
      policy: resolvePolicy({
        maxSlippageBps: 50,
        maxFundingSpend: [
          { network: from.network, asset: ousdUpper, amount: 101n },
          { network: from.network, asset: gas, amount: 3n },
        ],
      }),
    },
    {
      name: 'overdelivery whose minimum covers the shortfall',
      changes: { amountOut: 120n, minAmountOut: 110n },
    },
    {
      name: 'an uncapped provider-managed estimate with bounds',
      executionMode: 'providerManaged',
      policy: uncapped,
    },
    {
      name: 'an uncapped provider-managed estimate without bounds',
      executionMode: 'providerManaged',
      changes: { maxAmountIn: undefined, fees: undefined },
      policy: uncapped,
    },
  ])(
    'accepts a quote with $name',
    async ({ changes = {}, executionMode = 'bounded', policy = capped }) => {
      const f = setup({ executionMode, quote: (request) => quote(request, changes) })
      await expect(f.funder.prepare(requirement, context({ policy }))).resolves.toMatchObject({
        funding: { status: 'acquired', output: { amount: 100n } },
      })
      expect(f.submit).toHaveBeenCalledOnce()
      const saved = f.entries.get('attempt')
      expect(saved?.quote).toStrictEqual(quote(saved?.request as CrossChainRequest, changes))
    },
  )
})

describe('explicit balance replenishment', () => {
  const topUp = (overrides: Partial<EnsureBalanceOptions> = {}): EnsureBalanceOptions => ({
    minimum: 50n,
    target: 100n,
    operationId: 'top-up',
    ...overrides,
  })
  const balanceKey = (target: bigint) =>
    JSON.stringify([
      'funding',
      'balance',
      'fund',
      to.network,
      to.asset.toLowerCase(),
      target.toString(),
      null,
      null,
    ])

  test.each([
    { name: 'above the minimum', balance: 51n, minimum: 50n, target: 100n },
    { name: 'at the minimum', balance: 50n, minimum: 50n, target: 100n },
    { name: 'at a zero minimum and target', balance: 0n, minimum: 0n, target: 0n },
  ])('leaves a balance $name untouched', async ({ balance, minimum, target }) => {
    const f = setup()
    f.setBalance(balance)
    await expect(f.funder.ensureBalance(topUp({ minimum, target }))).resolves.toBeUndefined()
    expect(f.quote).not.toHaveBeenCalled()
    expect(f.entries.size).toBe(0)
  })

  test.each([
    { name: 'below the minimum', balance: 49n, minimum: 50n, target: 100n },
    { name: 'below a target equal to the minimum', balance: 49n, minimum: 50n, target: 50n },
  ])('tops up a balance $name to the target', async ({ balance, minimum, target }) => {
    const f = setup()
    f.setBalance(balance)
    await expect(f.funder.ensureBalance(topUp({ minimum, target }))).resolves.toStrictEqual(
      acquiredReceipt({
        route: 'relay',
        input: { network: from.network, asset: from.asset, quotedAmount: target - balance },
        output: { network: to.network, asset: to.asset, amount: target - balance },
        reference: 'transfer-id',
      }),
    )
    expect(f.submit).toHaveBeenCalledOnce()
    expect(f.entries.get('top-up')).toMatchObject({
      id: 'top-up',
      requirementKey: balanceKey(target),
      request: { operationId: 'top-up', amountOut: target - balance },
    })
  })

  test.each([
    { name: 'the funder default', options: {}, overrides: {}, ms: 300_000 },
    {
      name: 'an explicit deadline',
      options: { deadlineMs: 60_000 },
      overrides: { deadlineMs: 9_000 },
      ms: 9_000,
    },
  ])('bounds replenishment by $name', async ({ options, overrides, ms }) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-01T00:00:00Z'))
    const f = setup({}, options)
    await f.funder.ensureBalance(topUp(overrides))
    expect(f.quote.mock.calls[0]?.[0].deadlineAt).toBe(Date.now() + ms)
  })

  test('reports an available receipt when the balance arrives before quoting', async () => {
    const balances = [10n, 100n]
    const f = setup({}, { balance: () => balances.shift() ?? 100n })
    await expect(f.funder.ensureBalance(topUp())).resolves.toStrictEqual(
      availableReceipt(to.network, to.asset, 100n),
    )
    expect(f.quote).not.toHaveBeenCalled()
  })

  test('reconciles an existing operation even after an unrelated deposit', async () => {
    const f = setup()
    f.setBalance(10n)
    await f.funder.ensureBalance(topUp())
    f.status.mockClear()
    await expect(f.funder.ensureBalance(topUp())).resolves.toMatchObject({
      status: 'acquired',
      output: { amount: 90n },
    })
    expect(f.status).toHaveBeenCalledOnce()
    expect(f.submit).toHaveBeenCalledOnce()
  })

  test('applies its own funding policy and default signal', async () => {
    const f = setup()
    f.setBalance(10n)
    await rejectsExactly(
      f.funder.ensureBalance(
        topUp({
          maxFundingSpend: [{ network: from.network, asset: from.asset, amount: 90n }],
        }),
      ),
      new NoRouteError('No trusted cross-chain route can fund the payment', {
        cause: new FundingLimitError({
          network: from.network,
          asset: from.asset,
          required: 91n,
          limit: 90n,
        }),
      }),
    )
    await rejectsExactly(f.funder.ensureBalance(topUp({ maxSlippageBps: 0 })), noRoute)
    await expect(f.funder.ensureBalance(topUp({ maxSlippageBps: 100 }))).resolves.toMatchObject({
      status: 'acquired',
    })
    expect(f.quote.mock.calls.map(([request]) => request.maxSlippageBps)).toEqual([100, 0, 100])
  })

  test.each<{ name: string; options: Partial<EnsureBalanceOptions>; error: Error }>([
    ...[
      { minimum: -1n, target: 1n },
      { minimum: 2n, target: 1n },
      { minimum: 1 as unknown as bigint, target: 2n },
      { minimum: 1n, target: 2 as unknown as bigint },
    ].map((options, index) => ({
      name: `amounts ${index}`,
      options,
      error: configuration('Invalid balance replenishment settings'),
    })),
    ...['', ' ', 1 as unknown as string].map((operationId, index) => ({
      name: `operation ID ${index}`,
      options: { operationId },
      error: configuration('Cross-chain operation ID must be a non-empty string'),
    })),
    ...[{ maxPayment: { value: '1', currency: 'USD' } }, { maxPayment: undefined }].map(
      (ceiling, index) => ({
        name: `payment ceiling ${index}`,
        options: ceiling as Partial<EnsureBalanceOptions>,
        error: new InvalidConfigurationError('ensureBalance cannot include maxPayment'),
      }),
    ),
    {
      name: 'the removed nested policy option',
      options: { policy: { maxSlippageBps: 0 } } as Partial<EnsureBalanceOptions>,
      error: new InvalidConfigurationError(
        'The policy option was removed; pass maxPayment and the other policy fields directly',
      ),
    },
    {
      name: 'the renamed deadlineSeconds',
      options: { deadlineSeconds: 20 } as Partial<EnsureBalanceOptions>,
      error: new InvalidConfigurationError(
        'deadlineSeconds was renamed deadlineMs; pass the duration in milliseconds',
      ),
    },
    {
      name: 'an invalid funding policy',
      options: { deadlineMs: 0 },
      error: new InvalidConfigurationError('deadlineMs must be an integer from 1 to 86400000'),
    },
  ])('rejects $name before any funding work', async ({ options, error }) => {
    const f = setup()
    const get = vi.spyOn(f.store, 'get')
    await rejectsExactly(f.funder.ensureBalance(topUp(options)), error)
    expect(get).not.toHaveBeenCalled()
    expect(f.balance).not.toHaveBeenCalled()
  })

  test('rejects an already-cancelled replenishment before reading storage', async () => {
    const f = setup()
    const get = vi.spyOn(f.store, 'get')
    const cause = new Error('cancelled')
    await expect(f.funder.ensureBalance(topUp({ signal: AbortSignal.abort(cause) }))).rejects.toBe(
      cause,
    )
    expect(get).not.toHaveBeenCalled()
  })
})
