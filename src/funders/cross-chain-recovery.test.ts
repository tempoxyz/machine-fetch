import type { Address } from 'viem'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { baseUsdcAccount, tempoOusdAccount } from '../../test/fixtures/accounts.js'
import { FundingError, FundingRecoveryError, InvalidConfigurationError } from '../core/errors.js'
import { resolvePolicy } from '../core/policy.js'
import { createBeforePayment } from '../core/prepare.js'
import { acquiredReceipt } from '../core/receipt.js'
import type {
  BoundedCrossChainQuote,
  CrossChainFee,
  CrossChainFunderOptions,
  CrossChainOperation,
  CrossChainOperationStore,
  CrossChainRequest,
  CrossChainRoute,
} from '../interfaces/cross-chain.js'
import type { FundContext } from '../interfaces/funder.js'
import { crossChainFunder, OperationMismatchError } from './cross-chain.js'

const signal = new AbortController().signal

const account: Address = '0x0000000000000000000000000000000000000001'
const asset: Address = '0x0000000000000000000000000000000000000002'
const gas: Address = '0x0000000000000000000000000000000000000000'
const from = { ...tempoOusdAccount(account), asset }
const to = baseUsdcAccount(account)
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
const storageDown = new Error('storage down')
const reconcile = (cause?: unknown, reference?: string) =>
  new FundingRecoveryError('operation', {
    ...(cause === undefined ? {} : { cause }),
    ...(reference === undefined ? {} : { reference }),
  })
const undelivered = (reference?: string) =>
  new FundingRecoveryError('operation', {
    message:
      'Cross-chain confirmation did not acquire the required balance; reconcile operation operation before retrying',
    ...(reference === undefined ? {} : { reference }),
  })
const timedOut = new FundingRecoveryError('operation', {
  message: 'Cross-chain funding timed out; reconcile operation operation before retrying',
})

const rejectionOf = (work: unknown) => Promise.resolve(work).catch((error: unknown) => error)
const context = (overrides: Partial<FundContext> = {}): FundContext => ({
  operationId: 'operation',
  signal,
  policy,
  ...overrides,
})

/** Lets detached funding work finish after the caller has already been rejected. */
const drain = () => new Promise((resolve) => setTimeout(resolve))

const gasFee = (amount: bigint): CrossChainFee => ({
  network: from.network,
  asset: gas,
  amount,
  kind: 'gas',
  includedInAmountIn: false,
})

function quote(request: CrossChainRequest): BoundedCrossChainQuote {
  return {
    amountIn: 100n,
    maxAmountIn: 101n,
    amountOut: request.amountOut,
    minAmountOut: request.amountOut,
    reference: 'quote-id',
    expiresAt: request.deadlineAt,
    fees: [gasFee(3n)],
  }
}

/** The receipt for acquiring the whole payment through the default route. */
function receipt(extra: Readonly<{ amount?: bigint; reference?: string }> = {}) {
  return acquiredReceipt({
    route: 'resumable',
    input: { network: from.network, asset: from.asset, quotedAmount: 100n, amount: extra.amount },
    output: { network: to.network, asset: to.asset, amount: 100n },
    reference: extra.reference,
  })
}

function memoryStore() {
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
      const operation = entries.get(id) as CrossChainOperation
      entries.set(id, { ...operation, reference })
    },
  }
  return { entries, store }
}

