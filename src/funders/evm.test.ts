import fc from 'fast-check'
import { type Address, erc20Abi } from 'viem'
import { readContract } from 'viem/actions'
import { defineToken, type Token } from 'viem/tokens'
import { describe, expect, test, vi } from 'vitest'
import { FundingError, InsufficientFundsError, NoRouteError } from '../core/errors.js'
import type { EvmClient, EvmExecuteRequest, EvmRoute, EvmToken } from '../interfaces/evm.js'
import type { FundContext } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import { evmFund, evmRoute } from './evm.js'

const signal = new AbortController().signal

const targetAddress = '0x0000000000000000000000000000000000000001' as Address
const usdcAddress = '0x0000000000000000000000000000000000000002' as Address
const eurcAddress = '0x0000000000000000000000000000000000000003' as Address
const account = '0x0000000000000000000000000000000000000004' as Address
const payer = '0x00000000000000000000000000000000000000Ab' as Address
const daiAddress = '0x0000000000000000000000000000000000000005' as Address
const tokenWithoutCurrencyAddress = '0x0000000000000000000000000000000000000006' as Address
const target = defineToken({
  addresses: { 8453: targetAddress },
  currency: 'USD',
  decimals: 6,
  symbol: 'USDT',
})
const usdc = defineToken({
  addresses: { 8453: usdcAddress },
  currency: 'USD',
  decimals: 6,
  symbol: 'USDC',
})
const eurc = defineToken({
  addresses: { 8453: eurcAddress },
  currency: 'EUR',
  decimals: 6,
  symbol: 'EURC',
})
const dai = defineToken({
  addresses: { 8453: daiAddress },
  currency: 'USD',
  decimals: 18,
  symbol: 'DAI',
})
const tokenWithoutCurrency = defineToken({
  addresses: { 8453: tokenWithoutCurrencyAddress },
  decimals: 6,
  symbol: 'TOKEN',
})
const tokenOnAnotherChain = defineToken({
  addresses: { 1: '0x0000000000000000000000000000000000000007' },
  decimals: 6,
  symbol: 'OTHER',
})
const tokenOnInvalidChains = defineToken({
  addresses: { 0: targetAddress, 9007199254740992: targetAddress },
  currency: 'USD',
  decimals: 6,
  symbol: 'INVALID',
})
const lowercaseEurcAddress = '0x0000000000000000000000000000000000000008' as Address
const lowercaseEurc = defineToken({
  addresses: { 8453: lowercaseEurcAddress },
  currency: 'eurc',
  decimals: 6,
  symbol: 'EURC',
})
const underscoreEurAddress = '0x0000000000000000000000000000000000000009' as Address
const underscoreEur = defineToken({
  addresses: { 8453: underscoreEurAddress },
  currency: 'EUR_X',
  decimals: 6,
  symbol: 'EURX',
})
const centUsd = defineToken({
  addresses: { 8453: '0x0000000000000000000000000000000000000010' },
  currency: 'usd',
  decimals: 2,
  symbol: 'CUSD',
})
const client = { account: { address: account } } as unknown as EvmClient
const requirement: PaymentRequirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: 'eip155:8453',
  asset: targetAddress,
  amount: 100n,
}
const context: FundContext = {
  signal,
  policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30 },
}
const crossCurrencyContext: FundContext = {
  signal,
  policy: { ...context.policy, sameCurrencyOnly: false },
}

vi.mock('viem/actions', () => ({ readContract: vi.fn() }))

test('passes the request signal to EVM execution', async () => {
  const controller = new AbortController()
  let funded = false
  const funder = evmFund({
    outputs: [target],
    inputs: [usdc],
    client: () => client,
    balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1000n),
    routes: [
      route({
        execute: ({ signal }) => {
          expect(signal).toBe(controller.signal)
          funded = true
        },
      }),
    ],
  })
  await expect(
    funder.prepare(requirement, { ...context, signal: controller.signal }),
  ).resolves.toBeDefined()
})

