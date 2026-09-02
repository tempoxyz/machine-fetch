import type { Address } from 'viem'
import { defineToken } from 'viem/tokens'
import { describe, expect, test, vi } from 'vitest'
import { InsufficientFundsError, NoRouteError } from '../src/errors.js'
import { defineEvmRoute, type EvmClient, type EvmRoute, evmPayWith } from '../src/evm.js'
import type { PaymentRequirement, PaymentSourceContext } from '../src/types.js'

const targetAddress = '0x0000000000000000000000000000000000000001' as Address
const usdcAddress = '0x0000000000000000000000000000000000000002' as Address
const eurcAddress = '0x0000000000000000000000000000000000000003' as Address
const account = '0x0000000000000000000000000000000000000004' as Address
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
const client = { account: { address: account } } as unknown as EvmClient
const requirement: PaymentRequirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: 'eip155:8453',
  asset: targetAddress,
  amount: 100n,
}
const context: PaymentSourceContext = {
  policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30 },
}

function route(overrides: Partial<EvmRoute> = {}): EvmRoute {
  return defineEvmRoute({
    name: 'dex',
    supports: () => true,
    quoteExactOutput: () => ({ amountIn: 50n }),
    execute: () => undefined,
    ...overrides,
  })
}

describe('evmPayWith', () => {
  test('enriches payment metadata from Viem tokens', async () => {
    const source = evmPayWith({
      tokens: [target],
      payWith: [usdc],
      routes: [route()],
      getClient: () => client,
      readBalance: () => 100n,
    })
    expect(await source.resolve?.(requirement)).toMatchObject({
      currency: 'USD',
      decimals: 6,
    })
  })

  test('uses an existing target balance without a route transaction', async () => {
    const execute = vi.fn(() => undefined)
    const source = evmPayWith({
      tokens: [target],
      payWith: [usdc],
      routes: [route({ execute })],
      getClient: () => client,
      readBalance: () => 100n,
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
    const source = evmPayWith({
      tokens: [target],
      payWith: [usdc],
      routes: [route({ execute })],
      getClient: () => client,
      readBalance: ({ token }) => (token.address === targetAddress ? (funded ? 100n : 0n) : 1_000n),
    })
    const result = await source.prepare(requirement, context)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ amountOut: 100n, maxAmountIn: 51n }),
    )
    expect(result).toMatchObject({ funding: { status: 'acquired', reference: '0xtx' } })
  })

  test('acquires only the target balance shortfall', async () => {
    let funded = false
    const quoteExactOutput = vi.fn(({ amountOut }) => ({ amountIn: amountOut }))
    const source = evmPayWith({
      tokens: [target],
      payWith: [usdc],
      routes: [
        route({
          quoteExactOutput,
          execute: () => {
            funded = true
            return undefined
          },
        }),
      ],
      getClient: () => client,
      readBalance: ({ token }) =>
        token.address === targetAddress ? (funded ? 100n : 40n) : 1_000n,
    })
    await source.prepare(requirement, context)
    expect(quoteExactOutput).toHaveBeenCalledWith(expect.objectContaining({ amountOut: 60n }))
  })

  test('fails closed when a route does not deliver the target balance', async () => {
    const source = evmPayWith({
      tokens: [target],
      payWith: [usdc],
      routes: [route()],
      getClient: () => client,
      readBalance: ({ token }) => (token.address === targetAddress ? 0n : 1_000n),
    })
    await expect(source.prepare(requirement, context)).rejects.toThrow('without acquiring')
  })

  test('rejects cross-currency source tokens by default', async () => {
    const source = evmPayWith({
      tokens: [target],
      payWith: [eurc],
      routes: [route()],
      getClient: () => client,
      readBalance: ({ token }) => (token.address === targetAddress ? 0n : 1_000n),
    })
    await expect(source.prepare(requirement, context)).rejects.toThrow(NoRouteError)
  })

  test('reports empty source balances', async () => {
    const source = evmPayWith({
      tokens: [target],
      payWith: [usdc],
      routes: [route()],
      getClient: () => client,
      readBalance: () => 0n,
    })
    await expect(source.prepare(requirement, context)).rejects.toThrow(InsufficientFundsError)
  })

  test('serializes preparations for one account and avoids duplicate acquisition', async () => {
    let funded = false
    const execute = vi.fn(async () => {
      funded = true
      return undefined
    })
    const source = evmPayWith({
      tokens: [target],
      payWith: [usdc],
      routes: [route({ execute })],
      getClient: () => client,
      readBalance: ({ token }) =>
        token.address === targetAddress && funded
          ? 100n
          : token.address === targetAddress
            ? 0n
            : 1_000n,
    })
    await Promise.all([source.prepare(requirement, context), source.prepare(requirement, context)])
    expect(execute).toHaveBeenCalledTimes(1)
  })
})
