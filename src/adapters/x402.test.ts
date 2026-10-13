import { type PaymentCreationContext, x402Client } from '@x402/core/client'
import { encodePaymentRequiredHeader } from '@x402/core/http'
import type { SchemeNetworkClient } from '@x402/core/types'
import { describe, expect, test, vi } from 'vitest'
import { PaymentPolicyError } from '../core/errors.js'
import { CrossChainRecoveryError } from '../funders/operation.js'
import { fromX402, x402Fetch, x402Requirement } from './x402.js'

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

function paymentRequired(url: string) {
  return {
    x402Version: 2,
    resource: { url },
    accepts: [
      { ...context.selectedRequirements, asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' },
    ],
  }
}

/** Challenges unpaid requests and accepts any signed retry. */
const paywall: typeof fetch = async (input) => {
  const request = input as Request
  if (request.headers.has('payment-signature')) return new Response('paid')
  return new Response(null, {
    status: 402,
    headers: { 'payment-required': encodePaymentRequiredHeader(paymentRequired(request.url)) },
  })
}

const exactScheme: SchemeNetworkClient = {
  scheme: 'exact',
  async createPaymentPayload(x402Version) {
    return { x402Version, payload: {} }
  },
}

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

describe('x402Requirement', () => {
  test('normalizes an official x402 selection', () => {
    expect(x402Requirement(context)).toEqual({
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
  test('passes an injected transport through the convenience wrapper', async () => {
    const fake = fakeClient()
    const transport = vi.fn(async () => new Response('free'))
    const fetch = x402Fetch(fake.client, { fetch: transport })
    expect(fetch.raw).toBe(transport)
    expect(await (await fetch('https://api.example.com')).text()).toBe('free')
    expect(transport).toHaveBeenCalledOnce()
    fetch.dispose()
  })

  test('propagates a malformed client error without running funding', async () => {
    const prepare = vi.fn()
    const bound = fromX402(fakeClient().client, {
      fetch: async () =>
        new Response(null, {
          status: 402,
          headers: {
            'payment-required': encodePaymentRequiredHeader({
              ...context.paymentRequired,
              extensions: {},
            }),
          },
        }),
    }).bind({ beforePayment: prepare })
    await expect(bound.fetch('https://api.example.com')).rejects.toThrow()
    expect(prepare).not.toHaveBeenCalled()
  })
  test('isolates concurrent cancellation contexts while retaining existing client hooks', async () => {
    const controller = new AbortController()
    const signed: string[] = []
    const client = x402Client.fromConfig({
      spendControls: false,
      schemes: [
        {
          network: 'eip155:8453',
          client: {
            scheme: 'exact',
            async createPaymentPayload(x402Version, requirement) {
              signed.push(requirement.amount)
              return { x402Version, payload: { proof: 'paid' } }
            },
          },
        },
      ],
    })
    const raw: typeof fetch = async (input) => {
      const request = input as Request
      if (request.headers.has('payment-signature')) return new Response('paid')
      return new Response(null, {
        status: 402,
        headers: {
          'payment-required': encodePaymentRequiredHeader({
            x402Version: 2,
            resource: { url: request.url },
            accepts: [
              {
                ...context.selectedRequirements,
                asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
                amount: request.url.endsWith('cancel') ? '1' : '2',
              },
            ],
          }),
        },
      })
    }
    const seen: (AbortSignal | undefined)[] = []
    const bound = fromX402(client, { fetch: raw }).bind({
      beforePayment: async (_requirement, context) => {
        seen.push(context?.signal)
        if (context?.signal === controller.signal) controller.abort(new Error('cancelled'))
        await Promise.resolve()
      },
    })
    const request = new Request('https://api.example.com/healthy')
    const results = await Promise.allSettled([
      bound.fetch('https://api.example.com/cancel', { signal: controller.signal }),
      bound.fetch(request),
      bound.fetch('https://api.example.com/other'),
    ])
    expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled', 'fulfilled'])
    expect(signed).toEqual(['2', '2'])
    expect(seen).toEqual([controller.signal, request.signal, undefined])
    expect(() => bound.fetch(request, { signal: controller.signal })).toThrow('cancelled')
    await expect(
      bound.fetch(new Request('https://api.example.com/reset', { signal: controller.signal }), {
        signal: null,
      }),
    ).resolves.toBeInstanceOf(Response)
    bound.dispose?.()
  })

  test('does not sign a queued payment cancelled while another credential is being prepared', async () => {
    const controller = new AbortController()
    let release!: () => void
    const entered = vi.fn()
    const client = x402Client.fromConfig({
      spendControls: false,
      schemes: [
        {
          network: 'eip155:8453',
          client: {
            scheme: 'exact',
            async createPaymentPayload(x402Version) {
              return { x402Version, payload: {} }
            },
          },
        },
      ],
    })
    const raw: typeof fetch = async (input) => {
      const request = input as Request
      if (request.headers.has('payment-signature')) return new Response('paid')
      return new Response(null, {
        status: 402,
        headers: {
          'payment-required': encodePaymentRequiredHeader({
            x402Version: 2,
            resource: { url: request.url },
            accepts: [
              {
                ...context.selectedRequirements,
                asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
              },
            ],
          }),
        },
      })
    }
    const bound = fromX402(client, { fetch: raw }).bind({
      beforePayment: async () => {
        entered()
        await new Promise<void>((resolve) => {
          release = resolve
        })
      },
    })
    const first = bound.fetch('https://api.example.com/first')
    await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce())
    const second = bound.fetch('https://api.example.com/second', { signal: controller.signal })
    const rejected = expect(second).rejects.toThrow()
    controller.abort()
    release()
    await first
    await rejected
    expect(entered).toHaveBeenCalledOnce()
    bound.dispose?.()
  })

  test('clears the request signal once its credential is created', async () => {
    const controller = new AbortController()
    const client = x402Client.fromConfig({
      spendControls: false,
      schemes: [{ network: 'eip155:8453', client: exactScheme }],
    })
    const seen: (AbortSignal | undefined)[] = []
    const bound = fromX402(client, { fetch: paywall }).bind({
      beforePayment: (_requirement, context) => {
        seen.push(context?.signal)
      },
    })

    await bound.fetch('https://api.example.com/paid', { signal: controller.signal })
    controller.abort(new Error('finished'))
    await client.createPaymentPayload(paymentRequired('https://api.example.com/direct'))

    expect(seen).toEqual([controller.signal, undefined])
    bound.dispose?.()
  })

  test('calls client methods on the original instance', async () => {
    class AuditedClient extends x402Client {
      readonly #responses: unknown[] = []

      override handlePaymentResponse(response: Parameters<x402Client['handlePaymentResponse']>[0]) {
        this.#responses.push(response)
        return super.handlePaymentResponse(response)
      }

      get responses() {
        return this.#responses.length
      }
    }
    const client = new AuditedClient()
    client.register('eip155:8453', exactScheme).setSpendControls(false)
    const bound = fromX402(client, { fetch: paywall }).bind({ beforePayment: () => undefined })

    const response = await bound.fetch('https://api.example.com/paid')

    expect(await response.text()).toBe('paid')
    expect(client.responses).toBe(1)
    bound.dispose?.()
  })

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

    await expect(fake.hook()?.(context)).rejects.toThrow('blocked by policy')
  })

  test('rejects unsupported credential context', async () => {
    const fake = fakeClient()
    fromX402(fake.client, { fetch: async () => new Response() }).bind({
      beforePayment: () => ({ context: { unsupported: true } }),
    })

    await expect(fake.hook()?.(context)).rejects.toThrow(
      'x402 funders cannot provide credential context',
    )
  })

  test('binds once per client, disposes, and reuses one client hook', async () => {
    const fake = fakeClient()
    const register = vi.spyOn(fake.client, 'onBeforePaymentCreation')
    const adapter = fromX402(fake.client, { fetch: async () => new Response('ok') })
    const bound = adapter.bind({ beforePayment: () => undefined })
    const alreadyBound = new TypeError('This x402 client is already bound to machine-fetch')

    expect(() => adapter.bind({ beforePayment: () => undefined })).toThrow(alreadyBound)
    expect(() => fromX402(fake.client).bind({ beforePayment: () => undefined })).toThrow(
      alreadyBound,
    )
    await expect(fake.hook()?.(context)).resolves.toBeUndefined()
    bound.dispose?.()
    await expect(fake.hook()?.(context)).resolves.toBeUndefined()

    const beforePayment = vi.fn()
    const rebound = fromX402(fake.client).bind({ beforePayment })
    bound.dispose?.()
    expect(() => adapter.bind({ beforePayment: () => undefined })).toThrow(alreadyBound)
    await expect(fake.hook()?.(context)).resolves.toBeUndefined()
    expect(beforePayment).toHaveBeenCalledOnce()
    expect(register).toHaveBeenCalledOnce()
    rebound.dispose?.()
  })

  test('does nothing when its shared hook has not been bound', async () => {
    const fake = fakeClient()
    fromX402(fake.client, { fetch: async () => new Response() })
    await expect(fake.hook()?.(context)).resolves.toBeUndefined()
  })

  test.each([
    [new Error('x'.repeat(250)), 'x'.repeat(250)],
    ['not an error', 'Payment preparation failed'],
  ])('preserves Error messages and normalizes non-Error failures', async (failure, reason) => {
    const fake = fakeClient()
    fromX402(fake.client, { fetch: async () => new Response() }).bind({
      beforePayment: () => {
        throw failure
      },
    })

    await expect(fake.hook()?.(context)).rejects.toThrow(reason)
  })
})

describe('x402 structured preparation failures', () => {
  test('preserves concurrent error identities without invoking recovery or signing', async () => {
    const failures = [new PaymentPolicyError('blocked'), new CrossChainRecoveryError('operation-2')]
    const createPaymentPayload = vi.fn<SchemeNetworkClient['createPaymentPayload']>()
    const recover = vi.fn(async () => undefined)
    const client = x402Client.fromConfig({
      schemes: [{ network: 'eip155:8453', client: { scheme: 'exact', createPaymentPayload } }],
      spendControls: false,
    })
    client.onPaymentCreationFailure(recover)
    const transport = vi.fn<typeof globalThis.fetch>(async (input) => {
      const resource = { url: input instanceof Request ? input.url : String(input) }
      return new Response(null, {
        status: 402,
        headers: {
          'payment-required': encodePaymentRequiredHeader({
            x402Version: 2,
            resource,
            accepts: [
              {
                amount: '100',
                extra: {},
                asset: '0x0000000000000000000000000000000000000001',
                network: 'eip155:8453',
                scheme: 'exact',
                maxTimeoutSeconds: 60,
                payTo: '0x0000000000000000000000000000000000000002',
              },
            ],
          }),
        },
      })
    })
    const fetch = x402Fetch(client, {
      fetch: transport,
      funders: [
        {
          name: 'failure',
          async prepare(requirement) {
            if (requirement.resource?.endsWith('/0')) {
              throw failures[0]
            }
            throw failures[1]
          },
        },
      ],
    })
    const results = await Promise.allSettled([
      fetch('https://api.example.com/0'),
      fetch('https://api.example.com/1'),
    ])
    results.forEach((result, index) => {
      expect(result.status).toBe('rejected')
      if (result.status === 'rejected') expect(result.reason).toBe(failures[index])
    })
    expect(failures[1]).toHaveProperty('operationId', 'operation-2')
    expect(transport).toHaveBeenCalledTimes(2)
    expect(createPaymentPayload).not.toHaveBeenCalled()
    expect(recover).not.toHaveBeenCalled()
    fetch.dispose()
  })
})

test('preserves transport failures before credential creation', async () => {
  const failure = new Error('transport unavailable')
  const fetch = x402Fetch(fakeClient().client, {
    fetch: async () => {
      throw failure
    },
  })
  await expect(fetch('https://api.example.com')).rejects.toBe(failure)
  fetch.dispose()
})
