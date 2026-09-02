import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Challenge, Credential, Method, z } from 'mppx'
import { Mppx } from 'mppx/client'
import { Types as X402, Header as X402Header } from 'mppx/x402'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { machineFetch } from './index.js'
import { fromMppx } from './mppx.js'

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

function clientMethod(name: string) {
  return Method.toClient(Method.from({ name, intent: 'charge', schema: methodSchema }), {
    async createCredential({ challenge }) {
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
    const mppx = Mppx.create({ methods: [clientMethod('test')], polyfill: false })
    const prepare = vi.fn(() => undefined)
    const fetch = machineFetch({
      payment: fromMppx(mppx),
      policy: { allowedOrigins: [origin], maxAtomicAmount: 100n },
      sources: [{ name: 'tempo-ousd', prepare }],
    })

    const response = await fetch(`${origin}/weather`)

    expect(await response.text()).toBe('paid with OUSD')
    expect(requests).toBe(2)
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ asset: 'OUSD', protocol: 'mpp' }),
      expect.anything(),
    )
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
    const mppx = Mppx.create({ methods: [clientMethod('test')], polyfill: false })
    const fetch = machineFetch({
      payment: fromMppx(mppx),
      policy: { maxAtomicAmount: 100n },
    })

    await expect(fetch(`${origin}/weather`)).rejects.toThrow('maxAtomicAmount')
    expect(requests).toBe(1)
  })

  test('speaks x402 through the Mppx HTTP transport', async () => {
    let requests = 0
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
            asset: '0x0000000000000000000000000000000000000001',
            maxTimeoutSeconds: 60,
            network: 'eip155:42431',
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
    const mppx = Mppx.create({ methods: [clientMethod(X402.paymentMethod)], polyfill: false })
    const requirements: string[] = []
    const fetch = machineFetch({
      payment: fromMppx(mppx),
      policy: { allowedProtocols: ['x402'], maxAtomicAmount: 100n },
      onEvent(event) {
        if (event.type === 'payment.challenge')
          requirements.push(`${event.requirement.protocol}:${event.requirement.method}`)
      },
    })

    const response = await fetch(`${origin}/tempo-ousd`)

    expect(await response.text()).toBe('paid over x402')
    expect(requests).toBe(2)
    expect(requirements).toEqual(['x402:exact'])
  })
})
