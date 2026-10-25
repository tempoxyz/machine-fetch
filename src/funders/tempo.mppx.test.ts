import { existsSync } from 'node:fs'
import {
  type Address,
  type Client,
  createClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  type Hex,
} from 'viem'
import { tempo } from 'viem/chains'
import { Abis, Addresses } from 'viem/tempo'
import { describe, expect, test } from 'vitest'
import type { FundContext, PaymentPreparation } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import { type TempoContext, tempoFunder } from './tempo.js'

// Pins the installed Mppx's swap bound: the context the funder supplies must make Mppx refuse a
// DEX quote above parity plus maxSlippageBps, whatever the book says, before anything is signed.

/** The parts of Mppx's internal auto-swap module this test drives. */
type AutoSwapModule = {
  defaultCurrencies: readonly Address[]
  findCalls(
    client: Client,
    parameters: {
      account: Address
      amountOut: bigint
      tokenOut: Address
      tokenIn: readonly Address[]
      slippage: number
      maxAmountIn?: bigint | undefined
    },
  ): Promise<readonly object[] | undefined>
  resolve(
    value: unknown,
    defaultCurrencies: readonly Address[],
  ): { tokenIn: readonly Address[]; slippage: number; maxAmountIn?: bigint | undefined } | false
  InsufficientFundsError: new (...args: never[]) => Error
}

// The module is internal to Mppx, so it is loaded by path and typed locally: a supported Mppx that
// moves or drops it skips this suite instead of failing the peer-range CI jobs.
const autoSwapPath = new URL(
  '../../node_modules/mppx/dist/tempo/internal/auto-swap.js',
  import.meta.url,
)
const autoSwapMissing = !existsSync(autoSwapPath)
const AutoSwap = (autoSwapMissing ? undefined : await import(autoSwapPath.href)) as AutoSwapModule

const pathUsd = '0x20C0000000000000000000000000000000000000' as Address
const usdc = '0x20C000000000000000000000b9537d11c60e8b50' as Address
const payer = '0x00000000000000000000000000000000000000aa' as Address

const requirement: PaymentRequirement = {
  protocol: 'mpp',
  method: 'tempo',
  intent: 'charge',
  network: 'eip155:4217',
  asset: pathUsd,
  amount: 1_000_000n,
}

const context: FundContext = {
  operationId: 'attempt-1',
  signal: new AbortController().signal,
  policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineMs: 30_000 },
}

/** A Tempo node whose DEX quotes every buy at quote, and whose payer holds held of pathUSD. */
function chain(quote: bigint, held = 0n) {
  return createClient({
    chain: tempo,
    transport: custom({
      async request({ method, params }) {
        if (method !== 'eth_call') throw new Error('unexpected RPC method')
        const [{ to, data }] = params as [{ to: Address; data: Hex }]
        if (to.toLowerCase() === Addresses.stablecoinDex.toLowerCase()) {
          const { functionName } = decodeFunctionData({ abi: Abis.stablecoinDex, data })
          return encodeFunctionResult({
            abi: Abis.stablecoinDex,
            functionName: functionName as 'quoteSwapExactAmountOut',
            result: quote,
          })
        }
        const balance = to.toLowerCase() === pathUsd.toLowerCase() ? held : 10n ** 12n
        return encodeFunctionResult({ abi: Abis.tip20, functionName: 'balanceOf', result: balance })
      },
    }),
  })
}

/** The swap Mppx builds from the funder's context against a book quoting quote. */
async function swapFor(quote: bigint, held = 0n, ceiling?: bigint) {
  const policy =
    ceiling === undefined
      ? context.policy
      : {
          ...context.policy,
          maxFundingSpend: [{ network: requirement.network, asset: usdc, amount: ceiling }],
        }
  const prepared = (await tempoFunder().prepare(requirement, {
    ...context,
    policy,
  })) as PaymentPreparation<TempoContext>
  const resolved = AutoSwap.resolve(prepared.context?.autoSwap, AutoSwap.defaultCurrencies)
  if (!resolved) throw new Error('auto-swap disabled')
  return AutoSwap.findCalls(chain(quote, held), {
    account: payer,
    amountOut: requirement.amount,
    tokenOut: pathUsd,
    tokenIn: resolved.tokenIn.filter((token) => token.toLowerCase() === usdc.toLowerCase()),
    slippage: resolved.slippage,
    maxAmountIn: resolved.maxAmountIn,
  })
}

/** The most of its input a swap may spend: the approved amount. */
function approved(calls: readonly object[] | undefined): bigint {
  const [approve] = calls as readonly { data: Hex }[]
  const { args } = decodeFunctionData({ abi: Abis.tip20, data: (approve as { data: Hex }).data })
  return args[1] as bigint
}

// Skipped, not failed, when the installed Mppx has no internal auto-swap module to drive.
describe.skipIf(autoSwapMissing)('Tempo auto-swap against a skewed DEX book', () => {
  test.each([
    { name: 'at parity', quote: 1_000_000n, held: 0n, limit: 1_010_000n },
    { name: 'at parity plus maxSlippageBps', quote: 1_010_000n, held: 0n, limit: 1_010_000n },
    { name: 'for the shortfall only', quote: 400_000n, held: 600_000n, limit: 404_000n },
  ])('accepts a quote $name, capped at parity plus slippage', async ({ quote, held, limit }) => {
    expect(approved(await swapFor(quote, held))).toBe(limit)
  })

  test.each([
    { name: 'one unit above parity plus maxSlippageBps', quote: 1_010_001n, held: 0n },
    { name: 'twice parity', quote: 2_000_000n, held: 0n },
    { name: 'above parity for the shortfall', quote: 404_001n, held: 600_000n },
  ])('refuses a quote $name before signing', async ({ quote, held }) => {
    await expect(swapFor(quote, held)).rejects.toThrow(AutoSwap.InsufficientFundsError)
  })

  test.each([
    { name: 'the ceiling covers', quote: 1_000_000n, ceiling: 1_010_000n, limit: 1_010_000n },
    { name: 'the ceiling exceeds', quote: 1_000_000n, ceiling: 5_000_000n, limit: 1_010_000n },
  ])(
    'caps the swap at parity plus slippage when $name it, under maxFundingSpend',
    async ({ quote, ceiling, limit }) => {
      expect(approved(await swapFor(quote, 0n, ceiling))).toBe(limit)
    },
  )

  test('refuses a quote above the bound under maxFundingSpend', async () => {
    await expect(swapFor(1_010_001n, 0n, 1_010_000n)).rejects.toThrow(
      AutoSwap.InsufficientFundsError,
    )
  })

  test('offers no swap under a ceiling below the bound', async () => {
    await expect(swapFor(1_000_000n, 0n, 1_009_999n)).rejects.toThrow('auto-swap disabled')
  })
})
