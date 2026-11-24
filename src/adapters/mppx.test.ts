import { Challenge, Credential, Method, z } from 'mppx'
import { Mppx, tempo } from 'mppx/client'
import { Types as X402 } from 'mppx/x402'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { defineToken } from 'viem/tokens'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { mppxPaidFetch } from '../../test/fixtures/paid-fetch.js'
import { observe } from '../../test/observe.js'
import {
  FundingRecoveryError,
  InvalidConfigurationError,
  InvalidPaymentError,
  LimitExceededError,
} from '../core/errors.js'
import { machineFetch } from '../core/machine-fetch.js'
import { availableReceipt } from '../core/receipt.js'
import { neverAborted } from '../core/time.js'
import type { FundContext } from '../interfaces/funder.js'
import type { PaymentContext } from '../interfaces/payment.js'
import { fromMppx, mppxExtension, mppxRequirement } from './mppx.js'

const testMethod = Method.from({
  name: 'test',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string() }),
  },
})

const paymentMethod = Method.toClient(testMethod, {
  context: z.object({ source: z.string() }),
  async createCredential({ challenge }) {
    return Credential.serialize({ challenge, payload: { token: 'paid' } })
  },
})

const funded = { context: { source: 'funded' } }

const invalidAmount = new InvalidPaymentError(
  'Payment amount must be a canonical non-negative integer string',
  {},
)
const nonCanonicalNetwork = new InvalidPaymentError(
  'Payment network must be a canonical eip155:<chainId>',
  {},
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

/** Marks a challenge as translated from x402, as mppx's x402 transport does. */
function translated(value: Challenge.Challenge): Challenge.Challenge {
  return Object.defineProperty(value, Symbol.for('mppx.x402.challenge'), { value: true })
}

function context(operationId: string, signal = neverAborted()): PaymentContext {
  return Object.freeze({ operationId, signal })
}

/** Returns what a synchronous call throws, so its class and code can be compared exactly. */
function thrown(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('Expected a throw')
}

function requestHeaders(input: RequestInfo | URL, init?: RequestInit): Headers {
  return new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
}

/** Challenges unpaid requests for the `amount` query parameter and serves any signed retry. */
function paywall() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (requestHeaders(input, init).has('Authorization')) return new Response('paid')
    const url = new URL(input instanceof Request ? input.url : String(input))
    const amount = url.searchParams.get('amount') ?? '100'
    return new Response(null, {
      status: 402,
      headers: {
        'WWW-Authenticate': Challenge.serialize(
          challenge({ request: { amount, currency: 'USD' } }),
        ),
      },
    })
  })
}

function testClient(raw: typeof globalThis.fetch, method: Method.AnyClient = paymentMethod) {
  return Mppx.create({ methods: [method], fetch: raw, polyfill: false })
}

