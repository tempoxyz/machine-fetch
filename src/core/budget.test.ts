import { describe, expect, test } from 'vitest'
import type { Funder, TrustedField } from '../interfaces/funder.js'
import type { PaymentContext, PaymentRequirement } from '../interfaces/payment.js'
import type { AssetAmount, Money } from '../interfaces/policy.js'
import { createBudget } from './budget.js'
import { InvalidConfigurationError, InvalidPaymentError, LimitExceededError } from './errors.js'
import { planPayment } from './prepare.js'

const asset = '0x0000000000000000000000000000000000000001'
const context: PaymentContext = { operationId: 'op', signal: new AbortController().signal }

const base: PaymentRequirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: 'eip155:8453',
  asset,
  amount: 0n,
}

/** A plan for `amount`, vouched for by a funder that trusts `trusted`. */
function plan(
  amount: bigint,
  fields: Partial<PaymentRequirement> = {},
  trusted: readonly TrustedField[] = ['currency', 'decimals'],
) {
  const funder: Funder = {
    name: 'funder',
    resolve: (requirement) => ({ requirement: { ...requirement, ...fields }, trusted }),
    prepare: () => undefined,
  }
  return planPayment({ ...base, amount }, { funders: [funder] })
}

const usd = { currency: 'USD', decimals: 6 } as const

