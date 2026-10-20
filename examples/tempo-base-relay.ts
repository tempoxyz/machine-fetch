import type { Funder } from 'machine-fetch'
import { type CrossChain, CrossChainFunder } from 'machine-fetch/cross-chain'
import { Evm } from 'machine-fetch/evm'
import type { Address } from 'viem'
import { base, tempo } from 'viem/chains'
import { ousd, usdc } from 'viem/tokens'

/** Explicit provider and account configuration for Tempo-to-Base funding. */
export type TempoBaseRelaySourceOptions = Readonly<{
  operations: CrossChainFunder.create.Options['operations']
  /** Application-trusted provider that quotes, submits, and confirms destination success. */
  relay: CrossChain.Route
  /** Tempo account supplying OUSD. */
  sourceAccount: Address
  /** Base account receiving USDC for payment. */
  destinationAccount: Address
  /** Independent Base USDC balance read in atomic units. */
  readBaseUsdcBalance(account: Address): Promise<bigint>
}>

/** Funds Base USDC from Tempo OUSD using the shared relay policy and reconciliation flow. */
export function tempoOusdToBaseUsdc(options: TempoBaseRelaySourceOptions): Funder.Funder {
  return CrossChainFunder.create({
    operations: options.operations,
    from: Evm.tokenAccount({ token: ousd, chainId: tempo.id, owner: options.sourceAccount }),
    to: Evm.tokenAccount({ token: usdc, chainId: base.id, owner: options.destinationAccount }),
    routes: [options.relay],
    balance: ({ owner }) => options.readBaseUsdcBalance(owner),
  })
}
