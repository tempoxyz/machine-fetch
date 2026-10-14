import { type Address, getAddress } from 'viem'
import { base } from 'viem/chains'
import { ousd, usdc } from 'viem/tokens'
import { describe, expect, test } from 'vitest'
import { FundingError } from './core/errors.js'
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

  const checksummed = '0x00000000000000000000000000000000000000aB' as Address

  test.each([
    { name: 'lowercase', account: checksummed.toLowerCase() },
    { name: 'uppercase hex', account: `0x${checksummed.slice(2).toUpperCase()}` },
  ])('checksums a $name account', ({ account: input }) => {
    const expected = getAddress(checksummed)
    expect(tempoOusd(input as Address).account).toBe(expected)
    expect(baseUsdc(input as Address).account).toBe(expected)
  })

  test.each([
    { name: 'a short address', account: '0x01' },
    { name: 'an uppercase prefix', account: `0X${account.slice(2)}` },
    { name: 'a non-hex address', account: `0x${'g'.repeat(40)}` },
    { name: 'an empty string', account: '' },
  ])('rejects $name as an account', ({ account: invalid }) => {
    const error = new FundingError('Account must be an EVM address', {
      code: 'INVALID_CONFIGURATION',
    })
    expect(() => tempoOusd(invalid as Address)).toThrow(error)
    expect(() => baseUsdc(invalid as Address)).toThrow(error)
  })
})
