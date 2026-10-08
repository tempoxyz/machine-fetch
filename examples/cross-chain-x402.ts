import type { x402Client } from '@x402/core/client'
import { x402Fetch } from 'machine-fetch/adapters/x402'
import { type TempoBaseRelaySourceOptions, tempoOusdToBaseUsdc } from './tempo-base-relay.js'

/** Wraps a configured x402 client with explicit Tempo-to-Base funding dependencies. */
export function createCrossChainX402Fetch(
  client: x402Client,
  funding: TempoBaseRelaySourceOptions,
) {
  return x402Fetch(client, {
    funders: [tempoOusdToBaseUsdc(funding)],
    policy: {
      maxPayment: { amount: '0.25', currency: 'USD' },
      maxSlippageBps: 50,
      deadlineSeconds: 20,
    },
  })
}
