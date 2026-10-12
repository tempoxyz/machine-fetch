import { crossChainFund } from 'machine-fetch/funders/cross-chain'
import type { CrossChainFundOptions } from 'machine-fetch/interfaces/evm'
import { baseUsdc, tempoOusd } from 'machine-fetch/presets'
import { type RelayProtocolOptions, relayProtocol } from 'machine-fetch/routes/relay-protocol'
import { type Address, getAddress } from 'viem'

/** Creates a Relay Protocol funder with application-owned signing and balance reads. */
export function relayProtocolFunder(
  options: Readonly<{
    account: Address
    route: RelayProtocolOptions
    operationId: CrossChainFundOptions['operationId']
    operations: CrossChainFundOptions['operations']
    readBaseUsdcBalance(): Promise<bigint>
  }>,
) {
  const account = getAddress(options.account)
  return crossChainFund({
    operationId: options.operationId,
    operations: options.operations,
    from: tempoOusd(account),
    to: baseUsdc(account),
    routes: [relayProtocol(options.route)],
    balance: options.readBaseUsdcBalance,
  })
}
