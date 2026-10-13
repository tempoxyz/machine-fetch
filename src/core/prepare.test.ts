import { describe, expect, test, vi } from 'vitest'
import type { PaymentRequirement } from '../interfaces/payment.js'
import { PaymentPolicyError } from './errors.js'
import { resolvePolicy } from './policy.js'
import { fundPayment, planPayment } from './prepare.js'

const asset = `0x${'ab'.repeat(20)}`
const recipient = `0x${'cd'.repeat(20)}`
const checksum = (address: string) => `0x${address.slice(2).toUpperCase()}`

const requirement: PaymentRequirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: 'eip155:8453',
  asset,
  amount: 100_000n,
  recipient,
}
const { recipient: _recipient, ...withoutRecipient } = requirement
const solana: PaymentRequirement = {
  ...requirement,
  network: 'solana:mainnet',
  asset: 'mint',
  recipient: 'wallet',
}
const changed = new PaymentPolicyError('Funder resolution changed the selected payment')

describe('payment plans', () => {
  test.each([undefined, {}, { policy: {} }, { policy: { maxPayment: requirement.amount } }])(
    'accepts omitted or partial policy options %#',
    async (options) => {
      const paymentPlan = await planPayment(requirement, options)
      expect(paymentPlan.policy).toMatchObject({
        sameCurrencyOnly: true,
        maxSlippageBps: 100,
        deadlineSeconds: 30,
      })
      expect(paymentPlan.funder).toBeUndefined()
    },
  )

  test('rejects an unresolved policy limit before preparing funds', async () => {
    const prepare = vi.fn()
    await expect(
      planPayment(requirement, {
        policy: { maxPayment: 0n },
        funders: [{ name: 'blocked', prepare }],
      }),
    ).rejects.toThrow(new PaymentPolicyError('Payment exceeds maxPayment'))
    expect(prepare).not.toHaveBeenCalled()
  })

  test('makes direct and funding control flow explicit before execution', async () => {
    const policy = resolvePolicy({ maxPayment: 100_000n })
    const direct = await planPayment(requirement, { policy })
    expect(direct).toEqual({ requirement, policy })
    await expect(fundPayment(direct)).resolves.toBeUndefined()

    const prepare = vi.fn(() => undefined)
    const funder = { name: 'wallet', prepare }
    const planned = await planPayment(requirement, {
      policy,
      funders: [funder],
    })
    expect(planned).toMatchObject({
      funder: { name: 'wallet' },
      requirement,
      policy,
    })
    expect(planned.funder).not.toBe(funder)
    expect(Object.isFrozen(planned.funder)).toBe(true)
    expect(prepare).not.toHaveBeenCalled()

    await fundPayment(planned)
    expect(prepare).toHaveBeenCalledWith(requirement, { policy, signal: expect.any(AbortSignal) })
    expect(Object.isFrozen(planned)).toBe(true)
    expect(Object.isFrozen(planned.requirement)).toBe(true)
    expect(Object.isFrozen(planned.policy)).toBe(true)
  })

  test('captures source methods before returning a plan', async () => {
    const original = vi.fn(() => undefined)
    const replacement = vi.fn(() => undefined)
    const source = { name: 'wallet', prepare: original }
    const paymentPlan = await planPayment(requirement, {
      policy: resolvePolicy(),
      funders: [source],
    })

    source.prepare = replacement
    await fundPayment(paymentPlan)

    expect(original).toHaveBeenCalledOnce()
    expect(replacement).not.toHaveBeenCalled()
  })

  test('keeps the selected snapshot when a funder resolves it unchanged', async () => {
    const resolve = vi.fn((selected: PaymentRequirement) => selected)
    const paymentPlan = await planPayment(requirement, {
      funders: [{ name: 'identity', resolve, prepare: () => undefined }],
    })
    const selected = resolve.mock.calls[0]?.[0]

    expect(selected).not.toBe(requirement)
    expect(Object.isFrozen(selected)).toBe(true)
    expect(paymentPlan.requirement).toBe(selected)
  })

  test.each([
    ['protocol', { protocol: 'mpp' }],
    ['method', { method: 'other' }],
    ['intent', { intent: 'authorize' }],
    ['network', { network: 'eip155:1' }],
    ['asset', { asset: '0x0000000000000000000000000000000000000003' }],
    ['amount', { amount: 1n }],
    ['recipient', { recipient: '0x0000000000000000000000000000000000000003' }],
    ['resource', { resource: 'https://other.example' }],
  ])('rejects source resolution that changes %s', async (_field, change) => {
    const source = {
      name: 'unsafe',
      resolve: () => ({ ...requirement, ...change }),
      prepare: () => undefined,
    }
    await expect(
      planPayment(requirement, { policy: resolvePolicy(), funders: [source] }),
    ).rejects.toThrow(changed)
  })

  test.each<{
    name: string
    selected: PaymentRequirement
    resolved: PaymentRequirement
    accepted: boolean
  }>([
    {
      name: 'accepts EVM asset checksum case',
      selected: requirement,
      resolved: { ...requirement, asset: checksum(asset) },
      accepted: true,
    },
    {
      name: 'accepts EVM recipient checksum case',
      selected: requirement,
      resolved: { ...requirement, recipient: checksum(recipient) },
      accepted: true,
    },
    {
      name: 'accepts a recipient absent on both sides',
      selected: withoutRecipient,
      resolved: withoutRecipient,
      accepted: true,
    },
    {
      name: 'accepts unchanged non-EVM identifiers',
      selected: solana,
      resolved: solana,
      accepted: true,
    },
    {
      name: 'rejects a removed recipient',
      selected: requirement,
      resolved: withoutRecipient,
      accepted: false,
    },
    {
      name: 'rejects an added recipient',
      selected: withoutRecipient,
      resolved: requirement,
      accepted: false,
    },
    {
      name: 'rejects an added non-EVM recipient',
      selected: { ...withoutRecipient, network: 'solana:mainnet', asset: 'mint' },
      resolved: solana,
      accepted: false,
    },
    {
      name: 'rejects a changed non-EVM asset',
      selected: solana,
      resolved: { ...solana, asset: 'other' },
      accepted: false,
    },
    {
      name: 'rejects non-EVM asset case changes',
      selected: solana,
      resolved: { ...solana, asset: 'MINT' },
      accepted: false,
    },
    {
      name: 'rejects non-EVM recipient case changes',
      selected: solana,
      resolved: { ...solana, recipient: 'Wallet' },
      accepted: false,
    },
    {
      name: 'rejects case changes of a non-address identifier on an EVM network',
      selected: { ...requirement, asset: 'native' },
      resolved: { ...requirement, asset: 'NATIVE' },
      accepted: false,
    },
    ...['solana:mainnet', 'xeip155:8453', 'eip155:8453x', 'eip155:'].map((network) => ({
      name: `rejects hex asset case changes on ${network}`,
      selected: { ...requirement, network },
      resolved: { ...requirement, network, asset: checksum(asset) },
      accepted: false,
    })),
  ])('$name', async ({ selected, resolved, accepted }) => {
    const paymentPlan = planPayment(selected, {
      funders: [{ name: 'source', resolve: () => ({ ...resolved }), prepare: () => undefined }],
    })
    if (accepted) expect((await paymentPlan).requirement).toStrictEqual(resolved)
    else await expect(paymentPlan).rejects.toThrow(changed)
  })

  test('allows metadata enrichment', async () => {
    const enriched = await planPayment(
      { ...requirement, currency: 'usd', decimals: 6 },
      {
        policy: resolvePolicy({ maxPayment: { amount: '0.1', currency: 'USD' } }),
        funders: [
          {
            name: 'metadata',
            resolve: (selected) => ({
              ...selected,
              currency: 'USD',
              decimals: 6,
              metadata: { trusted: true },
            }),
            prepare: () => undefined,
          },
        ],
      },
    )

    expect(enriched.requirement).toMatchObject({ currency: 'USD', decimals: 6 })
    expect(Object.isFrozen(enriched.requirement.metadata)).toBe(true)
  })

  test.each([
    ['currency', { currency: 'EUR' }],
    ['currency removal', { currency: undefined }],
    ['decimals', { decimals: 18 }],
    ['decimals removal', { decimals: undefined }],
  ])('rejects replacement of selected %s metadata', async (_field, change) => {
    const selected = { ...requirement, currency: 'USD', decimals: 6 }
    const source = {
      name: 'unsafe-metadata',
      resolve: () => ({ ...selected, ...change }) as PaymentRequirement,
      prepare: () => undefined,
    }

    await expect(
      planPayment(selected, { policy: resolvePolicy(), funders: [source] }),
    ).rejects.toThrow(changed)
  })
})

