import type { Address } from 'viem'
import { describe, expect, test, vi } from 'vitest'
import { FundingError, NoRouteError } from './errors.js'
import { baseUsd, tempoOusd } from './presets.js'
import {
  type RelayProvider,
  type RelayQuote,
  type RelayQuoteRequest,
  relayPayWith,
} from './relay.js'
import type { PaymentRequirement, PaymentSourceContext } from './types.js'

const account = '0x0000000000000000000000000000000000000001' as Address
const ousd = '0x0000000000000000000000000000000000000002' as Address
const sourceAccount = tempoOusd({ account, asset: ousd })
const destinationAccount = baseUsd(account)
const requirement: PaymentRequirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: destinationAccount.network,
  asset: destinationAccount.asset,
  amount: 100n,
}
const context: PaymentSourceContext = {
  policy: { sameCurrencyOnly: true, maxSlippageBps: 50, deadlineSeconds: 30 },
}

function provider(name: string, overrides: Partial<RelayProvider> = {}): RelayProvider {
  return {
    name,
    quoteExactOutput: (request) => quote(name, request),
    execute: () => ({ reference: `${name}-execution` }),
    ...overrides,
  }
}

function quote(
  name: string,
  request: RelayQuoteRequest,
  overrides: Partial<RelayQuote> = {},
): RelayQuote {
  return {
    amountIn: 50n,
    operationId: request.operationId,
    provider: name,
    reference: `${name}-quote`,
    ...overrides,
  }
}

