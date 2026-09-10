import * as Mppx from 'machine-fetch/mppx'
import { createPublicClient, erc20Abi, getAddress, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'
import { type TempoBaseRelay, tempoOusdToBaseUsdc } from './tempo-base-relay.js'

const privateKey = process.env.MPPX_PRIVATE_KEY
if (!privateKey) throw new Error('MPPX_PRIVATE_KEY is required')
const ousdAddress = process.env.TEMPO_OUSD_ADDRESS
if (!ousdAddress) throw new Error('TEMPO_OUSD_ADDRESS is required')

const account = privateKeyToAccount(privateKey as `0x${string}`)
const baseUsdc = usdc.addresses[base.id]
if (!baseUsdc) throw new Error('Base USDC is not defined')

// Construct this with the trusted relay route selected by your application.
declare const relay: TempoBaseRelay
const baseClient = createPublicClient({ chain: base, transport: http() })
const source = tempoOusdToBaseUsdc({
  relay,
  ousd: getAddress(ousdAddress),
  sourceAccount: account.address,
  destinationAccount: account.address,
  readBaseUsdcBalance: (owner) =>
    baseClient.readContract({
      address: baseUsdc,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
    }),
})

export default {
  extensions: [
    Mppx.extension({
      fundingSources: [source],
      policy: {
        maxPayment: { amount: '0.25', currency: 'USD' },
        maxSlippageBps: 50,
        deadlineSeconds: 20,
      },
    }),
  ],
}
