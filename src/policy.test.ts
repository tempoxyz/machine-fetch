import { describe, expect, test } from 'vitest'
import { PaymentPolicyError } from './errors.js'
import { assertOrigin, assertRequirement, parseUnits, resolvePolicy } from './policy.js'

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

  test('applies protocol, network, and atomic limits', () => {
    expect(() =>
      assertRequirement(requirement, resolvePolicy({ allowedProtocols: ['x402'] })),
    ).toThrow()
    expect(() =>
      assertRequirement(requirement, resolvePolicy({ allowedNetworks: ['eip155:8453'] })),
    ).toThrow()
    expect(() => assertRequirement(requirement, resolvePolicy({ maxAtomicAmount: 0n }))).toThrow()
  })

  test.each([-1, 10_001, 0.5])('rejects invalid slippage %s', (maxSlippageBps) => {
    expect(() => resolvePolicy({ maxSlippageBps })).toThrow(PaymentPolicyError)
  })

  test('validates construction and comparison edge cases', () => {
    expect(() => resolvePolicy({ deadlineSeconds: 0 })).toThrow(PaymentPolicyError)
    expect(() => resolvePolicy({ maxAtomicAmount: -1n })).toThrow(PaymentPolicyError)
    expect(() => resolvePolicy({ allowedOrigins: ['not a URL'] })).toThrow()
    expect(() => resolvePolicy({ allowedOrigins: ['https://example.com/path'] })).toThrow(
      PaymentPolicyError,
    )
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
  })

  test('accepts Request inputs and relative URLs in browser-like environments', () => {
    const policy = resolvePolicy({ allowedOrigins: ['https://example.com'] })
    expect(() => assertOrigin(new Request('https://example.com/data'), policy)).not.toThrow()
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { href: 'https://example.com/base' },
    })
    try {
      expect(() => assertOrigin('/data', policy)).not.toThrow()
    } finally {
      Reflect.deleteProperty(globalThis, 'location')
    }
  })
})
