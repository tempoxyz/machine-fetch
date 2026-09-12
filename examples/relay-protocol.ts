import { baseUsdc, tempoOusd } from 'machine-fetch/presets'
import { relayFund } from 'machine-fetch/relay'
import { type RelayProtocolOptions, relayProtocol } from 'machine-fetch/relay/protocol'
import { type Address, getAddress } from 'viem'

/** Creates a Relay Protocol funder with application-owned signing and balance reads. */
export function relayProtocolFunder(
  options: Readonly<{
    account: Address
    ousd: Address
    execute: RelayProtocolOptions['execute']
    readBaseUsdcBalance(): Promise<bigint>
  }>,
) {
  const account = getAddress(options.account)
  return relayFund({
    from: tempoOusd({ account, asset: getAddress(options.ousd) }),
    to: baseUsdc(account),
    routes: [relayProtocol({ execute: options.execute })],
    balance: options.readBaseUsdcBalance,
  })
}
