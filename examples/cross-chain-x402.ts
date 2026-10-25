import type { x402Client } from '@x402/core/client'
import { MachineFetch } from 'machine-fetch'
import { X402Fetch } from 'machine-fetch/x402'
import { type TempoBaseRelaySourceOptions, tempoOusdToBaseUsdc } from './tempo-base-relay.js'

/** Wraps a configured x402 client with explicit Tempo-to-Base funding dependencies. */
export function createCrossChainX402Fetch(
  client: x402Client,
  funding: TempoBaseRelaySourceOptions,
) {
  return MachineFetch.create({
    client: X402Fetch.client(client),
    funders: [tempoOusdToBaseUsdc(funding)],
    maxPayment: { value: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
    deadlineMs: 20_000,
  })
}
