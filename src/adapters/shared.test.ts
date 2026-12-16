import { describe, expect, test } from 'vitest'
import { InvalidPaymentError } from '../core/errors.js'
import { invalidPayment, isMppxWrapper, parseAtomicAmount, parseNetwork } from './shared.js'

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
      new InvalidPaymentError('Payment amount must be a canonical non-negative integer string'),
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
        new InvalidPaymentError('Payment network must be a canonical eip155:<chainId>'),
      )
    },
  )
})

const wrapperTag = Symbol.for('mppx.fetch.wrapper')

test.each([
  {
    name: 'a tagged function',
    value: Object.assign(async () => new Response(), { [wrapperTag]: true }),
    expected: true,
  },
  {
    name: 'a function tagged false',
    value: Object.assign(async () => new Response(), { [wrapperTag]: false }),
    expected: false,
  },
  { name: 'an untagged function', value: async () => new Response(), expected: false },
  {
    name: 'a tagged object that is not a function',
    value: { [wrapperTag]: true },
    expected: false,
  },
  { name: 'undefined', value: undefined, expected: false },
  { name: 'null', value: null, expected: false },
])('isMppxWrapper recognizes $name: $expected', ({ value, expected }) => {
  expect(isMppxWrapper(value)).toBe(expected)
})

test('invalidPayment preserves an optional cause', () => {
  const cause = new Error('schema')
  expect(invalidPayment('bad', cause)).toStrictEqual(new InvalidPaymentError('bad', { cause }))
  expect(invalidPayment('bad').cause).toBeUndefined()
})