function setup(overrides: Partial<CrossChainRoute<BoundedCrossChainQuote>> = {}) {
  const { entries, store } = memoryStore()
  let balance = 0n
  const readBalance = vi.fn(() => balance)
  const quoted = vi.fn(quote)
  const submit = vi.fn(() => ({ reference: 'transfer-id' }))
  const status = vi.fn((): ReturnType<CrossChainRoute['status']> => {
    balance = 100n
    return { status: 'completed' }
  })
  const route: CrossChainRoute<BoundedCrossChainQuote> = {
    name: 'resumable',
    quote: quoted,
    submit,
    status,
    ...overrides,
  }
  const options: CrossChainFunderOptions = {
    from,
    to,
    routes: [route],
    balance: readBalance,
    operations: store,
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

/** Balance poll interval for tests that wait out a deadline on fake timers. */
const slowPoll = 1_000

/** The deadline a cross-chain funder applies when the policy leaves it unset. */
const crossChainDeadlineMs = 300_000

/** Fake timers on a whole second, so deadlines fall on exact instants. */
function fakeClock(): void {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-08T00:00:00Z'))
}

/**
 * Matches a rejection that arrives only within the last poll interval before the deadline,
 * because confirmation polls the destination balance until then. Install {@link fakeClock} and use
 * {@link slowPoll} before the work starts.
 */
async function rejectsAtDeadline(
  work: () => unknown,
  expected: unknown,
  deadlineMs = crossChainDeadlineMs,
): Promise<void> {
  const settled = vi.fn()
  const result = rejectionOf(work()).finally(settled)
  await vi.advanceTimersByTimeAsync(deadlineMs - slowPoll - 1)
  expect(settled).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(slowPoll + 1)
  const error = await result
  expect(error).toStrictEqual(expected)
  expect((error as Error).cause).toStrictEqual((expected as Error).cause)
}

/** Matches a rejection exactly, including an absent cause, which toStrictEqual alone ignores. */
async function rejectsExactly(work: unknown, expected: unknown): Promise<void> {
  const error = await Promise.resolve(work).catch((failure: unknown) => failure)
  expect(error).toStrictEqual(expected)
  expect((error as Error).cause).toStrictEqual((expected as Error).cause)
}

afterEach(() => vi.useRealTimers())

describe('resumable funding', () => {
  test('runs through the core funding pipeline under the request operation ID', async () => {
    const f = setup()
    const before = createBeforePayment({ funders: [crossChainFunder(f.options)], ...policy })
    await expect(before(requirement, { operationId: 'operation', signal })).resolves.toStrictEqual({
      funding: receipt({ reference: 'transfer-id' }),
    })
    expect(f.submit).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ operationId: 'operation' }) }),
    )
    expect([...f.entries.keys()]).toEqual(['operation'])
  })

  test('saves intent before submission and resumes across funder instances without requoting', async () => {
    const f = setup()
    f.submit.mockImplementation(() => {
      expect(f.entries.get('operation')?.reference).toBeUndefined()
      expect(f.entries.get('operation')?.quote).toStrictEqual(
        quote(f.quote.mock.calls[0]?.[0] as CrossChainRequest),
      )
      return { reference: 'transfer-id' }
    })
    await expect(
      crossChainFunder(f.options).prepare(requirement, context()),
    ).resolves.toStrictEqual({
      funding: receipt({ reference: 'transfer-id' }),
    })
    expect(f.entries.get('operation')?.reference).toBe('transfer-id')
    await expect(
      crossChainFunder(f.options).prepare(requirement, context()),
    ).resolves.toStrictEqual({
      funding: receipt({ reference: 'transfer-id' }),
    })
    expect(f.quote).toHaveBeenCalledOnce()
    expect(f.submit).toHaveBeenCalledOnce()
    expect(f.status).toHaveBeenCalledTimes(2)
  })

  test('recovers a submission whose response was lost using the saved quote identity', async () => {
    const cause = new Error('response lost')
    const f = setup({
      submit: () => {
        throw cause
      },
    })
    await rejectsExactly(
      crossChainFunder(f.options).prepare(requirement, context()),
      reconcile(cause),
    )
    expect(f.entries.get('operation')?.reference).toBeUndefined()
    await expect(
      crossChainFunder(f.options).prepare(requirement, context()),
    ).resolves.toStrictEqual({
      funding: receipt(),
    })
    expect(f.status).toHaveBeenCalledWith(
      expect.objectContaining({ quote: expect.objectContaining({ reference: 'quote-id' }) }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
  })

  test('never broadcasts twice when concurrent workers race to claim an operation', async () => {
    const f = setup()
    const results = await Promise.allSettled(
      [1, 2].map(() => crossChainFunder(f.options).prepare(requirement, context())),
    )
    expect(results.some((result) => result.status === 'fulfilled')).toBe(true)
    for (const result of results)
      if (result.status === 'rejected') expect(result.reason).toStrictEqual(reconcile())
    expect(f.submit).toHaveBeenCalledOnce()
  })

  test.each(['refunded', 'actionRequired'] as const)(
    'does not pay or resubmit after %s',
    async (status) => {
      const f = setup({ status: () => ({ status }) })
      const error = reconcile(
        new FundingError(`Cross-chain operation requires reconciliation: ${status}`),
        'transfer-id',
      )
      for (let i = 0; i < 2; i++)
        await rejectsExactly(crossChainFunder(f.options).prepare(requirement, context()), error)
      expect(f.submit).toHaveBeenCalledOnce()
    },
  )

  test.each([
    { name: 'the default interval', pollIntervalMs: undefined, interval: 1_000 },
    { name: 'a configured interval', pollIntervalMs: 250, interval: 250 },
  ])('polls pending transfers at $name', async ({ pollIntervalMs, interval }) => {
    vi.useFakeTimers()
    const f = setup()
    f.status.mockImplementationOnce(() => ({ status: 'pending' }))
    const { pollIntervalMs: _interval, ...options } = f.options
    const preparation = crossChainFunder(
      pollIntervalMs === undefined ? options : { ...options, pollIntervalMs },
    ).prepare(requirement, context())
    await vi.advanceTimersByTimeAsync(interval - 1)
    expect(f.status).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.status).toHaveBeenCalledTimes(2)
    await expect(preparation).resolves.toMatchObject({ funding: { status: 'acquired' } })
  })

  test('cancels waiting but persists a late submission reference for recovery', async () => {
    const controller = new AbortController()
    const cause = new Error('stopped')
    const f = setup({
      submit: async () => {
        controller.abort(cause)
        return { reference: 'late-reference' }
      },
    })
    await rejectsExactly(
      crossChainFunder(f.options).prepare(requirement, context({ signal: controller.signal })),
      reconcile(cause),
    )
    await vi.waitFor(() => expect(f.entries.get('operation')?.reference).toBe('late-reference'))
    await expect(
      crossChainFunder(f.options).prepare(requirement, context()),
    ).resolves.toStrictEqual({
      funding: receipt({ reference: 'late-reference' }),
    })
  })

  test('aborts a pending status poll without another submission', async () => {
    const controller = new AbortController()
    const f = setup({ status: () => ({ status: 'pending' }) })
    const pending = crossChainFunder({ ...f.options, pollIntervalMs: 5000 }).prepare(
      requirement,
      context({ signal: controller.signal }),
    )
    const cause = new Error('stopped')
    const rejected = expect(pending).rejects.toStrictEqual(reconcile(cause))
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce())
    controller.abort(cause)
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
        crossChainFunder(f.options).prepare(requirement, context({ signal: controller.signal })),
      )
      expect(error).toStrictEqual(reconcile(cause))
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

  test('requires reconciliation when a saved operation names an unconfigured route', async () => {
    const f = setup()
    await crossChainFunder(f.options).prepare(requirement, context())
    f.status.mockClear()
    await rejectsExactly(
      crossChainFunder({ ...f.options, routes: [{ ...f.route, name: 'other' }] }).prepare(
        requirement,
        context(),
      ),
      reconcile(undefined, 'transfer-id'),
    )
    expect(f.status).not.toHaveBeenCalled()
  })

  test('requires reconciliation when a resumed operation lacks the destination balance', async () => {
    const f = setup()
    await crossChainFunder(f.options).prepare(requirement, context())
    f.setBalance(99n)
    f.status.mockImplementation(() => ({ status: 'completed' }))
    fakeClock()
    await rejectsAtDeadline(
      () =>
        crossChainFunder({ ...f.options, pollIntervalMs: slowPoll }).prepare(
          requirement,
          context(),
        ),
      undelivered('transfer-id'),
    )
  })

  test('checks expiry again after durable storage, before submitting', async () => {
    const f = setup()
    const claim = f.store.claim
    const operations: CrossChainOperationStore = {
      ...f.store,
      claim: async (operation) => {
        const result = await claim(operation)
        vi.useFakeTimers()
        vi.setSystemTime(new Date(operation.quote.expiresAt + 1))
        return result
      },
    }
    await rejectsExactly(
      crossChainFunder({ ...f.options, operations }).prepare(requirement, context()),
      reconcile(new FundingError('Cross-chain quote expired before submission')),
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
    vi.setSystemTime(new Date(operation.quote.expiresAt + 1))
  }

  test('releases a claim whose quote expired before submission so it can be retried', async () => {
    const f = setup()
    await rejectsExactly(
      crossChainFunder({ ...f.options, operations: interruptedClaim(f, expire) }).prepare(
        requirement,
        context(),
      ),
      new FundingError('Cross-chain quote expired before submission'),
    )
    expect(f.submit).not.toHaveBeenCalled()
    expect(f.entries.has('operation')).toBe(false)
    vi.useRealTimers()
    await expect(
      crossChainFunder(f.options).prepare(requirement, context()),
    ).resolves.toStrictEqual({
      funding: receipt({ reference: 'transfer-id' }),
    })
  })

  test('releases a claim cancelled before submission, then fails plainly', async () => {
    const f = setup()
    const controller = new AbortController()
    const cause = new Error('cancelled')
    const operations = interruptedClaim(f, () => controller.abort(cause))
    await rejectsExactly(
      crossChainFunder({ ...f.options, operations }).prepare(
        requirement,
        context({ signal: controller.signal }),
      ),
      new FundingError('Cross-chain funding was cancelled before submission', { cause }),
    )
    expect(f.entries.has('operation')).toBe(false)
    expect(f.submit).not.toHaveBeenCalled()
  })

  test('waits for a cancelled claim to be released before failing', async () => {
    const f = setup()
    const controller = new AbortController()
    const cause = new Error('cancelled')
    let finish!: () => void
    const released = new Promise<void>((resolve) => {
      finish = resolve
    })
    const operations = interruptedClaim(
      f,
      () => controller.abort(cause),
      async (id) => {
        await released
        f.entries.delete(id)
      },
    )
    const settled = vi.fn()
    const work = Promise.resolve(
      crossChainFunder({ ...f.options, operations }).prepare(
        requirement,
        context({ signal: controller.signal }),
      ),
    ).catch((error: unknown) => {
      settled()
      return error
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(settled).not.toHaveBeenCalled()
    finish()
    expect(await work).toStrictEqual(
      new FundingError('Cross-chain funding was cancelled before submission', { cause }),
    )
    expect(f.entries.has('operation')).toBe(false)
  })

  test('reports cancellation after submission starts as ambiguous', async () => {
    const f = setup()
    const controller = new AbortController()
    const cause = new Error('cancelled')
    f.submit.mockImplementation(() => {
      controller.abort(cause)
      // Submission never settles, so only the cancellation can end the attempt.
      return new Promise<never>(() => {}) as never
    })
    await rejectsExactly(
      crossChainFunder(f.options).prepare(requirement, context({ signal: controller.signal })),
      reconcile(cause),
    )
    expect(f.entries.has('operation')).toBe(true)
  })

  test('keeps an unsubmittable claim for reconciliation when release fails', async () => {
    const f = setup()
    const operations = interruptedClaim(f, expire, () => {
      throw storageDown
    })
    await rejectsExactly(
      crossChainFunder({ ...f.options, operations }).prepare(requirement, context()),
      reconcile(storageDown),
    )
    expect(f.entries.has('operation')).toBe(true)
  })

  test('treats cancellation during the saved-operation lookup as ambiguous and ignores its result', async () => {
    const f = setup()
    await crossChainFunder(f.options).prepare(requirement, context())
    const saved = f.entries.get('operation') as CrossChainOperation
    const controller = new AbortController()
    const inspected = vi.fn()
    const cause = new Error('cancelled')
    const operations: CrossChainOperationStore = {
      ...f.store,
      get: async () => {
        controller.abort(cause)
        return {
          ...saved,
          get requirementKey() {
            inspected()
            return saved.requirementKey
          },
        }
      },
    }
    f.status.mockClear()
    await rejectsExactly(
      crossChainFunder({ ...f.options, operations }).prepare(
        requirement,
        context({ signal: controller.signal }),
      ),
      reconcile(cause),
    )
    await drain()
    expect(inspected).not.toHaveBeenCalled()
    expect(f.status).not.toHaveBeenCalled()
    expect(f.submit).toHaveBeenCalledOnce()
  })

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
      crossChainFunder({ ...f.options, operations: { ...f.store, claim } }).prepare(
        requirement,
        context(),
      ),
    )
    expect(error).toStrictEqual(reconcile(cause))
    expect((error as Error).cause).toBe(cause)
    expect(f.submit).not.toHaveBeenCalled()
  })

  test('marks a failed submission as requiring reconciliation without a reference', async () => {
    const cause = new Error('submitted')
    const f = setup({ submit: () => Promise.reject(cause) })
    await rejectsExactly(
      crossChainFunder(f.options).prepare(requirement, context()),
      reconcile(cause),
    )
  })

  test('rejects empty submission references', async () => {
    const f = setup({ submit: () => ({ reference: ' ' }) })
    await rejectsExactly(
      crossChainFunder(f.options).prepare(requirement, context()),
      reconcile(new FundingError('Cross-chain submission has no reference')),
    )
    expect(f.status).not.toHaveBeenCalled()
  })

  const rpcError = new Error('RPC unavailable')
  const invalidBalance = new FundingError('Destination balance must be a non-negative bigint')
  test('requires reconciliation with the last read error when balance reads fail until the deadline', async () => {
    fakeClock()
    const f = setup()
    f.balance
      .mockImplementationOnce(() => 0n)
      .mockImplementation(() => Promise.reject(rpcError) as never)
    await rejectsAtDeadline(
      () =>
        crossChainFunder({ ...f.options, pollIntervalMs: slowPoll }).prepare(
          requirement,
          context(),
        ),
      reconcile(rpcError, 'transfer-id'),
    )
  })

  test.each<{ name: string; read: () => unknown }>([
    { name: 'is negative', read: () => -1n },
    { name: 'is not a bigint', read: () => '100' },
  ])(
    'requires reconciliation at once when the post-execution balance read $name',
    async ({ read }) => {
      const f = setup()
      f.balance.mockImplementationOnce(() => 0n).mockImplementation(read as () => bigint)
      await rejectsExactly(
        crossChainFunder(f.options).prepare(requirement, context()),
        reconcile(invalidBalance, 'transfer-id'),
      )
      expect(f.balance).toHaveBeenCalledTimes(2)
    },
  )

  test('requires reconciliation when execution does not deliver the destination balance', async () => {
    fakeClock()
    const f = setup({ status: () => ({ status: 'completed' }) })
    await rejectsAtDeadline(
      () =>
        crossChainFunder({ ...f.options, pollIntervalMs: slowPoll }).prepare(
          requirement,
          context(),
        ),
      undelivered('transfer-id'),
    )
  })

  test.each<{ name: string; readings: readonly (bigint | Error)[] }>([
    { name: 'a lagging balance', readings: [0n, 0n, 99n, 100n] },
    { name: 'a failed read', readings: [0n, rpcError, 100n] },
  ])('keeps polling a completed operation through $name', async ({ readings }) => {
    vi.useFakeTimers()
    const pending = [...readings]
    const f = setup({ status: () => ({ status: 'completed' }) })
    f.balance.mockImplementation(() => {
      const next = pending.shift() as bigint | Error
      return (next instanceof Error ? Promise.reject(next) : next) as bigint
    })
    const result = crossChainFunder({ ...f.options, pollIntervalMs: 500 }).prepare(
      requirement,
      context(),
    )
    // The first reading is the shortfall check before quoting; the rest follow completion.
    await vi.advanceTimersByTimeAsync(500 * (readings.length - 3))
    expect(pending).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(500)
    await expect(result).resolves.toStrictEqual({ funding: receipt({ reference: 'transfer-id' }) })
    expect(f.balance).toHaveBeenCalledTimes(readings.length)
  })

  test('stops polling for the balance when cancelled', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const f = setup({ status: () => ({ status: 'completed' }) })
    const result = rejectionOf(
      crossChainFunder({ ...f.options, pollIntervalMs: 500 }).prepare(
        requirement,
        context({ signal: controller.signal }),
      ),
    )
    await vi.advanceTimersByTimeAsync(1_000)
    const reads = f.balance.mock.calls.length
    const cause = new Error('cancelled')
    controller.abort(cause)
    await expect(result).resolves.toStrictEqual(reconcile(cause))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(f.balance).toHaveBeenCalledTimes(reads)
  })

  test('reports a timeout when a balance read outlasts the deadline', async () => {
    fakeClock()
    const f = setup({ status: () => ({ status: 'completed' }) })
    f.balance
      .mockImplementationOnce(() => 0n)
      .mockImplementation(() => new Promise(() => undefined) as never)
    await rejectsAtDeadline(
      () =>
        crossChainFunder({ ...f.options, pollIntervalMs: slowPoll }).prepare(
          requirement,
          context(),
        ),
      timedOut,
    )
  })

  test('times out with a reconcilable operation ID', async () => {
    vi.useFakeTimers()
    const f = setup({ submit: () => new Promise(() => undefined) })
    const failure = rejectionOf(
      crossChainFunder(f.options).prepare(
        requirement,
        context({ policy: resolvePolicy({ ...policy, deadlineMs: 1_000 }) }),
      ),
    )
    await vi.advanceTimersByTimeAsync(1_000)
    const error = await failure
    expect(error).toStrictEqual(timedOut)
    expect((error as Error).cause).toBeUndefined()
  })

  test('aborts an active route quote at the overall deadline', async () => {
    vi.useFakeTimers()
    const aborted = vi.fn()
    const f = setup({
      quote: (request) => {
        request.signal.addEventListener('abort', aborted)
        return new Promise(() => undefined)
      },
    })
    const failure = rejectionOf(
      crossChainFunder({ ...f.options, timeoutMs: 10_000 }).prepare(
        requirement,
        context({ policy: resolvePolicy({ ...policy, deadlineMs: 1_000 }) }),
      ),
    )
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await failure).toStrictEqual(timedOut)
    expect(aborted).toHaveBeenCalledOnce()
  })
})

