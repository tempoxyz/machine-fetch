import fc from 'fast-check'
import type { Address } from 'viem'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { fundingState } from '../../test/fixtures/cross-chain.js'
import { FundingError, NoRouteError } from '../core/errors.js'
import type {
  BoundedCrossChainQuote,
  CrossChainQuoteBase,
  CrossChainRequest,
  CrossChainRoute,
} from '../interfaces/evm.js'
import type { FundContext } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import { baseUsdc, tempoOusd } from '../presets.js'
import { crossChainFund } from './cross-chain.js'
import { CrossChainRecoveryError } from './operation.js'

const signal = new AbortController().signal

const account = '0x0000000000000000000000000000000000000001' as Address
const ousd = '0x0000000000000000000000000000000000000002' as Address
const sourceAccount = { ...tempoOusd(account), asset: ousd }
const destinationAccount = baseUsdc(account)
const requirement: PaymentRequirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: destinationAccount.network,
  asset: destinationAccount.asset,
  amount: 100n,
}
const context: FundContext = {
  signal,
  policy: { sameCurrencyOnly: true, maxSlippageBps: 50, deadlineSeconds: 30 },
}

const noRoute = 'No trusted cross-chain route can fund the payment'

const rejectionOf = (work: unknown) => Promise.resolve(work).catch((error: unknown) => error)

/** Lets detached funding work finish after the caller has already been rejected. */
const drain = () => new Promise((resolve) => setTimeout(resolve))

function route(
  name: string,
  overrides: Partial<CrossChainRoute<BoundedCrossChainQuote>> = {},
): CrossChainRoute<BoundedCrossChainQuote> {
  return {
    name,
    status: () => ({ status: 'completed' }),
    quote: (request) => quote(name, request),
    submit: () => ({ reference: `${name}-execution`, status: 'confirmed' }),
    ...overrides,
  }
}

function quote(
  name: string,
  _request: CrossChainRequest,
  overrides: Partial<CrossChainQuoteBase> = {},
): BoundedCrossChainQuote {
  return {
    amountIn: 50n,
    maxAmountIn: overrides.amountIn ?? 50n,
    amountOut: _request.amountOut,
    minAmountOut: _request.amountOut,
    fees: [],
    expiresAt: _request.deadline,
    reference: `${name}-quote`,
    ...overrides,
  }
}

afterEach(() => vi.useRealTimers())

