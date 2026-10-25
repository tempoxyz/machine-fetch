import { Challenge, Credential, Method, z } from 'mppx'
import { Mppx } from 'mppx/client'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  InvalidConfigurationError,
  InvalidPaymentError,
  LimitExceededError,
} from '../core/errors.js'
import { machineFetchFrom } from '../core/machine-fetch.js'
import { fromMppx, mppxCreateCredential, mppxExtension, mppxFetch } from './mppx.js'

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
    const fetch = mppxFetch({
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

    await machineFetchFrom(fromMppx(client), { maxPayment: limit(100n) })(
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
    const fetch = machineFetchFrom(
      fromMppx(Mppx.create({ methods: [method], fetch: raw, polyfill: false })),
    )
    Mppx.create({ methods: [method], fetch: raw })

    await expect(fetch('https://api.example.com/')).rejects.toStrictEqual(polyfilled)
    expect(raw).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
  })

  test.each<{ name: string; explicit: boolean }>([
    { name: 'the default transport', explicit: false },
    { name: 'the polyfilled global passed as fetch', explicit: true },
  ])('keeps policy in front of a polyfill installed as $name', async ({ explicit }) => {
    const polyfill = clientMethod()
    const { method, sign } = clientMethod()
    const raw = alwaysPaymentRequired()
    globalThis.fetch = raw
    Mppx.create({ methods: [polyfill.method] })
    expect(globalThis.fetch).not.toBe(raw)
    const fetch = mppxFetch({
      methods: [method],
      maxPayment: limit(1n),
      ...(explicit ? { fetch: globalThis.fetch } : {}),
    })

    await expect(fetch('https://api.example.com/')).rejects.toStrictEqual(
      new LimitExceededError('Payment exceeds maxPayment'),
    )
    // Mppx unwraps its own payment wrappers into the raw transport, so the polyfill never answers.
    expect(raw).toHaveBeenCalledOnce()
    expect(polyfill.sign).not.toHaveBeenCalled()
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

describe('mppxCreateCredential', () => {
  test('signs the selected challenge with the funder context after policy', async () => {
    const { method, sign } = clientMethod()
    const order: string[] = []
    const mppx = Mppx.create({ methods: [method], fetch: alwaysPaymentRequired(), polyfill: false })
    const extension = mppxExtension({
      maxPayment: limit(100n),
      funders: [
        {
          name: 'source',
          prepare: () => {
            order.push('prepare')
            return { context: { source: 'funded' } }
          },
        },
      ],
    })
    sign.mockImplementation(() => {
      order.push('sign')
    })

    const credential = await mppxCreateCredential(mppx, paymentRequired(), {
      extension,
      operationId: 'attempt-1',
      credentialContext: { source: 'host' },
    })

    expect(Credential.deserialize(credential).challenge.id).toBe('challenge-1')
    expect(sign).toHaveBeenCalledWith({ source: 'funded' })
    expect(order).toEqual(['prepare', 'sign'])
  })

  test.each<{ name: string; credentialContext?: unknown; signed: unknown }>([
    {
      name: "the host's context",
      credentialContext: { source: 'host' },
      signed: { source: 'host' },
    },
    { name: 'no context', signed: undefined },
  ])('signs with $name when funders return none', async ({ credentialContext, signed }) => {
    const { method, sign } = clientMethod()
    const mppx = Mppx.create({ methods: [method], fetch: alwaysPaymentRequired(), polyfill: false })

    await mppxCreateCredential(mppx, paymentRequired(), {
      extension: mppxExtension(),
      credentialContext,
    })

    expect(sign).toHaveBeenCalledWith(signed)
  })

  test('never signs a payment policy rejects', async () => {
    const { method, sign } = clientMethod()
    const mppx = Mppx.create({ methods: [method], fetch: alwaysPaymentRequired(), polyfill: false })

    await expect(
      mppxCreateCredential(mppx, paymentRequired(), {
        extension: mppxExtension({ maxPayment: limit(99n) }),
      }),
    ).rejects.toStrictEqual(new LimitExceededError('Payment exceeds maxPayment'))
    expect(sign).not.toHaveBeenCalled()
  })

  test('never signs after the signal aborts during preparation', async () => {
    const { method, sign } = clientMethod()
    const mppx = Mppx.create({ methods: [method], fetch: alwaysPaymentRequired(), polyfill: false })
    const controller = new AbortController()
    const reason = new Error('stop')
    const extension = mppxExtension({
      funders: [
        {
          name: 'source',
          prepare: () => {
            controller.abort(reason)
            return { context: { source: 'funded' } }
          },
        },
      ],
    })

    await expect(
      mppxCreateCredential(mppx, paymentRequired(), { extension, signal: controller.signal }),
    ).rejects.toBe(reason)
    expect(sign).not.toHaveBeenCalled()
  })

  test('rejects a credential for another challenge from an event listener', async () => {
    const { method } = clientMethod()
    const mppx = Mppx.create({ methods: [method], fetch: alwaysPaymentRequired(), polyfill: false })
    mppx.onChallengeReceived(() =>
      Credential.serialize({ challenge: challenge({ id: 'other' }), payload: { token: 'x' } }),
    )

    await expect(
      mppxCreateCredential(mppx, paymentRequired(), { extension: mppxExtension() }),
    ).rejects.toStrictEqual(
      new InvalidConfigurationError('The signed credential answers a different challenge'),
    )
  })

  test('prepares one payment per operation ID', async () => {
    const { method, sign } = clientMethod()
    const mppx = Mppx.create({ methods: [method], fetch: alwaysPaymentRequired(), polyfill: false })
    const extension = mppxExtension()
    const options = { extension, operationId: 'attempt-1' }

    await mppxCreateCredential(mppx, paymentRequired(), options)
    await expect(mppxCreateCredential(mppx, paymentRequired(), options)).rejects.toStrictEqual(
      repaid,
    )
    expect(sign).toHaveBeenCalledOnce()
  })
})
