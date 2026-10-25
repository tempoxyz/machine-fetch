import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import type { TrustedField } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import type { AssetAmount, PaymentPolicy } from '../interfaces/policy.js'
import {
  InvalidConfigurationError,
  InvalidPaymentError,
  LimitExceededError,
  type PaymentPolicyError,
} from './errors.js'
import {
  addSlippage,
  assertRequirement,
  parseUnits,
  resolvePolicy,
  withDefaultDeadline,
} from './policy.js'

const evmAsset = `0x${'ab'.repeat(20)}`
const evmChecksum = `0x${'AB'.repeat(20)}`
const requirement: PaymentRequirement = {
  protocol: 'mpp',
  method: 'tempo',
  intent: 'charge',
  network: 'tempo:mainnet',
  asset: 'PathUSD',
  amount: 1n,
}
const evm: PaymentRequirement = { ...requirement, network: 'eip155:8453', asset: evmAsset }

const defaults = { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30 } as const
const usd = { amount: '0.000001', currency: 'USD' } as const
const properties = { numRuns: 100 } as const
const amounts = fc.bigInt({ min: 0n, max: 2n ** 256n })
const basisPoints = fc.integer({ min: 0, max: 10_000 })
const digits = (minLength: number, maxLength: number) =>
  fc.string({ unit: fc.constantFrom(...'0123456789'), minLength, maxLength })

const configuration = (message: string) => new InvalidConfigurationError(message)
const invalidPayment = (message: string) => new InvalidPaymentError(message)
const limitExceeded = (message: string) => new LimitExceededError(message)

function limit(network: string, asset: string, amount: bigint): AssetAmount {
  return { network, asset, amount }
}

function thrown(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('Expected a throw')
}

/** Policy input as a JavaScript caller may supply it, bypassing static types. */
function untyped(policy: Record<string, unknown>): PaymentPolicy {
  return policy as PaymentPolicy
}

describe('withDefaultDeadline', () => {
  test.each<{ name: string; policy: PaymentPolicy; seconds: number | undefined; expected: number }>(
    [
      { name: 'an unset deadline', policy: {}, seconds: 300, expected: 300 },
      {
        name: 'an explicitly undefined deadline',
        policy: { deadlineSeconds: undefined },
        seconds: 300,
        expected: 300,
      },
      { name: 'an explicit deadline', policy: { deadlineSeconds: 30 }, seconds: 300, expected: 30 },
      { name: 'no funder default', policy: {}, seconds: undefined, expected: 30 },
    ],
  )('applies a funder default only to $name', ({ policy, seconds, expected }) => {
    const resolved = resolvePolicy(policy)
    const applied = withDefaultDeadline(resolved, seconds)
    expect(applied).toStrictEqual({ ...resolved, deadlineSeconds: expected })
    expect(Object.isFrozen(applied)).toBe(true)
    if (expected === resolved.deadlineSeconds) expect(applied).toBe(resolved)
  })

  test('never treats a copy of a resolved policy as defaulted', () => {
    expect(withDefaultDeadline({ ...resolvePolicy() }, 300).deadlineSeconds).toBe(30)
  })

  test('applies to a policy once', () => {
    const applied = withDefaultDeadline(resolvePolicy(), 300)
    expect(withDefaultDeadline(applied, 60)).toBe(applied)
  })
})

