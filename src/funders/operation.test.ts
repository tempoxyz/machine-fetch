import { describe, expect, test, vi } from 'vitest'
import { storedOperation } from '../../test/fixtures/store.js'
import {
  FundingError,
  FundingRecoveryError,
  OperationStoreError,
  UnsubmittedError,
} from '../core/errors.js'
import type {
  CrossChainOperation,
  CrossChainRequest,
  CrossChainRoute,
  CrossChainStatus,
} from '../interfaces/cross-chain.js'
import { deserialize, serialize } from '../stores/serialization.js'
import { recoveryError, settleOperation } from './operation.js'

const { id } = storedOperation
const signal = new AbortController().signal
const completed = { status: 'completed' } as const
const submitted: CrossChainOperation = { ...storedOperation, reference: 'saved' }
const expired: CrossChainOperation = {
  ...storedOperation,
  quote: { ...storedOperation.quote, expiresAt: 1 },
}
const cancelled = new Error('cancelled')
const noReference = new FundingError('Cross-chain submission has no reference')
const cancelledBeforeSubmission = new FundingError(
  'Cross-chain funding was cancelled before submission',
  { cause: cancelled },
)
const expiredBeforeSubmission = new FundingError('Cross-chain quote expired before submission')
const unsubmittable = [
  {
    name: 'a cancelled claim',
    options: { signal: AbortSignal.abort(cancelled) },
    reason: cancelled,
    error: cancelledBeforeSubmission,
  },
  {
    name: 'a claim whose caller cancelled while aborting was held back',
    options: { cancel: AbortSignal.abort(cancelled) },
    reason: cancelled,
    error: cancelledBeforeSubmission,
  },
  {
    name: 'an expired claim',
    options: { operation: expired },
    reason: expiredBeforeSubmission,
    error: expiredBeforeSubmission,
  },
]

const rejectionOf = (work: unknown) => Promise.resolve(work).catch((error: unknown) => error)

function harness() {
  const route = {
    name: storedOperation.route,
    quote: vi.fn(),
    submit: vi.fn((_input: Readonly<{ quote: unknown; request: CrossChainRequest }>): unknown => ({
      reference: 'transfer',
    })),
    status: vi.fn((_operation: CrossChainOperation): CrossChainStatus => completed),
  }
  const store = {
    get: vi.fn(),
    list: vi.fn(() => ({ operations: [], errors: [] })),
    claim: vi.fn(() => true),
    setReference: vi.fn(),
    release: vi.fn(),
  }
  const settle = (options: Partial<Parameters<typeof settleOperation>[0]> = {}) =>
    settleOperation({
      operation: storedOperation,
      route: route as unknown as CrossChainRoute,
      store,
      signal,
      submit: false,
      pollIntervalMs: 1,
      ...options,
    })
  return { route, store, settle }
}

/** Matches a rejection exactly, including an absent cause, which toStrictEqual alone ignores. */
async function rejectsExactly(work: unknown, expected: unknown): Promise<void> {
  const error = await Promise.resolve(work).catch((failure: unknown) => failure)
  expect(error).toStrictEqual(expected)
  expect((error as Error).cause).toStrictEqual((expected as Error).cause)
}

