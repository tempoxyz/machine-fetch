import { crossChainFunder } from 'machine-fetch/funders/cross-chain'
import type { CrossChainFunderOptions } from 'machine-fetch/interfaces/evm'
import { baseUsdcAccount, tempoOusdAccount } from 'machine-fetch/presets'
import {
  type RelayProtocolRouteOptions,
  relayProtocolRoute,
} from 'machine-fetch/routes/relay-protocol'
import { type Address, getAddress } from 'viem'

/** Creates a Relay Protocol funder with application-owned signing and balance reads. */
export function relayProtocolFunder(
  options: Readonly<{
    account: Address
    route: RelayProtocolRouteOptions
    operations: CrossChainFunderOptions['operations']
    readBaseUsdcBalance(): Promise<bigint>
  }>,
) {
  const account = getAddress(options.account)
  return crossChainFunder({
    operations: options.operations,
    from: tempoOusdAccount(account),
    to: baseUsdcAccount(account),
    routes: [relayProtocolRoute(options.route)],
    balance: options.readBaseUsdcBalance,
  })
}
