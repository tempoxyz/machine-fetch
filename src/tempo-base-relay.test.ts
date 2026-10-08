import type { Address } from 'viem'
import { describe, expect, test, vi } from 'vitest'
import { tempoOusdToBaseUsdc } from '../examples/tempo-base-relay.js'
import { plan, runPlan } from './index.js'
import type { RelayRoute } from './interfaces/index.js'
import { baseUsdc } from './presets.js'

const account = '0x0000000000000000000000000000000000000001' as Address
const ousd = '0x0000000000000000000000000000000000000002' as Address
const destination = baseUsdc(account)
const requirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: destination.network,
  asset: destination.asset,
  amount: 100n,
}

describe('Tempo-to-Base example composition', () => {
  test.each([100n, 40n])(
    'uses shared relay funding with a starting balance of %s',
    async (balance) => {
      let current = balance
      const quoteExactOutput = vi.fn<RelayRoute['quote']>(() => ({
        amountIn: 61n,

        reference: 'quote',
      }))
      const execute = vi.fn<RelayRoute['execute']>(() => {
        current = 100n
        return { status: 'confirmed', reference: 'fill' }
      })
      const readBaseUsdcBalance = vi.fn(async () => current)
      const source = tempoOusdToBaseUsdc({
        relay: { name: 'trusted', quote: quoteExactOutput, execute },
        ousd,
        sourceAccount: account,
        destinationAccount: account,
        readBaseUsdcBalance,
      })
      const paymentPlan = await plan(requirement, {
        funders: [source],
        policy: { maxPayment: { amount: '0.25', currency: 'USD' } },
      })
      expect(paymentPlan.requirement).toMatchObject({ currency: 'USD', decimals: 6 })
      const result = await runPlan(paymentPlan)
      expect(result?.funding?.status).toBe(balance === 100n ? 'available' : 'acquired')
      expect(readBaseUsdcBalance).toHaveBeenCalledWith(account)
      if (balance === 100n) {
        expect(quoteExactOutput).not.toHaveBeenCalled()
        expect(execute).not.toHaveBeenCalled()
      } else {
        expect(quoteExactOutput).toHaveBeenCalledWith(
          expect.objectContaining({
            amountOut: 60n,
            from: expect.objectContaining({ network: 'eip155:4217', account, asset: ousd }),
            to: destination,
          }),
        )
        expect(execute).toHaveBeenCalledOnce()
      }
    },
  )
})
