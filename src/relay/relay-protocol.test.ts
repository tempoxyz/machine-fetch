import type { Address } from 'viem'
import { describe, expect, test, vi } from 'vitest'
import { FundingError } from '../errors.js'
import { baseUsd, tempoOusd } from '../presets.js'
import type { RelayQuoteRequest } from '../relay.js'
import { type RelayProtocolQuote, relayProtocol } from './relay-protocol.js'

const account = '0x0000000000000000000000000000000000000001' as Address
const ousd = '0x0000000000000000000000000000000000000002' as Address
const source = tempoOusd({ account, asset: ousd })
const destination = baseUsd(account)
const request: RelayQuoteRequest = {
  amountOut: 100n,
  deadline: 2_000_000_000,
  destination,
  maxSlippageBps: 50,
  operationId: 'operation',
  signal: new AbortController().signal,
  source,
}

function providerQuote(): RelayProtocolQuote {
  return {
    details: {
      currencyIn: { amount: '105', currency: { address: source.asset, chainId: source.chainId } },
      currencyOut: {
        amount: '100',
        currency: { address: destination.asset, chainId: destination.chainId },
      },
      recipient: destination.account,
      sender: source.account,
    },
    steps: [{ requestId: 'relay-request' }],
  }
}

function response(quote: RelayProtocolQuote, status = 200): Response {
  return new Response(JSON.stringify(quote), {
    headers: { 'content-type': 'application/json' },
    status,
  })
}

describe('relayProtocol', () => {
  test('requests and validates exact output before explicit execution', async () => {
    const fetchQuote = vi.fn<typeof fetch>(() => Promise.resolve(response(providerQuote())))
    const executeQuote = vi.fn(() => ({ reference: 'submitted' }))
    const provider = relayProtocol({ executeQuote, fetch: fetchQuote })

    const quoted = await provider.quoteExactOutput(request)
    expect(fetchQuote).toHaveBeenCalledWith(
      'https://api.relay.link/quote/v2',
      expect.objectContaining({
        body: expect.stringContaining('"tradeType":"EXACT_OUTPUT"'),
        method: 'POST',
        signal: request.signal,
      }),
    )
    expect(JSON.parse(fetchQuote.mock.calls[0]?.[1]?.body as string)).toMatchObject({
      amount: '100',
      destinationChainId: 8453,
      enableTrueExactOutput: true,
      originChainId: 4217,
      slippageTolerance: '50',
    })
    expect(quoted).toMatchObject({
      amountIn: 105n,
      operationId: 'operation',
      provider: 'relay-protocol',
      reference: 'relay-request',
    })
    await expect(provider.execute({ quote: quoted, request })).resolves.toEqual({
      reference: 'submitted',
    })
    expect(executeQuote).toHaveBeenCalledWith(providerQuote(), {
      request,
      signal: request.signal,
    })
  })

  test.each([
    [
      'currency details',
      (value: RelayProtocolQuote) => {
        const { details: _details, ...withoutDetails } = value
        return withoutDetails
      },
    ],
    [
      'source asset',
      (value: RelayProtocolQuote) => ({
        ...value,
        details: {
          ...value.details,
          currencyIn: { amount: '105', currency: { address: destination.asset, chainId: 1 } },
        },
      }),
    ],
    [
      'destination asset',
      (value: RelayProtocolQuote) => ({
        ...value,
        details: {
          ...value.details,
          currencyOut: { amount: '100', currency: { address: source.asset, chainId: 1 } },
        },
      }),
    ],
    [
      'source account',
      (value: RelayProtocolQuote) => ({ ...value, details: { ...value.details, sender: ousd } }),
    ],
    [
      'destination account',
      (value: RelayProtocolQuote) => ({ ...value, details: { ...value.details, recipient: ousd } }),
    ],
    [
      'output amount',
      (value: RelayProtocolQuote) => ({
        ...value,
        details: { ...value.details, currencyOut: { ...value.details?.currencyOut, amount: '99' } },
      }),
    ],
    [
      'input amount',
      (value: RelayProtocolQuote) => ({
        ...value,
        details: { ...value.details, currencyIn: { ...value.details?.currencyIn, amount: 'zero' } },
      }),
    ],
    ['request ID', (value: RelayProtocolQuote) => ({ ...value, steps: [{}] })],
  ] satisfies readonly (readonly [string, (value: RelayProtocolQuote) => RelayProtocolQuote])[])(
    'rejects changed or missing %s',
    async (_name, mutate) => {
      const provider = relayProtocol({
        executeQuote: () => undefined,
        fetch: () => Promise.resolve(response(mutate(providerQuote()))),
      })
      await expect(provider.quoteExactOutput(request)).rejects.toThrow(FundingError)
    },
  )

  test('rejects HTTP failures, foreign quotes, and aborted execution', async () => {
    const failed = relayProtocol({
      executeQuote: () => undefined,
      fetch: () => Promise.resolve(response({}, 429)),
    })
    await expect(failed.quoteExactOutput(request)).rejects.toThrow('HTTP 429')

    const provider = relayProtocol({
      executeQuote: () => undefined,
      fetch: () => Promise.resolve(response(providerQuote())),
    })
    const quoted = await provider.quoteExactOutput(request)
    await expect(provider.execute({ quote: { ...quoted }, request })).rejects.toThrow(
      'only quotes created',
    )
    const controller = new AbortController()
    controller.abort()
    await expect(
      provider.execute({ quote: quoted, request: { ...request, signal: controller.signal } }),
    ).rejects.toThrow('was aborted')
  })

  test('uses global fetch and quote reference defaults', async () => {
    const fetchQuote = vi.fn<typeof fetch>(() => Promise.resolve(response(providerQuote())))
    vi.stubGlobal('fetch', fetchQuote)
    const provider = relayProtocol({ executeQuote: () => undefined })
    const quoted = await provider.quoteExactOutput(request)
    await expect(provider.execute({ quote: quoted, request })).resolves.toEqual({
      reference: 'relay-request',
    })
    vi.unstubAllGlobals()
  })
})
