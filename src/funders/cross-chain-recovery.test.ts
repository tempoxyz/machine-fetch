import type { Address } from 'viem'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { fundingState } from '../../test/fixtures/cross-chain.js'
import { FundingError, NoRouteError } from '../core/errors.js'
import { resolvePolicy } from '../core/policy.js'
import { createBeforePayment } from '../core/prepare.js'
import type {
  BoundedCrossChainQuote,
  CrossChainFee,
  CrossChainFundOptions,
  CrossChainOperation,
  CrossChainOperationStore,
  CrossChainRequest,
  CrossChainRoute,
} from '../interfaces/evm.js'
import { baseUsdc, tempoOusd } from '../presets.js'
import { crossChainFund } from './cross-chain.js'
import { CrossChainRecoveryError } from './operation.js'

const signal = new AbortController().signal

const account: Address = '0x0000000000000000000000000000000000000001'
const asset: Address = '0x0000000000000000000000000000000000000002'
const gas: Address = '0x0000000000000000000000000000000000000000'
const from = { ...tempoOusd(account), asset }
const to = baseUsdc(account)
const requirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: to.network,
  asset: to.asset,
  amount: 100n,
}
const policy = resolvePolicy({
  maxFundingSpend: [
    { network: from.network, asset: from.asset, amount: 105n },
    { network: from.network, asset: gas, amount: 3n },
  ],
})
const uncapped = resolvePolicy()
const storageDown = new Error('storage down')

const rejectionOf = (work: unknown) => Promise.resolve(work).catch((error: unknown) => error)

/** Lets detached funding work finish after the caller has already been rejected. */
const drain = () => new Promise((resolve) => setTimeout(resolve))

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

function memoryStore() {
  const entries = new Map<string, CrossChainOperation>()
  const store: CrossChainOperationStore = {
    get: (id) => entries.get(id),
    claim: (operation) => {
      if (entries.has(operation.id)) return false
      entries.set(operation.id, structuredClone(operation))
      return true
    },
    setReference: (id, reference) => {
      const operation = entries.get(id) as CrossChainOperation
      entries.set(id, { ...operation, reference })
    },
  }
  return { entries, store }
}

function quote(request: CrossChainRequest): BoundedCrossChainQuote {
  return {
    amountIn: 100n,
    maxAmountIn: 101n,
    amountOut: request.amountOut,
    minAmountOut: request.amountOut,
    reference: 'quote-id',
    expiresAt: request.deadline,
    fees: [gasFee(3n), inputFee(1n)],
  }
}

function setup(overrides: Partial<CrossChainRoute<BoundedCrossChainQuote>> = {}) {
  const { entries, store } = memoryStore()
  let balance = 0n
  const readBalance = vi.fn(() => balance)
  const quoted = vi.fn(quote)
  const submit = vi.fn(() => ({ reference: 'transfer-id' }))
  const status = vi.fn(() => {
    balance = 100n
    return { status: 'completed' as const }
  })
  const route: CrossChainRoute<BoundedCrossChainQuote> = {
    name: 'resumable',
    quote: quoted,
    submit,
    status,
    ...overrides,
  }
  const options: CrossChainFundOptions = {
    from,
    to,
    routes: [route],
    balance: readBalance,
    operations: store,
    operationId: () => 'operation',
    pollIntervalMs: 1,
  }
  return {
    options,
    entries,
    store,
    balance: readBalance,
    quote: quoted,
    submit,
    status,
    route,
    setBalance: (amount: bigint) => {
      balance = amount
    },
  }
}

afterEach(() => vi.useRealTimers())

