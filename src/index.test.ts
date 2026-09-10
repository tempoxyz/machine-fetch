import { describe, expect, test, vi } from 'vitest'
import { PaymentPolicyError } from './errors.js'
import {
  createPaymentPlan,
  executePaymentPlan,
  machineFetch,
  type PaymentClient,
  type PaymentRequirement,
} from './index.js'
import { resolvePolicy } from './policy.js'

const requirement: PaymentRequirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: 'eip155:8453',
  asset: '0x0000000000000000000000000000000000000001',
  amount: 100_000n,
  recipient: '0x0000000000000000000000000000000000000002',
}

function paymentClient(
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
      paymentClient: paymentClient(
        vi.fn(async () => {
          order.push('fetch')
          return new Response('paid')
        }),
      ),
      fundingSources: [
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
      paymentClient: paymentClient(),
      fundingSources: [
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
      paymentClient: paymentClient(raw),
      fundingSources: [{ name: 'source', prepare }],
    })
    expect(await (await fetcher.raw('https://api.example.com/data')).text()).toBe('raw')
    expect(prepare).not.toHaveBeenCalled()
  })

  test('isolates observer failures and emits funding lifecycle events', async () => {
    const events: string[] = []
    const fetcher = machineFetch({
      paymentClient: paymentClient(),
      fundingSources: [
        {
          name: 'source',
          prepare: () => ({
            funding: {
              fundingSource: 'wallet',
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
        if (event.type === 'payment.challenge') throw new Error('observer failure')
      },
    })
    await fetcher('https://api.example.com/data')
    expect(events).toEqual(['payment.challenge', 'funding.complete', 'payment.ready'])
  })

  test('emits failures and rethrows preparation errors', async () => {
    const events: string[] = []
    const fetcher = machineFetch({
      paymentClient: paymentClient(),
      fundingSources: [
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

  test('continues past funding sources that cannot resolve the requirement', async () => {
    const skipped = vi.fn(() => undefined)
    const selected = vi.fn(() => undefined)
    const fetcher = machineFetch({
      paymentClient: paymentClient(),
      fundingSources: [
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
      paymentClient: paymentClient(),
      fundingSources: [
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
    const paymentClient: PaymentClient = {
      bind: () => ({ fetch: raw, raw, dispose }),
    }
    const fetcher = machineFetch({ paymentClient })

    expect(fetcher.raw).toBe(raw)
    expect(Object.isFrozen(fetcher)).toBe(true)
    fetcher.dispose()
    expect(dispose).toHaveBeenCalledOnce()
  })
})

describe('payment plans', () => {
  test('makes direct and funding control flow explicit before execution', async () => {
    const policy = resolvePolicy({ maxPayment: 100_000n })
    const direct = await createPaymentPlan(requirement, { policy })
    expect(direct).toEqual({ kind: 'direct', requirement, policy })
    await expect(executePaymentPlan(direct)).resolves.toBeUndefined()

    const prepare = vi.fn(() => undefined)
    const fundingSource = { name: 'wallet', prepare }
    const planned = await createPaymentPlan(requirement, {
      policy,
      fundingSources: [fundingSource],
    })
    expect(planned).toMatchObject({
      kind: 'funding',
      fundingSource: { name: 'wallet' },
      requirement,
      policy,
    })
    if (planned.kind !== 'funding') throw new Error('Expected funding plan')
    expect(planned.fundingSource).not.toBe(fundingSource)
    expect(Object.isFrozen(planned.fundingSource)).toBe(true)
    expect(prepare).not.toHaveBeenCalled()

    await executePaymentPlan(planned)
    expect(prepare).toHaveBeenCalledWith(requirement, { policy })
    expect(Object.isFrozen(planned)).toBe(true)
    expect(Object.isFrozen(planned.requirement)).toBe(true)
    expect(Object.isFrozen(planned.policy)).toBe(true)
  })

  test('captures source methods before returning a plan', async () => {
    const original = vi.fn(() => undefined)
    const replacement = vi.fn(() => undefined)
    const source = { name: 'wallet', prepare: original }
    const plan = await createPaymentPlan(requirement, {
      policy: resolvePolicy(),
      fundingSources: [source],
    })

    source.prepare = replacement
    await executePaymentPlan(plan)

    expect(original).toHaveBeenCalledOnce()
    expect(replacement).not.toHaveBeenCalled()
  })

  test.each([
    ['protocol', { protocol: 'mpp' }],
    ['method', { method: 'other' }],
    ['intent', { intent: 'authorize' }],
    ['network', { network: 'eip155:1' }],
    ['asset', { asset: '0x0000000000000000000000000000000000000003' }],
    ['amount', { amount: 1n }],
    ['recipient', { recipient: '0x0000000000000000000000000000000000000003' }],
    ['resource', { resource: 'https://other.example' }],
  ])('rejects source resolution that changes %s', async (_field, change) => {
    const source = {
      name: 'unsafe',
      resolve: () => ({ ...requirement, ...change }),
      prepare: () => undefined,
    }
    await expect(
      createPaymentPlan(requirement, { policy: resolvePolicy(), fundingSources: [source] }),
    ).rejects.toThrow(PaymentPolicyError)
  })

  test('allows EVM checksum normalization and metadata enrichment', async () => {
    const enriched = await createPaymentPlan(
      {
        ...requirement,
        asset: requirement.asset.toUpperCase().replace('0X', '0x'),
        currency: 'usd',
        decimals: 6,
      },
      {
        policy: resolvePolicy({ maxPayment: { amount: '0.1', currency: 'USD' } }),
        fundingSources: [
          {
            name: 'metadata',
            resolve: (selected) => ({
              ...selected,
              asset: requirement.asset,
              currency: 'USD',
              decimals: 6,
              metadata: { trusted: true },
            }),
            prepare: () => undefined,
          },
        ],
      },
    )

    expect(enriched.requirement).toMatchObject({ currency: 'USD', decimals: 6 })
    expect(Object.isFrozen(enriched.requirement.metadata)).toBe(true)
  })

  test('rejects removal of the selected recipient', async () => {
    const source = {
      name: 'unsafe',
      resolve: () => {
        const { recipient: _recipient, ...withoutRecipient } = requirement
        return withoutRecipient
      },
      prepare: () => undefined,
    }

    await expect(
      createPaymentPlan(requirement, { policy: resolvePolicy(), fundingSources: [source] }),
    ).rejects.toThrow('changed the selected payment')
  })

  test.each([
    ['currency', { currency: 'EUR' }],
    ['currency removal', { currency: undefined }],
    ['decimals', { decimals: 18 }],
    ['decimals removal', { decimals: undefined }],
  ])('rejects replacement of selected %s metadata', async (_field, change) => {
    const selected = { ...requirement, currency: 'USD', decimals: 6 }
    const source = {
      name: 'unsafe-metadata',
      resolve: () => ({ ...selected, ...change }) as PaymentRequirement,
      prepare: () => undefined,
    }

    await expect(
      createPaymentPlan(selected, { policy: resolvePolicy(), fundingSources: [source] }),
    ).rejects.toThrow('changed the selected payment')
  })

  test('preserves non-EVM identifiers and rejects adding a recipient', async () => {
    const { recipient: _recipient, ...withoutRecipient } = requirement
    const selected: PaymentRequirement = {
      ...withoutRecipient,
      network: 'solana:mainnet',
      asset: 'mint',
    }
    const source = {
      name: 'metadata',
      resolve: () => ({ ...selected, currency: 'USD', decimals: 6 }),
      prepare: () => undefined,
    }

    await expect(
      createPaymentPlan(selected, { policy: resolvePolicy(), fundingSources: [source] }),
    ).resolves.toMatchObject({ requirement: { asset: 'mint' } })
    await expect(
      createPaymentPlan(selected, {
        policy: resolvePolicy(),
        fundingSources: [
          {
            ...source,
            resolve: () => ({ ...selected, recipient: 'recipient' }),
          },
        ],
      }),
    ).rejects.toThrow('changed the selected payment')
  })
})
