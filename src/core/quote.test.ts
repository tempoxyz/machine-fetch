import { describe, expect, test, vi } from 'vitest'
import type { Funder, FundingQuote, QuoteContext } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import { InvalidConfigurationError } from './errors.js'
import { planPayment, quotePayment } from './prepare.js'

const requirement: PaymentRequirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: 'eip155:8453',
  asset: '0x0000000000000000000000000000000000000001',
  amount: 100n,
}
const usdc = { network: 'eip155:1', asset: '0x00000000000000000000000000000000000000aa' }
const dai = { network: 'eip155:1', asset: '0x00000000000000000000000000000000000000bb' }

function funder(quotes: unknown, extra: Partial<Funder> = {}): Funder {
  return { name: 'quoter', prepare: () => undefined, quote: () => quotes as never, ...extra }
}

describe('quotePayment', () => {
  test('ranks quotes and labels them with the funder', async () => {
    const quotes: FundingQuote[] = [
      { route: 'usdc-dear', maxDebit: [{ ...usdc, amount: 120n }] },
      { route: 'dai', maxDebit: [{ ...dai, amount: 101n }], fees: [{ ...dai, amount: 1n }] },
      { route: 'usdc-cheap', maxDebit: [{ ...usdc, amount: 110n }] },
      { route: 'usdc-same', maxDebit: [{ ...usdc, amount: 110n }] },
      { route: 'held', maxDebit: [], expiresAt: Date.now() + 60_000 },
    ]
    const plan = await planPayment(requirement, { funders: [funder(quotes)] })
    const ranked = await quotePayment(plan)
    expect(ranked.map((quote) => quote.route)).toEqual([
      'held',
      'usdc-cheap',
      'usdc-same',
      'usdc-dear',
      'dai',
    ])
    expect(ranked[0]).toMatchObject({ funder: 'quoter' })
    expect(Object.isFrozen(ranked)).toBe(true)
    expect(Object.isFrozen(ranked[1])).toBe(true)
  })

  test('drops expired quotes and those over maxFundingSpend', async () => {
    const quotes: FundingQuote[] = [
      { route: 'expired', maxDebit: [], expiresAt: Date.now() - 1 },
      { route: 'over', maxDebit: [{ ...usdc, amount: 201n }] },
      { route: 'unlimited asset', maxDebit: [{ ...dai, amount: 1n }] },
      { route: 'fits', maxDebit: [{ ...usdc, amount: 200n }] },
    ]
    const plan = await planPayment(requirement, {
      funders: [funder(quotes, { enforcesFundingSpend: true })],
      maxFundingSpend: [{ ...usdc, amount: 200n }],
    })
    expect((await quotePayment(plan)).map((quote) => quote.route)).toEqual(['fits'])
  })

  test('passes policy, signal, and payer but no operation', async () => {
    const quote = vi.fn((_: PaymentRequirement, __: QuoteContext) => [])
    const signal = new AbortController().signal
    const plan = await planPayment(requirement, {
      funders: [{ name: 'quoter', defaultDeadlineMs: 600_000, prepare: () => undefined, quote }],
    })
    await quotePayment(plan, { signal, payer: '0xpayer' })
    const [selected, context] = quote.mock.calls[0] as [PaymentRequirement, QuoteContext]
    expect(selected).toBe(plan.requirement)
    expect(context).toEqual({
      policy: { ...plan.policy, deadlineMs: 600_000 },
      signal,
      payer: '0xpayer',
    })
    expect(Object.isFrozen(context)).toBe(true)
    await quotePayment(plan)
    expect(quote.mock.calls[1]?.[1]).not.toHaveProperty('payer')
  })

  test.each([
    { name: 'a plan without a funder', funders: [] },
    { name: 'a funder without quote', funders: [{ name: 'plain', prepare: () => undefined }] },
  ])('returns no quotes for $name', async ({ funders }) => {
    const plan = await planPayment(requirement, { funders })
    expect(await quotePayment(plan)).toEqual([])
  })

  test.each([
    { name: 'a non-array', quotes: {} },
    { name: 'a non-object quote', quotes: [1] },
    { name: 'a missing route', quotes: [{ maxDebit: [] }] },
    { name: 'a non-array maxDebit', quotes: [{ route: 'r', maxDebit: {} }] },
    { name: 'a negative debit', quotes: [{ route: 'r', maxDebit: [{ ...usdc, amount: -1n }] }] },
    { name: 'non-array fees', quotes: [{ route: 'r', maxDebit: [], fees: 1 }] },
    { name: 'a malformed fee', quotes: [{ route: 'r', maxDebit: [], fees: [{ ...usdc }] }] },
    { name: 'a non-finite expiry', quotes: [{ route: 'r', maxDebit: [], expiresAt: Number.NaN }] },
  ])('rejects $name', async ({ quotes }) => {
    const plan = await planPayment(requirement, { funders: [funder(quotes)] })
    await expect(quotePayment(plan)).rejects.toThrowError(
      new InvalidConfigurationError('Invalid funder quote'),
    )
  })

  test('rejects copied plans, invalid payers, and aborted signals', async () => {
    const plan = await planPayment(requirement, { funders: [funder([])] })
    await expect(quotePayment({ ...plan })).rejects.toThrowError(
      new InvalidConfigurationError('Payment plans must come from Payment.plan'),
    )
    await expect(quotePayment(plan, { payer: ' ' })).rejects.toThrowError(
      new InvalidConfigurationError('Payer must be a non-empty string'),
    )
    await expect(quotePayment(plan, { signal: AbortSignal.abort() })).rejects.toThrow()
  })

  test('rejects when the signal aborts while quoting', async () => {
    const controller = new AbortController()
    const plan = await planPayment(requirement, {
      funders: [
        funder(undefined, {
          quote: () => {
            controller.abort(new Error('stop'))
            return []
          },
        }),
      ],
    })
    await expect(quotePayment(plan, { signal: controller.signal })).rejects.toThrow('stop')
  })
})
