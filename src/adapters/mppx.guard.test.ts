import { Challenge, Credential, Method, z } from 'mppx'
import { Mppx } from 'mppx/client'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { mppxPaidFetch } from '../../test/fixtures/paid-fetch.js'
import {
  InvalidConfigurationError,
  InvalidPaymentError,
  LimitExceededError,
} from '../core/errors.js'
import { machineFetch } from '../core/machine-fetch.js'
import { fromMppx, mppxExtension } from './mppx.js'

const testMethod = Method.from({
  name: 'test',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string() }),
  },
})

function clientMethod() {
  const sign = vi.fn((_context: unknown) => undefined)
  const method = Method.toClient(testMethod, {
    context: z.object({ source: z.string() }),
    async createCredential({ challenge, context }) {
      sign(context)
      return Credential.serialize({ challenge, payload: { token: 'paid' } })
    },
  })
  return { method, sign }
}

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

function paymentRequired(value = challenge()): Response {
  return new Response(null, {
    status: 402,
    headers: { 'WWW-Authenticate': Challenge.serialize(value) },
  })
}

/** Answers every request, paid or not, with a fresh challenge. */
function alwaysPaymentRequired() {
  let count = 0
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    paymentRequired(challenge({ id: `challenge-${++count}` })),
  )
}

const limit = (amount: bigint) => [{ network: 'mpp:test', asset: 'USD', amount }]
const repaid = new LimitExceededError(
  'Operation already prepared a payment; set allowRepay to pay again',
  { hint: 'Set `allowRepay` to pay again under this operation ID, or skip the request.' },
)

describe('Mppx paid retries', () => {
  test.each<{
    name: string
    options: Readonly<{ maxPaymentRetries?: number; allowRepay?: boolean }>
    signed: number
    error?: Error
  }>([
    { name: 'signs once by default', options: {}, signed: 1 },
    {
      name: 'rejects a second credential when only retries are raised',
      options: { maxPaymentRetries: 3 },
      signed: 1,
      error: repaid,
    },
    {
      name: 'signs again with raised retries and allowRepay',
      options: { maxPaymentRetries: 2, allowRepay: true },
      signed: 2,
    },
  ])('$name', async ({ options, signed, error }) => {
    const { method, sign } = clientMethod()
    const fetch = mppxPaidFetch({
      methods: [method],
      fetch: alwaysPaymentRequired(),
      maxPayment: limit(100n),
      ...options,
    })

    const result = fetch('https://api.example.com/', { operationId: 'attempt-1' })

    if (error) await expect(result).rejects.toStrictEqual(error)
    else await result.catch(() => undefined)
    expect(sign).toHaveBeenCalledTimes(signed)
  })

  test('keeps an adapted client to one credential', async () => {
    const { method, sign } = clientMethod()
    const raw = alwaysPaymentRequired()
    const client = Mppx.create({ methods: [method], fetch: raw, polyfill: false })

    await machineFetch({ client: fromMppx(client), maxPayment: limit(100n) })(
      'https://api.example.com/',
    ).catch(() => undefined)

    expect(sign).toHaveBeenCalledOnce()
    expect(raw).toHaveBeenCalledTimes(2)
  })
})

describe('Mppx intents', () => {
  test.each(['session', 'subscription'])(
    'rejects a %s challenge before signing',
    async (intent) => {
      const { sign } = clientMethod()
      const extension = mppxExtension()

      await expect(
        extension.preparePayment({ challenge: challenge({ intent }) }),
      ).rejects.toStrictEqual(
        new InvalidPaymentError('Only charge payments can be checked against policy', {}),
      )
      expect(sign).not.toHaveBeenCalled()
    },
  )
})

describe('polyfilled Mppx clients', () => {
  const original = globalThis.fetch
  afterEach(() => {
    Mppx.restore()
    globalThis.fetch = original
  })
  const polyfilled = new InvalidConfigurationError(
    'globalThis.fetch is an Mppx payment wrapper that bypasses machine-fetch policy; create the Mppx client with polyfill: false or call Mppx.restore()',
  )

  test('rejects adapting a client while its polyfill replaces globalThis.fetch', () => {
    const { method } = clientMethod()
    const client = Mppx.create({ methods: [method], fetch: alwaysPaymentRequired() })

    expect(() => fromMppx(client)).toThrow(polyfilled)
  })

  test('rejects requests after another client polyfills globalThis.fetch', async () => {
    const { method, sign } = clientMethod()
    const raw = alwaysPaymentRequired()
    const fetch = machineFetch({
      client: fromMppx(Mppx.create({ methods: [method], fetch: raw, polyfill: false })),
    })
    Mppx.create({ methods: [method], fetch: raw })

    await expect(fetch('https://api.example.com/')).rejects.toStrictEqual(polyfilled)
    expect(raw).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
  })

  test('rejects a client whose raw fetch is a payment wrapper', () => {
    const { method } = clientMethod()
    const paying = Mppx.create({
      methods: [method],
      fetch: alwaysPaymentRequired(),
      polyfill: false,
    })

    expect(() =>
      fromMppx({ methods: paying.methods, transport: paying.transport, rawFetch: paying.fetch }),
    ).toThrow(
      new InvalidConfigurationError('The Mppx client raw fetch must not be a payment wrapper'),
    )
  })

  test.each([undefined, () => undefined, Object.assign(() => undefined, { other: true })])(
    'adapts a client when globalThis.fetch is not a payment wrapper %#',
    (fetch) => {
      const { method } = clientMethod()
      globalThis.fetch = fetch as never
      const client = Mppx.create({
        methods: [method],
        fetch: alwaysPaymentRequired(),
        polyfill: false,
      })

      expect(() => fromMppx(client)).not.toThrow()
    },
  )
})