describe('fromMppx', () => {
  test('passes each concurrent request its own payment context', async () => {
    const seen = new Map<bigint, PaymentContext>()
    const bound = fromMppx(testClient(paywall())).bind({
      async beforePayment(requirement, context) {
        seen.set(requirement.amount, context)
        await Promise.resolve()
        return funded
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
  })

  test('rejects an aborted payment context before any transport call', async () => {
    const raw = paywall()
    const beforePayment = vi.fn(async () => funded)
    const controller = new AbortController()
    const reason = new Error('stopped')
    controller.abort(reason)

    await expect(
      fromMppx(testClient(raw))
        .bind({ beforePayment })
        .fetch('https://api.example.com', undefined, context('aborted', controller.signal)),
    ).rejects.toBe(reason)
    expect(raw).not.toHaveBeenCalled()
    expect(beforePayment).not.toHaveBeenCalled()
  })

  test('funds concurrent Fetch calls under their own attempts and signals', async () => {
    const controller = new AbortController()
    const seen: [bigint, string, AbortSignal][] = []
    const fetch = mppxPaidFetch({
      methods: [paymentMethod],
      fetch: paywall(),
      funders: [
        {
          name: 'test',
          prepare(requirement, context) {
            seen.push([requirement.amount, context.operationId, context.signal])
            if (context.signal === controller.signal) controller.abort(new Error('stopped'))
            return funded
          },
        },
      ],
    })
    const healthy = new Request('https://api.example.com/?amount=2')

    const results = await Promise.allSettled([
      fetch('https://api.example.com/?amount=1', {
        operationId: 'stopped',
        signal: controller.signal,
      }),
      fetch(healthy, { operationId: 'healthy' }),
    ])

    expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled'])
    expect(seen.sort(([left], [right]) => Number(left - right))).toEqual([
      [1n, 'stopped', controller.signal],
      [2n, 'healthy', healthy.signal],
    ])
  })

  test('passes the configured payer to funders', async () => {
    const payer = '0x0000000000000000000000000000000000000003'
    const prepare = vi.fn((..._args: unknown[]) => funded)
    const fetch = mppxPaidFetch({
      methods: [paymentMethod],
      fetch: paywall(),
      funders: [{ name: 'test', prepare }],
      payer,
    })

    await fetch('https://api.example.com/?amount=1')

    expect(prepare.mock.calls[0]?.[1]).toMatchObject({ payer })
  })

  test('creates a paid Fetch wrapper directly from Mppx methods', async () => {
    const raw = vi.fn(async () => new Response('ok'))

    const fetch = mppxPaidFetch({
      methods: [paymentMethod],
      fetch: raw,
      maxPayment: [{ network: 'mpp:test', asset: 'USD', amount: 100n }],
    })

    expect(fetch.raw).toBe(raw)
    expect(await (await fetch('https://api.example.com')).text()).toBe('ok')
    expect(
      mppxPaidFetch({
        methods: [paymentMethod],
        fetch: raw,
        funders: [],
        ...observe(() => undefined),
      }).raw,
    ).toBe(raw)
  })

  test('rejects a payment over maxPayment before credential creation', async () => {
    const createCredential = vi.fn(paymentMethod.createCredential)
    const raw = paywall()
    const fetch = mppxPaidFetch({
      methods: [{ ...paymentMethod, createCredential }],
      fetch: raw,
      maxPayment: [{ network: 'mpp:test', asset: 'USD', amount: 99n }],
    })

    await expect(fetch('https://api.example.com/?amount=100')).rejects.toStrictEqual(
      new LimitExceededError('Payment exceeds maxPayment'),
    )
    expect(createCredential).not.toHaveBeenCalled()
    expect(raw).toHaveBeenCalledOnce()
  })

  test('does not sign when an observer cancels after preparation', async () => {
    const createCredential = vi.fn(paymentMethod.createCredential)
    const raw = paywall()
    const controller = new AbortController()
    const reason = new Error('cancelled by observer')
    const fetch = mppxPaidFetch({
      methods: [{ ...paymentMethod, createCredential }],
      fetch: raw,
      ...observe((event) => {
        if (event.type === 'payment.ready') controller.abort(reason)
      }),
    })

    await expect(
      fetch('https://api.example.com/?amount=100', { signal: controller.signal }),
    ).rejects.toBe(reason)
    expect(createCredential).not.toHaveBeenCalled()
    expect(raw).toHaveBeenCalledOnce()
  })

  test.each<{ name: string; failure: 'signer' | 'cancel' | 'none'; retry: 'paid' | 'rejected' }>([
    { name: 'its signer failed', failure: 'signer', retry: 'paid' },
    { name: 'it was cancelled before signing', failure: 'cancel', retry: 'paid' },
    { name: 'it produced a credential', failure: 'none', retry: 'rejected' },
  ])('retries an operation ID after $name: $retry', async ({ failure, retry }) => {
    const createCredential = vi.fn(paymentMethod.createCredential)
    if (failure === 'signer') createCredential.mockRejectedValueOnce(new Error('signer down'))
    const raw = paywall()
    const controller = new AbortController()
    const fetch = mppxPaidFetch({
      methods: [{ ...paymentMethod, createCredential }],
      fetch: raw,
      ...observe((event) => {
        if (failure === 'cancel' && event.type === 'payment.ready') controller.abort()
      }),
    })
    await fetch('https://api.example.com/?amount=100', {
      operationId: 'retried',
      signal: controller.signal,
    }).catch(() => undefined)

    const again = fetch('https://api.example.com/?amount=100', { operationId: 'retried' })

    if (retry === 'paid') expect(await (await again).text()).toBe('paid')
    else await expect(again).rejects.toBeInstanceOf(LimitExceededError)
  })

  test('never replaces the global Fetch function', async () => {
    const original = globalThis.fetch
    onTestFinished(() => {
      globalThis.fetch = original
    })
    const raw = vi.fn(async () => new Response('ok'))
    const fetch = mppxPaidFetch({ methods: [paymentMethod], fetch: raw })

    await fetch('https://api.example.com')

    expect(globalThis.fetch).toBe(original)
  })

  test('reuses the public Mppx methods, transport, and raw fetch', async () => {
    const raw = vi.fn(async () => new Response('ok'))

    const bound = fromMppx(testClient(raw)).bind({ beforePayment: async () => undefined })

    expect(
      await (await bound.fetch('https://api.example.com', undefined, context('free'))).text(),
    ).toBe('ok')
    expect(bound.raw).toBe(raw)
    expect(raw).toHaveBeenCalledOnce()
  })

  test.each([
    { name: 'the unpolyfilled default', options: {}, header: true },
    {
      name: 'a re-supplied setting',
      options: { acceptPaymentPolicy: 'never' as const },
      header: false,
    },
  ])('applies $name instead of the original create-time setting', async ({ options, header }) => {
    const raw = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('ok'))
    const client = Mppx.create({
      methods: [paymentMethod],
      fetch: raw,
      polyfill: false,
      acceptPaymentPolicy: header ? 'never' : 'always',
    })

    await fromMppx(client, options)
      .bind({ beforePayment: async () => undefined })
      .fetch('https://api.example.com', undefined, context('settings'))

    const [input, init] = raw.mock.calls[0] as [RequestInfo | URL, RequestInit | undefined]
    expect(requestHeaders(input, init).has('Accept-Payment')).toBe(header)
  })

  test('creates a credential when preparation returns nothing', async () => {
    const createCredential = vi.fn(
      async ({ challenge }: { challenge: Challenge.Challenge; context?: unknown }) =>
        Credential.serialize({ challenge, payload: { token: 'paid' } }),
    )
    const method = Method.toClient(testMethod, { createCredential })

    const response = await fromMppx(testClient(paywall(), method))
      .bind({ beforePayment: async () => undefined })
      .fetch('https://api.example.com', undefined, context('plain'))

    expect(await response.text()).toBe('paid')
    expect(createCredential).toHaveBeenCalledOnce()
    expect(createCredential.mock.calls[0]?.[0].context).toBeUndefined()
  })

  test('runs policy before credential creation and forwards source context', async () => {
    const createCredential = vi.fn(paymentMethod.createCredential)
    const beforePayment = vi.fn(async () => ({ context: { source: 'wallet' } }))
    const payment = context('payment')

    const response = await fromMppx(testClient(paywall(), { ...paymentMethod, createCredential }))
      .bind({ beforePayment })
      .fetch('https://api.example.com', undefined, payment)

    expect(await response.text()).toBe('paid')
    expect(beforePayment).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ amount: 100n, asset: 'USD', protocol: 'mpp' }),
      payment,
    )
    expect(beforePayment.mock.calls[0]?.at(1)).toBe(payment)
    expect(createCredential).toHaveBeenCalledWith(
      expect.objectContaining({ context: { source: 'wallet' } }),
    )
  })

  test.each([
    {
      name: 'policy rejection',
      failure: new LimitExceededError('blocked'),
    },
    { name: 'funding recovery', failure: new FundingRecoveryError('operation-1') },
  ])('preserves the identity of a $name', async ({ failure }) => {
    const createCredential = vi.fn(paymentMethod.createCredential)
    const raw = paywall()
    const bound = fromMppx(testClient(raw, { ...paymentMethod, createCredential })).bind({
      beforePayment: async () => {
        throw failure
      },
    })

    await expect(bound.fetch('https://api.example.com', undefined, context('failed'))).rejects.toBe(
      failure,
    )
    expect(createCredential).not.toHaveBeenCalled()
    expect(raw).toHaveBeenCalledOnce()
  })

  test('rejects a malformed challenge before preparation or credential creation', async () => {
    const createCredential = vi.fn(paymentMethod.createCredential)
    const beforePayment = vi.fn(async () => funded)
    const raw = paywall()
    const bound = fromMppx(testClient(raw, { ...paymentMethod, createCredential })).bind({
      beforePayment,
    })

    await expect(
      bound.fetch('https://api.example.com/?amount=0100', undefined, context('malformed')),
    ).rejects.toStrictEqual(invalidAmount)
    expect(beforePayment).not.toHaveBeenCalled()
    expect(createCredential).not.toHaveBeenCalled()
    expect(raw).toHaveBeenCalledOnce()
  })
})

