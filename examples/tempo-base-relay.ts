import type { Funder } from 'machine-fetch'
import { type CrossChain, CrossChainFunder } from 'machine-fetch/cross-chain'
import { Presets } from 'machine-fetch/presets'
import type { Address } from 'viem'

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
    from: Presets.tempoOusdAccount(options.sourceAccount),
    to: Presets.baseUsdcAccount(options.destinationAccount),
    routes: [options.relay],
    balance: ({ owner }) => options.readBaseUsdcBalance(owner),
  })
}
