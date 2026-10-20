import { MppxFetch } from 'machine-fetch/mppx'
import type { evm } from 'mppx/client'
import { type TempoBaseRelaySourceOptions, tempoOusdToBaseUsdc } from './tempo-base-relay.js'

/** Creates Mppx's x402 transport; funding.destinationAccount must match the method's payer. */
export function createCrossChainMppxFetch(
  method: ReturnType<typeof evm>,
  funding: TempoBaseRelaySourceOptions,
) {
  return MppxFetch.create({
    methods: [method],
    funders: [tempoOusdToBaseUsdc(funding)],
    policy: {
      maxPayment: { amount: '0.25', currency: 'USD' },
      maxSlippageBps: 50,
      deadlineSeconds: 20,
    },
  })
}