describe('explicit recovery', () => {
  test('recovers a lost submission response without another quote or submission', async () => {
    const f = setup({
      submit: () => {
        throw new Error('response lost')
      },
    })
    const funder = crossChainFunder(f.options)
    await expect(funder.prepare(requirement, context())).rejects.toBeInstanceOf(
      FundingRecoveryError,
    )
    await expect(funder.recover('operation')).resolves.toStrictEqual(receipt())
    expect(f.entries.size).toBe(1)
    expect(f.quote).toHaveBeenCalledOnce()
  })

  test('rejects unknown operations and invalid IDs', async () => {
    const f = setup()
    const get = vi.spyOn(f.store, 'get')
    const funder = crossChainFunder(f.options)
    await rejectsExactly(funder.recover('missing'), new FundingError('Unknown funding operation'))
    get.mockClear()
    for (const id of ['', ' ', 1 as unknown as string])
      await rejectsExactly(
        funder.recover(id),
        new InvalidConfigurationError('Cross-chain operation ID must be a non-empty string'),
      )
    expect(get).not.toHaveBeenCalled()
  })

  test('requires reconciliation when the saved route is not configured', async () => {
    const f = setup()
    const funder = crossChainFunder(f.options)
    await funder.prepare(requirement, context())
    const operation = f.entries.get('operation') as CrossChainOperation
    f.entries.set('operation', { ...operation, route: 'missing' })
    f.status.mockClear()
    await rejectsExactly(funder.recover('operation'), reconcile(undefined, 'transfer-id'))
    expect(f.status).not.toHaveBeenCalled()
  })

  test.each([
    {
      name: 'source network',
      endpoints: { from: { ...from, chainId: 1, network: 'eip155:1' as const } },
    },
    { name: 'source asset', endpoints: { from: { ...from, asset: gas } } },
    { name: 'source account', endpoints: { from: { ...from, owner: asset } } },
    {
      name: 'destination network',
      endpoints: { to: { ...to, chainId: 10, network: 'eip155:10' as const } },
    },
    { name: 'destination asset', endpoints: { to: { ...to, asset } } },
    { name: 'destination account', endpoints: { to: { ...to, owner: asset } } },
  ])('rejects recovery through another $name', async ({ endpoints }) => {
    const f = setup()
    await crossChainFunder(f.options).prepare(requirement, context())
    f.status.mockClear()
    const error = await crossChainFunder({ ...f.options, ...endpoints })
      .recover('operation')
      .catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(OperationMismatchError)
    expect(error).toMatchObject({ operation: f.entries.get('operation') })
    expect(f.status).toHaveBeenCalledOnce()
  })

  test('accepts endpoints configured with different address letter case', async () => {
    const f = setup()
    await crossChainFunder(f.options).prepare(requirement, context())
    const lower = (address: Address) => address.toLowerCase() as Address
    await expect(
      crossChainFunder({
        ...f.options,
        to: { ...to, asset: lower(to.asset), owner: lower(to.owner) },
      }).recover('operation'),
    ).resolves.toMatchObject({ status: 'acquired' })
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
    const funder = crossChainFunder({ ...f.options, operations: { ...f.store, release } })
    await expect(funder.prepare(requirement, context())).rejects.toBeInstanceOf(
      FundingRecoveryError,
    )
    const saved = f.entries.get('operation') as CrossChainOperation
    vi.useFakeTimers()
    vi.setSystemTime(new Date(saved.quote.expiresAt + 1_000))
    await expect(funder.recover('operation')).resolves.toStrictEqual(receipt())
    expect(release).not.toHaveBeenCalled()
    expect(f.entries.has('operation')).toBe(true)
  })

  test('requires destination delivery and accepts a recovery deadline and cancellation', async () => {
    const f = setup()
    const funder = crossChainFunder(f.options)
    await funder.prepare(requirement, context())
    f.status.mockImplementation(() => ({ status: 'completed' }))
    f.setBalance(0n)
    fakeClock()
    await rejectsAtDeadline(
      () =>
        crossChainFunder({ ...f.options, pollIntervalMs: slowPoll }).recover('operation', {
          deadlineMs: 5_000,
        }),
      undelivered('transfer-id'),
      5_000,
    )
    vi.useRealTimers()
    const cause = new Error('cancelled')
    await rejectsExactly(
      funder.recover('operation', { signal: AbortSignal.abort(cause) }),
      reconcile(cause),
    )
    f.setBalance(100n)
    await expect(funder.recover('operation')).resolves.toStrictEqual(
      receipt({ reference: 'transfer-id' }),
    )
    expect(f.submit).toHaveBeenCalledOnce()
  })

  test.each([0, 86_400_001, 1.5])(
    'rejects an invalid recovery deadline of %s',
    async (deadline) => {
      const f = setup()
      await rejectsExactly(
        crossChainFunder(f.options).recover('operation', { deadlineMs: deadline }),
        new InvalidConfigurationError('deadlineMs must be an integer from 1 to 86400000'),
      )
    },
  )

  test('rejects the renamed recovery deadlineSeconds before reading the operation', async () => {
    const f = setup()
    const get = vi.spyOn(f.store, 'get')
    await rejectsExactly(
      crossChainFunder(f.options).recover('operation', {
        deadlineSeconds: 20,
      } as Parameters<ReturnType<typeof crossChainFunder>['recover']>[1]),
      new InvalidConfigurationError(
        'deadlineSeconds was renamed deadlineMs; pass the duration in milliseconds',
      ),
    )
    expect(get).not.toHaveBeenCalled()
  })

  test('retains estimated spend separately from provider-reported actual spend', async () => {
    const f = setup()
    await crossChainFunder(f.options).prepare(requirement, context())
    const managed = crossChainFunder({
      ...f.options,
      routes: [
        {
          name: f.route.name,
          executionMode: 'providerManaged',
          quote,
          submit: () => {
            throw new Error('must not submit')
          },
          status: () => ({ status: 'completed', amountIn: 99n }),
        },
      ],
    })
    await expect(managed.recover('operation')).resolves.toStrictEqual(
      receipt({ amount: 99n, reference: 'transfer-id' }),
    )
  })
})

