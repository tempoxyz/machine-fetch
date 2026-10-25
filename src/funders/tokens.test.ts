import { getAddress } from 'viem'
import { base, tempo } from 'viem/chains'
import { defineToken, ousd, type Token, usdc } from 'viem/tokens'
import { describe, expect, test } from 'vitest'
import { InvalidConfigurationError } from '../core/errors.js'
import { evmAmount, evmToken, evmTokenAccount } from './tokens.js'

const owner = '0x1111111111111111111111111111111111111111'
const baseUsdc = getAddress(usdc.addresses[base.id])

/**
 * Not a string, but stringifies to a valid address: a regex `test` would accept it, so only the
 * explicit type check rejects it.
 */
const addressLike = { toString: () => owner } as unknown as `0x${string}`

/** A token whose metadata a test can break one field at a time. */
function token(overrides: Partial<Parameters<typeof defineToken>[0]> = {}): Token {
  return defineToken({
    addresses: { [base.id]: baseUsdc },
    currency: 'USD',
    decimals: 6,
    symbol: 'USDC',
    ...overrides,
  } as Parameters<typeof defineToken>[0])
}

describe('evmAmount', () => {
  test.each<{ value: string; atomic: bigint }>([
    { value: '0.10', atomic: 100_000n },
    { value: '1', atomic: 1_000_000n },
    { value: '0.000001', atomic: 1n },
    { value: '0', atomic: 0n },
  ])('converts $value to atomic units', ({ value, atomic }) => {
    const limit = evmAmount({ token: usdc, chainId: base.id, value })
    expect(limit).toStrictEqual({ network: `eip155:${base.id}`, asset: baseUsdc, amount: atomic })
    expect(Object.isFrozen(limit)).toBe(true)
  })

  test('checksums the token address', () => {
    const lower = token({ addresses: { [base.id]: baseUsdc.toLowerCase() as `0x${string}` } })
    expect(evmAmount({ token: lower, chainId: base.id, value: '1' }).asset).toBe(baseUsdc)
  })

  test.each<{ name: string; parameters: Parameters<typeof evmAmount>[0]; message: string }>([
    {
      name: 'a chain the token is not on',
      parameters: { token: usdc, chainId: 999_999, value: '1' },
      message: 'Token has no address on chain 999999',
    },
    {
      name: 'a malformed token address',
      parameters: {
        token: token({ addresses: { [base.id]: '0x1234' as `0x${string}` } }),
        chainId: base.id,
        value: '1',
      },
      message: `Token has no address on chain ${base.id}`,
    },
    {
      name: 'a token address that only stringifies to an address',
      parameters: {
        token: token({ addresses: { [base.id]: addressLike } }),
        chainId: base.id,
        value: '1',
      },
      message: `Token has no address on chain ${base.id}`,
    },
    {
      name: 'a non-integer chain ID',
      parameters: { token: usdc, chainId: 1.5, value: '1' },
      message: 'chainId must be a positive safe integer',
    },
    {
      name: 'a zero chain ID',
      parameters: { token: usdc, chainId: 0, value: '1' },
      message: 'chainId must be a positive safe integer',
    },
    {
      name: 'invalid token decimals',
      parameters: { token: token({ decimals: 256 }), chainId: base.id, value: '1' },
      message: 'Token decimals must be an integer from 0 to 255',
    },
    {
      name: 'a negative amount',
      parameters: { token: usdc, chainId: base.id, value: '-1' },
      message: 'value must be a non-negative decimal string',
    },
    {
      name: 'a non-decimal amount',
      parameters: { token: usdc, chainId: base.id, value: '1e6' },
      message: 'value must be a non-negative decimal string',
    },
    {
      name: 'an unbounded amount',
      parameters: { token: usdc, chainId: base.id, value: '1'.repeat(1_025) },
      message: 'value must be a non-negative decimal string',
    },
    {
      name: 'an atomic bigint instead of a decimal string',
      parameters: { token: usdc, chainId: base.id, value: 100_000n as unknown as string },
      message: 'value must be a non-negative decimal string',
    },
    {
      name: 'more decimals than the token',
      parameters: { token: usdc, chainId: base.id, value: '0.0000001' },
      message: 'value has more decimal places than the token',
    },
  ])('rejects $name', ({ parameters, message }) => {
    expect(() => evmAmount(parameters)).toThrow(new InvalidConfigurationError(message))
  })

  test('accepts the longest bounded amount', () => {
    const amount = '1'.repeat(1_024)
    expect(evmAmount({ token: usdc, chainId: base.id, value: amount }).amount).toBe(
      BigInt(`${amount}000000`),
    )
  })
})

