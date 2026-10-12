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
      name: 'reports only the quote when no actual spend is known',
      input: { route: 'dex' },
      expected: { route: 'dex' },
    },
    {
      name: 'reports actual spend beside the quote and keeps the reference',
      input: { route: 'dex', amountIn: 99n, reference: 'tx' },
      expected: { route: 'dex', amountIn: 99n, reference: 'tx' },
    },
  ])('$name', ({ input, expected }) => {
    const receipt = acquiredReceipt({ ...acquisition, ...input })
    expect(receipt).toEqual({
      status: 'acquired',
      network: 'eip155:8453',
      assetIn: '0xin',
      assetOut: '0xout',
      amountOut: 100n,
      quotedAmountIn: 101n,
      ...expected,
    })
    expect(Object.isFrozen(receipt)).toBe(true)
  })
})
