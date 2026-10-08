import { crossChainFund } from 'machine-fetch/funders/cross-chain'
import type { Funder } from 'machine-fetch/interfaces'
import type { CrossChainFundOptions, CrossChainRoute } from 'machine-fetch/interfaces/evm'
import { baseUsdc, tempoOusd } from 'machine-fetch/presets'
import type { Address } from 'viem'

/** Explicit provider and account configuration for Tempo-to-Base funding. */
export type TempoBaseRelaySourceOptions = Readonly<{
  /** Persisted identity for one payment attempt. */
  id: CrossChainFundOptions['id']
  operations: CrossChainFundOptions['operations']
  /** Application-trusted provider that quotes, submits, and confirms destination success. */
  relay: CrossChainRoute
  /** Deployed Tempo OUSD token address. */
  ousd: Address
  /** Tempo account supplying OUSD. */
  sourceAccount: Address
  /** Base account receiving USDC for payment. */
  destinationAccount: Address
  /** Independent Base USDC balance read in atomic units. */
  readBaseUsdcBalance(account: Address): Promise<bigint>
}>

/** Funds Base USDC from Tempo OUSD using the shared relay policy and reconciliation flow. */
export function tempoOusdToBaseUsdc(options: TempoBaseRelaySourceOptions): Funder {
  return crossChainFund({
    id: options.id,
    operations: options.operations,
    from: tempoOusd({ account: options.sourceAccount, asset: options.ousd }),
    to: baseUsdc(options.destinationAccount),
    routes: [options.relay],
    balance: ({ account }) => options.readBaseUsdcBalance(account),
  })
}
