import { type PaymentCreationContext, x402Client } from '@x402/core/client'
import { encodePaymentRequiredHeader } from '@x402/core/http'
import type { PaymentRequired, PaymentRequirements, SchemeNetworkClient } from '@x402/core/types'
import { describe, expect, test, vi } from 'vitest'
import { x402PaidFetch } from '../../test/fixtures/paid-fetch.js'
import {
  DisposedError,
  FundingRecoveryError,
  InvalidConfigurationError,
  InvalidPaymentError,
  LimitExceededError,
} from '../core/errors.js'
import { neverAborted } from '../core/time.js'
import type { Funder } from '../interfaces/funder.js'
import type { BeforePayment, PaymentContext } from '../interfaces/payment.js'
import { fromX402, x402Requirement } from './x402.js'

const usdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'

const selected = {
  scheme: 'exact',
  network: 'eip155:8453',
  asset: usdc,
  amount: '1000',
  payTo: '0x0000000000000000000000000000000000000002',
  maxTimeoutSeconds: 60,
  extra: { name: 'USDC' },
} as const

const creation = {
  paymentRequired: { x402Version: 2, resource: { url: 'https://api.example.com' }, accepts: [] },
  selectedRequirements: selected,
} as unknown as PaymentCreationContext

const disposed = new DisposedError('x402 payment client binding was disposed')
const unmanaged = new InvalidConfigurationError(
  'A bound x402 client creates payments only through its fetch',
  {},
)
const alreadyBound = new InvalidConfigurationError(
  'This x402 client is already bound to machine-fetch',
)

const free: BeforePayment = async () => undefined

function paymentRequired(url: string, amount = '1000'): PaymentRequired {
  return { x402Version: 2, resource: { url }, accepts: [{ ...selected, amount }] }
}

function context(operationId: string, signal = neverAborted()): PaymentContext {
  return Object.freeze({ operationId, signal })
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** Challenges unpaid requests for the `amount` query parameter and serves any signed retry. */
function paywall() {
  return vi.fn<typeof fetch>(async (input) => {
    const request = input as Request
    if (request.headers.has('payment-signature')) return new Response('paid')
    const amount = new URL(request.url).searchParams.get('amount') ?? '1000'
    return new Response(null, {
      status: 402,
      headers: {
        'payment-required': encodePaymentRequiredHeader(paymentRequired(request.url, amount)),
      },
    })
  })
}

function paidRetries(transport: ReturnType<typeof paywall>): number {
  return transport.mock.calls.filter(([input]) =>
    (input as Request).headers.has('payment-signature'),
  ).length
}

function exactScheme(
  sign = vi.fn<SchemeNetworkClient['createPaymentPayload']>(async (x402Version) => ({
    x402Version,
    payload: {},
  })),
) {
  return { scheme: 'exact', createPaymentPayload: sign } satisfies SchemeNetworkClient
}

/** A real x402 client whose exact-scheme signer and payload creation are observable. */
function signingClient(scheme = exactScheme()) {
  const client = x402Client.fromConfig({
    spendControls: false,
    schemes: [{ network: 'eip155:8453', client: scheme }],
  })
  const create = vi.spyOn(client, 'createPaymentPayload')
  return { client, create, sign: scheme.createPaymentPayload }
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
    expect(x402Requirement(creation)).toStrictEqual({
      protocol: 'x402',
      method: 'exact',
      intent: 'charge',
      network: 'eip155:8453',
      asset: usdc,
      amount: 1000n,
      recipient: '0x0000000000000000000000000000000000000002',
      resource: 'https://api.example.com',
      metadata: { extra: { name: 'USDC' }, x402Version: 2 },
    })
  })

  test.each([
    { scheme: 'exact', intent: 'charge' },
    { scheme: 'batch-settlement', intent: 'x402:batch-settlement' },
    { scheme: 'charge', intent: 'x402:charge' },
  ])('gives the $scheme scheme the intent $intent', ({ scheme, intent }) => {
    const selectedRequirements = { ...selected, scheme } as PaymentRequirements
    expect(x402Requirement({ ...creation, selectedRequirements })).toMatchObject({
      method: scheme,
      intent,
    })
  })

  test.each([
    { name: 'zero amount', overrides: { amount: '0' }, field: { amount: 0n } },
    {
      name: 'missing extra',
      overrides: { extra: undefined },
      field: { metadata: { extra: undefined, x402Version: 2 } },
    },
    {
      name: 'non-EVM network',
      overrides: { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' },
      field: { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' },
    },
  ])('accepts a $name', ({ overrides, field }) => {
    const selectedRequirements = { ...selected, ...overrides } as PaymentRequirements
    expect(x402Requirement({ ...creation, selectedRequirements })).toMatchObject(field)
  })

  const invalidAmount = new InvalidPaymentError(
    'Payment amount must be a canonical non-negative integer string',
    {},
  )
  const nonCanonicalNetwork = new InvalidPaymentError(
    'Payment network must be a canonical eip155:<chainId>',
    {},
  )
  test.each([
    { name: 'leading-zero amount', overrides: { amount: '01000' }, error: invalidAmount },
    { name: 'decimal amount', overrides: { amount: '1.5' }, error: invalidAmount },
    { name: 'negative amount', overrides: { amount: '-1' }, error: invalidAmount },
    { name: 'numeric amount', overrides: { amount: 1000 }, error: invalidAmount },
    {
      name: 'v1 amount',
      overrides: { amount: undefined, maxAmountRequired: '1000' },
      error: invalidAmount,
    },
    {
      name: 'leading-zero chain ID',
      overrides: { network: 'eip155:08453' },
      error: nonCanonicalNetwork,
    },
    { name: 'zero chain ID', overrides: { network: 'eip155:0' }, error: nonCanonicalNetwork },
    ...(['scheme', 'network', 'asset', 'payTo'] as const).flatMap((field) =>
      [undefined, '', 1].map((value) => ({
        name: `${typeof value === 'string' ? 'empty' : String(value)} ${field}`,
        overrides: { [field]: value },
        error: new InvalidPaymentError(
          `x402 payment requirement ${field} must be a non-empty string`,
        ),
      })),
    ),
    ...[null, 'USDC', ['USDC']].map((extra) => ({
      name: `${JSON.stringify(extra)} extra`,
      overrides: { extra },
      error: new InvalidPaymentError('x402 payment requirement extra must be an object'),
    })),
  ])('rejects a $name', ({ overrides, error }) => {
    const selectedRequirements = { ...selected, ...overrides } as unknown as PaymentRequirements
    expect(() => x402Requirement({ ...creation, selectedRequirements })).toThrow(error)
  })

  test.each([null, 'exact'])('rejects a %j selection', (selectedRequirements) => {
    expect(() =>
      x402Requirement({ ...creation, selectedRequirements: selectedRequirements as never }),
    ).toThrow(new InvalidPaymentError('x402 payment requirement must be an object'))
  })
})

