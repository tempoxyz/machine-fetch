import { CrossChainFunder } from 'machine-fetch/cross-chain'
import { Presets } from 'machine-fetch/presets'
import { RelayProtocolRoute } from 'machine-fetch/relay'
import { type Address, getAddress } from 'viem'

/** Creates a Relay Protocol funder with application-owned signing and balance reads. */
export function relayProtocolFunder(
  options: Readonly<{
    account: Address
    route: RelayProtocolRoute.create.Options
    operations: CrossChainFunder.create.Options['operations']
    readBaseUsdcBalance(): Promise<bigint>
  }>,
) {
  const account = getAddress(options.account)
  return CrossChainFunder.create({
    operations: options.operations,
    from: Presets.tempoOusdAccount(account),
    to: Presets.baseUsdcAccount(account),
    routes: [RelayProtocolRoute.create(options.route)],
    balance: options.readBaseUsdcBalance,
  })
}
