import fc from 'fast-check'
import { type Address, encodeFunctionData, encodeFunctionResult, erc20Abi, getAddress } from 'viem'
import { defineToken, type Token } from 'viem/tokens'
import { describe, expect, test, vi } from 'vitest'
import {
  FundingError,
  FundingLimitError,
  FundingRecoveryError,
  InsufficientFundsError,
  InvalidConfigurationError,
  NoRouteError,
} from '../core/errors.js'
import type {
  EvmClient,
  EvmExecuteRequest,
  EvmFunderOptions,
  EvmQuoteRequest,
  EvmRoute,
  EvmToken,
} from '../interfaces/evm.js'
import type { FundContext } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import { evmFunder, evmRoute } from './evm.js'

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
const operationId = 'attempt-1'
const context: FundContext = {
  operationId,
  signal,
  policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineMs: 30_000 },
}
const crossCurrencyContext: FundContext = {
  ...context,
  policy: { ...context.policy, sameCurrencyOnly: false },
}

const shortfall =
  'Route completed without acquiring the required payment balance; reconcile operation attempt-1 before retrying'

function invalidConfiguration(message: string): InvalidConfigurationError {
  return new InvalidConfigurationError(message)
}

test('links the request signal to EVM execution', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  let observed: unknown
  const funder = evmFunder({
    outputs: [target],
    inputs: [usdc],
    client: () => client,
    balance: ({ token }) => (token.address === targetAddress ? 0n : 1000n),
    routes: [
      route({
        execute: ({ signal }) => {
          controller.abort(reason)
          observed = signal.aborted && signal.reason
        },
      }),
    ],
  })
  await expect(
    funder.prepare(requirement, { ...context, signal: controller.signal }),
  ).rejects.toStrictEqual(
    new FundingRecoveryError(operationId, {
      cause: reason,
      message:
        'EVM funding stopped after route execution started; reconcile operation attempt-1 before retrying',
    }),
  )
  expect(observed).toBe(reason)
})

test('keeps the account locked until a cancelled route settles', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  let held = 0n
  let settle = () => {}
  const execute = vi.fn(
    () =>
      new Promise<undefined>((resolve) => {
        settle = () => {
          held = 100n
          resolve(undefined)
        }
      }),
  )
  const funder = evmFunder({
    outputs: [target],
    inputs: [usdc],
    client: () => client,
    balance: ({ token }) => (token.address === targetAddress ? held : 1000n),
    routes: [route({ execute })],
  })
  const first = funder.prepare(requirement, { ...context, signal: controller.signal })
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce())
  const queued = funder.prepare(requirement, context)
  controller.abort(reason)

  await expect(first).rejects.toBeInstanceOf(FundingRecoveryError)
  await new Promise((resolve) => setImmediate(resolve))
  expect(execute).toHaveBeenCalledOnce()
  settle()
  await expect(queued).resolves.toMatchObject({ funding: { status: 'available' } })
  expect(execute).toHaveBeenCalledOnce()
})

test('releases the account lock when a payment is cancelled before route execution', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  let held = 0n
  let quoted = () => {}
  const quoting = new Promise<void>((resolve) => {
    quoted = resolve
  })
  const quote = vi
    .fn()
    .mockImplementationOnce(() => {
      quoted()
      return new Promise(() => undefined)
    })
    .mockReturnValue({ amountIn: 50n })
  const execute = vi.fn(() => {
    held = 100n
    return undefined
  })
  const funder = evmFunder({
    outputs: [target],
    inputs: [usdc],
    client: () => client,
    balance: ({ token }) => (token.address === targetAddress ? held : 1000n),
    routes: [route({ quote, execute })],
  })
  const first = funder.prepare(requirement, { ...context, signal: controller.signal })
  await quoting
  const queued = funder.prepare(requirement, context)
  controller.abort(reason)

  await expect(first).rejects.toBe(reason)
  // The first payment's quote never settles; only the released lock lets this one run.
  await expect(queued).resolves.toMatchObject({ funding: { status: 'acquired' } })
  expect(execute).toHaveBeenCalledOnce()
})

test('releases the account lock when a payment is cancelled while reading a balance', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  let held = 0n
  let reading = () => {}
  const read = new Promise<void>((resolve) => {
    reading = resolve
  })
  const balance = vi
    .fn<NonNullable<EvmFunderOptions['balance']>>()
    .mockImplementationOnce(() => {
      reading()
      return new Promise<bigint>(() => undefined)
    })
    .mockImplementation(({ token }) => (token.address === targetAddress ? held : 1000n))
  const funder = evmFunder({
    outputs: [target],
    inputs: [usdc],
    client: () => client,
    balance,
    routes: [
      route({
        execute: () => {
          held = 100n
          return undefined
        },
      }),
    ],
  })
  const first = funder.prepare(requirement, { ...context, signal: controller.signal })
  await read
  const queued = funder.prepare(requirement, context)
  controller.abort(reason)

  await expect(first).rejects.toBe(reason)
  // The first payment's balance read never settles; only the released lock lets this one run.
  await expect(queued).resolves.toMatchObject({ funding: { status: 'acquired' } })
})

