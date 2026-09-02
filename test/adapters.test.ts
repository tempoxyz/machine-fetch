import type { PaymentCreationContext, x402Client } from '@x402/core/client'
import { Mppx } from 'mppx/client'
import { describe, expect, test } from 'vitest'
import { normalizeMppxChallenge } from '../src/mppx.js'
import { fromX402, normalizeX402Payment } from '../src/x402.js'

describe('protocol adapters', () => {
  test('binds an existing Mppx client without polyfilling Fetch', async () => {
    const raw = async () => new Response('ok')
    const mppx = Mppx.create({ methods: [], fetch: raw, polyfill: false })
    const { fromMppx } = await import('../src/mppx.js')
    const bound = fromMppx(mppx).bind({ beforePayment: () => undefined })
    expect(await (await bound.fetch('https://api.example.com')).text()).toBe('ok')
    expect(bound.raw).toBe(raw)
  })

  test('normalizes native MPP challenges', () => {
    expect(
      normalizeMppxChallenge({
        method: 'tempo',
        intent: 'charge',
        realm: 'api.example.com',
        request: {
          amount: '1000',
          currency: '0x0000000000000000000000000000000000000001',
          recipient: '0x0000000000000000000000000000000000000002',
          methodDetails: { chainId: 42431, decimals: 6 },
        },
      }),
    ).toMatchObject({ protocol: 'mpp', network: 'eip155:42431', amount: 1000n, decimals: 6 })
  })

  test('normalizes x402 selections', () => {
    const context = {
      paymentRequired: {
        x402Version: 2,
        resource: { url: 'https://api.example.com' },
        accepts: [],
      },
      selectedRequirements: {
        scheme: 'exact',
        network: 'eip155:8453',
        asset: '0x0000000000000000000000000000000000000001',
        amount: '1000',
        payTo: '0x0000000000000000000000000000000000000002',
        maxTimeoutSeconds: 60,
        extra: {},
      },
    } as PaymentCreationContext
    expect(normalizeX402Payment(context)).toMatchObject({
      protocol: 'x402',
      method: 'exact',
      amount: 1000n,
    })
  })

  test('normalizes Mppx x402 and rejects incomplete challenges', () => {
    expect(
      normalizeMppxChallenge({
        method: 'evm',
        intent: 'exact',
        realm: 'api.example.com',
        request: { network: 'eip155:8453', asset: '0x1', amount: '1', payTo: '0x2' },
      }),
    ).toMatchObject({ protocol: 'x402', network: 'eip155:8453' })
    expect(() =>
      normalizeMppxChallenge({
        method: 'unknown',
        intent: 'charge',
        realm: 'api.example.com',
        request: {},
      }),
    ).toThrow('Unsupported')
  })

  test('normalizes non-chain MPP methods', () => {
    expect(
      normalizeMppxChallenge({
        method: 'stripe',
        intent: 'charge',
        realm: 'api.example.com',
        request: {
          amount: '25',
          currency: 'usd',
          methodDetails: { networkId: 'profile_123' },
        },
      }),
    ).toMatchObject({
      protocol: 'mpp',
      network: 'stripe:profile_123',
      asset: 'usd',
      currency: 'USD',
    })
  })

  test('aborts x402 creation when preparation fails', async () => {
    let hook: ((context: PaymentCreationContext) => Promise<unknown>) | undefined
    const client = {
      onBeforePaymentCreation(value: typeof hook) {
        hook = value
        return this
      },
    } as unknown as x402Client
    const adapter = fromX402(client, { fetch: async () => new Response() })
    adapter.bind({
      beforePayment: () => {
        throw new Error('blocked by policy')
      },
    })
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
        amount: '1',
        payTo: '0x2',
        maxTimeoutSeconds: 1,
        extra: {},
      },
    } as PaymentCreationContext
    await expect(hook?.(context)).resolves.toEqual({ abort: true, reason: 'blocked by policy' })
  })

  test('runs and disposes x402 hooks', async () => {
    let hook: ((context: PaymentCreationContext) => Promise<unknown>) | undefined
    const client = {
      onBeforePaymentCreation(value: typeof hook) {
        hook = value
        return this
      },
    } as unknown as x402Client
    const adapter = fromX402(client, { fetch: async () => new Response('ok') })
    const bound = adapter.bind({ beforePayment: () => ({ context: { unsupported: true } }) })
    expect(() => adapter.bind({ beforePayment: () => undefined })).toThrow('already bound')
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
        amount: '1',
        payTo: '0x2',
        maxTimeoutSeconds: 1,
        extra: {},
      },
    } as PaymentCreationContext
    await expect(hook?.(context)).resolves.toMatchObject({ abort: true })
    bound.dispose?.()
    await expect(hook?.(context)).resolves.toBeUndefined()
  })
})
