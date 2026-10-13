import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import type { PaymentPolicy } from '../interfaces/policy.js'
import { PaymentPolicyError } from './errors.js'
import { addSlippage, assertRequirement, parseUnits, resolvePolicy, spendKey } from './policy.js'

const requirement = {
  protocol: 'mpp',
  method: 'tempo',
  intent: 'charge',
  network: 'tempo:mainnet',
  asset: '0x1',
  amount: 1n,
} as const

const defaults = { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30 } as const
const usd = { amount: '0.000001', currency: 'USD' } as const
const properties = { numRuns: 100, seed: 1 } as const
const amounts = fc.bigInt({ min: 0n, max: 2n ** 256n })
const basisPoints = fc.integer({ min: 0, max: 10_000 })
const digits = (minLength: number, maxLength: number) =>
  fc.string({ unit: fc.constantFrom(...'0123456789'), minLength, maxLength })

function spend(network: string, asset: string, amount: bigint) {
  return { network, asset, amount }
}

describe('policy', () => {
  test.each([
    ['1', 6, 1_000_000n],
    ['0.01', 6, 10_000n],
    ['1.234567', 6, 1_234_567n],
    ['123.45', 2, 12_345n],
    ['007.50', 2, 750n],
    ['0', 0, 0n],
    ['1', 255, 10n ** 255n],
  ])('parses %s with %i decimals', (value, decimals, expected) => {
    expect(parseUnits(value, decimals)).toBe(expected)
  })

  test.each([
    ['-1', 'Invalid decimal amount: -1'],
    ['one', 'Invalid decimal amount: one'],
    ['1e6', 'Invalid decimal amount: 1e6'],
    ['', 'Invalid decimal amount: '],
    ['1.', 'Invalid decimal amount: 1.'],
    ['.5', 'Invalid decimal amount: .5'],
    [' 1', 'Invalid decimal amount:  1'],
    ['1\n', 'Invalid decimal amount: 1\n'],
    ['1.0000001', 'Amount has too many decimal places'],
    ['1.0000000', 'Amount has too many decimal places'],
  ])('rejects invalid decimal %j', (value, message) => {
    expect(() => parseUnits(value, 6)).toThrow(new PaymentPolicyError(message))
  })

  test.each([-1, 256, 1.5, Number.NaN])('rejects %s token decimals', (decimals) => {
    expect(() => parseUnits('1', decimals)).toThrow(
      new PaymentPolicyError('Invalid token decimals'),
    )
  })

  test('bounds decimal input before expansion', () => {
    expect(parseUnits('1'.repeat(1_024), 0)).toBe(BigInt('1'.repeat(1_024)))
    expect(() => parseUnits('1'.repeat(1_025), 0)).toThrow(
      new PaymentPolicyError('Decimal amount is too long'),
    )
    expect(() => parseUnits(1 as unknown as string, 6)).toThrow(
      new PaymentPolicyError('Invalid decimal amount'),
    )
  })

  test('parses decimals as exact coefficient scaling, ignoring leading zeros', () => {
    const decimal = fc.record({
      whole: amounts,
      fraction: digits(0, 40),
      padding: fc.integer({ min: 0, max: 40 }),
      zeros: fc.integer({ min: 0, max: 8 }),
    })
    fc.assert(
      fc.property(decimal, ({ whole, fraction, padding, zeros }) => {
        const decimals = fraction.length + padding
        const value = fraction ? `${whole}.${fraction}` : `${whole}`
        const expected =
          whole * 10n ** BigInt(decimals) + BigInt(fraction || '0') * 10n ** BigInt(padding)
        expect(parseUnits(value, decimals)).toBe(expected)
        expect(parseUnits(`${'0'.repeat(zeros)}${value}`, decimals)).toBe(expected)
      }),
      properties,
    )
  })

  test('rejects fractional digits beyond the token decimals', () => {
    const excess = fc.record({ whole: amounts, kept: digits(0, 40), extra: digits(1, 20) })
    fc.assert(
      fc.property(excess, ({ whole, kept, extra }) => {
        expect(() => parseUnits(`${whole}.${kept}${extra}`, kept.length)).toThrow(
          new PaymentPolicyError('Amount has too many decimal places'),
        )
      }),
      properties,
    )
  })

  test('resolves defaults without adding optional limits', () => {
    expect(resolvePolicy()).toStrictEqual(defaults)
    expect(resolvePolicy({})).toStrictEqual(defaults)
  })

  test.each<{ name: string; policy: PaymentPolicy }>([
    { name: 'zero slippage', policy: { maxSlippageBps: 0 } },
    { name: 'full slippage', policy: { maxSlippageBps: 10_000 } },
    { name: 'a one-second deadline', policy: { deadlineSeconds: 1 } },
    { name: 'a zero atomic maxPayment', policy: { maxPayment: 0n } },
    {
      name: 'a null-prototype display maxPayment',
      policy: { maxPayment: Object.assign(Object.create(null), usd) },
    },
    { name: 'a zero funding spend', policy: { maxFundingSpend: [spend('eip155:1', '0xA', 0n)] } },
    {
      name: 'one asset on different networks',
      policy: {
        maxFundingSpend: [spend('eip155:1', '0xA', 1n), spend('eip155:8453', '0xA', 1n)],
      },
    },
    { name: 'disabled currency matching', policy: { sameCurrencyOnly: false } },
  ])('accepts $name', ({ policy }) => {
    expect(resolvePolicy(policy)).toEqual({ ...defaults, ...policy })
  })

  test.each<{ name: string; policy: PaymentPolicy; message: string }>([
    {
      name: 'negative slippage',
      policy: { maxSlippageBps: -1 },
      message: 'maxSlippageBps must be an integer from 0 to 10000',
    },
    {
      name: 'slippage over 10000',
      policy: { maxSlippageBps: 10_001 },
      message: 'maxSlippageBps must be an integer from 0 to 10000',
    },
    {
      name: 'fractional slippage',
      policy: { maxSlippageBps: 0.5 },
      message: 'maxSlippageBps must be an integer from 0 to 10000',
    },
    {
      name: 'a zero deadline',
      policy: { deadlineSeconds: 0 },
      message: 'deadlineSeconds must be a positive integer',
    },
    {
      name: 'a negative deadline',
      policy: { deadlineSeconds: -1 },
      message: 'deadlineSeconds must be a positive integer',
    },
    {
      name: 'a fractional deadline',
      policy: { deadlineSeconds: 1.5 },
      message: 'deadlineSeconds must be a positive integer',
    },
    {
      name: 'a negative maxPayment',
      policy: { maxPayment: -1n },
      message: 'maxPayment cannot be negative',
    },
    {
      name: 'an empty spend network',
      policy: { maxFundingSpend: [spend('', '0xA', 1n)] },
      message: 'Invalid maxFundingSpend limit',
    },
    {
      name: 'a blank spend network',
      policy: { maxFundingSpend: [spend(' ', '0xA', 1n)] },
      message: 'Invalid maxFundingSpend limit',
    },
    {
      name: 'an empty spend asset',
      policy: { maxFundingSpend: [spend('eip155:1', '', 1n)] },
      message: 'Invalid maxFundingSpend limit',
    },
    {
      name: 'a blank spend asset',
      policy: { maxFundingSpend: [spend('eip155:1', ' ', 1n)] },
      message: 'Invalid maxFundingSpend limit',
    },
    {
      name: 'a non-bigint spend amount',
      policy: { maxFundingSpend: [spend('eip155:1', '0xA', 1 as unknown as bigint)] },
      message: 'Invalid maxFundingSpend limit',
    },
    {
      name: 'a negative spend amount',
      policy: { maxFundingSpend: [spend('eip155:1', '0xA', -1n)] },
      message: 'Invalid maxFundingSpend limit',
    },
    {
      name: 'a duplicate spend asset differing only in case',
      policy: { maxFundingSpend: [spend('eip155:1', '0xA', 1n), spend('eip155:1', '0xa', 2n)] },
      message: 'Duplicate maxFundingSpend limit',
    },
  ])('rejects $name', ({ policy, message }) => {
    expect(() => resolvePolicy(policy)).toThrow(new PaymentPolicyError(message))
  })

  test.each<{ name: string; payment: object; policy: PaymentPolicy }>([
    { name: 'a zero amount without a limit', payment: { amount: 0n }, policy: {} },
    { name: 'an amount equal to the atomic limit', payment: {}, policy: { maxPayment: 1n } },
    {
      name: 'an amount equal to the display limit',
      payment: { currency: 'usd', decimals: 6 },
      policy: { maxPayment: usd },
    },
    {
      name: 'a display limit in lowercase currency',
      payment: { currency: 'USD', decimals: 6 },
      policy: { maxPayment: { ...usd, currency: 'usd' } },
    },
  ])('allows $name', ({ payment, policy }) => {
    expect(() =>
      assertRequirement({ ...requirement, ...payment }, resolvePolicy(policy)),
    ).not.toThrow()
  })

  test.each<{ name: string; payment: object; policy: PaymentPolicy; message: string }>([
    {
      name: 'a negative amount',
      payment: { amount: -1n },
      policy: {},
      message: 'Payment amount cannot be negative',
    },
    {
      name: 'an amount over the atomic limit',
      payment: {},
      policy: { maxPayment: 0n },
      message: 'Payment exceeds maxPayment',
    },
    {
      name: 'a display limit without payment currency',
      payment: { decimals: 6 },
      policy: { maxPayment: usd },
      message: 'Payment currency cannot be compared with maxPayment',
    },
    {
      name: 'a display limit in another currency',
      payment: { currency: 'EUR', decimals: 6 },
      policy: { maxPayment: usd },
      message: 'Payment currency cannot be compared with maxPayment',
    },
    {
      name: 'a display limit without payment decimals',
      payment: { currency: 'USD' },
      policy: { maxPayment: usd },
      message: 'Payment decimals are required to enforce maxPayment',
    },
    {
      name: 'an amount over the display limit',
      payment: { amount: 2n, currency: 'USD', decimals: 6 },
      policy: { maxPayment: usd },
      message: 'Payment exceeds maxPayment',
    },
  ])('rejects $name', ({ payment, policy, message }) => {
    expect(() => assertRequirement({ ...requirement, ...payment }, resolvePolicy(policy))).toThrow(
      new PaymentPolicyError(message),
    )
  })

  test('returns an immutable policy snapshot', () => {
    const maxPayment = { amount: '1', currency: 'USD' }
    const policy = resolvePolicy({ maxPayment })

    maxPayment.amount = '100'
    expect(policy.maxPayment).toEqual({ amount: '1', currency: 'USD' })
    expect(Object.isFrozen(policy)).toBe(true)
    expect(Object.isFrozen(policy.maxPayment)).toBe(true)
  })

  test.each([
    { network: 'eip155:1', asset: '0xAbC', expected: 'eip155:1:0xabc' },
    { network: 'Tempo:Mainnet', asset: 'PathUSD', expected: 'Tempo:Mainnet:pathusd' },
  ])('keys $network:$asset spend as $expected', ({ network, asset, expected }) => {
    expect(spendKey({ network, asset })).toBe(expected)
  })
})

