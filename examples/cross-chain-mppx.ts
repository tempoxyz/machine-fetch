import { MachineFetch } from 'machine-fetch'
import { MppxFetch } from 'machine-fetch/mppx'
import { type evm, Mppx } from 'mppx/client'
import { type TempoBaseRelaySourceOptions, tempoOusdToBaseUsdc } from './tempo-base-relay.js'

/** Creates Mppx's x402 transport; funding.destinationAccount must match the method's payer. */
export function createCrossChainMppxFetch(
  method: ReturnType<typeof evm>,
  funding: TempoBaseRelaySourceOptions,
) {
  const mppx = Mppx.create({ methods: [method], polyfill: false })
  return MachineFetch.create({
    client: MppxFetch.client(mppx),
    funders: [tempoOusdToBaseUsdc(funding)],
    maxPayment: { value: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
    deadlineMs: 20_000,
  })
}
