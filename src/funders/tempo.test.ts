import { type Address, getAddress } from 'viem'
import { defineToken, type Token } from 'viem/tokens'
import { describe, expect, expectTypeOf, test, vi } from 'vitest'
import {
  FundingError,
  FundingLimitError,
  InvalidConfigurationError,
  NoRouteError,
  SourceBalanceError,
} from '../core/errors.js'
import { cheapestRefusal } from '../core/refusals.js'
import type { FundContext, Funder, PaymentPreparation } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import type { ResolvedPaymentPolicy } from '../interfaces/policy.js'
import {
  autoSwapDisabled,
  isTempoContext,
  type TempoAutoSwap,
  type TempoContext,
  tempoFunder,
} from './tempo.js'

const signal = new AbortController().signal
const operationId = 'attempt-1'

const pathUsd = getAddress('0x20c0000000000000000000000000000000000000')
const tempoUsdc = getAddress('0x20c000000000000000000000b9537d11c60e8b50')
const moderatoUsdc = getAddress('0x20c0000000000000000000009e8d7eb59b783726')
const ousd = '0x0000000000000000000000000000000000000001' as Address
const eurc = '0x0000000000000000000000000000000000000003' as Address
const eurOutput = '0x0000000000000000000000000000000000000004' as Address

const requirement: PaymentRequirement = {
  protocol: 'mpp',
  method: 'tempo',
  intent: 'charge',
  network: 'eip155:4217',
  asset: pathUsd,
  amount: 100n,
}

/** A six-decimal token on Tempo mainnet. */
function token(address: Address, currency = 'USD', chainId = 4217) {
  return defineToken({ addresses: { [chainId]: address }, currency, decimals: 6 })
}

function context(policy: Partial<ResolvedPaymentPolicy> = {}): FundContext {
  return {
    operationId,
    signal,
    policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30, ...policy },
  }
}

function swap(tokenIn: readonly Address[], slippage = 1) {
  return { context: { autoSwap: { tokenIn, slippage } } }
}

/** A resolution that vouches for the configured token's currency and decimals. */
function vouched(resolved: PaymentRequirement) {
  return { requirement: resolved, trusted: ['currency', 'decimals'] }
}

