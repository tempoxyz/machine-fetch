import { MppxFunder } from 'machine-fetch/mppx'
import { type evm, Mppx } from 'mppx/client'
import { usdc } from 'viem/tokens'
import { type TempoBaseRelaySourceOptions, tempoOusdToBaseUsdc } from './tempo-base-relay.js'

/**
 * Creates an mppx client that pays x402 offers on Base, funding each payment from Tempo OUSD
 * first. mppx enforces `maxPayment`; `payer` must be the evm method's account, which also receives
 * the funded USDC.
 */
export function createCrossChainMppx(
  method: ReturnType<typeof evm>,
  funding: TempoBaseRelaySourceOptions,
  payer: string,
) {
  return Mppx.create({
    methods: [method],
    // Lets the USD limit count USDC offers, Base's included. Viem 2.57 resolves `usdc(chainId)`
    // without the chain ID mppx needs, so pass the token itself.
    tokens: [usdc],
    maxPayment: { value: '0.25', currency: 'USD' },
    funders: [
      MppxFunder.from({
        funders: [tempoOusdToBaseUsdc(funding)],
        payer,
        maxSlippageBps: 50,
        deadlineMs: 20_000,
      }),
    ],
    // mppx pays again whenever a paid retry gets another 402, checking `maxPayment` against each
    // payment alone: fund and sign one payment per request.
    maxPaymentRetries: 1,
    polyfill: false,
  })
}
