import { crossChainFunder } from 'machine-fetch/funders/cross-chain'
import type { Funder } from 'machine-fetch/interfaces'
import type { CrossChainFunderOptions, CrossChainRoute } from 'machine-fetch/interfaces/evm'
import { baseUsdcAccount, tempoOusdAccount } from 'machine-fetch/presets'
import type { Address } from 'viem'

/** Explicit provider and account configuration for Tempo-to-Base funding. */
export type TempoBaseRelaySourceOptions = Readonly<{
  operations: CrossChainFunderOptions['operations']
  /** Application-trusted provider that quotes, submits, and confirms destination success. */
  relay: CrossChainRoute
  /** Tempo account supplying OUSD. */
  sourceAccount: Address
  /** Base account receiving USDC for payment. */
  destinationAccount: Address
  /** Independent Base USDC balance read in atomic units. */
  readBaseUsdcBalance(account: Address): Promise<bigint>
}>

/** Funds Base USDC from Tempo OUSD using the shared relay policy and reconciliation flow. */
export function tempoOusdToBaseUsdc(options: TempoBaseRelaySourceOptions): Funder {
  return crossChainFunder({
    operations: options.operations,
    from: tempoOusdAccount(options.sourceAccount),
    to: baseUsdcAccount(options.destinationAccount),
    routes: [options.relay],
    balance: ({ owner }) => options.readBaseUsdcBalance(owner),
  })
}