describe('tempoFunder', () => {
  test('returns the Mppx auto-swap context type and enforces spend ceilings by not swapping', () => {
    const funder = tempoFunder()
    expectTypeOf(funder).toEqualTypeOf<Funder<TempoContext>>()
    expectTypeOf<TempoContext['autoSwap']>().toEqualTypeOf<
      | false
      | Readonly<{ tokenIn: readonly Address[]; slippage: number; fallback?: false | undefined }>
    >()
    expect(funder.name).toBe('tempo')
    expect(funder.enforcesFundingSpend).toBe(true)
    expect(Object.isFrozen(funder)).toBe(true)
    expect(autoSwapDisabled).toStrictEqual({ context: { autoSwap: false } })
    expect(Object.isFrozen(autoSwapDisabled)).toBe(true)
    expect(Object.isFrozen(autoSwapDisabled.context)).toBe(true)
  })

  test('checks cancellation before building auto-swap context', () => {
    const reason = new Error('cancelled')
    expect(() =>
      tempoFunder().prepare(requirement, { ...context(), signal: AbortSignal.abort(reason) }),
    ).toThrow(reason)
  })

  test.each([
    { name: 'mainnet pathUSD', network: 'eip155:4217', asset: pathUsd, tokenIn: [tempoUsdc] },
    { name: 'mainnet USDC', network: 'eip155:4217', asset: tempoUsdc, tokenIn: [pathUsd] },
    { name: 'Moderato pathUSD', network: 'eip155:42431', asset: pathUsd, tokenIn: [moderatoUsdc] },
    { name: 'Moderato USDC', network: 'eip155:42431', asset: moderatoUsdc, tokenIn: [pathUsd] },
  ])(
    'swaps into $name from the other canonical stablecoin by default',
    ({ network, asset, tokenIn }) => {
      const funder = tempoFunder()
      const payment = { ...requirement, network, asset }
      const resolution = funder.resolve?.(payment)
      expect(resolution).toStrictEqual(
        vouched({ ...payment, asset: getAddress(asset), currency: 'USD', decimals: 6 }),
      )
      expect(Object.isFrozen(resolution)).toBe(true)
      const prepared = funder.prepare(payment, context()) as PaymentPreparation<TempoContext>
      expect(prepared).toStrictEqual(swap(tokenIn))
      expect(Object.isFrozen(prepared)).toBe(true)
      expect(Object.isFrozen(prepared.context)).toBe(true)
      expect(Object.isFrozen(prepared.context?.autoSwap)).toBe(true)
      const autoSwap = prepared.context?.autoSwap as { tokenIn: readonly Address[] }
      expect(Object.isFrozen(autoSwap.tokenIn)).toBe(true)
    },
  )

  test.each([true, undefined, {}, { tokens: undefined }])(
    'treats %o as the default setting',
    (autoSwap) => {
      expect(tempoFunder(autoSwap).prepare(requirement, context())).toStrictEqual(swap([tempoUsdc]))
    },
  )

  test.each([
    { bps: 50, slippage: 0.5 },
    { bps: 0, slippage: 0 },
    { bps: 10_000, slippage: 100 },
  ])('converts maxSlippageBps $bps to Mppx percent $slippage', ({ bps, slippage }) => {
    expect(tempoFunder().prepare(requirement, context({ maxSlippageBps: bps }))).toStrictEqual(
      swap([tempoUsdc], slippage),
    )
  })

  test('tries configured tokens first, in order, then the defaults', () => {
    const funder = tempoFunder({ tokens: [token(eurc, 'eur'), token(ousd)] })
    expect(funder.prepare(requirement, context({ sameCurrencyOnly: false }))).toStrictEqual(
      swap([eurc, ousd, tempoUsdc]),
    )
  })

  test('trusts configured tokens as payment tokens with their own currency and decimals', () => {
    const funder = tempoFunder({
      tokens: [defineToken({ addresses: { 4217: eurc }, currency: 'eur', decimals: 2 })],
    })
    expect(funder.resolve?.({ ...requirement, asset: eurc })).toStrictEqual(
      vouched({ ...requirement, asset: eurc, currency: 'EUR', decimals: 2 }),
    )
  })

  test('applies a configured token on every chain in its addresses, and only there', () => {
    const funder = tempoFunder({
      tokens: [
        defineToken({ addresses: { 31337: ousd, 42431: eurc }, currency: 'USD', decimals: 6 }),
      ],
    })
    expect(
      funder.resolve?.({ ...requirement, network: 'eip155:31337', asset: ousd }),
    ).toMatchObject({ requirement: { currency: 'USD' } })
    expect(
      funder.resolve?.({ ...requirement, network: 'eip155:31337', asset: eurc }),
    ).toBeUndefined()
    expect(funder.resolve?.({ ...requirement, asset: ousd })).toBeUndefined()
    expect(funder.prepare({ ...requirement, network: 'eip155:42431' }, context())).toStrictEqual(
      swap([eurc, moderatoUsdc]),
    )
  })

  test('lets an earlier token declaration win over a later one for the same address', () => {
    const funder = tempoFunder({ tokens: [token(pathUsd, 'EUR'), token(pathUsd)] })
    expect(funder.resolve?.(requirement)).toMatchObject({ requirement: { currency: 'EUR' } })
  })

  test.each([
    { name: 'filters inputs to the requested currency', sameCurrencyOnly: true, tokenIn: [ousd] },
    { name: 'offers every input', sameCurrencyOnly: false, tokenIn: [ousd, eurc] },
  ])('$name under sameCurrencyOnly $sameCurrencyOnly', ({ sameCurrencyOnly, tokenIn }) => {
    const funder = tempoFunder({ tokens: [token(ousd), token(eurc, 'EUR')] })
    expect(funder.prepare(requirement, context({ sameCurrencyOnly }))).toStrictEqual(
      swap([...tokenIn, tempoUsdc]),
    )
  })

  test.each([
    { sameCurrencyOnly: true, expected: autoSwapDisabled },
    { sameCurrencyOnly: false, expected: swap([eurc, pathUsd, tempoUsdc]) },
  ])(
    'disables swaps into a non-USD token, since Mppx adds USD inputs, under sameCurrencyOnly $sameCurrencyOnly',
    ({ sameCurrencyOnly, expected }) => {
      const funder = tempoFunder({ tokens: [token(eurOutput, 'EUR'), token(eurc, 'EUR')] })
      expect(
        funder.prepare({ ...requirement, asset: eurOutput }, context({ sameCurrencyOnly })),
      ).toStrictEqual(expected)
    },
  )

  /** A Tempo mainnet token with the given decimals. */
  const scaled = (address: Address, decimals: number) =>
    defineToken({ addresses: { 4217: address }, currency: 'USD', decimals })

  test.each([
    { name: 'more', decimals: 18 },
    { name: 'fewer', decimals: 2 },
  ])(
    'never offers an input with $name decimals, which Mppx cannot bound at parity',
    async ({ decimals }) => {
      const tokens = [scaled(ousd, decimals)]
      expect(tempoFunder({ tokens }).prepare(requirement, context())).toStrictEqual(
        swap([tempoUsdc]),
      )
      // The payer holds plenty of every input but none of the requested token.
      const balance = vi.fn(({ token }: { token: Address }) =>
        token === pathUsd ? 0n : 10n ** 30n,
      )
      await expect(
        tempoFunder({ tokens, balance }).prepare(requirement, context()),
      ).resolves.toStrictEqual({
        context: { autoSwap: { tokenIn: [tempoUsdc], slippage: 1, fallback: false } },
      })
      expect(balance.mock.calls.map(([input]) => input.token)).toEqual([pathUsd, tempoUsdc])
    },
  )

  test('allowlists inputs into a token whose decimals differ from the Mppx defaults', async () => {
    const tokens = [scaled(eurOutput, 2), scaled(ousd, 2), scaled(eurc, 6)]
    const payment = { ...requirement, asset: eurOutput }
    const allowlisted = { context: { autoSwap: { tokenIn: [ousd], slippage: 1, fallback: false } } }
    expect(tempoFunder({ tokens }).prepare(payment, context())).toStrictEqual(allowlisted)
    const defer = vi.fn(() => false)
    await expect(tempoFunder({ tokens, defer }).prepare(payment, context())).resolves.toStrictEqual(
      allowlisted,
    )
    expect(tempoFunder({ tokens: [scaled(eurOutput, 2)] }).prepare(payment, context())).toBe(
      autoSwapDisabled,
    )
  })

  test('disables auto-swap when nothing else is eligible', () => {
    const funder = tempoFunder({ tokens: [token(ousd, 'USD', 31337)] })
    expect(
      funder.prepare({ ...requirement, network: 'eip155:31337', asset: ousd }, context()),
    ).toBe(autoSwapDisabled)
  })

  const usdcCeiling = [{ network: 'eip155:4217', asset: tempoUsdc, amount: 1_000_000n }]

  test.each([true, undefined, { tokens: [] }])(
    'rejects maxFundingSpend with autoSwap %o, since Mppx cannot cap the input',
    (autoSwap) => {
      expect(() =>
        tempoFunder(autoSwap).prepare(requirement, context({ maxFundingSpend: usdcCeiling })),
      ).toThrow(
        new InvalidConfigurationError(
          'Tempo auto-swap cannot enforce maxFundingSpend; set autoSwap: false or remove maxFundingSpend',
        ),
      )
    },
  )

  test('pays from balance under maxFundingSpend when autoSwap is false', () => {
    expect(tempoFunder(false).prepare(requirement, context({ maxFundingSpend: usdcCeiling }))).toBe(
      autoSwapDisabled,
    )
  })

  test('marks only its own contexts as built-in', () => {
    const swapped = tempoFunder().prepare(
      requirement,
      context(),
    ) as PaymentPreparation<TempoContext>
    expect(isTempoContext(swapped.context)).toBe(true)
    expect(isTempoContext(autoSwapDisabled.context)).toBe(true)
    expect(isTempoContext({ autoSwap: false })).toBe(false)
    expect(isTempoContext(undefined)).toBe(false)
    expect(isTempoContext('autoSwap')).toBe(false)
  })

  test('turned off, still resolves trusted metadata but never swaps', () => {
    const funder = tempoFunder(false)
    expect(funder.resolve?.(requirement)).toStrictEqual(
      vouched({ ...requirement, currency: 'USD', decimals: 6 }),
    )
    expect(funder.prepare(requirement, context())).toBe(autoSwapDisabled)
  })

  test.each([
    { name: 'protocol', payment: { ...requirement, protocol: 'x402' } },
    { name: 'method', payment: { ...requirement, method: 'stripe' } },
    { name: 'network', payment: { ...requirement, network: 'eip155:1' } },
    { name: 'token', payment: { ...requirement, asset: ousd } },
    { name: 'non-address asset', payment: { ...requirement, asset: 'USD' } },
    { name: 'chainless network', payment: { ...requirement, network: 'mpp:tempo' } },
    { name: 'zero-padded chain ID', payment: { ...requirement, network: 'eip155:04217' } },
  ])('declines an unknown $name', ({ payment }) => {
    expect(tempoFunder().resolve?.(payment)).toBeUndefined()
  })

  test.each([
    { intent: 'session', autoSwap: true },
    { intent: 'session', autoSwap: false },
    { intent: 'subscription', autoSwap: true },
    { intent: 'subscription', autoSwap: false },
    { intent: 'Charge', autoSwap: true },
  ])(
    'declines a $intent in a known token, vouching for nothing, with autoSwap $autoSwap',
    ({ intent, autoSwap }) => {
      // Server-sent currency and decimals must not become trusted through a non-charge intent.
      const payment = { ...requirement, intent, currency: 'USD', decimals: 0 }
      expect(tempoFunder(autoSwap).resolve?.(payment)).toBeUndefined()
    },
  )

  test('vouches for the configured currency and decimals, never the challenge', () => {
    const payment = { ...requirement, currency: 'EUR', decimals: 0 }
    expect(tempoFunder().resolve?.(payment)).toStrictEqual(
      vouched({ ...requirement, currency: 'USD', decimals: 6 }),
    )
  })

  test.each([
    { name: 'lowercase', asset: tempoUsdc.toLowerCase(), resolved: true },
    { name: 'uppercase hex', asset: `0x${tempoUsdc.slice(2).toUpperCase()}`, resolved: true },
    { name: 'an uppercase prefix', asset: `0X${tempoUsdc.slice(2)}`, resolved: false },
  ])('matches a requested asset with $name as an EVM address', ({ asset, resolved }) => {
    expect(tempoFunder().resolve?.({ ...requirement, asset })).toStrictEqual(
      resolved
        ? vouched({ ...requirement, asset: tempoUsdc, currency: 'USD', decimals: 6 })
        : undefined,
    )
  })

  test.each([null, 'yes', 1, []])('rejects autoSwap %o', (autoSwap) => {
    expect(() => tempoFunder(autoSwap as unknown as TempoAutoSwap)).toThrow(
      new InvalidConfigurationError('autoSwap must be a boolean or an options object'),
    )
  })

  test.each([null, {}, 'tokens'])('rejects autoSwap tokens %o', (tokens) => {
    expect(() => tempoFunder({ tokens: tokens as unknown as readonly Token[] })).toThrow(
      new InvalidConfigurationError('autoSwap tokens must be an array'),
    )
  })

  const shape = 'autoSwap tokens must be Viem tokens'
  const currency = 'autoSwap tokens must declare a currency'
  const decimals = 'autoSwap token decimals must be an integer from 0 to 255'
  const chain = 'autoSwap token chain IDs must be positive safe integers'
  const address = 'autoSwap token addresses must be EVM addresses'
  const valid = { addresses: { 4217: ousd }, currency: 'USD', decimals: 6 }

  test.each([
    { name: 'a missing token', token: undefined, message: shape },
    { name: 'a null token', token: null, message: shape },
    { name: 'an address', token: ousd, message: shape },
    { name: 'missing addresses', token: { ...valid, addresses: undefined }, message: shape },
    { name: 'an address list', token: { ...valid, addresses: [ousd] }, message: shape },
    { name: 'a missing currency', token: { ...valid, currency: undefined }, message: currency },
    { name: 'a non-string currency', token: { ...valid, currency: 1 }, message: currency },
    { name: 'an empty currency', token: { ...valid, currency: '' }, message: currency },
    { name: 'a blank currency', token: { ...valid, currency: ' ' }, message: currency },
    { name: 'missing decimals', token: { ...valid, decimals: undefined }, message: decimals },
    { name: 'negative decimals', token: { ...valid, decimals: -1 }, message: decimals },
    { name: 'fractional decimals', token: { ...valid, decimals: 1.5 }, message: decimals },
    { name: 'too many decimals', token: { ...valid, decimals: 256 }, message: decimals },
    { name: 'chain ID zero', token: { ...valid, addresses: { 0: ousd } }, message: chain },
    { name: 'a padded chain ID', token: { ...valid, addresses: { '01': ousd } }, message: chain },
    { name: 'a negative chain ID', token: { ...valid, addresses: { '-1': ousd } }, message: chain },
    {
      name: 'a fractional chain ID',
      token: { ...valid, addresses: { '1.5': ousd } },
      message: chain,
    },
    {
      name: 'an unsafe chain ID',
      token: { ...valid, addresses: { [`${Number.MAX_SAFE_INTEGER}0`]: ousd } },
      message: chain,
    },
    { name: 'a short address', token: { ...valid, addresses: { 4217: '0x01' } }, message: address },
    {
      name: 'an uppercase prefix',
      token: { ...valid, addresses: { 4217: `0X${ousd.slice(2)}` } },
      message: address,
    },
    { name: 'a non-string address', token: { ...valid, addresses: { 4217: 1 } }, message: address },
  ])('rejects a token with $name', ({ token, message }) => {
    expect(() => tempoFunder({ tokens: [token as unknown as Token] })).toThrow(
      new InvalidConfigurationError(message),
    )
  })

  test('accepts a plain token object and the largest safe chain ID', () => {
    const chainId = Number.MAX_SAFE_INTEGER
    const funder = tempoFunder({
      tokens: [{ ...valid, addresses: { [chainId]: ousd } } as unknown as Token],
    })
    expect(
      funder.resolve?.({ ...requirement, network: `eip155:${chainId}`, asset: ousd }),
    ).toMatchObject({ requirement: { currency: 'USD', decimals: 6 } })
  })
})