describe('resumable funding', () => {
  test('runs through the core funding pipeline and supports uncapped explicit top-ups', async () => {
    const f = setup()
    const before = createBeforePayment({ funders: [crossChainFund(f.options)], policy })
    await before(requirement)
    const uncapped = setup()
    const controller = new AbortController()
    await expect(
      crossChainFund(uncapped.options).ensureBalance({
        minimum: 1n,
        target: 100n,
        operationId: 'top',
        signal: controller.signal,
      }),
    ).resolves.toMatchObject({ status: 'acquired' })
  })

  test('stops without a durable operation if cancelled while assigning its identity', async () => {
    const f = setup()
    const controller = new AbortController()
    const funder = crossChainFund({
      ...fundingState(),
      ...f.options,
      operationId: () => {
        controller.abort(new Error('cancelled'))
        return 'operation'
      },
    })
    await expect(
      funder.prepare(requirement, { policy, signal: controller.signal }),
    ).rejects.toThrow('cancelled')
    expect(f.submit).not.toHaveBeenCalled()
    expect(f.entries.has('operation')).toBe(false)
  })
  test('saves intent before submission and resumes across funder instances without requoting', async () => {
    const f = setup()
    f.submit.mockImplementation(() => {
      expect(f.entries.get('operation')?.quote.minAmountOut).toBe(100n)
      return { reference: 'transfer-id' }
    })
    const first = await crossChainFund(f.options).prepare(requirement, { signal, policy })
    expect(first?.funding?.reference).toBe('transfer-id')
    expect(f.entries.get('operation')?.reference).toBe('transfer-id')
    const resumed = await crossChainFund(f.options).prepare(requirement, { signal, policy })
    expect(resumed?.funding).toMatchObject({
      status: 'acquired',
      amountOut: 100n,
      quotedAmountIn: 100n,
    })
    expect(resumed?.funding).not.toHaveProperty('amountIn')
    expect(f.submit).toHaveBeenCalledTimes(1)
    expect(f.status).toHaveBeenCalledTimes(2)
  })

  test('recovers a submission whose response was lost using the saved quote identity', async () => {
    const submit = vi.fn(() => {
      throw new Error('response lost')
    })
    const quoted = vi.fn(quote)
    const f = setup({ submit, quote: quoted })
    await expect(
      crossChainFund(f.options).prepare(requirement, { signal, policy }),
    ).rejects.toMatchObject({
      operationId: 'operation',
    })
    expect(f.entries.get('operation')?.reference).toBeUndefined()
    const recovered = await crossChainFund(f.options).prepare(requirement, { signal, policy })
    expect(recovered?.funding?.reference).toBe('operation')
    expect(f.status).toHaveBeenCalledWith(
      expect.objectContaining({ quote: expect.objectContaining({ reference: 'quote-id' }) }),
      expect.anything(),
    )
  })

  test('never broadcasts twice when concurrent workers race to claim an operation', async () => {
    const f = setup()
    const results = await Promise.allSettled(
      [1, 2].map(() => crossChainFund(f.options).prepare(requirement, { signal, policy })),
    )
    expect(results.some((result) => result.status === 'fulfilled')).toBe(true)
    expect(f.submit).toHaveBeenCalledTimes(1)
  })

  test.each(['refunded', 'actionRequired'] as const)(
    'does not pay or resubmit after %s',
    async (status) => {
      const f = setup({ status: () => ({ status }) })
      for (let i = 0; i < 2; i++)
        await expect(
          crossChainFund(f.options).prepare(requirement, { signal, policy }),
        ).rejects.toMatchObject({
          operationId: 'operation',
        })
      expect(f.submit).toHaveBeenCalledTimes(1)
    },
  )

  test.each([
    { name: 'the default interval', pollIntervalMs: undefined, interval: 1_000 },
    { name: 'a configured interval', pollIntervalMs: 250, interval: 250 },
  ])('polls pending transfers at $name', async ({ pollIntervalMs, interval }) => {
    vi.useFakeTimers()
    const f = setup()
    f.status.mockImplementationOnce(() => ({ status: 'pending' as 'completed' }))
    const { pollIntervalMs: _interval, ...options } = f.options
    const preparation = crossChainFund(
      pollIntervalMs === undefined ? options : { ...options, pollIntervalMs },
    ).prepare(requirement, { signal, policy })
    await vi.advanceTimersByTimeAsync(interval - 1)
    expect(f.status).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.status).toHaveBeenCalledTimes(2)
    await expect(preparation).resolves.toMatchObject({ funding: { status: 'acquired' } })
  })

  test('cancels waiting but persists a late submission reference for recovery', async () => {
    const controller = new AbortController()
    const f = setup({
      submit: async () => {
        controller.abort(new Error('stopped'))
        return { reference: 'late-reference' }
      },
    })
    await expect(
      crossChainFund(f.options).prepare(requirement, { policy, signal: controller.signal }),
    ).rejects.toMatchObject({ operationId: 'operation' })
    await vi.waitFor(() => expect(f.entries.get('operation')?.reference).toBe('late-reference'))
    await expect(
      crossChainFund(f.options).prepare(requirement, { signal, policy }),
    ).resolves.toBeDefined()
  })

  test('aborts a pending status poll without another submission', async () => {
    const controller = new AbortController()
    const f = setup({ status: () => ({ status: 'pending' }) })
    const pending = crossChainFund({
      ...fundingState(),
      ...f.options,
      pollIntervalMs: 5000,
    }).prepare(requirement, {
      policy,
      signal: controller.signal,
    })
    const rejected = expect(pending).rejects.toMatchObject({ operationId: 'operation' })
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce())
    controller.abort()
    await rejected
  })

  test.each<{
    name: string
    interrupt: (f: ReturnType<typeof setup>, cancel: () => void) => void
    calls: Readonly<Record<'balance' | 'quote' | 'submit' | 'status', number>>
    claimed: boolean
  }>([
    {
      name: 'the destination balance read',
      interrupt: (f, cancel) =>
        f.balance.mockImplementationOnce(() => {
          cancel()
          return 0n
        }),
      calls: { balance: 1, quote: 0, submit: 0, status: 0 },
      claimed: false,
    },
    {
      name: 'a quote',
      interrupt: (f, cancel) =>
        f.quote.mockImplementationOnce((request) => {
          cancel()
          return quote(request)
        }),
      calls: { balance: 1, quote: 1, submit: 0, status: 0 },
      claimed: false,
    },
    {
      name: 'submission',
      interrupt: (f, cancel) =>
        f.submit.mockImplementationOnce(() => {
          cancel()
          return { reference: 'transfer-id' }
        }),
      calls: { balance: 1, quote: 1, submit: 1, status: 0 },
      claimed: true,
    },
    {
      name: 'the completion report',
      interrupt: (f, cancel) =>
        f.status.mockImplementationOnce(() => ({
          get status() {
            cancel()
            return 'completed' as const
          },
        })),
      calls: { balance: 1, quote: 1, submit: 1, status: 1 },
      claimed: true,
    },
  ])(
    'stops funding work after cancellation during $name',
    async ({ interrupt, calls, claimed }) => {
      const f = setup()
      const controller = new AbortController()
      const cause = new Error('cancelled')
      interrupt(f, () => controller.abort(cause))

      const error = await rejectionOf(
        crossChainFund(f.options).prepare(requirement, { policy, signal: controller.signal }),
      )
      expect(error).toStrictEqual(new CrossChainRecoveryError('operation', { cause }))
      await drain()
      expect({
        balance: f.balance.mock.calls.length,
        quote: f.quote.mock.calls.length,
        submit: f.submit.mock.calls.length,
        status: f.status.mock.calls.length,
      }).toEqual(calls)
      expect(f.entries.has('operation')).toBe(claimed)
      expect(f.entries.get('operation')?.reference).toBe(claimed ? 'transfer-id' : undefined)
    },
  )

  test('rejects operation reuse for another payment or source account', async () => {
    const f = setup()
    await crossChainFund(f.options).prepare(requirement, { signal, policy })
    await expect(
      crossChainFund(f.options).prepare({ ...requirement, amount: 101n }, { signal, policy }),
    ).rejects.toThrow('different funding intent')
    await expect(
      crossChainFund({
        ...fundingState(),
        ...f.options,
        from: { ...from, account: asset },
      }).prepare(requirement, { signal, policy }),
    ).rejects.toThrow('different funding intent')
    await expect(
      crossChainFund({
        ...fundingState(),
        ...f.options,
        routes: [{ ...f.route, name: 'other' }],
      }).prepare(requirement, { signal, policy }),
    ).rejects.toMatchObject({ operationId: 'operation' })
    f.setBalance(0n)
    f.status.mockImplementation(() => ({ status: 'completed' }))
    await expect(
      crossChainFund(f.options).prepare(requirement, { signal, policy }),
    ).rejects.toMatchObject({
      operationId: 'operation',
    })
  })

  test('checks expiry again after durable storage, before submitting', async () => {
    const f = setup()
    const claim = f.store.claim
    const operations: CrossChainOperationStore = {
      ...f.store,
      claim: async (operation) => {
        const result = await claim(operation)
        vi.useFakeTimers()
        vi.setSystemTime(new Date(operation.quote.expiresAt * 1000 + 1))
        return result
      },
    }
    await expect(
      crossChainFund({ ...fundingState(), ...f.options, operations }).prepare(requirement, {
        signal,
        policy,
      }),
    ).rejects.toStrictEqual(
      new CrossChainRecoveryError('operation', {
        cause: new FundingError('Cross-chain quote expired before submission'),
      }),
    )
    expect(f.submit).not.toHaveBeenCalled()
    expect(f.entries.has('operation')).toBe(true)
  })

  function interruptedClaim(
    f: ReturnType<typeof setup>,
    interrupt: (operation: CrossChainOperation) => void,
    release: NonNullable<CrossChainOperationStore['release']> = (id) => {
      f.entries.delete(id)
    },
  ): CrossChainOperationStore {
    return {
      ...f.store,
      claim: async (operation) => {
        const result = await f.store.claim(operation)
        interrupt(operation)
        return result
      },
      release,
    }
  }

  const expire = (operation: CrossChainOperation) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(operation.quote.expiresAt * 1000 + 1))
  }

  test('releases a claim whose quote expired before submission so it can be retried', async () => {
    const f = setup()
    const failure = await Promise.resolve(
      crossChainFund({ ...f.options, operations: interruptedClaim(f, expire) }).prepare(
        requirement,
        { signal, policy },
      ),
    ).catch((error: unknown) => error)
    expect(failure).toStrictEqual(new FundingError('Cross-chain quote expired before submission'))
    expect(f.submit).not.toHaveBeenCalled()
    expect(f.entries.has('operation')).toBe(false)
    vi.useRealTimers()
    await expect(
      crossChainFund(f.options).prepare(requirement, { signal, policy }),
    ).resolves.toMatchObject({
      funding: { status: 'acquired' },
    })
  })

  test('reports cancellation during a claim as ambiguous, then releases it unsubmitted', async () => {
    const f = setup()
    const controller = new AbortController()
    const operations = interruptedClaim(f, () => controller.abort(new Error('cancelled')))
    await expect(
      crossChainFund({ ...f.options, operations }).prepare(requirement, {
        policy,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ operationId: 'operation' })
    await vi.waitFor(() => expect(f.entries.has('operation')).toBe(false))
    expect(f.submit).not.toHaveBeenCalled()
  })

  test('keeps an unsubmittable claim for reconciliation when release fails', async () => {
    const f = setup()
    const operations = interruptedClaim(f, expire, () => {
      throw new Error('storage down')
    })
    await expect(
      crossChainFund({ ...f.options, operations }).prepare(requirement, { signal, policy }),
    ).rejects.toMatchObject({ operationId: 'operation', cause: new Error('storage down') })
    expect(f.entries.has('operation')).toBe(true)
  })

  test('treats cancellation during the saved-operation lookup as ambiguous', async () => {
    const f = setup()
    const controller = new AbortController()
    const operations: CrossChainOperationStore = {
      ...f.store,
      get: () => {
        controller.abort(new Error('cancelled'))
        return new Promise(() => undefined)
      },
    }
    await expect(
      crossChainFund({ ...f.options, operations }).prepare(requirement, {
        policy,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ operationId: 'operation' })
    expect(f.submit).not.toHaveBeenCalled()
  })

  test.each([
    {
      name: 'without recipient or resource',
      terms: {},
      legacyKey: 'x402:exact:eip155:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913:100::',
    },
    {
      name: 'with recipient and resource',
      terms: { recipient: account, resource: 'https://api.example/paid' },
      legacyKey:
        'x402:exact:eip155:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913:100:' +
        '0x0000000000000000000000000000000000000001:https://api.example/paid',
    },
  ])(
    'reconciles an operation saved with the legacy colon-delimited key $name',
    async ({ terms, legacyKey }) => {
      const f = setup()
      const payment = { ...requirement, ...terms }
      await crossChainFund(f.options).prepare(payment, { signal, policy })
      const saved = f.entries.get('operation')
      if (!saved) throw new Error('Expected a saved operation')
      f.entries.set('operation', { ...saved, requirementKey: legacyKey })
      await expect(
        crossChainFund(f.options).prepare(payment, { signal, policy }),
      ).resolves.toMatchObject({
        funding: { status: 'acquired' },
      })
      expect(f.submit).toHaveBeenCalledTimes(1)
    },
  )

  test.each([
    {
      name: 'fails',
      claim: () => {
        throw storageDown
      },
      cause: storageDown,
    },
    { name: 'is lost to another worker', claim: () => false, cause: undefined },
  ])('stops before submission when the durable claim $name', async ({ claim, cause }) => {
    const f = setup()
    const error = await rejectionOf(
      crossChainFund({ ...f.options, operations: { ...f.store, claim } }).prepare(requirement, {
        signal,
        policy,
      }),
    )
    expect(error).toStrictEqual(new CrossChainRecoveryError('operation', { cause }))
    expect((error as Error).cause).toBe(cause)
    expect(f.submit).not.toHaveBeenCalled()
  })

  test('rejects empty submission references', async () => {
    const f = setup({ submit: () => ({ reference: ' ' }) })
    await expect(
      crossChainFund(f.options).prepare(requirement, { signal, policy }),
    ).rejects.toStrictEqual(
      new CrossChainRecoveryError('operation', {
        cause: new FundingError('Cross-chain submission has no reference'),
      }),
    )
    expect(f.status).not.toHaveBeenCalled()
  })

  test('requires durable storage, stable operation identity, and positive polling intervals', () => {
    const f = setup()
    const { operations: _store, ...withoutStore } = f.options
    const { operationId: _id, ...withoutId } = f.options
    expect(() => crossChainFund(withoutStore as CrossChainFundOptions)).toThrow('operation store')
    expect(() => crossChainFund(withoutId as CrossChainFundOptions)).toThrow('stable operation ID')
    expect(() => crossChainFund({ ...fundingState(), ...f.options, pollIntervalMs: 0 })).toThrow(
      'pollIntervalMs',
    )
  })
})

