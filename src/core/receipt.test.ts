import { describe, expect, test } from 'vitest'
import { acquiredReceipt, availableReceipt } from './receipt.js'

const acquisition = {
  network: 'eip155:8453',
  assetIn: '0xin',
  assetOut: '0xout',
  amountOut: 100n,
  quotedAmountIn: 101n,
}

describe('funding receipts', () => {
  test('reports an available balance', () => {
    const receipt = availableReceipt('eip155:8453', '0xout', 100n)
    expect(receipt).toEqual({
      status: 'available',
      network: 'eip155:8453',
      assetOut: '0xout',
      amountOut: 100n,
    })
    expect(Object.isFrozen(receipt)).toBe(true)
  })

  test.each([
    {
      name: 'bounded route uses the quote when no actual spend is reported',
      input: { route: { name: 'bounded' } },
      expected: { route: 'bounded', amountIn: 101n },
    },
    {
      name: 'bounded route prefers actual spend and keeps the reference',
      input: { route: { name: 'bounded' }, amountIn: 99n, reference: 'tx' },
      expected: { route: 'bounded', amountIn: 99n, reference: 'tx' },
    },
    {
      name: 'provider-managed route keeps the quote as the estimate',
      input: {
        route: { name: 'managed', executionMode: 'provider-managed' as const },
        amountIn: 103n,
      },
      expected: { route: 'managed', amountIn: 103n, estimatedAmountIn: 101n },
    },
  ])('$name', ({ input, expected }) => {
    const receipt = acquiredReceipt({ ...acquisition, ...input })
    expect(receipt).toEqual({
      status: 'acquired',
      network: 'eip155:8453',
      assetIn: '0xin',
      assetOut: '0xout',
      amountOut: 100n,
      ...expected,
    })
    expect(Object.isFrozen(receipt)).toBe(true)
  })
})
