import { type Address, getAddress } from 'viem'
import { describe, expect, test } from 'vitest'
import type { FundingSourceContext, PaymentRequirement } from '../types.js'
import { tempoStablecoinDex } from './tempo.js'

const ousd = '0x0000000000000000000000000000000000000001' as Address
const pathUsd = '0x20c0000000000000000000000000000000000000' as Address
const requirement: PaymentRequirement = {
  protocol: 'mpp',
  method: 'tempo',
  intent: 'charge',
  network: 'eip155:4217',
  asset: pathUsd,
  amount: 100n,
}

describe('tempoStablecoinDex', () => {
  test('resolves canonical Tempo USD metadata', async () => {
    const source = tempoStablecoinDex({ sourceTokens: [ousd] })
    expect(source.resolve?.(requirement)).toMatchObject({
      asset: getAddress(pathUsd),
      currency: 'USD',
      decimals: 6,
    })
  })

  test('wires machine-fetch slippage into Mppx auto-swap context', async () => {
    const source = tempoStablecoinDex({ sourceTokens: [ousd] })
    const context: FundingSourceContext = {
      policy: { sameCurrencyOnly: true, maxSlippageBps: 50, deadlineSeconds: 30 },
    }
    expect(source.prepare(requirement, context)).toEqual({
      context: { autoSwap: { tokenIn: [ousd], slippage: 0.5 } },
    })
  })

  test('defaults to canonical Tempo stablecoins', () => {
    const source = tempoStablecoinDex()
    const context: FundingSourceContext = {
      policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30 },
    }
    expect(source.prepare(requirement, context)).toEqual({
      context: {
        autoSwap: {
          tokenIn: [getAddress(pathUsd), '0x20C000000000000000000000b9537d11c60E8b50'],
          slippage: 1,
        },
      },
    })
  })

  test.each([
    [{ ...requirement, protocol: 'x402' }, 'protocol'],
    [{ ...requirement, network: 'eip155:42431' }, 'network'],
    [{ ...requirement, asset: ousd }, 'token'],
  ])('declines unsupported %s requirements', async (unsupported) => {
    const source = tempoStablecoinDex({ sourceTokens: [ousd] })
    expect(source.resolve?.(unsupported)).toBeUndefined()
  })
})