describe('addSlippage', () => {
  test.each([
    { amount: 100n, basisPoints: 100, expected: 101n },
    { amount: 1n, basisPoints: 1, expected: 2n },
    { amount: 10_000n, basisPoints: 1, expected: 10_001n },
    { amount: 0n, basisPoints: 10_000, expected: 0n },
    { amount: 2n ** 256n, basisPoints: 10_000, expected: 2n ** 257n },
  ])('adds $basisPoints bps to $amount', ({ amount, basisPoints, expected }) => {
    expect(addSlippage(amount, basisPoints)).toBe(expected)
  })

  test('rounds up to the smallest amount covering the slippage', () => {
    fc.assert(
      fc.property(amounts, basisPoints, (amount, bps) => {
        const excess = 10_000n * addSlippage(amount, bps) - amount * BigInt(10_000 + bps)
        expect(excess).toBeGreaterThanOrEqual(0n)
        expect(excess).toBeLessThan(10_000n)
        expect(addSlippage(amount, 0)).toBe(amount)
      }),
      properties,
    )
  })

  test('is monotone in amount and basis points', () => {
    fc.assert(
      fc.property(amounts, amounts, basisPoints, basisPoints, (a, b, x, y) => {
        const [low, high] = a <= b ? [a, b] : [b, a]
        const [less, more] = x <= y ? [x, y] : [y, x]
        expect(addSlippage(low, x)).toBeLessThanOrEqual(addSlippage(high, x))
        expect(addSlippage(a, less)).toBeLessThanOrEqual(addSlippage(a, more))
      }),
      properties,
    )
  })
})
