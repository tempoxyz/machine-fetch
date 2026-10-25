import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { MachineFetch } from 'machine-fetch'
import { Evm } from 'machine-fetch/evm'
import { X402Fetch } from 'machine-fetch/x402'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY as `0x${string}`)
const x402 = new x402Client().register(`eip155:${base.id}`, new ExactEvmScheme(account))

// Base USDC's configured metadata lets a USD limit check it; payments in other assets are rejected.
const fetchPaid = MachineFetch.create({
  client: X402Fetch.client(x402),
  maxPayment: { value: '0.10', currency: 'USD' },
  tokens: [Evm.token({ token: usdc, chainId: base.id })],
})

const response = await fetchPaid('https://api.example.com/weather')
console.log(await response.json())