describe('createBudget', () => {
  test('reserves, commits, and releases currency payments', async () => {
    const budget = createBudget({ total: { value: '1.5', currency: 'usd' } })
    expect(budget.total).toEqual({ value: '1.5', currency: 'usd' })
    const first = budget(await plan(500_000n, usd), context)
    const second = budget(await plan(700_000n, usd), context)
    expect(budget.reserved()).toEqual({ value: '1.2', currency: 'usd' })
    expect(budget.remaining()).toEqual({ value: '0.3', currency: 'usd' })
    first.commit?.()
    first.commit?.()
    first.release?.()
    second.release?.()
    second.commit?.()
    expect(budget.spent()).toEqual({ value: '0.5', currency: 'usd' })
    expect(budget.reserved()).toEqual({ value: '0', currency: 'usd' })
    expect(budget.remaining()).toEqual({ value: '1', currency: 'usd' })
    expect(Object.isFrozen(budget.remaining())).toBe(true)
  })

  test('counts payments with different decimals against one currency total', async () => {
    const budget = createBudget({ total: { value: '2', currency: 'USD' } })
    budget(await plan(1n, { currency: 'USD', decimals: 0 }), context).commit?.()
    budget(await plan(25n, { currency: 'USD', decimals: 2 }), context).commit?.()
    budget(await plan(5n, { currency: 'USD', decimals: 1 }), context).commit?.()
    expect(budget.spent()).toEqual({ value: '1.75', currency: 'USD' })
    expect(budget.remaining()).toEqual({ value: '0.25', currency: 'USD' })
    expect(budget.total).toEqual({ value: '2', currency: 'USD' })
  })

  test('reserves asset payments', async () => {
    const total: AssetAmount = {
      network: 'eip155:8453',
      asset: asset.toUpperCase().replace('0X', '0x'),
      amount: 10n,
    }
    const budget = createBudget({ total })
    const held = budget(await plan(4n, {}, []), context)
    expect(budget.remaining()).toEqual({ ...total, amount: 6n })
    held.commit?.()
    expect(budget.spent()).toEqual({ ...total, amount: 4n })
    const over = await plan(7n, {}, [])
    expect(() => budget(over, context)).toThrowError(
      new LimitExceededError('Payment exceeds the remaining budget', {
        hint: 'Raise the budget total, or skip the request.',
      }),
    )
  })

  test.each([
    {
      name: 'a payment over the remaining total',
      total: { value: '1', currency: 'USD' } as Money,
      plan: () => plan(1_000_001n, usd),
      error: new LimitExceededError('Payment exceeds the remaining budget', {
        hint: 'Raise the budget total, or skip the request.',
      }),
    },
    {
      name: 'an unvouched currency',
      total: { value: '1', currency: 'USD' } as Money,
      plan: () => plan(1n, usd, ['decimals']),
      error: new InvalidPaymentError(
        'A currency budget requires currency and decimals vouched for by a matching funder or configured token',
      ),
    },
    {
      name: 'unvouched decimals',
      total: { value: '1', currency: 'USD' } as Money,
      plan: () => plan(1n, usd, ['currency']),
      error: new InvalidPaymentError(
        'A currency budget requires currency and decimals vouched for by a matching funder or configured token',
      ),
    },
    {
      name: 'another currency',
      total: { value: '1', currency: 'USD' } as Money,
      plan: () => plan(1n, { currency: 'EUR', decimals: 6 }),
      error: new InvalidPaymentError('Payment currency cannot be compared with the budget'),
    },
    {
      name: 'a payment without decimals',
      total: { value: '1', currency: 'USD' } as Money,
      plan: () => plan(1n, { currency: 'USD' }),
      error: new InvalidPaymentError(
        'Payment decimals are required to count it against the budget',
      ),
    },
    {
      name: 'a payment without a currency',
      total: { value: '1', currency: 'USD' } as Money,
      plan: () => plan(1n, { decimals: 6 }),
      error: new InvalidPaymentError('Payment currency cannot be compared with the budget'),
    },
    {
      name: 'another asset',
      total: { network: 'eip155:1', asset, amount: 10n } as AssetAmount,
      plan: () => plan(1n, {}, []),
      error: new LimitExceededError('Payment asset is outside the budget', {
        hint: 'Pay in the budget asset, or authorize this payment with another budget.',
      }),
    },
  ])('rejects $name', async ({ total, plan, error }) => {
    const budget = createBudget({ total })
    const selected = await plan()
    expect(() => budget(selected, context)).toThrowError(error)
    expect(budget.reserved()).toEqual(createBudget({ total }).reserved())
  })

  test('rejects plans not issued by planPayment', async () => {
    const budget = createBudget({ total: { value: '1', currency: 'USD' } })
    const copy = { ...(await plan(1n, usd)) }
    expect(() => budget(copy, context)).toThrowError(
      new InvalidConfigurationError('Payment plans must come from Payment.plan'),
    )
  })

  test('counts reservations against the remaining total', async () => {
    const budget = createBudget({ total: { value: '1', currency: 'USD' } })
    const held = budget(await plan(600_000n, usd), context)
    const over = await plan(500_000n, usd)
    expect(() => budget(over, context)).toThrowError(
      new LimitExceededError('Payment exceeds the remaining budget', {
        hint: 'Raise the budget total, or skip the request.',
      }),
    )
    held.release?.()
    budget(over, context).commit?.()
    expect(budget.spent()).toEqual({ value: '0.5', currency: 'USD' })
  })

  test('accepts a payment equal to the remaining total', async () => {
    const budget = createBudget({ total: { value: '1', currency: 'USD' } })
    budget(await plan(400_000n, usd), context).commit?.()
    budget(await plan(600_000n, usd), context).commit?.()
    expect(budget.remaining()).toEqual({ value: '0', currency: 'USD' })
  })

  test('keeps reservations when a payment raises the scale', async () => {
    const budget = createBudget({ total: { value: '3', currency: 'USD' } })
    const held = budget(await plan(1n, { currency: 'USD', decimals: 0 }), context)
    budget(await plan(25n, { currency: 'USD', decimals: 2 }), context)
    expect(budget.reserved()).toEqual({ value: '1.25', currency: 'USD' })
    held.release?.()
    expect(budget.reserved()).toEqual({ value: '0.25', currency: 'USD' })
    expect(budget.remaining()).toEqual({ value: '2.75', currency: 'USD' })
  })

  test.each([
    { total: '1.25', spend: 125n, decimals: 2, remaining: '0' },
    { total: '1.05', spend: 1n, decimals: 2, remaining: '1.04' },
    { total: '10.5', spend: 5n, decimals: 1, remaining: '10' },
  ])('keeps the decimals of a $total total', async ({ total, spend, decimals, remaining }) => {
    const budget = createBudget({ total: { value: total, currency: 'USD' } })
    expect(budget.total).toEqual({ value: total, currency: 'USD' })
    budget(await plan(spend, { currency: 'USD', decimals }), context).commit?.()
    expect(budget.remaining()).toEqual({ value: remaining, currency: 'USD' })
  })

  test.each([
    { total: { value: '1', currency: ' ' }, message: 'total currency must be a non-empty string' },
    {
      total: { value: '-1', currency: 'USD' },
      message: 'total value must be a non-negative decimal string',
    },
  ])('names the total in the error for $total.value $total.currency', ({ total, message }) => {
    expect(() => createBudget({ total })).toThrowError(new InvalidConfigurationError(message))
  })

  test.each([
    { name: 'an empty currency', total: { value: '1', currency: ' ' } },
    { name: 'a negative amount', total: { value: '-1', currency: 'USD' } },
    { name: 'a missing total', total: undefined },
    { name: 'a negative asset amount', total: { network: 'eip155:1', asset, amount: -1n } },
  ])('rejects $name', ({ total }) => {
    expect(() => createBudget({ total: total as never })).toThrowError(InvalidConfigurationError)
  })
})
