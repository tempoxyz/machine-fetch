import { describe, expect, test, vi } from 'vitest'
import { machineFetch } from '../index.js'
import type { PaymentClient, PaymentRequirement } from '../interfaces/payment.js'

const requirement: PaymentRequirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: 'eip155:8453',
  asset: '0x0000000000000000000000000000000000000001',
  amount: 100_000n,
  recipient: '0x0000000000000000000000000000000000000002',
}

function client(
  raw: typeof globalThis.fetch = vi.fn(async () => new Response('ok')),
): PaymentClient {
  return {
    bind({ beforePayment }) {
      return {
        raw,
        fetch: async (input, init) => {
          await beforePayment(requirement)
          return raw(input, init)
        },
      }
    },
  }
}

describe('machineFetch', () => {
  test('prepares a supported source before fetching', async () => {
    const order: string[] = []
    const fetcher = machineFetch({
      client: client(
        vi.fn(async () => {
          order.push('fetch')
          return new Response('paid')
        }),
      ),
      funders: [
        {
          name: 'source',
          resolve: (value) => ({ ...value, currency: 'USD', decimals: 6 }),
          prepare: () => {
            order.push('prepare')
            return undefined
          },
        },
      ],
      policy: { maxPayment: { amount: '0.10', currency: 'USD' } },
    })
    expect(await (await fetcher('https://api.example.com/data')).text()).toBe('paid')
    expect(order).toEqual(['prepare', 'fetch'])
  })

  test('rejects a payment over its human-readable cap', async () => {
    const fetcher = machineFetch({
      client: client(),
      funders: [
        {
          name: 'metadata',
          resolve: (value) => ({ ...value, currency: 'USD', decimals: 6 }),
          prepare: () => undefined,
        },
      ],
      policy: { maxPayment: { amount: '0.099999', currency: 'USD' } },
    })
    await expect(fetcher('https://api.example.com/data')).rejects.toThrow('maxPayment')
  })

  test('bypasses payment handling through raw fetch', async () => {
    const prepare = vi.fn(() => undefined)
    const raw = vi.fn(async () => new Response('raw'))
    const fetcher = machineFetch({
      client: client(raw),
      funders: [{ name: 'source', prepare }],
    })
    expect(await (await fetcher.raw('https://api.example.com/data')).text()).toBe('raw')
    expect(prepare).not.toHaveBeenCalled()
  })

  test('isolates observer failures and emits funding lifecycle events', async () => {
    const events: string[] = []
    const funders: string[] = []
    const fetcher = machineFetch({
      client: client(),
      funders: [
        {
          name: 'source',
          prepare: () => ({
            funding: {
              status: 'available',
              network: requirement.network,
              assetOut: requirement.asset,
              amountOut: requirement.amount,
            },
          }),
        },
      ],
      onEvent(event) {
        events.push(event.type)
        if (event.type === 'funding.complete') funders.push(event.funder)
        if (event.type === 'payment.challenge') throw new Error('observer failure')
      },
    })
    await fetcher('https://api.example.com/data')
    expect(events).toEqual(['payment.challenge', 'funding.complete', 'payment.ready'])
    expect(funders).toEqual(['source'])
  })

  test('emits failures and rethrows preparation errors', async () => {
    const events: string[] = []
    const fetcher = machineFetch({
      client: client(),
      funders: [
        {
          name: 'source',
          prepare: () => {
            throw new Error('no funds')
          },
        },
      ],
      onEvent: (event) => {
        events.push(event.type)
      },
    })
    await expect(fetcher('https://api.example.com/data')).rejects.toThrow('no funds')
    expect(events).toEqual(['payment.challenge', 'payment.failed'])
  })

  test('continues past funders that cannot resolve the requirement', async () => {
    const skipped = vi.fn(() => undefined)
    const selected = vi.fn(() => undefined)
    const fetcher = machineFetch({
      client: client(),
      funders: [
        { name: 'skip', resolve: () => undefined, prepare: skipped },
        { name: 'selected', prepare: selected },
      ],
    })

    await fetcher('https://api.example.com/data')

    expect(skipped).not.toHaveBeenCalled()
    expect(selected).toHaveBeenCalledOnce()
  })

  test('normalizes non-error preparation failures', async () => {
    const fetcher = machineFetch({
      client: client(),
      funders: [
        {
          name: 'source',
          prepare: () => {
            throw 'no funds'
          },
        },
      ],
    })

    await expect(fetcher('https://api.example.com/data')).rejects.toThrow(
      'Payment preparation failed',
    )
  })

  test('exposes raw fetch and disposes the payment binding', () => {
    const raw = vi.fn(async () => new Response())
    const dispose = vi.fn()
    const client: PaymentClient = {
      bind: () => ({ fetch: raw, raw, dispose }),
    }
    const fetcher = machineFetch({ client })

    expect(fetcher.raw).toBe(raw)
    expect(Object.keys(fetcher)).toEqual(['raw', 'dispose'])
    expect(Object.isFrozen(fetcher)).toBe(true)
    fetcher.dispose()
    expect(dispose).toHaveBeenCalledOnce()
  })

  test('disposes a binding without adapter state', () => {
    const raw = vi.fn(async () => new Response())
    const fetcher = machineFetch({ client: { bind: () => ({ fetch: raw, raw }) } })

    expect(fetcher.dispose()).toBeUndefined()
  })
})
