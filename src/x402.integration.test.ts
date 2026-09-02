import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { x402Client } from '@x402/core/client'
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader } from '@x402/core/http'
import type { PaymentRequired, SchemeNetworkClient } from '@x402/core/types'
import type { Address } from 'viem'
import { base, tempo } from 'viem/chains'
import { usdc } from 'viem/tokens'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { type TempoBaseRelay, tempoOusdToBaseUsdc } from '../examples/tempo-base-relay.js'
import { x402Fetch } from './x402.js'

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
  test('funds a Base USDC challenge from Tempo OUSD before creating a credential', async () => {
    let requests = 0
    let paidPayload: unknown
    let baseUsdcBalance = 0n
    let tempoOusdBalance = 101n
    const steps: string[] = []
    const payer = '0x0000000000000000000000000000000000000004' as Address
    const ousd = '0x0000000000000000000000000000000000000003' as Address
    const baseUsdc = usdc.addresses[base.id]
    if (!baseUsdc) throw new Error('Base USDC is not defined')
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
            asset: baseUsdc,
            extra: { name: 'USDC', version: '2' },
            maxTimeoutSeconds: 60,
            network: `eip155:${base.id}`,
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
        steps.push('credential')
        if (baseUsdcBalance < 100n) throw new Error('Base USDC was not funded')
        return { x402Version, payload: { proof: 'paid' } }
      },
    } satisfies SchemeNetworkClient
    const client = x402Client.fromConfig({
      schemes: [{ client: scheme, network: `eip155:${base.id}` }],
      spendControls: false,
    })
    const fundExactOutput = vi.fn<TempoBaseRelay['fundExactOutput']>(async (request) => {
      steps.push('relay')
      expect(request).toMatchObject({
        source: { network: `eip155:${tempo.id}`, asset: ousd, account: payer },
        destination: {
          network: `eip155:${base.id}`,
          asset: baseUsdc,
          account: payer,
        },
        amountOut: 100n,
        maxSlippageBps: 50,
      })
      if (tempoOusdBalance < 101n) throw new Error('Tempo OUSD balance is insufficient')
      tempoOusdBalance -= 101n
      baseUsdcBalance += request.amountOut
      return { amountIn: 101n, reference: 'base-fill-1' }
    })
    const source = tempoOusdToBaseUsdc({
      relay: { name: 'tempo-base-relay', fundExactOutput },
      ousd,
      sourceAccount: payer,
      destinationAccount: payer,
      readBaseUsdcBalance: async () => {
        steps.push(`balance:${baseUsdcBalance}`)
        return baseUsdcBalance
      },
    })
    const fetch = x402Fetch(client, {
      policy: { maxPayment: 100n, maxSlippageBps: 50 },
      sources: [source],
    })

    const response = await fetch(`${origin}/base-usdc`)

    expect(await response.text()).toBe('paid with official x402')
    expect(requests).toBe(2)
    expect(paidPayload).toMatchObject({
      accepted: { asset: baseUsdc, extra: { name: 'USDC' }, network: `eip155:${base.id}` },
      payload: { proof: 'paid' },
      x402Version: 2,
    })
    expect(fundExactOutput).toHaveBeenCalledOnce()
    expect(tempoOusdBalance).toBe(0n)
    expect(steps).toEqual(['balance:0', 'relay', 'balance:100', 'credential'])
  })
})
