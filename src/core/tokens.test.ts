import { describe, expect, test } from 'vitest'
import type { PaymentToken } from '../interfaces/payment.js'
import { InvalidConfigurationError } from './errors.js'
import { tokenMetadata } from './tokens.js'
import { assetKey } from './validate.js'

const network = 'eip155:8453'
const asset = `0x${'ab'.repeat(20)}`
const usd: PaymentToken = { network, asset, currency: 'USD', decimals: 6 }
const solana = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

describe('tokenMetadata', () => {
  test.each<{
    name: string
    tokens: readonly PaymentToken[] | undefined
    lookup: Readonly<{ network: string; asset: string }>
    size: number
  }>([
    { name: 'no tokens', tokens: undefined, lookup: usd, size: 0 },
    { name: 'an empty list', tokens: [], lookup: usd, size: 0 },
    { name: 'one entry', tokens: [usd], lookup: usd, size: 1 },
    {
      name: 'an EVM address in any case',
      tokens: [{ ...usd, asset: asset.toUpperCase().replace('0X', '0x') }],
      lookup: usd,
      size: 1,
    },
    {
      name: 'entries agreeing on one asset, in any currency case',
      tokens: [usd, { ...usd, asset: asset.toUpperCase().replace('0X', '0x'), currency: 'usd' }],
      lookup: usd,
      size: 1,
    },
    {
      name: 'one asset on two networks',
      tokens: [usd, { ...usd, network: 'eip155:1' }],
      lookup: usd,
      size: 2,
    },
    {
      name: 'a non-EVM asset',
      tokens: [{ network: solana, asset: mint, currency: 'USD', decimals: 6 }],
      lookup: { network: solana, asset: mint },
      size: 1,
    },
  ])('accepts $name', ({ tokens, lookup, size }) => {
    const metadata = tokenMetadata(tokens)
    expect(metadata.size).toBe(size)
    if (size > 0) {
      expect(metadata.get(assetKey(lookup))).toStrictEqual({
        currency: expect.stringMatching(/^usd$/i),
        decimals: 6,
      })
      expect(Object.isFrozen(metadata.get(assetKey(lookup)))).toBe(true)
    }
  })

  test('matches a non-EVM asset exactly', () => {
    const metadata = tokenMetadata([{ network: solana, asset: mint, currency: 'USD', decimals: 6 }])
    expect(metadata.get(assetKey({ network: solana, asset: mint.toLowerCase() }))).toBeUndefined()
  })

  test.each<{ name: string; tokens: unknown; error: string }>([
    { name: 'a non-array', tokens: usd, error: 'tokens must be an array' },
    { name: 'a null entry', tokens: [null], error: 'Each token must be an object' },
    { name: 'a string entry', tokens: ['usdc'], error: 'Each token must be an object' },
    { name: 'an array entry', tokens: [[usd]], error: 'Each token must be an object' },
    {
      name: 'no network',
      tokens: [{ ...usd, network: undefined }],
      error: 'Token network is required',
    },
    {
      name: 'a blank network',
      tokens: [{ ...usd, network: ' ' }],
      error: 'Token network is required',
    },
    { name: 'no asset', tokens: [{ ...usd, asset: undefined }], error: 'Token asset is required' },
    { name: 'a blank asset', tokens: [{ ...usd, asset: '' }], error: 'Token asset is required' },
    {
      name: 'no currency',
      tokens: [{ ...usd, currency: undefined }],
      error: 'Token currency is required',
    },
    {
      name: 'a blank currency',
      tokens: [{ ...usd, currency: ' ' }],
      error: 'Token currency is required',
    },
    {
      name: 'fractional decimals',
      tokens: [{ ...usd, decimals: 6.5 }],
      error: 'Token decimals must be an integer from 0 to 255',
    },
    {
      name: 'negative decimals',
      tokens: [{ ...usd, decimals: -1 }],
      error: 'Token decimals must be an integer from 0 to 255',
    },
    {
      name: 'decimals past 255',
      tokens: [{ ...usd, decimals: 256 }],
      error: 'Token decimals must be an integer from 0 to 255',
    },
    {
      name: 'string decimals',
      tokens: [{ ...usd, decimals: '6' }],
      error: 'Token decimals must be an integer from 0 to 255',
    },
    {
      name: 'conflicting currencies for one asset',
      tokens: [usd, { ...usd, currency: 'EUR' }],
      error: `Tokens configure conflicting metadata for ${asset} on ${network}`,
    },
    {
      name: 'conflicting decimals for one asset in another case',
      tokens: [usd, { ...usd, asset: asset.toUpperCase().replace('0X', '0x'), decimals: 18 }],
      error: `Tokens configure conflicting metadata for ${asset.toUpperCase().replace('0X', '0x')} on ${network}`,
    },
  ])('rejects $name', ({ tokens, error }) => {
    expect(() => tokenMetadata(tokens as never)).toThrow(new InvalidConfigurationError(error))
  })
})