describe('a reference saved before broadcasting', () => {
  test('lets a later process find a submission that crashed before returning', async () => {
    const f = setup()
    const broadcast = vi.fn()
    const crashing = crossChainFunder({
      ...f.options,
      routes: [
        {
          ...f.route,
          // Signs, saves the signed hash, broadcasts, then dies before returning it.
          submit: async ({ saveReference }) => {
            await saveReference?.('0xsigned')
            broadcast()
            return new Promise<never>(() => undefined)
          },
        },
      ],
    })
    // The crashed process never settles on its own; cancel and await it so its deadline cannot
    // reject after the test, unhandled, on a slow runner.
    const process = new AbortController()
    const crashed = Promise.resolve(
      crashing.prepare(
        requirement,
        context({
          signal: process.signal,
          policy: resolvePolicy({ ...policy, deadlineMs: 1_000 }),
        }),
      ),
    ).catch((error: unknown) => error)
    await vi.waitFor(() => expect(broadcast).toHaveBeenCalledOnce())
    expect(f.entries.get('operation')?.reference).toBe('0xsigned')

    const seen = vi.fn((operation: CrossChainOperation) => {
      f.setBalance(100n)
      return { status: 'completed' as const, reference: operation.reference }
    })
    const recovered = crossChainFunder({ ...f.options, routes: [{ ...f.route, status: seen }] })
    await expect(recovered.recover('operation')).resolves.toStrictEqual(
      receipt({ reference: '0xsigned' }),
    )
    expect(seen.mock.calls[0]?.[0].reference).toBe('0xsigned')
    expect(f.submit).not.toHaveBeenCalled()
    process.abort(new Error('crashed'))
    await expect(crashed).resolves.toBeInstanceOf(FundingRecoveryError)
  })
})

