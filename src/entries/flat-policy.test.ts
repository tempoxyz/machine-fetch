import { x402Client } from '@x402/core/client'
import { describe, expect, test } from 'vitest'
import { Errors, MachineFetch, Payment } from '../index.js'
import { MppxFetch } from './mppx.js'
import { X402Fetch } from './x402.js'

const removed = new Errors.InvalidConfigurationError(
  'The policy option was removed; pass maxPayment and the other policy fields directly',
)
const policy = { maxPayment: { amount: '0.01', currency: 'USD' } }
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
    { name: 'MachineFetch.create', run: () => MachineFetch.create({ methods: [], ...legacy }) },
    { name: 'MachineFetch.from', run: () => MachineFetch.from(client, legacy) },
    { name: 'X402Fetch.from', run: () => X402Fetch.from(new x402Client(), legacy) },
    { name: 'MppxFetch.extension', run: () => MppxFetch.extension(legacy) },
  ])('$name rejects it instead of dropping every limit', ({ run }) => {
    expect(run).toThrow(removed)
  })

  test('Payment.plan rejects it instead of dropping every limit', async () => {
    await expect(Payment.plan(requirement, legacy)).rejects.toStrictEqual(removed)
  })

  test('an explicit undefined policy key is rejected too', () => {
    expect(() =>
      MachineFetch.from(client, { policy: undefined } as Record<string, unknown>),
    ).toThrow(removed)
  })
})