test('cancels EVM quotes before submission and rejects unsupported funding budgets', async () => {
  const controller = new AbortController()
  const execute = vi.fn()
  const funder = evmFund({
    outputs: [target],
    inputs: [usdc],
    client: () => client,
    balance: ({ token }) => (token.address === targetAddress ? 0n : 1000n),
    routes: [
      route({
        quote: async ({ signal }) => {
          controller.abort(new Error('cancelled'))
          expect(signal.aborted).toBe(true)
          return { amountIn: 50n }
        },
        execute,
      }),
    ],
  })
  await expect(
    funder.prepare(requirement, { ...context, signal: controller.signal }),
  ).rejects.toThrow('cancelled')
  expect(execute).not.toHaveBeenCalled()
  await expect(
    funder.prepare(requirement, { signal, policy: { ...context.policy, maxFundingSpend: [] } }),
  ).rejects.toThrow('does not support')
})

test.each([
  { name: 'before resolving a client', abortWhileResolving: false, clientCalls: 0 },
  { name: 'while resolving a client', abortWhileResolving: true, clientCalls: 1 },
])('stops an EVM preparation aborted $name', async ({ abortWhileResolving, clientCalls }) => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  if (!abortWhileResolving) controller.abort(reason)
  const resolveClient = vi.fn(() => {
    if (abortWhileResolving) controller.abort(reason)
    return client
  })
  const balance = vi.fn(() => 0n)
  const funder = evmFund({
    outputs: [target],
    inputs: [usdc],
    client: resolveClient,
    balance,
    routes: [route()],
  })
  await expect(funder.prepare(requirement, { ...context, signal: controller.signal })).rejects.toBe(
    reason,
  )
  expect(resolveClient).toHaveBeenCalledTimes(clientCalls)
  expect(balance).not.toHaveBeenCalled()
})

function route(overrides: Partial<EvmRoute> = {}): EvmRoute {
  return evmRoute({
    name: 'dex',
    quote: () => ({ amountIn: 50n }),
    execute: () => undefined,
    ...overrides,
  })
}

