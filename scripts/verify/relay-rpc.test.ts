import { expect, test } from 'vitest'
import { quoteRejection, readSettledBalance } from './relay-rpc.js'

test('does not read a balance before the settlement block is visible', async () => {
  const heads = [9n, 10n]
  const reads: bigint[] = []
  const balance = await readSettledBalance({
    minimumBlock: 10n,
    head: async () => heads.shift() ?? 10n,
    read: async (block) => {
      reads.push(block)
      return 100n
    },
    pause: async () => {},
  })
  expect(balance).toBe(100n)
  expect(reads).toEqual([10n])
})
test('uses fresh head after settlement, not an old funded balance', async () => {
  expect(
    await readSettledBalance({
      minimumBlock: 10n,
      head: async () => 20n,
      read: async (block) => {
        expect(block).toBe(20n)
        return 0n
      },
      pause: async () => {},
    }),
  ).toBe(0n)
})
test('retries unavailable block reads with a hard attempt limit', async () => {
  let attempts = 0
  await expect(
    readSettledBalance({
      minimumBlock: 10n,
      head: async () => 10n,
      read: async () => {
        attempts++
        throw Error('RPC unavailable')
      },
      pause: async () => {},
    }),
  ).rejects.toThrow('RPC unavailable')
  expect(attempts).toBe(4)
})
test.each([
  [400, { message: 'strict is not supported for this origin chain' }, 'STRICT_ORIGIN_UNSUPPORTED'],
  [400, { errorCode: 'GAS_IMPACT_TOO_HIGH' }, 'GAS_IMPACT_TOO_HIGH'],
  [500, { message: 'strict is not supported for this origin chain' }, undefined],
  [400, { message: 'unrelated failure' }, undefined],
  [400, null, undefined],
])('classifies only explicit provider rejections', (status, body, expected) => {
  expect(quoteRejection(status as number, body)).toBe(expected)
})