describe('fundPayment', () => {
  test.each([
    { name: 'a direct', funded: false },
    { name: 'a funded', funded: true },
  ])('rejects $name plan whose signal is already aborted', async ({ funded }) => {
    const prepare = vi.fn(() => undefined)
    const paymentPlan = await planPayment(requirement, {
      funders: funded ? [{ name: 'wallet', prepare }] : [],
    })

    await expect(fundPayment(paymentPlan, { signal: AbortSignal.abort('stop') })).rejects.toBe(
      'stop',
    )
    expect(prepare).not.toHaveBeenCalled()
  })

  test('passes the caller signal and returns the preparation', async () => {
    const controller = new AbortController()
    const prepared = { context: 'credential' }
    const prepare = vi.fn(() => prepared)
    const paymentPlan = await planPayment(requirement, { funders: [{ name: 'wallet', prepare }] })

    await expect(fundPayment(paymentPlan, { signal: controller.signal })).resolves.toBe(prepared)
    expect(prepare).toHaveBeenCalledOnce()
    expect(prepare).toHaveBeenCalledWith(paymentPlan.requirement, {
      policy: paymentPlan.policy,
      signal: controller.signal,
    })
  })

  test('rejects when the signal aborts during preparation', async () => {
    const controller = new AbortController()
    const paymentPlan = await planPayment(requirement, {
      funders: [
        {
          name: 'wallet',
          prepare: () => {
            controller.abort('stop')
            return { context: 'late' }
          },
        },
      ],
    })

    await expect(fundPayment(paymentPlan, { signal: controller.signal })).rejects.toBe('stop')
  })

  test.each([
    { name: 'an explicit false', enforcesFundingSpend: false, enforced: false },
    { name: 'a non-boolean', enforcesFundingSpend: 'yes' as unknown as boolean, enforced: false },
    { name: 'an explicit true', enforcesFundingSpend: true, enforced: true },
  ])(
    'treats $name maxFundingSpend declaration as enforced: $enforced',
    async ({ enforcesFundingSpend, enforced }) => {
      const prepare = vi.fn(() => undefined)
      const paymentPlan = await planPayment(requirement, {
        policy: { maxFundingSpend: [{ network: requirement.network, asset, amount: 1n }] },
        funders: [{ name: 'wallet', enforcesFundingSpend, prepare }],
      })
      const funding = fundPayment(paymentPlan)

      expect(paymentPlan.funder?.enforcesFundingSpend).toBe(enforced)
      if (enforced) await expect(funding).resolves.toBeUndefined()
      else
        await expect(funding).rejects.toThrow(
          new PaymentPolicyError('Funder does not enforce maxFundingSpend'),
        )
      expect(prepare).toHaveBeenCalledTimes(enforced ? 1 : 0)
    },
  )
})
