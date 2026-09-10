import type { Address } from 'viem'
import { describe, expect, test, vi } from 'vitest'
import { FundingError } from '../errors.js'
import { baseUsdcAccount, tempoOusdAccount } from '../presets.js'
import type { RelayQuoteRequest } from '../relay.js'
import {
  type RelayProtocolOptions,
  type RelayProtocolQuote,
  relayProtocol,
} from './relay-protocol.js'

const account = '0x0000000000000000000000000000000000000001' as Address
const ousd = '0x0000000000000000000000000000000000000002' as Address
const source = tempoOusdAccount({ account, asset: ousd })
const destination = baseUsdcAccount(account)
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
    const executeQuoteAndWait = vi.fn<RelayProtocolOptions['executeQuoteAndWait']>(() => ({
      reference: 'confirmed',
      status: 'confirmed',
    }))
    const provider = relayProtocol({ executeQuoteAndWait, fetch: fetchQuote })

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
      route: 'relay-protocol',
      reference: 'relay-request',
    })
    await expect(provider.execute({ quote: quoted, request })).resolves.toEqual({
      reference: 'confirmed',
      status: 'confirmed',
    })
    expect(executeQuoteAndWait).toHaveBeenCalledWith(providerQuote(), {
      request,
      signal: request.signal,
    })
    expect(Object.isFrozen(executeQuoteAndWait.mock.calls[0]?.[0])).toBe(true)
    expect(Object.isFrozen(executeQuoteAndWait.mock.calls[0]?.[0].details)).toBe(true)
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
        executeQuoteAndWait: () => ({ status: 'confirmed' }),
        fetch: () => Promise.resolve(response(mutate(providerQuote()))),
      })
      await expect(provider.quoteExactOutput(request)).rejects.toThrow(FundingError)
    },
  )

  test('rejects HTTP failures, foreign quotes, and aborted execution', async () => {
    const failed = relayProtocol({
      executeQuoteAndWait: () => ({ status: 'confirmed' }),
      fetch: () => Promise.resolve(response({}, 429)),
    })
    await expect(failed.quoteExactOutput(request)).rejects.toThrow('HTTP 429')

    const provider = relayProtocol({
      executeQuoteAndWait: () => ({ status: 'confirmed' }),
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
    const provider = relayProtocol({ executeQuoteAndWait: () => ({ status: 'confirmed' }) })
    const quoted = await provider.quoteExactOutput(request)
    await expect(provider.execute({ quote: quoted, request })).resolves.toEqual({
      reference: 'relay-request',
      status: 'confirmed',
    })
    vi.unstubAllGlobals()
  })

  test('rejects a callback result without terminal confirmation', async () => {
    const provider = relayProtocol({
      executeQuoteAndWait: (() => ({
        status: 'pending',
      })) as unknown as RelayProtocolOptions['executeQuoteAndWait'],
      fetch: () => Promise.resolve(response(providerQuote())),
    })
    const quoted = await provider.quoteExactOutput(request)

    await expect(provider.execute({ quote: quoted, request })).rejects.toThrow(
      'did not reach terminal success',
    )
    expect(Object.isFrozen(provider)).toBe(true)
  })
})
