import { describe, expect, test } from 'vitest'
import { FundingError } from './errors.js'
import {
  assertQuoteOptions,
  isEvmAddress,
  isPositive,
  isRecord,
  isTokenDecimals,
} from './validate.js'

const address = `0x${'ab'.repeat(20)}`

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
    { name: 'uppercase hex', value: `0x${'AB'.repeat(20)}`, expected: true },
    { name: 'checksum case', value: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', expected: true },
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
    expect(() => assertQuoteOptions(options)).toThrow(new FundingError(message))
  })
})
