import { type Address, getAddress } from 'viem'
import { base } from 'viem/chains'
import { ousd, usdc } from 'viem/tokens'
import { describe, expect, test } from 'vitest'
import { baseUsdc, baseUsdcToken, tempoOusd } from './presets.js'

const account = '0x0000000000000000000000000000000000000001' as Address

describe('funding presets', () => {
  test('defines canonical Base USDC metadata', () => {
    const token = baseUsdcToken()
    expect(token.addresses[base.id]).toBe(usdc.addresses[base.id])
    expect(token.currency).toBe('USD')
    expect(token.decimals).toBe(6)
    expect(token.name).toBe('USD Coin')
    expect(token.symbol).toBe('USDC')
    expect(Object.isFrozen(token)).toBe(true)
    expect(Object.isFrozen(token.addresses)).toBe(true)
  })

  test('defines explicit Tempo OUSD and Base USDC accounts', () => {
    const tempoAccount = tempoOusd(account)
    const baseAccount = baseUsdc(account)
    expect(tempoAccount).toEqual({
      account,
      asset: getAddress(ousd.addresses[4217]),
      chainId: 4217,
      currency: 'USD',
      decimals: 6,
      network: 'eip155:4217',
    })
    expect(baseAccount).toMatchObject({
      account,
      asset: usdc.addresses[base.id],
      chainId: base.id,
      currency: 'USD',
      decimals: 6,
      network: `eip155:${base.id}`,
    })
    expect(Object.isFrozen(tempoAccount)).toBe(true)
    expect(Object.isFrozen(baseAccount)).toBe(true)
  })
})
