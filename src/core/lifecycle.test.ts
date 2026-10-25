import { describe, expect, test, vi } from 'vitest'
import type { Funder } from '../interfaces/funder.js'
import type {
  PaymentClient,
  PaymentCompleteEvent,
  PaymentContext,
  PaymentFailedEvent,
  PaymentHooks,
  PaymentRequirement,
} from '../interfaces/payment.js'
import { InvalidConfigurationError, LimitExceededError } from './errors.js'
import { machineFetch } from './machine-fetch.js'
import { createPaymentLifecycle } from './prepare.js'

const url = 'https://api.example.com/data'
const hash = `0x${'ab'.repeat(32)}` as const

const requirement: PaymentRequirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: 'eip155:8453',
  asset: '0x0000000000000000000000000000000000000001',
  amount: 100_000n,
}

function encode(value: unknown, url = true): string {
  const base64 = btoa(JSON.stringify(value))
  return url ? base64.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') : base64
}

type Step = 'sign' | 'fail-sign' | 'reject' | 'skip'

/** A client that runs the hook for each step, then signs, fails signing, or fails the request. */
function client(steps: readonly Step[], response = () => new Response('ok')) {
  let hooks!: PaymentHooks
  const fetch = vi.fn(
    async (_: RequestInfo | URL, __: RequestInit | undefined, context: PaymentContext) => {
      for (const step of steps) {
        if (step === 'skip') continue
        await hooks.beforePayment(requirement, context)
        if (step === 'fail-sign') {
          const error = new Error('sign failed')
          hooks.paymentFailed?.(error, context)
          throw error
        }
        if (step === 'reject') throw new Error('network down')
      }
      return response()
    },
  )
  const payment: PaymentClient = {
    bind(bound) {
      hooks = bound
      return { fetch, raw: globalThis.fetch }
    },
  }
  return payment
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

describe('authorize', () => {
  test('runs after planning and before funding with the plan and context', async () => {
    const order: string[] = []
    const funder: Funder = {
      name: 'funder',
      resolve: (selected) => {
        order.push('resolve')
        return { requirement: { ...selected, decimals: 6 }, trusted: ['decimals'] }
      },
      prepare: () => {
        order.push('prepare')
        return undefined
      },
    }
    const authorize = vi.fn((plan, context: PaymentContext) => {
      order.push('authorize')
      expect(plan.requirement.decimals).toBe(6)
      expect(plan.trusted).toEqual(['decimals'])
      expect(context.operationId).toBe('op')
    })
    await machineFetch({ client: client(['sign']), funders: [funder], authorize })(url, {
      operationId: 'op',
    })
    expect(order).toEqual(['resolve', 'authorize', 'prepare'])
  })

  test('blocks the payment when it throws, before funding', async () => {
    const prepare = vi.fn(() => undefined)
    const error = new LimitExceededError('blocked')
    const failed: PaymentFailedEvent[] = []
    const fetch = machineFetch({
      client: client(['sign']),
      funders: [{ name: 'funder', prepare }],
      authorize: () => {
        throw error
      },
      onPaymentFailed: (event) => failed.push(event),
    })
    await expect(fetch(url)).rejects.toBe(error)
    await flush()
    expect(prepare).not.toHaveBeenCalled()
    expect(failed).toMatchObject([{ error, credentials: 0 }])
  })

  test.each([
    {
      name: 'commits when the response arrives',
      steps: ['sign'] as Step[],
      settled: ['commit'],
    },
    {
      name: 'commits when the request fails after signing',
      steps: ['reject'] as Step[],
      settled: ['commit'],
    },
    {
      name: 'releases when signing fails',
      steps: ['fail-sign'] as Step[],
      settled: ['release'],
    },
    { name: 'settles nothing when no payment is made', steps: ['skip'] as Step[], settled: [] },
  ])('$name', async ({ steps, settled }) => {
    const calls: string[] = []
    const fetch = machineFetch({
      client: client(steps),
      authorize: () => ({
        commit: () => calls.push('commit'),
        release: () => calls.push('release'),
      }),
    })
    await fetch(url).catch(() => undefined)
    expect(calls).toEqual(settled)
  })

  test('releases when funding fails', async () => {
    const calls: string[] = []
    const fetch = machineFetch({
      client: client(['sign']),
      funders: [
        {
          name: 'funder',
          prepare: () => {
            throw new Error('no funds')
          },
        },
      ],
      authorize: () => ({ release: () => calls.push('release') }),
    })
    await expect(fetch(url)).rejects.toThrow('no funds')
    expect(calls).toEqual(['release'])
  })

  test.each([
    { name: 'a non-object result', result: 'yes' },
    { name: 'an object without hooks', result: { commit: 1, release: null } },
    {
      name: 'hooks that throw',
      result: {
        commit: () => {
          throw new Error('commit failed')
        },
      },
    },
  ])('ignores $name', async ({ result }) => {
    const fetch = machineFetch({
      client: client(['sign']),
      authorize: () => result as never,
    })
    expect(await (await fetch(url)).text()).toBe('ok')
  })

  test('rejects a non-function hook', () => {
    expect(() => createPaymentLifecycle({ authorize: 'yes' as never })).toThrowError(
      new InvalidConfigurationError('authorize must be a function'),
    )
  })
})

describe('onPaymentComplete', () => {
  test.each([
    {
      name: 'an MPP receipt with a transaction hash',
      headers: {
        'Payment-Receipt': encode({ status: 'success', method: 'tempo', reference: hash }),
      },
      receipt: { protocol: 'mpp', reference: hash, transactionHash: hash },
      transactionHash: hash,
    },
    {
      name: 'an x402 receipt without one',
      headers: { 'PAYMENT-RESPONSE': encode({ success: true, transaction: 'tx-1' }, false) },
      receipt: { protocol: 'x402', reference: 'tx-1' },
      transactionHash: undefined,
    },
    { name: 'no receipt', headers: {}, receipt: undefined, transactionHash: undefined },
  ])('reports $name', async ({ headers, receipt, transactionHash }) => {
    const events: PaymentCompleteEvent[] = []
    const fetch = machineFetch({
      client: client(['sign'], () => new Response('ok', { status: 201, headers })),
      onPaymentComplete: (event) => events.push(event),
    })
    await fetch(url, { operationId: 'op' })
    await flush()
    expect(events).toHaveLength(1)
    const [event] = events as [PaymentCompleteEvent]
    expect(event).toMatchObject({
      operationId: 'op',
      requirement,
      amount: 100_000n,
      credentials: 1,
      status: 201,
    })
    expect(event.receipt === undefined ? undefined : { ...event.receipt, raw: undefined }).toEqual(
      receipt === undefined ? undefined : { ...receipt, raw: undefined },
    )
    expect(event.transactionHash).toBe(transactionHash)
    expect(Object.isFrozen(event)).toBe(true)
  })

  test('counts every credential sent under allowRepay', async () => {
    const events: PaymentCompleteEvent[] = []
    const fetch = machineFetch({
      client: client(['sign', 'sign']),
      allowRepay: true,
      onPaymentComplete: (event) => events.push(event),
    })
    await fetch(url)
    await flush()
    expect(events).toMatchObject([{ credentials: 2 }])
  })

  test('does not fire without a payment', async () => {
    const onPaymentComplete = vi.fn()
    await machineFetch({ client: client(['skip']), onPaymentComplete })(url)
    await flush()
    expect(onPaymentComplete).not.toHaveBeenCalled()
  })
})

describe('onPaymentFailed', () => {
  test('fires when signing fails, and lets the operation pay again', async () => {
    const events: PaymentFailedEvent[] = []
    const fetch = machineFetch({
      client: client(['fail-sign']),
      onPaymentFailed: (event) => events.push(event),
    })
    await expect(fetch(url, { operationId: 'op' })).rejects.toThrow('sign failed')
    await expect(fetch(url, { operationId: 'op' })).rejects.toThrow('sign failed')
    await flush()
    expect(events).toMatchObject([
      { operationId: 'op', error: { message: 'sign failed' }, credentials: 0 },
      { operationId: 'op', error: { message: 'sign failed' }, credentials: 0 },
    ])
  })

  test('fires with the credential count when the request fails after signing', async () => {
    const events: PaymentFailedEvent[] = []
    const fetch = machineFetch({
      client: client(['reject']),
      onPaymentFailed: (event) => events.push(event),
    })
    await expect(fetch(url)).rejects.toThrow('network down')
    await flush()
    expect(events).toMatchObject([{ error: { message: 'network down' }, credentials: 1 }])
  })

  test.each<{ name: string; steps: readonly Step[]; error: string; allowRepay: boolean }>([
    {
      name: 'a retry whose preparation is rejected',
      steps: ['sign', 'sign'],
      error: 'Operation already prepared a payment; set allowRepay to pay again',
      allowRepay: false,
    },
    {
      name: 'a retry whose signing fails',
      steps: ['sign', 'fail-sign'],
      error: 'sign failed',
      allowRepay: true,
    },
  ])('fires once for $name after an earlier credential', async ({ steps, error, allowRepay }) => {
    const events: PaymentFailedEvent[] = []
    const commit = vi.fn()
    const fetch = machineFetch({
      client: client(steps),
      allowRepay,
      authorize: () => ({ commit }),
      onPaymentFailed: (event) => events.push(event),
    })
    await expect(fetch(url, { operationId: 'op' })).rejects.toThrow(error)
    await flush()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ operationId: 'op', credentials: 1 })
    const [event] = events
    const reported = event?.error as LimitExceededError | undefined
    expect(reported?.shortMessage ?? reported?.message).toBe(error)
    // The earlier credential was sent, so its authorization still commits.
    expect(commit).toHaveBeenCalledOnce()
  })

  test('ignores a signing failure reported without a prepared payment', async () => {
    const onPaymentFailed = vi.fn()
    const lifecycle = createPaymentLifecycle({ onPaymentFailed })
    lifecycle.paymentFailed(new Error('stray'), {
      operationId: 'op',
      signal: new AbortController().signal,
    })
    await flush()
    expect(onPaymentFailed).not.toHaveBeenCalled()
  })

  test('settles a payment handed to a host without an event', async () => {
    const onPaymentComplete = vi.fn()
    const onPaymentFailed = vi.fn()
    const commit = vi.fn()
    const lifecycle = createPaymentLifecycle({
      authorize: () => ({ commit }),
      onPaymentComplete,
      onPaymentFailed,
    })
    const context = { operationId: 'op', signal: new AbortController().signal }
    await lifecycle.beforePayment(requirement, context)
    lifecycle.paymentSettled(context)
    lifecycle.paymentSettled(context)
    await flush()
    expect(commit).toHaveBeenCalledOnce()
    expect(onPaymentComplete).not.toHaveBeenCalled()
    expect(onPaymentFailed).not.toHaveBeenCalled()
  })
})