describe('resolvePolicy', () => {
  test('resolves defaults without adding optional limits', () => {
    expect(resolvePolicy()).toStrictEqual(defaults)
    expect(resolvePolicy({})).toStrictEqual(defaults)
  })

  test('keeps each default when a field is explicitly undefined', () => {
    const policy: PaymentPolicy = {
      sameCurrencyOnly: undefined,
      maxSlippageBps: undefined,
      deadlineSeconds: undefined,
      maxPayment: undefined,
      maxFundingSpend: undefined,
    }
    expect(resolvePolicy(policy)).toEqual(defaults)
  })

  test.each<{ name: string; policy: PaymentPolicy }>([
    { name: 'zero slippage', policy: { maxSlippageBps: 0 } },
    { name: 'full slippage', policy: { maxSlippageBps: 10_000 } },
    { name: 'a one-second deadline', policy: { deadlineSeconds: 1 } },
    { name: 'a one-day deadline', policy: { deadlineSeconds: 86_400 } },
    { name: 'disabled currency matching', policy: { sameCurrencyOnly: false } },
    { name: 'a display maxPayment', policy: { maxPayment: usd } },
    { name: 'a zero display maxPayment', policy: { maxPayment: { amount: '0', currency: 'USD' } } },
    {
      name: 'a display amount of 1024 characters',
      policy: { maxPayment: { amount: '1'.repeat(1_024), currency: 'USD' } },
    },
    {
      name: 'a null-prototype display maxPayment',
      policy: { maxPayment: Object.assign(Object.create(null), usd) },
    },
    { name: 'an empty asset maxPayment list', policy: { maxPayment: [] } },
    {
      name: 'a zero asset maxPayment',
      policy: { maxPayment: [limit('eip155:8453', evmAsset, 0n)] },
    },
    {
      name: 'non-EVM maxPayment assets differing only in case',
      policy: {
        maxPayment: [limit('tempo:mainnet', 'PathUSD', 1n), limit('tempo:mainnet', 'pathusd', 1n)],
      },
    },
    {
      name: 'a zero funding spend',
      policy: { maxFundingSpend: [limit('eip155:1', evmAsset, 0n)] },
    },
    {
      name: 'one funding asset on different networks',
      policy: {
        maxFundingSpend: [limit('eip155:1', evmAsset, 1n), limit('eip155:8453', evmAsset, 1n)],
      },
    },
  ])('accepts $name', ({ policy }) => {
    expect(resolvePolicy(policy)).toEqual({ ...defaults, ...policy })
  })

  const slippage = 'maxSlippageBps must be an integer from 0 to 10000'
  const deadline = 'deadlineSeconds must be an integer from 1 to 86400'
  const currency = 'maxPayment currency must be a non-empty string'
  const amount = 'maxPayment amount must be a non-negative decimal string'
  const money = (value: unknown) => untyped({ maxPayment: { amount: value, currency: 'USD' } })

  test.each<{ name: string; policy: PaymentPolicy; message: string }>([
    { name: 'negative slippage', policy: { maxSlippageBps: -1 }, message: slippage },
    { name: 'slippage over 10000', policy: { maxSlippageBps: 10_001 }, message: slippage },
    { name: 'fractional slippage', policy: { maxSlippageBps: 0.5 }, message: slippage },
    { name: 'NaN slippage', policy: { maxSlippageBps: Number.NaN }, message: slippage },
    { name: 'string slippage', policy: untyped({ maxSlippageBps: '50' }), message: slippage },
    { name: 'a zero deadline', policy: { deadlineSeconds: 0 }, message: deadline },
    { name: 'a negative deadline', policy: { deadlineSeconds: -1 }, message: deadline },
    { name: 'a deadline over one day', policy: { deadlineSeconds: 86_401 }, message: deadline },
    { name: 'a fractional deadline', policy: { deadlineSeconds: 1.5 }, message: deadline },
    { name: 'a NaN deadline', policy: { deadlineSeconds: Number.NaN }, message: deadline },
    {
      name: 'an infinite deadline',
      policy: { deadlineSeconds: Number.POSITIVE_INFINITY },
      message: deadline,
    },
    { name: 'a string deadline', policy: untyped({ deadlineSeconds: '30' }), message: deadline },
    ...['true', 1, 0, null].map((value) => ({
      name: `sameCurrencyOnly ${JSON.stringify(value)}`,
      policy: untyped({ sameCurrencyOnly: value }),
      message: 'sameCurrencyOnly must be a boolean',
    })),
    { name: 'a bare bigint maxPayment', policy: untyped({ maxPayment: 1n }), message: currency },
    { name: 'a null maxPayment', policy: untyped({ maxPayment: null }), message: currency },
    {
      name: 'a maxPayment without currency',
      policy: untyped({ maxPayment: { amount: '1' } }),
      message: currency,
    },
    ...['', ' ', 1].map((value) => ({
      name: `maxPayment currency ${JSON.stringify(value)}`,
      policy: untyped({ maxPayment: { amount: '1', currency: value } }),
      message: currency,
    })),
    ...[
      '-1',
      '+1',
      'one',
      '1e6',
      '0x10',
      '',
      '1.',
      '.5',
      ' 1',
      '1 ',
      '1\n',
      '1,5',
      '1_000',
      '１',
    ].map((value) => ({
      name: `maxPayment amount ${JSON.stringify(value)}`,
      policy: money(value),
      message: amount,
    })),
    { name: 'a numeric maxPayment amount', policy: money(1), message: amount },
    { name: 'a missing maxPayment amount', policy: money(undefined), message: amount },
    {
      name: 'a maxPayment amount over 1024 characters',
      policy: money('1'.repeat(1_025)),
      message: amount,
    },
    ...(['maxPayment', 'maxFundingSpend'] as const).flatMap((name) => [
      ...[
        { case: 'a null entry', entry: null },
        { case: 'a string entry', entry: 'eip155:1' },
        { case: 'an empty network', entry: limit('', evmAsset, 1n) },
        { case: 'a blank network', entry: limit(' ', evmAsset, 1n) },
        { case: 'a non-string network', entry: { network: 1, asset: evmAsset, amount: 1n } },
        { case: 'an empty asset', entry: limit('eip155:1', '', 1n) },
        { case: 'a blank asset', entry: limit('eip155:1', ' ', 1n) },
        { case: 'a non-string asset', entry: { network: 'eip155:1', asset: 1, amount: 1n } },
        { case: 'a numeric amount', entry: { network: 'eip155:1', asset: evmAsset, amount: 1 } },
        { case: 'a negative amount', entry: limit('eip155:1', evmAsset, -1n) },
      ].map((invalid) => ({
        name: `${name} with ${invalid.case}`,
        policy: untyped({ [name]: [limit('eip155:8453', evmAsset, 1n), invalid.entry] }),
        message: `Invalid ${name} limit`,
      })),
      {
        name: `${name} with EVM assets differing only in case`,
        policy: untyped({
          [name]: [limit('eip155:1', evmChecksum, 1n), limit('eip155:1', evmAsset, 2n)],
        }),
        message: `Duplicate ${name} limit`,
      },
    ]),
  ])('rejects $name', ({ policy, message }) => {
    expect(thrown(() => resolvePolicy(policy))).toStrictEqual(configuration(message))
  })

  test('returns an immutable policy snapshot', () => {
    const maxPayment = { amount: '1', currency: 'USD' }
    const maxFundingSpend = [limit('eip155:1', evmAsset, 1n)]
    const policy = resolvePolicy({ maxPayment, maxFundingSpend })

    maxPayment.amount = '100'
    maxFundingSpend.push(limit('eip155:8453', evmAsset, 1n))
    expect(policy.maxPayment).toEqual({ amount: '1', currency: 'USD' })
    expect(policy.maxFundingSpend).toEqual([limit('eip155:1', evmAsset, 1n)])
    expect(Object.isFrozen(policy)).toBe(true)
    expect(Object.isFrozen(policy.maxPayment)).toBe(true)
    expect(Object.isFrozen(policy.maxFundingSpend)).toBe(true)
  })
})

