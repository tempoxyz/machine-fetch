import type { CrossChainOperation } from '../../src/interfaces/evm.js'
import { baseUsdcAccount, tempoOusdAccount } from './accounts.js'

const address = '0x0000000000000000000000000000000000000001'
export const storedOperation: CrossChainOperation = {
  id: '../operation/with:unsafe-path',
  route: 'route',
  requirementKey: 'requirement',
  request: {
    operationId: '../operation/with:unsafe-path',
    from: { ...tempoOusdAccount(address), asset: address },
    to: baseUsdcAccount(address),
    amountOut: 100n,
    maxSlippageBps: 50,
    deadlineAt: 2_000_000_000_000,
  },
  quote: {
    amountIn: 101n,
    amountOut: 100n,
    minAmountOut: 100n,
    maxAmountIn: 101n,
    expiresAt: 2_000_000_000_000,
    reference: 'quote',
    fees: [],
    data: { nested: [1n, '~machine-fetch:bigint:42', { bigint: '12' }, null] },
  },
}

/** In-memory localStorage and an origin-scoped exclusive lock queue shared by store instances. */
export function browserStorage() {
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value)
    },
    removeItem: (key: string) => {
      values.delete(key)
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() {
      return values.size
    },
  }
  const tails = new Map<string, Promise<unknown>>()
  const locks = {
    request(name: string, callback: () => unknown) {
      const next = (tails.get(name) ?? Promise.resolve()).then(callback)
      tails.set(
        name,
        next.catch(() => undefined),
      )
      return next
    },
  } as Pick<LockManager, 'request'>
  return { values, storage, locks }
}
