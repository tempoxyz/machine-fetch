import { type Address, getAddress } from 'viem'
import { defineToken, type Token } from 'viem/tokens'
import { describe, expect, expectTypeOf, test } from 'vitest'
import { InvalidConfigurationError, LimitExceededError } from '../core/errors.js'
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

describe('tempoFunder', () => {
  test('returns the Mppx auto-swap context type and enforces spend ceilings by not swapping', () => {
    const funder = tempoFunder()
    expectTypeOf(funder).toEqualTypeOf<Funder<TempoContext>>()
    expectTypeOf<TempoContext['autoSwap']>().toEqualTypeOf<
      false | Readonly<{ tokenIn: readonly Address[]; slippage: number }>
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
      expect(funder.resolve?.(payment)).toStrictEqual({
        ...payment,
        asset: getAddress(asset),
        currency: 'USD',
        decimals: 6,
      })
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
    expect(funder.resolve?.({ ...requirement, asset: eurc })).toStrictEqual({
      ...requirement,
      asset: eurc,
      currency: 'EUR',
      decimals: 2,
    })
  })

  test('applies a configured token on every chain in its addresses, and only there', () => {
    const funder = tempoFunder({
      tokens: [
        defineToken({ addresses: { 31337: ousd, 42431: eurc }, currency: 'USD', decimals: 6 }),
      ],
    })
    expect(
      funder.resolve?.({ ...requirement, network: 'eip155:31337', asset: ousd }),
    ).toMatchObject({ currency: 'USD' })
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
    expect(funder.resolve?.(requirement)).toMatchObject({ currency: 'EUR' })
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

  const machineToken = getAddress('0x20c000000000000000000000f37de3740adec032')
  const machineTokenPayment = (methodDetails: unknown): PaymentRequirement => ({
    ...requirement,
    metadata: { request: { methodDetails } },
  })
  const machineTokenCeiling = (amount: bigint, network = 'eip155:4217') => [
    ...usdcCeiling,
    { network, asset: machineToken.toLowerCase(), amount },
  ]

  test.each([
    { name: 'no metadata', payment: requirement, limits: usdcCeiling },
    {
      name: 'a non-object request',
      payment: { ...requirement, metadata: { request: 'x' } },
      limits: usdcCeiling,
    },
    {
      name: 'no method details',
      payment: { ...requirement, metadata: { request: {} } },
      limits: usdcCeiling,
    },
    { name: 'non-object method details', payment: machineTokenPayment('x'), limits: usdcCeiling },
    {
      name: 'the machine token off',
      payment: machineTokenPayment({ machineTokenEnabled: false }),
      limits: usdcCeiling,
    },
    {
      name: 'a non-boolean flag',
      payment: machineTokenPayment({ machineTokenEnabled: 'true' }),
      limits: usdcCeiling,
    },
    {
      name: 'a ceiling equal to the amount',
      payment: machineTokenPayment({ machineTokenEnabled: true }),
      limits: machineTokenCeiling(100n),
    },
  ])('pays from balance under maxFundingSpend with $name', ({ payment, limits }) => {
    expect(tempoFunder(false).prepare(payment, context({ maxFundingSpend: limits }))).toBe(
      autoSwapDisabled,
    )
  })

  test.each([
    { name: 'no machine-token ceiling', limits: usdcCeiling },
    { name: 'a ceiling below the amount', limits: machineTokenCeiling(99n) },
    { name: 'a ceiling on another network', limits: machineTokenCeiling(100n, 'eip155:42431') },
  ])('rejects a machine-token payment with $name', ({ limits }) => {
    expect(() =>
      tempoFunder(false).prepare(
        machineTokenPayment({ machineTokenEnabled: true }),
        context({ maxFundingSpend: limits }),
      ),
    ).toThrow(new LimitExceededError('Machine-token funding exceeds maxFundingSpend'))
  })

  test('accepts a payment in the machine token itself under maxFundingSpend', () => {
    expect(
      tempoFunder(false).prepare(
        { ...machineTokenPayment({ machineTokenEnabled: true }), asset: machineToken },
        context({ maxFundingSpend: usdcCeiling }),
      ),
    ).toBe(autoSwapDisabled)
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
    expect(funder.resolve?.(requirement)).toMatchObject({ currency: 'USD', decimals: 6 })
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
    { name: 'lowercase', asset: tempoUsdc.toLowerCase(), resolved: true },
    { name: 'uppercase hex', asset: `0x${tempoUsdc.slice(2).toUpperCase()}`, resolved: true },
    { name: 'an uppercase prefix', asset: `0X${tempoUsdc.slice(2)}`, resolved: false },
  ])('matches a requested asset with $name as an EVM address', ({ asset, resolved }) => {
    expect(tempoFunder().resolve?.({ ...requirement, asset })).toStrictEqual(
      resolved ? { ...requirement, asset: tempoUsdc, currency: 'USD', decimals: 6 } : undefined,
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
    ).toMatchObject({ currency: 'USD', decimals: 6 })
  })
})
