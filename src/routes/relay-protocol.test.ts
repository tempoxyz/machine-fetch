import type { Address } from 'viem'
import { describe, expect, test, vi } from 'vitest'
import { FundingError } from '../core/errors.js'
import type { CrossChainRequest } from '../interfaces/evm.js'

import { baseUsdc, tempoOusd } from '../presets.js'
import { type RelayApiQuote, type RelayProtocolOptions, relayProtocol } from './relay-protocol.js'

const account = '0x0000000000000000000000000000000000000001' as Address
const ousd = '0x0000000000000000000000000000000000000002' as Address
const recipient = '0x0000000000000000000000000000000000000003' as Address
const source = { ...tempoOusd(account), asset: ousd }
const destination = baseUsdc(recipient)
const sourceCurrency = { address: source.asset, chainId: source.chainId }
const destinationCurrency = { address: destination.asset, chainId: destination.chainId }
const request: CrossChainRequest = {
  amountOut: 100n,
  deadline: 2_000_000_000,
  from: source,
  maxSlippageBps: 50,
  id: 'operation',
  signal: new AbortController().signal,
  to: destination,
}

function providerQuote(): RelayApiQuote {
  return {
    details: {
      currencyIn: { amount: '105', currency: sourceCurrency },
      currencyOut: { amount: '100', currency: destinationCurrency },
      recipient: destination.account,
      sender: source.account,
    },
    steps: [{ requestId: 'relay-request' }],
  }
}

/** A valid provider quote with selected fields replaced; `undefined` drops a field. */
function quoteWith(details: Record<string, unknown>, rest: Record<string, unknown> = {}): unknown {
  const value = providerQuote()
  return { ...value, ...rest, details: { ...value.details, ...details } }
}

function response(quote: unknown, status = 200): Response {
  return new Response(JSON.stringify(quote), {
    headers: { 'content-type': 'application/json' },
    status,
  })
}

function requestBody() {
  return {
    amount: '100',
    destinationChainId: 8453,
    destinationCurrency: destination.asset,
    enableTrueExactOutput: true,
    includeProtocolData: true,
    originChainId: 4217,
    originCurrency: ousd,
    recipient,
    refundTo: account,
    slippageTolerance: '50',
    tradeType: 'EXACT_OUTPUT',
    user: account,
  }
}

const defaults: RelayProtocolOptions = {
  guarantees: () => ({ maxAmountIn: 105n, fees: [], expiresAt: request.deadline }),
  submit: () => ({ reference: 'transfer' }),
  status: () => ({ status: 'completed' }),
}

const missingCurrency = 'Relay Protocol quote is missing currency details'
const changedSourceAsset = 'Relay Protocol quote changed the source asset'
const changedDestinationAsset = 'Relay Protocol quote changed the destination asset'
const changedSourceAccount = 'Relay Protocol quote changed the source account'
const changedDestinationAccount = 'Relay Protocol quote changed the destination account'
const changedOutput = 'Relay Protocol quote changed the exact output amount'
const invalidInput = 'Relay Protocol quote has an invalid input amount'
const missingRequestId = 'Relay Protocol quote has no request ID'

