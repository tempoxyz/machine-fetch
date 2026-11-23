import { describe, expect, test } from 'vitest'
import { InvalidConfigurationError } from './errors.js'
import {
  assertOperationId,
  assertPayer,
  assertQuoteOptions,
  assetKey,
  canonicalIdentifier,
  isEvmAddress,
  isEvmNetwork,
  isPayer,
  isPositive,
  isRecord,
  isTokenDecimals,
  requirementKey,
} from './validate.js'

const address = `0x${'ab'.repeat(20)}`
const upper = `0x${'AB'.repeat(20)}`

function thrown(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('Expected a throw')
}

describe('validate', () => {
  test.each([
    { value: 0, expected: true },
    { value: 18, expected: true },
    { value: 255, expected: true },
    { value: -1, expected: false },
    { value: 256, expected: false },
    { value: 1.5, expected: false },
    { value: Number.NaN, expected: false },
    { value: Number.POSITIVE_INFINITY, expected: false },
  ])('isTokenDecimals($value) is $expected', ({ value, expected }) => {
    expect(isTokenDecimals(value)).toBe(expected)
  })

  test.each([
    { name: 'lowercase', value: address, expected: true },
    { name: 'uppercase hex', value: upper, expected: true },
    { name: 'checksum case', value: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', expected: true },
    { name: 'an uppercase 0X prefix', value: `0X${'ab'.repeat(20)}`, expected: false },
    { name: '39 hex digits', value: address.slice(0, -1), expected: false },
    { name: '41 hex digits', value: `${address}a`, expected: false },
    { name: 'a non-hex digit', value: `${address.slice(0, -1)}g`, expected: false },
    { name: 'no prefix', value: 'ab'.repeat(21), expected: false },
    { name: 'a leading character', value: `x${address}`, expected: false },
    { name: 'a trailing newline', value: `${address}\n`, expected: false },
    { name: 'an empty string', value: '', expected: false },
  ])('isEvmAddress with $name is $expected', ({ value, expected }) => {
    expect(isEvmAddress(value)).toBe(expected)
  })

  test.each([
    { network: 'eip155:1', expected: true },
    { network: 'eip155:8453', expected: true },
    { network: 'eip155:4217', expected: true },
    { network: 'eip155:0', expected: false },
    { network: 'eip155:01', expected: false },
    { network: 'eip155:-1', expected: false },
    { network: 'eip155:1.5', expected: false },
    { network: 'eip155:', expected: false },
    { network: 'eip155:8453x', expected: false },
    { network: 'eip155:8453\n', expected: false },
    { network: 'xeip155:8453', expected: false },
    { network: 'EIP155:8453', expected: false },
    { network: 'solana:mainnet', expected: false },
  ])('isEvmNetwork($network) is $expected', ({ network, expected }) => {
    expect(isEvmNetwork(network)).toBe(expected)
  })

  test.each([
    { name: 'an EVM address on an EVM network', network: 'eip155:1', id: upper, expected: address },
    {
      name: 'a non-address on an EVM network',
      network: 'eip155:1',
      id: 'NATIVE',
      expected: 'NATIVE',
    },
    {
      name: 'an address on another network',
      network: 'solana:mainnet',
      id: upper,
      expected: upper,
    },
    {
      name: 'an address on a non-canonical chain',
      network: 'eip155:01',
      id: upper,
      expected: upper,
    },
    {
      name: 'an address with a 0X prefix',
      network: 'eip155:1',
      id: `0X${'AB'.repeat(20)}`,
      expected: `0X${'AB'.repeat(20)}`,
    },
    { name: 'an absent identifier', network: 'eip155:1', id: undefined, expected: undefined },
  ])('canonicalIdentifier keeps $name comparable', ({ network, id, expected }) => {
    expect(canonicalIdentifier(network, id)).toBe(expected)
  })

  test.each([
    {
      name: 'EVM addresses differing only in case',
      left: { network: 'eip155:1', asset: upper },
      right: { network: 'eip155:1', asset: address },
      same: true,
    },
    {
      name: 'one EVM address on different chains',
      left: { network: 'eip155:1', asset: address },
      right: { network: 'eip155:8453', asset: address },
      same: false,
    },
    {
      name: 'non-EVM identifiers differing only in case',
      left: { network: 'tempo:mainnet', asset: 'PathUSD' },
      right: { network: 'tempo:mainnet', asset: 'pathusd' },
      same: false,
    },
    {
      name: 'a delimiter moved between network and asset',
      left: { network: 'a:b', asset: 'c' },
      right: { network: 'a', asset: 'b:c' },
      same: false,
    },
  ])('assetKey of $name is equal: $same', ({ left, right, same }) => {
    expect(assetKey(left) === assetKey(right)).toBe(same)
  })

  test('assetKey encodes the network and canonical asset', () => {
    expect(assetKey({ network: 'eip155:1', asset: upper })).toBe(`["eip155:1","${address}"]`)
  })

  test.each(['attempt-1', 'a', ' padded '])('assertOperationId accepts %j', (operationId) => {
    expect(() => assertOperationId(operationId)).not.toThrow()
  })

  test.each<{ name: string; operationId: unknown }>([
    { name: 'an empty string', operationId: '' },
    { name: 'spaces', operationId: '   ' },
    { name: 'a newline', operationId: '\n' },
    { name: 'a number', operationId: 1 },
    { name: 'undefined', operationId: undefined },
    { name: 'null', operationId: null },
    { name: 'an object', operationId: { toString: () => 'attempt' } },
  ])('assertOperationId rejects $name', ({ operationId }) => {
    expect(thrown(() => assertOperationId(operationId))).toStrictEqual(
      new InvalidConfigurationError('Operation ID must be a non-empty string'),
    )
  })

  test.each([
    { name: 'an object', value: {}, expected: true },
    { name: 'a null-prototype object', value: Object.create(null), expected: true },
    { name: 'a class instance', value: new Date(0), expected: true },
    { name: 'an array', value: [], expected: false },
    { name: 'null', value: null, expected: false },
    { name: 'undefined', value: undefined, expected: false },
    { name: 'a string', value: 'record', expected: false },
    { name: 'a function', value: () => ({}), expected: false },
  ])('isRecord with $name is $expected', ({ value, expected }) => {
    expect(isRecord(value)).toBe(expected)
  })

  test.each([
    { value: 1, expected: true },
    { value: Number.MIN_VALUE, expected: true },
    { value: 0, expected: false },
    { value: -1, expected: false },
    { value: Number.NaN, expected: false },
    { value: Number.POSITIVE_INFINITY, expected: false },
  ])('isPositive($value) is $expected', ({ value, expected }) => {
    expect(isPositive(value)).toBe(expected)
  })

  test.each([
    {},
    { concurrency: undefined, timeoutMs: undefined },
    { concurrency: 1, timeoutMs: 0.5 },
    { concurrency: 8, timeoutMs: 30_000 },
  ])('accepts quote options %j', (options) => {
    expect(() => assertQuoteOptions(options)).not.toThrow()
  })

  test.each([
    { options: { concurrency: 0 }, message: 'concurrency must be a positive integer' },
    { options: { concurrency: -1 }, message: 'concurrency must be a positive integer' },
    { options: { concurrency: 1.5 }, message: 'concurrency must be a positive integer' },
    { options: { concurrency: Number.NaN }, message: 'concurrency must be a positive integer' },
    { options: { timeoutMs: 0 }, message: 'timeoutMs must be a positive number' },
    { options: { timeoutMs: -1 }, message: 'timeoutMs must be a positive number' },
    { options: { timeoutMs: Number.NaN }, message: 'timeoutMs must be a positive number' },
    {
      options: { timeoutMs: Number.POSITIVE_INFINITY },
      message: 'timeoutMs must be a positive number',
    },
  ])('rejects quote options $options', ({ options, message }) => {
    expect(thrown(() => assertQuoteOptions(options))).toStrictEqual(
      new InvalidConfigurationError(message),
    )
  })

  test.each([
    { payer: undefined, account: address, expected: true },
    { payer: address, account: address, expected: true },
    { payer: upper, account: address, expected: true },
    { payer: address, account: upper, expected: true },
    { payer: 'custom-payer', account: 'custom-payer', expected: true },
    { payer: 'CUSTOM-PAYER', account: 'custom-payer', expected: false },
    { payer: `0x${'cd'.repeat(20)}`, account: address, expected: false },
    { payer: 'payer', account: address, expected: false },
    { payer: `${address}0`, account: `${address}0`.toUpperCase(), expected: false },
  ])('isPayer($payer, $account) is $expected', ({ payer, account, expected }) => {
    expect(isPayer(payer, account)).toBe(expected)
  })

  test.each(['', ' ', 1, undefined])('assertPayer rejects %j', (payer) => {
    expect(thrown(() => assertPayer(payer))).toStrictEqual(
      new InvalidConfigurationError('Payer must be a non-empty string'),
    )
  })

  test('assertPayer accepts a non-empty string', () => {
    expect(() => assertPayer(address)).not.toThrow()
  })

  describe('requirementKey', () => {
    const requirement = {
      protocol: 'mpp',
      method: 'tempo',
      intent: 'charge',
      network: 'eip155:4217',
      asset: upper,
      amount: 10n,
      recipient: upper,
      resource: 'https://api.example.com/a:b',
    }

    test('encodes every term, with EVM addresses compared case-insensitively', () => {
      expect(requirementKey({ requirement })).toBe(
        JSON.stringify([
          'mpp',
          'tempo',
          'charge',
          'eip155:4217',
          address,
          '10',
          address,
          'https://api.example.com/a:b',
        ]),
      )
      expect(
        requirementKey({ requirement: { ...requirement, asset: address, recipient: address } }),
      ).toBe(requirementKey({ requirement }))
    })

    test('keeps a missing recipient and resource apart from any value', () => {
      const { recipient: _recipient, resource: _resource, ...bare } = requirement
      expect(JSON.parse(requirementKey({ requirement: bare })).slice(-2)).toEqual([null, null])
    })

    const solana = { ...requirement, network: 'solana:mainnet', asset: 'mint' }
    test.each([
      { name: 'amount', base: requirement, changed: { ...requirement, amount: 11n } },
      { name: 'intent', base: requirement, changed: { ...requirement, intent: 'session' } },
      { name: 'resource', base: requirement, changed: { ...requirement, resource: 'https://a.b' } },
      { name: 'non-EVM asset case', base: solana, changed: { ...solana, asset: 'Mint' } },
    ])('changes with $name', ({ base, changed }) => {
      expect(requirementKey({ requirement: changed })).not.toBe(
        requirementKey({ requirement: base }),
      )
    })
  })
})