const both: readonly TrustedField[] = ['currency', 'decimals']
const none: readonly TrustedField[] = []

describe('assertRequirement', () => {
  const display = (value: string, decimals: number, payment: bigint) => ({
    payment: { ...requirement, amount: payment, currency: 'USD', decimals },
    policy: { maxPayment: { amount: value, currency: 'USD' } },
    trusted: [both],
  })
  const untrusted = invalidPayment(
    'A currency maxPayment requires currency and decimals vouched for by a matching funder',
  )
  const assets: readonly AssetAmount[] = [
    limit('tempo:mainnet', 'PathUSD', 5n),
    limit('eip155:8453', evmChecksum, 10n),
  ]

  test.each<{
    name: string
    payment: PaymentRequirement
    policy: PaymentPolicy
    trusted?: readonly (readonly TrustedField[])[]
  }>([
    { name: 'a zero amount without a limit', payment: { ...requirement, amount: 0n }, policy: {} },
    ...[0, 255].map((decimals) => ({
      name: `${decimals} decimals without a limit`,
      payment: { ...requirement, decimals },
      policy: {},
    })),
    { name: 'an amount equal to the display limit', ...display('0.000001', 6, 1n) },
    { name: 'a display limit with a whole amount', ...display('1', 0, 1n) },
    { name: 'a display limit with leading zeros', ...display('007.50', 2, 750n) },
    { name: 'a display limit using every decimal place', ...display('1.5', 1, 15n) },
    { name: 'a zero display limit and amount', ...display('0', 6, 0n) },
    {
      name: 'a display limit compared case-insensitively',
      payment: { ...requirement, currency: 'usd', decimals: 6 },
      policy: { maxPayment: { ...usd, currency: 'Usd' } },
      trusted: [both],
    },
    {
      name: 'an EVM payment at its own limit, matched case-insensitively',
      payment: { ...evm, amount: 10n },
      policy: { maxPayment: assets },
    },
    {
      name: 'a non-EVM payment at its exactly matching limit',
      payment: { ...requirement, amount: 5n },
      policy: { maxPayment: assets },
    },
    {
      name: 'a zero payment under a zero asset limit',
      payment: { ...evm, amount: 0n },
      policy: { maxPayment: [limit('eip155:8453', evmAsset, 0n)] },
    },
  ])('allows $name', ({ payment, policy, trusted = [both, none] }) => {
    for (const trustedMetadata of trusted)
      expect(() =>
        assertRequirement(payment, resolvePolicy(policy), new Set(trustedMetadata)),
      ).not.toThrow()
  })

  test.each<{
    name: string
    payment: PaymentRequirement
    policy: PaymentPolicy
    error: PaymentPolicyError
    trusted?: readonly (readonly TrustedField[])[]
  }>([
    {
      name: 'a negative amount',
      payment: { ...requirement, amount: -1n },
      policy: {},
      error: invalidPayment('Payment amount cannot be negative'),
    },
    ...[Number.NaN, -1, 256, 1.5, Number.POSITIVE_INFINITY].map((decimals) => ({
      name: `${decimals} payment decimals`,
      payment: { ...requirement, currency: 'USD', decimals },
      policy: { maxPayment: usd },
      error: invalidPayment('Payment decimals must be an integer from 0 to 255'),
    })),
    {
      name: 'invalid decimals without a limit',
      payment: { ...requirement, decimals: 256 },
      policy: {},
      error: invalidPayment('Payment decimals must be an integer from 0 to 255'),
    },
    {
      name: 'a display limit without payment currency',
      trusted: [both],
      payment: { ...requirement, decimals: 6 },
      policy: { maxPayment: usd },
      error: invalidPayment('Payment currency cannot be compared with maxPayment'),
    },
    {
      name: 'a display limit in another currency',
      trusted: [both],
      payment: { ...requirement, currency: 'EUR', decimals: 6 },
      policy: { maxPayment: usd },
      error: invalidPayment('Payment currency cannot be compared with maxPayment'),
    },
    {
      name: 'a display limit without payment decimals',
      trusted: [both],
      payment: { ...requirement, currency: 'USD' },
      policy: { maxPayment: usd },
      error: invalidPayment('Payment decimals are required to enforce maxPayment'),
    },
    {
      name: 'a display limit more precise than the payment asset',
      ...display('0.0000001', 6, 0n),
      error: invalidPayment('maxPayment has more decimal places than the payment asset'),
    },
    {
      name: 'an amount over the display limit',
      ...display('0.000001', 6, 2n),
      error: limitExceeded('Payment exceeds maxPayment'),
    },
    {
      name: 'an amount one unit over a fractional display limit',
      ...display('1.5', 1, 16n),
      error: limitExceeded('Payment exceeds maxPayment'),
    },
    {
      name: 'a display limit without funder-resolved metadata',
      payment: { ...requirement, currency: 'USD', decimals: 6 },
      policy: { maxPayment: usd },
      error: untrusted,
      trusted: [none, ['currency'], ['decimals']],
    },
    {
      name: 'a large payment whose challenge overstates its decimals',
      payment: { ...requirement, amount: 10n ** 12n, currency: 'USD', decimals: 18 },
      policy: { maxPayment: { amount: '0.25', currency: 'USD' } },
      error: untrusted,
      trusted: [none, ['currency'], ['decimals']],
    },
    {
      name: 'a display limit without any payment metadata',
      payment: requirement,
      policy: { maxPayment: usd },
      error: untrusted,
      trusted: [none, ['currency'], ['decimals']],
    },
    {
      name: 'an EVM payment over its own limit',
      payment: { ...evm, amount: 11n },
      policy: { maxPayment: assets },
      error: limitExceeded('Payment exceeds maxPayment'),
    },
    {
      name: 'a non-EVM asset differing only in case',
      payment: { ...requirement, asset: 'pathusd' },
      policy: { maxPayment: assets },
      error: limitExceeded('Payment asset has no maxPayment limit'),
    },
    {
      name: 'an unlisted asset',
      payment: { ...evm, asset: `0x${'cd'.repeat(20)}` },
      policy: { maxPayment: assets },
      error: limitExceeded('Payment asset has no maxPayment limit'),
    },
    {
      name: 'a listed asset on an unlisted network',
      payment: { ...evm, network: 'eip155:1' },
      policy: { maxPayment: assets },
      error: limitExceeded('Payment asset has no maxPayment limit'),
    },
    {
      name: 'any payment under an empty asset list',
      payment: { ...requirement, amount: 0n },
      policy: { maxPayment: [] },
      error: limitExceeded('Payment asset has no maxPayment limit'),
    },
  ])('rejects $name', ({ payment, policy, error, trusted = [both, none] }) => {
    for (const trustedMetadata of trusted)
      expect(
        thrown(() => assertRequirement(payment, resolvePolicy(policy), new Set(trustedMetadata))),
      ).toStrictEqual(error)
  })
})

