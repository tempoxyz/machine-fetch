import { baseUsd, tempoOusd } from 'machine-fetch/presets'
import { relayPayWith } from 'machine-fetch/relay'
import { type RelayProtocolOptions, relayProtocol } from 'machine-fetch/relay/relay-protocol'
import { getAddress } from 'viem'

const accountAddress = process.env.ACCOUNT_ADDRESS
const ousdAddress = process.env.OUSD_ADDRESS
if (!accountAddress || !ousdAddress)
  throw new Error('ACCOUNT_ADDRESS and OUSD_ADDRESS are required')
const account = getAddress(accountAddress)

// The application owns wallet setup, step validation, signing, submission, and confirmation.
declare const executeQuote: RelayProtocolOptions['executeQuote']
declare const readBaseUsdcBalance: () => Promise<bigint>

export const source = relayPayWith({
  source: tempoOusd({ account, asset: getAddress(ousdAddress) }),
  destination: baseUsd(account),
  providers: [relayProtocol({ executeQuote })],
  readDestinationBalance: readBaseUsdcBalance,
  quoteConcurrency: 4,
})
