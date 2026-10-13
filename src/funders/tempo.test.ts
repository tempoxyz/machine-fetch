import { type Address, getAddress } from 'viem'
import { describe, expect, test } from 'vitest'
import type { FundContext } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import { tempoDex } from './tempo.js'

const signal = new AbortController().signal

const ousd = '0x0000000000000000000000000000000000000001' as Address
const pathUsd = '0x20c0000000000000000000000000000000000000' as Address
const eurc = '0x0000000000000000000000000000000000000003' as Address
const requirement: PaymentRequirement = {
  protocol: 'mpp',
  method: 'tempo',
  intent: 'charge',
  network: 'eip155:4217',
  asset: pathUsd,
  amount: 100n,
}

describe('tempoDex', () => {
  test('rejects an unsupported funding ceiling before returning auto-swap context', () => {
    expect(() =>
      tempoDex().prepare(requirement, {
        policy: {
          sameCurrencyOnly: true,
          maxSlippageBps: 100,
          deadlineSeconds: 30,
          maxFundingSpend: [],
        },
        signal: new AbortController().signal,
      }),
    ).toThrow('does not support maxFundingSpend')
  })

  test('checks cancellation before building auto-swap context', () => {
    const reason = new Error('cancelled')
    expect(() =>
      tempoDex().prepare(requirement, {
        policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30 },
        signal: AbortSignal.abort(reason),
      }),
    ).toThrow(reason)
  })

  test('disables auto-swap for a requested token outside its outputs', () => {
    const context: FundContext = {
      signal,
      policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30 },
    }
    expect(tempoDex().prepare({ ...requirement, asset: ousd }, context)).toEqual({
      context: { autoSwap: false },
    })
  })

  test('resolves canonical Tempo USD metadata', async () => {
    const source = tempoDex({ inputs: [ousd] })
    expect(source.name).toBe('tempo-dex')
    expect(source.resolve?.(requirement)).toMatchObject({
      asset: getAddress(pathUsd),
      currency: 'USD',
      decimals: 6,
    })
  })

  test('wires machine-fetch slippage into Mppx auto-swap context', async () => {
    const source = tempoDex({ inputs: [ousd] })
    const context: FundContext = {
      signal,
      policy: { sameCurrencyOnly: true, maxSlippageBps: 50, deadlineSeconds: 30 },
    }
    expect(source.prepare(requirement, context)).toEqual({
      context: { autoSwap: { tokenIn: [ousd], slippage: 0.5 } },
    })
  })

  test('defaults to canonical Tempo stablecoins, swapping from the one not requested', () => {
    const source = tempoDex()
    const context: FundContext = {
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
    const source = tempoDex({ inputs: [ousd] })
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
    const funder = tempoDex({ inputs: [ousd, { address: eurc, currency: 'eur' }] })
    const context: FundContext = {
      signal,
      policy: { sameCurrencyOnly, maxSlippageBps: 100, deadlineSeconds: 30 },
    }
    expect(funder.prepare(requirement, context)).toEqual({
      context: { autoSwap: { tokenIn, slippage: 1 } },
    })
  })

  test('never offers the requested token as its own swap input', () => {
    const context: FundContext = {
      signal,
      policy: { sameCurrencyOnly: true, maxSlippageBps: 100, deadlineSeconds: 30 },
    }
    expect(tempoDex({ inputs: [pathUsd] }).prepare(requirement, context)).toEqual({
      context: { autoSwap: false },
    })
    expect(tempoDex({ inputs: [pathUsd, ousd] }).prepare(requirement, context)).toEqual({
      context: { autoSwap: { tokenIn: [ousd], slippage: 1 } },
    })
  })

  test('reports the configured currency of non-USD outputs', () => {
    const funder = tempoDex({ inputs: [ousd], outputs: [{ address: eurc, currency: 'EUR' }] })
    const resolved = funder.resolve?.({ ...requirement, asset: eurc })
    expect(resolved).toMatchObject({ currency: 'EUR', decimals: 6 })
    const context: FundContext = {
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
      const funder = tempoDex({
        inputs: [ousd, { address: eurc, currency: 'EUR' }],
        outputs: [{ address: eurOutput, currency: 'EUR' }],
      })
      const context: FundContext = {
        signal,
        policy: { sameCurrencyOnly, maxSlippageBps: 100, deadlineSeconds: 30 },
      }
      expect(funder.prepare({ ...requirement, asset: eurOutput }, context)).toEqual({
        context: expected,
      })
    },
  )

  test.each([31337, 42431])('resolves only the explicitly selected chain %i', (chainId) => {
    const funder = tempoDex({ chainId, inputs: [ousd], outputs: [pathUsd] })
    expect(funder.resolve?.({ ...requirement, network: `eip155:${chainId}` })).toMatchObject({
      currency: 'USD',
      decimals: 6,
    })
    expect(funder.resolve?.(requirement)).toBeUndefined()
  })

  test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid chain ID %s',
    (chainId) => {
      expect(() => tempoDex({ chainId })).toThrow('positive safe integer')
    },
  )
})