describe('relayPayWith', () => {
  test('resolves only its configured destination', async () => {
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [provider('relay')],
      readDestinationBalance: () => 100n,
    })

    expect(relay.resolve?.(requirement)).toMatchObject({
      asset: destinationAccount.asset,
      currency: 'USD',
      decimals: 6,
    })
    expect(relay.resolve?.({ ...requirement, network: 'eip155:1' })).toBeUndefined()
    expect(relay.resolve?.({ ...requirement, asset: ousd })).toBeUndefined()
  })

  test('returns without quoting when the destination balance is available', async () => {
    const quoteExactOutput = vi.fn<RelayProvider['quoteExactOutput']>()
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [provider('relay', { quoteExactOutput })],
      readDestinationBalance: () => 100n,
    })

    await expect(relay.prepare(requirement, context)).resolves.toMatchObject({
      funding: { amountOut: 100n, source: 'relay-pay-with', status: 'available' },
    })
    expect(quoteExactOutput).not.toHaveBeenCalled()
  })

  test('isolates quote failures and executes the cheapest valid provider', async () => {
    const balances = [0n, 100n]
    const execute = vi.fn(() => ({ reference: 'fill' }))
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [
        provider('offline', { quoteExactOutput: () => Promise.reject(new Error('offline')) }),
        provider('expensive', {
          quoteExactOutput: (request) => quote('expensive', request, { amountIn: 60n }),
        }),
        provider('cheap', {
          quoteExactOutput: (request) => quote('cheap', request, { amountIn: 40n }),
          execute,
        }),
      ],
      createOperationId: (key) => `operation:${key}`,
      readDestinationBalance: () => balances.shift() ?? 100n,
    })

    await expect(relay.prepare(requirement, context)).resolves.toMatchObject({
      funding: {
        amountIn: 40n,
        amountOut: 100n,
        reference: 'fill',
        source: 'cheap',
        status: 'acquired',
      },
    })
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          amountOut: 100n,
          maxSlippageBps: 50,
          operationId: expect.stringContaining('operation:x402:exact'),
        }),
      }),
    )
  })

  test('bounds concurrent provider quotes', async () => {
    let active = 0
    let maximum = 0
    let started = 0
    const releases: (() => void)[] = []
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: Array.from({ length: 5 }, (_, index) =>
        provider(`relay-${index}`, {
          quoteExactOutput: async (request) => {
            active++
            started++
            maximum = Math.max(maximum, active)
            await new Promise<void>((resolve) => releases.push(resolve))
            active--
            return quote(`relay-${index}`, request)
          },
        }),
      ),
      quoteConcurrency: 2,
      readDestinationBalance: () => 0n,
    })

    const preparation = relay.prepare(requirement, context)
    await vi.waitFor(() => expect(releases).toHaveLength(2))
    while (started < 5) {
      const previous = started
      releases.shift()?.()
      await vi.waitFor(() => expect(started).toBeGreaterThan(previous))
    }
    for (const release of releases) release()
    await expect(preparation).rejects.toThrow('without acquiring')
    expect(maximum).toBe(2)
  })

  test('keeps provider order when quote inputs tie', async () => {
    const balances = [0n, 100n]
    const first = vi.fn(() => ({ reference: 'first' }))
    const second = vi.fn(() => ({ reference: 'second' }))
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [provider('first', { execute: first }), provider('second', { execute: second })],
      readDestinationBalance: () => balances.shift() ?? 100n,
    })

    await relay.prepare(requirement, context)
    expect(first).toHaveBeenCalledOnce()
    expect(second).not.toHaveBeenCalled()
  })

  test('keeps an earlier lower quote ahead of a later higher quote', async () => {
    const balances = [0n, 100n]
    const lower = vi.fn(() => ({ reference: 'lower' }))
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [
        provider('lower', {
          execute: lower,
          quoteExactOutput: (request) => quote('lower', request, { amountIn: 40n }),
        }),
        provider('higher', {
          quoteExactOutput: (request) => quote('higher', request, { amountIn: 60n }),
        }),
      ],
      readDestinationBalance: () => balances.shift() ?? 100n,
    })

    await relay.prepare(requirement, context)
    expect(lower).toHaveBeenCalledOnce()
  })

  test.each([
    ['provider name', (request: RelayQuoteRequest) => quote('wrong', request)],
    [
      'operation id',
      (request: RelayQuoteRequest) => quote('relay', request, { operationId: 'wrong' }),
    ],
    ['input amount', (request: RelayQuoteRequest) => quote('relay', request, { amountIn: 0n })],
    ['reference', (request: RelayQuoteRequest) => quote('relay', request, { reference: '' })],
    ['expiry', (request: RelayQuoteRequest) => quote('relay', request, { expiresAt: 1 })],
  ])('rejects a quote with an invalid %s', async (_name, quoteExactOutput) => {
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [provider('relay', { quoteExactOutput })],
      readDestinationBalance: () => 0n,
    })
    await expect(relay.prepare(requirement, context)).rejects.toThrow(NoRouteError)
  })

  test('rejects mismatched preparation and currency', async () => {
    const relay = relayPayWith({
      source: { ...sourceAccount, currency: 'EUR' },
      destination: destinationAccount,
      providers: [provider('relay')],
      readDestinationBalance: () => 0n,
    })
    await expect(relay.prepare({ ...requirement, asset: ousd }, context)).rejects.toThrow(
      'destination does not match',
    )
    await expect(relay.prepare(requirement, context)).rejects.toThrow('currencies do not match')
    await expect(
      relay.prepare(requirement, {
        policy: { ...context.policy, sameCurrencyOnly: false },
      }),
    ).rejects.toThrow('without acquiring')
  })

  test('fails when execution does not deliver the destination balance', async () => {
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [provider('relay')],
      readDestinationBalance: () => 0n,
    })
    await expect(relay.prepare(requirement, context)).rejects.toThrow('without acquiring')
  })

  test('times out with a reconcilable operation ID', async () => {
    vi.useFakeTimers()
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [provider('relay', { execute: () => new Promise(() => undefined) })],
      createOperationId: () => 'stable-operation',
      readDestinationBalance: () => 0n,
    })
    const preparation = relay.prepare(requirement, {
      policy: { ...context.policy, deadlineSeconds: 1 },
    })
    const rejection = expect(preparation).rejects.toThrow('reconcile operation stable-operation')
    await vi.advanceTimersByTimeAsync(1_000)
    await rejection
    vi.useRealTimers()
  })

  test.each([
    [{ providers: [] }, 'At least one trusted relay provider'],
    [{ quoteConcurrency: 0 }, 'quoteConcurrency must be a positive integer'],
    [{ quoteConcurrency: 1.5 }, 'quoteConcurrency must be a positive integer'],
  ])('validates option %#', (overrides, message) => {
    expect(() =>
      relayPayWith({
        source: sourceAccount,
        destination: destinationAccount,
        providers: [provider('relay')],
        readDestinationBalance: () => 0n,
        ...overrides,
      }),
    ).toThrow(FundingError)
    expect(() =>
      relayPayWith({
        source: sourceAccount,
        destination: destinationAccount,
        providers: [provider('relay')],
        readDestinationBalance: () => 0n,
        ...overrides,
      }),
    ).toThrow(message)
  })
})
