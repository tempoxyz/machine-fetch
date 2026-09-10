import type { PaymentCreationContext, x402Client } from '@x402/core/client'
import { describe, expect, test } from 'vitest'
import { fromX402, normalizeX402Payment, x402Fetch } from './x402.js'

const context = {
  paymentRequired: {
    x402Version: 2,
    resource: { url: 'https://api.example.com' },
    accepts: [],
  },
  selectedRequirements: {
    scheme: 'exact',
    network: 'eip155:8453',
    asset: '0x1',
    amount: '1000',
    payTo: '0x2',
    maxTimeoutSeconds: 60,
    extra: { name: 'OUSD' },
  },
} as PaymentCreationContext

function fakeClient() {
  let hook: ((context: PaymentCreationContext) => Promise<unknown>) | undefined
  const client = {
    onBeforePaymentCreation(value: typeof hook) {
      hook = value
      return this
    },
  } as unknown as x402Client
  return { client, hook: () => hook }
}

describe('normalizeX402Payment', () => {
  test('normalizes an official x402 selection', () => {
    expect(normalizeX402Payment(context)).toEqual({
      protocol: 'x402',
      method: 'exact',
      intent: 'charge',
      network: 'eip155:8453',
      asset: '0x1',
      amount: 1000n,
      recipient: '0x2',
      resource: 'https://api.example.com',
      metadata: { extra: { name: 'OUSD' }, x402Version: 2 },
    })
  })
})

describe('fromX402', () => {
  test('creates a paid Fetch wrapper directly from an x402 client', async () => {
    const fake = fakeClient()

    const fetch = x402Fetch(fake.client, { policy: { maxPayment: 1_000n } })

    expect(fetch.raw).toBe(globalThis.fetch)
    await expect(fake.hook()?.(context)).resolves.toBeUndefined()
    fetch.dispose()
  })

  test('aborts credential creation when preparation fails', async () => {
    const fake = fakeClient()
    fromX402(fake.client, { fetch: async () => new Response() }).bind({
      beforePayment: () => {
        throw new Error('blocked by policy')
      },
    })

    await expect(fake.hook()?.(context)).resolves.toEqual({
      abort: true,
      reason: 'blocked by policy',
    })
  })

  test('rejects unsupported credential context', async () => {
    const fake = fakeClient()
    fromX402(fake.client, { fetch: async () => new Response() }).bind({
      beforePayment: () => ({ context: { unsupported: true } }),
    })

    await expect(fake.hook()?.(context)).resolves.toEqual({
      abort: true,
      reason: 'x402 funding sources cannot provide credential context',
    })
  })

  test('binds once, disposes, and reuses one client hook', async () => {
    const fake = fakeClient()
    const adapter = fromX402(fake.client, { fetch: async () => new Response('ok') })
    const bound = adapter.bind({ beforePayment: () => undefined })

    expect(() => adapter.bind({ beforePayment: () => undefined })).toThrow('already bound')
    await expect(fake.hook()?.(context)).resolves.toBeUndefined()
    bound.dispose?.()
    await expect(fake.hook()?.(context)).resolves.toBeUndefined()

    const rebound = fromX402(fake.client).bind({
      beforePayment: () => undefined,
    })
    bound.dispose?.()
    rebound.dispose?.()
  })

  test('does nothing when its shared hook has not been bound', async () => {
    const fake = fakeClient()
    fromX402(fake.client, { fetch: async () => new Response() })
    await expect(fake.hook()?.(context)).resolves.toBeUndefined()
  })

  test.each([
    [new Error('x'.repeat(250)), 'x'.repeat(200)],
    ['not an error', 'Payment preparation failed'],
  ])('returns a bounded safe abort reason', async (failure, reason) => {
    const fake = fakeClient()
    fromX402(fake.client, { fetch: async () => new Response() }).bind({
      beforePayment: () => {
        throw failure
      },
    })

    await expect(fake.hook()?.(context)).resolves.toEqual({ abort: true, reason })
  })
})