describe('mppxExtension', () => {
  const asset = '0x0000000000000000000000000000000000000001'
  const paymentChallenge = translated(
    challenge({
      id: `${X402.syntheticChallengeIdPrefix}0`,
      method: X402.paymentMethod,
      request: {
        amount: '100000',
        asset,
        maxTimeoutSeconds: 60,
        network: 'eip155:8453',
        payTo: '0x0000000000000000000000000000000000000002',
        scheme: 'exact',
      },
    }),
  )

  test('prepares the selected CLI payment through the shared pipeline', async () => {
    const events: [string, string][] = []
    const receipt = availableReceipt('eip155:8453', asset, 100000n)
    const prepare = vi.fn((_requirement: unknown, _context: FundContext) => ({ funding: receipt }))
    const limit = { network: 'eip155:8453', asset, amount: 100000n }
    const cliExtension = mppxExtension({
      funders: [{ name: 'tempo-base-relay', prepare }],
      maxPayment: [limit],
      ...observe((event) => {
        events.push([event.type, event.operationId])
      }),
    })

    await expect(cliExtension.preparePayment({ challenge: paymentChallenge })).resolves.toEqual({
      funding: receipt,
    })

    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 100000n, asset, network: 'eip155:8453', protocol: 'x402' }),
      expect.objectContaining({ policy: expect.objectContaining({ maxPayment: [limit] }) }),
    )
    await vi.waitFor(() => expect(events).toHaveLength(3))
    const operationId = prepare.mock.calls[0]?.[1].operationId
    expect(events).toEqual([
      ['payment.challenge', operationId],
      ['funding.complete', operationId],
      ['payment.ready', operationId],
    ])
  })

  test.each([
    { name: 'the host signal', signal: new AbortController().signal },
    { name: 'a never-aborted signal', signal: undefined },
  ])('gives each payment a random attempt and $name', async ({ signal }) => {
    const prepare = vi.fn((..._args: unknown[]) => undefined)
    const cliExtension = mppxExtension({ funders: [{ name: 'source', prepare }] })
    const input = { challenge: paymentChallenge, ...(signal ? { signal } : {}) }

    await cliExtension.preparePayment(input)
    await cliExtension.preparePayment(input)

    const contexts = prepare.mock.calls.map((call) => call[1] as PaymentContext)
    expect(contexts).toHaveLength(2)
    for (const context of contexts) {
      expect(context.operationId).toMatch(
        /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/,
      )
      expect(context.signal).toBe(signal ?? neverAborted())
    }
    expect(contexts[0]?.operationId).not.toBe(contexts[1]?.operationId)
  })

  test('uses the host operation ID for funding and events', async () => {
    const events: string[] = []
    const prepare = vi.fn((..._args: unknown[]) => undefined)
    const cliExtension = mppxExtension({
      funders: [{ name: 'source', prepare }],
      ...observe((event) => {
        events.push(event.operationId)
      }),
    })

    await cliExtension.preparePayment({ challenge: paymentChallenge, operationId: 'attempt-1' })
    // The extension prepares one payment per operation ID.
    await expect(
      cliExtension.preparePayment({ challenge: paymentChallenge, operationId: 'attempt-1' }),
    ).rejects.toBeInstanceOf(LimitExceededError)

    expect(prepare.mock.calls.map((call) => (call[1] as PaymentContext).operationId)).toEqual([
      'attempt-1',
    ])
    await vi.waitFor(() => expect(events).toHaveLength(4))
    expect(new Set(events)).toEqual(new Set(['attempt-1']))
  })

  test.each(['', ' '])('rejects the empty operation ID %j before funding', async (operationId) => {
    const prepare = vi.fn()

    await expect(
      mppxExtension({ funders: [{ name: 'source', prepare }] }).preparePayment({
        challenge: paymentChallenge,
        operationId,
      }),
    ).rejects.toStrictEqual(
      new InvalidConfigurationError('Operation ID must be a non-empty string'),
    )
    expect(prepare).not.toHaveBeenCalled()
  })

  test('passes the host payer to funders', async () => {
    const prepare = vi.fn((..._args: unknown[]) => undefined)
    const payer = '0x0000000000000000000000000000000000000003'

    await mppxExtension({ funders: [{ name: 'source', prepare }] }).preparePayment({
      challenge: paymentChallenge,
      operationId: 'attempt-1',
      payer,
    })

    expect(prepare.mock.calls[0]?.[1]).toStrictEqual({
      operationId: 'attempt-1',
      policy: expect.anything(),
      signal: neverAborted(),
      payer,
    })
  })

  test('defaults to the configured payer', async () => {
    const prepare = vi.fn((..._args: unknown[]) => undefined)
    const payer = '0x0000000000000000000000000000000000000003'

    await mppxExtension({ funders: [{ name: 'source', prepare }], payer }).preparePayment({
      challenge: paymentChallenge,
      operationId: 'attempt-1',
    })

    expect(prepare.mock.calls[0]?.[1]).toStrictEqual({
      operationId: 'attempt-1',
      policy: expect.anything(),
      signal: neverAborted(),
      payer,
    })
  })

  test('accepts a host payer matching the configured payer in another case', async () => {
    const prepare = vi.fn((..._args: unknown[]) => undefined)
    const payer = '0x00000000000000000000000000000000000000aB'

    await mppxExtension({
      funders: [{ name: 'source', prepare }],
      payer: payer.toLowerCase(),
    }).preparePayment({ challenge: paymentChallenge, operationId: 'attempt-1', payer })

    expect(prepare.mock.calls[0]?.[1]).toMatchObject({ payer })
  })

  test('rejects a host payer that differs from the configured payer before funding', async () => {
    const prepare = vi.fn()

    await expect(
      mppxExtension({
        funders: [{ name: 'source', prepare }],
        payer: '0x0000000000000000000000000000000000000003',
      }).preparePayment({
        challenge: paymentChallenge,
        payer: '0x0000000000000000000000000000000000000004',
      }),
    ).rejects.toStrictEqual(
      new InvalidConfigurationError('Payment payer differs from the configured payer'),
    )
    expect(prepare).not.toHaveBeenCalled()
  })

  test('rejects an empty configured payer when the extension is created', () => {
    expect(() => mppxExtension({ payer: ' ' })).toThrow(
      new InvalidConfigurationError('Payer must be a non-empty string'),
    )
  })

  test('rejects an empty payer before funding', async () => {
    const prepare = vi.fn()

    await expect(
      mppxExtension({ funders: [{ name: 'source', prepare }] }).preparePayment({
        challenge: paymentChallenge,
        payer: ' ',
      }),
    ).rejects.toStrictEqual(new InvalidConfigurationError('Payer must be a non-empty string'))
    expect(prepare).not.toHaveBeenCalled()
  })

  test('stops before funding when the host signal is aborted', async () => {
    const prepare = vi.fn(() => undefined)
    const controller = new AbortController()
    const reason = new Error('cancelled')
    controller.abort(reason)

    await expect(
      mppxExtension({ funders: [{ name: 'source', prepare }] }).preparePayment({
        challenge: paymentChallenge,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason)
    expect(prepare).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'no preparation', preparation: undefined, expected: undefined },
    {
      name: 'funding without context',
      preparation: { funding: availableReceipt('eip155:8453', asset, 1n) },
      expected: { funding: availableReceipt('eip155:8453', asset, 1n) },
    },
    {
      name: 'funder context',
      preparation: { context: { source: 'relay' } },
      expected: { credentialContext: { source: 'relay' } },
    },
    {
      name: 'funder context and funding',
      preparation: {
        context: { source: 'relay' },
        funding: availableReceipt('eip155:8453', asset, 1n),
      },
      expected: {
        credentialContext: { source: 'relay' },
        funding: availableReceipt('eip155:8453', asset, 1n),
      },
    },
  ])('maps $name to Mppx credential context', async ({ preparation, expected }) => {
    const cliExtension = mppxExtension({
      funders: [{ name: 'source', prepare: () => preparation }],
    })

    const prepared = await cliExtension.preparePayment({ challenge: paymentChallenge })

    expect(prepared).toStrictEqual(expected)
    if (prepared) expect(Object.isFrozen(prepared)).toBe(true)
  })

  test('returns a frozen snapshot of the funding receipt', async () => {
    const funding = { ...availableReceipt('eip155:8453', asset, 1n) }
    const cliExtension = mppxExtension({
      funders: [{ name: 'source', prepare: () => ({ funding }) }],
    })

    const prepared = await cliExtension.preparePayment({ challenge: paymentChallenge })
    funding.amount = 2n

    expect(prepared?.funding).toEqual(availableReceipt('eip155:8453', asset, 1n))
    expect(Object.isFrozen(prepared?.funding)).toBe(true)
  })

  test('merges object credential contexts with funder fields taking precedence', async () => {
    const cliExtension = mppxExtension({
      funders: [{ name: 'source', prepare: () => ({ context: { source: 'relay' } }) }],
    })

    const prepared = await cliExtension.preparePayment({
      challenge: paymentChallenge,
      credentialContext: { channelId: '0x1234', source: 'method' },
    })

    expect(prepared).toEqual({ credentialContext: { channelId: '0x1234', source: 'relay' } })
    expect(Object.isFrozen(prepared)).toBe(true)
    expect(Object.isFrozen(prepared?.credentialContext)).toBe(true)
  })

  test('treats an explicitly undefined context as none, keeping the host context', async () => {
    const cliExtension = mppxExtension({
      funders: [{ name: 'source', prepare: () => ({ context: undefined }) }],
    })

    await expect(
      cliExtension.preparePayment({ challenge: paymentChallenge, credentialContext: 'method' }),
    ).resolves.toBeUndefined()
  })

  test('supports explicit credential context composition', async () => {
    const compose = vi.fn((current: unknown, prepared: unknown) => [current, prepared])
    const cliExtension = mppxExtension({
      compose,
      funders: [{ name: 'source', prepare: () => ({ context: 'relay' }) }],
    })

    await expect(
      cliExtension.preparePayment({ challenge: paymentChallenge, credentialContext: 'method' }),
    ).resolves.toEqual({ credentialContext: ['method', 'relay'] })
    expect(compose).toHaveBeenCalledWith('method', 'relay')
  })

  test.each([
    { name: 'two strings', current: 'method', prepared: 'relay' },
    { name: 'an object and a string', current: { channelId: '0x1234' }, prepared: 'relay' },
    { name: 'a string and an object', current: 'method', prepared: { source: 'relay' } },
    { name: 'an array and an object', current: ['method'], prepared: { source: 'relay' } },
  ])('rejects ambiguous context composition of $name', async ({ current, prepared }) => {
    const cliExtension = mppxExtension({
      funders: [{ name: 'source', prepare: () => ({ context: prepared }) }],
    })

    await expect(
      cliExtension.preparePayment({ challenge: paymentChallenge, credentialContext: current }),
    ).rejects.toStrictEqual(
      new InvalidConfigurationError(
        'Cannot combine non-object Mppx credential contexts. Provide compose.',
        {},
      ),
    )
  })

  test('rejects policy violations before a funder runs', async () => {
    const prepare = vi.fn()
    const cliExtension = mppxExtension({
      funders: [{ name: 'source', prepare }],
      maxPayment: [{ network: 'eip155:8453', asset, amount: 99999n }],
    })

    await expect(
      cliExtension.preparePayment({ challenge: paymentChallenge }),
    ).rejects.toStrictEqual(new LimitExceededError('Payment exceeds maxPayment'))
    expect(prepare).not.toHaveBeenCalled()
  })
})

