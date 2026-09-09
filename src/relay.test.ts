import type { Address } from 'viem'
import { describe, expect, test, vi } from 'vitest'
import { FundingError, NoRouteError, RelayReconciliationError } from './errors.js'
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
    execute: () => ({ reference: `${name}-execution`, status: 'confirmed' }),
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
    const execute = vi.fn(() => ({ reference: 'fill', status: 'confirmed' as const }))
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
    await expect(preparation).rejects.toThrow('reconcile operation')
    expect(maximum).toBe(2)
  })

  test('keeps provider order when quote inputs tie', async () => {
    const balances = [0n, 100n]
    const first = vi.fn(() => ({ reference: 'first', status: 'confirmed' as const }))
    const second = vi.fn(() => ({ reference: 'second', status: 'confirmed' as const }))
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
    const lower = vi.fn(() => ({ reference: 'lower', status: 'confirmed' as const }))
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
    [
      'input amount type',
      (request: RelayQuoteRequest) => quote('relay', request, { amountIn: 1 as unknown as bigint }),
    ],
    [
      'provider type',
      (request: RelayQuoteRequest) => quote('relay', request, { provider: 1 as unknown as string }),
    ],
    [
      'operation ID type',
      (request: RelayQuoteRequest) =>
        quote('relay', request, { operationId: 1 as unknown as string }),
    ],
    ['reference', (request: RelayQuoteRequest) => quote('relay', request, { reference: '' })],
    [
      'reference type',
      (request: RelayQuoteRequest) =>
        quote('relay', request, { reference: 1 as unknown as string }),
    ],
    ['expiry', (request: RelayQuoteRequest) => quote('relay', request, { expiresAt: 1 })],
    ['expiry type', (request: RelayQuoteRequest) => quote('relay', request, { expiresAt: 1.5 })],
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
    ).rejects.toThrow('reconcile operation')
  })

  test('fails when execution does not deliver the destination balance', async () => {
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [provider('relay')],
      readDestinationBalance: () => 0n,
    })
    await expect(relay.prepare(requirement, context)).rejects.toThrow('reconcile operation')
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

  test('drops quotes that expire while slower providers finish', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-02T18:00:00Z'))
    const balances = [0n, 100n]
    const expiredExecute = vi.fn(() => ({ reference: 'expired', status: 'confirmed' as const }))
    const liveExecute = vi.fn(() => ({ reference: 'live', status: 'confirmed' as const }))
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [
        provider('expiring', {
          execute: expiredExecute,
          quoteExactOutput: (request) =>
            quote('expiring', request, { amountIn: 1n, expiresAt: 1_788_372_001 }),
        }),
        provider('slow-live', {
          execute: liveExecute,
          quoteExactOutput: async (request) => {
            await new Promise((resolve) => setTimeout(resolve, 1_500))
            return quote('slow-live', request, { amountIn: 2n })
          },
        }),
      ],
      readDestinationBalance: () => balances.shift() ?? 100n,
    })

    const preparation = relay.prepare(requirement, context)
    await vi.advanceTimersByTimeAsync(1_500)
    await expect(preparation).resolves.toMatchObject({ funding: { source: 'slow-live' } })
    expect(expiredExecute).not.toHaveBeenCalled()
    expect(liveExecute).toHaveBeenCalledOnce()
    vi.useRealTimers()
  })

  test('times out one hung quote and still tries queued providers', async () => {
    vi.useFakeTimers()
    const balances = [0n, 100n]
    const healthyExecute = vi.fn(() => ({ reference: 'healthy', status: 'confirmed' as const }))
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [
        provider('hung', { quoteExactOutput: () => new Promise(() => undefined) }),
        provider('healthy', { execute: healthyExecute }),
      ],
      quoteConcurrency: 1,
      quoteTimeoutSeconds: 1,
      readDestinationBalance: () => balances.shift() ?? 100n,
    })

    const preparation = relay.prepare(requirement, context)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(preparation).resolves.toMatchObject({ funding: { source: 'healthy' } })
    expect(healthyExecute).toHaveBeenCalledOnce()
    vi.useRealTimers()
  })

  test('marks every execution failure as requiring reconciliation', async () => {
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [provider('relay', { execute: () => Promise.reject(new Error('submitted')) })],
      createOperationId: () => 'durable-operation',
      readDestinationBalance: () => 0n,
    })

    const error = await Promise.resolve(relay.prepare(requirement, context)).catch(
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(RelayReconciliationError)
    expect(error).toMatchObject({ operationId: 'durable-operation' })
  })

  test('requires reconciliation when the post-execution balance read fails', async () => {
    let reads = 0
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [provider('relay')],
      createOperationId: () => 'durable-operation',
      readDestinationBalance: () => {
        if (reads++ === 0) return 0n
        throw new Error('RPC unavailable')
      },
    })

    await expect(relay.prepare(requirement, context)).rejects.toMatchObject({
      name: 'RelayReconciliationError',
      operationId: 'durable-operation',
    })
  })

  test.each([
    ['missing result', undefined],
    ['null result', null],
    ['primitive result', true],
    ['status', { reference: 'fill', status: 'pending' }],
    ['reference', { reference: '', status: 'confirmed' }],
    ['blank reference', { reference: ' ', status: 'confirmed' }],
  ])('rejects execution without confirmed %s', async (_field, result) => {
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [
        provider('relay', {
          execute: (() => result) as RelayProvider['execute'],
        }),
      ],
      readDestinationBalance: () => 0n,
    })

    await expect(relay.prepare(requirement, context)).rejects.toThrow(RelayReconciliationError)
  })

  test.each(['', 1 as unknown as string])(
    'rejects an invalid operation ID %# before quoting',
    async (operationId) => {
      const relay = relayPayWith({
        source: sourceAccount,
        destination: destinationAccount,
        providers: [provider('relay')],
        createOperationId: () => operationId,
        readDestinationBalance: () => 0n,
      })

      await expect(relay.prepare(requirement, context)).rejects.toThrow('non-empty string')
    },
  )

  test('aborts an active provider quote at the overall deadline', async () => {
    vi.useFakeTimers()
    const aborted = vi.fn()
    const relay = relayPayWith({
      source: sourceAccount,
      destination: destinationAccount,
      providers: [
        provider('hung', {
          quoteExactOutput: (request) => {
            request.signal.addEventListener('abort', aborted)
            return new Promise(() => undefined)
          },
        }),
      ],
      quoteTimeoutSeconds: 10,
      readDestinationBalance: () => 0n,
    })

    const preparation = relay.prepare(requirement, {
      policy: { ...context.policy, deadlineSeconds: 1 },
    })
    const rejection = expect(preparation).rejects.toThrow('reconcile operation')
    await vi.advanceTimersByTimeAsync(1_000)
    await rejection
    expect(aborted).toHaveBeenCalledOnce()
    vi.useRealTimers()
  })

  test('passes immutable account and request snapshots to providers', async () => {
    const balances = [0n, 100n]
    const inspect = provider('relay', {
      quoteExactOutput: (request) => {
        expect(Object.isFrozen(request)).toBe(true)
        expect(Object.isFrozen(request.source)).toBe(true)
        expect(Object.isFrozen(request.destination)).toBe(true)
        return quote('relay', request)
      },
    })
    const relay = relayPayWith({
      source: { ...sourceAccount },
      destination: { ...destinationAccount },
      providers: [inspect],
      readDestinationBalance: () => balances.shift() ?? 100n,
    })

    await expect(relay.prepare(requirement, context)).resolves.toBeDefined()
  })

  test.each([
    [{ providers: [] }, 'At least one trusted relay provider'],
    [{ quoteConcurrency: 0 }, 'quoteConcurrency must be a positive integer'],
    [{ quoteConcurrency: 1.5 }, 'quoteConcurrency must be a positive integer'],
    [{ quoteTimeoutSeconds: 0 }, 'quoteTimeoutSeconds must be a positive number'],
    [{ providers: [provider('')] }, 'provider name must be a non-empty string'],
    [{ providers: [provider(1 as unknown as string)] }, 'provider name must be a non-empty string'],
    [{ providers: [provider('same'), provider('same')] }, 'Duplicate relay provider'],
    [{ source: { ...sourceAccount, chainId: 0 } }, 'chainId must be a positive safe integer'],
    [{ source: { ...sourceAccount, network: 'eip155:1' as const } }, 'network must match chainId'],
    [
      { source: { ...sourceAccount, account: 'invalid' as Address } },
      'account and asset must be EVM addresses',
    ],
    [
      { source: { ...sourceAccount, asset: 'invalid' as Address } },
      'account and asset must be EVM addresses',
    ],
    [{ source: { ...sourceAccount, currency: ' ' } }, 'currency must be a non-empty string'],
    [
      { source: { ...sourceAccount, currency: 1 as unknown as string } },
      'currency must be a non-empty string',
    ],
    [{ source: { ...sourceAccount, decimals: 256 } }, 'decimals must be an integer'],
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

  test.each([-1n, 1 as unknown as bigint])(
    'rejects an invalid destination balance %#',
    async (balance) => {
      const relay = relayPayWith({
        source: sourceAccount,
        destination: destinationAccount,
        providers: [provider('relay')],
        readDestinationBalance: () => balance,
      })

      await expect(relay.prepare(requirement, context)).rejects.toThrow(
        'Destination balance must be a non-negative bigint',
      )
    },
  )
})
