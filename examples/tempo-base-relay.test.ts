import { fundPayment, planPayment } from 'machine-fetch'
import type { BoundedCrossChainQuote, CrossChainRoute } from 'machine-fetch/interfaces/evm'
import { baseUsdcAccount, tempoOusdAccount } from 'machine-fetch/presets'
import type { Address } from 'viem'
import { zeroAddress } from 'viem'
import { describe, expect, test, vi } from 'vitest'
import { fundingState } from '../test/fixtures/cross-chain.js'
import { tempoOusdToBaseUsdc } from './tempo-base-relay.js'

const account = '0x0000000000000000000000000000000000000001' as Address
const ousd = tempoOusdAccount(zeroAddress).asset
const destination = baseUsdcAccount(account)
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
      const quoteExactOutput = vi.fn<CrossChainRoute<BoundedCrossChainQuote>['quote']>(
        (request) => ({
          maxAmountIn: 61n,
          amountOut: request.amountOut,
          minAmountOut: request.amountOut,
          fees: [],
          expiresAt: request.deadline,
          amountIn: 61n,

          reference: 'quote',
        }),
      )
      const submit = vi.fn<CrossChainRoute<BoundedCrossChainQuote>['submit']>(() => {
        current = 100n
        return { status: 'confirmed', reference: 'fill' }
      })
      const readBaseUsdcBalance = vi.fn(async () => current)
      const source = tempoOusdToBaseUsdc({
        ...fundingState(),
        relay: {
          name: 'trusted',
          status: () => ({ status: 'completed' }),
          quote: quoteExactOutput,
          submit,
        },
        sourceAccount: account,
        destinationAccount: account,
        readBaseUsdcBalance,
      })
      const paymentPlan = await planPayment(requirement, {
        funders: [source],
        policy: { maxPayment: { amount: '0.25', currency: 'USD' } },
      })
      expect(paymentPlan.requirement).toMatchObject({ currency: 'USD', decimals: 6 })
      const result = await fundPayment(paymentPlan)
      expect(result?.funding?.status).toBe(balance === 100n ? 'available' : 'acquired')
      expect(readBaseUsdcBalance).toHaveBeenCalledWith(account)
      if (balance === 100n) {
        expect(quoteExactOutput).not.toHaveBeenCalled()
        expect(submit).not.toHaveBeenCalled()
      } else {
        expect(quoteExactOutput).toHaveBeenCalledWith(
          expect.objectContaining({
            amountOut: 60n,
            from: expect.objectContaining({ network: 'eip155:4217', owner: account, asset: ousd }),
            to: destination,
          }),
        )
        expect(submit).toHaveBeenCalledOnce()
      }
    },
  )
})