describe('settleOperation', () => {
  test.each<{
    name: string
    operation?: CrossChainOperation
    submit?: boolean
    status: CrossChainStatus
    settlement: object
  }>([
    { name: 'no reported amounts or reference', status: completed, settlement: {} },
    {
      name: 'a reported input',
      status: { ...completed, amountIn: 99n },
      settlement: { amountIn: 99n },
    },
    {
      name: 'a non-bigint reported input',
      status: { ...completed, amountIn: 99 as unknown as bigint },
      settlement: {},
    },
    {
      name: 'a reported output, which receipts do not carry',
      status: { ...completed, amountOut: 101n },
      settlement: {},
    },
    {
      name: 'a saved submission reference',
      operation: submitted,
      status: completed,
      settlement: { reference: 'saved' },
    },
    {
      name: 'a new submission reference',
      submit: true,
      status: { ...completed, amountIn: 98n },
      settlement: { reference: 'transfer', amountIn: 98n },
    },
  ])(
    'settles with $name',
    async ({ operation = storedOperation, submit = false, status, settlement }) => {
      const { route, settle } = harness()
      route.status.mockReturnValue(status)
      const result = await settle({ operation, submit })
      expect(result).toStrictEqual(settlement)
      expect(Object.isFrozen(result)).toBe(true)
    },
  )

  test('announces a submission synchronously before submitting', async () => {
    const { route, settle } = harness()
    const order: string[] = []
    route.submit.mockImplementation(() => {
      order.push('submit')
      return { reference: 'transfer' }
    })
    await settle({ submit: true, cancel: signal, onSubmit: () => order.push('onSubmit') })
    expect(order).toEqual(['onSubmit', 'submit'])
  })

  test.each<{
    name: string
    executionMode?: 'bounded' | 'providerManaged'
    operation?: CrossChainOperation
    amountIn: bigint
    overspent: boolean
    settlement?: object
  }>([
    { name: 'a bounded spend above the maximum input', amountIn: 102n, overspent: true },
    {
      name: 'an explicitly bounded spend above the maximum input',
      executionMode: 'bounded',
      amountIn: 102n,
      overspent: true,
    },
    { name: 'a bounded spend at the maximum input', amountIn: 101n, overspent: false },
    {
      name: 'a provider-managed spend above an estimated maximum',
      executionMode: 'providerManaged',
      amountIn: 102n,
      overspent: false,
    },
    {
      // A number compares numerically with a bigint, so only its type keeps it from counting.
      name: 'a non-bigint spend above the maximum input',
      amountIn: 102 as unknown as bigint,
      overspent: false,
      settlement: { reference: 'saved' },
    },
    {
      name: 'a bounded spend above a non-bigint maximum input',
      operation: {
        ...submitted,
        quote: { ...submitted.quote, maxAmountIn: 101 as unknown as bigint },
      },
      amountIn: 102n,
      overspent: false,
    },
  ])(
    'checks $name',
    async ({
      executionMode,
      operation = submitted,
      amountIn,
      overspent,
      settlement = { reference: 'saved', amountIn },
    }) => {
      const { route, settle } = harness()
      route.status.mockReturnValue({ ...completed, amountIn })
      const work = settle({
        operation,
        route: { ...route, executionMode } as unknown as CrossChainRoute,
      })
      if (overspent)
        await rejectsExactly(
          work,
          new FundingRecoveryError(id, {
            reference: 'saved',
            cause: new FundingError(
              'Cross-chain route reported spending more than the quoted maximum input',
            ),
          }),
        )
      else await expect(work).resolves.toStrictEqual(settlement)
    },
  )

  test('submits the claimed quote with the live signal and saves the reference first', async () => {
    const { route, store, settle } = harness()
    const controller = new AbortController()
    route.status.mockImplementation((operation: CrossChainOperation) => {
      expect(store.setReference).toHaveBeenCalledWith(id, 'transfer')
      expect(operation.reference).toBe('transfer')
      return completed
    })
    await settle({ submit: true, signal: controller.signal })
    const [input] = route.submit.mock.calls[0] ?? []
    if (!input) throw new Error('Expected a submission')
    const { signal: submittedSignal, ...request } = input.request
    expect(input.quote).toStrictEqual(storedOperation.quote)
    expect(submittedSignal).toBe(controller.signal)
    expect(request).toStrictEqual(storedOperation.request)
    expect(Object.isFrozen(input.request)).toBe(true)
  })

  describe('a reference saved before broadcasting', () => {
    type Input = Readonly<{ saveReference?: ((reference: string) => Promise<void>) | undefined }>
    const saving = (route: ReturnType<typeof harness>['route'], work: (input: Input) => unknown) =>
      route.submit.mockImplementation((input) => work(input as Input))

    test('is persisted once, before the route returns it', async () => {
      const { route, store, settle } = harness()
      saving(route, async (input) => {
        await input.saveReference?.('signed')
        expect(store.setReference).toHaveBeenCalledWith(id, 'signed')
        await input.saveReference?.('signed')
        return { reference: 'signed' }
      })
      await expect(settle({ submit: true })).resolves.toStrictEqual({ reference: 'signed' })
      expect(store.setReference).toHaveBeenCalledOnce()
      expect(route.status.mock.calls[0]?.[0].reference).toBe('signed')
    })

    test('survives a submission that fails after saving it', async () => {
      const { route, settle } = harness()
      const cause = new Error('process died while broadcasting')
      saving(route, async (input) => {
        await input.saveReference?.('signed')
        throw cause
      })
      await rejectsExactly(
        settle({ submit: true }),
        new FundingRecoveryError(id, { cause, reference: 'signed' }),
      )
      expect(route.status).not.toHaveBeenCalled()
    })

    test.each<{ name: string; save: readonly unknown[]; returned: string; error: string }>([
      {
        name: 'a different reference than the one saved',
        save: ['signed'],
        returned: 'other',
        error: 'Cross-chain submission returned a reference other than the one it saved',
      },
      {
        name: 'a second, different saved reference',
        save: ['signed', 'other'],
        returned: 'signed',
        error: 'Cross-chain submission already saved a different reference',
      },
    ])('requires reconciliation after $name', async ({ save, returned, error }) => {
      const { route, store, settle } = harness()
      saving(route, async (input) => {
        for (const reference of save) await input.saveReference?.(reference as string)
        return { reference: returned }
      })
      await rejectsExactly(
        settle({ submit: true }),
        new FundingRecoveryError(id, { cause: new FundingError(error), reference: 'signed' }),
      )
      expect(store.setReference).toHaveBeenCalledOnce()
    })

    test.each(['', ' ', 1, undefined])('rejects saving %j without writing', async (reference) => {
      const { route, store, settle } = harness()
      const refused = vi.fn()
      saving(route, async (input) => {
        await input.saveReference?.(reference as string).catch(refused)
        return { reference: 'transfer' }
      })
      await expect(settle({ submit: true })).resolves.toStrictEqual({ reference: 'transfer' })
      expect(refused).toHaveBeenCalledWith(
        new FundingError('Cross-chain submission reference must be a non-empty string'),
      )
      expect(store.setReference).toHaveBeenCalledOnce()
      expect(store.setReference).toHaveBeenCalledWith(id, 'transfer')
    })

    test('rejects to the route when the store cannot save it', async () => {
      const { route, store, settle } = harness()
      const cause = new Error('storage down')
      store.setReference.mockRejectedValueOnce(cause)
      saving(route, async (input) => {
        await input.saveReference?.('signed')
        return { reference: 'signed' }
      })
      // Nothing was saved, so the reference is unknown and the operation needs reconciliation.
      await rejectsExactly(settle({ submit: true }), new FundingRecoveryError(id, { cause }))
    })
  })

  test.each(unsubmittable)(
    'releases $name before submission, then fails plainly',
    async ({ options, error }) => {
      const { route, store, settle } = harness()
      const onSubmit = vi.fn()
      await rejectsExactly(settle({ ...options, onSubmit, submit: true }), error)
      expect(store.release).toHaveBeenCalledWith(id)
      expect(route.submit).not.toHaveBeenCalled()
      expect(onSubmit).not.toHaveBeenCalled()
    },
  )

  test('releases a claim whose quote expires at the moment of submission', async () => {
    const { route, store, settle } = harness()
    const now = vi.spyOn(Date, 'now').mockReturnValue(storedOperation.quote.expiresAt)
    try {
      await rejectsExactly(settle({ submit: true }), expiredBeforeSubmission)
    } finally {
      now.mockRestore()
    }
    expect(store.release).toHaveBeenCalledWith(id)
    expect(route.submit).not.toHaveBeenCalled()
  })

  test.each(unsubmittable)(
    'keeps $name for reconciliation when the store cannot release it',
    async ({ options, reason }) => {
      const {
        route,
        store: { release: _release, ...store },
        settle,
      } = harness()
      const error = await rejectionOf(settle({ ...options, store, submit: true }))
      expect(error).toStrictEqual(new FundingRecoveryError(id, { cause: reason }))
      expect((error as Error).cause).toStrictEqual(reason)
      expect(route.submit).not.toHaveBeenCalled()
    },
  )

  test.each(unsubmittable)(
    'keeps $name for reconciliation when release fails',
    async ({ options }) => {
      const { route, store, settle } = harness()
      const cause = new Error('storage down')
      store.release.mockRejectedValue(cause)
      await rejectsExactly(
        settle({ ...options, submit: true }),
        new FundingRecoveryError(id, { cause }),
      )
      expect(route.submit).not.toHaveBeenCalled()
    },
  )

  describe('a submission a route refused before signing', () => {
    const refusal = new UnsubmittedError('Route gas exceeds the quoted fee')

    test('is released, then fails plainly', async () => {
      const { route, store, settle } = harness()
      route.submit.mockRejectedValue(refusal)
      await rejectsExactly(
        settle({ submit: true }),
        new FundingError('Route gas exceeds the quoted fee'),
      )
      expect(store.release).toHaveBeenCalledWith(id)
      expect(store.setReference).not.toHaveBeenCalled()
      expect(route.status).not.toHaveBeenCalled()
    })

    test('stays claimed when the store cannot release it', async () => {
      const {
        route,
        store: { release: _release, ...store },
        settle,
      } = harness()
      route.submit.mockRejectedValue(refusal)
      await rejectsExactly(
        settle({ store, submit: true }),
        new FundingRecoveryError(id, { cause: refusal }),
      )
    })

    test('stays claimed when release fails', async () => {
      const { route, store, settle } = harness()
      const cause = new Error('storage down')
      route.submit.mockRejectedValue(refusal)
      store.release.mockRejectedValue(cause)
      await rejectsExactly(settle({ submit: true }), new FundingRecoveryError(id, { cause }))
    })

    test('stays claimed once a reference was saved', async () => {
      const { route, store, settle } = harness()
      route.submit.mockImplementation(async (input) => {
        const { saveReference } = input as Readonly<{
          saveReference?: ((reference: string) => Promise<void>) | undefined
        }>
        await saveReference?.('signed')
        throw refusal
      })
      await rejectsExactly(
        settle({ submit: true }),
        new FundingRecoveryError(id, { cause: refusal, reference: 'signed' }),
      )
      expect(store.release).not.toHaveBeenCalled()
    })

    test('stays claimed for any other submission failure', async () => {
      const { route, store, settle } = harness()
      const cause = new FundingError('Route gas exceeds the quoted fee')
      route.submit.mockRejectedValue(cause)
      await rejectsExactly(settle({ submit: true }), new FundingRecoveryError(id, { cause }))
      expect(store.release).not.toHaveBeenCalled()
    })
  })

  test('polls an expired claim without releasing it when only reconciling', async () => {
    const { store, settle } = harness()
    await expect(settle({ operation: expired })).resolves.toStrictEqual({})
    expect(store.release).not.toHaveBeenCalled()
  })

  test('polls pending status at the configured interval', async () => {
    vi.useFakeTimers()
    try {
      const { route, settle } = harness()
      route.status.mockReturnValueOnce({ status: 'pending' })
      const settled = settle({ pollIntervalMs: 50 })
      await vi.advanceTimersByTimeAsync(49)
      expect(route.status).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      await expect(settled).resolves.toStrictEqual({})
      expect(route.status).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  test.each<{ name: string; result: unknown }>([
    { name: 'no result', result: undefined },
    { name: 'a null result', result: null },
    { name: 'a primitive result', result: true },
    { name: 'no reference', result: {} },
    { name: 'a non-string reference', result: { reference: 1 } },
    { name: 'an empty reference', result: { reference: '' } },
    { name: 'a blank reference', result: { reference: ' ' } },
  ])('requires reconciliation after a submission with $name', async ({ result }) => {
    const { route, store, settle } = harness()
    route.submit.mockReturnValue(result)
    await rejectsExactly(
      settle({ submit: true }),
      new FundingRecoveryError(id, { cause: noReference }),
    )
    expect(store.setReference).not.toHaveBeenCalled()
    expect(route.status).not.toHaveBeenCalled()
  })

  test.each<{
    name: string
    operation?: CrossChainOperation
    submit: boolean
    fail: (h: ReturnType<typeof harness>, cause: Error) => void
    reference?: string
  }>([
    {
      name: 'a failed submission',
      submit: true,
      fail: ({ route }, cause) => route.submit.mockRejectedValue(cause),
    },
    {
      name: 'a failed reference write, keeping the returned reference',
      submit: true,
      fail: ({ store }, cause) => store.setReference.mockRejectedValue(cause),
      reference: 'transfer',
    },
    {
      name: 'a failed status poll after submission',
      submit: true,
      fail: ({ route }, cause) => route.status.mockRejectedValue(cause),
      reference: 'transfer',
    },
    {
      name: 'a failed status poll without a reference',
      submit: false,
      fail: ({ route }, cause) => route.status.mockRejectedValue(cause),
    },
    {
      name: 'a failed status poll with a saved reference',
      operation: submitted,
      submit: false,
      fail: ({ route }, cause) => route.status.mockRejectedValue(cause),
      reference: 'saved',
    },
  ])(
    'requires reconciliation after $name',
    async ({ operation = storedOperation, submit, fail, reference }) => {
      const h = harness()
      const cause = new Error('failed')
      fail(h, cause)
      await rejectsExactly(
        h.settle({ operation, submit }),
        new FundingRecoveryError(id, { cause, ...(reference ? { reference } : {}) }),
      )
    },
  )

  test.each<{
    name: string
    submit: boolean
    interrupt: (h: ReturnType<typeof harness>, cancel: () => void) => void
    calls: Readonly<Record<'submit' | 'setReference' | 'status', number>>
    reference?: string
  }>([
    {
      name: 'before polling',
      submit: false,
      interrupt: (_, cancel) => cancel(),
      calls: { submit: 0, setReference: 0, status: 0 },
    },
    {
      name: 'during submission',
      submit: true,
      interrupt: ({ route }, cancel) =>
        route.submit.mockImplementationOnce(() => {
          cancel()
          return { reference: 'late' }
        }),
      calls: { submit: 1, setReference: 1, status: 0 },
      reference: 'late',
    },
    {
      name: 'during a status poll',
      submit: false,
      interrupt: ({ route }, cancel) =>
        route.status.mockImplementationOnce(() => {
          cancel()
          return completed
        }),
      calls: { submit: 0, setReference: 0, status: 1 },
    },
    {
      name: 'while waiting to poll again',
      submit: false,
      interrupt: ({ route }, cancel) =>
        route.status.mockImplementationOnce(() => {
          setTimeout(cancel)
          return { status: 'pending' }
        }),
      calls: { submit: 0, setReference: 0, status: 1 },
    },
  ])('stops after cancellation $name', async ({ submit, interrupt, calls, reference }) => {
    const h = harness()
    const controller = new AbortController()
    const cause = new Error('cancelled')
    interrupt(h, () => controller.abort(cause))

    await rejectsExactly(
      h.settle({ signal: controller.signal, submit, pollIntervalMs: 60_000 }),
      new FundingRecoveryError(id, { cause, ...(reference && { reference }) }),
    )
    expect({
      submit: h.route.submit.mock.calls.length,
      setReference: h.store.setReference.mock.calls.length,
      status: h.route.status.mock.calls.length,
    }).toEqual(calls)
  })

  test.each(['refunded', 'actionRequired'] as const)(
    'requires reconciliation after a %s status',
    async (status) => {
      const { route, store, settle } = harness()
      route.status.mockReturnValue({ status })
      await rejectsExactly(
        settle({ operation: submitted }),
        new FundingRecoveryError(id, {
          cause: new FundingError(`Cross-chain operation requires reconciliation: ${status}`),
          reference: 'saved',
        }),
      )
      // The saved reference is already the one polled.
      expect(store.get).not.toHaveBeenCalled()
      expect(route.status).toHaveBeenCalledOnce()
    },
  )

  describe('a reference another worker saved while reconciling', () => {
    const statuses = ['refunded', 'actionRequired'] as const
    test.each<{
      name: string
      status: (typeof statuses)[number]
      stored: CrossChainOperation | undefined
      withReference?: CrossChainStatus
      polls: number
      outcome: Readonly<{ settlement: object }> | Readonly<{ reference?: string }>
    }>(
      statuses.flatMap((status) => [
        {
          name: `is polled after a ${status} status without it`,
          status,
          stored: { ...storedOperation, reference: 'hash' },
          withReference: completed,
          polls: 2,
          outcome: { settlement: { reference: 'hash' } },
        },
        {
          name: `still requires reconciliation when it is also ${status}`,
          status,
          stored: { ...storedOperation, reference: 'hash' },
          withReference: { status },
          polls: 2,
          outcome: { reference: 'hash' },
        },
        {
          name: `is absent, so ${status} requires reconciliation`,
          status,
          stored: storedOperation,
          polls: 1,
          outcome: {},
        },
        {
          name: `is blank, so ${status} requires reconciliation`,
          status,
          stored: { ...storedOperation, reference: ' ' },
          polls: 1,
          outcome: {},
        },
        {
          name: `cannot be read from a pruned operation, so ${status} requires reconciliation`,
          status,
          stored: undefined,
          polls: 1,
          outcome: {},
        },
      ]),
    )('$name', async ({ status, stored, withReference, polls, outcome }) => {
      const { route, store, settle } = harness()
      store.get.mockResolvedValue(stored)
      route.status.mockImplementation((operation) =>
        operation.reference === undefined ? { status } : (withReference ?? completed),
      )
      const work = settle()
      if ('settlement' in outcome) await expect(work).resolves.toStrictEqual(outcome.settlement)
      else
        await rejectsExactly(
          work,
          new FundingRecoveryError(id, {
            cause: new FundingError(`Cross-chain operation requires reconciliation: ${status}`),
            ...outcome,
          }),
        )
      expect(store.get.mock.calls).toEqual([[id]])
      expect(route.status.mock.calls.map(([operation]) => operation.reference)).toEqual(
        [undefined, 'hash'].slice(0, polls),
      )
    })
  })

  describe('a reference saved under the same operation ID', () => {
    const saved = { ...storedOperation, reference: 'hash' }
    const { request, quote } = storedOperation
    const roundTrip = (operation: CrossChainOperation) =>
      deserialize(serialize(operation), operation.id)
    test.each<{
      name: string
      operation?: CrossChainOperation
      stored: CrossChainOperation
      adopted: boolean
    }>([
      { name: 'is adopted from the same claim', stored: saved, adopted: true },
      {
        name: 'is adopted from the same claim read back through a store',
        stored: roundTrip(saved),
        adopted: true,
      },
      {
        name: 'is adopted for an operation read back through a store',
        operation: roundTrip(storedOperation),
        stored: saved,
        adopted: true,
      },
      {
        name: 'is adopted when only metadata differs',
        stored: { ...saved, metadata: { order: 'other' } },
        adopted: true,
      },
      {
        name: 'is adopted when an optional quote field is explicitly undefined',
        operation: { ...storedOperation, quote: { ...quote, data: undefined } },
        stored: { ...saved, quote: { ...quote, data: undefined } },
        adopted: true,
      },
      { name: 'is not adopted from another ID', stored: { ...saved, id: 'other' }, adopted: false },
      {
        name: 'is not adopted from another route',
        stored: { ...saved, route: 'other' },
        adopted: false,
      },
      {
        name: 'is not adopted from another requirement',
        stored: { ...saved, requirementKey: 'other' },
        adopted: false,
      },
      {
        name: 'is not adopted from another request amount',
        stored: { ...saved, request: { ...request, amountOut: 101n } },
        adopted: false,
      },
      {
        name: 'is not adopted from another request deadline',
        stored: { ...saved, request: { ...request, deadlineAt: request.deadlineAt + 1 } },
        adopted: false,
      },
      {
        name: 'is not adopted from another source',
        stored: { ...saved, request: { ...request, from: request.to } },
        adopted: false,
      },
      {
        name: 'is not adopted from another quote reference',
        stored: { ...saved, quote: { ...quote, reference: 'fresh' } },
        adopted: false,
      },
      {
        name: 'is not adopted from another quote amount',
        stored: { ...saved, quote: { ...quote, amountIn: 102n, maxAmountIn: 102n } },
        adopted: false,
      },
      {
        name: 'is not adopted from another quote expiry',
        stored: { ...saved, quote: { ...quote, expiresAt: quote.expiresAt + 1 } },
        adopted: false,
      },
      {
        name: 'is not adopted from other provider quote data',
        stored: { ...saved, quote: { ...quote, data: { nested: [2n] } } },
        adopted: false,
      },
    ])('$name', async ({ operation, stored, adopted }) => {
      const { route, store, settle } = harness()
      store.get.mockResolvedValue(stored)
      route.status.mockImplementation((polled) =>
        polled.reference === undefined ? { status: 'refunded' } : completed,
      )
      const work = settle(operation === undefined ? {} : { operation })
      if (adopted) await expect(work).resolves.toStrictEqual({ reference: 'hash' })
      else
        await rejectsExactly(
          work,
          new FundingRecoveryError(id, {
            cause: new FundingError('Cross-chain operation requires reconciliation: refunded'),
          }),
        )
      expect(store.get.mock.calls).toEqual([[id]])
      expect(route.status.mock.calls.map(([polled]) => polled.reference)).toEqual(
        adopted ? [undefined, 'hash'] : [undefined],
      )
    })

    test('is not adopted from a record that cannot be encoded', async () => {
      const { route, store, settle } = harness()
      const unencodable = { ...quote, data: () => undefined }
      store.get.mockResolvedValue({ ...saved, quote: unencodable })
      route.status.mockReturnValue({ status: 'refunded' })
      await rejectsExactly(
        settle({ operation: { ...storedOperation, quote: unencodable } }),
        new FundingRecoveryError(id, {
          cause: new OperationStoreError('Operation data must be JSON serializable'),
        }),
      )
      expect(route.status).toHaveBeenCalledOnce()
    })
  })
})

describe('recoveryError', () => {
  test.each([
    { name: 'without a reference', reference: undefined, options: {} },
    { name: 'with a reference', reference: 'transfer', options: { cause: cancelled } },
    { name: 'with a message', reference: 'transfer', options: { message: 'custom' } },
  ])('builds a recovery error $name', ({ reference, options }) => {
    expect(recoveryError(id, reference, options)).toStrictEqual(
      new FundingRecoveryError(id, { ...options, ...(reference && { reference }) }),
    )
    expect(recoveryError(id, reference, options).reference).toBe(reference)
  })
})