test.each([
  { name: 'version 1', paymentRequired: { x402Version: 1 } },
  { name: 'missing resource', paymentRequired: { x402Version: 2, resource: undefined } },
  { name: 'non-string resource URL', paymentRequired: { x402Version: 2, resource: { url: 1 } } },
])('rejects a $name challenge', ({ paymentRequired }) => {
  expect(() =>
    x402Requirement({
      ...creation,
      paymentRequired: { ...creation.paymentRequired, ...paymentRequired } as never,
    }),
  ).toThrow(new InvalidPaymentError('Only x402 version 2 payment challenges are supported'))
})

describe('fromX402', () => {
  test('passes an injected transport through the convenience wrapper', async () => {
    const fake = fakeClient()
    const transport = vi.fn(async () => new Response('free'))
    const fetch = x402PaidFetch(fake.client, { fetch: transport })
    expect(fetch.raw).toBe(transport)
    expect(await (await fetch('https://api.example.com')).text()).toBe('free')
    expect(transport).toHaveBeenCalledOnce()
    fetch.dispose()
  })

  test('defaults the transport to the global Fetch function', () => {
    const fetch = x402PaidFetch(fakeClient().client)
    expect(fetch.raw).toBe(globalThis.fetch)
    fetch.dispose()
  })

  test('propagates a malformed client error without running funding', async () => {
    const beforePayment = vi.fn(free)
    const bound = fromX402(fakeClient().client, {
      fetch: async () =>
        new Response(null, {
          status: 402,
          headers: {
            'payment-required': encodePaymentRequiredHeader({
              ...paymentRequired('https://a.example'),
              extensions: {},
            }),
          },
        }),
    }).bind({ beforePayment })
    await expect(
      bound.fetch('https://api.example.com', undefined, context('a')),
    ).rejects.toBeInstanceOf(TypeError)
    expect(beforePayment).not.toHaveBeenCalled()
  })

  test('passes each concurrent request its own payment context', async () => {
    const { client, sign } = signingClient()
    const transport = paywall()
    const seen = new Map<bigint, PaymentContext>()
    const bound = fromX402(client, { fetch: transport }).bind({
      async beforePayment(requirement, context) {
        seen.set(requirement.amount, context)
        await Promise.resolve()
        return undefined
      },
    })
    const contexts = [context('first'), context('second'), context('third')]

    const responses = await Promise.all(
      contexts.map((context, index) =>
        bound.fetch(`https://api.example.com/?amount=${index + 1}`, undefined, context),
      ),
    )

    expect(await Promise.all(responses.map((response) => response.text()))).toEqual([
      'paid',
      'paid',
      'paid',
    ])
    expect(seen.size).toBe(3)
    for (const [index, context] of contexts.entries())
      expect(seen.get(BigInt(index + 1))).toBe(context)
    expect(sign).toHaveBeenCalledTimes(3)
    expect(paidRetries(transport)).toBe(3)
    bound.dispose?.()
  })

  test.each<{ name: string; amount: string; paid: boolean }>([
    { name: 'pays a USDC charge within a USD maxPayment', amount: '1000000', paid: true },
    { name: 'rejects a USDC charge over a USD maxPayment', amount: '1000001', paid: false },
  ])('$name with configured tokens and no funder', async ({ amount, paid }) => {
    const { client, sign } = signingClient()
    const fetch = x402PaidFetch(client, {
      fetch: paywall(),
      maxPayment: { value: '1', currency: 'USD' },
      tokens: [{ network: 'eip155:8453', asset: usdc, currency: 'USD', decimals: 6 }],
    })

    const result = fetch(`https://api.example.com/?amount=${amount}`)
    if (paid) expect(await (await result).text()).toBe('paid')
    else
      await expect(result).rejects.toStrictEqual(
        new LimitExceededError('Payment exceeds maxPayment'),
      )
    expect(sign).toHaveBeenCalledTimes(paid ? 1 : 0)
    fetch.dispose()
  })

  test.each([
    { name: 'a batch settlement', scheme: 'batch-settlement', extra: { minDeposit: '5000' } },
    { name: 'an upto', scheme: 'upto', extra: {} },
    { name: 'a charge-named', scheme: 'charge', extra: {} },
  ])(
    'rejects $name scheme under a maxPayment of its amount before funding or signing',
    async ({ scheme, extra }) => {
      const sign = vi.fn<SchemeNetworkClient['createPaymentPayload']>(async (x402Version) => ({
        x402Version,
        payload: {},
      }))
      const client = x402Client.fromConfig({
        spendControls: false,
        schemes: [{ network: 'eip155:8453', client: { scheme, createPaymentPayload: sign } }],
      })
      const prepare = vi.fn<Funder['prepare']>(() => undefined)
      const transport = vi.fn<typeof globalThis.fetch>(async (input) => {
        const { url } = input as Request
        const required: PaymentRequired = {
          x402Version: 2,
          resource: { url },
          accepts: [{ ...selected, scheme, extra }],
        }
        return new Response(null, {
          status: 402,
          headers: { 'payment-required': encodePaymentRequiredHeader(required) },
        })
      })
      const fetch = x402PaidFetch(client, {
        fetch: transport,
        funders: [{ name: 'test', prepare }],
        maxPayment: [{ network: 'eip155:8453', asset: usdc, amount: 1000n }],
      })

      await expect(fetch('https://api.example.com')).rejects.toStrictEqual(
        new InvalidPaymentError('Only charge payments can be checked against policy'),
      )
      expect(prepare).not.toHaveBeenCalled()
      expect(sign).not.toHaveBeenCalled()
      expect(paidRetries(transport)).toBe(0)
      fetch.dispose()
    },
  )

  test('passes the configured payer to funders', async () => {
    const payer = '0x0000000000000000000000000000000000000003'
    const prepare = vi.fn<Funder['prepare']>(() => undefined)
    const fetch = x402PaidFetch(signingClient().client, {
      fetch: paywall(),
      funders: [{ name: 'test', prepare }],
      payer,
    })

    await fetch('https://api.example.com/?amount=1')

    expect(prepare.mock.calls[0]?.[1]).toMatchObject({ payer })
    fetch.dispose()
  })

  test('funds concurrent Fetch calls under their own attempts and signals', async () => {
    const controller = new AbortController()
    const { client, sign } = signingClient()
    const seen: [bigint, string, AbortSignal][] = []
    const fetch = x402PaidFetch(client, {
      fetch: paywall(),
      funders: [
        {
          name: 'test',
          async prepare(requirement, context) {
            seen.push([requirement.amount, context.operationId, context.signal])
            if (context.signal === controller.signal) controller.abort(new Error('cancelled'))
            await Promise.resolve()
            return undefined
          },
        },
      ],
    })
    const healthy = new Request('https://api.example.com/?amount=2')

    const results = await Promise.allSettled([
      fetch('https://api.example.com/?amount=1', {
        operationId: 'cancelled',
        signal: controller.signal,
      }),
      fetch(healthy, { operationId: 'healthy' }),
      fetch('https://api.example.com/?amount=3', { operationId: 'other' }),
    ])

    expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled', 'fulfilled'])
    expect(seen).toEqual([
      [1n, 'cancelled', controller.signal],
      [2n, 'healthy', healthy.signal],
      [3n, 'other', neverAborted()],
    ])
    expect(sign.mock.calls.map(([, requirement]) => requirement.amount)).toEqual(['2', '3'])
    fetch.dispose()
  })

  test('rejects an aborted payment context before any transport call', async () => {
    const { client, create } = signingClient()
    const transport = paywall()
    const controller = new AbortController()
    const reason = new Error('stopped')
    controller.abort(reason)
    const bound = fromX402(client, { fetch: transport }).bind({ beforePayment: free })

    await expect(
      bound.fetch('https://api.example.com', undefined, context('aborted', controller.signal)),
    ).rejects.toBe(reason)
    expect(transport).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
    bound.dispose?.()
  })

  test('funds concurrent requests in parallel', async () => {
    const { client, sign } = signingClient()
    const gate = deferred()
    const entered = vi.fn()
    const bound = fromX402(client, { fetch: paywall() }).bind({
      async beforePayment() {
        entered()
        await gate.promise
        return undefined
      },
    })
    const responses = [
      bound.fetch('https://api.example.com/first', undefined, context('first')),
      bound.fetch('https://api.example.com/second', undefined, context('second')),
    ]
    await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(2))
    expect(sign).not.toHaveBeenCalled()
    gate.resolve()

    for (const response of await Promise.all(responses)) expect(await response.text()).toBe('paid')
    expect(sign).toHaveBeenCalledTimes(2)
    bound.dispose?.()
  })

  test.each([
    { name: 'cancelled', dispose: false },
    { name: 'disposed', dispose: true },
  ])('does not sign a funded payment $name while queued for signing', async ({ dispose }) => {
    const gate = deferred()
    const signing = vi.fn()
    const { client, sign } = signingClient(
      exactScheme(
        vi.fn(async (x402Version) => {
          signing()
          await gate.promise
          return { x402Version, payload: {} }
        }),
      ),
    )
    const transport = paywall()
    const funded = vi.fn()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const bound = fromX402(client, { fetch: transport }).bind({
      async beforePayment(_, context) {
        funded(context.operationId)
        return undefined
      },
    })
    const first = bound.fetch('https://api.example.com/first', undefined, context('first'))
    await vi.waitFor(() => expect(signing).toHaveBeenCalledOnce())
    const second = bound.fetch(
      'https://api.example.com/second',
      undefined,
      context('second', controller.signal),
    )
    await vi.waitFor(() => expect(funded).toHaveBeenCalledWith('second'))
    if (dispose) bound.dispose?.()
    else controller.abort(reason)
    gate.resolve()

    if (dispose) {
      await expect(first).rejects.toStrictEqual(disposed)
      await expect(second).rejects.toStrictEqual(disposed)
    } else {
      expect(await (await first).text()).toBe('paid')
      await expect(second).rejects.toBe(reason)
    }
    expect(sign).toHaveBeenCalledOnce()
    expect(paidRetries(transport)).toBe(dispose ? 0 : 1)
    bound.dispose?.()
  })

  test.each([
    { name: 'cancelled', dispose: false },
    { name: 'disposed', dispose: true },
  ])('a payment queued behind a hung signer rejects at once when $name', async ({ dispose }) => {
    const gate = deferred()
    const signing = vi.fn()
    const { client } = signingClient(
      exactScheme(
        vi.fn(async (x402Version) => {
          signing()
          if (signing.mock.calls.length === 1) await gate.promise
          return { x402Version, payload: {} }
        }),
      ),
    )
    const funded = vi.fn()
    const failed = vi.fn()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const bound = fromX402(client, { fetch: paywall() }).bind({
      async beforePayment(_, context) {
        funded(context.operationId)
        return undefined
      },
      paymentFailed: (_, context) => failed(context.operationId),
    })
    const first = bound.fetch('https://api.example.com/first', undefined, context('first'))
    first.catch(() => undefined)
    await vi.waitFor(() => expect(signing).toHaveBeenCalledOnce())
    const second = bound.fetch(
      'https://api.example.com/second',
      undefined,
      context('second', controller.signal),
    )
    await vi.waitFor(() => expect(funded).toHaveBeenCalledWith('second'))
    if (dispose) bound.dispose?.()
    else controller.abort(reason)

    // The first signer still hangs, yet the queued payment fails and releases its preparation.
    await expect(second).rejects.toStrictEqual(dispose ? disposed : reason)
    expect(failed).toHaveBeenCalledWith('second')
    if (!dispose) {
      // The next payment still waits for the hung signer: signing stays one at a time.
      const third = bound.fetch('https://api.example.com/third', undefined, context('third'))
      await vi.waitFor(() => expect(funded).toHaveBeenCalledWith('third'))
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(signing).toHaveBeenCalledOnce()
      gate.resolve()
      expect(await (await first).text()).toBe('paid')
      expect(await (await third).text()).toBe('paid')
      expect(signing).toHaveBeenCalledTimes(2)
    } else {
      gate.resolve()
      await expect(first).rejects.toStrictEqual(disposed)
    }
    bound.dispose?.()
  })

  test.each([
    { name: 'an explicit transport', polyfill: false },
    { name: 'the polyfilled global fetch', polyfill: true },
  ])('rejects $name that is an Mppx payment wrapper', ({ polyfill }) => {
    const wrapper = Object.assign(async () => new Response(), {
      [Symbol.for('mppx.fetch.wrapper')]: true,
    })
    if (polyfill) vi.stubGlobal('fetch', wrapper)
    try {
      expect(() =>
        fromX402(new x402Client(), polyfill ? {} : { fetch: wrapper as typeof fetch }),
      ).toThrow(
        new InvalidConfigurationError(
          'The x402 transport is an mppx payment wrapper that bypasses machine-fetch policy; pass an unwrapped fetch, create the mppx client with polyfill: false, or call Mppx.restore()',
        ),
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('releases the signing lock after a failed signature', async () => {
    const failure = new Error('signer unavailable')
    const sign = vi
      .fn<SchemeNetworkClient['createPaymentPayload']>()
      .mockRejectedValueOnce(failure)
      .mockImplementation(async (x402Version) => ({ x402Version, payload: {} }))
    const { client } = signingClient(exactScheme(sign))
    const bound = fromX402(client, { fetch: paywall() }).bind({ beforePayment: free })

    await expect(
      bound.fetch('https://api.example.com/1', undefined, context('failed')),
    ).rejects.toBe(failure)
    const response = await bound.fetch('https://api.example.com/2', undefined, context('next'))

    expect(await response.text()).toBe('paid')
    bound.dispose?.()
  })

  test.each<{ name: string; failure: 'signer' | 'cancel' | 'none'; retry: 'paid' | 'rejected' }>([
    { name: 'its signer failed', failure: 'signer', retry: 'paid' },
    { name: 'it was cancelled during signing', failure: 'cancel', retry: 'paid' },
    { name: 'it produced a credential', failure: 'none', retry: 'rejected' },
  ])('retries an operation ID after $name: $retry', async ({ failure, retry }) => {
    const gate = deferred()
    const signing = vi.fn()
    const signed = new Error('signer unavailable')
    let attempt = 0
    const { client } = signingClient(
      exactScheme(
        vi.fn(async (x402Version) => {
          signing()
          if (attempt++ === 0 && failure === 'signer') throw signed
          if (attempt === 1 && failure === 'cancel') await gate.promise
          return { x402Version, payload: {} }
        }),
      ),
    )
    const transport = paywall()
    const fetch = x402PaidFetch(client, { fetch: transport })
    const controller = new AbortController()
    const first = fetch('https://api.example.com', {
      operationId: 'retried',
      signal: controller.signal,
    })
    if (failure === 'cancel') {
      await vi.waitFor(() => expect(signing).toHaveBeenCalledOnce())
      controller.abort(new Error('cancelled'))
      gate.resolve()
    }
    await first.catch(() => undefined)

    const again = fetch('https://api.example.com', { operationId: 'retried' })

    if (retry === 'paid') expect(await (await again).text()).toBe('paid')
    else await expect(again).rejects.toBeInstanceOf(LimitExceededError)
    expect(paidRetries(transport)).toBe(1)
    fetch.dispose()
  })

  test('discards a credential whose request is cancelled during signing', async () => {
    const gate = deferred()
    const signing = vi.fn()
    const { client } = signingClient(
      exactScheme(
        vi.fn(async (x402Version) => {
          signing()
          await gate.promise
          return { x402Version, payload: {} }
        }),
      ),
    )
    const transport = paywall()
    const controller = new AbortController()
    const bound = fromX402(client, { fetch: transport }).bind({ beforePayment: free })
    const response = bound.fetch(
      'https://api.example.com',
      undefined,
      context('signing', controller.signal),
    )
    await vi.waitFor(() => expect(signing).toHaveBeenCalledOnce())
    const reason = new Error('cancelled')
    controller.abort(reason)
    gate.resolve()

    await expect(response).rejects.toBe(reason)
    expect(paidRetries(transport)).toBe(0)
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
    client.register('eip155:8453', exactScheme()).setSpendControls(false)
    const bound = fromX402(client, { fetch: paywall() }).bind({ beforePayment: free })

    const response = await bound.fetch('https://api.example.com/paid', undefined, context('a'))

    expect(await response.text()).toBe('paid')
    expect(client.responses).toBe(1)
    bound.dispose?.()
  })

  test('does not sign a request cancelled after its preparation settles', async () => {
    const { client, sign } = signingClient()
    const transport = paywall()
    const controller = new AbortController()
    const reason = new Error('cancelled after preparation')
    const bound = fromX402(client, { fetch: transport }).bind({
      beforePayment: async () => {
        controller.abort(reason)
        return undefined
      },
    })

    await expect(
      bound.fetch('https://api.example.com', undefined, context('late', controller.signal)),
    ).rejects.toBe(reason)
    expect(sign).not.toHaveBeenCalled()
    expect(paidRetries(transport)).toBe(0)
    bound.dispose?.()
  })

  test('rejects unsupported credential context before signing', async () => {
    const { client, sign } = signingClient()
    const transport = paywall()
    const bound = fromX402(client, { fetch: transport }).bind({
      beforePayment: async () => ({ context: { unsupported: true } as never }),
    })

    await expect(
      bound.fetch('https://api.example.com', undefined, context('context')),
    ).rejects.toStrictEqual(
      new InvalidConfigurationError('x402 funders cannot provide credential context'),
    )
    expect(sign).not.toHaveBeenCalled()
    expect(paidRetries(transport)).toBe(0)
    bound.dispose?.()
  })

  test.each([
    { name: 'an Error', failure: new Error('x'.repeat(250)), expected: undefined },
    {
      name: 'a non-Error',
      failure: 'not an error',
      expected: new Error('Payment preparation failed'),
    },
  ])('rejects with $name thrown by preparation', async ({ failure, expected }) => {
    const { client, sign } = signingClient()
    const paymentFailed = vi.fn()
    const bound = fromX402(client, { fetch: paywall() }).bind({
      beforePayment: async () => {
        throw failure
      },
      paymentFailed,
    })

    const result = bound.fetch('https://api.example.com', undefined, context('failure'))

    if (expected) await expect(result).rejects.toStrictEqual(expected)
    else await expect(result).rejects.toBe(failure)
    expect(sign).not.toHaveBeenCalled()
    // Nothing was prepared, so there is no unsigned payment to report.
    expect(paymentFailed).not.toHaveBeenCalled()
    bound.dispose?.()
  })

  test('a request cancelled during its unpaid request never prepares or signs', async () => {
    const { client, sign } = signingClient()
    const transport = paywall()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const beforePayment = vi.fn(free)
    const bound = fromX402(client, {
      fetch: async (input, init) => {
        controller.abort(reason)
        return transport(input, init)
      },
    }).bind({ beforePayment })

    await expect(
      bound.fetch('https://api.example.com', undefined, context('unpaid', controller.signal)),
    ).rejects.toBe(reason)
    expect(beforePayment).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    bound.dispose?.()
  })

  test.each([
    { name: 'cancelled', dispose: false },
    { name: 'disposed', dispose: true },
  ])(
    'a payment $name as its preparation settles rejects without waiting behind a hung signer',
    async ({ dispose }) => {
      const gate = deferred()
      const signing = vi.fn()
      const { client } = signingClient(
        exactScheme(
          vi.fn(async (x402Version) => {
            signing()
            await gate.promise
            return { x402Version, payload: {} }
          }),
        ),
      )
      const controller = new AbortController()
      const reason = new Error('cancelled')
      const bound: ReturnType<ReturnType<typeof fromX402>['bind']> = fromX402(client, {
        fetch: paywall(),
      }).bind({
        async beforePayment(_, context) {
          if (context.operationId === 'second') {
            if (dispose) bound.dispose?.()
            else controller.abort(reason)
          }
          return undefined
        },
      })
      const first = bound.fetch('https://api.example.com/first', undefined, context('first'))
      first.catch(() => undefined)
      await vi.waitFor(() => expect(signing).toHaveBeenCalledOnce())

      const second = bound.fetch(
        'https://api.example.com/second',
        undefined,
        context('second', controller.signal),
      )
      const outcome = await Promise.race([
        second.then(
          () => 'paid',
          (error: unknown) => error,
        ),
        new Promise((resolve) => setTimeout(resolve, 200, 'waiting')),
      ])

      expect(outcome).toStrictEqual(dispose ? disposed : reason)
      gate.resolve()
      if (dispose) await expect(first).rejects.toStrictEqual(disposed)
      else expect(await (await first).text()).toBe('paid')
      expect(signing).toHaveBeenCalledOnce()
      bound.dispose?.()
    },
  )

  test('the signing lock stops listening for cancellation once it is acquired', async () => {
    const any = AbortSignal.any
    const signals: AbortSignal[] = []
    const spy = vi.spyOn(AbortSignal, 'any').mockImplementation((list) => {
      const signal = any.call(AbortSignal, list)
      vi.spyOn(signal, 'addEventListener')
      vi.spyOn(signal, 'removeEventListener')
      signals.push(signal)
      return signal
    })
    try {
      const { client } = signingClient()
      const bound = fromX402(client, { fetch: paywall() }).bind({ beforePayment: free })

      const response = await bound.fetch('https://api.example.com', undefined, context('lock'))

      expect(await response.text()).toBe('paid')
      expect(signals).toHaveLength(1)
      const [signal] = signals as [AbortSignal]
      const added = vi.mocked(signal.addEventListener).mock.calls
      expect(added).toStrictEqual([['abort', expect.any(Function), { once: true }]])
      expect(signal.removeEventListener).toHaveBeenCalledExactlyOnceWith('abort', added[0]?.[1])
      bound.dispose?.()
    } finally {
      spy.mockRestore()
    }
  })

  class SignerError extends Error {}

  test.each<{ name: string; failure: unknown }>([
    {
      name: 'a non-Error carrying the spend control message',
      failure: {
        constructor: Error,
        message: 'All payment requirements were rejected by spendControls',
      },
    },
    {
      name: 'an Error subclass with the spend control message',
      failure: new SignerError('All payment requirements were rejected by spendControls'),
    },
    {
      name: 'an Error whose message only contains the spend control message',
      failure: new Error('Signer: All payment requirements were filtered out by policies'),
    },
    { name: 'null', failure: null },
  ])('passes through $name thrown by the signer unchanged', async ({ failure }) => {
    const sign = vi.fn<SchemeNetworkClient['createPaymentPayload']>().mockRejectedValue(failure)
    const { client } = signingClient(exactScheme(sign))
    const bound = fromX402(client, { fetch: paywall() }).bind({ beforePayment: free })

    await expect(bound.fetch('https://api.example.com', undefined, context('signer'))).rejects.toBe(
      failure,
    )
    expect(sign).toHaveBeenCalledOnce()
    bound.dispose?.()
  })
})

describe('x402 credential creation outside a bound fetch', () => {
  test('passes through when the client has never been bound', async () => {
    const fake = fakeClient()
    fromX402(fake.client)
    await expect(fake.hook()?.(creation)).resolves.toBeUndefined()
  })

  test('is rejected while bound and passes through without policy after dispose', async () => {
    const { client, sign } = signingClient()
    const beforePayment = vi.fn(free)
    const bound = fromX402(client, { fetch: paywall() }).bind({ beforePayment })
    await bound.fetch('https://api.example.com', undefined, context('bound'))

    await expect(
      client.createPaymentPayload(paymentRequired('https://api.example.com/direct')),
    ).rejects.toStrictEqual(unmanaged)
    expect(sign).toHaveBeenCalledOnce()
    bound.dispose?.()
    await expect(
      client.createPaymentPayload(paymentRequired('https://api.example.com/direct')),
    ).resolves.toMatchObject({ x402Version: 2 })

    expect(beforePayment).toHaveBeenCalledOnce()
    expect(sign).toHaveBeenCalledTimes(2)
  })

  test.each([
    { name: 'its binding is live', dispose: false, outcome: 'paid' },
    { name: 'its binding was disposed', dispose: true, outcome: disposed },
  ])('is rejected while a bound payment is prepared and $name', async ({ dispose, outcome }) => {
    const { client, sign } = signingClient()
    const gate = deferred()
    const beforePayment = vi.fn(async () => {
      await gate.promise
      return undefined
    })
    const bound = fromX402(client, { fetch: paywall() }).bind({ beforePayment })
    const response = bound.fetch('https://api.example.com/bound', undefined, context('bound'))
    await vi.waitFor(() => expect(beforePayment).toHaveBeenCalledOnce())
    if (dispose) bound.dispose?.()

    await expect(
      client.createPaymentPayload(paymentRequired('https://api.example.com/direct')),
    ).rejects.toStrictEqual(unmanaged)
    gate.resolve()

    if (outcome instanceof Error) await expect(response).rejects.toStrictEqual(outcome)
    else expect(await (await response).text()).toBe(outcome)
    expect(beforePayment).toHaveBeenCalledOnce()
    expect(sign).toHaveBeenCalledTimes(dispose ? 0 : 1)
    bound.dispose?.()
  })
})

describe('x402 binding lifecycle', () => {
  test('binds once per client and reuses one client hook across rebinding', async () => {
    const { client } = signingClient()
    const register = vi.spyOn(client, 'onBeforePaymentCreation')
    const adapter = fromX402(client, { fetch: paywall() })
    expect(register).toHaveBeenCalledOnce()
    const bound = adapter.bind({ beforePayment: free })

    expect(() => adapter.bind({ beforePayment: free })).toThrow(alreadyBound)
    expect(() => fromX402(client).bind({ beforePayment: free })).toThrow(alreadyBound)
    bound.dispose?.()

    const beforePayment = vi.fn(free)
    const rebound = fromX402(client, { fetch: paywall() }).bind({ beforePayment })
    await rebound.fetch('https://api.example.com', undefined, context('rebound'))
    expect(beforePayment).toHaveBeenCalledOnce()
    expect(register).toHaveBeenCalledOnce()
    rebound.dispose?.()
  })

  test.each([
    { name: 'disposed', rebind: false },
    { name: 'disposed and the client rebound', rebind: true },
  ])('a $name binding rejects before any upstream call', async ({ rebind }) => {
    const { client, create, sign } = signingClient()
    const transport = paywall()
    const first = vi.fn(free)
    const second = vi.fn(free)
    const bound = fromX402(client, { fetch: transport }).bind({ beforePayment: first })
    bound.dispose?.()
    const rebound = rebind
      ? fromX402(client, { fetch: transport }).bind({ beforePayment: second })
      : undefined

    await expect(
      bound.fetch('https://api.example.com', undefined, context('disposed')),
    ).rejects.toStrictEqual(disposed)

    expect(transport).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
    rebound?.dispose?.()
  })

  test.each([
    { name: 'disposed', rebind: false },
    { name: 'disposed and the client rebound', rebind: true },
  ])('payments in flight when the binding is $name never sign', async ({ rebind }) => {
    const { client, create, sign } = signingClient()
    const transport = paywall()
    const gate = deferred()
    const first = vi.fn(async () => {
      await gate.promise
      return undefined
    })
    const second = vi.fn(free)
    const bound = fromX402(client, { fetch: transport }).bind({ beforePayment: first })
    const preparing = bound.fetch('https://api.example.com/1', undefined, context('preparing'))
    await vi.waitFor(() => expect(first).toHaveBeenCalledOnce())
    const queued = bound.fetch('https://api.example.com/2', undefined, context('queued'))
    await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(2))
    bound.dispose?.()
    const rebound = rebind
      ? fromX402(client, { fetch: transport }).bind({ beforePayment: second })
      : undefined
    gate.resolve()

    await expect(preparing).rejects.toStrictEqual(disposed)
    await expect(queued).rejects.toStrictEqual(disposed)

    expect(first).toHaveBeenCalledTimes(2)
    expect(second).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalledTimes(2)
    expect(sign).not.toHaveBeenCalled()
    expect(paidRetries(transport)).toBe(0)
    rebound?.dispose?.()
  })

  test('a binding disposed during the unpaid request never creates a credential', async () => {
    const { client, create } = signingClient()
    const transport = paywall()
    const bound = fromX402(client, {
      fetch: async (input, init) => {
        bound.dispose?.()
        return transport(input, init)
      },
    }).bind({ beforePayment: free })

    await expect(
      bound.fetch('https://api.example.com', undefined, context('unpaid')),
    ).rejects.toStrictEqual(disposed)
    expect(create).not.toHaveBeenCalled()
  })

  test('a payment whose binding is disposed during signing is not sent', async () => {
    const gate = deferred()
    const signing = vi.fn()
    const { client } = signingClient(
      exactScheme(
        vi.fn(async (x402Version) => {
          signing()
          await gate.promise
          return { x402Version, payload: {} }
        }),
      ),
    )
    const transport = paywall()
    const bound = fromX402(client, { fetch: transport }).bind({ beforePayment: free })
    const response = bound.fetch('https://api.example.com', undefined, context('signing'))
    await vi.waitFor(() => expect(signing).toHaveBeenCalledOnce())
    bound.dispose?.()
    gate.resolve()

    await expect(response).rejects.toStrictEqual(disposed)
    expect(paidRetries(transport)).toBe(0)
  })

  test('a binding replaced while earlier client hooks run never prepares or signs', async () => {
    const { client, sign } = signingClient()
    const gate = deferred()
    const earlier = vi.fn(async () => {
      await gate.promise
    })
    client.onBeforePaymentCreation(earlier)
    const first = vi.fn(free)
    const second = vi.fn(free)
    const bound = fromX402(client, { fetch: paywall() }).bind({ beforePayment: first })
    const response = bound.fetch('https://api.example.com', undefined, context('replaced'))
    await vi.waitFor(() => expect(earlier).toHaveBeenCalledOnce())
    bound.dispose?.()
    const rebound = fromX402(client).bind({ beforePayment: second })
    gate.resolve()

    await expect(response).rejects.toStrictEqual(disposed)
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    rebound.dispose?.()
  })

  test('dispose releases only its own binding', async () => {
    const { client } = signingClient()
    const bound = fromX402(client, { fetch: paywall() }).bind({ beforePayment: free })
    bound.dispose?.()
    const beforePayment = vi.fn(free)
    const rebound = fromX402(client, { fetch: paywall() }).bind({ beforePayment })
    bound.dispose?.()

    expect(() => fromX402(client).bind({ beforePayment: free })).toThrow(alreadyBound)
    expect(
      await (await rebound.fetch('https://api.example.com', undefined, context('b'))).text(),
    ).toBe('paid')
    expect(beforePayment).toHaveBeenCalledOnce()
    rebound.dispose?.()
  })
})

describe('x402 structured preparation failures', () => {
  test('preserves concurrent error identities without invoking recovery or signing', async () => {
    const failures = [new LimitExceededError('blocked'), new FundingRecoveryError('operation-2')]
    const sign = vi.fn<SchemeNetworkClient['createPaymentPayload']>()
    const recover = vi.fn(async () => undefined)
    const { client } = signingClient(exactScheme(sign))
    client.onPaymentCreationFailure(recover)
    const transport = paywall()
    const fetch = x402PaidFetch(client, {
      fetch: transport,
      funders: [
        {
          name: 'failure',
          async prepare(requirement) {
            throw failures[requirement.amount === 1n ? 0 : 1]
          },
        },
      ],
    })

    const results = await Promise.allSettled([
      fetch('https://api.example.com/?amount=1'),
      fetch('https://api.example.com/?amount=2'),
    ])

    expect(results).toEqual([
      { status: 'rejected', reason: failures[0] },
      { status: 'rejected', reason: failures[1] },
    ])
    for (const [index, result] of results.entries())
      expect(result.status === 'rejected' && result.reason).toBe(failures[index])
    expect(failures[1]).toHaveProperty('operationId', 'operation-2')
    expect(transport).toHaveBeenCalledTimes(2)
    expect(sign).not.toHaveBeenCalled()
    expect(recover).not.toHaveBeenCalled()
    fetch.dispose()
  })
})

test('preserves transport failures before credential creation', async () => {
  const failure = new Error('transport unavailable')
  const fetch = x402PaidFetch(fakeClient().client, {
    fetch: async () => {
      throw failure
    },
  })
  await expect(fetch('https://api.example.com')).rejects.toBe(failure)
  fetch.dispose()
})
