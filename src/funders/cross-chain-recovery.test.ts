import type { Address } from 'viem'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { fundingState } from '../../test/fixtures/cross-chain.js'
import { FundingError } from '../core/errors.js'
import { resolvePolicy } from '../core/policy.js'
import { createBeforePayment } from '../core/prepare.js'
import type {
  BoundedCrossChainQuote,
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
    fees: [
      { network: from.network, asset: gas, amount: 3n, kind: 'gas', includedInAmountIn: false },
      {
        network: from.network,
        asset: from.asset,
        amount: 1n,
        kind: 'provider',
        includedInAmountIn: true,
      },
    ],
  }
}

function setup(overrides: Partial<CrossChainRoute<BoundedCrossChainQuote>> = {}) {
  const { entries, store } = memoryStore()
  let balance = 0n
  const submit = vi.fn(() => ({ reference: 'transfer-id' }))
  const status = vi.fn(() => {
    balance = 100n
    return { status: 'completed' as const }
  })
  const route: CrossChainRoute<BoundedCrossChainQuote> = {
    name: 'resumable',
    quote,
    submit,
    status,
    ...overrides,
  }
  const options: CrossChainFundOptions = {
    from,
    to,
    routes: [route],
    balance: () => balance,
    operations: store,
    operationId: () => 'operation',
    pollIntervalMs: 1,
  }
  return {
    options,
    entries,
    store,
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

  test('polls pending transfers until completion', async () => {
    const f = setup()
    f.status.mockImplementationOnce(() => ({ status: 'pending' as 'completed' }))
    await expect(
      crossChainFund(f.options).prepare(requirement, { signal, policy }),
    ).resolves.toBeDefined()
    expect(f.status).toHaveBeenCalledTimes(2)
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
    ).rejects.toMatchObject({ operationId: 'operation' })
    expect(f.submit).not.toHaveBeenCalled()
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
    expect(failure).toBeInstanceOf(FundingError)
    expect(failure).not.toBeInstanceOf(CrossChainRecoveryError)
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

  test('reconciles an operation saved with the legacy colon-delimited requirement key', async () => {
    const f = setup()
    await crossChainFund(f.options).prepare(requirement, { signal, policy })
    const saved = f.entries.get('operation')
    if (!saved) throw new Error('Expected a saved operation')
    const legacyKey = [
      requirement.protocol,
      requirement.method,
      requirement.network,
      requirement.asset.toLowerCase(),
      requirement.amount,
      '',
      '',
    ].join(':')
    f.entries.set('operation', { ...saved, requirementKey: legacyKey })
    await expect(
      crossChainFund(f.options).prepare(requirement, { signal, policy }),
    ).resolves.toMatchObject({
      funding: { status: 'acquired' },
    })
    expect(f.submit).toHaveBeenCalledTimes(1)
  })

  test('stops before submission if the durable write fails', async () => {
    const f = setup()
    await expect(
      crossChainFund({
        ...fundingState(),
        ...f.options,
        operations: {
          ...f.store,
          claim: () => {
            throw new Error('storage down')
          },
        },
      }).prepare(requirement, { signal, policy }),
    ).rejects.toThrow()
    expect(f.submit).not.toHaveBeenCalled()
  })

  test('rejects empty submission references', async () => {
    const f = setup({ submit: () => ({ reference: ' ' }) })
    await expect(
      crossChainFund(f.options).prepare(requirement, { signal, policy }),
    ).rejects.toMatchObject({
      operationId: 'operation',
    })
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
  test.each([
    { minAmountOut: 99n },
    { amountOut: 99n },
    { maxAmountIn: 99n },
    { maxAmountIn: 102n },
    { expiresAt: undefined },
    { fees: undefined },
    {
      fees: [
        { network: from.network, asset: gas, amount: 4n, kind: 'gas', includedInAmountIn: false },
      ],
    },
    {
      fees: [
        { network: from.network, asset: gas, amount: -1n, kind: 'gas', includedInAmountIn: false },
      ],
    },
    {
      fees: [
        { network: from.network, asset: gas, amount: 1n, kind: 'gas', includedInAmountIn: true },
      ],
    },
  ])('rejects insufficient guarantees or excessive fees %#', async (changes) => {
    const f = setup({
      quote: (request) => ({ ...quote(request), ...changes }) as BoundedCrossChainQuote,
    })
    await expect(
      crossChainFund(f.options).prepare(requirement, { signal, policy }),
    ).rejects.toThrow('No trusted cross-chain route')
    expect(f.submit).not.toHaveBeenCalled()
  })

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

  test('accepts overdelivery when its minimum covers the shortfall', async () => {
    const f = setup({
      quote: (request) => ({ ...quote(request), amountOut: 120n, minAmountOut: 110n }),
    })
    await expect(
      crossChainFund(f.options).prepare(requirement, { signal, policy }),
    ).resolves.toBeDefined()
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
    expect(f.entries.has('top-up')).toBe(true)
  })

  test.each([
    { minimum: -1n, target: 1n, operationId: 'a' },
    { minimum: 2n, target: 1n, operationId: 'a' },
    { minimum: 1n, target: 2n, operationId: '' },
  ])('validates replenishment settings %#', async (input) => {
    await expect(crossChainFund(setup().options).ensureBalance(input)).rejects.toThrow(
      'Invalid balance',
    )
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
    await expect(funder.recover('missing')).rejects.toThrow('Unknown funding operation')
    await funder.prepare(requirement, { signal, policy })
    const operation = f.entries.get('operation')
    if (!operation) throw new Error('Missing claimed operation')
    f.entries.set('operation', { ...operation, route: 'missing' })
    await expect(funder.recover('operation')).rejects.toMatchObject({ operationId: 'operation' })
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

  test.each([undefined, 2])(
    'bounds hung storage reads with deadline %s',
    async (deadlineSeconds) => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-10-08T00:00:00Z'))
      const f = setup()
      const get = vi.fn(() => new Promise<undefined>(() => undefined))
      const funder = crossChainFund({ ...f.options, operations: { ...f.store, get } })
      const promise = funder.recover(
        'operation',
        deadlineSeconds === undefined ? {} : { deadlineSeconds },
      )
      const rejected = expect(promise).rejects.toMatchObject({
        name: 'CrossChainRecoveryError',
        operationId: 'operation',
      })
      await vi.advanceTimersByTimeAsync((deadlineSeconds ?? 30) * 1000)
      await rejected
      expect(get).toHaveBeenCalledOnce()
      expect(f.status).not.toHaveBeenCalled()
      expect(f.submit).not.toHaveBeenCalled()
    },
  )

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

  test('cancellation interrupts storage and late completion never calls the provider', async () => {
    const f = setup()
    await crossChainFund(f.options).prepare(requirement, { signal, policy })
    const saved = f.entries.get('operation')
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
    finish(saved)
    await Promise.resolve()
    expect(f.status).not.toHaveBeenCalled()
    expect(f.submit).toHaveBeenCalledOnce()
  })
})
