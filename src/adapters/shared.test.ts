import { describe, expect, test } from 'vitest'
import { PaymentPolicyError } from '../core/errors.js'
import { invalidPayment, parseAtomicAmount, parseNetwork } from './shared.js'

const uint256Max = (1n << 256n) - 1n

describe('parseAtomicAmount', () => {
  test.each([
    ['0', 0n],
    ['7', 7n],
    ['1000000', 1_000_000n],
    [uint256Max.toString(), uint256Max],
  ])('parses the canonical amount %s', (value, expected) => {
    expect(parseAtomicAmount(value)).toBe(expected)
  })

  test.each([
    ['an empty string', ''],
    ['a leading zero', '01'],
    ['a zero with a leading zero', '00'],
    ['a sign', '-1'],
    ['a plus sign', '+1'],
    ['a fraction', '1.0'],
    ['an exponent', '1e3'],
    ['hexadecimal', '0x10'],
    ['leading whitespace', ' 1'],
    ['trailing whitespace', '1 '],
    ['a trailing newline', '1\n'],
    ['non-ASCII digits', '١٢'],
    ['a number', 1],
    ['a bigint', 1n],
    ['undefined', undefined],
    ['null', null],
    ['an object', { amount: '1' }],
  ])('rejects %s', (_name, value) => {
    expect(() => parseAtomicAmount(value)).toThrow(
      new PaymentPolicyError('Payment amount must be a canonical non-negative integer string', {
        code: 'INVALID_PAYMENT',
      }),
    )
  })
})

describe('parseNetwork', () => {
  test.each([
    'eip155:1',
    'eip155:8453',
    'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    'mpp:test',
    'eip155',
  ])('accepts %s', (network) => {
    expect(parseNetwork(network)).toBe(network)
  })

  test.each(['eip155:', 'eip155:0', 'eip155:08453', 'eip155:-1', 'eip155:8453 ', 'eip155:0x2105'])(
    'rejects the non-canonical EVM network %s',
    (network) => {
      expect(() => parseNetwork(network)).toThrow(
        new PaymentPolicyError('Payment network must be a canonical eip155:<chainId>', {
          code: 'INVALID_PAYMENT',
        }),
      )
    },
  )
})

test('invalidPayment preserves an optional cause', () => {
  const cause = new Error('schema')
  expect(invalidPayment('bad', cause)).toStrictEqual(
    new PaymentPolicyError('bad', { cause, code: 'INVALID_PAYMENT' }),
  )
  expect(invalidPayment('bad').cause).toBeUndefined()
})