describe('mppxRequirement', () => {
  function tempo(request: Record<string, unknown>) {
    return challenge({
      method: 'tempo',
      request: {
        amount: '1000',
        currency: '0x0000000000000000000000000000000000000001',
        recipient: '0x0000000000000000000000000000000000000002',
        ...request,
      },
    })
  }

  test.each([
    {
      name: 'method chain ID',
      request: { methodDetails: { chainId: 42431, decimals: 6 } },
      network: 'eip155:42431',
    },
    {
      name: 'agreeing top-level and method chain IDs',
      request: { chainId: 1, methodDetails: { chainId: 1 } },
      network: 'eip155:1',
    },
    {
      name: 'largest safe chain ID',
      request: { methodDetails: { chainId: Number.MAX_SAFE_INTEGER } },
      network: `eip155:${Number.MAX_SAFE_INTEGER}`,
    },
    {
      name: 'agreeing network and chain IDs',
      request: { network: 'eip155:8453', chainId: 8453, methodDetails: { chainId: 8453 } },
      network: 'eip155:8453',
    },
    {
      name: 'chain ID before a method network ID',
      request: { methodDetails: { chainId: 4217, networkId: 'profile' } },
      network: 'eip155:4217',
    },
  ])('derives the Tempo network from the $name', ({ request, network }) => {
    expect(mppxRequirement(tempo(request)).network).toBe(network)
  })

  test.each([
    { name: 'explicit network', request: { network: 'custom:1' }, network: 'custom:1' },
    { name: 'top-level chain ID', request: { chainId: 1 }, network: 'eip155:1' },
    { name: 'absence of any network', request: {}, network: 'mpp:test' },
  ])('derives the network of another method from the $name', ({ request, network }) => {
    const required = mppxRequirement(
      challenge({ request: { amount: '1', currency: 'USD', ...request } }),
    )
    expect(required.network).toBe(network)
  })

  test.each([
    { name: 'no network', method: 'tempo', request: {} },
    { name: 'only a top-level chain ID', method: 'tempo', request: { chainId: 4217 } },
    { name: 'only a network', method: 'tempo', request: { network: 'eip155:4217' } },
    { name: 'method details without a chain ID', method: 'tempo', request: { methodDetails: {} } },
    { name: 'only a top-level chain ID', method: 'evm', request: { chainId: 8453 } },
    { name: 'only a network', method: 'evm', request: { network: 'eip155:8453' } },
  ])('rejects a $method challenge with $name', ({ method, request }) => {
    expect(thrown(() => mppxRequirement({ ...tempo(request), method }))).toStrictEqual(
      new InvalidPaymentError(`Mppx ${method} payment challenge names no methodDetails.chainId`),
    )
  })

  test('reads the evm network from its method chain ID', () => {
    const required = mppxRequirement({
      ...tempo({ methodDetails: { chainId: 8453 } }),
      method: 'evm',
    })
    expect(required).toMatchObject({ protocol: 'mpp', method: 'evm', network: 'eip155:8453' })
  })

  const decoy = {
    asset: '0x00000000000000000000000000000000000000d1',
    extra: { name: 'USDC' },
    maxTimeoutSeconds: 60,
    payTo: '0x00000000000000000000000000000000000000d2',
    scheme: 'exact',
  }
  test.each([
    { name: 'a native Tempo challenge', method: 'tempo' },
    { name: 'a native evm challenge', method: 'evm' },
  ])('reads $name whose ID starts with x402: as a native challenge', ({ method }) => {
    const request = {
      amount: '1000',
      currency: '0x0000000000000000000000000000000000000001',
      recipient: '0x0000000000000000000000000000000000000002',
      methodDetails: { chainId: 4217 },
      ...decoy,
    }
    const native = challenge({ id: `${X402.syntheticChallengeIdPrefix}0`, method, request })
    expect(mppxRequirement(native)).toStrictEqual({
      protocol: 'mpp',
      method,
      intent: 'charge',
      network: 'eip155:4217',
      asset: '0x0000000000000000000000000000000000000001',
      amount: 1000n,
      recipient: '0x0000000000000000000000000000000000000002',
      resource: 'api.example.com',
      metadata: { challengeMeta: undefined, request },
    })
  })

  test('reads only a challenge mppx marked as translated as x402', () => {
    const request = {
      amount: '1',
      network: 'eip155:8453',
      methodDetails: { chainId: 8453 },
      ...decoy,
    }
    const value = () => challenge({ id: 'challenge-1', method: X402.paymentMethod, request })
    expect(mppxRequirement(value())).toMatchObject({ protocol: 'mpp', asset: decoy.asset })
    expect(mppxRequirement(translated(value()))).toMatchObject({
      protocol: 'x402',
      method: 'exact',
      recipient: decoy.payTo,
    })
    const marked = Object.defineProperty(value(), Symbol.for('mppx.x402.challenge'), {
      value: 'true',
    })
    expect(mppxRequirement(marked)).toMatchObject({ protocol: 'mpp' })
  })

  test.each([
    { name: 'zero', chainId: 0 },
    { name: 'negative', chainId: -1 },
    { name: 'fractional', chainId: 1.5 },
    { name: 'unsafe', chainId: Number.MAX_SAFE_INTEGER + 1 },
    { name: 'NaN', chainId: Number.NaN },
    { name: 'infinite', chainId: Number.POSITIVE_INFINITY },
    { name: 'decimal string', chainId: '42431' },
    { name: 'bigint', chainId: 42431n },
    { name: 'array', chainId: [42431] },
    { name: 'null', chainId: null },
  ])('rejects a $name chain ID wherever it appears', ({ chainId }) => {
    const expected = new InvalidPaymentError('Payment chain ID must be a positive safe integer')
    expect(thrown(() => mppxRequirement(tempo({ methodDetails: { chainId } })))).toStrictEqual(
      expected,
    )
    expect(thrown(() => mppxRequirement(tempo({ chainId })))).toStrictEqual(expected)
  })

  test.each([
    {
      name: 'a network and a chain ID',
      request: { network: 'eip155:1', chainId: 8453, methodDetails: { chainId: 8453 } },
    },
    {
      name: 'a network and a method chain ID',
      request: { network: 'custom:1', methodDetails: { chainId: 1 } },
    },
    { name: 'two chain IDs', request: { chainId: 1, methodDetails: { chainId: 8453 } } },
  ])('rejects $name that disagree', ({ request }) => {
    expect(thrown(() => mppxRequirement(tempo(request)))).toStrictEqual(
      new InvalidPaymentError('Mppx payment challenge names conflicting networks'),
    )
  })

  test.each(['eip155:', 'eip155:0', 'eip155:08453', 'eip155:8453x'])(
    'rejects the non-canonical EVM network %s',
    (network) => {
      expect(
        thrown(() =>
          mppxRequirement(challenge({ request: { amount: '1', currency: 'USD', network } })),
        ),
      ).toStrictEqual(nonCanonicalNetwork)
    },
  )

  test.each([
    { name: 'leading-zero', request: { amount: '0100', currency: 'USD' } },
    { name: 'decimal', request: { amount: '1.5', currency: 'USD' } },
    { name: 'negative', request: { amount: '-1', currency: 'USD' } },
    { name: 'empty', request: { amount: '', currency: 'USD' } },
    { name: 'numeric', request: { amount: 100, currency: 'USD' } },
    { name: 'missing', request: { currency: 'USD' } },
    { name: 'numeric alias', request: { maxAmountRequired: 100, asset: '0x2' } },
  ])('rejects a $name amount', ({ request }) => {
    expect(thrown(() => mppxRequirement(challenge({ request })))).toStrictEqual(invalidAmount)
  })

  test.each([
    { name: 'missing', request: { amount: '1' } },
    { name: 'empty', request: { amount: '1', currency: '' } },
    { name: 'mistyped', request: { amount: '1', currency: 1, asset: 2 } },
  ])('rejects a $name asset', ({ request }) => {
    expect(thrown(() => mppxRequirement(challenge({ request })))).toStrictEqual(
      new InvalidPaymentError('Mppx payment challenge has no asset'),
    )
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
      name: 'mistyped optional fields as absent',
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
      name: 'top-level metadata over method details',
      request: {
        amount: '0',
        currency: 'usd',
        currencyCode: 'dollar',
        decimals: 2,
        methodDetails: { decimals: 6 },
      },
      expected: { asset: 'usd', amount: 0n, currency: 'dollar', decimals: 2 },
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

  const machineToken = '0x20C000000000000000000000F37DE3740ADEC032'
  test.each([
    { name: 'a nonzero charge with the machine token on', flagged: true },
    { name: 'a zero-amount proof', request: { amount: '0' }, flagged: false },
    { name: 'the machine token off', details: { machineTokenEnabled: false }, flagged: false },
    { name: 'a non-boolean flag', details: { machineTokenEnabled: 'true' }, flagged: false },
    { name: 'a payment in the machine token', request: { currency: machineToken }, flagged: false },
    { name: 'another intent', challenge: { intent: 'subscription' }, flagged: false },
    { name: 'another method', challenge: { method: 'test' }, flagged: false },
  ])('flags unbounded client funding only for $name', (row) => {
    const request = {
      amount: '1000',
      currency: '0x0000000000000000000000000000000000000001',
      methodDetails: { chainId: 4217, machineTokenEnabled: true, ...row.details },
      ...row.request,
    }
    const required = mppxRequirement(challenge({ method: 'tempo', request, ...row.challenge }))
    if (row.flagged) expect(required.unboundedFunding).toBe(true)
    else expect(required).not.toHaveProperty('unboundedFunding')
  })

  test('returns a frozen requirement', () => {
    const requirement = mppxRequirement(challenge())
    expect(Object.isFrozen(requirement)).toBe(true)
    expect(Object.isFrozen(requirement.metadata)).toBe(true)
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
      name: 'a mistyped method network ID',
      request: { amount: '25', currency: 'usd', methodDetails: { networkId: 1 } },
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

  describe('Mppx x402', () => {
    function x402(request: Record<string, unknown>) {
      return translated(
        challenge({
          id: `${X402.syntheticChallengeIdPrefix}0`,
          method: X402.paymentMethod,
          request: {
            amount: '1',
            asset: '0x1',
            maxTimeoutSeconds: 60,
            network: 'eip155:8453',
            payTo: '0x2',
            scheme: 'exact',
            ...request,
          },
        }),
      )
    }

    test('uses Mppx x402 constants and schema', () => {
      const requirement = mppxRequirement(
        x402({ extra: { name: 'USDC' }, resource: { url: 'https://api.example.com/data' } }),
      )
      expect(requirement).toStrictEqual({
        protocol: 'x402',
        method: 'exact',
        intent: 'charge',
        network: 'eip155:8453',
        asset: '0x1',
        amount: 1n,
        recipient: '0x2',
        resource: 'https://api.example.com/data',
        metadata: { extra: { name: 'USDC' }, x402Version: 2 },
      })
      expect(Object.isFrozen(requirement)).toBe(true)
    })

    test.each([
      { name: 'no resource', request: {} },
      { name: 'a resource without a URL', request: { resource: { description: 'data' } } },
    ])('falls back to the challenge realm with $name', ({ request }) => {
      expect(mppxRequirement(x402(request)).resource).toBe('api.example.com')
    })

    test.each([
      { name: 'an empty request', request: { amount: undefined, scheme: undefined } },
      { name: 'a decimal amount', request: { amount: '1.5' } },
      { name: 'a non-EVM network', request: { network: 'solana:mainnet' } },
    ])('rejects $name through the Mppx schema', ({ request }) => {
      const error = thrown(() => mppxRequirement(x402(request)))
      expect(error).toStrictEqual(
        new InvalidPaymentError('Invalid Mppx x402 payment challenge', {
          cause: X402.PaymentRequirementsSchema.safeParse(x402(request).request).error,
        }),
      )
      expect((error as Error).cause).toBeDefined()
    })

    test.each([
      { name: 'leading-zero amount', request: { amount: '0100' }, error: invalidAmount },
      {
        name: 'leading-zero chain ID',
        request: { network: 'eip155:08453' },
        error: nonCanonicalNetwork,
      },
    ])('rejects a $name that the Mppx schema allows', ({ request, error }) => {
      expect(thrown(() => mppxRequirement(x402(request)))).toStrictEqual(error)
    })
  })
})

describe('Tempo auto-swap', () => {
  const pathUsd = '0x20C0000000000000000000000000000000000000'
  const tempoUsdc = '0x20C000000000000000000000b9537d11c60E8b50'
  const ousd = '0x20c0000000000000000000006a37DA5C996874BE'
  const other = '0x20C00000000000000000000000000000000000A1'
  const account = privateKeyToAccount(generatePrivateKey())

  function tempoChallenge(currency: string = pathUsd, details: Record<string, unknown> = {}) {
    return challenge({
      method: 'tempo',
      request: {
        amount: '100',
        currency,
        recipient: '0x0000000000000000000000000000000000000002',
        methodDetails: { chainId: 4217, ...details },
      },
    })
  }

  /** Answers every unpaid request with a Tempo challenge and serves any signed retry. */
  function tempoPaywall(currency?: string, details?: Record<string, unknown>) {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      requestHeaders(input, init).has('Authorization')
        ? new Response('paid')
        : new Response(null, {
            status: 402,
            headers: {
              'WWW-Authenticate': Challenge.serialize(tempoChallenge(currency, details)),
            },
          }),
    )
  }

  /** The real Mppx Tempo method, stopped at credential creation so nothing is signed. */
  function tempoMethod() {
    const createCredential = vi.fn(async ({ challenge }: { challenge: Challenge.Challenge }) =>
      Credential.serialize({ challenge, payload: { token: 'paid' } }),
    )
    return { method: { ...tempo.charge({ account }), createCredential }, createCredential }
  }

  function contextOf(createCredential: ReturnType<typeof tempoMethod>['createCredential']) {
    return (createCredential.mock.calls[0]?.[0] as { context?: unknown } | undefined)?.context
  }

  const swapUsdc = { autoSwap: { tokenIn: [tempoUsdc, ousd], slippage: 0.5, fallback: false } }

  test('swaps under machine-fetch slippage with no configuration', async () => {
    const { method, createCredential } = tempoMethod()
    const fetch = mppxPaidFetch({
      methods: [method],
      fetch: tempoPaywall(),
      maxPayment: { value: '0.0001', currency: 'USD' },
      maxSlippageBps: 50,
    })

    expect(await (await fetch('https://api.example.com')).text()).toBe('paid')
    expect(contextOf(createCredential)).toEqual(swapUsdc)
  })

  test('trusts configured tokens and tries them first', async () => {
    const { method, createCredential } = tempoMethod()
    const fetch = mppxPaidFetch({
      methods: [method],
      fetch: tempoPaywall(),
      autoSwap: {
        tokens: [defineToken({ addresses: { 4217: other }, currency: 'USD', decimals: 6 })],
      },
    })

    await fetch('https://api.example.com')
    expect(contextOf(createCredential)).toEqual({
      autoSwap: { tokenIn: [other, tempoUsdc, ousd], slippage: 1, fallback: false },
    })
  })

  test.each([
    { name: 'autoSwap is false', autoSwap: false, currency: pathUsd },
    { name: 'the token is unknown', autoSwap: undefined, currency: other },
  ])('keeps Mppx auto-swap off when $name', async ({ autoSwap, currency }) => {
    const { method, createCredential } = tempoMethod()
    const fetch = mppxPaidFetch({ methods: [method], fetch: tempoPaywall(currency), autoSwap })

    await fetch('https://api.example.com')
    expect(contextOf(createCredential)).toEqual({ autoSwap: false })
  })

  test('rejects a currency maxPayment for an unknown token before credential creation', async () => {
    const { method, createCredential } = tempoMethod()
    const fetch = mppxPaidFetch({
      methods: [method],
      fetch: tempoPaywall(other),
      maxPayment: { value: '1', currency: 'USD' },
    })

    await expect(fetch('https://api.example.com')).rejects.toBeInstanceOf(InvalidPaymentError)
    expect(createCredential).not.toHaveBeenCalled()
  })

  test('runs configured funders first and keeps their context', async () => {
    const { method, createCredential } = tempoMethod()
    const fetch = mppxPaidFetch({
      methods: [method],
      fetch: tempoPaywall(),
      funders: [{ name: 'custom', prepare: () => ({ context: { mode: 'push' } }) }],
    })

    await fetch('https://api.example.com')
    expect(contextOf(createCredential)).toEqual({ mode: 'push' })
  })

  test.each([
    { name: 'returns no context', prepared: undefined },
    { name: 'returns an undefined context', prepared: { context: undefined } },
  ])('keeps Mppx auto-swap off when a configured funder $name', async ({ prepared }) => {
    const { method, createCredential } = tempoMethod()
    const fetch = mppxPaidFetch({
      methods: [method],
      fetch: tempoPaywall(),
      funders: [{ name: 'custom', prepare: () => prepared }],
    })

    await fetch('https://api.example.com')
    expect(contextOf(createCredential)).toEqual({ autoSwap: false })
  })

  test('rejects the machine-token route under maxFundingSpend whichever funder matches', async () => {
    const { method, createCredential } = tempoMethod()
    const prepare = vi.fn()
    const maxFundingSpend = [{ network: 'eip155:4217', asset: tempoUsdc, amount: 1n }]
    const enabled = { machineTokenEnabled: true }
    const fetch = mppxPaidFetch({
      methods: [method],
      fetch: tempoPaywall(other, enabled),
      funders: [{ name: 'custom', enforcesFundingSpend: true, prepare }],
      maxFundingSpend,
      autoSwap: false,
    })

    await expect(fetch('https://api.example.com')).rejects.toBeInstanceOf(LimitExceededError)
    await expect(
      mppxExtension({ maxFundingSpend, autoSwap: false }).preparePayment({
        challenge: tempoChallenge(pathUsd, enabled),
      }),
    ).rejects.toBeInstanceOf(LimitExceededError)
    expect(prepare).not.toHaveBeenCalled()
    expect(createCredential).not.toHaveBeenCalled()
  })

  test('caps auto-swap under maxFundingSpend with Mppx maxAmountIn', async () => {
    const { method, createCredential } = tempoMethod()
    const maxFundingSpend = [{ network: 'eip155:4217', asset: tempoUsdc, amount: 1_000n }]
    const fetch = mppxPaidFetch({ methods: [method], fetch: tempoPaywall(), maxFundingSpend })

    expect(await (await fetch('https://api.example.com')).text()).toBe('paid')
    // 100 at the default 100 bps slippage is at most 101 of an input.
    expect(contextOf(createCredential)).toEqual({
      autoSwap: { tokenIn: [tempoUsdc], slippage: 1, fallback: false, maxAmountIn: 101n },
    })
  })

  test('rejects explicit auto-swap without a ceiling for any input when the extension is created', () => {
    const maxFundingSpend = [{ network: 'eip155:4217', asset: other, amount: 1_000n }]
    const error = new InvalidConfigurationError(
      'maxFundingSpend has no ceiling for any Tempo auto-swap input; add one or set autoSwap: false',
    )
    expect(() => mppxExtension({ maxFundingSpend, autoSwap: true })).toThrow(error)
  })

  test('adds auto-swap to an adapted Mppx client', async () => {
    const { method, createCredential } = tempoMethod()
    const client = fromMppx(
      Mppx.create({ methods: [method], fetch: tempoPaywall(), polyfill: false }),
      { autoSwap: { tokens: [] } },
    )

    expect(client.funders).toHaveLength(1)
    expect(Object.isFrozen(client.funders)).toBe(true)
    await machineFetch({ client, maxSlippageBps: 50 })('https://api.example.com')
    expect(contextOf(createCredential)).toEqual(swapUsdc)
  })

  test('rejects invalid autoSwap settings when the wrapper is created', () => {
    const invalid = { tokens: [{ addresses: { 4217: other }, decimals: 6 }] } as never
    const error = new InvalidConfigurationError('autoSwap tokens must declare a currency')
    expect(() => mppxPaidFetch({ methods: [paymentMethod], autoSwap: invalid })).toThrow(error)
    expect(() => fromMppx(testClient(paywall()), { autoSwap: invalid })).toThrow(error)
    expect(() => mppxExtension({ autoSwap: invalid })).toThrow(error)
  })

  describe('in the Mppx CLI extension', () => {
    test('merges auto-swap context into the host context', async () => {
      const prepared = await mppxExtension({ maxSlippageBps: 50 }).preparePayment({
        challenge: tempoChallenge(),
        credentialContext: { mode: 'pull' },
      })

      expect(prepared).toEqual({ credentialContext: { mode: 'pull', ...swapUsdc } })
    })

    test.each([
      { name: 'autoSwap is false', autoSwap: false, currency: pathUsd },
      { name: 'the token is unknown', autoSwap: undefined, currency: other },
    ])('overrides the host auto-swap setting when $name', async ({ autoSwap, currency }) => {
      const prepared = await mppxExtension({ autoSwap }).preparePayment({
        challenge: tempoChallenge(currency),
        credentialContext: { autoSwap: true },
      })

      expect(prepared).toEqual({ credentialContext: { autoSwap: false } })
    })

    test.each([
      { name: 'returns no context', prepared: undefined },
      { name: 'returns an undefined context', prepared: { context: undefined } },
    ])(
      'overrides the host auto-swap setting when a configured funder $name',
      async ({ prepared }) => {
        const result = await mppxExtension({
          funders: [{ name: 'custom', prepare: () => prepared }],
        }).preparePayment({ challenge: tempoChallenge(), credentialContext: { autoSwap: true } })

        expect(result).toEqual({ credentialContext: { autoSwap: false } })
        expect(Object.isFrozen(result?.credentialContext)).toBe(true)
      },
    )

    test('sets the built-in context outside compose, which sees only configured contexts', async () => {
      const compose = vi.fn((current: unknown, prepared: unknown) => ({ current, prepared }))
      const extension = mppxExtension({
        compose,
        maxSlippageBps: 50,
        funders: [
          {
            name: 'custom',
            resolve: (requirement) => (requirement.method === 'test' ? requirement : undefined),
            prepare: () => ({ context: { source: 'custom' } }),
          },
        ],
      })

      await expect(
        extension.preparePayment({
          challenge: tempoChallenge(),
          credentialContext: { mode: 'pull' },
        }),
      ).resolves.toEqual({ credentialContext: { mode: 'pull', ...swapUsdc } })
      expect(compose).not.toHaveBeenCalled()
      await expect(
        extension.preparePayment({ challenge: challenge(), credentialContext: 'method' }),
      ).resolves.toEqual({
        credentialContext: { current: 'method', prepared: { source: 'custom' } },
      })
      expect(compose).toHaveBeenCalledOnce()
    })

    test('passes an explicit null context to compose', async () => {
      const compose = vi.fn((current: unknown, prepared: unknown) => [current, prepared])
      const funders = [{ name: 'custom', prepare: () => ({ context: null }) }]

      await expect(
        mppxExtension({ compose, funders }).preparePayment({
          challenge: tempoChallenge(),
          credentialContext: 'host',
        }),
      ).resolves.toEqual({ credentialContext: ['host', null] })
      await expect(
        mppxExtension({ funders }).preparePayment({ challenge: challenge() }),
      ).resolves.toEqual({ credentialContext: null })
    })

    test('rejects setting auto-swap on a non-object host context', async () => {
      await expect(
        mppxExtension().preparePayment({ challenge: tempoChallenge(), credentialContext: 'pull' }),
      ).rejects.toStrictEqual(
        new InvalidConfigurationError(
          'Cannot set Tempo auto-swap on a non-object Mppx credential context',
        ),
      )
    })

    test('keeps the funding receipt of a configured funder that returns no context', async () => {
      const receipt = availableReceipt('eip155:4217', pathUsd, 100n)
      const prepared = await mppxExtension({
        funders: [{ name: 'custom', prepare: () => ({ funding: receipt }) }],
      }).preparePayment({ challenge: tempoChallenge() })

      expect(prepared).toEqual({ credentialContext: { autoSwap: false }, funding: receipt })
    })
  })
})
