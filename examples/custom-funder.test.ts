import { Payment, Policy } from 'machine-fetch'
import { describe, expect, test } from 'vitest'
import { treasuryFunder } from './custom-funder.js'

const pathUsd = '0x20c0000000000000000000000000000000000000'
const network = 'eip155:4217'
const charge = {
  protocol: 'mpp',
  method: 'tempo',
  intent: 'charge',
  network,
  asset: pathUsd,
  amount: 100_000n,
} as const

const funder = treasuryFunder({ ensureBalance: async () => undefined }, [
  { network, asset: pathUsd, currency: 'USD', decimals: 6 },
])
const maxPayment = { amount: '0.25', currency: 'USD' }

describe('treasury funder example', () => {
  test('vouches for configured metadata', async () => {
    const plan = await Payment.plan(charge, { funders: [funder], maxPayment })
    expect(plan.funder?.name).toBe('treasury')
    expect(plan.requirement).toMatchObject({ currency: 'USD', decimals: 6 })
  })

  test.each([
    { name: 'a server that understates decimals', requirement: { ...charge, decimals: 2 } },
    { name: 'an unconfigured token', requirement: { ...charge, asset: `0x${'1'.repeat(40)}` } },
    { name: 'a session', requirement: { ...charge, intent: 'session' } },
  ])('rejects $name', async ({ requirement }) => {
    await expect(
      Payment.plan(requirement, { funders: [funder], maxPayment }),
    ).rejects.toBeInstanceOf(Policy.InvalidPaymentError)
  })
})
