import { Challenge, Credential, Method, z } from 'mppx'
import { Mppx } from 'mppx/client'
import { Types as X402 } from 'mppx/x402'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { PaymentPolicyError } from '../core/errors.js'
import { CrossChainRecoveryError } from '../funders/operation.js'
import { extension, fromMppx, mppxFetch, mppxRequirement } from './mppx.js'

const paymentMethod = Method.toClient(
  Method.from({
    name: 'test',
    intent: 'charge',
    schema: {
      credential: { payload: z.object({ token: z.string() }) },
      request: z.object({
        amount: z.string(),
        currency: z.string(),
        methodDetails: z.optional(
          z.object({ chainId: z.optional(z.union([z.number(), z.string()])) }),
        ),
      }),
    },
  }),
  {
    context: z.object({ source: z.string() }),
    async createCredential({ challenge }) {
      return Credential.serialize({ challenge, payload: { token: 'paid' } })
    },
  },
)

function challenge(overrides: Partial<Challenge.Challenge> = {}) {
  return Challenge.from({
    id: 'challenge-1',
    intent: 'charge',
    method: 'test',
    realm: 'api.example.com',
    request: { amount: '100', currency: 'USD' },
    ...overrides,
  })
}

describe('fromMppx', () => {
  test('keeps concurrent request abort signals separate and stops before signing', async () => {
    const controller = new AbortController()
    const seen: AbortSignal[] = []
    const raw = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      )
      if (headers.has('Authorization')) return new Response('paid')
      return new Response(null, {
        status: 402,
        headers: { 'WWW-Authenticate': Challenge.serialize(challenge()) },
      })
    })
    const fetch = mppxFetch({
      methods: [paymentMethod],
      fetch: raw,
      funders: [
        {
          name: 'test',
          prepare(_requirement, context) {
            if (context.signal) seen.push(context.signal)
            if (context.signal === controller.signal) controller.abort(new Error('stopped'))
            return { context: { source: 'funded' } }
          },
        },
      ],
    })
    const healthy = new Request('https://api.example.com/healthy')
    const results = await Promise.allSettled([
      fetch('https://api.example.com/stopped', { signal: controller.signal }),
      fetch(healthy),
    ])
    expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled'])
    expect(seen).toContain(controller.signal)
    expect(seen).toContain(healthy.signal)
    expect(() => fetch('https://api.example.com', { signal: controller.signal })).toThrow('stopped')
    await expect(
      fetch(new Request('https://api.example.com/reset', { signal: controller.signal }), {
        signal: null,
      }),
    ).resolves.toBeInstanceOf(Response)
  })

  test('passes the CLI cancellation context to preparation', async () => {
    const controller = new AbortController()
    const prepare = vi.fn(() => ({ context: { source: 'funded' } }))
    const plugin = extension({ funders: [{ name: 'test', prepare }] })
    await plugin.preparePayment({ challenge: challenge(), signal: controller.signal })
    expect(prepare).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ signal: controller.signal }),
    )
  })
  test('creates a paid Fetch wrapper directly from Mppx methods', async () => {
    const raw = vi.fn(async () => new Response('ok'))

    const fetch = mppxFetch({
      methods: [paymentMethod],
      fetch: raw,
      policy: { maxPayment: 100n },
    })

    expect(fetch.raw).toBe(raw)
    expect(await (await fetch('https://api.example.com')).text()).toBe('ok')

    expect(
      mppxFetch({
        methods: [paymentMethod],
        fetch: raw,
        funders: [],
        onEvent: () => undefined,
      }).raw,
    ).toBe(raw)
  })

  test('never replaces the global Fetch function', async () => {
    const original = globalThis.fetch
    onTestFinished(() => {
      globalThis.fetch = original
    })
    const raw = vi.fn(async () => new Response('ok'))
    const fetch = mppxFetch({ methods: [paymentMethod], fetch: raw })

    await fetch('https://api.example.com')
    await fetch('https://api.example.com', { signal: new AbortController().signal })

    expect(globalThis.fetch).toBe(original)
  })

  test('reuses the public Mppx methods, transport, and raw fetch', async () => {
    const raw = vi.fn(async () => new Response('ok'))
    const client = Mppx.create({ methods: [paymentMethod], fetch: raw, polyfill: false })

    const bound = fromMppx(client).bind({ beforePayment: () => undefined })

    expect(await (await bound.fetch('https://api.example.com')).text()).toBe('ok')
    expect(bound.raw).toBe(raw)
  })

  test('runs policy before credential creation and forwards source context', async () => {
    const createCredential = vi.fn(paymentMethod.createCredential)
    const method = { ...paymentMethod, createCredential }
    const paymentChallenge = challenge()
    const raw = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (new Headers(init?.headers).has('authorization')) return new Response('paid')
      return new Response(null, {
        status: 402,
        headers: { 'www-authenticate': Challenge.serialize(paymentChallenge) },
      })
    })
    const client = Mppx.create({ methods: [method], fetch: raw, polyfill: false })
    const beforePayment = vi.fn(() => ({ context: { source: 'wallet' } }))

    const response = await fromMppx(client).bind({ beforePayment }).fetch('https://api.example.com')

    expect(await response.text()).toBe('paid')
    expect(beforePayment).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 100n, asset: 'USD', protocol: 'mpp' }),
      {},
    )
    expect(createCredential).toHaveBeenCalledWith(
      expect.objectContaining({ context: { source: 'wallet' } }),
    )
  })

  test.each([
    new PaymentPolicyError('blocked by policy'),
    new CrossChainRecoveryError('operation-1'),
  ])('preserves typed preparation failure %#', async (failure) => {
    const createCredential = vi.fn(paymentMethod.createCredential)
    const paymentChallenge = challenge()
    const raw = vi.fn(
      async () =>
        new Response(null, {
          status: 402,
          headers: { 'www-authenticate': Challenge.serialize(paymentChallenge) },
        }),
    )
    const client = Mppx.create({
      methods: [{ ...paymentMethod, createCredential }],
      fetch: raw,
      polyfill: false,
    })
    const bound = fromMppx(client).bind({
      beforePayment: () => {
        throw failure
      },
    })

    await expect(bound.fetch('https://api.example.com')).rejects.toBe(failure)
    expect(createCredential).not.toHaveBeenCalled()
    expect(raw).toHaveBeenCalledTimes(1)
  })
})