describe('quote guarantees and funding limits', () => {
  test.each<{
    name: string
    changes: Readonly<Record<string, unknown>>
    executionMode?: 'bounded' | 'provider-managed'
    limits?: typeof policy
  }>([
    { name: 'minimum output below the shortfall', changes: { minAmountOut: 99n } },
    { name: 'output below its minimum', changes: { amountOut: 99n } },
    { name: 'non-bigint output', changes: { amountOut: 100 } },
    { name: 'non-bigint minimum output', changes: { minAmountOut: 100 } },
    { name: 'maximum input below the quote', changes: { maxAmountIn: 99n } },
    { name: 'maximum input above slippage', changes: { maxAmountIn: 102n } },
    { name: 'non-bigint maximum input', changes: { maxAmountIn: 101 }, limits: uncapped },
    { name: 'missing expiry', changes: { expiresAt: undefined } },
    { name: 'missing fees', changes: { fees: undefined } },
    { name: 'fee above its cap', changes: { fees: [gasFee(4n)] } },
    {
      name: 'maximum input above its cap',
      changes: {},
      limits: resolvePolicy({
        maxFundingSpend: [
          { network: from.network, asset: from.asset, amount: 100n },
          { network: from.network, asset: gas, amount: 3n },
        ],
      }),
    },
    { name: 'negative fee', changes: { fees: [gasFee(-1n)] } },
    {
      name: 'fee without a network',
      changes: { fees: [{ ...gasFee(0n), network: '' }] },
      limits: uncapped,
    },
    {
      name: 'fee without an asset',
      changes: { fees: [{ ...gasFee(0n), asset: '' }] },
      limits: uncapped,
    },
    { name: 'non-bigint fee', changes: { fees: [{ ...gasFee(0n), amount: 1 }] }, limits: uncapped },
    {
      name: 'fee of an unknown kind',
      changes: { fees: [{ ...gasFee(0n), kind: 'bridge' }] },
      limits: uncapped,
    },
    {
      name: 'fee without an inclusion flag',
      changes: { fees: [{ ...gasFee(0n), includedInAmountIn: undefined }] },
      limits: uncapped,
    },
    {
      name: 'included fee in another asset',
      changes: { fees: [{ ...gasFee(1n), includedInAmountIn: true }] },
    },
    {
      name: 'included fee on another network',
      changes: { fees: [{ ...inputFee(1n), network: 'eip155:1' }] },
    },
    { name: 'included fee above the maximum input', changes: { fees: [inputFee(102n)] } },
    {
      name: 'a provider-managed estimate under a spend cap',
      executionMode: 'provider-managed',
      changes: {},
    },
    ...[
      { name: 'minimum output below the shortfall', changes: { minAmountOut: 99n } },
      { name: 'output below its minimum', changes: { amountOut: 99n } },
      { name: 'non-bigint output', changes: { amountOut: 100 } },
      { name: 'non-bigint minimum output', changes: { minAmountOut: 100 } },
      { name: 'missing expiry', changes: { expiresAt: undefined } },
    ].map((row) => ({
      ...row,
      name: `provider-managed ${row.name}`,
      executionMode: 'provider-managed' as const,
      limits: uncapped,
    })),
  ])(
    'declines a quote with $name',
    async ({ changes, executionMode = 'bounded', limits = policy }) => {
      const f = setup({
        executionMode,
        quote: (request) => ({ ...quote(request), ...changes }) as BoundedCrossChainQuote,
      })
      const error = await rejectionOf(
        crossChainFund(f.options).prepare(requirement, { signal, policy: limits }),
      )
      expect(error).toStrictEqual(
        new NoRouteError('No trusted cross-chain route can fund the payment'),
      )
      expect((error as Error).cause).toBeUndefined()
      expect(f.submit).not.toHaveBeenCalled()
    },
  )

  test.each<{
    name: string
    changes?: Readonly<Record<string, unknown>>
    executionMode?: 'bounded' | 'provider-managed'
    limits?: typeof policy
  }>([
    { name: 'zero fees', changes: { fees: [gasFee(0n), inputFee(0n)] } },
    {
      name: 'an included fee equal to the maximum input',
      changes: { fees: [gasFee(3n), inputFee(101n)] },
    },
    {
      name: 'spend equal to its caps',
      limits: resolvePolicy({
        maxFundingSpend: [
          { network: from.network, asset: from.asset, amount: 101n },
          { network: from.network, asset: gas, amount: 3n },
        ],
      }),
    },
    {
      name: 'overdelivery whose minimum covers the shortfall',
      changes: { amountOut: 120n, minAmountOut: 110n },
    },
    {
      name: 'an uncapped provider-managed estimate',
      executionMode: 'provider-managed',
      limits: uncapped,
    },
  ])(
    'accepts a quote with $name',
    async ({ changes = {}, executionMode = 'bounded', limits = policy }) => {
      const f = setup({
        executionMode,
        quote: (request) => ({ ...quote(request), ...changes }) as BoundedCrossChainQuote,
      })
      await expect(
        crossChainFund(f.options).prepare(requirement, { signal, policy: limits }),
      ).resolves.toMatchObject({ funding: { status: 'acquired', amountOut: 100n } })
      expect(f.submit).toHaveBeenCalledOnce()
    },
  )

  test('requires a cap for every additional fee asset and sums duplicate fee entries', async () => {
    const f = setup()
    await expect(
      crossChainFund(f.options).prepare(requirement, {
        signal,
        policy: resolvePolicy({
          maxFundingSpend: [{ network: from.network, asset, amount: 1000n }],
        }),
      }),
    ).rejects.toThrow('No trusted cross-chain route')
    const costly = setup({
      quote: (request) => {
        const q = quote(request)
        return { ...q, fees: [...q.fees, ...q.fees] }
      },
    })
    await expect(
      crossChainFund(costly.options).prepare(requirement, { signal, policy }),
    ).rejects.toThrow('No trusted cross-chain route')
  })

  test('tops up to target only below minimum, with its own budget and stable identity', async () => {
    const f = setup()
    const funder = crossChainFund(f.options)
    f.setBalance(80n)
    await expect(
      funder.ensureBalance({ minimum: 50n, target: 100n, operationId: 'top-up', policy }),
    ).resolves.toBeUndefined()
    f.setBalance(10n)
    await expect(
      funder.ensureBalance({ minimum: 50n, target: 100n, operationId: 'top-up', policy }),
    ).resolves.toMatchObject({ amountOut: 90n, status: 'acquired' })
    await funder.ensureBalance({ minimum: 50n, target: 100n, operationId: 'top-up', policy })
    expect(f.submit).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(f.entries.get('top-up')?.requirementKey))).toEqual(
      expect.arrayContaining(['funding', 'balance', to.network, to.asset.toLowerCase(), '100']),
    )
  })

  test.each([
    { name: 'above the minimum', balance: 51n, minimum: 50n, target: 100n },
    { name: 'at the minimum', balance: 50n, minimum: 50n, target: 100n },
    { name: 'at a zero minimum and target', balance: 0n, minimum: 0n, target: 0n },
  ])('leaves a balance $name untouched', async ({ balance, minimum, target }) => {
    const f = setup()
    f.setBalance(balance)
    await expect(
      crossChainFund(f.options).ensureBalance({ minimum, target, operationId: 'top-up', policy }),
    ).resolves.toBeUndefined()
    expect(f.quote).not.toHaveBeenCalled()
    expect(f.entries.size).toBe(0)
  })

  test.each([
    { name: 'below the minimum', balance: 49n, minimum: 50n, target: 100n, amountOut: 51n },
    {
      name: 'below a target equal to the minimum',
      balance: 49n,
      minimum: 50n,
      target: 50n,
      amountOut: 1n,
    },
  ])('tops up a balance $name to the target', async ({ balance, minimum, target, amountOut }) => {
    const f = setup()
    f.setBalance(balance)
    await expect(
      crossChainFund(f.options).ensureBalance({ minimum, target, operationId: 'top-up', policy }),
    ).resolves.toMatchObject({ amountOut, status: 'acquired' })
    expect(f.submit).toHaveBeenCalledOnce()
  })

  test.each([
    { minimum: -1n, target: 1n, operationId: 'a' },
    { minimum: 2n, target: 1n, operationId: 'a' },
    { minimum: 1n, target: 2n, operationId: '' },
    { minimum: 1n, target: 2n, operationId: ' ' },
  ])('validates replenishment settings %#', async (input) => {
    const f = setup()
    await expect(crossChainFund(f.options).ensureBalance(input)).rejects.toStrictEqual(
      new FundingError('Invalid balance replenishment settings'),
    )
    expect(f.balance).not.toHaveBeenCalled()
  })

  test('propagates cancellation and rejects unsupported funding spend policies', async () => {
    const prepare = vi.fn(() => undefined)
    const before = createBeforePayment({ funders: [{ name: 'old', prepare }], policy })
    await expect(before(requirement)).rejects.toThrow('does not enforce maxFundingSpend')
    expect(prepare).not.toHaveBeenCalled()
    const controller = new AbortController()
    const cancellable = createBeforePayment({
      funders: [
        {
          name: 'new',
          prepare: (_requirement, context) => {
            expect(context.signal).toBe(controller.signal)
            controller.abort(new Error('cancelled'))
          },
        },
      ],
    })
    await expect(cancellable(requirement, { signal: controller.signal })).rejects.toThrow(
      'cancelled',
    )
    await expect(cancellable(requirement, { signal: controller.signal })).rejects.toThrow(
      'cancelled',
    )
  })

  test.each([
    [{ network: '', asset, amount: 1n }],
    [{ network: from.network, asset: '', amount: 1n }],
    [{ network: from.network, asset, amount: -1n }],
    [
      { network: from.network, asset, amount: 1n },
      { network: from.network, asset, amount: 2n },
    ],
  ])('validates funding spend limits %#', (...limits) => {
    expect(() => resolvePolicy({ maxFundingSpend: limits })).toThrow('maxFundingSpend')
  })
})

