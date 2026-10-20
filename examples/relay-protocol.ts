import { CrossChainFunder } from 'machine-fetch/cross-chain'
import { Evm } from 'machine-fetch/evm'
import { RelayProtocolRoute } from 'machine-fetch/relay'
import { type Address, getAddress } from 'viem'
import { base, tempo } from 'viem/chains'
import { ousd, usdc } from 'viem/tokens'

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
    from: Evm.tokenAccount({ token: ousd, chainId: tempo.id, owner: account }),
    to: Evm.tokenAccount({ token: usdc, chainId: base.id, owner: account }),
    routes: [RelayProtocolRoute.create(options.route)],
    balance: options.readBaseUsdcBalance,
  })
}