describe('extension', () => {
  const paymentChallenge = challenge({
    id: `${X402.syntheticChallengeIdPrefix}0`,
    method: X402.paymentMethod,
    request: {
      amount: '100000',
      asset: '0x0000000000000000000000000000000000000001',
      maxTimeoutSeconds: 60,
      network: 'eip155:8453',
      payTo: '0x0000000000000000000000000000000000000002',
      scheme: 'exact',
    },
  })

  test('prepares the selected CLI payment through the shared pipeline', async () => {
    const events: string[] = []
    const prepare = vi.fn(() => ({
      funding: {
        status: 'acquired' as const,
        network: 'eip155:8453',
        assetOut: '0x0000000000000000000000000000000000000001',
        amountOut: 100000n,
      },
    }))
    const cliExtension = extension({
      funders: [{ name: 'tempo-base-relay', prepare }],
      policy: { maxPayment: 100000n },
      onEvent(event) {
        events.push(event.type)
      },
    })

    await expect(
      cliExtension.preparePayment({ challenge: paymentChallenge }),
    ).resolves.toBeUndefined()
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 100000n,
        asset: '0x0000000000000000000000000000000000000001',
        network: 'eip155:8453',
        protocol: 'x402',
      }),
      expect.objectContaining({
        policy: expect.objectContaining({ maxPayment: 100000n }),
      }),
    )
    expect(events).toEqual(['payment.challenge', 'funding.complete', 'payment.ready'])
  })

  test.each([
    [undefined, undefined],
    [{ context: { source: 'relay' } }, { credentialContext: { source: 'relay' } }],
  ])('maps preparation context to Mppx credential context', async (preparation, expected) => {
    const cliExtension = extension({
      funders: [{ name: 'source', prepare: () => preparation }],
    })
    await expect(cliExtension.preparePayment({ challenge: paymentChallenge })).resolves.toEqual(
      expected,
    )
  })

  test('preserves existing object credential context', async () => {
    const cliExtension = extension({
      funders: [{ name: 'source', prepare: () => ({ context: { source: 'relay' } }) }],
    })

    await expect(
      cliExtension.preparePayment?.({
        challenge: paymentChallenge,
        credentialContext: { channelId: '0x1234' },
      }),
    ).resolves.toEqual({
      credentialContext: { channelId: '0x1234', source: 'relay' },
    })
  })

  test('preserves existing context when a source explicitly returns no context', async () => {
    const cliExtension = extension({
      funders: [{ name: 'source', prepare: () => ({ context: undefined }) }],
    })

    await expect(
      cliExtension.preparePayment({
        challenge: paymentChallenge,
        credentialContext: 'method',
      }),
    ).resolves.toEqual({ credentialContext: 'method' })
  })

  test('supports explicit credential context composition', async () => {
    const compose = vi.fn((current, prepared) => [current, prepared])
    const cliExtension = extension({
      compose,
      funders: [{ name: 'source', prepare: () => ({ context: 'relay' }) }],
    })

    await expect(
      cliExtension.preparePayment?.({
        challenge: paymentChallenge,
        credentialContext: 'method',
      }),
    ).resolves.toEqual({ credentialContext: ['method', 'relay'] })
    expect(compose).toHaveBeenCalledWith('method', 'relay')
  })

  test.each([
    { name: 'two strings', current: 'method', prepared: 'relay' },
    { name: 'an object and a string', current: { channelId: '0x1234' }, prepared: 'relay' },
    { name: 'a string and an object', current: 'method', prepared: { source: 'relay' } },
    { name: 'an array and an object', current: ['method'], prepared: { source: 'relay' } },
  ])('rejects ambiguous context composition of $name', async ({ current, prepared }) => {
    const cliExtension = extension({
      funders: [{ name: 'source', prepare: () => ({ context: prepared }) }],
    })

    await expect(
      cliExtension.preparePayment({ challenge: paymentChallenge, credentialContext: current }),
    ).rejects.toStrictEqual(
      new TypeError('Cannot combine non-object Mppx credential contexts. Provide compose.'),
    )
  })

  test('rejects policy violations before a source runs', async () => {
    const prepare = vi.fn()
    const cliExtension = extension({
      funders: [{ name: 'source', prepare }],
      policy: { maxPayment: 99999n },
    })

    await expect(cliExtension.preparePayment({ challenge: paymentChallenge })).rejects.toThrow(
      'Payment exceeds maxPayment',
    )
    expect(prepare).not.toHaveBeenCalled()
  })
})

