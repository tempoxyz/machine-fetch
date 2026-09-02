import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { x402Client } from '@x402/core/client'
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader } from '@x402/core/http'
import type { PaymentRequired, SchemeNetworkClient } from '@x402/core/types'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { machineFetch } from './index.js'
import { fromX402 } from './x402.js'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  )
})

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

describe('official x402 live HTTP integration', () => {
  test('completes a challenge and paid retry through an existing x402 client', async () => {
    let requests = 0
    let paidPayload: unknown
    const { origin } = await listen((request, response) => {
      requests++
      const signature = request.headers['payment-signature']
      if (typeof signature === 'string') {
        paidPayload = decodePaymentSignatureHeader(signature)
        response.writeHead(200).end('paid with official x402')
        return
      }
      const paymentRequired = {
        accepts: [
          {
            amount: '100',
            asset: '0x0000000000000000000000000000000000000001',
            extra: { name: 'OUSD', version: '1' },
            maxTimeoutSeconds: 60,
            network: 'eip155:42431',
            payTo: '0x0000000000000000000000000000000000000002',
            scheme: 'exact',
          },
        ],
        resource: { url: `http://${request.headers.host}${request.url}` },
        x402Version: 2,
      } satisfies PaymentRequired
      response
        .writeHead(402, { 'payment-required': encodePaymentRequiredHeader(paymentRequired) })
        .end()
    })
    const scheme = {
      scheme: 'exact',
      async createPaymentPayload(x402Version) {
        return { x402Version, payload: { proof: 'paid' } }
      },
    } satisfies SchemeNetworkClient
    const client = x402Client.fromConfig({
      schemes: [{ client: scheme, network: 'eip155:42431' }],
      spendControls: false,
    })
    const prepare = vi.fn(() => undefined)
    const fetch = machineFetch({
      payment: fromX402(client),
      policy: { allowedOrigins: [origin], maxAtomicAmount: 100n },
      sources: [{ name: 'tempo-ousd', prepare }],
    })

    const response = await fetch(`${origin}/tempo-ousd`)

    expect(await response.text()).toBe('paid with official x402')
    expect(requests).toBe(2)
    expect(paidPayload).toMatchObject({
      accepted: { extra: { name: 'OUSD' }, network: 'eip155:42431' },
      payload: { proof: 'paid' },
      x402Version: 2,
    })
    expect(prepare).toHaveBeenCalledOnce()
  })
})