test('reads no balance for a payment cancelled while queued behind the account lock', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  let held = 0n
  let settle = () => {}
  const execute = vi.fn(
    () =>
      new Promise<undefined>((resolve) => {
        settle = () => {
          held = 100n
          resolve(undefined)
        }
      }),
  )
  const balance = vi.fn(({ token }: Readonly<{ token: EvmToken }>) =>
    token.address === targetAddress ? held : 1000n,
  )
  const funder = evmFunder({
    outputs: [target],
    inputs: [usdc],
    client: () => client,
    balance,
    routes: [route({ execute })],
  })
  const first = funder.prepare(requirement, context)
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce())
  const queued = funder.prepare(requirement, { ...context, signal: controller.signal })
  // Let the queued payment reach the account lock before cancelling it.
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort(reason)
  await expect(queued).rejects.toBe(reason)
  const reads = balance.mock.calls.length

  settle()
  await expect(first).resolves.toMatchObject({ funding: { status: 'acquired' } })
  await new Promise((resolve) => setImmediate(resolve))
  // Only the first payment's verification read: the cancelled one stops once it gets the lock.
  expect(balance).toHaveBeenCalledTimes(reads + 1)
})

test('does not execute a route for a payment cancelled after its quotes settle', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  const execute = vi.fn()
  let quoted = false
  const now = Date.now.bind(Date)
  // The deadline check after quote selection is the last step before execution.
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
    if (quoted) controller.abort(reason)
    return now()
  })
  try {
    const funder = evmFunder({
      outputs: [target],
      inputs: [usdc],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? 0n : 1000n),
      routes: [
        route({
          quote: () => {
            quoted = true
            return { amountIn: 50n }
          },
          execute,
        }),
      ],
    })
    await expect(
      funder.prepare(requirement, { ...context, signal: controller.signal }),
    ).rejects.toBe(reason)
    await new Promise((resolve) => setImmediate(resolve))
    expect(execute).not.toHaveBeenCalled()
  } finally {
    clock.mockRestore()
  }
})

