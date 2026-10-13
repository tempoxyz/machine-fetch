import { describe, expect, test, vi } from 'vitest'
import { storedOperation } from '../../test/fixtures/store.js'
import { FundingError } from '../core/errors.js'
import type { CrossChainOperation, CrossChainStatus } from '../interfaces/cross-chain.js'
import { CrossChainRecoveryError, settleOperation } from './operation.js'

const { id } = storedOperation
const signal = new AbortController().signal
const completed = { status: 'completed' } as const
const expired: CrossChainOperation = {
  ...storedOperation,
  quote: { ...storedOperation.quote, expiresAt: 1 },
}
const cancelled = new Error('cancelled')
const unsubmittable = [
  {
    name: 'a cancelled claim',
    options: { signal: AbortSignal.abort(cancelled) },
    reason: cancelled,
  },
  {
    name: 'an expired claim',
    options: { operation: expired },
    reason: new FundingError('Cross-chain quote expired before submission'),
  },
]

const rejectionOf = (work: unknown) => Promise.resolve(work).catch((error: unknown) => error)

function harness() {
  const route = {
    name: storedOperation.route,
    quote: vi.fn(),
    submit: vi.fn(() => ({ reference: 'transfer' })),
    status: vi.fn((): CrossChainStatus => completed),
  }
  const store = {
    get: vi.fn(),
    claim: vi.fn(() => true),
    setReference: vi.fn(),
    release: vi.fn(),
  }
  const settle = (options: Partial<Parameters<typeof settleOperation>[0]> = {}) =>
    settleOperation({
      operation: storedOperation,
      route,
      store,
      signal,
      submit: false,
      pollIntervalMs: 1,
      ...options,
    })
  return { route, store, settle }
}

describe('settleOperation', () => {
  test.each<{
    name: string
    operation?: CrossChainOperation
    status: CrossChainStatus
    settlement: object
  }>([
    { name: 'no reported amounts', status: completed, settlement: { reference: id } },
    {
      name: 'a reported input',
      status: { ...completed, amountIn: 99n },
      settlement: { reference: id, amountIn: 99n },
    },
    {
      name: 'a reported output',
      status: { ...completed, amountOut: 101n },
      settlement: { reference: id, amountOut: 101n },
    },
    {
      name: 'a saved submission reference',
      operation: { ...storedOperation, reference: 'transfer' },
      status: completed,
      settlement: { reference: 'transfer' },
    },
  ])('settles with $name', async ({ operation = storedOperation, status, settlement }) => {
    const { route, settle } = harness()
    route.status.mockReturnValue(status)
    await expect(settle({ operation })).resolves.toStrictEqual(settlement)
  })

  test.each(unsubmittable)(
    'releases $name before submission and rethrows why',
    async ({ options, reason }) => {
      const { route, store, settle } = harness()
      await expect(settle({ ...options, submit: true })).rejects.toStrictEqual(reason)
      expect(store.release).toHaveBeenCalledWith(id)
      expect(route.submit).not.toHaveBeenCalled()
    },
  )

  test.each(unsubmittable)(
    'keeps $name for reconciliation when the store cannot release it',
    async ({ options, reason }) => {
      const {
        route,
        store: { release: _release, ...store },
        settle,
      } = harness()
      const error = await rejectionOf(settle({ ...options, store, submit: true }))
      expect(error).toStrictEqual(new CrossChainRecoveryError(id, { cause: reason }))
      expect((error as Error).cause).toStrictEqual(reason)
      expect(route.submit).not.toHaveBeenCalled()
    },
  )

  test('polls an expired claim without releasing it when only reconciling', async () => {
    const { store, settle } = harness()
    await expect(settle({ operation: expired })).resolves.toStrictEqual({ reference: id })
    expect(store.release).not.toHaveBeenCalled()
  })

  test.each<{
    name: string
    submit: boolean
    interrupt: (h: ReturnType<typeof harness>, cancel: () => void) => void
    calls: Readonly<Record<'submit' | 'setReference' | 'status', number>>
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
  ])('stops after cancellation $name', async ({ submit, interrupt, calls }) => {
    const h = harness()
    const controller = new AbortController()
    const cause = new Error('cancelled')
    interrupt(h, () => controller.abort(cause))

    await expect(h.settle({ signal: controller.signal, submit })).rejects.toStrictEqual(
      new CrossChainRecoveryError(id, { cause }),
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
      const { route, settle } = harness()
      route.status.mockReturnValue({ status })
      await expect(settle()).rejects.toStrictEqual(
        new CrossChainRecoveryError(id, {
          cause: new FundingError(`Cross-chain operation requires reconciliation: ${status}`),
        }),
      )
    },
  )
})