describe('access key spending limits', () => {
  // 100 at the default 100 bps slippage is at most 101 per spend, so a swap needs 202.
  const swapBudget = 202n
  const limited = (limits: Readonly<Record<string, bigint | undefined>>) =>
    vi.fn(({ token }: { token: Address }) => limits[token])
  const allowlist = (tokenIn: readonly Address[], slippage = 1) => ({
    context: { autoSwap: { tokenIn, slippage, fallback: false } },
  })

  test.each<{ name: string; limits: Record<string, bigint | undefined>; tokenIn: Address[] }>([
    {
      name: 'every input whose limit covers the approve and the pull',
      limits: { [ousd]: swapBudget, [tempoUsdc]: swapBudget + 1n },
      tokenIn: [ousd, tempoUsdc],
    },
    {
      name: 'an unrestricted input',
      limits: { [ousd]: undefined, [tempoUsdc]: 0n },
      tokenIn: [ousd],
    },
    {
      name: 'only inputs whose limit covers the swap twice',
      limits: { [ousd]: swapBudget - 1n, [tempoUsdc]: swapBudget },
      tokenIn: [tempoUsdc],
    },
  ])('offers $name, as an allowlist', async ({ limits, tokenIn }) => {
    const spendLimit = limited(limits)
    const prepared = await tempoFunder({ tokens: [token(ousd)], spendLimit }).prepare(
      requirement,
      context(),
    )
    expect(prepared).toStrictEqual(allowlist(tokenIn))
    expect(isTempoContext(prepared?.context)).toBe(true)
    expect(Object.isFrozen(prepared?.context?.autoSwap)).toBe(true)
    expect(spendLimit.mock.calls.map(([input]) => input)).toStrictEqual([
      { network: requirement.network, token: ousd },
      { network: requirement.network, token: tempoUsdc },
    ])
  })

  test('budgets the slippage-bounded input, rounded up', async () => {
    const payment = { ...requirement, amount: 1_000_001n }
    // 1_000_001 at 50 bps is 1_005_001.005, which rounds up to 1_005_002 per spend.
    const spendLimit = limited({ [tempoUsdc]: 2_010_003n })
    const funder = tempoFunder({ spendLimit })
    await expect(funder.prepare(payment, context({ maxSlippageBps: 50 }))).resolves.toStrictEqual(
      autoSwapDisabled,
    )
    spendLimit.mockReturnValue(2_010_004n)
    await expect(funder.prepare(payment, context({ maxSlippageBps: 50 }))).resolves.toStrictEqual(
      allowlist([tempoUsdc], 0.5),
    )
  })

  test('passes the payer to the reader', async () => {
    const payer = '0x00000000000000000000000000000000000000aa'
    const spendLimit = limited({})
    await tempoFunder({ spendLimit }).prepare(requirement, { ...context(), payer })
    expect(spendLimit).toHaveBeenCalledWith({
      network: requirement.network,
      token: tempoUsdc,
      payer,
    })
  })

  test('disables auto-swap when no input qualifies', async () => {
    const spendLimit = limited({ [ousd]: 201n, [tempoUsdc]: 0n })
    await expect(
      tempoFunder({ tokens: [token(ousd)], spendLimit }).prepare(requirement, context()),
    ).resolves.toBe(autoSwapDisabled)
  })

  test('reads no limits when nothing could be swapped', () => {
    const spendLimit = limited({})
    const euro = { ...requirement, asset: eurOutput }
    const eurFunder = tempoFunder({ tokens: [token(eurOutput, 'EUR')], spendLimit })
    // Under sameCurrencyOnly, Mppx's USD defaults could still be appended to a EUR swap.
    expect(eurFunder.prepare(euro, context())).toBe(autoSwapDisabled)
    const lone = tempoFunder({ tokens: [token(eurOutput, 'EUR')], spendLimit })
    expect(lone.prepare(euro, context({ sameCurrencyOnly: false }))).not.toBe(autoSwapDisabled)
    spendLimit.mockClear()
    const onlyEur = { ...euro, network: 'eip155:1' }
    const elsewhere = tempoFunder({ tokens: [token(eurOutput, 'EUR', 1)], spendLimit })
    expect(elsewhere.prepare(onlyEur, context({ sameCurrencyOnly: false }))).toBe(autoSwapDisabled)
    expect(spendLimit).not.toHaveBeenCalled()
  })

  test.each([-1n, 1, '202', null])('rejects a limit of %s', async (limit) => {
    const spendLimit = vi.fn(() => limit as never)
    await expect(tempoFunder({ spendLimit }).prepare(requirement, context())).rejects.toStrictEqual(
      new FundingError('Tempo auto-swap spendLimit must return a non-negative bigint or undefined'),
    )
  })

  test('rejects when the limit cannot be read', async () => {
    const cause = new Error('RPC down')
    const spendLimit = vi.fn(() => Promise.reject(cause))
    await expect(tempoFunder({ spendLimit }).prepare(requirement, context())).rejects.toBe(cause)
  })

  test('never returns context after cancellation during the read', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const spendLimit = vi.fn(() => {
      controller.abort(reason)
      return undefined
    })
    await expect(
      tempoFunder({ spendLimit }).prepare(requirement, { ...context(), signal: controller.signal }),
    ).rejects.toBe(reason)
  })

  test.each([null, 'limit', {}])('rejects a spendLimit of %o', (spendLimit) => {
    expect(() => tempoFunder({ spendLimit: spendLimit as never })).toThrow(
      new InvalidConfigurationError('autoSwap spendLimit must be a function'),
    )
  })
})

