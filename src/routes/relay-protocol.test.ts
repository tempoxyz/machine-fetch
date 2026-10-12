import type { Address } from 'viem'
import { describe, expect, test, vi } from 'vitest'
import { FundingError } from '../core/errors.js'
import type { CrossChainRequest } from '../interfaces/evm.js'

import { baseUsdc, tempoOusd } from '../presets.js'
import { type RelayApiQuote, type RelayProtocolOptions, relayProtocol } from './relay-protocol.js'

const account = '0x0000000000000000000000000000000000000001' as Address
const ousd = '0x0000000000000000000000000000000000000002' as Address
const source = { ...tempoOusd(account), asset: ousd }
const destination = baseUsdc(account)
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

function response(quote: RelayApiQuote, status = 200): Response {
  return new Response(JSON.stringify(quote), {
    headers: { 'content-type': 'application/json' },
    status,
  })
}

const defaults: RelayProtocolOptions = {
  guarantees: () => ({ maxAmountIn: 105n, fees: [], expiresAt: request.deadline }),
  submit: () => ({ reference: 'transfer' }),
  status: () => ({ status: 'completed' }),
}

describe('relayProtocol', () => {
  test.each([false, true])(
    'requests strict deposit addresses only when enabled: %s',
    async (resumable) => {
      const fetchQuote = vi.fn<typeof fetch>(() => Promise.resolve(response(providerQuote())))
      const options = { fetch: fetchQuote, useDepositAddress: true }
      const route = relayProtocol({
        ...defaults,
        ...defaults,
        ...options,
        useDepositAddress: resumable,
      })
      await route.quote(request)
      expect(JSON.parse(fetchQuote.mock.calls[0]?.[1]?.body as string)).toMatchObject({
        ...(resumable ? { useDepositAddress: true, strict: true } : {}),
        tradeType: 'EXACT_OUTPUT',
        includeProtocolData: true,
        refundTo: account,
      })
    },
  )
  test('provides persistent Relay quotes and delegates recoverable submission and status', async () => {
    const submit = vi.fn(() => ({ reference: 'transfer' }))
    const status = vi.fn(() => ({ status: 'completed' as const }))
    const route = relayProtocol({
      ...defaults,
      fetch: () => Promise.resolve(response(providerQuote())),
      guarantees: () => ({ maxAmountIn: 106n, expiresAt: request.deadline, fees: [] }),
      submit,
      status,
    })
    const quoted = await route.quote(request)
    expect(quoted).toMatchObject({
      amountOut: 100n,
      minAmountOut: 100n,
      maxAmountIn: 106n,
      fees: [],
    })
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
    const fetchQuote = vi.fn<typeof fetch>(() => Promise.resolve(response(providerQuote())))
    const submit = vi.fn<RelayProtocolOptions['submit']>(() => ({
      reference: 'confirmed',
      status: 'confirmed',
    }))
    const provider = relayProtocol({ ...defaults, submit, fetch: fetchQuote })

    const quoted = await provider.quote(request)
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
      reference: 'relay-request',
    })
    await expect(provider.submit({ quote: quoted, request })).resolves.toEqual({
      reference: 'confirmed',
      status: 'confirmed',
    })
    expect(submit).toHaveBeenCalledWith(providerQuote(), request)
    expect(Object.isFrozen(submit.mock.calls[0]?.[0])).toBe(true)
    expect(Object.isFrozen(submit.mock.calls[0]?.[0].details)).toBe(true)
  })

  test.each([
    [
      'currency details',
      (value: RelayApiQuote) => {
        const { details: _details, ...withoutDetails } = value
        return withoutDetails
      },
    ],
    [
      'source asset',
      (value: RelayApiQuote) => ({
        ...value,
        details: {
          ...value.details,
          currencyIn: { amount: '105', currency: { address: destination.asset, chainId: 1 } },
        },
      }),
    ],
    [
      'destination asset',
      (value: RelayApiQuote) => ({
        ...value,
        details: {
          ...value.details,
          currencyOut: { amount: '100', currency: { address: source.asset, chainId: 1 } },
        },
      }),
    ],
    [
      'source account',
      (value: RelayApiQuote) => ({ ...value, details: { ...value.details, sender: ousd } }),
    ],
    [
      'destination account',
      (value: RelayApiQuote) => ({ ...value, details: { ...value.details, recipient: ousd } }),
    ],
    [
      'output amount',
      (value: RelayApiQuote) => ({
        ...value,
        details: { ...value.details, currencyOut: { ...value.details?.currencyOut, amount: '99' } },
      }),
    ],
    [
      'input amount',
      (value: RelayApiQuote) => ({
        ...value,
        details: { ...value.details, currencyIn: { ...value.details?.currencyIn, amount: 'zero' } },
      }),
    ],
    ['request ID', (value: RelayApiQuote) => ({ ...value, steps: [{}] })],
  ] satisfies readonly (readonly [string, (value: RelayApiQuote) => RelayApiQuote])[])(
    'rejects changed or missing %s',
    async (_name, mutate) => {
      const provider = relayProtocol({
        ...defaults,
        submit: () => ({ reference: 'transfer' }),
        fetch: () => Promise.resolve(response(mutate(providerQuote()))),
      })
      await expect(provider.quote(request)).rejects.toThrow(FundingError)
    },
  )

  test('rejects HTTP failures, foreign quotes, and aborted execution', async () => {
    const failed = relayProtocol({
      ...defaults,
      submit: () => ({ reference: 'transfer' }),
      fetch: () => Promise.resolve(response({}, 429)),
    })
    await expect(failed.quote(request)).rejects.toThrow('HTTP 429')

    const provider = relayProtocol({
      ...defaults,
      submit: () => ({ reference: 'transfer' }),
      fetch: () => Promise.resolve(response(providerQuote())),
    })
    const quoted = await provider.quote(request)
    await expect(provider.submit({ quote: { ...quoted, data: {} }, request })).rejects.toThrow(
      FundingError,
    )
    const controller = new AbortController()
    controller.abort()
    await expect(
      provider.submit({ quote: quoted, request: { ...request, signal: controller.signal } }),
    ).rejects.toThrow()
  })

  test('uses global fetch and quote reference defaults', async () => {
    const fetchQuote = vi.fn<typeof fetch>(() => Promise.resolve(response(providerQuote())))
    vi.stubGlobal('fetch', fetchQuote)
    const provider = relayProtocol({ ...defaults, submit: () => ({ reference: 'transfer' }) })
    const quoted = await provider.quote(request)
    await expect(provider.submit({ quote: quoted, request })).resolves.toEqual({
      reference: 'transfer',
    })
    vi.unstubAllGlobals()
  })
})
