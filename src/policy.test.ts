import { describe, expect, test } from 'vitest'
import { PaymentPolicyError } from './errors.js'
import { assertRequirement, parseUnits, resolvePolicy } from './policy.js'

const requirement = {
  protocol: 'mpp',
  method: 'tempo',
  intent: 'charge',
  network: 'tempo:mainnet',
  asset: '0x1',
  amount: 1n,
} as const

describe('policy', () => {
  test.each([
    ['1', 6, 1_000_000n],
    ['0.01', 6, 10_000n],
    ['1.234567', 6, 1_234_567n],
  ])('parses %s with %i decimals', (value, decimals, expected) => {
    expect(parseUnits(value, decimals)).toBe(expected)
  })

  test.each(['-1', 'one', '1e6', '1.0000001'])('rejects invalid decimal %s', (value) => {
    expect(() => parseUnits(value, 6)).toThrow(PaymentPolicyError)
  })

  test('applies an atomic payment limit', () => {
    expect(() => assertRequirement(requirement, resolvePolicy({ maxPayment: 0n }))).toThrow(
      'maxPayment',
    )
    expect(() => assertRequirement(requirement, resolvePolicy({ maxPayment: 1n }))).not.toThrow()
  })

  test.each([-1, 10_001, 0.5])('rejects invalid slippage %s', (maxSlippageBps) => {
    expect(() => resolvePolicy({ maxSlippageBps })).toThrow(PaymentPolicyError)
  })

  test('validates construction and comparison edge cases', () => {
    expect(() => resolvePolicy({ deadlineSeconds: 0 })).toThrow(PaymentPolicyError)
    expect(() => resolvePolicy({ maxPayment: -1n })).toThrow(PaymentPolicyError)
    expect(() => assertRequirement({ ...requirement, amount: -1n }, resolvePolicy())).toThrow()
    expect(() =>
      assertRequirement(
        { ...requirement, currency: 'EUR', decimals: 6 },
        resolvePolicy({ maxPayment: { amount: '1', currency: 'USD' } }),
      ),
    ).toThrow('currency')
    expect(() =>
      assertRequirement(
        { ...requirement, currency: 'USD' },
        resolvePolicy({ maxPayment: { amount: '1', currency: 'USD' } }),
      ),
    ).toThrow('decimals')
    expect(() => parseUnits('1', -1)).toThrow(PaymentPolicyError)
    expect(() => parseUnits('1', 256)).toThrow(PaymentPolicyError)
    expect(() => parseUnits('1'.repeat(1_025), 6)).toThrow('too long')
    expect(() => parseUnits(1 as unknown as string, 6)).toThrow('Invalid decimal amount')
  })

  test('returns an immutable policy snapshot', () => {
    const maxPayment = { amount: '1', currency: 'USD' }
    const policy = resolvePolicy({ maxPayment })

    maxPayment.amount = '100'
    expect(policy.maxPayment).toEqual({ amount: '1', currency: 'USD' })
    expect(Object.isFrozen(policy)).toBe(true)
    expect(Object.isFrozen(policy.maxPayment)).toBe(true)
  })
})