describe('evmFund', () => {
  test.each([
    [eurc, usdc, tokenWithoutCurrency],
    [tokenWithoutCurrency, eurc, usdc],
    [usdc, tokenWithoutCurrency, eurc],
  ])('ranks cross-currency candidates independently of input order', async (...inputs) => {
    let funded = false
    const execute = () => {
      funded = true
      return undefined
    }
    const amounts = new Map([
      [usdcAddress, 50n],
      [eurcAddress, 10n],
      [tokenWithoutCurrencyAddress, 5n],
    ])
    const funder = evmFund({
      outputs: [target],
      inputs,
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1000n),
      routes: [
        route({
          quote: ({ tokenIn }) => ({ amountIn: amounts.get(tokenIn.address) ?? 0n }),
          execute,
        }),
      ],
    })
    await expect(funder.prepare(requirement, crossCurrencyContext)).resolves.toMatchObject({
      funding: { assetIn: usdcAddress, quotedAmountIn: 50n },
    })
  })

  test('fails when a source balance cannot be read', async () => {
    const error = new Error('rpc down')
    const quote = vi.fn()
    const funder = evmFund({
      outputs: [target],
      inputs: [usdc, dai],
      client: () => client,
      balance: ({ token }) => {
        if (token.address === daiAddress) throw error
        return token.address === targetAddress ? 0n : 1000n
      },
      routes: [route({ quote })],
    })
    await expect(funder.prepare(requirement, context)).rejects.toBe(error)
    expect(quote).not.toHaveBeenCalled()
  })

  test.each([
    {
      name: 'a missing code before EUR',
      inputs: [eurc, tokenWithoutCurrency],
      selected: tokenWithoutCurrencyAddress,
    },
    {
      name: 'a missing code before EUR in reverse input order',
      inputs: [tokenWithoutCurrency, eurc],
      selected: tokenWithoutCurrencyAddress,
    },
    {
      name: 'uppercase code, EURC before EUR_X',
      inputs: [underscoreEur, lowercaseEurc],
      selected: lowercaseEurcAddress,
    },
    {
      name: 'uppercase code, EURC before EUR_X in reverse input order',
      inputs: [lowercaseEurc, underscoreEur],
      selected: lowercaseEurcAddress,
    },
  ])('orders non-target currencies by $name', async ({ inputs, selected }) => {
    let funded = false
    const funder = evmFund({
      outputs: [target],
      inputs,
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1000n),
      routes: [
        route({
          quote: ({ tokenIn }) => ({ amountIn: tokenIn.address === selected ? 10n : 5n }),
          execute: () => {
            funded = true
          },
        }),
      ],
    })
    await expect(funder.prepare(requirement, crossCurrencyContext)).resolves.toMatchObject({
      funding: { assetIn: selected },
    })
  })

  test('selects the documented best candidate regardless of input and route order', async () => {
    type Candidate = Readonly<{ token: Token; route: number; rank: number; amountIn: bigint }>
    const pool = [usdc, dai, centUsd, eurc, lowercaseEurc, tokenWithoutCurrency]
    const code = (token: Token) => token.currency?.toUpperCase() ?? ''
    /** Target currency first, then currency code, then the lowest normalized amount. */
    const preferred = (left: Candidate, right: Candidate) => {
      const [leftCode, rightCode] = [code(left.token), code(right.token)]
      if (leftCode !== rightCode)
        return leftCode === 'USD' || (rightCode !== 'USD' && leftCode < rightCode)
      return left.rank < right.rank
    }
    // Unique ranks scaled by decimals give distinct normalized amounts, so the best is unique.
    const cases = fc.record({
      inputs: fc.shuffledSubarray(pool, { minLength: 1 }),
      routes: fc.shuffledSubarray([0, 1, 2], { minLength: 1 }),
      ranks: fc.uniqueArray(fc.integer({ min: 1, max: 1_000 }), {
        minLength: pool.length * 3,
        maxLength: pool.length * 3,
      }),
    })
    await fc.assert(
      fc.asyncProperty(cases, async ({ inputs, routes, ranks }) => {
        const candidates = inputs.flatMap((token) =>
          routes.map((index): Candidate => {
            const rank = ranks[index * pool.length + pool.indexOf(token)] ?? 0
            const amountIn = BigInt(rank) * 10n ** BigInt(token.decimals)
            return { token, route: index, rank, amountIn }
          }),
        )
        const amounts = new Map(
          candidates.map(({ token, route, amountIn }) => [
            `${route}:${token.addresses[8453]}`,
            amountIn,
          ]),
        )
        const best = candidates.reduce((left, right) => (preferred(right, left) ? right : left))
        let funded = false
        const execute = vi.fn((_request: EvmExecuteRequest) => {
          funded = true
          return undefined
        })
        const source = evmFund({
          outputs: [target],
          inputs,
          routes: routes.map((index) =>
            route({
              name: `route-${index}`,
              quote: ({ tokenIn }) => ({
                amountIn: amounts.get(`${index}:${tokenIn.address}`) ?? 0n,
              }),
              execute,
            }),
          ),
          client: () => client,
          balance: ({ token }) =>
            token.address === targetAddress ? (funded ? 100n : 0n) : 10n ** 30n,
        })

        await expect(source.prepare(requirement, crossCurrencyContext)).resolves.toMatchObject({
          funding: {
            route: `route-${best.route}`,
            assetIn: best.token.addresses[8453],
            quotedAmountIn: best.amountIn,
          },
        })
        expect(execute).toHaveBeenCalledOnce()
        expect(execute.mock.calls[0]?.[0].maxAmountIn).toBe(
          (best.amountIn * 10_100n + 9_999n) / 10_000n,
        )
      }),
      { numRuns: 100, seed: 4217 },
    )
  })

  test('enriches payment metadata from Viem tokens', async () => {
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => client,
      balance: () => 100n,
    })
    expect(source.name).toBe('evm')
    expect(await source.resolve?.(requirement)).toMatchObject({
      currency: 'USD',
      decimals: 6,
    })
  })

  test('uses an existing target balance without a route transaction', async () => {
    const execute = vi.fn(() => undefined)
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route({ execute })],
      client: () => client,
      balance: () => 100n,
    })
    await expect(source.prepare(requirement, context)).resolves.toMatchObject({
      funding: { status: 'available' },
    })
    expect(execute).not.toHaveBeenCalled()
  })

  test('quotes exact output, applies slippage, and executes a trusted route', async () => {
    let funded = false
    const execute = vi.fn(() => {
      funded = true
      return { reference: '0xtx' }
    })
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route({ execute })],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
    })
    const result = await source.prepare(requirement, context)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ amountOut: 100n, maxAmountIn: 51n }),
    )
    expect(result).toMatchObject({ funding: { status: 'acquired', reference: '0xtx' } })
  })

  test('isolates route failures and uses another valid quote', async () => {
    let funded = false
    const execute = vi.fn(() => {
      funded = true
      return undefined
    })
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [
        route({ name: 'offline', quote: () => Promise.reject(new Error('offline')) }),
        route({ name: 'working', execute }),
      ],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
    })

    await expect(source.prepare(requirement, context)).resolves.toMatchObject({
      funding: { route: 'working' },
    })
    expect(execute).toHaveBeenCalledOnce()
  })

  test('preserves the only route quote failure', async () => {
    const cause = new Error('route offline')
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route({ quote: () => Promise.reject(cause) })],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? 0n : 1_000n),
    })

    await expect(source.prepare(requirement, context)).rejects.toMatchObject({ cause })
  })

  test('collects multiple route quote failures', async () => {
    const failures = [new Error('one'), new Error('two')]
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: failures.map((failure) =>
        route({ name: failure.message, quote: () => Promise.reject(failure) }),
      ),
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? 0n : 1_000n),
    })

    const error = await Promise.resolve(source.prepare(requirement, context)).catch(
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(NoRouteError)
    const cause = (error as Error).cause
    expect(cause).toBeInstanceOf(AggregateError)
    expect(cause).toMatchObject({ message: 'Route quote failures', errors: failures })
  })

  test('reports a timed-out route quote as the failure cause', async () => {
    vi.useFakeTimers()
    const execute = vi.fn()
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route({ name: 'hung', quote: () => new Promise(() => undefined), execute })],
      timeoutMs: 1_000,
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? 0n : 1_000n),
    })

    const preparation = Promise.resolve(source.prepare(requirement, context)).catch(
      (error: unknown) => error,
    )
    await vi.advanceTimersByTimeAsync(1_000)
    const error = await preparation

    expect(error).toStrictEqual(
      new NoRouteError('No trusted route can acquire the required payment asset'),
    )
    expect(error).toHaveProperty('cause', new FundingError('EVM route hung quote timed out'))
    expect(execute).not.toHaveBeenCalled()
    vi.useRealTimers()
  })

  test('bounds concurrent route quotes', async () => {
    let active = 0
    let maximum = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const routes = Array.from({ length: 5 }, (_, index) =>
      route({
        name: `route-${index}`,
        async quote() {
          active++
          maximum = Math.max(maximum, active)
          await gate
          active--
          return { amountIn: 50n }
        },
      }),
    )
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes,
      concurrency: 2,
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? 0n : 1_000n),
    })

    const preparation = source.prepare(requirement, context)
    await vi.waitFor(() => expect(maximum).toBe(2))
    release()
    await expect(preparation).rejects.toThrow('without acquiring')
    expect(maximum).toBe(2)
  })

  test('drops a quote that expires while another route is still quoting', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    let funded = false
    const expiredExecute = vi.fn()
    const liveExecute = vi.fn(() => {
      funded = true
      return undefined
    })
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [
        route({
          name: 'expiring',
          execute: expiredExecute,
          quote: () => ({ amountIn: 1n, expiresAt: 1_767_225_601 }),
        }),
        route({
          name: 'slow-live',
          execute: liveExecute,
          quote: async () => {
            await new Promise((resolve) => setTimeout(resolve, 1_500))
            return { amountIn: 2n }
          },
        }),
      ],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
    })

    const preparation = source.prepare(requirement, context)
    await vi.advanceTimersByTimeAsync(1_500)
    await expect(preparation).resolves.toMatchObject({
      funding: { route: 'slow-live' },
    })
    expect(expiredExecute).not.toHaveBeenCalled()
    expect(liveExecute).toHaveBeenCalledOnce()
    vi.useRealTimers()
  })

  test('times out one hung route and still tries queued routes', async () => {
    vi.useFakeTimers()
    let funded = false
    const healthyExecute = vi.fn(() => {
      funded = true
      return undefined
    })
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [
        route({ name: 'hung', quote: () => new Promise(() => undefined) }),
        route({ name: 'healthy', execute: healthyExecute }),
      ],
      concurrency: 1,
      timeoutMs: 1_000,
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
    })

    const preparation = source.prepare(requirement, context)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(preparation).resolves.toMatchObject({
      funding: { route: 'healthy' },
    })
    expect(healthyExecute).toHaveBeenCalledOnce()
    vi.useRealTimers()
  })

  test('does not execute after quote collection exhausts the funding deadline', async () => {
    vi.useFakeTimers()
    const execute = vi.fn()
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [
        route({ execute }),
        route({ name: 'hung', quote: () => new Promise(() => undefined) }),
      ],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? 0n : 1_000n),
    })

    const preparation = source.prepare(requirement, {
      signal,
      policy: { ...context.policy, deadlineSeconds: 1 },
    })
    const rejection = expect(preparation).rejects.toThrow('deadline expired before route execution')
    await vi.advanceTimersByTimeAsync(1_000)

    await rejection
    expect(execute).not.toHaveBeenCalled()
    vi.useRealTimers()
  })

  test('supports routes implemented with prototype methods', async () => {
    let funded = false
    class PrototypeRoute implements EvmRoute {
      readonly name = 'prototype-route'

      quote() {
        return { amountIn: 50n }
      }

      execute() {
        funded = true
        return undefined
      }
    }
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [new PrototypeRoute()],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
    })

    await expect(source.prepare(requirement, context)).resolves.toMatchObject({
      funding: { route: 'prototype-route' },
    })
  })

  test('snapshots configured token metadata and addresses', async () => {
    const mutableTarget = {
      addresses: { 8453: targetAddress },
      currency: 'USD',
      decimals: 6,
      name: undefined,
      popular: undefined,
      symbol: 'USDT',
    } as unknown as Token
    const mutableInput = {
      addresses: { 8453: usdcAddress },
      currency: 'USD',
      decimals: 6,
      name: undefined,
      popular: undefined,
      symbol: 'USDC',
    } as unknown as Token
    let funded = false
    const source = evmFund({
      outputs: [mutableTarget],
      inputs: [mutableInput],
      routes: [
        route({
          execute: () => {
            funded = true
            return undefined
          },
        }),
      ],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
    })

    mutableTarget.addresses[8453] = eurcAddress
    mutableTarget.currency = 'EUR'
    mutableTarget.decimals = 18
    mutableInput.addresses[8453] = daiAddress
    mutableInput.currency = 'EUR'
    mutableInput.decimals = 18

    expect(source.resolve?.(requirement)).toMatchObject({
      asset: targetAddress,
      currency: 'USD',
      decimals: 6,
    })
    await expect(source.prepare(requirement, context)).resolves.toMatchObject({
      funding: { assetIn: usdcAddress, route: 'dex' },
    })
  })

  test('passes immutable parameters and quotes across route boundaries', async () => {
    let funded = false
    const quote = { amountIn: 50n }
    const trustedRoute = route({
      quote: (parameters) => {
        expect(Object.isFrozen(parameters)).toBe(true)
        expect(Object.isFrozen(parameters.tokenIn)).toBe(true)
        return quote
      },
      execute: ({ quote: selected }) => {
        expect(Object.isFrozen(selected)).toBe(true)
        funded = true
        return undefined
      },
    })
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [trustedRoute],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
    })

    await expect(source.prepare(requirement, context)).resolves.toBeDefined()
    expect(Object.isFrozen(source)).toBe(true)
  })

  test('acquires only the target balance shortfall', async () => {
    let funded = false
    const quote = vi.fn(({ amountOut }) => ({ amountIn: amountOut }))
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [
        route({
          quote,
          execute: () => {
            funded = true
            return undefined
          },
        }),
      ],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 40n) : 1_000n),
    })
    await source.prepare(requirement, context)
    expect(quote).toHaveBeenCalledWith(expect.objectContaining({ amountOut: 60n }))
  })

  test('fails closed when a route does not deliver the target balance', async () => {
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? 0n : 1_000n),
    })
    await expect(source.prepare(requirement, context)).rejects.toThrow('without acquiring')
  })

  test.each([
    {
      name: 'the payment token itself',
      outputs: [target],
      inputs: [target],
      asset: targetAddress,
      fundContext: crossCurrencyContext,
    },
    {
      name: 'cross-currency sources under sameCurrencyOnly',
      outputs: [target],
      inputs: [eurc],
      asset: targetAddress,
      fundContext: context,
    },
    {
      name: 'currency-bearing sources for a payment token without currency',
      outputs: [tokenWithoutCurrency],
      inputs: [usdc],
      asset: tokenWithoutCurrencyAddress,
      fundContext: context,
    },
  ])('treats $name as ineligible', async ({ outputs, inputs, asset, fundContext }) => {
    const quote = vi.fn()
    const balance = vi.fn(({ token }: { token: EvmToken }) =>
      token.address === asset ? 0n : 1_000n,
    )
    const source = evmFund({
      outputs,
      inputs,
      routes: [route({ quote })],
      client: () => client,
      balance,
    })
    await expect(source.prepare({ ...requirement, asset }, fundContext)).rejects.toStrictEqual(
      new NoRouteError('No eligible payment asset is configured'),
    )
    expect(balance).toHaveBeenCalledOnce()
    expect(quote).not.toHaveBeenCalled()
  })

  test('reports empty source balances', async () => {
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => client,
      balance: () => 0n,
    })
    await expect(source.prepare(requirement, context)).rejects.toStrictEqual(
      new InsufficientFundsError('No configured payment asset has a balance'),
    )
  })

  test('serializes preparations for one account and avoids duplicate acquisition', async () => {
    let funded = false
    const execute = vi.fn(async () => {
      funded = true
      return undefined
    })
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route({ execute })],
      client: () => client,
      balance: ({ token }) =>
        token.address === targetAddress && funded
          ? 100n
          : token.address === targetAddress
            ? 0n
            : 1_000n,
    })
    await Promise.all([source.prepare(requirement, context), source.prepare(requirement, context)])
    expect(execute).toHaveBeenCalledTimes(1)
  })

  test.each([
    {
      name: 'serializes one account across address case',
      accounts: [payer, payer.toLowerCase()],
      running: 1,
    },
    { name: 'runs different accounts concurrently', accounts: [account, payer], running: 2 },
  ])('$name', async ({ accounts, running }) => {
    const pending = [...accounts]
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const reads: Address[] = []
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => ({ account: { address: pending.shift() } }) as unknown as EvmClient,
      balance: async ({ account }) => {
        reads.push(account)
        await gate
        return 100n
      },
    })

    const preparations = [
      source.prepare(requirement, context),
      source.prepare(requirement, context),
    ]
    await new Promise((resolve) => setTimeout(resolve))
    expect(reads).toHaveLength(running)
    release()
    await Promise.all(preparations)
    expect(reads).toEqual(accounts)
  })

  test('keeps later acquisitions queued after an earlier one finishes', async () => {
    const releases: (() => void)[] = []
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => client,
      balance: async () => {
        await new Promise<void>((resolve) => releases.push(resolve))
        return 100n
      },
    })
    const settle = () => new Promise((resolve) => setTimeout(resolve))

    const first = source.prepare(requirement, context)
    const second = source.prepare(requirement, context)
    await settle()
    releases[0]?.()
    await first
    await settle()
    const third = source.prepare(requirement, context)
    await settle()
    expect(releases).toHaveLength(2)
    releases[1]?.()
    await second
    await settle()
    expect(releases).toHaveLength(3)
    releases[2]?.()
    await third
  })

  test.each([
    'solana:mainnet',
    'xeip155:8453',
    'eip155:8453x',
    'eip155:0',
    'eip155:9007199254740992',
  ])('ignores unsupported payment network %s', async (network) => {
    const source = evmFund({
      outputs: [target, tokenOnInvalidChains],
      inputs: [usdc],
      routes: [route()],
      client: () => client,
      balance: () => 100n,
    })
    const unsupported = { ...requirement, network }

    expect(await source.resolve?.(unsupported)).toBeUndefined()
    await expect(source.prepare(unsupported, context)).rejects.toThrow(
      'payment token is not configured',
    )
  })

  test('ignores unknown tokens and token definitions without the target chain', async () => {
    const source = evmFund({
      outputs: [target, tokenOnAnotherChain],
      inputs: [usdc],
      routes: [route()],
      client: () => client,
      balance: () => 100n,
    })

    expect(
      await source.resolve?.({
        ...requirement,
        asset: '0x00000000000000000000000000000000000000ff',
      }),
    ).toBeUndefined()
  })

  test('omits currency when token metadata has none', async () => {
    const source = evmFund({
      outputs: [tokenWithoutCurrency],
      inputs: [usdc],
      routes: [route()],
      client: () => client,
      balance: () => 100n,
    })

    const resolved = await source.resolve?.({
      ...requirement,
      asset: tokenWithoutCurrencyAddress,
    })

    expect(resolved).not.toHaveProperty('currency')
  })

  test('requires a configured client and account', async () => {
    const withoutClient = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => undefined,
      balance: () => 100n,
    })
    const withoutAccount = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => ({ account: undefined }) as unknown as EvmClient,
      balance: () => 100n,
    })

    await expect(withoutClient.prepare(requirement, context)).rejects.toThrow('No Viem client')
    await expect(withoutAccount.prepare(requirement, context)).rejects.toThrow('account address')
  })

  test('uses an explicit account and Viem balanceOf by default', async () => {
    vi.mocked(readContract).mockResolvedValueOnce(100n)
    const viemClient = { account: undefined } as unknown as EvmClient
    const source = evmFund({
      account,
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => viemClient,
    })

    await expect(source.prepare(requirement, context)).resolves.toMatchObject({
      funding: { status: 'available' },
    })
    expect(readContract).toHaveBeenCalledExactlyOnceWith(viemClient, {
      abi: erc20Abi,
      address: targetAddress,
      functionName: 'balanceOf',
      args: [account],
    })
  })

  test('allows cross-currency acquisition when configured', async () => {
    let funded = false
    const source = evmFund({
      outputs: [target],
      inputs: [target, eurc],
      routes: [
        route({
          execute: () => {
            funded = true
            return undefined
          },
        }),
      ],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
    })

    await expect(source.prepare(requirement, crossCurrencyContext)).resolves.toMatchObject({
      funding: { assetIn: eurcAddress, status: 'acquired' },
    })
  })

  test.each([
    { name: 'declined', quote: () => undefined },
    { name: 'zero', quote: () => ({ amountIn: 0n }) },
    { name: 'expired', quote: () => ({ amountIn: 50n, expiresAt: 1 }) },
    { name: 'unaffordable', quote: () => ({ amountIn: 2_000n }) },
  ])('rejects a $name route quote without a failure cause', async ({ quote }) => {
    const execute = vi.fn()
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route({ quote, execute })],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? 0n : 1_000n),
    })

    const preparation = source.prepare(requirement, context)
    await expect(preparation).rejects.toStrictEqual(
      new NoRouteError('No trusted route can acquire the required payment asset'),
    )
    await expect(preparation).rejects.toHaveProperty('cause', undefined)
    expect(execute).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'one below', balance: 50n, status: 'rejected', executed: [] },
    { name: 'equal to', balance: 51n, status: 'fulfilled', executed: [51n] },
    { name: 'one above', balance: 52n, status: 'fulfilled', executed: [51n] },
  ])(
    'uses a quote when the input balance is $name its slippage-adjusted maximum',
    async ({ balance, status, executed }) => {
      let funded = false
      const execute = vi.fn((_request: EvmExecuteRequest) => {
        funded = true
        return undefined
      })
      const source = evmFund({
        outputs: [target],
        inputs: [usdc],
        routes: [route({ quote: () => ({ amountIn: 50n }), execute })],
        client: () => client,
        balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : balance),
      })

      const [result] = await Promise.allSettled([source.prepare(requirement, context)])

      expect(result.status).toBe(status)
      expect(execute.mock.calls.map(([request]) => request.maxAmountIn)).toEqual(executed)
    },
  )

  test.each([
    {
      name: 'a quote expiring before the policy deadline',
      quote: { amountIn: 50n, expiresAt: 1_767_225_610 },
      deadline: 1_767_225_610,
    },
    {
      name: 'the policy deadline before quote expiry',
      quote: { amountIn: 50n, expiresAt: 1_767_225_700 },
      deadline: 1_767_225_660,
    },
    {
      name: 'the policy deadline without quote expiry',
      quote: { amountIn: 50n },
      deadline: 1_767_225_660,
    },
  ])('applies route safety settings from policy with $name', async ({ quote, deadline }) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    let funded = false
    const execute = vi.fn(() => {
      funded = true
      return undefined
    })
    const quoteRoute = vi.fn(() => quote)
    const source = evmFund({
      outputs: [target],
      inputs: [usdc],
      routes: [route({ execute, quote: quoteRoute })],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
    })

    await source.prepare(requirement, {
      signal,
      policy: { ...context.policy, deadlineSeconds: 60, maxSlippageBps: 500 },
    })

    expect(quoteRoute).toHaveBeenCalledWith(
      expect.objectContaining({ deadline: 1_767_225_660, maxSlippageBps: 500 }),
    )
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ deadline, maxAmountIn: 53n, maxSlippageBps: 500, quote }),
    )
    vi.useRealTimers()
  })

  test.each([
    [[usdc, dai], 50n, 40n, daiAddress],
    [[usdc, dai], 40n, 50_000_000_000_001n, usdcAddress],
    [[usdc, dai], 50n, 50_000_000_000_000n, usdcAddress],
    [[usdc, eurc], 50n, 40n, usdcAddress],
  ] as const)(
    'sorts comparable route candidates %#',
    async (payWith, firstAmount, secondAmount, selectedAddress) => {
      let funded = false
      const execute = vi.fn(() => {
        funded = true
        return undefined
      })
      const source = evmFund({
        outputs: [target],
        inputs: payWith,
        routes: [
          route({
            execute,
            quote: ({ tokenIn }) => ({
              amountIn: tokenIn.address === usdcAddress ? firstAmount : secondAmount,
            }),
          }),
        ],
        client: () => client,
        balance: ({ token }) =>
          token.address === targetAddress ? (funded ? 100n : 0n) : 10n ** 30n,
      })

      const result = await source.prepare(requirement, crossCurrencyContext)

      expect(result?.funding?.assetIn).toBe(selectedAddress)
    },
  )

  test.each([
    [{ outputs: [] }, 'At least one payment token'],
    [{ inputs: [] }, 'At least one source token'],
    [{ routes: [] }, 'At least one trusted route'],
    [{ concurrency: 0 }, 'concurrency must be a positive integer'],
    [{ concurrency: 1.5 }, 'concurrency must be a positive integer'],
    [{ timeoutMs: 0 }, 'timeoutMs must be a positive number'],
  ])('validates option %#', (overrides, message) => {
    expect(() =>
      evmFund({
        outputs: [target],
        inputs: [usdc],
        routes: [route()],
        client: () => client,
        ...overrides,
      }),
    ).toThrow(FundingError)
    expect(() =>
      evmFund({
        outputs: [target],
        inputs: [usdc],
        routes: [route()],
        client: () => client,
        ...overrides,
      }),
    ).toThrow(message)
  })

  test('rejects token metadata with unsafe decimals', () => {
    const invalid = defineToken({
      addresses: { 8453: targetAddress },
      currency: 'USD',
      decimals: 256,
      symbol: 'INVALID',
    })
    expect(() =>
      evmFund({
        outputs: [invalid],
        inputs: [usdc],
        routes: [route()],
        client: () => client,
      }),
    ).toThrow('Token decimals must be an integer')
  })
})