describe('explicit recovery', () => {
  test('recovers a lost submission response without another quote or submission', async () => {
    const submit = vi.fn(() => {
      throw new Error('response lost')
    })
    const quoted = vi.fn(quote)
    const f = setup({ submit, quote: quoted })
    const funder = crossChainFund(f.options)
    await expect(funder.prepare(requirement, { signal, policy })).rejects.toMatchObject({
      operationId: 'operation',
    })
    await expect(funder.recover('operation')).resolves.toMatchObject({
      amountOut: 100n,
      reference: 'operation',
    })
    expect(f.entries.size).toBe(1)
    expect(submit).toHaveBeenCalledOnce()
    expect(quoted).toHaveBeenCalledOnce()
  })
  test('rejects unknown operations and routes', async () => {
    const f = setup()
    const funder = crossChainFund(f.options)
    await expect(funder.recover('missing')).rejects.toStrictEqual(
      new FundingError('Unknown funding operation'),
    )
    await funder.prepare(requirement, { signal, policy })
    const operation = f.entries.get('operation')
    if (!operation) throw new Error('Missing claimed operation')
    f.entries.set('operation', { ...operation, route: 'missing' })
    f.status.mockClear()
    const error = await rejectionOf(funder.recover('operation'))
    expect(error).toStrictEqual(new CrossChainRecoveryError('operation'))
    expect((error as Error).cause).toBeUndefined()
    expect(f.status).not.toHaveBeenCalled()
  })

  test.each([
    {
      name: 'source network',
      endpoints: { from: { ...from, chainId: 1, network: 'eip155:1' as const } },
    },
    { name: 'source asset', endpoints: { from: { ...from, asset: gas } } },
    { name: 'source account', endpoints: { from: { ...from, account: asset } } },
    {
      name: 'destination network',
      endpoints: { to: { ...to, chainId: 10, network: 'eip155:10' as const } },
    },
    { name: 'destination asset', endpoints: { to: { ...to, asset } } },
    { name: 'destination account', endpoints: { to: { ...to, account: asset } } },
  ])('rejects recovery through another $name', async ({ endpoints }) => {
    const f = setup()
    await crossChainFund(f.options).prepare(requirement, { signal, policy })
    f.status.mockClear()
    await expect(
      crossChainFund({ ...f.options, ...endpoints }).recover('operation'),
    ).rejects.toStrictEqual(new FundingError('Operation ID belongs to a different funding intent'))
    expect(f.status).not.toHaveBeenCalled()
  })

  test('reconciles a saved operation after its quote expires without releasing it', async () => {
    const f = setup({
      submit: () => {
        throw new Error('response lost')
      },
    })
    const release = vi.fn((id: string) => {
      f.entries.delete(id)
    })
    const funder = crossChainFund({ ...f.options, operations: { ...f.store, release } })
    await expect(funder.prepare(requirement, { signal, policy })).rejects.toMatchObject({
      operationId: 'operation',
    })
    const saved = f.entries.get('operation')
    if (!saved) throw new Error('Expected a saved operation')
    vi.useFakeTimers()
    vi.setSystemTime(new Date((saved.quote.expiresAt + 1) * 1000))
    await expect(funder.recover('operation')).resolves.toMatchObject({
      status: 'acquired',
      reference: 'operation',
    })
    expect(release).not.toHaveBeenCalled()
    expect(f.entries.has('operation')).toBe(true)
  })
  test('requires destination delivery and accepts a recovery deadline and cancellation', async () => {
    const f = setup()
    const funder = crossChainFund(f.options)
    await funder.prepare(requirement, { signal, policy })
    f.status.mockImplementation(() => ({ status: 'completed' }))
    f.setBalance(0n)
    await expect(funder.recover('operation', { deadlineSeconds: 5 })).rejects.toMatchObject({
      operationId: 'operation',
    })
    await expect(funder.recover('operation', { signal: AbortSignal.abort() })).rejects.toThrow()
    f.setBalance(100n)
    await expect(funder.recover('operation')).resolves.toMatchObject({ reference: 'transfer-id' })
    expect(f.submit).toHaveBeenCalledOnce()
  })
  test('retains estimated spend separately from provider-reported actual spend', async () => {
    const f = setup()
    const funder = crossChainFund(f.options)
    await funder.prepare(requirement, { signal, policy })
    const managed = crossChainFund({
      ...f.options,
      routes: [
        {
          name: f.route.name,
          executionMode: 'provider-managed',
          quote,
          submit: () => {
            throw new Error('must not submit')
          },
          status: () => ({ status: 'completed', amountIn: 99n }),
        },
      ],
    })
    await expect(managed.recover('operation')).resolves.toMatchObject({
      amountIn: 99n,
      quotedAmountIn: 100n,
    })
  })
})

