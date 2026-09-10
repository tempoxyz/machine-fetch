import { baseUsdcAccount, tempoOusdAccount } from 'machine-fetch/presets'
import { relayPayWith } from 'machine-fetch/relay'
import { type RelayProtocolOptions, relayProtocol } from 'machine-fetch/relay/relay-protocol'
import { type Address, getAddress } from 'viem'

export function createRelayProtocolFundingSource(
  options: Readonly<{
    account: Address
    ousd: Address
    executeQuoteAndWait: RelayProtocolOptions['executeQuoteAndWait']
    readBaseUsdcBalance(): Promise<bigint>
  }>,
) {
  const account = getAddress(options.account)
  return relayPayWith({
    source: tempoOusdAccount({ account, asset: getAddress(options.ousd) }),
    destination: baseUsdcAccount(account),
    routes: [relayProtocol({ executeQuoteAndWait: options.executeQuoteAndWait })],
    readDestinationBalance: options.readBaseUsdcBalance,
  })
}
