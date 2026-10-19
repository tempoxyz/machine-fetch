import { mppxExtension } from 'machine-fetch/adapters/mppx'
import { type TempoBaseRelaySourceOptions, tempoOusdToBaseUsdc } from './tempo-base-relay.js'

/** Build a CLI config with application dependencies; export its result from mppx.config.ts. */
export function createCrossChainConfig(funding: TempoBaseRelaySourceOptions) {
  return {
    extensions: [
      mppxExtension({
        funders: [tempoOusdToBaseUsdc(funding)],
        policy: {
          maxPayment: { amount: '0.25', currency: 'USD' },
          maxSlippageBps: 50,
          deadlineSeconds: 20,
        },
      }),
    ],
  }
}
