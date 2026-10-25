import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Challenge, Credential, Method, z } from 'mppx'
import { Types as X402, Header as X402Header } from 'mppx/x402'
import type { Address } from 'viem'
import { zeroAddress } from 'viem'
import { base, tempo } from 'viem/chains'
import { usdc } from 'viem/tokens'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { baseUsdcAccount, tempoOusdAccount } from '../../test/fixtures/accounts.js'
import { fundingState } from '../../test/fixtures/cross-chain.js'
import { mppxPaidFetch } from '../../test/fixtures/paid-fetch.js'
import { observe } from '../../test/observe.js'
import { LimitExceededError } from '../core/errors.js'
import { crossChainFunder } from '../funders/cross-chain.js'
import type { CrossChainRequest } from '../interfaces/evm.js'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  )
})

const methodSchema = {
  credential: { payload: z.object({ token: z.string() }) },
  request: z.object({
    amount: z.string(),
    asset: z.optional(z.string()),
    currency: z.optional(z.string()),
    maxTimeoutSeconds: z.optional(z.number()),
    network: z.optional(z.string()),
    payTo: z.optional(z.string()),
    scheme: z.optional(z.string()),
  }),
}

function clientMethod(name: string, onCreate?: () => void) {
  return Method.toClient(Method.from({ name, intent: 'charge', schema: methodSchema }), {
    async createCredential({ challenge }) {
      onCreate?.()
      return Credential.serialize({ challenge, payload: { token: 'paid' } })
    },
  })
}

async function listen(respond: RequestListener): Promise<{ origin: string; server: Server }> {
  const server = createServer(respond)
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  return { origin: `http://127.0.0.1:${port}`, server }
}

