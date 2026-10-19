import { type Address, getAddress } from 'viem'
import { describe, expect, expectTypeOf, test } from 'vitest'
import { FundingError } from '../core/errors.js'
import type { FundContext, Funder } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import { type TempoDexContext, type TempoToken, tempoDexFunder } from './tempo.js'

const signal = new AbortController().signal
const operationId = 'attempt-1'

const ousd = '0x0000000000000000000000000000000000000001' as Address
const pathUsd = '0x20c0000000000000000000000000000000000000' as Address
const eurc = '0x0000000000000000000000000000000000000003' as Address
const tempoUsdc = '0x20C000000000000000000000b9537d11c60E8b50' as Address
const requirement: PaymentRequirement = {
  protocol: 'mpp',
  method: 'tempo',
  intent: 'charge',
  network: 'eip155:4217',
  asset: pathUsd,
  amount: 100n,
}

describe('tempoDexFunder', () => {
  test('returns exactly the Mppx auto-swap context type and does not claim spend enforcement', () => {
    const funder = tempoDexFunder()
    expectTypeOf(funder).toEqualTypeOf<Funder<TempoDexContext>>()
    expectTypeOf<TempoDexContext['autoSwap']>().toEqualTypeOf<
      false | Readonly<{ tokenIn: readonly Address[]; slippage: number }>
    >()
    expect(funder).not.toHaveProperty('enforcesFundingSpend')
    expect(Object.isFrozen(funder)).toBe(true)
  })

  test('checks cancellation before building auto-swap context', () => {
    const reason = new Error('cancelled')
    expect(() =>
      tempoDexFunder().prepare(requirement, {
        operationId,
        policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30 },
        signal: AbortSignal.abort(reason),
      }),
    ).toThrow(reason)
  })

  test('disables auto-swap for a requested token outside its outputs', () => {
    const context: FundContext = {
      operationId,
      signal,
      policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30 },
    }
    expect(tempoDexFunder().prepare({ ...requirement, asset: ousd }, context)).toEqual({
      context: { autoSwap: false },
    })
  })

  test('resolves canonical Tempo USD metadata', async () => {
    const source = tempoDexFunder({ preferredInputs: [ousd] })
    expect(source.name).toBe('tempo-dex')
    expect(source.resolve?.(requirement)).toMatchObject({
      asset: getAddress(pathUsd),
      currency: 'USD',
      decimals: 6,
    })
  })

  test('wires machine-fetch slippage into Mppx auto-swap context', async () => {
    const source = tempoDexFunder({ preferredInputs: [ousd] })
    const context: FundContext = {
      operationId,
      signal,
      policy: { sameCurrencyOnly: true, maxSlippageBps: 50, deadlineSeconds: 30 },
    }
    expect(source.prepare(requirement, context)).toEqual({
      context: { autoSwap: { tokenIn: [ousd], slippage: 0.5 } },
    })
  })

  test('defaults to canonical Tempo stablecoins, swapping from the one not requested', () => {
    const source = tempoDexFunder()
    const context: FundContext = {
      operationId,
      signal,
      policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30 },
    }
    expect(source.prepare(requirement, context)).toEqual({
      context: {
        autoSwap: { tokenIn: ['0x20C000000000000000000000b9537d11c60E8b50'], slippage: 1 },
      },
    })
    expect(
      source.prepare(
        { ...requirement, asset: '0x20C000000000000000000000b9537d11c60E8b50' },
        context,
      ),
    ).toEqual({ context: { autoSwap: { tokenIn: [getAddress(pathUsd)], slippage: 1 } } })
  })

  test.each([
    [{ ...requirement, protocol: 'x402' }, 'protocol'],
    [{ ...requirement, method: 'stripe' }, 'method'],
    [{ ...requirement, network: 'eip155:42431' }, 'network'],
    [{ ...requirement, asset: ousd }, 'token'],
    [{ ...requirement, asset: 'USD' }, 'non-address asset'],
  ])('declines unsupported %s requirements', async (unsupported) => {
    const source = tempoDexFunder({ preferredInputs: [ousd] })
    expect(source.resolve?.(unsupported)).toBeUndefined()
  })
  test.each([
    { name: 'filters inputs to the requested currency', sameCurrencyOnly: true, tokenIn: [ousd] },
    {
      name: 'offers every input across currencies',
      sameCurrencyOnly: false,
      tokenIn: [ousd, eurc],
    },
  ])('$name', ({ sameCurrencyOnly, tokenIn }) => {
    const funder = tempoDexFunder({ preferredInputs: [ousd, { address: eurc, currency: 'eur' }] })
    const context: FundContext = {
      operationId,
      signal,
      policy: { sameCurrencyOnly, maxSlippageBps: 100, deadlineSeconds: 30 },
    }
    expect(funder.prepare(requirement, context)).toEqual({
      context: { autoSwap: { tokenIn, slippage: 1 } },
    })
  })

  test('never offers the requested token as its own swap input', () => {
    const context: FundContext = {
      operationId,
      signal,
      policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30 },
    }
    expect(tempoDexFunder({ preferredInputs: [pathUsd] }).prepare(requirement, context)).toEqual({
      context: { autoSwap: false },
    })
    expect(
      tempoDexFunder({ preferredInputs: [pathUsd, ousd] }).prepare(requirement, context),
    ).toEqual({
      context: { autoSwap: { tokenIn: [ousd], slippage: 1 } },
    })
  })

  test('reports the configured currency of non-USD outputs', () => {
    const funder = tempoDexFunder({
      preferredInputs: [ousd],
      outputs: [{ address: eurc, currency: 'EUR' }],
    })
    const resolved = funder.resolve?.({ ...requirement, asset: eurc })
    expect(resolved).toMatchObject({ currency: 'EUR', decimals: 6 })
    const context: FundContext = {
      operationId,
      signal,
      policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30 },
    }
    expect(funder.prepare({ ...requirement, asset: eurc }, context)).toEqual({
      context: { autoSwap: false },
    })
  })

  test.each([
    { sameCurrencyOnly: true, expected: { autoSwap: false } },
    {
      sameCurrencyOnly: false,
      expected: { autoSwap: { tokenIn: [ousd, eurc], slippage: 1 } },
    },
  ])(
    'disables swaps into a non-USD token when Mppx would add USD inputs (sameCurrencyOnly $sameCurrencyOnly)',
    ({ sameCurrencyOnly, expected }) => {
      const eurOutput = '0x0000000000000000000000000000000000000004' as Address
      const funder = tempoDexFunder({
        preferredInputs: [ousd, { address: eurc, currency: 'EUR' }],
        outputs: [{ address: eurOutput, currency: 'EUR' }],
      })
      const context: FundContext = {
        operationId,
        signal,
        policy: { sameCurrencyOnly, maxSlippageBps: 100, deadlineSeconds: 30 },
      }
      expect(funder.prepare({ ...requirement, asset: eurOutput }, context)).toEqual({
        context: expected,
      })
    },
  )

  test.each([31337, 42431])('resolves only the explicitly selected chain %i', (chainId) => {
    const funder = tempoDexFunder({ chainId, preferredInputs: [ousd], outputs: [pathUsd] })
    expect(funder.resolve?.({ ...requirement, network: `eip155:${chainId}` })).toMatchObject({
      currency: 'USD',
      decimals: 6,
    })
    expect(funder.resolve?.(requirement)).toBeUndefined()
  })

  test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid chain ID %s',
    (chainId) => {
      expect(() => tempoDexFunder({ chainId })).toThrow(
        new FundingError('Tempo chain ID must be a positive safe integer', {
          code: 'INVALID_CONFIGURATION',
        }),
      )
    },
  )

  const addressMessage = 'Tempo token address must be an EVM address'
  const currencyMessage = 'Tempo token currency must be a non-empty string'

  test.each([
    { name: 'a short address', token: '0x01', message: addressMessage },
    { name: 'an uppercase prefix', token: `0X${ousd.slice(2)}`, message: addressMessage },
    { name: 'a token without an address', token: { currency: 'USD' }, message: addressMessage },
    { name: 'an empty currency', token: { address: eurc, currency: '' }, message: currencyMessage },
    { name: 'a blank currency', token: { address: eurc, currency: ' ' }, message: currencyMessage },
    { name: 'a missing currency', token: { address: eurc }, message: currencyMessage },
  ])('rejects $name in preferred inputs and outputs', ({ token, message }) => {
    const invalid = [token as Address | TempoToken]
    const error = new FundingError(message, { code: 'INVALID_CONFIGURATION' })
    expect(() => tempoDexFunder({ preferredInputs: invalid })).toThrow(error)
    expect(() => tempoDexFunder({ outputs: invalid })).toThrow(error)
  })

  test.each([
    { name: 'lowercase', asset: getAddress(tempoUsdc).toLowerCase(), resolved: true },
    { name: 'uppercase hex', asset: `0x${tempoUsdc.slice(2).toUpperCase()}`, resolved: true },
    { name: 'an uppercase prefix', asset: `0X${tempoUsdc.slice(2)}`, resolved: false },
  ])('matches a requested asset with $name as an EVM address', ({ asset, resolved }) => {
    const source = tempoDexFunder()
    expect(source.resolve?.({ ...requirement, asset })).toStrictEqual(
      resolved
        ? { ...requirement, asset: getAddress(tempoUsdc), currency: 'USD', decimals: 6 }
        : undefined,
    )
  })

  test('rejects a zero-padded chain ID in the requested network', () => {
    expect(tempoDexFunder().resolve?.({ ...requirement, network: 'eip155:04217' })).toBeUndefined()
  })
})
