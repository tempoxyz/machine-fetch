import { Challenge, Credential, Method, z } from 'mppx'
import { Mppx } from 'mppx/client'
import { Types as X402 } from 'mppx/x402'
import { describe, expect, test, vi } from 'vitest'
import { fromMppx, mppxFetch, normalizeMppxChallenge } from './mppx.js'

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
        sources: [],
        onEvent: () => undefined,
      }).raw,
    ).toBe(raw)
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
    )
    expect(createCredential).toHaveBeenCalledWith(
      expect.objectContaining({ context: { source: 'wallet' } }),
    )
  })

  test('fails closed when policy rejects a challenge', async () => {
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
        throw new Error('blocked by policy')
      },
    })

    await expect(bound.fetch('https://api.example.com')).rejects.toThrow('blocked by policy')
    expect(createCredential).not.toHaveBeenCalled()
    expect(raw).toHaveBeenCalledTimes(1)
  })
})

describe('normalizeMppxChallenge', () => {
  test.each([
    [42431, 'eip155:42431'],
    [42431n, 'eip155:42431'],
    ['42431', 'eip155:42431'],
    ['invalid', 'mpp:tempo'],
  ])('normalizes a native chain identifier %s', (chainId, network) => {
    expect(
      normalizeMppxChallenge(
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
      normalizeMppxChallenge(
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

  test('normalizes non-chain MPP methods', () => {
    expect(
      normalizeMppxChallenge(
        challenge({
          method: 'stripe',
          request: {
            amount: '25',
            currency: 'usd',
            methodDetails: { networkId: 'profile_123' },
          },
        }),
      ),
    ).toMatchObject({ network: 'stripe:profile_123', asset: 'usd', currency: 'USD' })
  })

  test('uses Mppx x402 constants and schema', () => {
    expect(
      normalizeMppxChallenge(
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
    })
  })

  test('falls back to the challenge realm for x402 resources', () => {
    expect(
      normalizeMppxChallenge(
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
    expect(() => normalizeMppxChallenge(challenge({ request }))).toThrow(message)
  })

  test('rejects malformed synthetic x402 requests through the Mppx schema', () => {
    expect(() =>
      normalizeMppxChallenge(challenge({ id: `${X402.syntheticChallengeIdPrefix}0`, request: {} })),
    ).toThrow()
  })
})