describe('crossChainFund', () => {
  test('resolves only its configured destination', async () => {
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [route('relay')],
      balance: () => 100n,
    })

    expect(relay).toMatchObject({ name: 'cross-chain', enforcesFundingSpend: true })
    expect(relay.resolve?.(requirement)).toMatchObject({
      asset: destinationAccount.asset,
      currency: 'USD',
      decimals: 6,
    })
    expect(relay.resolve?.({ ...requirement, network: 'eip155:1' })).toBeUndefined()
    expect(relay.resolve?.({ ...requirement, asset: ousd })).toBeUndefined()
  })

  test('returns without quoting when the destination balance is available', async () => {
    const quote = vi.fn<CrossChainRoute<BoundedCrossChainQuote>['quote']>()
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [route('relay', { quote })],
      balance: () => 100n,
    })

    await expect(relay.prepare(requirement, context)).resolves.toMatchObject({
      funding: { amountOut: 100n, status: 'available' },
    })
    expect(quote).not.toHaveBeenCalled()
  })

  test('isolates quote failures and submits the cheapest valid route', async () => {
    const balances = [0n, 100n]
    const submit = vi.fn(() => ({ reference: 'fill', status: 'confirmed' as const }))
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [
        route('offline', { quote: () => Promise.reject(new Error('offline')) }),
        route('expensive', {
          quote: (request) => quote('expensive', request, { amountIn: 60n }),
        }),
        route('cheap', {
          quote: (request) => quote('cheap', request, { amountIn: 40n }),
          submit,
        }),
      ],
      operationId: (key) => `operation:${key}`,
      balance: () => balances.shift() ?? 100n,
    })

    await expect(relay.prepare(requirement, context)).resolves.toMatchObject({
      funding: {
        quotedAmountIn: 40n,
        amountOut: 100n,
        reference: 'fill',
        route: 'cheap',
        status: 'acquired',
      },
    })
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          amountOut: 100n,
          maxSlippageBps: 50,
          id: expect.stringContaining('operation:["x402","exact"'),
        }),
      }),
    )
  })

  test('keeps the operation ID resolver captured at construction', async () => {
    const options = {
      ...fundingState(),
      operationId: () => 'original',
      from: sourceAccount,
      to: destinationAccount,
      routes: [route('relay')],
      balance: () => 0n,
    }
    const relay = crossChainFund(options)
    options.operationId = () => 'replaced'
    await expect(relay.prepare(requirement, context)).rejects.toMatchObject({
      operationId: 'original',
    })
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
  ])('preserves the only relay quote $name as the cause', async ({ quote, cause }) => {
    vi.useFakeTimers()
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [route('offline', { quote })],
      timeoutMs: 1_000,
      balance: () => 0n,
    })

    const failure = rejectionOf(relay.prepare(requirement, context))
    await vi.advanceTimersByTimeAsync(1_000)
    const error = await failure
    expect(error).toStrictEqual(new NoRouteError(noRoute))
    expect((error as Error).cause).toStrictEqual(cause)
  })

  test('collects multiple relay quote failures', async () => {
    const one = new Error('one')
    const two = new Error('two')
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [
        route('one', { quote: () => Promise.reject(one) }),
        route('two', { quote: () => Promise.reject(two) }),
      ],
      balance: () => 0n,
    })

    const error = await rejectionOf(relay.prepare(requirement, context))
    expect(error).toStrictEqual(new NoRouteError(noRoute))
    expect((error as Error).cause).toStrictEqual(
      new AggregateError([one, two], 'Cross-chain quote failures'),
    )
  })

  test('bounds concurrent route quotes', async () => {
    let active = 0
    let maximum = 0
    let started = 0
    const releases: (() => void)[] = []
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: Array.from({ length: 5 }, (_, index) =>
        route(`relay-${index}`, {
          quote: async (request) => {
            active++
            started++
            maximum = Math.max(maximum, active)
            await new Promise<void>((resolve) => releases.push(resolve))
            active--
            return quote(`relay-${index}`, request)
          },
        }),
      ),
      concurrency: 2,
      balance: () => 0n,
    })

    const preparation = relay.prepare(requirement, context)
    await vi.waitFor(() => expect(releases).toHaveLength(2))
    while (started < 5) {
      const previous = started
      releases.shift()?.()
      await vi.waitFor(() => expect(started).toBeGreaterThan(previous))
    }
    for (const release of releases) release()
    await expect(preparation).rejects.toThrow('reconcile operation')
    expect(maximum).toBe(2)
  })

  test('submits the first cheapest route for any quote order', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.bigInt({ min: 1n, max: 3n }), { minLength: 1, maxLength: 5 }),
        async (amounts) => {
          const balances = [0n, 100n]
          const submitted: string[] = []
          const relay = crossChainFund({
            ...fundingState(),
            from: sourceAccount,
            to: destinationAccount,
            routes: amounts.map((amountIn, index) =>
              route(`route-${index}`, {
                quote: (request) => quote(`route-${index}`, request, { amountIn }),
                submit: () => {
                  submitted.push(`route-${index}`)
                  return { reference: `route-${index}` }
                },
              }),
            ),
            balance: () => balances.shift() ?? 100n,
          })

          await relay.prepare(requirement, context)
          const cheapest = amounts.reduce((min, amount) => (amount < min ? amount : min))
          expect(submitted).toEqual([`route-${amounts.indexOf(cheapest)}`])
        },
      ),
      { numRuns: 50 },
    )
  })

  test.each(
    [
      { name: 'zero input amount', changes: { amountIn: 0n } },
      { name: 'non-bigint input amount', changes: { amountIn: 50 as unknown as bigint } },
      { name: 'empty reference', changes: { reference: '' } },
      { name: 'non-string reference', changes: { reference: ['quote'] as unknown as string } },
      { name: 'past expiry', changes: { expiresAt: 1 } },
      { name: 'fractional expiry', changes: { expiresAt: 1.5 } },
      { name: 'bigint expiry', changes: { expiresAt: 4_000_000_000n as unknown as number } },
    ].flatMap((row) =>
      (['bounded', 'provider-managed'] as const).map((executionMode) => ({
        ...row,
        executionMode,
      })),
    ),
  )('declines a $executionMode quote with a $name', async ({ changes, executionMode }) => {
    const submit = vi.fn(() => ({ reference: 'fill' }))
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [
        route('relay', {
          executionMode,
          submit,
          quote: (request) => quote('relay', request, changes),
        }),
      ],
      balance: () => 0n,
    })

    const error = await rejectionOf(relay.prepare(requirement, context))
    expect(error).toStrictEqual(new NoRouteError(noRoute))
    expect((error as Error).cause).toBeUndefined()
    expect(submit).not.toHaveBeenCalled()
  })

  test('rejects mismatched preparation and currency', async () => {
    const relay = crossChainFund({
      ...fundingState(),
      from: { ...sourceAccount, currency: 'EUR' },
      to: destinationAccount,
      routes: [route('relay')],
      balance: () => 0n,
    })
    await expect(relay.prepare({ ...requirement, asset: ousd }, context)).rejects.toThrow(
      'destination does not match',
    )
    await expect(relay.prepare(requirement, context)).rejects.toThrow('currencies do not match')
    await expect(
      relay.prepare(requirement, {
        signal,
        policy: { ...context.policy, sameCurrencyOnly: false },
      }),
    ).rejects.toThrow('reconcile operation')
  })

  test('fails when execution does not deliver the destination balance', async () => {
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [route('relay')],
      balance: () => 0n,
    })
    await expect(relay.prepare(requirement, context)).rejects.toThrow('reconcile operation')
  })

  test('times out with a reconcilable operation ID', async () => {
    vi.useFakeTimers()
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [route('relay', { submit: () => new Promise(() => undefined) })],
      operationId: () => 'stable-operation',
      balance: () => 0n,
    })
    const preparation = relay.prepare(requirement, {
      signal,
      policy: { ...context.policy, deadlineSeconds: 1 },
    })
    const failure = rejectionOf(preparation)
    await vi.advanceTimersByTimeAsync(1_000)
    const error = await failure
    expect(error).toStrictEqual(
      new CrossChainRecoveryError('stable-operation', {
        message:
          'Cross-chain funding timed out; reconcile operation stable-operation before retrying',
      }),
    )
    expect((error as Error).cause).toBeUndefined()
  })

  test('drops quotes that expire while slower routes finish', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-02T18:00:00Z'))
    const balances = [0n, 100n]
    const expiredExecute = vi.fn(() => ({ reference: 'expired', status: 'confirmed' as const }))
    const liveExecute = vi.fn(() => ({ reference: 'live', status: 'confirmed' as const }))
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [
        route('expiring', {
          submit: expiredExecute,
          quote: (request) =>
            quote('expiring', request, { amountIn: 1n, expiresAt: 1_788_372_001 }),
        }),
        route('slow-live', {
          submit: liveExecute,
          quote: async (request) => {
            await new Promise((resolve) => setTimeout(resolve, 1_500))
            return quote('slow-live', request, { amountIn: 2n })
          },
        }),
      ],
      balance: () => balances.shift() ?? 100n,
    })

    const preparation = relay.prepare(requirement, context)
    await vi.advanceTimersByTimeAsync(1_500)
    await expect(preparation).resolves.toMatchObject({
      funding: { route: 'slow-live' },
    })
    expect(expiredExecute).not.toHaveBeenCalled()
    expect(liveExecute).toHaveBeenCalledOnce()
    vi.useRealTimers()
  })

  test('times out one hung quote and still tries queued routes', async () => {
    vi.useFakeTimers()
    const balances = [0n, 100n]
    const healthyExecute = vi.fn(() => ({ reference: 'healthy', status: 'confirmed' as const }))
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [
        route('hung', { quote: () => new Promise(() => undefined) }),
        route('healthy', { submit: healthyExecute }),
      ],
      concurrency: 1,
      timeoutMs: 1_000,
      balance: () => balances.shift() ?? 100n,
    })

    const preparation = relay.prepare(requirement, context)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(preparation).resolves.toMatchObject({
      funding: { route: 'healthy' },
    })
    expect(healthyExecute).toHaveBeenCalledOnce()
    vi.useRealTimers()
  })

  test('marks every execution failure as requiring reconciliation', async () => {
    const cause = new Error('submitted')
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [route('relay', { submit: () => Promise.reject(cause) })],
      operationId: () => 'durable-operation',
      balance: () => 0n,
    })

    const error = await Promise.resolve(relay.prepare(requirement, context)).catch(
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(CrossChainRecoveryError)
    expect(error).toMatchObject({ cause, operationId: 'durable-operation' })
  })

  test('requires reconciliation when the post-execution balance read fails', async () => {
    let reads = 0
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [route('relay')],
      operationId: () => 'durable-operation',
      balance: () => {
        if (reads++ === 0) return 0n
        throw new Error('RPC unavailable')
      },
    })

    await expect(relay.prepare(requirement, context)).rejects.toMatchObject({
      name: 'CrossChainRecoveryError',
      operationId: 'durable-operation',
    })
  })

  test.each([
    ['missing result', undefined],
    ['null result', null],
    ['primitive result', true],
    ['status', { reference: 'fill', status: 'pending' }],
    ['reference', { reference: '', status: 'confirmed' }],
    ['blank reference', { reference: ' ', status: 'confirmed' }],
  ])('rejects execution without confirmed %s', async (_field, result) => {
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [
        route('relay', {
          submit: (() => result) as CrossChainRoute<BoundedCrossChainQuote>['submit'],
        }),
      ],
      balance: () => 0n,
    })

    await expect(relay.prepare(requirement, context)).rejects.toThrow(CrossChainRecoveryError)
  })

  test.each(['', ' ', 1 as unknown as string])(
    'rejects an invalid operation ID %# before quoting',
    async (operationId) => {
      const balance = vi.fn(() => 0n)
      const relay = crossChainFund({
        ...fundingState(),
        from: sourceAccount,
        to: destinationAccount,
        routes: [route('relay')],
        operationId: () => operationId,
        balance,
      })

      await expect(relay.prepare(requirement, context)).rejects.toStrictEqual(
        new FundingError('Cross-chain operation ID must be a non-empty string'),
      )
      expect(balance).not.toHaveBeenCalled()
    },
  )

  test('rejects an already-cancelled preparation before resolving its operation ID', async () => {
    const cause = new Error('cancelled')
    const operationId = vi.fn(() => 'operation')
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [route('relay')],
      operationId,
      balance: () => 0n,
    })

    await expect(
      relay.prepare(requirement, { ...context, signal: AbortSignal.abort(cause) }),
    ).rejects.toBe(cause)
    expect(operationId).not.toHaveBeenCalled()
  })

  test('keys operations by every normalized payment term', async () => {
    const operationId = vi.fn((_requirementKey: string) => 'operation')
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [route('relay')],
      operationId,
      balance: () => 100n,
    })
    const terms = { ...requirement, recipient: account, resource: 'https://api.example/paid' }

    await relay.prepare(terms, context)
    await relay.prepare({ ...terms, asset: terms.asset.toLowerCase() }, context)
    const [key, lowercaseKey] = operationId.mock.calls.map(([requirementKey]) => requirementKey)
    expect(JSON.parse(String(key))).toEqual(
      expect.arrayContaining([
        'x402',
        'exact',
        destinationAccount.network,
        destinationAccount.asset.toLowerCase(),
        '100',
        account,
        'https://api.example/paid',
      ]),
    )
    expect(lowercaseKey).toBe(key)
  })

  test('reports cancellation while quoting as requiring reconciliation', async () => {
    const controller = new AbortController()
    const state = fundingState()
    const queued = vi.fn((request: CrossChainRequest) => quote('queued', request))
    const relay = crossChainFund({
      ...state,
      from: sourceAccount,
      to: destinationAccount,
      routes: [
        route('hung', {
          quote: () => {
            controller.abort(new Error('cancelled'))
            return new Promise(() => undefined)
          },
        }),
        route('queued', { quote: queued }),
      ],
      concurrency: 1,
      balance: () => 0n,
    })
    const failure = await Promise.resolve(
      relay.prepare(requirement, { ...context, signal: controller.signal }),
    ).catch((error: unknown) => error)
    // Another worker sharing the ID could have claimed it meanwhile, so the caller must reconcile.
    expect(failure).toMatchObject({ operationId: 'test-operation', cause: new Error('cancelled') })
    await drain()
    expect(queued).not.toHaveBeenCalled()
    expect(await state.operations.get('test-operation')).toBeUndefined()
  })

  test('aborts an active route quote at the overall deadline', async () => {
    vi.useFakeTimers()
    const aborted = vi.fn()
    const relay = crossChainFund({
      ...fundingState(),
      from: sourceAccount,
      to: destinationAccount,
      routes: [
        route('hung', {
          quote: (request) => {
            request.signal.addEventListener('abort', aborted)
            return new Promise(() => undefined)
          },
        }),
      ],
      timeoutMs: 10_000,
      balance: () => 0n,
    })

    const preparation = relay.prepare(requirement, {
      signal,
      policy: { ...context.policy, deadlineSeconds: 1 },
    })
    const rejection = expect(preparation).rejects.toThrow('reconcile operation')
    await vi.advanceTimersByTimeAsync(1_000)
    await rejection
    expect(aborted).toHaveBeenCalledOnce()
    vi.useRealTimers()
  })

  test('passes immutable account and request snapshots to routes', async () => {
    const balances = [0n, 100n]
    const inspect = route('relay', {
      quote: (request) => {
        expect(Object.isFrozen(request)).toBe(true)
        expect(Object.isFrozen(request.from)).toBe(true)
        expect(Object.isFrozen(request.to)).toBe(true)
        return quote('relay', request)
      },
    })
    const relay = crossChainFund({
      ...fundingState(),
      from: { ...sourceAccount },
      to: { ...destinationAccount },
      routes: [inspect],
      balance: () => balances.shift() ?? 100n,
    })

    await expect(relay.prepare(requirement, context)).resolves.toBeDefined()
  })

  test.each([
    [{ routes: [] }, 'At least one trusted cross-chain route'],
    [{ concurrency: 0 }, 'concurrency must be a positive integer'],
    [{ concurrency: 1.5 }, 'concurrency must be a positive integer'],
    [{ timeoutMs: 0 }, 'timeoutMs must be a positive number'],
    [{ routes: [route('')] }, 'route name must be a non-empty string'],
    [{ routes: [route(' ')] }, 'route name must be a non-empty string'],
    [{ routes: [route(1 as unknown as string)] }, 'route name must be a non-empty string'],
    [{ routes: [route('same'), route('same')] }, 'Duplicate cross-chain route'],
    [{ from: { ...sourceAccount, chainId: 0 } }, 'chainId must be a positive safe integer'],
    [{ from: { ...sourceAccount, network: 'eip155:1' as const } }, 'network must match chainId'],
    [
      { from: { ...sourceAccount, account: 'invalid' as Address } },
      'account and asset must be EVM addresses',
    ],
    [
      { from: { ...sourceAccount, asset: 'invalid' as Address } },
      'account and asset must be EVM addresses',
    ],
    [{ from: { ...sourceAccount, currency: ' ' } }, 'currency must be a non-empty string'],
    [
      { from: { ...sourceAccount, currency: 1 as unknown as string } },
      'currency must be a non-empty string',
    ],
    [{ from: { ...sourceAccount, decimals: 256 } }, 'decimals must be an integer'],
  ])('validates option %#', (overrides, message) => {
    expect(() =>
      crossChainFund({
        ...fundingState(),
        from: sourceAccount,
        to: destinationAccount,
        routes: [route('relay')],
        balance: () => 0n,
        ...overrides,
      }),
    ).toThrow(FundingError)
    expect(() =>
      crossChainFund({
        ...fundingState(),
        from: sourceAccount,
        to: destinationAccount,
        routes: [route('relay')],
        balance: () => 0n,
        ...overrides,
      }),
    ).toThrow(message)
  })

  test.each([-1n, 1 as unknown as bigint])(
    'rejects an invalid destination balance %#',
    async (balance) => {
      const relay = crossChainFund({
        ...fundingState(),
        from: sourceAccount,
        to: destinationAccount,
        routes: [route('relay')],
        balance: () => balance,
      })

      await expect(relay.prepare(requirement, context)).rejects.toThrow(
        'Destination balance must be a non-negative bigint',
      )
    },
  )
})
