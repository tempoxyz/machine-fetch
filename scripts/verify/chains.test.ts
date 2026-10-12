import { expect, test } from 'vitest'
import { chainIds, chains, isChainId } from './chains.js'

test.each([
  [4217, true],
  [8453, true],
  [1, true],
  [0, false],
  [10, false],
  [84532, false],
])('isChainId(%i) is %s', (id, expected) => {
  expect(isChainId(id)).toBe(expected)
})

test.each(chainIds)('registry entry %i matches its viem chain and uses lowercase OUSD', (id) => {
  const entry = chains[id]
  expect(entry.chain.id).toBe(id)
  expect(entry.ousd).toBe(entry.ousd.toLowerCase())
})

test('lists every registered chain and pays Tempo fees in OUSD', () => {
  expect([...chainIds].sort((a, b) => a - b)).toEqual([1, 4217, 8453])
  expect(chains[4217].chain.feeToken).toBe(chains[4217].ousd)
  expect(chains[8453].usdc).toBe(chains[8453].usdc.toLowerCase())
})
