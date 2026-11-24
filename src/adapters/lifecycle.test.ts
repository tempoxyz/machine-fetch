import { x402Client } from '@x402/core/client'
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http'
import type { PaymentRequired, SchemeNetworkClient } from '@x402/core/types'
import { Challenge, Credential, Method, Receipt, z } from 'mppx'
import { Mppx } from 'mppx/client'
import { describe, expect, test, vi } from 'vitest'
import { mppxPaidFetch, x402PaidFetch } from '../../test/fixtures/paid-fetch.js'
import { createBudget } from '../core/budget.js'
import { LimitExceededError } from '../core/errors.js'
import type {
  PaymentCompleteEvent,
  PaymentFailedEvent,
  PaymentObservers,
} from '../interfaces/payment.js'
import { mppxCreateCredential, mppxExtension } from './mppx.js'

const hash = `0x${'12'.repeat(32)}` as const

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Observers and an authorize hook that record every settlement and event. */
function recorder() {
  const log: string[] = []
  const complete: PaymentCompleteEvent[] = []
  const failed: PaymentFailedEvent[] = []
  const options = {
    authorize: () => ({
      commit: () => log.push('commit'),
      release: () => log.push('release'),
    }),
    onPaymentComplete: (event) => complete.push(event),
    onPaymentFailed: (event) => failed.push(event),
  } satisfies PaymentObservers & Record<string, unknown>
  return { log, complete, failed, options }
}

const testMethod = Method.from({
  name: 'test',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string() }),
  },
})

function mppxMethod(fail?: unknown) {
  return Method.toClient(testMethod, {
    async createCredential({ challenge }) {
      if (fail !== undefined) throw fail
      return Credential.serialize({ challenge, payload: { token: 'paid' } })
    },
  })
}

const challenge = Challenge.from({
  id: 'challenge-1',
  intent: 'charge',
  method: 'test',
  realm: 'api.example.com',
  request: { amount: '100', currency: 'USD' },
})

function mppxChallenge(): Response {
  return new Response(null, {
    status: 402,
    headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
  })
}

/** Challenges unpaid requests and answers a paid one with an MPP receipt. */
function mppxServer() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    )
    if (!headers.has('Authorization')) return mppxChallenge()
    const receipt = Receipt.from({
      method: 'test',
      reference: hash,
      status: 'success',
      timestamp: new Date().toISOString(),
    })
    return new Response('paid', { headers: { 'Payment-Receipt': Receipt.serialize(receipt) } })
  })
}

describe('Mppx payment lifecycle', () => {
  test('completes with the decoded receipt and commits the authorization', async () => {
    const { log, complete, options } = recorder()
    const fetch = mppxPaidFetch({ methods: [mppxMethod()], fetch: mppxServer(), ...options })
    expect(await (await fetch('https://api.example.com', { operationId: 'op' })).text()).toBe(
      'paid',
    )
    await flush()
    expect(log).toEqual(['commit'])
    expect(complete).toMatchObject([
      {
        operationId: 'op',
        amount: 100n,
        credentials: 1,
        status: 200,
        transactionHash: hash,
        receipt: { protocol: 'mpp', reference: hash, transactionHash: hash },
      },
    ])
  })

  test.each([
    { name: 'an error', fail: new Error('signer offline'), message: 'signer offline' },
    { name: 'a non-error', fail: 'offline', message: 'Payment signing failed' },
  ])('releases and reports when signing throws $name', async ({ fail, message }) => {
    const { log, complete, failed, options } = recorder()
    const fetch = mppxPaidFetch({ methods: [mppxMethod(fail)], fetch: mppxServer(), ...options })
    await expect(fetch('https://api.example.com', { operationId: 'op' })).rejects.toBe(fail)
    // Nothing was signed, so the same operation may try again.
    await expect(fetch('https://api.example.com', { operationId: 'op' })).rejects.toBe(fail)
    await flush()
    expect(log).toEqual(['release', 'release'])
    expect(complete).toEqual([])
    expect(failed.map((event) => [event.error.message, event.credentials])).toEqual([
      [message, 0],
      [message, 0],
    ])
  })
})