describe('relayProtocol', () => {
  test.each([
    { name: 'default', options: {}, expected: 'relay-protocol' },
    { name: 'custom', options: { name: 'relay-eu' }, expected: 'relay-eu' },
  ])('exposes a frozen bounded route with the $name name', ({ options, expected }) => {
    const route = relayProtocol({ ...defaults, ...options })
    expect(route.name).toBe(expected)
    expect(route.executionMode).toBe('bounded')
    expect(Object.isFrozen(route)).toBe(true)
  })

  test.each([
    {
      name: 'default endpoint',
      options: {},
      url: 'https://api.relay.link/quote/v2',
      body: requestBody(),
    },
    {
      name: 'custom endpoint',
      options: { url: 'https://relay.example' },
      url: 'https://relay.example/quote/v2',
      body: requestBody(),
    },
    {
      name: 'custom endpoint with a trailing slash',
      options: { url: 'https://relay.example/' },
      url: 'https://relay.example/quote/v2',
      body: requestBody(),
    },
    {
      name: 'deposit address disabled',
      options: { useDepositAddress: false },
      url: 'https://api.relay.link/quote/v2',
      body: requestBody(),
    },
    {
      name: 'deposit address enabled',
      options: { useDepositAddress: true },
      url: 'https://api.relay.link/quote/v2',
      body: { ...requestBody(), strict: true, useDepositAddress: true },
    },
  ])('requests an exact-output quote: $name', async ({ options, url, body }) => {
    const fetchQuote = vi.fn<typeof fetch>(() => Promise.resolve(response(providerQuote())))
    await relayProtocol({ ...defaults, ...options, fetch: fetchQuote }).quote(request)
    expect(fetchQuote).toHaveBeenCalledOnce()
    const [calledUrl, init] = fetchQuote.mock.calls[0] ?? []
    expect(calledUrl).toBe(url)
    expect({ ...init, body: JSON.parse(init?.body as string) }).toEqual({
      body,
      headers: { 'content-type': 'application/json' },
      method: 'POST',
      signal: request.signal,
    })
  })

  test('provides persistent Relay quotes and delegates recoverable submission and status', async () => {
    const guarantees = vi.fn<RelayProtocolOptions['guarantees']>(() => ({
      maxAmountIn: 106n,
      expiresAt: request.deadline,
      fees: [],
    }))
    const submit = vi.fn(() => ({ reference: 'transfer' }))
    const status = vi.fn(() => ({ status: 'completed' as const }))
    const route = relayProtocol({
      ...defaults,
      fetch: () => Promise.resolve(response(providerQuote())),
      guarantees,
      submit,
      status,
    })
    const quoted = await route.quote(request)
    expect(quoted).toEqual({
      amountIn: 105n,
      amountOut: 100n,
      data: providerQuote(),
      expiresAt: request.deadline,
      fees: [],
      maxAmountIn: 106n,
      minAmountOut: 100n,
      reference: 'relay-request',
    })
    expect(Object.isFrozen(quoted)).toBe(true)
    expect(guarantees).toHaveBeenCalledExactlyOnceWith(providerQuote(), request)
    await expect(route.submit({ quote: structuredClone(quoted), request })).resolves.toEqual({
      reference: 'transfer',
    })
    const { signal, ...savedRequest } = request
    const operation = {
      id: request.id,
      route: route.name,
      requirementKey: 'key',
      request: savedRequest,
      quote: quoted,
    }
    expect(await route.status(operation, { signal })).toEqual({ status: 'completed' })
    expect(status).toHaveBeenCalledWith(operation, { signal })
  })

  test('requests and validates exact output before explicit execution', async () => {
    const submit = vi.fn<RelayProtocolOptions['submit']>(() => ({
      reference: 'confirmed',
      status: 'confirmed',
    }))
    const provider = relayProtocol({
      ...defaults,
      submit,
      fetch: () => Promise.resolve(response(providerQuote())),
    })

    const quoted = await provider.quote(request)
    await expect(provider.submit({ quote: quoted, request })).resolves.toEqual({
      reference: 'confirmed',
      status: 'confirmed',
    })
    expect(submit).toHaveBeenCalledExactlyOnceWith(providerQuote(), request)
    expect(Object.isFrozen(submit.mock.calls[0]?.[0])).toBe(true)
    expect(Object.isFrozen(submit.mock.calls[0]?.[0].details)).toBe(true)
  })

  test.each([
    {
      name: 'case-insensitive destination asset',
      quote: quoteWith({
        currencyOut: {
          amount: '100',
          currency: { ...destinationCurrency, address: destination.asset.toLowerCase() },
        },
      }),
      amountIn: 105n,
      reference: 'relay-request',
    },
    {
      name: 'minimum input amount',
      quote: quoteWith({ currencyIn: { amount: '1', currency: sourceCurrency } }),
      amountIn: 1n,
      reference: 'relay-request',
    },
    {
      name: 'first step with a request ID',
      quote: quoteWith(
        {},
        { steps: [{ id: 'approve' }, { requestId: 'deposit' }, { requestId: 'later' }] },
      ),
      amountIn: 105n,
      reference: 'deposit',
    },
  ])('accepts a valid quote: $name', async ({ quote, amountIn, reference }) => {
    const provider = relayProtocol({
      ...defaults,
      fetch: () => Promise.resolve(response(quote)),
    })
    await expect(provider.quote(request)).resolves.toMatchObject({ amountIn, reference })
  })

  test.each([
    { name: 'details', quote: { steps: providerQuote().steps }, message: missingCurrency },
    {
      name: 'null details',
      quote: { ...providerQuote(), details: null },
      message: missingCurrency,
    },
    {
      name: 'source currency',
      quote: quoteWith({ currencyIn: { amount: '105' } }),
      message: missingCurrency,
    },
    {
      name: 'destination amount details',
      quote: quoteWith({ currencyOut: undefined }),
      message: missingCurrency,
    },
    {
      name: 'destination currency',
      quote: quoteWith({ currencyOut: { amount: '100' } }),
      message: missingCurrency,
    },
    {
      name: 'source chain',
      quote: quoteWith({
        currencyIn: { amount: '105', currency: { ...sourceCurrency, chainId: 1 } },
      }),
      message: changedSourceAsset,
    },
    {
      name: 'source asset address',
      quote: quoteWith({
        currencyIn: { amount: '105', currency: { ...sourceCurrency, address: destination.asset } },
      }),
      message: changedSourceAsset,
    },
    {
      name: 'source asset without an address',
      quote: quoteWith({
        currencyIn: { amount: '105', currency: { chainId: source.chainId } },
      }),
      message: changedSourceAsset,
    },
    {
      name: 'destination chain',
      quote: quoteWith({
        currencyOut: { amount: '100', currency: { ...destinationCurrency, chainId: 1 } },
      }),
      message: changedDestinationAsset,
    },
    {
      name: 'destination asset address',
      quote: quoteWith({
        currencyOut: { amount: '100', currency: { ...destinationCurrency, address: ousd } },
      }),
      message: changedDestinationAsset,
    },
    {
      name: 'destination asset without an address',
      quote: quoteWith({
        currencyOut: { amount: '100', currency: { chainId: destination.chainId } },
      }),
      message: changedDestinationAsset,
    },
    { name: 'source account', quote: quoteWith({ sender: ousd }), message: changedSourceAccount },
    {
      name: 'missing source account',
      quote: quoteWith({ sender: undefined }),
      message: changedSourceAccount,
    },
    {
      name: 'destination account',
      quote: quoteWith({ recipient: ousd }),
      message: changedDestinationAccount,
    },
    {
      name: 'missing destination account',
      quote: quoteWith({ recipient: undefined }),
      message: changedDestinationAccount,
    },
    ...['99', '101', '0100', undefined].map((amount) => ({
      name: `output amount ${amount}`,
      quote: quoteWith({ currencyOut: { amount, currency: destinationCurrency } }),
      message: changedOutput,
    })),
    ...[undefined, '', 'zero', '0', '00', '-1', '1.5', '0x69', 'x105', '105x', ' 105'].map(
      (amount) => ({
        name: `input amount ${JSON.stringify(amount)}`,
        quote: quoteWith({ currencyIn: { amount, currency: sourceCurrency } }),
        message: invalidInput,
      }),
    ),
    { name: 'steps', quote: quoteWith({}, { steps: undefined }), message: missingRequestId },
    { name: 'empty steps', quote: quoteWith({}, { steps: [] }), message: missingRequestId },
    { name: 'request ID', quote: quoteWith({}, { steps: [{}] }), message: missingRequestId },
    {
      name: 'empty request ID',
      quote: quoteWith({}, { steps: [{ requestId: '' }] }),
      message: missingRequestId,
    },
  ])('rejects changed or missing $name', async ({ quote, message }) => {
    const guarantees = vi.fn(defaults.guarantees)
    const provider = relayProtocol({
      ...defaults,
      guarantees,
      fetch: () => Promise.resolve(response(quote)),
    })
    await expect(provider.quote(request)).rejects.toThrow(new FundingError(message))
    expect(guarantees).not.toHaveBeenCalled()
  })

  test.each([400, 429, 503])('rejects HTTP %i quote responses', async (status) => {
    const guarantees = vi.fn(defaults.guarantees)
    const failed = relayProtocol({
      ...defaults,
      guarantees,
      fetch: () => Promise.resolve(response(providerQuote(), status)),
    })
    await expect(failed.quote(request)).rejects.toThrow(
      new FundingError(`Relay Protocol quote request failed with HTTP ${status}`),
    )
    expect(guarantees).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'foreign', data: {}, message: missingCurrency },
    { name: 'changed', data: quoteWith({ sender: ousd }), message: changedSourceAccount },
  ])('revalidates a $name saved quote before submission', async ({ data, message }) => {
    const submit = vi.fn(defaults.submit)
    const provider = relayProtocol({
      ...defaults,
      submit,
      fetch: () => Promise.resolve(response(providerQuote())),
    })
    const quoted = await provider.quote(request)
    await expect(
      provider.submit({ quote: { ...quoted, data: data as RelayApiQuote }, request }),
    ).rejects.toThrow(new FundingError(message))
    expect(submit).not.toHaveBeenCalled()
  })

  test('does not submit after cancellation', async () => {
    const submit = vi.fn(defaults.submit)
    const provider = relayProtocol({
      ...defaults,
      submit,
      fetch: () => Promise.resolve(response(providerQuote())),
    })
    const quoted = await provider.quote(request)
    const controller = new AbortController()
    const reason = new Error('stopped')
    controller.abort(reason)
    await expect(
      provider.submit({ quote: quoted, request: { ...request, signal: controller.signal } }),
    ).rejects.toBe(reason)
    expect(submit).not.toHaveBeenCalled()
  })

  test('uses global fetch and quote reference defaults', async () => {
    const fetchQuote = vi.fn<typeof fetch>(() => Promise.resolve(response(providerQuote())))
    vi.stubGlobal('fetch', fetchQuote)
    try {
      const provider = relayProtocol({ ...defaults, submit: () => ({ reference: 'transfer' }) })
      const quoted = await provider.quote(request)
      expect(fetchQuote).toHaveBeenCalledExactlyOnceWith(
        'https://api.relay.link/quote/v2',
        expect.objectContaining({ method: 'POST' }),
      )
      await expect(provider.submit({ quote: quoted, request })).resolves.toEqual({
        reference: 'transfer',
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
