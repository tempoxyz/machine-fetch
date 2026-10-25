import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { x402Client } from '@x402/core/client'
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader } from '@x402/core/http'
import type { PaymentRequired, SchemeNetworkClient } from '@x402/core/types'
import type { Address } from 'viem'
import { zeroAddress } from 'viem'
import { base, tempo } from 'viem/chains'
import { usdc } from 'viem/tokens'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { baseUsdcAccount, tempoOusdAccount } from '../../test/fixtures/accounts.js'
import { fundingState } from '../../test/fixtures/cross-chain.js'
import { x402PaidFetch } from '../../test/fixtures/paid-fetch.js'
import { observe } from '../../test/observe.js'
import { FundingRecoveryError } from '../core/errors.js'
import { crossChainFunder } from '../funders/cross-chain.js'
import type { CrossChainRequest } from '../interfaces/evm.js'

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

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of request)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

describe('official x402 live HTTP integration', () => {
  test('funds a Base USDC challenge from Tempo OUSD before creating a credential', async () => {
    let requests = 0
    let paidPayload: unknown
    let baseUsdccBalance = 0n
    let tempoOusdBalance = 101n
    const steps: string[] = []
    const payer = '0x0000000000000000000000000000000000000004' as Address
    const ousd = tempoOusdAccount(zeroAddress).asset
    const baseUsdcc = usdc.addresses[base.id]
    if (!baseUsdcc) throw new Error('Base USDC is not defined')
    let relayRequest: unknown
    let relayRequests = 0
    const { origin: relayOrigin } = await listen(async (request, response) => {
      relayRequests++
      relayRequest = await readJson(request)
      const { amountOut } = relayRequest as { amountOut: string }
      if (tempoOusdBalance < 101n) {
        response.writeHead(409).end('insufficient Tempo OUSD')
        return
      }
      steps.push('relay')
      tempoOusdBalance -= 101n
      baseUsdccBalance += BigInt(amountOut)
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ amountIn: '101', reference: 'base-fill-1' }))
    })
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
            asset: baseUsdcc,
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
        if (baseUsdccBalance < 100n) throw new Error('Base USDC was not funded')
        return { x402Version, payload: { proof: 'paid' } }
      },
    } satisfies SchemeNetworkClient
    const client = x402Client.fromConfig({
      schemes: [{ client: scheme, network: `eip155:${base.id}` }],
      spendControls: false,
    })
    const fundExactOutput = vi.fn<
      (request: CrossChainRequest) => Promise<{ amountIn: bigint; reference: string }>
    >(async (relay) => {
      const response = await globalThis.fetch(`${relayOrigin}/fund`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...relay,
          amountOut: relay.amountOut.toString(),
          signal: undefined,
        }),
        signal: relay.signal,
      })
      if (!response.ok) throw new Error(`Relay failed with HTTP ${response.status}`)
      const result = (await response.json()) as { amountIn: string; reference: string }
      return { amountIn: BigInt(result.amountIn), reference: result.reference }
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
    const transport = vi.fn(globalThis.fetch)
    const events: [string, string][] = []
    const fetch = x402PaidFetch(client, {
      fetch: transport,
      maxPayment: [{ network: `eip155:${base.id}`, asset: baseUsdcc, amount: 100n }],
      maxSlippageBps: 50,
      funders: [source],
      ...observe((event) => {
        events.push([event.type, event.operationId])
      }),
    })

    const response = await fetch(`${origin}/base-usdc`, { operationId: 'live-attempt' })

    expect(await response.text()).toBe('paid with official x402')
    expect(transport).toHaveBeenCalledTimes(2)
    expect(fetch.raw).toBe(transport)
    expect(requests).toBe(2)
    expect(paidPayload).toMatchObject({
      accepted: { asset: baseUsdcc, extra: { name: 'USDC' }, network: `eip155:${base.id}` },
      payload: { proof: 'paid' },
      x402Version: 2,
    })
    expect(fundExactOutput).toHaveBeenCalledOnce()
    expect(relayRequests).toBe(1)
    expect(relayRequest).toMatchObject({
      operationId: 'live-attempt',
      from: { network: `eip155:${tempo.id}`, asset: ousd, owner: payer },
      to: {
        network: `eip155:${base.id}`,
        asset: baseUsdcc,
        owner: payer,
      },
      amountOut: '100',
      maxSlippageBps: 50,
      deadlineAt: expect.any(Number),
    })
    expect(tempoOusdBalance).toBe(0n)
    expect(steps).toEqual(['balance:0', 'relay', 'balance:100', 'credential'])
    await vi.waitFor(() =>
      expect(events).toEqual([
        ['payment.challenge', 'live-attempt'],
        ['funding.complete', 'live-attempt'],
        ['payment.ready', 'live-attempt'],
      ]),
    )
  })

  test.each([
    {
      name: 'relay rejection',
      fund: async () => {
        throw new Error('relay unavailable')
      },
      fundedBalance: 0n,
    },
    {
      name: 'relay under-delivery',
      fund: async () => ({ amountIn: 101n, reference: 'short-fill' }),
      fundedBalance: 99n,
    },
  ])('$name prevents credential creation and HTTP retry', async ({ fund, fundedBalance }) => {
    let requests = 0
    let credentials = 0
    let balance = 0n
    const payer = '0x0000000000000000000000000000000000000004' as Address
    const baseUsdcc = usdc.addresses[base.id]
    if (!baseUsdcc) throw new Error('Base USDC is not defined')
    const { origin } = await listen((request, response) => {
      requests++
      const paymentRequired = {
        accepts: [
          {
            amount: '100',
            asset: baseUsdcc,
            extra: {},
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
        credentials++
        return { x402Version, payload: { proof: 'must-not-be-created' } }
      },
    } satisfies SchemeNetworkClient
    const client = x402Client.fromConfig({
      schemes: [{ client: scheme, network: `eip155:${base.id}` }],
      spendControls: false,
    })
    const fundExactOutput = vi.fn<
      (request: CrossChainRequest) => Promise<{ amountIn: bigint; reference: string }>
    >(async () => {
      const result = await fund()
      balance = fundedBalance
      return result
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
      balance: async () => balance,
    })
    const fetch = x402PaidFetch(client, {
      maxPayment: [{ network: `eip155:${base.id}`, asset: baseUsdcc, amount: 100n }],
      funders: [source],
      // An under-delivered balance is polled until the deadline before it demands reconciliation.
      deadlineMs: 1_000,
    })

    const result = fetch(`${origin}/base-usdc`, { operationId: 'failed-attempt' })

    await expect(result).rejects.toBeInstanceOf(FundingRecoveryError)
    await expect(result).rejects.toMatchObject({
      operationId: 'failed-attempt',
    })

    expect(fundExactOutput).toHaveBeenCalledOnce()
    expect(credentials).toBe(0)
    expect(requests).toBe(1)
  })
})