describe('mppxRequirement', () => {
  test.each([
    { name: 'number', chainId: 42431, network: 'eip155:42431' },
    { name: 'bigint', chainId: 42431n, network: 'eip155:42431' },
    { name: 'decimal string', chainId: '42431', network: 'eip155:42431' },
    { name: 'non-numeric string', chainId: 'invalid', network: 'mpp:tempo' },
    { name: 'prefixed decimal string', chainId: 'x42431', network: 'mpp:tempo' },
    { name: 'suffixed decimal string', chainId: '42431x', network: 'mpp:tempo' },
    { name: 'array', chainId: [42431], network: 'mpp:tempo' },
  ])('normalizes a native $name chain identifier', ({ chainId, network }) => {
    expect(
      mppxRequirement(
        challenge({
          method: 'tempo',
          request: {
            amount: '1000',
            currency: '0x0000000000000000000000000000000000000001',
            recipient: '0x0000000000000000000000000000000000000002',
            methodDetails: { chainId, decimals: 6 },
          },
        }),
      ),
    ).toMatchObject({ protocol: 'mpp', network, amount: 1000n, decimals: 6 })
  })

  test('prefers explicit network and top-level metadata', () => {
    expect(
      mppxRequirement(
        challenge({
          request: {
            amount: '25',
            currency: 'usd',
            currencyCode: 'dollar',
            decimals: 2,
            network: 'custom:1',
            methodDetails: { chainId: 1, decimals: 6 },
          },
        }),
      ),
    ).toMatchObject({ network: 'custom:1', currency: 'dollar', decimals: 2 })
  })

  test.each([
    {
      name: 'primary fields',
      request: { amount: '1', currency: 'USD', recipient: '0x1' },
      expected: { asset: 'USD', amount: 1n, recipient: '0x1' },
    },
    {
      name: 'asset, maxAmountRequired, and payTo aliases',
      request: { maxAmountRequired: '2', asset: '0x2', payTo: '0x3' },
      expected: { asset: '0x2', amount: 2n, recipient: '0x3' },
    },
    {
      name: 'primary fields over aliases',
      request: {
        amount: '1',
        maxAmountRequired: '2',
        currency: 'USD',
        asset: '0x2',
        recipient: '0x1',
        payTo: '0x3',
      },
      expected: { asset: 'USD', amount: 1n, recipient: '0x1' },
    },
    {
      name: 'mistyped fields as absent',
      request: {
        amount: '3',
        currency: 'USD',
        network: 8453,
        recipient: 7,
        payTo: '0x3',
        currencyCode: 5,
        decimals: '6',
        methodDetails: { decimals: 2 },
      },
      expected: { asset: 'USD', amount: 3n, recipient: '0x3', decimals: 2 },
    },
    {
      name: 'requests without optional fields',
      request: { amount: '4', currency: 'USD' },
      expected: { asset: 'USD', amount: 4n },
    },
  ])('normalizes native $name', ({ request, expected }) => {
    expect(mppxRequirement(challenge({ request, meta: { plan: 'pro' } }))).toStrictEqual({
      protocol: 'mpp',
      method: 'test',
      intent: 'charge',
      network: 'mpp:test',
      resource: 'api.example.com',
      ...expected,
      metadata: { challengeMeta: { plan: 'pro' }, request },
    })
  })

  test.each([
    {
      name: 'a method network ID and uppercase currency',
      request: { amount: '25', currency: 'usd', methodDetails: { networkId: 'profile_123' } },
      network: 'stripe:profile_123',
      currency: 'USD',
    },
    {
      name: 'an empty method network ID',
      request: { amount: '25', currency: 'usd', methodDetails: { networkId: '' } },
      network: 'mpp:stripe',
      currency: 'USD',
    },
    {
      name: 'an asset without a currency',
      request: { amount: '25', asset: 'usd' },
      network: 'mpp:stripe',
      currency: undefined,
    },
  ])('normalizes non-chain MPP methods with $name', ({ request, network, currency }) => {
    const requirement = mppxRequirement(challenge({ method: 'stripe', request }))
    expect(requirement).toMatchObject({ network, asset: 'usd' })
    expect(requirement.currency).toBe(currency)
  })

  test('uses Mppx x402 constants and schema', () => {
    expect(
      mppxRequirement(
        challenge({
          id: `${X402.syntheticChallengeIdPrefix}0`,
          method: X402.paymentMethod,
          request: {
            amount: '1',
            asset: '0x1',
            maxTimeoutSeconds: 60,
            network: 'eip155:8453',
            payTo: '0x2',
            resource: { url: 'https://api.example.com/data' },
            scheme: 'exact',
          },
        }),
      ),
    ).toMatchObject({
      protocol: 'x402',
      method: 'exact',
      intent: 'charge',
      network: 'eip155:8453',
      resource: 'https://api.example.com/data',
      metadata: { x402Version: 2 },
    })
  })

  test('falls back to the challenge realm for x402 resources', () => {
    expect(
      mppxRequirement(
        challenge({
          id: `${X402.syntheticChallengeIdPrefix}0`,
          request: {
            amount: '1',
            asset: '0x1',
            maxTimeoutSeconds: 60,
            network: 'eip155:8453',
            payTo: '0x2',
            scheme: 'exact',
          },
        }),
      ).resource,
    ).toBe('api.example.com')
  })

  test.each([
    [{}, 'Unsupported Mppx payment challenge'],
    [{ amount: '1' }, 'Unsupported Mppx payment challenge'],
  ])('rejects incomplete native requests', (request, message) => {
    expect(() => mppxRequirement(challenge({ request }))).toThrow(message)
  })

  test('rejects malformed synthetic x402 requests through the Mppx schema', () => {
    expect(() =>
      mppxRequirement(challenge({ id: `${X402.syntheticChallengeIdPrefix}0`, request: {} })),
    ).toThrow()
  })
})
