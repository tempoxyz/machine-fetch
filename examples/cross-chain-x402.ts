import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { x402Fetch } from 'machine-fetch/x402'
import { createPublicClient, erc20Abi, getAddress, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'
import { type TempoBaseRelay, tempoOusdToBaseUsdc } from './tempo-base-relay.js'

const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY as `0x${string}`)
const ousdAddress = process.env.TEMPO_OUSD_ADDRESS
if (!ousdAddress) throw new Error('TEMPO_OUSD_ADDRESS is required')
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

const x402 = new x402Client().register(`eip155:${base.id}`, new ExactEvmScheme(account))
const fetchPaid = x402Fetch(x402, {
  fundingSources: [source],
  policy: {
    maxPayment: { amount: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
    deadlineSeconds: 20,
  },
})

await fetchPaid('https://api.example.com/base-usdc-resource')