describe('evmTokenAccount', () => {
  test('builds a frozen, checksummed account from a Viem token', () => {
    const account = evmTokenAccount({ token: ousd, chainId: tempo.id, owner })
    expect(account).toStrictEqual({
      owner: getAddress(owner),
      asset: getAddress(ousd.addresses[tempo.id]),
      chainId: tempo.id,
      currency: 'USD',
      decimals: 6,
      network: `eip155:${tempo.id}`,
    })
    expect(Object.isFrozen(account)).toBe(true)
  })

  test.each<{ name: string; parameters: Parameters<typeof evmTokenAccount>[0]; message: string }>([
    {
      name: 'a non-EVM owner',
      parameters: { token: usdc, chainId: base.id, owner: '0x1234' as `0x${string}` },
      message: 'Owner must be an EVM address',
    },
    {
      name: 'a non-string owner',
      parameters: { token: usdc, chainId: base.id, owner: 1n as unknown as `0x${string}` },
      message: 'Owner must be an EVM address',
    },
    {
      name: 'an owner that only stringifies to an address',
      parameters: { token: usdc, chainId: base.id, owner: addressLike },
      message: 'Owner must be an EVM address',
    },
    {
      name: 'a token without a currency',
      parameters: { token: token({ currency: undefined }), chainId: base.id, owner },
      message: 'Token currency is required',
    },
    {
      name: 'a blank currency',
      parameters: { token: token({ currency: ' ' }), chainId: base.id, owner },
      message: 'Token currency is required',
    },
    {
      name: 'a chain the token is not on',
      parameters: { token: usdc, chainId: 999_999, owner },
      message: 'Token has no address on chain 999999',
    },
  ])('rejects $name', ({ parameters, message }) => {
    expect(() => evmTokenAccount(parameters)).toThrow(new InvalidConfigurationError(message))
  })
})

describe('evmToken', () => {
  test.each<{ name: string; token: Token; chainId: number; asset: string; currency: string }>([
    { name: 'a Viem token', token: usdc, chainId: base.id, asset: baseUsdc, currency: 'USD' },
    {
      name: 'a lowercase address, checksummed',
      token: token({ addresses: { [base.id]: baseUsdc.toLowerCase() as `0x${string}` } }),
      chainId: base.id,
      asset: baseUsdc,
      currency: 'USD',
    },
    {
      name: 'a token on another chain',
      token: ousd,
      chainId: tempo.id,
      asset: getAddress(ousd.addresses[tempo.id]),
      currency: 'USD',
    },
  ])('builds frozen metadata from $name', ({ token, chainId, asset, currency }) => {
    const metadata = evmToken({ token, chainId })
    expect(metadata).toStrictEqual({ network: `eip155:${chainId}`, asset, currency, decimals: 6 })
    expect(Object.isFrozen(metadata)).toBe(true)
  })

  test.each<{ name: string; options: Parameters<typeof evmToken>[0]; message: string }>([
    {
      name: 'a token without a currency',
      options: { token: token({ currency: undefined }), chainId: base.id },
      message: 'Token currency is required',
    },
    {
      name: 'a blank currency',
      options: { token: token({ currency: ' ' }), chainId: base.id },
      message: 'Token currency is required',
    },
    {
      name: 'a non-string currency',
      options: { token: token({ currency: 1 as unknown as string }), chainId: base.id },
      message: 'Token currency is required',
    },
    {
      name: 'fractional decimals',
      options: { token: token({ decimals: 6.5 }), chainId: base.id },
      message: 'Token decimals must be an integer from 0 to 255',
    },
    {
      name: 'a chain the token is not on',
      options: { token: usdc, chainId: 999_999 },
      message: 'Token has no address on chain 999999',
    },
    {
      name: 'a malformed address',
      options: { token: token({ addresses: { [base.id]: '0x1234' } }), chainId: base.id },
      message: 'Token has no address on chain 8453',
    },
  ])('rejects $name', ({ options, message }) => {
    expect(() => evmToken(options)).toThrow(new InvalidConfigurationError(message))
  })
})
