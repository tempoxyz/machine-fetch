import { type Address, getAddress } from 'viem'
import { defineToken, ousd as ousdToken, type Token } from 'viem/tokens'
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
import type { AssetAmount, ResolvedPaymentPolicy } from '../interfaces/policy.js'
import {
  assertAutoSwapPolicy,
  autoSwapDisabled,
  isTempoContext,
  type TempoAutoSwap,
  type TempoContext,
  tempoFunder,
} from './tempo.js'

const signal = new AbortController().signal
const operationId = 'attempt-1'
const payer = '0x00000000000000000000000000000000000000aa'

const pathUsd = getAddress('0x20c0000000000000000000000000000000000000')
const tempoUsdc = getAddress('0x20c000000000000000000000b9537d11c60e8b50')
const moderatoUsdc = getAddress('0x20c0000000000000000000009e8d7eb59b783726')
const ousd = getAddress('0x20c0000000000000000000006a37da5c996874be')
// Viem 2.58 added OUSD's Moderato address; earlier in-range releases list it on mainnet only.
const moderatoOusd =
  (ousdToken.addresses as Readonly<Record<number, Address | undefined>>)[42431] === undefined
    ? []
    : [ousd]
const alt = getAddress('0x20c00000000000000000000000000000000000a1')
const eurc = getAddress('0x20c00000000000000000000000000000000000a3')
const eurOutput = getAddress('0x20c00000000000000000000000000000000000a4')
const ethereum = getAddress('0x00000000000000000000000000000000000000e1')

const network = 'eip155:4217'
const requirement: PaymentRequirement = {
  protocol: 'mpp',
  method: 'tempo',
  intent: 'charge',
  network,
  asset: pathUsd,
  amount: 100n,
}

/** A six-decimal token on Tempo mainnet. */
function token(address: Address, currency = 'USD', chainId = 4217) {
  return defineToken({ addresses: { [chainId]: address }, currency, decimals: 6 })
}

/** A Tempo mainnet token with the given decimals. */
const scaled = (address: Address, decimals: number) =>
  defineToken({ addresses: { 4217: address }, currency: 'USD', decimals })

function context(policy: Partial<ResolvedPaymentPolicy> = {}): FundContext {
  return {
    operationId,
    signal,
    policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineMs: 30_000, ...policy },
  }
}

const aborting = (reason: unknown) => {
  const controller = new AbortController()
  return { controller, context: { ...context(), signal: controller.signal }, reason }
}

function swap(
  tokenIn: readonly Address[],
  extra: Readonly<{ slippage?: number; maxAmountIn?: bigint }> = {},
) {
  const { slippage = 1, maxAmountIn } = extra
  return {
    context: {
      autoSwap: {
        tokenIn,
        slippage,
        fallback: false,
        ...(maxAmountIn === undefined ? {} : { maxAmountIn }),
      },
    },
  }
}

/** A resolution that vouches for the configured token's currency and decimals. */
function vouched(resolved: PaymentRequirement) {
  return { requirement: resolved, trusted: ['currency', 'decimals'] }
}

const holding = (balances: Readonly<Record<string, bigint>>) =>
  vi.fn(({ token }: { token: Address }) => balances[token] ?? 0n)
const limited = (limits: Readonly<Record<string, bigint | undefined>>) =>
  vi.fn(({ token }: { token: Address }): bigint | undefined => limits[token])
const rejection = (work: unknown) => Promise.resolve(work).catch((error: unknown) => error)
const ceiling = (asset: Address, amount: bigint): AssetAmount => ({ network, asset, amount })