describe('recovery failures', () => {
  test.each(['recover', 'prepare'] as const)(
    '%s preserves the operation ID and reference on balance errors',
    async (method) => {
      const f = setup()
      await crossChainFunder(f.options).prepare(requirement, context())
      const rpcError = new Error('RPC unavailable')
      const invalid = new FundingError('Destination balance must be a non-negative bigint')
      fakeClock()
      for (const [balance, cause] of [
        [() => Promise.reject(rpcError), rpcError],
        [() => -1n, invalid],
        [() => '100' as unknown as bigint, invalid],
      ] as const) {
        const funder = crossChainFunder({ ...f.options, balance, pollIntervalMs: slowPoll })
        const result = rejectionOf(
          method === 'recover'
            ? funder.recover('operation')
            : funder.prepare(requirement, context()),
        )
        // A failing read is retried until the cross-chain default deadline.
        await vi.advanceTimersByTimeAsync(crossChainDeadlineMs)
        await rejectsExactly(result, reconcile(cause, 'transfer-id'))
      }
      expect(f.submit).toHaveBeenCalledOnce()
    },
  )

  test.each([
    { name: 'the default deadline', recovery: {}, options: {}, deadlineMs: 300_000 },
    {
      name: "the funder's deadline",
      recovery: {},
      options: { deadlineMs: 45_000 },
      deadlineMs: 45_000,
    },
    {
      name: 'an explicit deadline',
      recovery: { deadlineMs: 2_000 },
      options: { deadlineMs: 45_000 },
      deadlineMs: 2_000,
    },
  ])('bounds hung storage reads with $name', async ({ recovery, options, deadlineMs }) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-08T00:00:00Z'))
    const f = setup()
    const get = vi.fn(() => new Promise<undefined>(() => undefined))
    const funder = crossChainFunder({ ...f.options, ...options, operations: { ...f.store, get } })
    const settled = vi.fn()
    const failure = rejectionOf(funder.recover('operation', recovery)).finally(settled)
    await vi.advanceTimersByTimeAsync(deadlineMs - 1)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    const error = await failure
    expect(error).toStrictEqual(timedOut)
    expect((error as Error).cause).toBeUndefined()
    expect(get).toHaveBeenCalledOnce()
    expect(f.status).not.toHaveBeenCalled()
    expect(f.submit).not.toHaveBeenCalled()
  })

  test('already-cancelled recovery never reads storage', async () => {
    const f = setup()
    const get = vi.fn(f.store.get)
    const funder = crossChainFunder({ ...f.options, operations: { ...f.store, get } })
    const cause = new Error('Cancelled')
    await rejectsExactly(
      funder.recover('operation', { signal: AbortSignal.abort(cause) }),
      reconcile(cause),
    )
    expect(get).not.toHaveBeenCalled()
  })

  test('cancellation interrupts storage and a late result is never inspected', async () => {
    const f = setup()
    await crossChainFunder(f.options).prepare(requirement, context())
    const saved = f.entries.get('operation') as CrossChainOperation
    const inspected = vi.fn()
    let finish!: (operation: CrossChainOperation | undefined) => void
    const get = vi.fn(
      () =>
        new Promise<CrossChainOperation | undefined>((resolve) => {
          finish = resolve
        }),
    )
    const funder = crossChainFunder({ ...f.options, operations: { ...f.store, get } })
    const controller = new AbortController()
    f.status.mockClear()
    const cause = new Error('cancelled')
    const rejected = expect(
      funder.recover('operation', { signal: controller.signal }),
    ).rejects.toStrictEqual(reconcile(cause))
    controller.abort(cause)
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

describe('delivery by destination transaction', () => {
  const fill = (value: string) => `0x${value.repeat(64)}`
  const spentDelivery = (txs: unknown, delivered: Record<string, bigint | Error>) => {
    const f = setup()
    const status = vi.fn(
      (): ReturnType<CrossChainRoute['status']> => ({
        status: 'completed',
        destinationTxs: txs as readonly string[],
      }),
    )
    const read = vi.fn(({ transaction }: { transaction: string }) => {
      const value = delivered[transaction.toLowerCase()] ?? 0n
      return value instanceof Error ? Promise.reject(value) : value
    })
    const options: CrossChainFunderOptions = {
      ...f.options,
      routes: [{ ...f.route, status }],
      delivered: read as never,
      pollIntervalMs: slowPoll,
    }
    return { ...f, status, read, options }
  }
  /** Funds the payment, then lets a payment spend the delivered balance. */
  async function delivered(f: ReturnType<typeof spentDelivery>) {
    await crossChainFunder({ ...f.options, routes: [f.route] }).prepare(requirement, context())
    f.setBalance(0n)
  }

  test.each<{ name: string; txs: unknown; delivered: Record<string, bigint | Error> }>([
    { name: 'one transaction', txs: [fill('a')], delivered: { [fill('a')]: 100n } },
    {
      name: 'several transactions together',
      txs: [fill('a'), fill('b')],
      delivered: { [fill('a')]: 60n, [fill('b')]: 40n },
    },
    {
      name: 'an overdelivery',
      txs: [fill('a')],
      delivered: { [fill('a')]: 150n },
    },
  ])('recover confirms a spent delivery through $name', async ({ txs, delivered: amounts }) => {
    const f = spentDelivery(txs, amounts)
    await delivered(f)
    await expect(crossChainFunder(f.options).recover('operation')).resolves.toStrictEqual(
      receipt({ reference: 'transfer-id' }),
    )
    expect(f.read).toHaveBeenCalledWith({ account: to, transaction: fill('a') })
  })

  test('reads a transaction named twice once', async () => {
    const f = spentDelivery([fill('a'), fill('a').toUpperCase().replace('0X', '0x')], {
      [fill('a')]: 50n,
    })
    await delivered(f)
    fakeClock()
    await rejectsAtDeadline(
      () => crossChainFunder(f.options).recover('operation'),
      undelivered('transfer-id'),
    )
    expect(new Set(f.read.mock.calls.map(([input]) => input.transaction.toLowerCase()))).toEqual(
      new Set([fill('a')]),
    )
  })

  test.each<{ name: string; txs: unknown; reads: boolean }>([
    { name: 'too little', txs: [fill('a')], reads: true },
    { name: 'a list that is not an array', txs: fill('b'), reads: false },
    { name: 'a list with an empty hash', txs: [fill('b'), ' '], reads: false },
    { name: 'a list with a non-string', txs: [fill('b'), 1], reads: false },
    {
      name: 'more than eight distinct transactions',
      txs: [...'bcdef012'].map(fill).concat(fill('3')),
      reads: false,
    },
  ])(
    'recover keeps polling the balance when the named transactions deliver $name',
    async ({ txs, reads }) => {
      const f = spentDelivery(txs, { [fill('a')]: 99n, [fill('b')]: 100n })
      await delivered(f)
      fakeClock()
      await rejectsAtDeadline(
        () => crossChainFunder(f.options).recover('operation'),
        undelivered('transfer-id'),
      )
      expect(f.read.mock.calls.length > 0).toBe(reads)
    },
  )

  test('recover confirms through eight distinct transactions', async () => {
    const txs = [...'abcdef01'].map(fill)
    const f = spentDelivery(txs, Object.fromEntries(txs.map((tx) => [tx, 13n])))
    await delivered(f)
    await expect(crossChainFunder(f.options).recover('operation')).resolves.toMatchObject({
      status: 'acquired',
    })
    expect(f.read).toHaveBeenCalledTimes(8)
  })

  test('recover retries a delivered read that rejects', async () => {
    const f = spentDelivery([fill('a')], {})
    const rpcError = new Error('receipt unavailable')
    f.read.mockImplementationOnce(() => Promise.reject(rpcError) as never)
    f.read.mockImplementation(() => 100n as never)
    await delivered(f)
    fakeClock()
    const result = crossChainFunder(f.options).recover('operation')
    await vi.advanceTimersByTimeAsync(slowPoll)
    await expect(result).resolves.toMatchObject({ status: 'acquired' })
    expect(f.read).toHaveBeenCalledTimes(2)
  })

  test('recover reports the last delivered read error at the deadline', async () => {
    const rpcError = new Error('receipt unavailable')
    const f = spentDelivery([fill('a')], { [fill('a')]: rpcError })
    await delivered(f)
    fakeClock()
    await rejectsAtDeadline(
      () => crossChainFunder(f.options).recover('operation'),
      reconcile(rpcError, 'transfer-id'),
    )
  })

  test.each([-1n, '100', undefined])(
    'recover fails at once on a delivered reading of %s',
    async (reading) => {
      const f = spentDelivery([fill('a')], {})
      f.read.mockImplementation(() => reading as never)
      await delivered(f)
      await rejectsExactly(
        crossChainFunder(f.options).recover('operation'),
        reconcile(
          new FundingError('Delivered amount must be a non-negative bigint'),
          'transfer-id',
        ),
      )
    },
  )

  test('payment funding still needs the balance and says the operation delivered', async () => {
    const f = spentDelivery([fill('a')], { [fill('a')]: 100n })
    await delivered(f)
    fakeClock()
    await rejectsAtDeadline(
      () => crossChainFunder(f.options).prepare(requirement, context()),
      new FundingRecoveryError('operation', {
        message:
          'Cross-chain operation operation delivered, but the destination balance did not cover the payment; reconcile operation operation before retrying',
        reference: 'transfer-id',
      }),
    )
    // A proven delivery is not read again while the balance is polled.
    expect(f.read).toHaveBeenCalledOnce()
    expect(f.balance.mock.calls.length).toBeGreaterThan(2)
  })

  test('a fresh payment funding still needs the balance after a delivery', async () => {
    const f = spentDelivery([fill('a')], { [fill('a')]: 100n })
    fakeClock()
    await rejectsAtDeadline(
      () => crossChainFunder(f.options).prepare(requirement, context()),
      new FundingRecoveryError('operation', {
        message:
          'Cross-chain operation operation delivered, but the destination balance did not cover the payment; reconcile operation operation before retrying',
        reference: 'transfer-id',
      }),
    )
    expect(f.submit).toHaveBeenCalledOnce()
    expect(f.read).toHaveBeenCalledOnce()
  })

  test('payment funding keeps the last balance error beside the delivery', async () => {
    const f = spentDelivery([fill('a')], { [fill('a')]: 100n })
    await delivered(f)
    const rpcError = new Error('RPC unavailable')
    f.balance.mockImplementation(() => Promise.reject(rpcError) as never)
    fakeClock()
    await rejectsAtDeadline(
      () => crossChainFunder(f.options).prepare(requirement, context()),
      new FundingRecoveryError('operation', {
        cause: rpcError,
        message:
          'Cross-chain operation operation delivered, but the destination balance did not cover the payment; reconcile operation operation before retrying',
        reference: 'transfer-id',
      }),
    )
  })

  test('payment funding accepts the balance without reading transactions', async () => {
    const f = spentDelivery([fill('a')], { [fill('a')]: 100n })
    await delivered(f)
    f.setBalance(100n)
    await expect(
      crossChainFunder(f.options).prepare(requirement, context()),
    ).resolves.toMatchObject({ funding: { status: 'acquired' } })
    expect(f.read).not.toHaveBeenCalled()
  })

  test('recover ignores named transactions without a delivered reader', async () => {
    const f = spentDelivery([fill('a')], { [fill('a')]: 100n })
    await delivered(f)
    fakeClock()
    await rejectsAtDeadline(
      () => crossChainFunder({ ...f.options, delivered: undefined }).recover('operation'),
      undelivered('transfer-id'),
    )
    expect(f.read).not.toHaveBeenCalled()
  })

  test("uses the first route's delivered reader unless one is configured", async () => {
    const f = spentDelivery([fill('a')], { [fill('a')]: 100n })
    await delivered(f)
    const fromRoute = vi.fn(function (this: unknown) {
      return this === withReader ? 100n : 0n
    })
    const withReader = { ...f.options.routes[0], delivered: fromRoute } as CrossChainRoute
    const routes = [{ ...withReader, name: 'other', delivered: undefined }, withReader]
    const funder = crossChainFunder({ ...f.options, routes, delivered: undefined })
    // The operation was saved on the route named resumable, which is the second one here.
    await expect(funder.recover('operation')).resolves.toMatchObject({ status: 'acquired' })
    expect(fromRoute).toHaveBeenCalledOnce()
    await expect(
      crossChainFunder({ ...f.options, routes: [withReader] }).recover('operation'),
    ).resolves.toMatchObject({ status: 'acquired' })
    expect(fromRoute).toHaveBeenCalledOnce()
    expect(f.read).toHaveBeenCalledOnce()
  })

  test.each([null, 'reader', {}])('rejects a delivered reader of %s', (delivered) => {
    const f = setup()
    expect(() => crossChainFunder({ ...f.options, delivered: delivered as never })).toThrow(
      new InvalidConfigurationError('The delivered reader must be a function'),
    )
  })
})
