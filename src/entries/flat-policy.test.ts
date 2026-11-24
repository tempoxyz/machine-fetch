import { describe, expect, test } from 'vitest'
import { Errors, MachineFetch, Payment } from '../index.js'
import { MppxFunder } from './mppx.js'

const removed = new Errors.InvalidConfigurationError(
  'The policy option was removed; pass maxPayment and the other policy fields directly',
)
const policy = { maxPayment: { value: '0.01', currency: 'USD' } }
const funders = [{ name: 'custom', prepare: () => undefined }]
const client: Payment.Client = {
  bind: () => ({ fetch: async () => new Response(), raw: globalThis.fetch }),
}
const requirement: Payment.Requirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: 'eip155:8453',
  asset: '0x0000000000000000000000000000000000000001',
  amount: 1n,
}

/** Options as an untyped or pre-upgrade caller builds them, outside an object-literal check. */
const legacy = { policy } as Record<string, unknown>

describe('the removed nested policy option', () => {
  test.each<{ name: string; run: () => unknown }>([
    { name: 'MachineFetch.create', run: () => MachineFetch.create({ client, ...legacy }) },
    { name: 'MppxFunder.from', run: () => MppxFunder.from({ funders, ...legacy }) },
  ])('$name rejects it instead of dropping every limit', ({ run }) => {
    expect(run).toThrow(removed)
  })

  test('Payment.plan rejects it instead of dropping every limit', async () => {
    await expect(Payment.plan(requirement, legacy)).rejects.toStrictEqual(removed)
  })

  test('the renamed deadlineSeconds is rejected instead of falling back to a default', async () => {
    const renamed = new Errors.InvalidConfigurationError(
      'deadlineSeconds was renamed deadlineMs; pass the duration in milliseconds',
    )
    const options = { deadlineSeconds: 20 } as Record<string, unknown>
    expect(() => MachineFetch.create({ client, ...options })).toThrow(renamed)
    expect(() => MppxFunder.from({ funders, ...options })).toThrow(renamed)
    await expect(Payment.plan(requirement, options)).rejects.toStrictEqual(renamed)
  })

  test("a custom funder's renamed defaultDeadlineSeconds is rejected", () => {
    const funder = { name: 'custom', prepare: () => undefined, defaultDeadlineSeconds: 20 }
    expect(() => MachineFetch.create({ client, funders: [funder] as never })).toThrow(
      new Errors.InvalidConfigurationError(
        'defaultDeadlineSeconds was renamed defaultDeadlineMs; pass the duration in milliseconds',
      ),
    )
  })

  test('an explicit undefined policy key is rejected too', () => {
    expect(() =>
      MachineFetch.create({ client, ...({ policy: undefined } as Record<string, unknown>) }),
    ).toThrow(removed)
  })
})