describe('parseUnits', () => {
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

  test.each(['1.0000001', '1.0000000'])('rejects %s beyond six decimals', (value) => {
    expect(thrown(() => parseUnits(value, 6))).toStrictEqual(
      invalidPayment('maxPayment has more decimal places than the payment asset'),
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
        expect(thrown(() => parseUnits(`${whole}.${kept}${extra}`, kept.length))).toStrictEqual(
          invalidPayment('maxPayment has more decimal places than the payment asset'),
        )
      }),
      properties,
    )
  })

  test('enforces generated display limits exactly at the parsed boundary', () => {
    const limitAmount = fc.record({ whole: amounts, fraction: digits(0, 18) })
    fc.assert(
      fc.property(limitAmount, ({ whole, fraction }) => {
        const value = fraction ? `${whole}.${fraction}` : `${whole}`
        const decimals = fraction.length
        const policy = resolvePolicy({ maxPayment: { amount: value, currency: 'USD' } })
        const at = parseUnits(value, decimals)
        const payment = { ...requirement, currency: 'USD', decimals }

        expect(() =>
          assertRequirement({ ...payment, amount: at }, policy, new Set(both)),
        ).not.toThrow()
        expect(
          thrown(() => assertRequirement({ ...payment, amount: at + 1n }, policy, new Set(both))),
        ).toStrictEqual(limitExceeded('Payment exceeds maxPayment'))
      }),
      properties,
    )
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
