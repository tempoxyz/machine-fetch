import type { Funder } from 'machine-fetch'
import { type CrossChain, CrossChainFunder } from 'machine-fetch/cross-chain'
import { Evm } from 'machine-fetch/evm'
import { RelayProtocolRoute } from 'machine-fetch/relay'
import { base, tempo } from 'viem/chains'
import { ousd, usdc } from 'viem/tokens'

/** Viem clients and durable storage for Tempo-to-Base funding. */
export type TempoBaseRelaySourceOptions = Readonly<{
  /** Tempo client whose account holds OUSD and signs the Relay deposit. */
  tempoClient: Evm.Client
  /** Base client that confirms delivery and reads the payer's USDC balance. */
  baseClient: Evm.Client
  operations: CrossChain.OperationStore
}>

/**
 * Funds Base USDC from Tempo OUSD through Relay. The route verifies each quote, bounds gas, signs
 * with the Tempo client, and polls Relay; the funder reads the Base balance through the Base client.
 * The same account receives the USDC, so it must also sign the payment.
 */
export function tempoOusdToBaseUsdc(options: TempoBaseRelaySourceOptions): Funder.Funder {
  const owner = options.tempoClient.account?.address
  if (!owner) throw new Error('The Tempo client needs an account')
  return CrossChainFunder.create({
    from: Evm.tokenAccount({ token: ousd, chainId: tempo.id, owner }),
    to: Evm.tokenAccount({ token: usdc, chainId: base.id, owner }),
    routes: [
      RelayProtocolRoute.create({
        clients: { [tempo.id]: options.tempoClient, [base.id]: options.baseClient },
      }),
    ],
    operations: options.operations,
  })
}
