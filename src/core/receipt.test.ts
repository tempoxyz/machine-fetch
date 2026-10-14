import { describe, expect, test } from 'vitest'
import { acquiredReceipt, availableReceipt } from './receipt.js'

const input = { network: 'eip155:4217', asset: '0xin', quotedAmount: 101n }
const output = { network: 'eip155:8453', asset: '0xout', amount: 100n }

describe('funding receipts', () => {
  test('reports an available balance', () => {
    const receipt = availableReceipt('eip155:8453', '0xout', 100n)

    expect(receipt).toStrictEqual({
      status: 'available',
      network: 'eip155:8453',
      asset: '0xout',
      amount: 100n,
    })
    expect(Object.isFrozen(receipt)).toBe(true)
  })

  test.each<{
    name: string
    acquisition: Parameters<typeof acquiredReceipt>[0]
    expected: object
  }>([
    {
      name: 'reports only the quote when no actual spend is known',
      acquisition: { route: 'dex', input, output },
      expected: { status: 'acquired', route: 'dex', input, output },
    },
    {
      name: 'omits an explicitly undefined spend and reference',
      acquisition: {
        route: 'dex',
        input: { ...input, amount: undefined },
        output,
        reference: undefined,
      },
      expected: { status: 'acquired', route: 'dex', input, output },
    },
    {
      name: 'reports actual spend beside the quote and keeps the reference',
      acquisition: { route: 'dex', input: { ...input, amount: 99n }, output, reference: 'tx' },
      expected: {
        status: 'acquired',
        route: 'dex',
        input: { ...input, amount: 99n },
        output,
        reference: 'tx',
      },
    },
    {
      name: 'keeps a zero actual spend',
      acquisition: { route: 'dex', input: { ...input, amount: 0n }, output },
      expected: { status: 'acquired', route: 'dex', input: { ...input, amount: 0n }, output },
    },
    {
      name: 'omits an empty reference',
      acquisition: { route: 'dex', input, output, reference: '' },
      expected: { status: 'acquired', route: 'dex', input, output },
    },
  ])('$name', ({ acquisition, expected }) => {
    const receipt = acquiredReceipt(acquisition)

    expect(receipt).toStrictEqual(expected)
    expect(Object.isFrozen(receipt)).toBe(true)
    expect(Object.isFrozen(receipt.input)).toBe(true)
    expect(Object.isFrozen(receipt.output)).toBe(true)
  })

  test('copies only receipt fields and never aliases caller objects', () => {
    const source = { ...input, amount: 99n, fee: 1n }
    const target = { ...output, decimals: 6 }
    const receipt = acquiredReceipt({ route: 'dex', input: source, output: target })

    source.amount = 1n
    target.amount = 1n
    expect(receipt.input).toStrictEqual({ ...input, amount: 99n })
    expect(receipt.output).toStrictEqual(output)
  })
})