describe('Mppx extension lifecycle', () => {
  test('commits once preparePayment hands the payment to the host', async () => {
    const { log, options } = recorder()
    await mppxExtension(options).preparePayment({ challenge })
    expect(log).toEqual(['commit'])
  })

  test('releases when the credential context cannot be combined', async () => {
    const { log, failed, options } = recorder()
    const extension = mppxExtension({
      ...options,
      funders: [{ name: 'source', prepare: () => ({ context: 'funded' }) }],
    })
    await expect(
      extension.preparePayment({ challenge, credentialContext: 'host' }),
    ).rejects.toThrow('Cannot combine non-object Mppx credential contexts')
    await flush()
    expect(log).toEqual(['release'])
    expect(failed).toHaveLength(1)
  })

  test.each([
    { name: 'commits after signing', fail: undefined, log: ['commit'] },
    { name: 'releases when signing fails', fail: new Error('signer offline'), log: ['release'] },
  ])('createCredential $name', async ({ fail, log: expected }) => {
    const { log, options } = recorder()
    const mppx = Mppx.create({ methods: [mppxMethod(fail)], fetch: mppxServer(), polyfill: false })
    const run = mppxCreateCredential(mppx, mppxChallenge(), { extension: mppxExtension(options) })
    if (fail) await expect(run).rejects.toBe(fail)
    else await run
    expect(log).toEqual(expected)
  })

  test('createCredential accepts any extension', async () => {
    const mppx = Mppx.create({ methods: [mppxMethod()], fetch: mppxServer(), polyfill: false })
    const preparePayment = vi.fn(async () => undefined)
    const credential = await mppxCreateCredential(mppx, mppxChallenge(), {
      extension: { preparePayment },
    })
    expect(Credential.deserialize(credential).challenge.id).toBe('challenge-1')
    expect(preparePayment).toHaveBeenCalledOnce()
  })
})

/** A Tempo charge whose client sends nothing: only the modes it allows matter here. */
const tempoMethod = Method.from({
  name: 'tempo',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({
      amount: z.string(),
      currency: z.string(),
      methodDetails: z.object({
        chainId: z.number(),
        supportedModes: z.optional(z.array(z.string())),
      }),
    }),
  },
})

const tempoAsset = '0x0000000000000000000000000000000000000001'

function tempoChallenge(supportedModes?: readonly string[], amount = '100'): Response {
  const value = Challenge.from({
    id: 'challenge-1',
    intent: 'charge',
    method: 'tempo',
    realm: 'api.example.com',
    request: {
      amount,
      currency: tempoAsset,
      methodDetails: { chainId: 4217, ...(supportedModes ? { supportedModes } : {}) },
    },
  })
  return new Response(null, {
    status: 402,
    headers: { 'WWW-Authenticate': Challenge.serialize(value) },
  })
}

/** Signing for a Tempo challenge that fails, and a budget the payment reserves. */
function failingTempo(supportedModes?: readonly string[], amount = '100') {
  const fail = new Error('broadcast failed')
  const sign = vi.fn(async () => {
    throw fail
  })
  const method = Method.toClient(tempoMethod, { createCredential: sign })
  const budget = createBudget({
    total: { network: 'eip155:4217', asset: tempoAsset, amount: 1000n },
  })
  const server = vi.fn(async () => tempoChallenge(supportedModes, amount))
  return { budget, fail, method, server, sign }
}

const tempoModes = [
  { name: 'that names no modes', modes: undefined, amount: '100', sent: true },
  { name: 'that allows push', modes: ['pull', 'push'], amount: '100', sent: true },
  { name: 'that allows only pull', modes: ['pull'], amount: '100', sent: false },
  { name: 'proof of zero that allows push', modes: undefined, amount: '0', sent: false },
] as const

describe('Tempo payments whose signing fails', () => {
  test.each(tempoModes)(
    'keeps a Tempo payment $name spent only when mppx may have sent it',
    async ({ amount, modes, sent }) => {
      const { budget, fail, method, server, sign } = failingTempo(modes, amount)
      const failed: PaymentFailedEvent[] = []
      const fetch = mppxPaidFetch({
        methods: [method],
        fetch: server,
        authorize: budget,
        onPaymentFailed: (event) => failed.push(event),
      })
      await expect(fetch('https://api.example.com', { operationId: 'op' })).rejects.toBe(fail)
      await flush()
      expect(failed.map((event) => [event.error, event.credentials])).toEqual([
        [fail, sent ? 1 : 0],
      ])
      if (sent) {
        expect(budget.spent().amount).toBe(100n)
        await expect(fetch('https://api.example.com', { operationId: 'op' })).rejects.toStrictEqual(
          new LimitExceededError(
            'Operation already prepared a payment; set allowRepay to pay again',
            { hint: 'Set `allowRepay` to pay again under this operation ID, or skip the request.' },
          ),
        )
        expect(sign).toHaveBeenCalledOnce()
      } else {
        expect(budget.spent().amount).toBe(0n)
        await expect(fetch('https://api.example.com', { operationId: 'op' })).rejects.toBe(fail)
        expect(sign).toHaveBeenCalledTimes(2)
      }
      expect(budget.reserved().amount).toBe(0n)
    },
  )

  test.each(tempoModes)(
    'createCredential keeps a Tempo payment $name spent only when mppx may have sent it',
    async ({ amount, modes, sent }) => {
      const { budget, fail, method, server, sign } = failingTempo(modes, amount)
      const failed: PaymentFailedEvent[] = []
      const mppx = Mppx.create({ methods: [method], fetch: server, polyfill: false })
      const extension = mppxExtension({
        authorize: budget,
        onPaymentFailed: (event) => failed.push(event),
      })
      const options = { extension, operationId: 'op' }
      await expect(mppxCreateCredential(mppx, tempoChallenge(modes, amount), options)).rejects.toBe(
        fail,
      )
      await flush()
      expect(failed.map((event) => [event.error, event.credentials])).toEqual([
        [fail, sent ? 1 : 0],
      ])
      expect(budget.spent().amount).toBe(sent ? 100n : 0n)
      const retry = mppxCreateCredential(mppx, tempoChallenge(modes, amount), options)
      if (sent) await expect(retry).rejects.toBeInstanceOf(LimitExceededError)
      else await expect(retry).rejects.toBe(fail)
      expect(sign).toHaveBeenCalledTimes(sent ? 1 : 2)
      expect(budget.reserved().amount).toBe(0n)
    },
  )

  test('releases a Tempo push payment cancelled before signing', async () => {
    const { budget, method, server, sign } = failingTempo()
    const controller = new AbortController()
    const reason = new Error('stop')
    const mppx = Mppx.create({ methods: [method], fetch: server, polyfill: false })
    const extension = mppxExtension({
      authorize: budget,
      funders: [{ name: 'source', prepare: () => void controller.abort(reason) }],
    })
    await expect(
      mppxCreateCredential(mppx, tempoChallenge(), { extension, signal: controller.signal }),
    ).rejects.toBe(reason)
    expect(sign).not.toHaveBeenCalled()
    expect(budget.spent().amount).toBe(0n)
    expect(budget.reserved().amount).toBe(0n)
  })
})

const usdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const custom = '0x00000000000000000000000000000000000000cc'

function x402Server(asset = usdc) {
  return vi.fn<typeof fetch>(async (input) => {
    const request = input as Request
    if (request.headers.has('payment-signature'))
      return new Response('paid', {
        headers: {
          'PAYMENT-RESPONSE': encodePaymentResponseHeader({
            success: true,
            transaction: hash,
            network: 'eip155:8453',
          }),
        },
      })
    const required: PaymentRequired = {
      x402Version: 2,
      resource: { url: request.url },
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:8453',
          asset,
          amount: '1000',
          payTo: '0x0000000000000000000000000000000000000002',
          maxTimeoutSeconds: 60,
          extra: {},
        },
      ],
    }
    return new Response(null, {
      status: 402,
      headers: { 'payment-required': encodePaymentRequiredHeader(required) },
    })
  })
}

function x402Signer(sign: SchemeNetworkClient['createPaymentPayload']) {
  return x402Client.fromConfig({
    spendControls: false,
    schemes: [{ network: 'eip155:8453', client: { scheme: 'exact', createPaymentPayload: sign } }],
  })
}

describe('x402 payment lifecycle', () => {
  test('completes with the decoded receipt', async () => {
    const { log, complete, options } = recorder()
    const client = x402Signer(async (x402Version) => ({ x402Version, payload: {} }))
    const fetch = x402PaidFetch(client, { fetch: x402Server(), ...options })
    expect(await (await fetch('https://api.example.com')).text()).toBe('paid')
    await flush()
    expect(log).toEqual(['commit'])
    expect(complete).toMatchObject([
      { amount: 1000n, credentials: 1, transactionHash: hash, receipt: { protocol: 'x402' } },
    ])
    fetch.dispose()
  })

  test.each([
    { name: 'an error', fail: new Error('signer offline'), message: 'signer offline' },
    { name: 'a non-error', fail: 'offline', message: 'Payment signing failed' },
  ])('releases and reports when signing throws $name', async ({ fail, message }) => {
    const { log, failed, options } = recorder()
    const client = x402Signer(async () => {
      throw fail
    })
    const fetch = x402PaidFetch(client, { fetch: x402Server(), ...options })
    await expect(fetch('https://api.example.com')).rejects.toBe(fail)
    await flush()
    expect(log).toEqual(['release'])
    expect(failed.map((event) => event.error.message)).toEqual([message])
    fetch.dispose()
  })

  test.each([
    {
      name: 'spend controls',
      client: () =>
        x402Client.fromConfig({
          schemes: [
            {
              network: 'eip155:8453',
              client: { scheme: 'exact', createPaymentPayload: vi.fn() },
            },
          ],
        }),
    },
    {
      name: 'client policies',
      client: () =>
        x402Client.fromConfig({
          spendControls: false,
          policies: [() => []],
          schemes: [
            {
              network: 'eip155:8453',
              client: { scheme: 'exact', createPaymentPayload: vi.fn() },
            },
          ],
        }),
    },
  ])('reports a rejection by $name as a limit', async ({ client }) => {
    const fetch = x402PaidFetch(client(), { fetch: x402Server(custom) })
    const error = await fetch('https://api.example.com').catch((error: unknown) => error)
    expect(error).toBeInstanceOf(LimitExceededError)
    expect((error as LimitExceededError).shortMessage).toBe(
      'x402 client spend controls rejected the payment',
    )
    expect((error as Error).cause).toBeInstanceOf(Error)
    expect(((error as Error).cause as Error).message).toMatch(/^All payment requirements were/)
    fetch.dispose()
  })
})
