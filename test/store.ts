import type { CrossChainOperation } from '../src/interfaces/operation.js'
import { baseUsdc, tempoOusd } from '../src/presets.js'

const address = '0x0000000000000000000000000000000000000001'
export const storedOperation: CrossChainOperation = {
  id: '../operation/with:unsafe-path',
  route: 'route',
  requirementKey: 'requirement',
  request: {
    id: '../operation/with:unsafe-path',
    from: tempoOusd({ account: address, asset: address }),
    to: baseUsdc(address),
    amountOut: 100n,
    maxSlippageBps: 50,
    deadline: 2_000_000_000,
  },
  quote: {
    amountIn: 101n,
    amountOut: 100n,
    minAmountOut: 100n,
    maxAmountIn: 101n,
    expiresAt: 2_000_000_000,
    reference: 'quote',
    fees: [],
    data: { nested: [1n, '~machine-fetch:bigint:42', { bigint: '12' }, null] },
  },
}