describe('tempoFunder', () => {
  test('returns the Mppx auto-swap context type and enforces spend ceilings', () => {
    const funder = tempoFunder()
    expectTypeOf(funder).toEqualTypeOf<Funder<TempoContext>>()
    expectTypeOf<TempoContext['autoSwap']>().toEqualTypeOf<
      | false
      | Readonly<{
          tokenIn: readonly Address[]
          slippage: number
          fallback: false
          maxAmountIn?: bigint | undefined
        }>
    >()
    expect(funder.name).toBe('tempo')
    expect(funder.enforcesFundingSpend).toBe(true)
    expect(Object.isFrozen(funder)).toBe(true)
    expect(autoSwapDisabled).toStrictEqual({ context: { autoSwap: false } })
    expect(Object.isFrozen(autoSwapDisabled)).toBe(true)
    expect(Object.isFrozen(autoSwapDisabled.context)).toBe(true)
  })

  test('checks cancellation before building auto-swap context', async () => {
    const reason = new Error('cancelled')
    await expect(
      tempoFunder().prepare(requirement, { ...context(), signal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason)
  })

  test.each([
    { name: 'mainnet pathUSD', network, asset: pathUsd, tokenIn: [tempoUsdc, ousd] },
    { name: 'mainnet USDC.e', network, asset: tempoUsdc, tokenIn: [pathUsd, ousd] },
    { name: 'mainnet OUSD', network, asset: ousd, tokenIn: [pathUsd, tempoUsdc] },
    {
      name: 'Moderato pathUSD',
      network: 'eip155:42431',
      asset: pathUsd,
      tokenIn: [moderatoUsdc, ...moderatoOusd],
    },
    {
      name: 'Moderato USDC.e',
      network: 'eip155:42431',
      asset: moderatoUsdc,
      tokenIn: [pathUsd, ...moderatoOusd],
    },
  ])(
    'swaps into $name from only the other default stablecoins',
    async ({ network, asset, tokenIn }) => {
      const funder = tempoFunder()
      const payment = { ...requirement, network, asset }
      const resolution = funder.resolve?.(payment)
      expect(resolution).toStrictEqual(
        vouched({ ...payment, asset: getAddress(asset), currency: 'USD', decimals: 6 }),
      )
      expect(Object.isFrozen(resolution)).toBe(true)
      const prepared = (await funder.prepare(
        payment,
        context(),
      )) as PaymentPreparation<TempoContext>
      expect(prepared).toStrictEqual(swap(tokenIn))
      expect(Object.isFrozen(prepared)).toBe(true)
      expect(Object.isFrozen(prepared.context)).toBe(true)
      expect(Object.isFrozen(prepared.context?.autoSwap)).toBe(true)
      const autoSwap = prepared.context?.autoSwap as { tokenIn: readonly Address[] }
      expect(Object.isFrozen(autoSwap.tokenIn)).toBe(true)
    },
  )

  test.each([true, undefined, {}, { tokens: undefined }, { only: false }, { only: undefined }])(
    'treats %o as the default setting',
    async (autoSwap) => {
      await expect(tempoFunder(autoSwap).prepare(requirement, context())).resolves.toStrictEqual(
        swap([tempoUsdc, ousd]),
      )
    },
  )

  test.each([
    { bps: 50, slippage: 0.5 },
    { bps: 0, slippage: 0 },
    { bps: 10_000, slippage: 100 },
  ])('converts maxSlippageBps $bps to Mppx percent $slippage', async ({ bps, slippage }) => {
    await expect(
      tempoFunder().prepare(requirement, context({ maxSlippageBps: bps })),
    ).resolves.toStrictEqual(swap([tempoUsdc, ousd], { slippage }))
  })

  test.each([
    {
      name: 'configured tokens first, then the defaults',
      only: false,
      tokenIn: [eurc, alt, tempoUsdc, ousd],
    },
    { name: 'only the configured tokens', only: true, tokenIn: [eurc, alt] },
  ])('swaps from $name', async ({ only, tokenIn }) => {
    const funder = tempoFunder({ tokens: [token(eurc, 'eur'), token(alt)], only })
    await expect(
      funder.prepare(requirement, context({ sameCurrencyOnly: false })),
    ).resolves.toStrictEqual(swap(tokenIn))
    // The defaults stay trusted payment tokens.
    expect(funder.resolve?.({ ...requirement, asset: ousd })).toStrictEqual(
      vouched({ ...requirement, asset: ousd, currency: 'USD', decimals: 6 }),
    )
  })

  test('swaps into a default token from the configured OUSD alone', async () => {
    const funder = tempoFunder({ tokens: [token(ousd)], only: true })
    await expect(funder.prepare(requirement, context())).resolves.toStrictEqual(swap([ousd]))
    await expect(funder.prepare({ ...requirement, asset: ousd }, context())).resolves.toBe(
      autoSwapDisabled,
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

  test('applies a configured token on every chain with a TIP-20 address, and only there', async () => {
    const moderatoOusd = defineToken({
      addresses: { 1: ethereum, 31337: alt, 42431: ousd },
      currency: 'USD',
      decimals: 6,
      symbol: 'OUSD',
    })
    const funder = tempoFunder({ tokens: [moderatoOusd] })
    expect(funder.resolve?.({ ...requirement, network: 'eip155:31337', asset: alt })).toMatchObject(
      { requirement: { currency: 'USD' } },
    )
    expect(
      funder.resolve?.({ ...requirement, network: 'eip155:1', asset: ethereum }),
    ).toBeUndefined()
    expect(funder.resolve?.({ ...requirement, asset: alt })).toBeUndefined()
    await expect(
      funder.prepare({ ...requirement, network: 'eip155:42431' }, context()),
    ).resolves.toStrictEqual(swap([ousd, moderatoUsdc]))
  })

  test.each([
    {
      name: 'its symbol',
      token: defineToken({
        addresses: { 1: ethereum },
        currency: 'USD',
        decimals: 6,
        symbol: 'OUSD',
      }),
      label: 'OUSD',
    },
    { name: 'its currency', token: token(ethereum, 'EUR', 1), label: 'EUR' },
  ])('rejects a configured token with no TIP-20 address, naming $name', ({ token, label }) => {
    expect(() => tempoFunder({ tokens: [token] })).toThrow(
      new InvalidConfigurationError(
        `autoSwap token ${label} has no TIP-20 address on a Tempo chain`,
      ),
    )
  })

  test('lets an earlier token declaration win over a later one for the same address', () => {
    const funder = tempoFunder({ tokens: [token(pathUsd, 'EUR'), token(pathUsd)] })
    expect(funder.resolve?.(requirement)).toMatchObject({ requirement: { currency: 'EUR' } })
  })

  test.each([
    { sameCurrencyOnly: true, payment: requirement, tokenIn: [alt, tempoUsdc, ousd] },
    {
      sameCurrencyOnly: false,
      payment: requirement,
      tokenIn: [alt, eurc, eurOutput, tempoUsdc, ousd],
    },
    { sameCurrencyOnly: true, payment: { ...requirement, asset: eurOutput }, tokenIn: [eurc] },
  ])(
    'filters inputs by currency under sameCurrencyOnly $sameCurrencyOnly into $payment.asset',
    async ({ sameCurrencyOnly, payment, tokenIn }) => {
      const funder = tempoFunder({
        tokens: [token(alt), token(eurc, 'EUR'), token(eurOutput, 'EUR')],
      })
      await expect(funder.prepare(payment, context({ sameCurrencyOnly }))).resolves.toStrictEqual(
        swap(tokenIn),
      )
    },
  )

  test.each([
    { name: 'more', decimals: 18 },
    { name: 'fewer', decimals: 2 },
  ])(
    'never offers an input with $name decimals, which Mppx cannot bound at parity',
    async ({ decimals }) => {
      await expect(
        tempoFunder({ tokens: [scaled(alt, decimals)] }).prepare(requirement, context()),
      ).resolves.toStrictEqual(swap([tempoUsdc, ousd]))
      const payment = { ...requirement, asset: eurOutput }
      const tokens = [scaled(eurOutput, decimals), scaled(alt, decimals)]
      await expect(tempoFunder({ tokens }).prepare(payment, context())).resolves.toStrictEqual(
        swap([alt]),
      )
    },
  )

  test('disables auto-swap, reading nothing, when nothing else is eligible', async () => {
    const balance = holding({})
    const funder = tempoFunder({ tokens: [token(alt, 'USD', 31337)], balance })
    await expect(
      funder.prepare({ ...requirement, network: 'eip155:31337', asset: alt }, context()),
    ).resolves.toBe(autoSwapDisabled)
    expect(balance).not.toHaveBeenCalled()
  })

  test('marks only its own contexts as built-in', async () => {
    const swapped = (await tempoFunder().prepare(
      requirement,
      context(),
    )) as PaymentPreparation<TempoContext>
    expect(isTempoContext(swapped.context)).toBe(true)
    expect(isTempoContext(autoSwapDisabled.context)).toBe(true)
    expect(isTempoContext({ autoSwap: false })).toBe(false)
    expect(isTempoContext(undefined)).toBe(false)
    expect(isTempoContext('autoSwap')).toBe(false)
  })

  test('turned off, still resolves trusted metadata but never swaps', async () => {
    const funder = tempoFunder(false)
    expect(funder.resolve?.(requirement)).toStrictEqual(
      vouched({ ...requirement, currency: 'USD', decimals: 6 }),
    )
    await expect(funder.prepare(requirement, context())).resolves.toBe(autoSwapDisabled)
  })

  test('prepares an unknown token without swapping', async () => {
    await expect(tempoFunder().prepare({ ...requirement, asset: alt }, context())).resolves.toBe(
      autoSwapDisabled,
    )
  })

  test.each([
    { name: 'protocol', payment: { ...requirement, protocol: 'x402' } },
    { name: 'method', payment: { ...requirement, method: 'stripe' } },
    { name: 'network', payment: { ...requirement, network: 'eip155:1' } },
    { name: 'token', payment: { ...requirement, asset: alt } },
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
})

describe('configuration', () => {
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

  test.each([
    { autoSwap: { only: 'yes' }, message: 'autoSwap only must be a boolean' },
    { autoSwap: { only: true }, message: 'autoSwap only needs at least one token' },
    { autoSwap: { only: true, tokens: [] }, message: 'autoSwap only needs at least one token' },
  ])('rejects $autoSwap', ({ autoSwap, message }) => {
    expect(() => tempoFunder(autoSwap as never)).toThrow(new InvalidConfigurationError(message))
  })

  const shape = 'autoSwap tokens must be Viem tokens'
  const currency = 'autoSwap tokens must declare a currency'
  const decimals = 'autoSwap token decimals must be an integer from 0 to 255'
  const chain = 'autoSwap token chain IDs must be positive safe integers'
  const address = 'autoSwap token addresses must be EVM addresses'
  const valid = { addresses: { 4217: alt }, currency: 'USD', decimals: 6 }

  test.each([
    { name: 'a missing token', token: undefined, message: shape },
    { name: 'a null token', token: null, message: shape },
    { name: 'an address', token: alt, message: shape },
    { name: 'missing addresses', token: { ...valid, addresses: undefined }, message: shape },
    { name: 'an address list', token: { ...valid, addresses: [alt] }, message: shape },
    { name: 'a missing currency', token: { ...valid, currency: undefined }, message: currency },
    { name: 'a non-string currency', token: { ...valid, currency: 1 }, message: currency },
    { name: 'an empty currency', token: { ...valid, currency: '' }, message: currency },
    { name: 'a blank currency', token: { ...valid, currency: ' ' }, message: currency },
    { name: 'missing decimals', token: { ...valid, decimals: undefined }, message: decimals },
    { name: 'negative decimals', token: { ...valid, decimals: -1 }, message: decimals },
    { name: 'fractional decimals', token: { ...valid, decimals: 1.5 }, message: decimals },
    { name: 'too many decimals', token: { ...valid, decimals: 256 }, message: decimals },
    { name: 'chain ID zero', token: { ...valid, addresses: { 0: alt } }, message: chain },
    { name: 'a padded chain ID', token: { ...valid, addresses: { '01': alt } }, message: chain },
    { name: 'a negative chain ID', token: { ...valid, addresses: { '-1': alt } }, message: chain },
    {
      name: 'a fractional chain ID',
      token: { ...valid, addresses: { '1.5': alt } },
      message: chain,
    },
    {
      name: 'an unsafe chain ID',
      token: { ...valid, addresses: { [`${Number.MAX_SAFE_INTEGER}0`]: alt } },
      message: chain,
    },
    { name: 'a short address', token: { ...valid, addresses: { 4217: '0x01' } }, message: address },
    {
      name: 'an uppercase prefix',
      token: { ...valid, addresses: { 4217: `0X${alt.slice(2)}` } },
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
      tokens: [{ ...valid, addresses: { [chainId]: alt } } as unknown as Token],
    })
    expect(
      funder.resolve?.({ ...requirement, network: `eip155:${chainId}`, asset: alt }),
    ).toMatchObject({ requirement: { currency: 'USD', decimals: 6 } })
  })

  test.each([
    ['spendLimit', { spendLimit: null }],
    ['spendLimit', { spendLimit: 'limit' }],
    ['balance', { balance: 'held' }],
    ['defer', { defer: {} }],
  ])('rejects a %s that is not a function', (name, options) => {
    expect(() => tempoFunder(options as never)).toThrow(
      new InvalidConfigurationError(`autoSwap ${name} must be a function`),
    )
  })
})

describe('assertAutoSwapPolicy', () => {
  const none =
    'maxFundingSpend has no ceiling for any Tempo auto-swap input; add one or set autoSwap: false'
  const altOnly = { tokens: [token(alt)], only: true }
  test.each<{
    name: string
    autoSwap: TempoAutoSwap | undefined
    maxFundingSpend: unknown
    throws: boolean
  }>([
    { name: 'no ceilings', autoSwap: true, maxFundingSpend: undefined, throws: false },
    { name: 'auto-swap off', autoSwap: false, maxFundingSpend: [], throws: false },
    { name: 'the default setting', autoSwap: undefined, maxFundingSpend: [], throws: false },
    {
      name: 'a ceiling for a default input',
      autoSwap: true,
      maxFundingSpend: [ceiling(tempoUsdc, 1n)],
      throws: false,
    },
    {
      name: 'a lowercase ceiling',
      autoSwap: true,
      maxFundingSpend: [{ network, asset: ousd.toLowerCase(), amount: 1n }],
      throws: false,
    },
    {
      name: 'a ceiling for another asset',
      autoSwap: true,
      maxFundingSpend: [ceiling(alt, 1n)],
      throws: true,
    },
    { name: 'malformed ceilings', autoSwap: {}, maxFundingSpend: [null, 'x'], throws: true },
    {
      name: 'a ceiling for a default input only',
      autoSwap: altOnly,
      maxFundingSpend: [ceiling(tempoUsdc, 1n)],
      throws: true,
    },
    {
      name: 'a ceiling for the only input',
      autoSwap: altOnly,
      maxFundingSpend: [ceiling(alt, 1n)],
      throws: false,
    },
  ])('checks $name', ({ autoSwap, maxFundingSpend, throws }) => {
    const check = () =>
      assertAutoSwapPolicy(autoSwap, { maxFundingSpend: maxFundingSpend as readonly AssetAmount[] })
    if (throws) expect(check).toThrow(new InvalidConfigurationError(none))
    else expect(check).not.toThrow()
  })

  test('rejects a malformed setting', () => {
    expect(() => assertAutoSwapPolicy({ tokens: 'x' } as never, {})).toThrow(
      new InvalidConfigurationError('autoSwap tokens must be an array'),
    )
  })
})

describe('maxFundingSpend', () => {
  // 100 at the default 100 bps slippage is at most 101 of an input.
  const bound = 101n
  const over = (asset: Address, limit: bigint) =>
    new FundingLimitError(
      { network, asset, required: bound, limit },
      {
        message: `Tempo auto-swap from ${asset} needs up to ${bound} atomic units; maxFundingSpend allows ${limit}`,
      },
    )

  test('offers only inputs whose ceiling covers the bound, which Mppx enforces', async () => {
    const maxFundingSpend = [ceiling(tempoUsdc, bound - 1n), ceiling(ousd, bound)]
    await expect(
      tempoFunder().prepare(requirement, context({ maxFundingSpend })),
    ).resolves.toStrictEqual(swap([ousd], { maxAmountIn: bound }))
  })

  test('disables the swap when no input has a ceiling and the balance is unknown', async () => {
    await expect(
      tempoFunder().prepare(requirement, context({ maxFundingSpend: [ceiling(pathUsd, 1_000n)] })),
    ).resolves.toBe(autoSwapDisabled)
  })

  test('refuses with each ceiling when the payer is short', async () => {
    const balance = holding({ [tempoUsdc]: 1_000n, [ousd]: 1_000n })
    const maxFundingSpend = [ceiling(tempoUsdc, 50n)]
    const error = await rejection(
      tempoFunder({ balance }).prepare(requirement, context({ maxFundingSpend })),
    )
    expect(error).toStrictEqual(
      new NoRouteError(`No Tempo auto-swap input can fund 100 atomic units of ${pathUsd}`, {
        cause: new AggregateError(
          [over(tempoUsdc, 50n), over(ousd, 0n)],
          'Tempo auto-swap input refusals',
        ),
      }),
    )
  })

  test('bounds the measured shortfall, not the whole payment', async () => {
    // 60 short at 100 bps is at most 61 of an input.
    const balance = holding({ [pathUsd]: 40n, [tempoUsdc]: 61n })
    const prepared = await tempoFunder({ balance }).prepare(
      requirement,
      context({ maxFundingSpend: [ceiling(tempoUsdc, 61n)] }),
    )
    expect(prepared?.context).toStrictEqual(swap([tempoUsdc], { maxAmountIn: 61n }).context)
  })
})

describe('access key spending limits', () => {
  // 100 at the default 100 bps slippage is at most 101 per spend, so a swap needs 202.
  const swapBudget = 202n

  test.each<{ name: string; limits: Record<string, bigint | undefined>; tokenIn: Address[] }>([
    {
      name: 'every input whose limit covers the approve and the pull',
      limits: { [alt]: swapBudget, [tempoUsdc]: swapBudget + 1n, [ousd]: swapBudget },
      tokenIn: [alt, tempoUsdc, ousd],
    },
    {
      name: 'an unrestricted input',
      limits: { [alt]: undefined, [tempoUsdc]: 0n, [ousd]: 0n },
      tokenIn: [alt],
    },
    {
      name: 'only inputs whose limit covers the swap twice',
      limits: { [alt]: swapBudget - 1n, [tempoUsdc]: swapBudget, [ousd]: 0n },
      tokenIn: [tempoUsdc],
    },
  ])('offers $name', async ({ limits, tokenIn }) => {
    const spendLimit = limited(limits)
    const prepared = await tempoFunder({ tokens: [token(alt)], spendLimit }).prepare(requirement, {
      ...context(),
      payer,
    })
    expect(prepared).toStrictEqual(swap(tokenIn))
    expect(isTempoContext(prepared?.context)).toBe(true)
    expect(spendLimit.mock.calls.map(([input]) => input)).toStrictEqual(
      [pathUsd, alt, tempoUsdc, ousd].map((token) => ({ network, token, payer })),
    )
  })

  test('budgets the slippage-bounded input, rounded up', async () => {
    const payment = { ...requirement, amount: 1_000_001n }
    // 1_000_001 at 50 bps is 1_005_001.005, which rounds up to 1_005_002 per spend.
    const spendLimit = limited({ [tempoUsdc]: 2_010_003n, [ousd]: 0n })
    const funder = tempoFunder({ spendLimit })
    await expect(funder.prepare(payment, context({ maxSlippageBps: 50 }))).resolves.toBe(
      autoSwapDisabled,
    )
    spendLimit.mockImplementation(({ token }) => (token === tempoUsdc ? 2_010_004n : undefined))
    await expect(funder.prepare(payment, context({ maxSlippageBps: 50 }))).resolves.toStrictEqual(
      swap([tempoUsdc, ousd], { slippage: 0.5 }),
    )
  })

  test.each([
    { limit: 99n, refused: true },
    { limit: 100n, refused: false },
    { limit: undefined, refused: false },
  ])(
    'requires a requested token limit of $limit to cover the payment',
    async ({ limit, refused }) => {
      const spendLimit = limited({ [pathUsd]: limit, [tempoUsdc]: 0n, [ousd]: 0n })
      const work = tempoFunder({ spendLimit }).prepare(requirement, context())
      if (!refused) {
        await expect(work).resolves.toBe(autoSwapDisabled)
        return
      }
      await expect(work).rejects.toStrictEqual(
        new FundingLimitError(
          { network, asset: pathUsd, required: 100n, limit: 99n, setting: 'spendLimit' },
          { message: 'Tempo payment needs 100 atomic units of its spending limit; 99 remains' },
        ),
      )
    },
  )

  test.each([-1n, 1, '202', null])('rejects a limit of %s', async (limit) => {
    const malformed = new FundingError(
      'Tempo auto-swap spendLimit must return a non-negative bigint or undefined',
    )
    const spendLimit = vi.fn(() => limit as never)
    await expect(tempoFunder({ spendLimit }).prepare(requirement, context())).rejects.toStrictEqual(
      malformed,
    )
    // A malformed answer for an input is a configuration error too.
    const forInput = vi.fn(({ token }: { token: Address }) =>
      token === pathUsd ? undefined : (limit as never),
    )
    await expect(
      tempoFunder({ spendLimit: forInput }).prepare(requirement, context()),
    ).rejects.toStrictEqual(malformed)
  })

  test('rejects when the requested token limit cannot be read', async () => {
    const cause = new Error('RPC down')
    const spendLimit = vi.fn(() => Promise.reject(cause))
    await expect(tempoFunder({ spendLimit }).prepare(requirement, context())).rejects.toBe(cause)
  })

  test('skips an input whose limit cannot be read', async () => {
    const spendLimit = vi.fn(({ token }: { token: Address }) =>
      token === tempoUsdc ? Promise.reject(new Error('RPC down')) : undefined,
    )
    await expect(
      tempoFunder({ spendLimit }).prepare(requirement, context()),
    ).resolves.toStrictEqual(swap([ousd]))
  })

  test('never returns context after cancellation during the read', async () => {
    const { controller, context: cancelled, reason } = aborting(new Error('cancelled'))
    const spendLimit = vi.fn(() => {
      controller.abort(reason)
      return undefined
    })
    await expect(tempoFunder({ spendLimit }).prepare(requirement, cancelled)).rejects.toBe(reason)
  })
})

describe('balances, refusals, and receipts', () => {
  // 100 at the default 100 bps slippage is at most 101 of an input, and 202 of a spending limit.
  const maxAmountIn = 101n
  const short = (token: Address, held: bigint) =>
    new SourceBalanceError(
      { network, asset: token, required: maxAmountIn, held },
      {
        message: `Tempo auto-swap from ${token} needs up to ${maxAmountIn} atomic units; the payer holds ${held}`,
      },
    )
  const overLimit = (token: Address, limit: bigint) =>
    new FundingLimitError(
      { network, asset: token, required: 202n, limit, setting: 'spendLimit' },
      {
        message: `Tempo auto-swap from ${token} needs 202 atomic units of its spending limit; ${limit} remains`,
      },
    )
  const unread = (token: Address, cause: unknown) =>
    new FundingError(`Tempo auto-swap could not read the payer's ${token}`, { cause })
  const noInput = (cause: unknown) =>
    new NoRouteError(`No Tempo auto-swap input can fund 100 atomic units of ${pathUsd}`, { cause })
  const acquired = (input: Address, quotedAmount: bigint, amount: bigint) => ({
    status: 'acquired',
    route: 'tempo',
    input: { network, asset: input, quotedAmount },
    output: { network, asset: pathUsd, amount },
  })

  test.each([100n, 101n])('reports %s of the requested token as available', async (held) => {
    const balance = holding({ [pathUsd]: held })
    const spendLimit = limited({})
    const prepared = await tempoFunder({ tokens: [token(alt)], balance, spendLimit }).prepare(
      requirement,
      { ...context(), payer },
    )
    expect(prepared).toStrictEqual({
      context: { autoSwap: false },
      funding: { status: 'available', network, asset: pathUsd, amount: 100n },
    })
    expect(prepared?.context).toBe(autoSwapDisabled.context)
    expect(Object.isFrozen(prepared)).toBe(true)
    expect(balance.mock.calls.map(([input]) => input)).toStrictEqual([
      { network, token: pathUsd, payer },
    ])
    expect(spendLimit.mock.calls.map(([input]) => input.token)).toStrictEqual([pathUsd])
  })

  test('swaps from the first input the payer holds enough of, with an acquired receipt', async () => {
    const balance = holding({ [pathUsd]: 40n, [alt]: 60n, [tempoUsdc]: 61n, [ousd]: 1_000n })
    const prepared = await tempoFunder({ tokens: [token(alt)], balance }).prepare(
      requirement,
      context(),
    )
    // 60 short at 100 bps is at most 61 of an input.
    expect(prepared).toStrictEqual({
      ...swap([tempoUsdc], { maxAmountIn: 61n }),
      funding: acquired(tempoUsdc, 61n, 60n),
    })
    expect(isTempoContext(prepared?.context)).toBe(true)
    expect(Object.isFrozen(prepared)).toBe(true)
    expect(Object.isFrozen(prepared?.funding)).toBe(true)
    expect(balance.mock.calls.map(([input]) => input)).toStrictEqual(
      [pathUsd, alt, tempoUsdc, ousd].map((token) => ({ network, token })),
    )
  })

  test('offers only inputs that pass both the balance and the spending limit', async () => {
    const balance = holding({ [alt]: maxAmountIn, [tempoUsdc]: maxAmountIn })
    const spendLimit = limited({ [alt]: 201n, [tempoUsdc]: undefined })
    const prepared = await tempoFunder({ tokens: [token(alt)], balance, spendLimit }).prepare(
      requirement,
      context(),
    )
    expect(prepared?.context).toStrictEqual(swap([tempoUsdc], { maxAmountIn }).context)
  })

  test('refuses before signing with why each input was skipped', async () => {
    const readFailure = new Error('RPC down')
    const balance = vi.fn(({ token }: { token: Address }) =>
      token === ousd
        ? Promise.reject(readFailure)
        : token === alt
          ? 100n
          : token === pathUsd
            ? 0n
            : 5_000n,
    )
    const spendLimit = limited({ [alt]: 0n, [tempoUsdc]: 201n })
    const error = await rejection(
      tempoFunder({ tokens: [token(alt)], balance, spendLimit }).prepare(requirement, context()),
    )
    // A short balance is reported over a low limit: the input could not be swapped either way.
    const causes = [short(alt, 100n), overLimit(tempoUsdc, 201n), unread(ousd, readFailure)]
    expect(error).toStrictEqual(
      noInput(new AggregateError(causes, 'Tempo auto-swap input refusals')),
    )
    expect(((error as Error).cause as AggregateError).errors[2].cause).toBe(readFailure)
    expect(cheapestRefusal(error)).toStrictEqual(overLimit(tempoUsdc, 201n))
  })

  test('skips an input whose spending limit cannot be read', async () => {
    const readFailure = new Error('RPC down')
    const balance = holding({ [tempoUsdc]: 5_000n })
    const spendLimit = vi.fn(({ token }: { token: Address }) =>
      token === tempoUsdc ? Promise.reject(readFailure) : token === ousd ? 0n : undefined,
    )
    const error = await rejection(
      tempoFunder({ balance, spendLimit }).prepare(requirement, context()),
    )
    expect(((error as Error).cause as AggregateError).errors[0]).toStrictEqual(
      unread(tempoUsdc, readFailure),
    )
  })

  test('offers an input in another currency unchecked', async () => {
    const balance = holding({ [ousd]: maxAmountIn })
    const spendLimit = limited({ [eurc]: 0n, [ousd]: 2n * maxAmountIn, [tempoUsdc]: 0n })
    const funder = tempoFunder({ tokens: [token(eurc, 'EUR')], balance, spendLimit })
    const prepared = await funder.prepare(requirement, context({ sameCurrencyOnly: false }))
    expect(prepared).toStrictEqual({
      ...swap([eurc], { maxAmountIn }),
      funding: acquired(eurc, maxAmountIn, 100n),
    })
    const read = (reader: typeof balance | typeof spendLimit) =>
      reader.mock.calls.map(([input]) => input.token)
    expect(read(balance)).toEqual([pathUsd, tempoUsdc, ousd])
    expect(read(spendLimit)).toEqual([pathUsd, tempoUsdc, ousd])
  })

  test('keeps a sole refusal as the cause', async () => {
    const balance = holding({ [alt]: 7n })
    const funder = tempoFunder({ tokens: [token(alt)], only: true, balance })
    const error = await rejection(funder.prepare(requirement, context()))
    expect(error).toStrictEqual(noInput(short(alt, 7n)))
    expect((error as Error).cause).toStrictEqual(short(alt, 7n))
  })

  test.each([-1n, 1, undefined, '100'])('rejects a balance of %s', async (held) => {
    const malformed = new FundingError('Tempo auto-swap balance must return a non-negative bigint')
    await expect(
      tempoFunder({ balance: vi.fn(() => held as never) }).prepare(requirement, context()),
    ).rejects.toStrictEqual(malformed)
    const forInput = vi.fn(({ token }: { token: Address }) =>
      token === pathUsd ? 0n : (held as never),
    )
    await expect(
      tempoFunder({ balance: forInput }).prepare(requirement, context()),
    ).rejects.toStrictEqual(malformed)
  })

  test('rejects when the requested token balance cannot be read', async () => {
    const cause = new Error('RPC down')
    const balance = vi.fn(() => Promise.reject(cause))
    await expect(tempoFunder({ balance }).prepare(requirement, context())).rejects.toBe(cause)
  })

  test.each([1, 2])(
    'never returns context after cancellation during balance read %s',
    async (n) => {
      const { controller, context: cancelled, reason } = aborting(new Error('cancelled'))
      let reads = 0
      const balance = vi.fn(() => {
        if (++reads === n) controller.abort(reason)
        // The first read is the requested token: covered when cancelled there, else short.
        return n === 1 ? 100n : reads === 1 ? 0n : maxAmountIn
      })
      await expect(tempoFunder({ balance }).prepare(requirement, cancelled)).rejects.toBe(reason)
    },
  )
})

describe('deferral', () => {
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
      tempoFunder({ tokens: [token(alt)], defer }).prepare(requirement, context()),
    ).resolves.toStrictEqual(swap([alt, tempoUsdc, ousd]))
    expect(defer).toHaveBeenCalledWith(requirement, {})
  })

  test.each([1, 'yes', undefined])('rejects a deferral of %s', async (deferred) => {
    const defer = vi.fn(() => deferred as never)
    await expect(tempoFunder({ defer }).prepare(requirement, context())).rejects.toStrictEqual(
      new FundingError('Tempo auto-swap defer must return a boolean'),
    )
  })

  test.each([true, 'yes'])(
    'reports cancellation over a deferral of %s that arrives after it',
    async (deferred) => {
      const { controller, context: cancelled, reason } = aborting(new Error('cancelled'))
      const defer = vi.fn(() => {
        controller.abort(reason)
        return deferred as never
      })
      await expect(tempoFunder({ defer }).prepare(requirement, cancelled)).rejects.toBe(reason)
    },
  )
})

describe('quote', () => {
  const quoteContext = () => {
    const { operationId: _, ...rest } = context()
    return rest
  }
  const quoteOf = (asset: Address, amount: bigint) => ({
    route: 'tempo',
    maxDebit: [{ network, asset, amount }],
  })

  test.each<{ name: string; autoSwap: TempoAutoSwap; payment: PaymentRequirement }>([
    { name: 'auto-swap off', autoSwap: false, payment: requirement },
    { name: 'an unknown token', autoSwap: true, payment: { ...requirement, asset: alt } },
    { name: 'a deferred payment', autoSwap: { defer: () => true }, payment: requirement },
    {
      name: 'no input',
      autoSwap: { tokens: [token(alt)], only: true, balance: holding({}) },
      payment: requirement,
    },
    {
      name: 'a requested token limit below the payment',
      autoSwap: { spendLimit: limited({ [pathUsd]: 1n }) },
      payment: requirement,
    },
  ])('quotes no route for $name', async ({ autoSwap, payment }) => {
    await expect(tempoFunder(autoSwap).quote?.(payment, quoteContext())).resolves.toStrictEqual([])
  })

  test('quotes no debit when the payer holds the payment', async () => {
    const quotes = await tempoFunder({ balance: holding({ [pathUsd]: 100n }) }).quote?.(
      requirement,
      quoteContext(),
    )
    expect(quotes).toStrictEqual([{ route: 'tempo', maxDebit: [] }])
    expect(Object.isFrozen(quotes?.[0])).toBe(true)
  })

  test('quotes every eligible input with its maximum debit', async () => {
    const balance = holding({ [pathUsd]: 40n, [tempoUsdc]: 61n, [ousd]: 61n })
    const quotes = await tempoFunder({ balance }).quote?.(requirement, quoteContext())
    expect(quotes).toStrictEqual([quoteOf(tempoUsdc, 61n), quoteOf(ousd, 61n)])
    expect(Object.isFrozen(quotes?.[0]?.maxDebit)).toBe(true)
    await expect(tempoFunder().quote?.(requirement, quoteContext())).resolves.toStrictEqual([
      quoteOf(tempoUsdc, 101n),
      quoteOf(ousd, 101n),
    ])
  })

  test('rejects on any other failure', async () => {
    const cause = new Error('RPC down')
    const balance = vi.fn(() => Promise.reject(cause))
    await expect(tempoFunder({ balance }).quote?.(requirement, quoteContext())).rejects.toBe(cause)
  })
})
