import type { Address } from 'viem'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'
import { describe, expect, test } from 'vitest'
import { baseUsd, baseUsdcToken, tempoOusd } from './presets.js'

const account = '0x0000000000000000000000000000000000000001' as Address
const ousd = '0x0000000000000000000000000000000000000002' as Address

describe('funding presets', () => {
  test('defines canonical Base USDC metadata', () => {
    const token = baseUsdcToken()
    expect(token.addresses[base.id]).toBe(usdc.addresses[base.id])
    expect(token.currency).toBe('USD')
    expect(token.decimals).toBe(6)
    expect(token.symbol).toBe('USDC')
  })

  test('defines explicit Tempo OUSD and Base USDC accounts', () => {
    expect(tempoOusd({ account, asset: ousd })).toEqual({
      account,
      asset: ousd,
      chainId: 4217,
      currency: 'USD',
      decimals: 6,
      network: 'eip155:4217',
    })
    expect(baseUsd(account)).toMatchObject({
      account,
      asset: usdc.addresses[base.id],
      chainId: base.id,
      currency: 'USD',
      decimals: 6,
      network: `eip155:${base.id}`,
    })
  })
})