describe('balances, refusals, and deferral', () => {
  // 100 at the default 100 bps slippage is at most 101 of an input, and 202 of a spending limit.
  const maxAmountIn = 101n
  const payer = '0x00000000000000000000000000000000000000aa'
  const holding = (balances: Readonly<Record<string, bigint>>) =>
    vi.fn(({ token }: { token: Address }) => balances[token] ?? 0n)
  const limited = (limits: Readonly<Record<string, bigint | undefined>>) =>
    vi.fn(({ token }: { token: Address }) => limits[token])
  const allowlist = (tokenIn: readonly Address[]) => ({
    context: { autoSwap: { tokenIn, slippage: 1, fallback: false } },
  })
  const short = (token: Address, held: bigint) =>
    new SourceBalanceError(
      { network: requirement.network, asset: token, required: maxAmountIn, held },
      {
        message: `Tempo auto-swap from ${token} needs up to 101 atomic units; the payer holds ${held}`,
      },
    )
  const overLimit = (token: Address, limit: bigint) =>
    new FundingLimitError(
      { network: requirement.network, asset: token, required: 202n, limit, setting: 'spendLimit' },
      {
        message: `Tempo auto-swap from ${token} needs 202 atomic units of its spending limit; ${limit} remains`,
      },
    )
  const noInput = (cause: unknown) =>
    new NoRouteError(`No Tempo auto-swap input can fund 100 atomic units of ${pathUsd}`, { cause })
  const rejection = (work: unknown) => Promise.resolve(work).catch((error: unknown) => error)

  test.each([100n, 101n])('reports %s of the requested token as available', async (held) => {
    const balance = holding({ [pathUsd]: held })
    const spendLimit = limited({})
    const prepared = await tempoFunder({ tokens: [token(ousd)], balance, spendLimit }).prepare(
      requirement,
      { ...context(), payer },
    )
    expect(prepared).toStrictEqual({
      context: { autoSwap: false },
      funding: { status: 'available', network: requirement.network, asset: pathUsd, amount: 100n },
    })
    expect(prepared?.context).toBe(autoSwapDisabled.context)
    expect(Object.isFrozen(prepared)).toBe(true)
    expect(balance.mock.calls.map(([input]) => input)).toStrictEqual([
      { network: requirement.network, token: pathUsd, payer },
    ])
    expect(spendLimit).not.toHaveBeenCalled()
  })

  test('offers only the inputs the payer holds the maximum input of, as an allowlist', async () => {
    const balance = holding({ [pathUsd]: 99n, [ousd]: maxAmountIn - 1n, [tempoUsdc]: maxAmountIn })
    const prepared = await tempoFunder({ tokens: [token(ousd)], balance }).prepare(
      requirement,
      context(),
    )
    expect(prepared).toStrictEqual(allowlist([tempoUsdc]))
    expect(isTempoContext(prepared?.context)).toBe(true)
    expect(balance.mock.calls.map(([input]) => input)).toStrictEqual([
      { network: requirement.network, token: pathUsd },
      { network: requirement.network, token: ousd },
      { network: requirement.network, token: tempoUsdc },
    ])
  })

  test('offers only inputs that pass both the balance and the spending limit', async () => {
    const balance = holding({ [ousd]: maxAmountIn, [tempoUsdc]: maxAmountIn })
    const spendLimit = limited({ [ousd]: 201n, [tempoUsdc]: undefined })
    await expect(
      tempoFunder({ tokens: [token(ousd)], balance, spendLimit }).prepare(requirement, context()),
    ).resolves.toStrictEqual(allowlist([tempoUsdc]))
  })

  test('refuses before signing with why each input was skipped', async () => {
    const balance = holding({ [ousd]: 100n, [tempoUsdc]: 5_000n })
    const spendLimit = limited({ [ousd]: 0n, [tempoUsdc]: 201n })
    const error = await rejection(
      tempoFunder({ tokens: [token(ousd)], balance, spendLimit }).prepare(requirement, context()),
    )
    // A short balance is reported over a low limit: the input could not be swapped either way.
    const causes = [short(ousd, 100n), overLimit(tempoUsdc, 201n)]
    expect(error).toStrictEqual(
      noInput(new AggregateError(causes, 'Tempo auto-swap input refusals')),
    )
    expect((error as Error).cause).toStrictEqual(
      new AggregateError(causes, 'Tempo auto-swap input refusals'),
    )
    expect(cheapestRefusal(error)).toStrictEqual(overLimit(tempoUsdc, 201n))
    expect(cheapestRefusal(error)?.hint).toBe(
      "Raise the signer's spending limit for `error.asset` to at least `error.required`, or hold the payment token.",
    )
  })

  test('bounds an input at parity plus slippage', async () => {
    const [payment, maxIn] = [requirement, 101n]
    const wide = token(ousd)
    const balance = holding({ [ousd]: maxIn })
    const spendLimit = limited({ [ousd]: 2n * maxIn, [tempoUsdc]: 0n })
    await expect(
      tempoFunder({ tokens: [wide], balance, spendLimit }).prepare(payment, context()),
    ).resolves.toStrictEqual(allowlist([ousd]))
    balance.mockImplementation(({ token }) => (token === ousd ? maxIn - 1n : 0n))
    const error = await rejection(
      tempoFunder({ tokens: [wide], balance }).prepare(payment, context()),
    )
    expect(
      cheapestRefusal(error, SourceBalanceError, { network: requirement.network, asset: ousd }),
    ).toMatchObject({
      required: maxIn,
      held: maxIn - 1n,
    })
    balance.mockImplementation(({ token }) => (token === ousd ? maxIn : 0n))
    spendLimit.mockImplementation(({ token }) => (token === ousd ? 2n * maxIn - 1n : 0n))
    const limited_ = await rejection(
      tempoFunder({ tokens: [wide], balance, spendLimit }).prepare(payment, context()),
    )
    expect(
      cheapestRefusal(limited_, FundingLimitError, { network: requirement.network, asset: ousd }),
    ).toMatchObject({
      required: 2n * maxIn,
      limit: 2n * maxIn - 1n,
    })
  })

  test('offers an input in another currency unchecked, without a parity bound', async () => {
    const balance = holding({ [ousd]: maxAmountIn, [tempoUsdc]: 0n })
    const spendLimit = limited({ [eurc]: 0n, [ousd]: 2n * maxAmountIn, [tempoUsdc]: 0n })
    const funder = tempoFunder({ tokens: [token(eurc, 'EUR'), token(ousd)], balance, spendLimit })
    await expect(
      funder.prepare(requirement, context({ sameCurrencyOnly: false })),
    ).resolves.toStrictEqual(allowlist([eurc, ousd]))
    const read = (reader: typeof balance | typeof spendLimit) =>
      reader.mock.calls.map(([input]) => input.token)
    expect(read(balance)).toEqual([pathUsd, ousd, tempoUsdc])
    expect(read(spendLimit)).toEqual([ousd, tempoUsdc])
  })

  test('keeps a sole refusal as the cause', async () => {
    const error = await rejection(
      tempoFunder({ balance: holding({ [tempoUsdc]: 7n }) }).prepare(requirement, context()),
    )
    expect(error).toStrictEqual(noInput(short(tempoUsdc, 7n)))
    expect((error as Error).cause).toStrictEqual(short(tempoUsdc, 7n))
  })

  test.each([-1n, 1, undefined, '100'])('rejects a balance of %s', async (held) => {
    const balance = vi.fn(() => held as never)
    await expect(tempoFunder({ balance }).prepare(requirement, context())).rejects.toStrictEqual(
      new FundingError('Tempo auto-swap balance must return a non-negative bigint'),
    )
  })

  test('rejects when a balance cannot be read', async () => {
    const cause = new Error('RPC down')
    const balance = vi.fn(() => Promise.reject(cause))
    await expect(tempoFunder({ balance }).prepare(requirement, context())).rejects.toBe(cause)
  })

  test.each([1, 2])(
    'never returns context after cancellation during balance read %s',
    async (n) => {
      const controller = new AbortController()
      const reason = new Error('cancelled')
      let reads = 0
      const balance = vi.fn(() => {
        if (++reads === n) controller.abort(reason)
        // The first read is the requested token: covered when cancelled there, else short.
        return n === 1 ? 100n : reads === 1 ? 0n : maxAmountIn
      })
      await expect(
        tempoFunder({ balance }).prepare(requirement, { ...context(), signal: controller.signal }),
      ).rejects.toBe(reason)
    },
  )

  test('leaves a deferred payment to the other settlement, reading nothing', async () => {
    const defer = vi.fn(() => true)
    const balance = holding({})
    const spendLimit = limited({})
    await expect(
      tempoFunder({ defer, balance, spendLimit }).prepare(requirement, { ...context(), payer }),
    ).resolves.toBe(autoSwapDisabled)
    expect(defer).toHaveBeenCalledWith(requirement, { payer })
    expect(balance).not.toHaveBeenCalled()
    expect(spendLimit).not.toHaveBeenCalled()
  })

  test('swaps as configured when the other settlement declines', async () => {
    const defer = vi.fn(async () => false)
    await expect(
      tempoFunder({ tokens: [token(ousd)], defer }).prepare(requirement, context()),
    ).resolves.toStrictEqual(swap([ousd, tempoUsdc]))
    expect(defer).toHaveBeenCalledWith(requirement, {})
    const balance = holding({ [tempoUsdc]: maxAmountIn })
    await expect(
      tempoFunder({ defer, balance }).prepare(requirement, context()),
    ).resolves.toStrictEqual(allowlist([tempoUsdc]))
  })

  test.each([1, 'yes', undefined])('rejects a deferral of %s', async (deferred) => {
    const defer = vi.fn(() => deferred as never)
    await expect(tempoFunder({ defer }).prepare(requirement, context())).rejects.toStrictEqual(
      new FundingError('Tempo auto-swap defer must return a boolean'),
    )
  })

  test('reports cancellation over a malformed deferral that arrives after it', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const defer = vi.fn(() => {
      controller.abort(reason)
      return 'yes' as never
    })
    await expect(
      tempoFunder({ defer }).prepare(requirement, { ...context(), signal: controller.signal }),
    ).rejects.toBe(reason)
  })

  test('never returns context after cancellation during the deferral', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const defer = vi.fn(() => {
      controller.abort(reason)
      return true
    })
    await expect(
      tempoFunder({ defer }).prepare(requirement, { ...context(), signal: controller.signal }),
    ).rejects.toBe(reason)
  })

  test('keeps refusing maxFundingSpend before deferring', () => {
    const defer = vi.fn(() => true)
    expect(() =>
      tempoFunder({ defer }).prepare(
        requirement,
        context({
          maxFundingSpend: [{ network: requirement.network, asset: pathUsd, amount: 1n }],
        }),
      ),
    ).toThrow(InvalidConfigurationError)
    expect(defer).not.toHaveBeenCalled()
  })

  test.each([
    ['balance', { balance: 'held' }],
    ['defer', { defer: {} }],
  ])('rejects a %s that is not a function', (name, options) => {
    expect(() => tempoFunder(options as never)).toThrow(
      new InvalidConfigurationError(`autoSwap ${name} must be a function`),
    )
  })
})