describe('recovery failures', () => {
  test.each(['recover', 'prepare'] as const)(
    '%s preserves the operation ID on balance errors',
    async (method) => {
      const f = setup()
      await crossChainFund(f.options).prepare(requirement, { signal, policy })
      const rpcError = new Error('RPC unavailable')
      for (const balance of [
        () => Promise.reject(rpcError),
        () => -1n,
        () => '100' as unknown as bigint,
      ]) {
        const funder = crossChainFund({ ...f.options, balance })
        const result =
          method === 'recover'
            ? funder.recover('operation')
            : funder.prepare(requirement, { signal, policy })
        const error = await Promise.resolve(result).catch((error) => error)
        expect(error).toBeInstanceOf(CrossChainRecoveryError)
        expect(error.operationId).toBe('operation')
        expect(error.cause).toBeInstanceOf(Error)
        expect(error.cause.message).toMatch(/RPC unavailable|non-negative bigint/)
      }
      expect(f.submit).toHaveBeenCalledOnce()
    },
  )

  test.each([
    { name: 'the default deadline', recovery: {}, seconds: 30 },
    { name: 'an explicit deadline', recovery: { deadlineSeconds: 2 }, seconds: 2 },
  ])('bounds hung storage reads with $name', async ({ recovery, seconds }) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-08T00:00:00Z'))
    const f = setup()
    const get = vi.fn(() => new Promise<undefined>(() => undefined))
    const funder = crossChainFund({ ...f.options, operations: { ...f.store, get } })
    const settled = vi.fn()
    const failure = rejectionOf(funder.recover('operation', recovery)).finally(settled)
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    const error = await failure
    expect(error).toStrictEqual(
      new CrossChainRecoveryError('operation', {
        message: 'Cross-chain funding timed out; reconcile operation operation before retrying',
      }),
    )
    expect((error as Error).cause).toBeUndefined()
    expect(get).toHaveBeenCalledOnce()
    expect(f.status).not.toHaveBeenCalled()
    expect(f.submit).not.toHaveBeenCalled()
  })

  test('already-cancelled recovery never reads storage', async () => {
    const f = setup()
    const get = vi.fn(f.store.get)
    const funder = crossChainFund({ ...f.options, operations: { ...f.store, get } })
    const cause = new Error('Cancelled')
    await expect(
      funder.recover('operation', { signal: AbortSignal.abort(cause) }),
    ).rejects.toMatchObject({
      operationId: 'operation',
      cause,
    })
    expect(get).not.toHaveBeenCalled()
  })

  test('cancellation interrupts storage and a late result is never inspected', async () => {
    const f = setup()
    await crossChainFund(f.options).prepare(requirement, { signal, policy })
    const saved = f.entries.get('operation')
    if (!saved) throw new Error('Expected a saved operation')
    const inspected = vi.fn()
    let finish!: (operation: CrossChainOperation | undefined) => void
    const get = vi.fn(
      () =>
        new Promise<CrossChainOperation | undefined>((resolve) => {
          finish = resolve
        }),
    )
    const funder = crossChainFund({ ...f.options, operations: { ...f.store, get } })
    const controller = new AbortController()
    f.status.mockClear()
    const promise = funder.recover('operation', { signal: controller.signal })
    const rejected = expect(promise).rejects.toMatchObject({
      name: 'CrossChainRecoveryError',
      operationId: 'operation',
    })
    controller.abort()
    await rejected
    finish({
      ...saved,
      get requirementKey() {
        inspected()
        return saved.requirementKey
      },
    })
    await drain()
    expect(inspected).not.toHaveBeenCalled()
    expect(f.status).not.toHaveBeenCalled()
    expect(f.submit).toHaveBeenCalledOnce()
  })
})