test('cancels EVM quotes before submission', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  const execute = vi.fn()
  const funder = evmFunder({
    outputs: [target],
    inputs: [usdc],
    client: () => client,
    balance: ({ token }) => (token.address === targetAddress ? 0n : 1000n),
    routes: [
      route({
        quote: async ({ signal }) => {
          controller.abort(reason)
          expect(signal.aborted).toBe(true)
          return { amountIn: 50n }
        },
        execute,
      }),
    ],
  })
  await expect(funder.prepare(requirement, { ...context, signal: controller.signal })).rejects.toBe(
    reason,
  )
  expect(execute).not.toHaveBeenCalled()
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
  const funder = evmFunder({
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

describe('evmFunder', () => {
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
    const funder = evmFunder({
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
      funding: { input: { asset: usdcAddress, quotedAmount: 50n } },
    })
  })

  test('fails when a source balance cannot be read', async () => {
    const error = new Error('rpc down')
    const quote = vi.fn()
    const funder = evmFunder({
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
    const funder = evmFunder({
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
      funding: { input: { asset: selected } },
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
        // Every same-currency quote stays below par for this amount.
        const amount = 2_000_000_000n
        let funded = false
        const execute = vi.fn((_request: EvmExecuteRequest) => {
          funded = true
          return undefined
        })
        const source = evmFunder({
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
            token.address === targetAddress ? (funded ? amount : 0n) : 10n ** 30n,
        })

        await expect(
          source.prepare({ ...requirement, amount }, crossCurrencyContext),
        ).resolves.toMatchObject({
          funding: {
            route: `route-${best.route}`,
            input: { asset: best.token.addresses[8453], quotedAmount: best.amountIn },
          },
        })
        expect(execute).toHaveBeenCalledOnce()
        expect(execute.mock.calls[0]?.[0].maxAmountIn).toBe(
          (best.amountIn * 10_100n + 9_999n) / 10_000n,
        )
      }),
      { numRuns: 100 },
    )
  })

  test('enriches payment metadata from Viem tokens', async () => {
    const source = evmFunder({
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => client,
      balance: () => 100n,
    })
    expect(source.name).toBe('evm')
    expect(source.enforcesFundingSpend).toBe(true)
    expect(await source.resolve?.(requirement)).toMatchObject({
      requirement: { currency: 'USD', decimals: 6 },
      trusted: ['currency', 'decimals'],
    })
  })

  test('uses an existing target balance without a route transaction', async () => {
    const execute = vi.fn(() => undefined)
    const source = evmFunder({
      outputs: [target],
      inputs: [usdc],
      routes: [route({ execute })],
      client: () => client,
      balance: () => 100n,
    })
    await expect(source.prepare(requirement, context)).resolves.toStrictEqual({
      funding: { status: 'available', network: 'eip155:8453', asset: targetAddress, amount: 100n },
    })
    expect(execute).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'actual spend and a reference', reported: { amountIn: 51n, reference: '0xtx' } },
    { name: 'only a reference', reported: { reference: '0xtx' } },
    { name: 'nothing', reported: undefined },
  ])('quotes exact output, executes a trusted route, and reports $name', async ({ reported }) => {
    let funded = false
    const execute = vi.fn(() => {
      funded = true
      return reported
    })
    const source = evmFunder({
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
    expect(result).toStrictEqual({
      funding: {
        status: 'acquired',
        route: 'dex',
        input: {
          network: 'eip155:8453',
          asset: usdcAddress,
          quotedAmount: 50n,
          ...(reported?.amountIn === undefined ? {} : { amount: 51n }),
        },
        output: { network: 'eip155:8453', asset: targetAddress, amount: 100n },
        ...(reported?.reference === undefined ? {} : { reference: '0xtx' }),
      },
    })
  })

  test.each([
    { name: 'the client account', overrides: {}, payer: account },
    { name: 'a configured account', overrides: { account: payer }, payer },
  ])(
    'passes $name and the operation ID to route quotes and execution',
    async ({ overrides, payer: expected }) => {
      let funded = false
      const quote = vi.fn((_request: EvmQuoteRequest) => ({ amountIn: 50n }))
      const execute = vi.fn((_request: EvmExecuteRequest) => {
        funded = true
        return undefined
      })
      const source = evmFunder({
        outputs: [target],
        inputs: [usdc],
        routes: [route({ quote, execute })],
        client: () => client,
        balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
        ...overrides,
      })
      await source.prepare(requirement, { ...context, operationId: 'attempt-2' })
      for (const mock of [quote, execute])
        expect(mock).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ account: expected, operationId: 'attempt-2' }),
        )
    },
  )

  test.each([
    { name: 'another account', overrides: {}, signer: payer },
    { name: 'the client account', overrides: { account: payer }, signer: account },
    { name: 'a non-EVM payer', overrides: {}, signer: 'payer' },
  ])('rejects a payment signed by $name before any balance read', async ({ overrides, signer }) => {
    const quote = vi.fn()
    const balance = vi.fn(() => 0n)
    const source = evmFunder({
      outputs: [target],
      inputs: [usdc],
      routes: [route({ quote })],
      client: () => client,
      balance,
      ...overrides,
    })
    await expect(source.prepare(requirement, { ...context, payer: signer })).rejects.toStrictEqual(
      invalidConfiguration('EVM funding account is not the payer'),
    )
    expect(balance).not.toHaveBeenCalled()
    expect(quote).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'the client account', overrides: {}, signer: account },
    {
      name: 'a configured account in lowercase',
      overrides: { account: payer },
      signer: payer.toLowerCase(),
    },
  ])('funds a payment signed by $name', async ({ overrides, signer }) => {
    const source = evmFunder({
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => client,
      balance: () => 1_000n,
      ...overrides,
    })
    await expect(source.prepare(requirement, { ...context, payer: signer })).resolves.toMatchObject(
      { funding: { status: 'available' } },
    )
  })

  test('isolates route failures and uses another valid quote', async () => {
    let funded = false
    const execute = vi.fn(() => {
      funded = true
      return undefined
    })
    const source = evmFunder({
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
    const source = evmFunder({
      outputs: [target],
      inputs: [usdc],
      routes: [route({ quote: () => Promise.reject(cause) })],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? 0n : 1_000n),
    })

    await expect(source.prepare(requirement, context)).rejects.toStrictEqual(
      new NoRouteError('No trusted route can acquire the required payment asset', { cause }),
    )
  })

  test('collects multiple route quote failures', async () => {
    const failures = [new Error('one'), new Error('two')]
    const source = evmFunder({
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
    expect(error).toStrictEqual(
      new NoRouteError('No trusted route can acquire the required payment asset', {
        cause: new AggregateError(failures, 'Route quote failures'),
      }),
    )
    expect((error as Error).cause).toBeInstanceOf(AggregateError)
  })

  test('reports a timed-out route quote as the failure cause', async () => {
    vi.useFakeTimers()
    const execute = vi.fn()
    const source = evmFunder({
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
    const source = evmFunder({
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
    await expect(preparation).rejects.toStrictEqual(
      new FundingRecoveryError(operationId, { message: shortfall }),
    )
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
    const source = evmFunder({
      outputs: [target],
      inputs: [usdc],
      routes: [
        route({
          name: 'expiring',
          execute: expiredExecute,
          quote: () => ({ amountIn: 1n, expiresAt: 1_767_225_601_000 }),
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
    const source = evmFunder({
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
    const source = evmFunder({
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
      ...context,
      policy: { ...context.policy, deadlineMs: 1_000 },
    })
    const rejection = expect(preparation).rejects.toStrictEqual(
      new FundingError('EVM funding deadline expired before route execution'),
    )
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
    const source = evmFunder({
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
    const source = evmFunder({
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
      requirement: { asset: targetAddress, currency: 'USD', decimals: 6 },
    })
    await expect(source.prepare(requirement, context)).resolves.toMatchObject({
      funding: { input: { asset: usdcAddress }, route: 'dex' },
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
    const source = evmFunder({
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
    const source = evmFunder({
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

  const unreadable = new Error('rpc down')

  test.each([
    {
      name: 'a route that does not deliver the target balance',
      reported: undefined,
      funded: 99n,
      expected: new FundingRecoveryError(operationId, { message: shortfall }),
    },
    {
      name: 'a referenced route that does not deliver the target balance',
      reported: { reference: '0xtx' },
      funded: 99n,
      expected: new FundingRecoveryError(operationId, { message: shortfall, reference: '0xtx' }),
    },
    {
      name: 'an unreadable balance after execution',
      reported: { reference: '0xtx' },
      funded: unreadable,
      expected: new FundingRecoveryError(operationId, { cause: unreadable, reference: '0xtx' }),
    },
  ])('requires recovery after $name', async ({ reported, funded, expected }) => {
    let executed = false
    const source = evmFunder({
      outputs: [target],
      inputs: [usdc],
      routes: [
        route({
          execute: () => {
            executed = true
            return reported
          },
        }),
      ],
      client: () => client,
      balance: ({ token }) => {
        if (token.address !== targetAddress) return 1_000n
        if (!executed) return 0n
        if (typeof funded === 'bigint') return funded
        throw funded
      },
    })
    await expect(source.prepare(requirement, context)).rejects.toStrictEqual(expected)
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
      name: 'sources without the target chain',
      outputs: [target],
      inputs: [tokenOnAnotherChain],
      asset: targetAddress,
      fundContext: crossCurrencyContext,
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
    const source = evmFunder({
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
    const source = evmFunder({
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
    const source = evmFunder({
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
    const source = evmFunder({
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
    const source = evmFunder({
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
    'eip155:08453',
    'eip155:',
    'eip155:-1',
    'eip155:0',
    'eip155:9007199254740992',
  ])('ignores unsupported payment network %s', async (network) => {
    const source = evmFunder({
      outputs: [target, tokenOnInvalidChains],
      inputs: [usdc],
      routes: [route()],
      client: () => client,
      balance: () => 100n,
    })
    const unsupported = { ...requirement, network }

    expect(await source.resolve?.(unsupported)).toBeUndefined()
    await expect(source.prepare(unsupported, context)).rejects.toStrictEqual(
      invalidConfiguration('EVM payment token is not configured'),
    )
  })

  test.each([
    { name: 'lowercase', asset: payer.toLowerCase(), resolved: true },
    { name: 'uppercase hex', asset: `0x${payer.slice(2).toUpperCase()}`, resolved: true },
    { name: 'an uppercase prefix', asset: `0X${payer.slice(2)}`, resolved: false },
    { name: 'a different address', asset: account, resolved: false },
  ])(
    'matches a payment asset with $name case-insensitively as an EVM address',
    async ({ asset, resolved }) => {
      const output = defineToken({ addresses: { 8453: payer }, currency: 'USD', decimals: 6 })
      const source = evmFunder({
        outputs: [output],
        inputs: [usdc],
        routes: [route()],
        client: () => client,
        balance: () => 100n,
      })
      expect(await source.resolve?.({ ...requirement, asset })).toStrictEqual(
        resolved
          ? {
              requirement: {
                ...requirement,
                asset: getAddress(payer),
                currency: 'USD',
                decimals: 6,
              },
              trusted: ['currency', 'decimals'],
            }
          : undefined,
      )
    },
  )

  test('ignores unknown tokens and token definitions without the target chain', async () => {
    const source = evmFunder({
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

  test.each([
    { name: 'omits currency', currency: undefined },
    { name: 'keeps an untrusted server currency', currency: 'USD' },
  ])(
    '$name and vouches only for decimals when token metadata has no currency',
    async ({ currency }) => {
      const source = evmFunder({
        outputs: [tokenWithoutCurrency],
        inputs: [usdc],
        routes: [route()],
        client: () => client,
        balance: () => 100n,
      })

      const resolved = await source.resolve?.({
        ...requirement,
        asset: tokenWithoutCurrencyAddress,
        currency,
      })

      expect(resolved).toStrictEqual({
        requirement: {
          ...requirement,
          asset: tokenWithoutCurrencyAddress,
          currency,
          decimals: 6,
        },
        trusted: ['decimals'],
      })
    },
  )

  test('requires a configured client and account', async () => {
    const withoutClient = evmFunder({
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => undefined,
      balance: () => 100n,
    })
    const withoutAccount = evmFunder({
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => ({ account: undefined }) as unknown as EvmClient,
      balance: () => 100n,
    })

    await expect(withoutClient.prepare(requirement, context)).rejects.toStrictEqual(
      invalidConfiguration('No Viem client configured for chain 8453'),
    )
    await expect(withoutAccount.prepare(requirement, context)).rejects.toStrictEqual(
      invalidConfiguration('An EVM account address is required'),
    )
  })

  test('uses an explicit account and reads balanceOf without a sender by default', async () => {
    const request = vi.fn(async () =>
      encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 100n }),
    )
    const viemClient = { account: undefined, request } as unknown as EvmClient
    const source = evmFunder({
      account,
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => viemClient,
    })

    await expect(source.prepare(requirement, context)).resolves.toMatchObject({
      funding: { status: 'available' },
    })
    // A bare eth_call: an unpublished access key fails a call it sends with KeyNotFound.
    expect(request).toHaveBeenCalledExactlyOnceWith({
      method: 'eth_call',
      params: [
        {
          to: targetAddress,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [account] }),
        },
        'latest',
      ],
    })
  })

  test('applies no same-currency price bound between tokens without a currency', async () => {
    let funded = false
    const source = evmFunder({
      outputs: [defineToken({ addresses: { 8453: targetAddress }, decimals: 6, symbol: 'T' })],
      inputs: [tokenWithoutCurrency],
      routes: [
        route({
          quote: () => ({ amountIn: 150n }),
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
      funding: {
        input: { asset: tokenWithoutCurrencyAddress, quotedAmount: 150n },
        status: 'acquired',
      },
    })
  })

  test('rejects a route quote that expires at the moment it is checked', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
      const execute = vi.fn()
      const source = evmFunder({
        outputs: [target],
        inputs: [usdc],
        routes: [route({ quote: () => ({ amountIn: 50n, expiresAt: Date.now() }), execute })],
        client: () => client,
        balance: ({ token }) => (token.address === targetAddress ? 0n : 60n),
      })
      await expect(source.prepare(requirement, context)).rejects.toStrictEqual(
        new NoRouteError('No trusted route can acquire the required payment asset'),
      )
      expect(execute).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  test('allows cross-currency acquisition when configured', async () => {
    let funded = false
    const source = evmFunder({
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
      funding: { input: { asset: eurcAddress }, status: 'acquired' },
    })
  })

  test.each([
    { name: 'declined', quote: () => undefined },
    { name: 'zero', quote: () => ({ amountIn: 0n }) },
    { name: 'expired', quote: () => ({ amountIn: 50n, expiresAt: 1 }) },
    { name: 'unaffordable', quote: () => ({ amountIn: 99n }) },
  ])('rejects a $name route quote without a failure cause', async ({ quote }) => {
    const execute = vi.fn()
    const source = evmFunder({
      outputs: [target],
      inputs: [usdc],
      routes: [route({ quote, execute })],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? 0n : 60n),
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
      const source = evmFunder({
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
      quote: { amountIn: 50n, expiresAt: 1_767_225_610_000 },
      deadlineAt: 1_767_225_610_000,
    },
    {
      name: 'the policy deadline before quote expiry',
      quote: { amountIn: 50n, expiresAt: 1_767_225_700_000 },
      deadlineAt: 1_767_225_660_000,
    },
    {
      name: 'the policy deadline without quote expiry',
      quote: { amountIn: 50n },
      deadlineAt: 1_767_225_660_000,
    },
  ])('applies route safety settings from policy with $name', async ({ quote, deadlineAt }) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    let funded = false
    const execute = vi.fn(() => {
      funded = true
      return undefined
    })
    const quoteRoute = vi.fn(() => quote)
    const source = evmFunder({
      outputs: [target],
      inputs: [usdc],
      routes: [route({ execute, quote: quoteRoute })],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
    })

    await source.prepare(requirement, {
      ...context,
      policy: { ...context.policy, deadlineMs: 60_000, maxSlippageBps: 500 },
    })

    expect(quoteRoute).toHaveBeenCalledWith(
      expect.objectContaining({ deadlineAt: 1_767_225_660_000, maxSlippageBps: 500 }),
    )
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ deadlineAt, maxAmountIn: 53n, maxSlippageBps: 500, quote }),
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
      const source = evmFunder({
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

      expect(result?.funding).toMatchObject({ input: { asset: selectedAddress } })
    },
  )

  const token = (decimals: number, address: string = targetAddress) =>
    defineToken({ addresses: { 8453: address as Address }, decimals })
  const decimalsMessage = 'Token decimals must be an integer from 0 to 255'
  const addressMessage = 'Token addresses must be EVM addresses'

  test.each<Readonly<{ name: string; overrides: Partial<EvmFunderOptions>; message: string }>>([
    {
      name: 'no outputs',
      overrides: { outputs: [] },
      message: 'At least one payment token is required',
    },
    {
      name: 'no inputs',
      overrides: { inputs: [] },
      message: 'At least one source token is required',
    },
    {
      name: 'no routes',
      overrides: { routes: [] },
      message: 'At least one trusted route is required',
    },
    {
      name: 'zero concurrency',
      overrides: { concurrency: 0 },
      message: 'concurrency must be a positive integer',
    },
    {
      name: 'fractional concurrency',
      overrides: { concurrency: 1.5 },
      message: 'concurrency must be a positive integer',
    },
    {
      name: 'zero timeout',
      overrides: { timeoutMs: 0 },
      message: 'timeoutMs must be a positive number',
    },
    {
      name: 'output decimals above 255',
      overrides: { outputs: [token(256)] },
      message: decimalsMessage,
    },
    {
      name: 'negative input decimals',
      overrides: { inputs: [token(-1)] },
      message: decimalsMessage,
    },
    {
      name: 'fractional input decimals',
      overrides: { inputs: [token(1.5)] },
      message: decimalsMessage,
    },
    {
      name: 'a short output address',
      overrides: { outputs: [token(6, '0x01')] },
      message: addressMessage,
    },
    {
      name: 'an uppercase-prefixed input address',
      overrides: { inputs: [token(6, `0X${'0'.repeat(40)}`)] },
      message: addressMessage,
    },
    {
      name: 'one invalid address among valid ones',
      overrides: {
        inputs: [defineToken({ addresses: { 8453: usdcAddress, 1: '0x01' }, decimals: 6 })],
      },
      message: addressMessage,
    },
  ])('rejects options with $name', ({ overrides, message }) => {
    expect(() =>
      evmFunder({
        outputs: [target],
        inputs: [usdc],
        routes: [route()],
        client: () => client,
        ...overrides,
      }),
    ).toThrow(invalidConfiguration(message))
  })

  test.each([0, 255])('accepts token decimals at the bound %i', (decimals) => {
    expect(() =>
      evmFunder({
        outputs: [token(decimals)],
        inputs: [token(decimals, usdcAddress)],
        routes: [route()],
        client: () => client,
      }),
    ).not.toThrow()
  })
})

describe('evmRoute', () => {
  const valid: EvmRoute = {
    name: 'dex',
    quote: () => undefined,
    execute: () => undefined,
  }

  test.each<
    Readonly<{ name: string; route: Partial<Record<keyof EvmRoute, unknown>>; message: string }>
  >([
    {
      name: 'an empty name',
      route: { ...valid, name: '' },
      message: 'EVM route name must be a non-empty string',
    },
    {
      name: 'a blank name',
      route: { ...valid, name: ' ' },
      message: 'EVM route name must be a non-empty string',
    },
    {
      name: 'a missing name',
      route: { ...valid, name: undefined },
      message: 'EVM route name must be a non-empty string',
    },
    {
      name: 'an unknown execution mode',
      route: { ...valid, executionMode: 'provider_managed' },
      message: 'EVM route executionMode must be bounded or providerManaged',
    },
    {
      name: 'the renamed provider-managed execution mode',
      route: { ...valid, executionMode: 'provider-managed' },
      message: "EVM route executionMode 'provider-managed' was renamed 'providerManaged'",
    },
    {
      name: 'a missing quote',
      route: { ...valid, quote: undefined },
      message: 'EVM route quote and execute must be functions',
    },
    {
      name: 'a missing execute',
      route: { ...valid, execute: undefined },
      message: 'EVM route quote and execute must be functions',
    },
  ])('rejects a route with $name', ({ route: invalid, message }) => {
    expect(() => evmRoute(invalid as EvmRoute)).toThrow(invalidConfiguration(message))
  })

  test.each([
    { name: 'defaults to bounded execution', executionMode: undefined, expected: 'bounded' },
    { name: 'keeps bounded execution', executionMode: 'bounded' as const, expected: 'bounded' },
    {
      name: 'keeps provider-managed execution',
      executionMode: 'providerManaged' as const,
      expected: 'providerManaged',
    },
  ])('$name in a frozen snapshot of only route fields', async ({ executionMode, expected }) => {
    const request = {} as EvmExecuteRequest
    const owner = {
      ...valid,
      ...(executionMode ? { executionMode } : {}),
      extra: 'kept private',
      quote(this: unknown, received: EvmQuoteRequest) {
        return this === owner && received === request ? { amountIn: 1n } : undefined
      },
      execute(this: unknown, received: EvmExecuteRequest) {
        return this === owner && received === request ? { reference: 'bound' } : undefined
      },
    }
    const snapshot = evmRoute(owner)
    expect(Object.keys(snapshot).sort()).toEqual(['execute', 'executionMode', 'name', 'quote'])
    expect(snapshot).toMatchObject({ name: 'dex', executionMode: expected })
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(await snapshot.quote(request)).toStrictEqual({ amountIn: 1n })
    expect(await snapshot.execute(request)).toStrictEqual({ reference: 'bound' })
  })
})

describe('evmFunder funding bounds', () => {
  function funder(
    overrides: Partial<EvmFunderOptions> & Readonly<{ funded?: () => boolean }> = {},
  ) {
    return evmFunder({
      outputs: [target],
      inputs: [usdc],
      routes: [route()],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? 0n : 10n ** 30n),
      ...overrides,
    })
  }

  test.each([
    { name: 'a same-currency quote at par', token: usdc, amountIn: 100n, maxAmountIn: 101n },
    {
      name: 'a same-currency quote above par within slippage, clamped to par plus slippage',
      token: usdc,
      amountIn: 101n,
      maxAmountIn: 101n,
    },
    {
      name: 'a same-currency quote above par plus slippage',
      token: usdc,
      amountIn: 102n,
      maxAmountIn: undefined,
    },
    {
      name: 'a tenfold same-currency quote',
      token: usdc,
      amountIn: 1_000n,
      maxAmountIn: undefined,
    },
    {
      name: 'an 18-decimal quote at par',
      token: dai,
      amountIn: 10n ** 14n,
      maxAmountIn: 101n * 10n ** 12n,
    },
    {
      name: 'an 18-decimal quote above par within slippage',
      token: dai,
      amountIn: 10n ** 14n + 1n,
      maxAmountIn: 101n * 10n ** 12n,
    },
    {
      name: 'an 18-decimal quote above par plus slippage',
      token: dai,
      amountIn: 101n * 10n ** 12n + 1n,
      maxAmountIn: undefined,
    },
    { name: 'a 2-decimal quote rounded up to par', token: centUsd, amountIn: 1n, maxAmountIn: 2n },
    {
      name: 'a 2-decimal quote above par within slippage',
      token: centUsd,
      amountIn: 2n,
      maxAmountIn: 2n,
    },
    {
      name: 'a 2-decimal quote above par plus slippage',
      token: centUsd,
      amountIn: 3n,
      maxAmountIn: undefined,
    },
    { name: 'a cross-currency quote', token: eurc, amountIn: 10_000n, maxAmountIn: 10_100n },
    {
      name: 'a quote without a currency',
      token: tokenWithoutCurrency,
      amountIn: 10_000n,
      maxAmountIn: 10_100n,
    },
  ])(
    'bounds $name by the payment amount plus slippage',
    async ({ token, amountIn, maxAmountIn }) => {
      let funded = false
      const execute = vi.fn((_request: EvmExecuteRequest) => {
        funded = true
        return undefined
      })
      const source = funder({
        inputs: [token],
        routes: [route({ quote: () => ({ amountIn }), execute })],
        balance: ({ token: read }) =>
          read.address === targetAddress ? (funded ? 100n : 0n) : 10n ** 30n,
      })
      const preparation = source.prepare(requirement, crossCurrencyContext)
      if (maxAmountIn === undefined) {
        await expect(preparation).rejects.toBeInstanceOf(NoRouteError)
        await expect(preparation).rejects.toMatchObject({
          cause: new FundingError('EVM route dex quote exceeds the same-currency price bound'),
        })
        expect(execute).not.toHaveBeenCalled()
      } else {
        await expect(preparation).resolves.toBeDefined()
        expect(execute.mock.calls[0]?.[0].maxAmountIn).toBe(maxAmountIn)
      }
    },
  )

  test.each([
    { name: 'at the limit', limits: [{ amount: 51n }], refusal: undefined },
    {
      name: 'with a checksum-insensitive asset',
      limits: [{ amount: 51n, asset: usdcAddress.toLowerCase() }],
      refusal: undefined,
    },
    { name: 'above the limit', limits: [{ amount: 50n }], refusal: 50n },
    {
      name: 'without an entry for the source',
      limits: [{ amount: 1_000n, asset: eurcAddress }],
      refusal: 0n,
    },
  ])('enforces maxFundingSpend $name', async ({ limits, refusal }) => {
    let funded = false
    const execute = vi.fn(() => {
      funded = true
      return undefined
    })
    const source = funder({
      routes: [route({ execute })],
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
    })
    const maxFundingSpend = limits.map((limit) => ({
      network: 'eip155:8453',
      asset: 'asset' in limit ? limit.asset : usdcAddress,
      amount: limit.amount,
    }))
    const preparation = source.prepare(requirement, {
      ...context,
      policy: { ...context.policy, maxFundingSpend },
    })
    if (refusal === undefined) {
      await expect(preparation).resolves.toMatchObject({ funding: { status: 'acquired' } })
      return
    }
    await expect(preparation).rejects.toBeInstanceOf(NoRouteError)
    const error = await Promise.resolve(preparation).catch((cause: unknown) => cause)
    expect((error as NoRouteError).cause).toStrictEqual(
      new FundingLimitError({
        network: 'eip155:8453',
        asset: usdcAddress,
        required: 51n,
        limit: refusal,
      }),
    )
    expect(execute).not.toHaveBeenCalled()
  })

  test('refuses provider-managed routes under maxFundingSpend without quoting them', async () => {
    const quote = vi.fn(() => ({ amountIn: 50n }))
    const source = funder({ routes: [route({ executionMode: 'providerManaged', quote })] })
    const preparation = source.prepare(requirement, {
      ...context,
      policy: {
        ...context.policy,
        maxFundingSpend: [{ network: 'eip155:8453', asset: usdcAddress, amount: 1_000n }],
      },
    })
    await expect(preparation).rejects.toMatchObject({
      name: 'Funder.NoRouteError',
      cause: new FundingError(
        'EVM route dex is provider-managed and cannot enforce maxFundingSpend',
      ),
    })
    expect(quote).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'more than maxAmountIn', amountIn: 52n as unknown, mode: 'bounded', invalid: false },
    { name: 'a non-bigint amount', amountIn: '51' as unknown, mode: 'bounded', invalid: true },
    { name: 'a negative amount', amountIn: -1n as unknown, mode: 'bounded', invalid: true },
    {
      name: 'a negative amount',
      amountIn: -1n as unknown,
      mode: 'providerManaged',
      invalid: true,
    },
    {
      name: 'a non-bigint amount',
      amountIn: 51 as unknown,
      mode: 'providerManaged',
      invalid: true,
    },
  ] as const)(
    'raises recovery when a $mode route reports spending $name',
    async ({ amountIn, mode, invalid }) => {
      const source = funder({
        routes: [
          route({
            executionMode: mode,
            execute: () => ({ amountIn: amountIn as bigint, reference: '0xtx' }),
          }),
        ],
      })
      const preparation = source.prepare(requirement, context)
      await expect(preparation).rejects.toStrictEqual(
        new FundingRecoveryError(operationId, {
          message: `Route dex reported ${invalid ? 'an invalid amountIn' : 'spending more than maxAmountIn'}; reconcile operation attempt-1 before retrying`,
          reference: '0xtx',
        }),
      )
    },
  )

  test.each([0n, 51n])('accepts a bounded route reporting spend of %s', async (amountIn) => {
    let funded = false
    const source = evmFunder({
      outputs: [target],
      inputs: [usdc],
      routes: [
        route({
          execute: () => {
            funded = true
            return { amountIn }
          },
        }),
      ],
      client: () => client,
      balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
    })
    await expect(source.prepare(requirement, context)).resolves.toMatchObject({
      funding: { input: { amount: amountIn } },
    })
  })
})

test('accepts a provider-managed route reporting actual spend above its estimate', async () => {
  let funded = false
  const source = evmFunder({
    outputs: [target],
    inputs: [usdc],
    routes: [
      route({
        executionMode: 'providerManaged',
        execute: () => {
          funded = true
          return { amountIn: 52n }
        },
      }),
    ],
    client: () => client,
    balance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
  })
  await expect(source.prepare(requirement, context)).resolves.toMatchObject({
    funding: { input: { amount: 52n, quotedAmount: 50n } },
  })
})

describe('evmFunder acquisition timeout', () => {
  test('times out a hung route, reports recovery, and keeps the account locked until it settles', async () => {
    vi.useFakeTimers()
    try {
      let held = 0n
      let settle = () => {}
      const execute = vi.fn(
        () =>
          new Promise<undefined>((resolve) => {
            settle = () => resolve(undefined)
          }),
      )
      const source = evmFunder({
        outputs: [target],
        inputs: [usdc],
        routes: [route({ execute })],
        client: () => client,
        timeoutMs: 1_000,
        balance: ({ token }) => (token.address === targetAddress ? held : 1_000n),
      })
      const hung = source.prepare(requirement, context)
      const hungResult = Promise.resolve(hung).catch((error: unknown) => error)
      // Queued behind the hung acquisition, with a deadline that outlasts it.
      await vi.advanceTimersByTimeAsync(20_000)
      const queued = source.prepare(requirement, context)
      let queuedSettled = false
      void Promise.resolve(queued).finally(() => {
        queuedSettled = true
      })
      await vi.advanceTimersByTimeAsync(11_000)
      expect(await hungResult).toStrictEqual(
        new FundingRecoveryError(operationId, {
          message:
            'EVM funding timed out after route execution started; reconcile operation attempt-1 before retrying',
        }),
      )
      // The hung route still holds the account, so the queued payment cannot buy the same shortfall.
      expect(queuedSettled).toBe(false)
      held = 100n
      settle()
      await vi.advanceTimersByTimeAsync(0)
      await expect(queued).resolves.toMatchObject({ funding: { status: 'available' } })
      expect(execute).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  test('times out a payment queued behind the account lock without executing it', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi.fn(() => new Promise<undefined>(() => undefined))
      const source = evmFunder({
        outputs: [target],
        inputs: [usdc],
        routes: [route({ execute })],
        client: () => client,
        balance: ({ token }) => (token.address === targetAddress ? 0n : 1_000n),
      })
      const first = Promise.resolve(source.prepare(requirement, context)).catch(
        (error: unknown) => error,
      )
      const second = Promise.resolve(
        source.prepare(requirement, {
          ...context,
          policy: { ...context.policy, deadlineMs: 5_000 },
        }),
      ).catch((error: unknown) => error)
      // The queued payment's 5-second deadline plus the default 10-second route timeout.
      await vi.advanceTimersByTimeAsync(15_000)
      expect(await second).toStrictEqual(
        new FundingError('EVM funding timed out before route execution'),
      )
      // The first payment's 30-second deadline plus the default route timeout.
      await vi.advanceTimersByTimeAsync(25_000)
      expect(await first).toBeInstanceOf(FundingRecoveryError)
      expect(execute).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})
