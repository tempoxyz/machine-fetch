import { describe, expect, test, vi } from 'vitest'
import { type ObservedEvent as MachineFetchEvent, observe } from '../../test/observe.js'
import type { Funder, PaymentPlan, PaymentPreparation, TrustedField } from '../interfaces/funder.js'
import type { PaymentContext, PaymentRequirement, PaymentToken } from '../interfaces/payment.js'
import { InvalidConfigurationError, InvalidPaymentError, LimitExceededError } from './errors.js'
import { resolvePolicy } from './policy.js'
import { createBeforePayment, createPaymentLifecycle, fundPayment, planPayment } from './prepare.js'
import { neverAborted } from './time.js'

const asset = `0x${'ab'.repeat(20)}`
const recipient = `0x${'cd'.repeat(20)}`
const checksum = (address: string) => `0x${address.slice(2).toUpperCase()}`
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/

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
const receipt = { status: 'available', network: requirement.network, asset, amount: 1n } as const

const configuration = (message: string) => new InvalidConfigurationError(message)
const changed = configuration('Funder resolution changed the selected payment')
const forged = configuration('Payment plans must come from Payment.plan')
const unenforced = configuration('Funder does not enforce maxFundingSpend')

function context(signal: AbortSignal = neverAborted()): PaymentContext {
  return { operationId: 'attempt-1', signal }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

describe('planPayment', () => {
  test.each([
    undefined,
    {},
    { maxSlippageBps: undefined },
    { maxPayment: [{ network: requirement.network, asset, amount: 100_000n }] },
  ])('accepts omitted or partial policy options %#', async (options) => {
    const paymentPlan = await planPayment(requirement, options)

    expect(paymentPlan.policy).toMatchObject({
      sameCurrencyOnly: true,
      maxSlippageBps: 100,
      deadlineMs: 30_000,
    })
    expect(paymentPlan.funder).toBeUndefined()
  })

  test('rejects invalid policy before resolving funders', async () => {
    const resolve = vi.fn()
    await expect(
      planPayment(requirement, {
        maxSlippageBps: -1,
        funders: [{ name: 'wallet', resolve, prepare: vi.fn() }],
      }),
    ).rejects.toStrictEqual(configuration('maxSlippageBps must be an integer from 0 to 10000'))
    expect(resolve).not.toHaveBeenCalled()
  })

  test('rejects a payment over its limit before preparing funds', async () => {
    const prepare = vi.fn()
    await expect(
      planPayment(requirement, {
        maxPayment: [{ network: requirement.network, asset, amount: 99_999n }],
        funders: [{ name: 'blocked', prepare }],
      }),
    ).rejects.toStrictEqual(new LimitExceededError('Payment exceeds maxPayment'))
    expect(prepare).not.toHaveBeenCalled()
  })

  test('applies policy to the resolved requirement', async () => {
    const policy = { maxPayment: { value: '0.1', currency: 'USD' } }
    const metadata: Funder = {
      name: 'metadata',
      resolve: (selected) => ({
        requirement: { ...selected, currency: 'USD', decimals: 6 },
        trusted: ['currency', 'decimals'],
      }),
      prepare: () => undefined,
    }

    await expect(
      planPayment(requirement, { ...policy, funders: [metadata] }),
    ).resolves.toMatchObject({
      requirement: { currency: 'USD', decimals: 6 },
    })
  })

  const display = { maxPayment: { value: '0.25', currency: 'USD' } }
  // The challenge claims 18 decimals, which would let 10^12 units pass a $0.25 cap.
  const claimed = { ...requirement, amount: 10n ** 12n, currency: 'USD', decimals: 18 }
  const untrusted = new InvalidPaymentError(
    'A currency maxPayment requires currency and decimals vouched for by a matching funder or configured token',
    {},
  )
  const vouching = (trusted: readonly TrustedField[]): Funder => ({
    name: 'metadata',
    resolve: (selected) => ({ requirement: selected, trusted }),
    prepare: vi.fn(),
  })

  test.each<{ name: string; funders: readonly Funder[] }>([
    { name: 'no funder', funders: [] },
    {
      name: 'only declining funders',
      funders: [{ name: 'declines', resolve: () => undefined, prepare: vi.fn() }],
    },
    { name: 'a catch-all funder', funders: [{ name: 'catch-all', prepare: vi.fn() }] },
    {
      name: 'a funder passing server metadata through',
      funders: [{ name: 'passthrough', resolve: (selected) => selected, prepare: vi.fn() }],
    },
    { name: 'a funder vouching for nothing', funders: [vouching([])] },
    { name: 'a funder vouching only for currency', funders: [vouching(['currency'])] },
    { name: 'a funder vouching only for decimals', funders: [vouching(['decimals'])] },
  ])('rejects a currency maxPayment with challenge metadata and $name', async ({ funders }) => {
    await expect(planPayment(claimed, { ...display, funders })).rejects.toStrictEqual(untrusted)
  })

  test('evaluates a currency maxPayment with metadata a resolving funder vouches for', async () => {
    const resolve = vi.fn((selected: PaymentRequirement) => ({
      requirement: selected,
      trusted: ['decimals', 'currency'] as const,
    }))
    const funders = [{ name: 'metadata', resolve, prepare: vi.fn() }]

    await expect(planPayment(claimed, { ...display, funders })).resolves.toMatchObject({
      requirement: { decimals: 18 },
    })
    expect(resolve).toHaveBeenCalledOnce()
  })

  test.each<{ name: string; funders: readonly Funder[] }>([
    { name: 'no funder', funders: [] },
    { name: 'a catch-all funder', funders: [{ name: 'catch-all', prepare: vi.fn() }] },
  ])('enforces an asset maxPayment with $name', async ({ funders }) => {
    const policy = { maxPayment: [{ network: requirement.network, asset, amount: 99_999n }] }

    await expect(planPayment(requirement, { ...policy, funders })).rejects.toStrictEqual(
      new LimitExceededError('Payment exceeds maxPayment'),
    )
  })

  test('makes direct and funding control flow explicit before execution', async () => {
    const policy = resolvePolicy({ maxSlippageBps: 50 })
    const direct = await planPayment(requirement, { ...policy })
    expect(direct).toStrictEqual({ requirement, policy, trusted: [] })
    await expect(fundPayment(direct)).resolves.toBeUndefined()

    const prepare = vi.fn(() => undefined)
    const funder = { name: 'wallet', prepare }
    const planned = await planPayment(requirement, { ...policy, funders: [funder] })

    expect(planned).toMatchObject({ funder: { name: 'wallet' }, requirement, policy })
    expect(planned.funder).not.toBe(funder)
    expect(Object.isFrozen(planned)).toBe(true)
    expect(Object.isFrozen(planned.funder)).toBe(true)
    expect(Object.isFrozen(planned.requirement)).toBe(true)
    expect(Object.isFrozen(planned.policy)).toBe(true)
    expect(prepare).not.toHaveBeenCalled()
  })

  test.each<{ name: string; funder: Funder; keys: readonly string[] }>([
    {
      name: 'a catch-all funder',
      funder: { name: 'wallet', prepare: () => undefined },
      keys: ['name', 'enforcesFundingSpend', 'prepare'],
    },
    {
      name: 'a resolving funder',
      funder: { name: 'wallet', resolve: (value) => value, prepare: () => undefined },
      keys: ['name', 'enforcesFundingSpend', 'resolve', 'prepare'],
    },
    {
      name: 'a funder with a default deadline',
      funder: { name: 'bridge', defaultDeadlineMs: 300_000, prepare: () => undefined },
      keys: ['name', 'enforcesFundingSpend', 'defaultDeadlineMs', 'prepare'],
    },
  ])('snapshots only the contract fields of $name', async ({ funder, keys }) => {
    const paymentPlan = await planPayment(requirement, {
      funders: [{ ...funder, extra: true } as Funder],
    })
    expect(Object.keys(paymentPlan.funder ?? {})).toEqual(keys)
  })

  test('captures funder methods bound to their funder before returning a plan', async () => {
    const original = vi.fn(function (this: unknown) {
      return this === source ? { funding: receipt } : undefined
    })
    const replacement = vi.fn(() => undefined)
    const source = {
      name: 'wallet',
      accepts: true,
      resolve(this: { accepts: boolean }, selected: PaymentRequirement) {
        return this.accepts ? selected : undefined
      },
      prepare: original,
    }
    const paymentPlan = await planPayment(requirement, { funders: [source] })

    source.prepare = replacement
    await expect(fundPayment(paymentPlan)).resolves.toStrictEqual({ funding: receipt })
    expect(original).toHaveBeenCalledOnce()
    expect(replacement).not.toHaveBeenCalled()
  })

  test('selects the first funder that resolves the payment', async () => {
    const first = vi.fn(() => undefined)
    const paymentPlan = await planPayment(requirement, {
      funders: [
        { name: 'declines', resolve: first, prepare: () => undefined },
        { name: 'selected', resolve: (value) => value, prepare: () => undefined },
        { name: 'later', prepare: () => undefined },
      ],
    })

    expect(first).toHaveBeenCalledOnce()
    expect(paymentPlan.funder?.name).toBe('selected')
  })

  test('keeps the selected snapshot when every funder declines', async () => {
    const paymentPlan = await planPayment(requirement, {
      funders: [{ name: 'declines', resolve: () => undefined, prepare: () => undefined }],
    })

    expect(paymentPlan.funder).toBeUndefined()
    expect(paymentPlan.requirement).toStrictEqual(requirement)
    expect(paymentPlan.requirement).not.toBe(requirement)
    expect(Object.isFrozen(paymentPlan.requirement)).toBe(true)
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

  test('reports malformed challenge decimals as an invalid payment, not a funder change', async () => {
    await expect(
      planPayment(
        { ...requirement, decimals: Number.NaN },
        { funders: [{ name: 'identity', resolve: (selected) => selected, prepare: vi.fn() }] },
      ),
    ).rejects.toStrictEqual(
      new InvalidPaymentError('Payment decimals must be an integer from 0 to 255'),
    )
  })

  test('snapshots a resolved requirement so later mutation cannot change the plan', async () => {
    const resolved = { ...requirement, currency: 'USD', metadata: { trusted: true } }
    const paymentPlan = await planPayment(requirement, {
      funders: [{ name: 'metadata', resolve: () => resolved, prepare: () => undefined }],
    })

    resolved.currency = 'EUR'
    resolved.metadata.trusted = false
    expect(paymentPlan.requirement).toMatchObject({ currency: 'USD', metadata: { trusted: true } })
    expect(Object.isFrozen(paymentPlan.requirement.metadata)).toBe(true)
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
  ])('rejects funder resolution that changes %s', async (_field, change) => {
    const source = {
      name: 'unsafe',
      resolve: () => ({ ...requirement, ...change }),
      prepare: () => undefined,
    }
    await expect(planPayment(requirement, { funders: [source] })).rejects.toStrictEqual(changed)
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
      name: 'accepts currency in another case',
      selected: { ...requirement, currency: 'usd' },
      resolved: { ...requirement, currency: 'USD' },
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
    ...['solana:mainnet', 'xeip155:8453', 'eip155:8453x', 'eip155:', 'eip155:08453'].map(
      (network) => ({
        name: `rejects hex asset case changes on ${network}`,
        selected: { ...requirement, network },
        resolved: { ...requirement, network, asset: checksum(asset) },
        accepted: false,
      }),
    ),
  ])('$name', async ({ selected, resolved, accepted }) => {
    const paymentPlan = planPayment(selected, {
      funders: [{ name: 'source', resolve: () => ({ ...resolved }), prepare: () => undefined }],
    })
    if (accepted) expect((await paymentPlan).requirement).toStrictEqual(resolved)
    else await expect(paymentPlan).rejects.toStrictEqual(changed)
  })

  test.each([
    {
      name: 'clears the unbounded-funding flag',
      selected: { ...requirement, unboundedFunding: true },
      resolved: requirement,
    },
    {
      name: 'sets the unbounded-funding flag',
      selected: requirement,
      resolved: { ...requirement, unboundedFunding: true },
    },
  ])('rejects a funder that $name', async ({ selected, resolved }) => {
    const source = { name: 'source', resolve: () => resolved, prepare: () => undefined }
    await expect(planPayment(selected, { funders: [source] })).rejects.toStrictEqual(changed)
  })

  test('treats an explicit false unbounded-funding flag as unset', async () => {
    const resolved = { ...requirement, unboundedFunding: false }
    const source = { name: 'source', resolve: () => resolved, prepare: () => undefined }
    expect((await planPayment(requirement, { funders: [source] })).requirement).toStrictEqual(
      resolved,
    )
  })

  const ceiling = [{ network: requirement.network, asset, amount: 1n }]
  const unbounded = new LimitExceededError(
    "maxFundingSpend cannot bound the payment client's own funding",
  )

  test.each<{ name: string; funders: readonly Funder[] }>([
    { name: 'no funder matches', funders: [] },
    {
      name: 'a spend-enforcing funder matches',
      funders: [{ name: 'source', enforcesFundingSpend: true, prepare: () => undefined }],
    },
  ])('rejects unbounded client funding under maxFundingSpend when $name', async ({ funders }) => {
    const prepare = vi.fn()
    await expect(
      planPayment(
        { ...requirement, unboundedFunding: true },
        { maxFundingSpend: ceiling, funders: [...funders, { name: 'later', prepare }] },
      ),
    ).rejects.toStrictEqual(unbounded)
    expect(prepare).not.toHaveBeenCalled()
  })

  test.each([
    {
      name: 'without maxFundingSpend',
      selected: { ...requirement, unboundedFunding: true },
      limits: undefined,
    },
    {
      name: 'for bounded funding',
      selected: { ...requirement, unboundedFunding: false },
      limits: ceiling,
    },
  ])('allows a payment $name', async ({ selected, limits }) => {
    expect((await planPayment(selected, { maxFundingSpend: limits })).requirement).toStrictEqual(
      selected,
    )
  })

  test('allows metadata enrichment', async () => {
    const enriched = await planPayment(
      { ...requirement, currency: 'usd', decimals: 6 },
      {
        ...resolvePolicy({ maxPayment: { value: '0.1', currency: 'USD' } }),
        funders: [
          {
            name: 'metadata',
            resolve: (selected) => ({
              requirement: {
                ...selected,
                currency: 'USD',
                decimals: 6,
                metadata: { trusted: true },
              },
              trusted: ['currency', 'decimals'],
            }),
            prepare: () => undefined,
          },
        ],
      },
    )

    expect(enriched.requirement).toMatchObject({ currency: 'USD', decimals: 6 })
    expect(Object.isFrozen(enriched.requirement.metadata)).toBe(true)
  })

  const conflict = new InvalidPaymentError(
    'Payment currency or decimals conflict with funder configuration',
    {},
  )
  test.each<[string, Partial<PaymentRequirement>, Error]>([
    ['currency', { currency: 'EUR' }, conflict],
    ['currency removal', { currency: undefined }, changed],
    ['decimals', { decimals: 18 }, conflict],
    ['decimals removal', { decimals: undefined }, changed],
  ])('rejects replacement of selected %s metadata', async (_field, change, error) => {
    const selected = { ...requirement, currency: 'USD', decimals: 6 }
    const source = {
      name: 'unsafe-metadata',
      resolve: () => ({ ...selected, ...change }) as PaymentRequirement,
      prepare: () => undefined,
    }

    await expect(planPayment(selected, { funders: [source] })).rejects.toStrictEqual(error)
  })

  test.each<{ name: string; result: unknown }>([
    { name: 'a non-array trusted list', result: { requirement, trusted: 'currency' } },
    { name: 'an unknown trusted field', result: { requirement, trusted: ['amount'] } },
    { name: 'a non-object requirement', result: { requirement: null, trusted: [] } },
  ])('rejects a funder resolution with $name', async ({ result }) => {
    const source = {
      name: 'invalid',
      resolve: () => result as PaymentRequirement,
      prepare: vi.fn(),
    }

    await expect(planPayment(requirement, { funders: [source] })).rejects.toStrictEqual(
      configuration('Invalid funder resolution'),
    )
  })

  test.each(['session', 'subscription', 'authorize'])(
    'rejects a %s intent before resolving funders',
    async (intent) => {
      const resolve = vi.fn()
      await expect(
        planPayment(
          { ...requirement, intent },
          { funders: [{ name: 'f', resolve, prepare: vi.fn() }] },
        ),
      ).rejects.toStrictEqual(
        new InvalidPaymentError('Only charge payments can be checked against policy', {}),
      )
      expect(resolve).not.toHaveBeenCalled()
    },
  )
})

describe('configured tokens', () => {
  const usd: PaymentToken = {
    network: 'eip155:8453',
    asset: checksum(asset),
    currency: 'USD',
    decimals: 6,
  }
  const eur: PaymentToken = { network: 'eip155:8453', asset, currency: 'EUR', decimals: 6 }
  const cap = { maxPayment: { value: '0.1', currency: 'USD' } }
  const conflict = new InvalidPaymentError(
    'Payment currency or decimals conflict with token configuration',
    {},
  )
  const untrusted = new InvalidPaymentError(
    'A currency maxPayment requires currency and decimals vouched for by a matching funder or configured token',
    {},
  )
  const vouching = (
    trusted: readonly TrustedField[],
    metadata: Partial<PaymentRequirement> = {},
  ): Funder => ({
    name: 'metadata',
    resolve: (selected) => ({ requirement: { ...selected, ...metadata }, trusted }),
    prepare: vi.fn(),
  })

  test.each<{ name: string; selected: PaymentRequirement; funders?: readonly Funder[] }>([
    { name: 'a payment without metadata', selected: requirement },
    {
      name: 'server metadata that agrees, in any case',
      selected: { ...requirement, currency: 'usd', decimals: 6 },
    },
    {
      name: 'a catch-all funder',
      selected: requirement,
      funders: [{ name: 'any', prepare: vi.fn() }],
    },
    { name: 'a funder vouching for nothing', selected: requirement, funders: [vouching([])] },
    {
      name: 'a funder vouching only for currency',
      selected: requirement,
      funders: [vouching(['currency'], { currency: 'USD' })],
    },
    {
      name: 'a funder vouching only for decimals',
      selected: requirement,
      funders: [vouching(['decimals'], { decimals: 6 })],
    },
  ])('trusts the token currency and decimals for $name', async ({ selected, funders }) => {
    const paymentPlan = await planPayment(selected, { ...cap, funders, tokens: [usd] })

    expect(paymentPlan.requirement).toMatchObject({ currency: 'USD', decimals: 6 })
    expect(paymentPlan.trusted).toStrictEqual(['currency', 'decimals'])
    expect(Object.isFrozen(paymentPlan.requirement)).toBe(true)
    await expect(
      planPayment({ ...selected, amount: 100_001n }, { ...cap, funders, tokens: [usd] }),
    ).rejects.toStrictEqual(new LimitExceededError('Payment exceeds maxPayment'))
  })

  test.each<{ name: string; selected: PaymentRequirement; funders?: readonly Funder[] }>([
    { name: 'a server currency', selected: { ...requirement, currency: 'EUR' } },
    { name: 'server decimals', selected: { ...requirement, decimals: 18 } },
    {
      name: 'a currency only the funder vouches for',
      selected: requirement,
      funders: [vouching(['currency'], { currency: 'EUR' })],
    },
    {
      name: 'decimals only the funder vouches for',
      selected: requirement,
      funders: [vouching(['decimals'], { decimals: 18 })],
    },
  ])('rejects $name that conflicts with the token', async ({ selected, funders }) => {
    await expect(planPayment(selected, { ...cap, funders, tokens: [usd] })).rejects.toStrictEqual(
      conflict,
    )
  })

  test.each<{ name: string; selected: PaymentRequirement }>([
    { name: 'another chain', selected: { ...requirement, network: 'eip155:1' } },
    { name: 'another asset', selected: { ...requirement, asset: recipient } },
    { name: 'a non-EVM network', selected: solana },
  ])('leaves a payment on $name untrusted', async ({ selected }) => {
    await expect(planPayment(selected, { ...cap, tokens: [usd] })).rejects.toStrictEqual(untrusted)
    await expect(planPayment(selected, { tokens: [usd] })).resolves.toMatchObject({
      requirement: selected,
      trusted: [],
    })
  })

  test('trusts a configured non-EVM asset exactly as listed', async () => {
    const sol: PaymentToken = {
      network: solana.network,
      asset: 'mint',
      currency: 'USD',
      decimals: 6,
    }

    await expect(planPayment(solana, { ...cap, tokens: [sol] })).resolves.toMatchObject({
      requirement: { currency: 'USD', decimals: 6 },
      trusted: ['currency', 'decimals'],
    })
    await expect(
      planPayment(solana, { ...cap, tokens: [{ ...sol, asset: 'MINT' }] }),
    ).rejects.toStrictEqual(untrusted)
  })

  test('prefers metadata a matching funder vouches for', async () => {
    const funders = [vouching(['currency', 'decimals'], { currency: 'USD', decimals: 6 })]

    await expect(
      planPayment(requirement, { ...cap, funders, tokens: [eur] }),
    ).resolves.toMatchObject({
      requirement: { currency: 'USD', decimals: 6 },
      trusted: ['currency', 'decimals'],
    })
  })

  test('rejects invalid tokens when the lifecycle is created', () => {
    expect(() => createPaymentLifecycle({ tokens: [{ ...usd, currency: '' }] as never })).toThrow(
      configuration('Token currency is required'),
    )
  })

  test('applies tokens to each payment the lifecycle prepares', async () => {
    const beforePayment = createBeforePayment({ ...cap, tokens: [usd] })

    await expect(beforePayment(requirement, context())).resolves.toBeUndefined()
    await expect(
      beforePayment({ ...requirement, amount: 100_001n }, { ...context(), operationId: 'other' }),
    ).rejects.toStrictEqual(new LimitExceededError('Payment exceeds maxPayment'))
  })
})

describe('opaque plans', () => {
  const funded = async (prepare: Funder['prepare']) =>
    planPayment(requirement, { funders: [{ name: 'wallet', prepare }] })

  test.each<{ name: string; forge(plan: PaymentPlan): PaymentPlan }>([
    { name: 'a spread copy', forge: (plan) => ({ ...plan }) },
    { name: 'a frozen copy', forge: (plan) => Object.freeze({ ...plan }) },
    { name: 'an assigned copy', forge: (plan) => Object.assign({}, plan) },
    { name: 'an object inheriting from a plan', forge: (plan) => Object.create(plan) },
    {
      name: 'a copy with a weaker policy',
      forge: (plan) => ({ ...plan, policy: resolvePolicy({ maxSlippageBps: 10_000 }) }),
    },
    {
      name: 'a hand-built plan',
      forge: (plan) => ({ requirement, policy: resolvePolicy(), funder: plan.funder as Funder }),
    },
    { name: 'null', forge: () => null as unknown as PaymentPlan },
  ])('rejects $name without funding', async ({ forge }) => {
    const prepare = vi.fn(() => undefined)
    const paymentPlan = await funded(prepare)

    await expect(fundPayment(forge(paymentPlan))).rejects.toStrictEqual(forged)
    expect(prepare).not.toHaveBeenCalled()
  })

  test('rejects a structured clone of a direct plan', async () => {
    const paymentPlan = await planPayment(requirement)

    await expect(fundPayment(structuredClone(paymentPlan))).rejects.toStrictEqual(forged)
    await expect(fundPayment(paymentPlan)).resolves.toBeUndefined()
  })

  test('funds a real plan every time it is used', async () => {
    const prepare = vi.fn(() => ({ funding: receipt }))
    const paymentPlan = await funded(prepare)

    await expect(fundPayment(paymentPlan)).resolves.toStrictEqual({ funding: receipt })
    await expect(fundPayment(paymentPlan)).resolves.toStrictEqual({ funding: receipt })
    expect(prepare).toHaveBeenCalledTimes(2)
  })
})

describe('funder default deadlines', () => {
  const bridge = (prepare: Funder['prepare'], defaultDeadlineMs?: unknown): Funder =>
    ({ name: 'bridge', defaultDeadlineMs, prepare }) as Funder

  test.each<{
    name: string
    policy: { deadlineMs?: number }
    ms: number | undefined
    expected: number
  }>([
    { name: 'its default when policy sets none', policy: {}, ms: 300_000, expected: 300_000 },
    {
      name: 'an explicit policy deadline over its default',
      policy: { deadlineMs: 45_000 },
      ms: 300_000,
      expected: 45_000,
    },
    { name: 'the policy default without its own', policy: {}, ms: undefined, expected: 30_000 },
  ])('gives a funder $name', async ({ policy, ms, expected }) => {
    const prepare = vi.fn<Funder['prepare']>(() => undefined)
    const paymentPlan = await planPayment(requirement, {
      ...policy,
      funders: [bridge(prepare, ms)],
    })
    await fundPayment(paymentPlan)
    expect(prepare.mock.calls[0]?.[1].policy).toStrictEqual({
      ...paymentPlan.policy,
      deadlineMs: expected,
    })
    expect(Object.isFrozen(prepare.mock.calls[0]?.[1].policy)).toBe(true)
  })

  test('applies the default on the shared payment pipeline', async () => {
    const prepare = vi.fn<Funder['prepare']>(() => undefined)
    await createBeforePayment({ funders: [bridge(prepare, 120_000)] })(requirement, context())
    expect(prepare.mock.calls[0]?.[1].policy.deadlineMs).toBe(120_000)
  })

  test.each([0, 86_400_001, 1.5, Number.NaN, '300000', null])(
    'rejects a default deadline of %s when funders are captured',
    async (seconds) => {
      const prepare = vi.fn()
      const error = configuration('defaultDeadlineMs must be an integer from 1 to 86400000')
      await expect(
        planPayment(requirement, { funders: [bridge(prepare, seconds)] }),
      ).rejects.toStrictEqual(error)
      expect(() => createBeforePayment({ funders: [bridge(prepare, seconds)] })).toThrow(error)
      expect(prepare).not.toHaveBeenCalled()
    },
  )
})

describe('fundPayment', () => {
  test.each<{ name: string; context?: Partial<PaymentContext>; operationId?: string }>([
    { name: 'no context' },
    { name: 'an empty context', context: {} },
    {
      name: 'only an operation ID',
      context: { operationId: 'attempt-1' },
      operationId: 'attempt-1',
    },
  ])('fills a missing operation ID and signal with $name', async ({ context, operationId }) => {
    const prepare = vi.fn(() => undefined)
    const paymentPlan = await planPayment(requirement, { funders: [{ name: 'wallet', prepare }] })

    await fundPayment(paymentPlan, context)

    expect(prepare).toHaveBeenCalledWith(paymentPlan.requirement, {
      operationId: operationId ?? expect.stringMatching(uuid),
      policy: paymentPlan.policy,
      signal: neverAborted(),
    })
  })

  test('passes a supplied payer to the funder', async () => {
    const prepare = vi.fn(() => undefined)
    const paymentPlan = await planPayment(requirement, { funders: [{ name: 'wallet', prepare }] })

    await fundPayment(paymentPlan, { operationId: 'attempt-1', payer: recipient })

    expect(prepare).toHaveBeenCalledWith(paymentPlan.requirement, {
      operationId: 'attempt-1',
      policy: paymentPlan.policy,
      signal: neverAborted(),
      payer: recipient,
    })
  })

  test.each<{ name: string; payer: unknown }>([
    { name: 'an empty string', payer: '' },
    { name: 'spaces', payer: '  ' },
    { name: 'a number', payer: 1 },
  ])('rejects $name as the payer before funding', async ({ payer }) => {
    const prepare = vi.fn(() => undefined)
    const paymentPlan = await planPayment(requirement, { funders: [{ name: 'wallet', prepare }] })

    await expect(
      fundPayment(paymentPlan, { payer } as Partial<PaymentContext>),
    ).rejects.toStrictEqual(new InvalidConfigurationError('Payer must be a non-empty string'))
    expect(prepare).not.toHaveBeenCalled()
  })

  test.each<{ name: string; operationId: unknown }>([
    { name: 'an empty string', operationId: '' },
    { name: 'spaces', operationId: '  ' },
    { name: 'a number', operationId: 1 },
    { name: 'an object', operationId: { toString: () => 'attempt' } },
  ])('rejects $name as the operation ID before funding', async ({ operationId }) => {
    const prepare = vi.fn(() => undefined)
    const paymentPlan = await planPayment(requirement, { funders: [{ name: 'wallet', prepare }] })

    await expect(
      fundPayment(paymentPlan, { operationId } as Partial<PaymentContext>),
    ).rejects.toStrictEqual(
      new InvalidConfigurationError('Operation ID must be a non-empty string'),
    )
    expect(prepare).not.toHaveBeenCalled()
  })

  test('creates a new operation ID for each call without one', async () => {
    const prepare = vi.fn<Funder['prepare']>(() => undefined)
    const paymentPlan = await planPayment(requirement, { funders: [{ name: 'wallet', prepare }] })

    await fundPayment(paymentPlan)
    await fundPayment(paymentPlan)

    const [first, second] = prepare.mock.calls.map(([, fundContext]) => fundContext.operationId)
    expect(first).not.toBe(second)
  })

  test('passes the caller context frozen and returns the preparation', async () => {
    const controller = new AbortController()
    const prepared = { funding: receipt }
    const prepare = vi.fn<Funder['prepare']>(() => prepared)
    const paymentPlan = await planPayment(requirement, { funders: [{ name: 'wallet', prepare }] })

    await expect(fundPayment(paymentPlan, context(controller.signal))).resolves.toBe(prepared)
    expect(prepare).toHaveBeenCalledOnce()
    const [, fundContext] = prepare.mock.calls[0] ?? []
    expect(fundContext).toStrictEqual({
      operationId: 'attempt-1',
      policy: paymentPlan.policy,
      signal: controller.signal,
    })
    expect(Object.isFrozen(fundContext)).toBe(true)
  })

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

  test('rejects when the signal aborts during preparation', async () => {
    const controller = new AbortController()
    const paymentPlan = await planPayment(requirement, {
      funders: [
        {
          name: 'wallet',
          prepare: () => {
            controller.abort('stop')
            return { funding: receipt }
          },
        },
      ],
    })

    await expect(fundPayment(paymentPlan, { signal: controller.signal })).rejects.toBe('stop')
  })

  test.each([
    { name: 'an omitted', enforcesFundingSpend: undefined, enforced: false },
    { name: 'an explicit false', enforcesFundingSpend: false, enforced: false },
    { name: 'a non-boolean', enforcesFundingSpend: 'yes' as unknown as boolean, enforced: false },
    { name: 'an explicit true', enforcesFundingSpend: true, enforced: true },
  ])(
    'treats $name maxFundingSpend declaration as enforced: $enforced',
    async ({ enforcesFundingSpend, enforced }) => {
      const prepare = vi.fn(() => undefined)
      const funder = {
        name: 'wallet',
        prepare,
        ...(enforcesFundingSpend === undefined ? {} : { enforcesFundingSpend }),
      }
      const paymentPlan = await planPayment(requirement, {
        maxFundingSpend: [{ network: requirement.network, asset, amount: 1n }],
        funders: [funder],
      })
      const funding = fundPayment(paymentPlan)

      expect(paymentPlan.funder?.enforcesFundingSpend).toBe(enforced)
      if (enforced) await expect(funding).resolves.toBeUndefined()
      else await expect(funding).rejects.toStrictEqual(unenforced)
      expect(prepare).toHaveBeenCalledTimes(enforced ? 1 : 0)
    },
  )

  test('funds through a funder that does not enforce spend limits when none are set', async () => {
    const prepare = vi.fn(() => undefined)
    const paymentPlan = await planPayment(requirement, { funders: [{ name: 'wallet', prepare }] })

    await expect(fundPayment(paymentPlan)).resolves.toBeUndefined()
    expect(prepare).toHaveBeenCalledOnce()
  })
})

describe('createBeforePayment', () => {
  function pipeline(funders: readonly Funder[], policy = {}) {
    const events: MachineFetchEvent[] = []
    const { beforePayment, paymentFailed } = createPaymentLifecycle({
      funders,
      ...policy,
      ...observe((event) => {
        events.push(event)
      }),
    })
    // A credential that was never produced, as an adapter reports it.
    const unsigned = (context: PaymentContext) => paymentFailed(new Error('signer down'), context)
    return { beforePayment, events, unsigned }
  }

  const repaid = new LimitExceededError(
    'Operation already prepared a payment; set allowRepay to pay again',
    { hint: 'Set `allowRepay` to pay again under this operation ID, or skip the request.' },
  )

  test.each<{ name: string; policy: object; second: 'paid' | 'rejected' }>([
    { name: 'by default', policy: {}, second: 'rejected' },
    { name: 'with allowRepay false', policy: { allowRepay: false }, second: 'rejected' },
    { name: 'with allowRepay undefined', policy: { allowRepay: undefined }, second: 'rejected' },
    { name: 'with allowRepay', policy: { allowRepay: true }, second: 'paid' },
  ])(
    'prepares a second payment under one operation ID $name: $second',
    async ({ policy, second }) => {
      const prepare = vi.fn<Funder['prepare']>(() => undefined)
      const { beforePayment } = pipeline([{ name: 'wallet', prepare }], policy)

      await beforePayment(requirement, context())
      const again = beforePayment(requirement, context())

      if (second === 'paid') await expect(again).resolves.toBeUndefined()
      else await expect(again).rejects.toStrictEqual(repaid)
      expect(prepare).toHaveBeenCalledTimes(second === 'paid' ? 2 : 1)
      // Another operation ID still pays.
      await beforePayment(requirement, { ...context(), operationId: 'attempt-2' })
    },
  )

  test('rejects a concurrent payment under the same operation ID', async () => {
    let release = () => {}
    const prepare = vi.fn<Funder['prepare']>(
      () => new Promise<undefined>((resolve) => (release = () => resolve(undefined))),
    )
    const { beforePayment } = pipeline([{ name: 'wallet', prepare }])

    const first = beforePayment(requirement, context())
    await expect(beforePayment(requirement, context())).rejects.toStrictEqual(repaid)
    // The rejected call must not release the reservation the first one holds.
    await expect(beforePayment(requirement, context())).rejects.toStrictEqual(repaid)
    release()
    await expect(first).resolves.toBeUndefined()
    expect(prepare).toHaveBeenCalledTimes(1)
  })

  test('lets an operation pay again after its preparation failed', async () => {
    const prepare = vi
      .fn<Funder['prepare']>()
      .mockRejectedValueOnce(new Error('route down'))
      .mockReturnValue(undefined)
    const { beforePayment } = pipeline([{ name: 'wallet', prepare }])

    await expect(beforePayment(requirement, context())).rejects.toThrow('route down')
    await expect(beforePayment(requirement, context())).resolves.toBeUndefined()
    await expect(beforePayment(requirement, context())).rejects.toStrictEqual(repaid)
  })

  test('does not release an operation another call reserved', async () => {
    const { beforePayment } = pipeline([{ name: 'wallet', prepare: () => undefined }])

    await beforePayment(requirement, context())
    await expect(beforePayment(requirement, context())).rejects.toStrictEqual(repaid)
    await expect(beforePayment(requirement, context())).rejects.toStrictEqual(repaid)
  })

  test('forgets the oldest operation ID beyond its bound', async () => {
    const { beforePayment } = pipeline([{ name: 'wallet', prepare: () => undefined }])
    const pay = (index: number) =>
      beforePayment(requirement, { ...context(), operationId: `operation-${index}` })

    for (let index = 0; index <= 10_000; index++) await pay(index)

    await expect(pay(1)).rejects.toStrictEqual(repaid)
    await expect(pay(0)).resolves.toBeUndefined()
  })

  test('forgets no paid operation ID for a preparation that fails at the bound', async () => {
    const prepare = vi.fn<Funder['prepare']>(() => undefined)
    const { beforePayment } = pipeline([{ name: 'wallet', prepare }])
    const pay = (index: number) =>
      beforePayment(requirement, { ...context(), operationId: `operation-${index}` })
    for (let index = 0; index < 10_000; index++) await pay(index)

    prepare.mockRejectedValueOnce(new Error('route down'))
    await expect(pay(10_000)).rejects.toThrow('route down')

    await expect(pay(0)).rejects.toStrictEqual(repaid)
  })

  test.each<{ name: string; release: 'own' | 'none' | 'stale'; second: 'paid' | 'rejected' }>([
    { name: 'released by its own context', release: 'own', second: 'paid' },
    { name: 'never released', release: 'none', second: 'rejected' },
    { name: 'released by another context', release: 'stale', second: 'rejected' },
  ])('lets an unsigned operation pay again when $name: $second', async ({ release, second }) => {
    const { beforePayment, unsigned } = pipeline([{ name: 'wallet', prepare: () => undefined }])
    const first = context()
    await beforePayment(requirement, first)

    if (release === 'own') unsigned(first)
    if (release === 'stale') unsigned(context())
    const again = beforePayment(requirement, context())

    if (second === 'paid') await expect(again).resolves.toBeUndefined()
    else await expect(again).rejects.toStrictEqual(repaid)
  })

  test('releases an unsigned operation once, never a later payment under its ID', async () => {
    const { beforePayment, unsigned } = pipeline([{ name: 'wallet', prepare: () => undefined }])
    const first = context()
    await beforePayment(requirement, first)
    unsigned(first)
    await beforePayment(requirement, context())

    unsigned(first)

    await expect(beforePayment(requirement, context())).rejects.toStrictEqual(repaid)
  })

  test('keeps a later payment when a forgotten operation releases', async () => {
    const { beforePayment, unsigned } = pipeline([{ name: 'wallet', prepare: () => undefined }])
    const first = context()
    await beforePayment(requirement, first)
    for (let index = 0; index < 10_000; index++)
      await beforePayment(requirement, { ...context(), operationId: `operation-${index}` })
    await beforePayment(requirement, context())

    unsigned(first)

    await expect(beforePayment(requirement, context())).rejects.toStrictEqual(repaid)
  })

  test.each([null, 'true', 1])('rejects allowRepay %s', (allowRepay) => {
    expect(() => createBeforePayment({ allowRepay: allowRepay as never })).toThrow(
      configuration('allowRepay must be a boolean'),
    )
  })

  test('threads the payment context payer to the funder', async () => {
    const prepare = vi.fn<Funder['prepare']>(() => undefined)
    const { beforePayment } = pipeline([{ name: 'wallet', prepare }])

    await beforePayment(requirement, { ...context(), payer: recipient })

    expect(prepare.mock.calls[0]?.[1]).toStrictEqual({
      operationId: 'attempt-1',
      policy: resolvePolicy(),
      signal: neverAborted(),
      payer: recipient,
    })
  })

  test('threads the operation ID through funding and every event', async () => {
    const prepare = vi.fn<Funder['prepare']>(() => ({ funding: receipt }))
    const resolved = { ...requirement, currency: 'USD', decimals: 6 }
    const { beforePayment, events } = pipeline([
      { name: 'wallet', resolve: () => resolved, prepare },
    ])
    const controller = new AbortController()

    await expect(
      beforePayment(requirement, { ...context(controller.signal), extra: true } as PaymentContext),
    ).resolves.toStrictEqual({ funding: receipt })
    await flush()

    const [, fundContext] = prepare.mock.calls[0] ?? []
    expect(fundContext).toStrictEqual({
      operationId: 'attempt-1',
      policy: resolvePolicy(),
      signal: controller.signal,
    })
    expect(events).toStrictEqual([
      { type: 'payment.challenge', operationId: 'attempt-1', requirement },
      {
        type: 'funding.complete',
        operationId: 'attempt-1',
        funder: 'wallet',
        requirement: resolved,
        receipt,
      },
      { type: 'payment.ready', operationId: 'attempt-1', requirement: resolved },
    ])
    for (const event of events) expect(Object.isFrozen(event)).toBe(true)
    expect(events[1]).toMatchObject({ type: 'funding.complete' })
    if (events[1]?.type === 'funding.complete') {
      expect(events[1].receipt).not.toBe(receipt)
      expect(Object.isFrozen(events[1].receipt)).toBe(true)
    }
  })

  test.each<{ name: string; funders: readonly Funder[] }>([
    { name: 'no funder matches', funders: [] },
    { name: 'the funder reports no funding', funders: [{ name: 'wallet', prepare: () => ({}) }] },
    { name: 'the funder returns nothing', funders: [{ name: 'wallet', prepare: () => undefined }] },
  ])('emits no funding event when $name', async ({ funders }) => {
    const { beforePayment, events } = pipeline(funders)

    await beforePayment(requirement, context())
    await flush()

    expect(events.map((event) => event.type)).toEqual(['payment.challenge', 'payment.ready'])
  })

  test.each<{ name: string; funder: Funder; requirement: PaymentRequirement }>([
    {
      name: 'planning fails with the challenged requirement',
      funder: {
        name: 'wallet',
        resolve: () => {
          throw new Error('resolve failed')
        },
        prepare: () => undefined,
      },
      requirement,
    },
    {
      name: 'preparation fails with the resolved requirement',
      funder: {
        name: 'wallet',
        resolve: (selected) => ({ ...selected, currency: 'USD' }),
        prepare: () => {
          throw new Error('prepare failed')
        },
      },
      requirement: { ...requirement, currency: 'USD' },
    },
  ])('reports a failure when $name', async ({ funder, requirement: reported }) => {
    const { beforePayment, events } = pipeline([funder])

    const error = await beforePayment(requirement, context()).catch((cause: unknown) => cause)
    await flush()

    expect(error).toBeInstanceOf(Error)
    expect(events).toStrictEqual([
      { type: 'payment.challenge', operationId: 'attempt-1', requirement },
      {
        type: 'payment.failed',
        operationId: 'attempt-1',
        requirement: reported,
        error,
        credentials: 0,
      },
    ])
  })

  test('replaces a non-Error failure with a bounded generic error', async () => {
    const { beforePayment, events } = pipeline([
      {
        name: 'wallet',
        prepare: () => {
          throw 'secret upstream detail'
        },
      },
    ])

    const error = await beforePayment(requirement, context()).catch((cause: unknown) => cause)
    await flush()

    expect(error).toStrictEqual(new Error('Payment preparation failed'))
    expect(events[1]).toMatchObject({ type: 'payment.failed', error })
  })

  test('rejects an aborted request before resolving funders', async () => {
    const reason = new Error('stop')
    const resolve = vi.fn()
    const { beforePayment, events } = pipeline([{ name: 'wallet', resolve, prepare: vi.fn() }])

    await expect(beforePayment(requirement, context(AbortSignal.abort(reason)))).rejects.toBe(
      reason,
    )
    await flush()

    expect(resolve).not.toHaveBeenCalled()
    expect(events.map((event) => event.type)).toEqual(['payment.challenge', 'payment.failed'])
  })

  test('rejects a request aborted after funding but before signing', async () => {
    const reason = new Error('stop')
    const controller = new AbortController()
    // The getter runs once funding has returned, standing in for an abort just before signing.
    const prepared: PaymentPreparation = {
      get funding() {
        controller.abort(reason)
        return receipt
      },
    }
    const { beforePayment, events } = pipeline([{ name: 'wallet', prepare: () => prepared }])

    await expect(beforePayment(requirement, context(controller.signal))).rejects.toBe(reason)
    await flush()

    expect(events.map((event) => event.type)).toEqual([
      'payment.challenge',
      'funding.complete',
      'payment.ready',
      'payment.failed',
    ])
  })

  test('delivers events without waiting for or failing on observers', async () => {
    const observed = vi.fn()
    const beforePayment = createBeforePayment({
      ...observe((event) => {
        observed(event.type)
        return event.type === 'payment.challenge'
          ? new Promise<void>(() => undefined)
          : Promise.reject(new Error('observer failure'))
      }),
    })

    await expect(beforePayment(requirement, context())).resolves.toBeUndefined()
    await flush()
    expect(observed.mock.calls).toEqual([['payment.challenge'], ['payment.ready']])
  })

  test('snapshots funders and policy when the pipeline is created', async () => {
    const prepare = vi.fn(() => undefined)
    const funders: Funder[] = [{ name: 'wallet', prepare }]
    const policy = { maxSlippageBps: 50 }
    const beforePayment = createBeforePayment({ funders, ...policy })

    funders.length = 0
    policy.maxSlippageBps = 10_000
    await beforePayment(requirement, context())

    expect(prepare).toHaveBeenCalledWith(expect.anything(), {
      operationId: 'attempt-1',
      policy: resolvePolicy({ maxSlippageBps: 50 }),
      signal: neverAborted(),
    })
  })

  test('snapshots lifecycle callbacks when the pipeline is created', async () => {
    const original = vi.fn()
    const replacement = vi.fn()
    const options: {
      onPaymentRequired?: (() => void) | undefined
      onPaymentReady?: (() => void) | undefined
    } = { onPaymentRequired: original, onPaymentReady: original }
    const beforePayment = createBeforePayment(options)

    options.onPaymentRequired = replacement
    options.onPaymentReady = undefined
    await beforePayment(requirement, context())
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(original).toHaveBeenCalledTimes(2)
    expect(replacement).not.toHaveBeenCalled()
  })
})