describe('Mppx live HTTP integration', () => {
  test('completes a native MPP challenge and paid retry', async () => {
    let requests = 0
    const paymentChallenge = Challenge.from({
      id: 'live-mpp',
      intent: 'charge',
      method: 'test',
      realm: '127.0.0.1',
      request: { amount: '100', currency: 'OUSD' },
    })
    const { origin } = await listen((request, response) => {
      requests++
      if (request.headers.authorization) {
        response.writeHead(200).end('paid with OUSD')
        return
      }
      response.writeHead(402, { 'www-authenticate': Challenge.serialize(paymentChallenge) }).end()
    })
    const prepare = vi.fn(() => undefined)
    const events: [string, string][] = []
    const fetch = mppxPaidFetch({
      methods: [clientMethod('test')],
      maxPayment: [{ network: 'mpp:test', asset: 'OUSD', amount: 100n }],
      funders: [{ name: 'tempo-ousd', prepare }],
      ...observe((event) => {
        events.push([event.type, event.operationId])
      }),
    })

    const response = await fetch(`${origin}/weather`, { operationId: 'live-attempt' })

    expect(await response.text()).toBe('paid with OUSD')
    expect(requests).toBe(2)
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ asset: 'OUSD', protocol: 'mpp' }),
      expect.objectContaining({ operationId: 'live-attempt' }),
    )
    await vi.waitFor(() =>
      expect(events).toEqual([
        ['payment.challenge', 'live-attempt'],
        ['payment.ready', 'live-attempt'],
      ]),
    )
  })

  test('signs one credential when the server answers every request with 402', async () => {
    let requests = 0
    const credentials: string[] = []
    const { origin } = await listen((request, response) => {
      requests++
      if (request.headers.authorization) credentials.push(request.headers.authorization)
      const paymentChallenge = Challenge.from({
        id: `repeat-${requests}`,
        intent: 'charge',
        method: 'test',
        realm: '127.0.0.1',
        request: { amount: '100', currency: 'OUSD' },
      })
      response.writeHead(402, { 'www-authenticate': Challenge.serialize(paymentChallenge) }).end()
    })
    const signed = vi.fn()
    const fetch = mppxPaidFetch({
      methods: [clientMethod('test', signed)],
      maxPayment: [{ network: 'mpp:test', asset: 'OUSD', amount: 100n }],
    })

    await fetch(`${origin}/weather`, { operationId: 'repeat' }).catch(() => undefined)

    expect(signed).toHaveBeenCalledOnce()
    expect(credentials).toHaveLength(1)
    expect(requests).toBe(2)
  })

  test('rejects native MPP before sending a credential', async () => {
    let requests = 0
    const paymentChallenge = Challenge.from({
      id: 'blocked-mpp',
      intent: 'charge',
      method: 'test',
      realm: '127.0.0.1',
      request: { amount: '101', currency: 'OUSD' },
    })
    const { origin } = await listen((_request, response) => {
      requests++
      response.writeHead(402, { 'www-authenticate': Challenge.serialize(paymentChallenge) }).end()
    })
    const fetch = mppxPaidFetch({
      methods: [clientMethod('test')],
      maxPayment: [{ network: 'mpp:test', asset: 'OUSD', amount: 100n }],
    })

    await expect(fetch(`${origin}/weather`)).rejects.toStrictEqual(
      new LimitExceededError('Payment exceeds maxPayment'),
    )
    expect(requests).toBe(1)
  })

  test('speaks Base x402 through Mppx after relaying Tempo OUSD', async () => {
    let requests = 0
    let baseUsdccBalance = 0n
    let tempoOusdBalance = 101n
    const steps: string[] = []
    const payer = '0x0000000000000000000000000000000000000004' as Address
    const ousd = tempoOusdAccount(zeroAddress).asset
    const baseUsdcc = usdc.addresses[base.id]
    if (!baseUsdcc) throw new Error('Base USDC is not defined')
    const { origin } = await listen((request, response) => {
      requests++
      if (request.headers[X402.paymentSignatureHeader.toLowerCase()]) {
        response.writeHead(200).end('paid over x402')
        return
      }
      const paymentRequired = {
        accepts: [
          {
            amount: '100',
            asset: baseUsdcc,
            maxTimeoutSeconds: 60,
            network: `eip155:${base.id}`,
            payTo: '0x0000000000000000000000000000000000000002',
            scheme: 'exact',
          },
        ],
        resource: { url: `http://${request.headers.host}${request.url}` },
        x402Version: 2,
      } satisfies X402.PaymentRequired
      response
        .writeHead(402, {
          [X402.paymentRequiredHeader]: X402Header.encodePaymentRequired(paymentRequired),
        })
        .end()
    })
    const requirements: string[] = []
    const fundExactOutput = vi.fn<
      (request: CrossChainRequest) => Promise<{ amountIn: bigint; reference: string }>
    >(async (request) => {
      steps.push('relay')
      expect(request).toMatchObject({
        operationId: 'live-attempt',
        from: { network: `eip155:${tempo.id}`, asset: ousd, owner: payer },
        to: {
          network: `eip155:${base.id}`,
          asset: baseUsdcc,
          owner: payer,
        },
        amountOut: 100n,
      })
      if (tempoOusdBalance < 101n) throw new Error('Tempo OUSD balance is insufficient')
      tempoOusdBalance -= 101n
      baseUsdccBalance += request.amountOut
      return { amountIn: 101n, reference: 'base-fill-1' }
    })
    const source = crossChainFunder({
      ...fundingState(),
      from: tempoOusdAccount(payer),
      to: baseUsdcAccount(payer),
      routes: [
        {
          name: 'tempo-base-relay',
          status: () => ({ status: 'completed' }),
          quote: (_request) => ({
            maxAmountIn: 101n,
            amountOut: _request.amountOut,
            minAmountOut: _request.amountOut,
            fees: [],
            expiresAt: _request.deadlineAt,
            amountIn: 101n,

            reference: 'quote-1',
          }),
          submit: async ({ request }) => ({
            reference: (await fundExactOutput(request)).reference,
            status: 'confirmed',
          }),
        },
      ],
      balance: async () => {
        steps.push(`balance:${baseUsdccBalance}`)
        return baseUsdccBalance
      },
    })
    const fetch = mppxPaidFetch({
      methods: [clientMethod(X402.paymentMethod, () => steps.push('credential'))],
      maxPayment: [{ network: `eip155:${base.id}`, asset: baseUsdcc, amount: 100n }],
      funders: [source],
      ...observe((event) => {
        if (event.type === 'payment.challenge')
          requirements.push(`${event.requirement.protocol}:${event.requirement.method}`)
      }),
    })

    const response = await fetch(`${origin}/tempo-ousd`, { operationId: 'live-attempt' })

    expect(await response.text()).toBe('paid over x402')
    expect(requests).toBe(2)
    expect(requirements).toEqual(['x402:exact'])
    expect(fundExactOutput).toHaveBeenCalledOnce()
    expect(tempoOusdBalance).toBe(0n)
    expect(steps).toEqual(['balance:0', 'relay', 'balance:100', 'credential'])
  })
})
