import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { x402Fetch } from 'machine-fetch/adapters/x402'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY as `0x${string}`)
const x402 = new x402Client().register(`eip155:${base.id}`, new ExactEvmScheme(account))

// $0.10 of Base USDC; payments in any other asset are rejected.
const fetchPaid = x402Fetch(x402, {
  policy: {
    maxPayment: [
      { network: `eip155:${base.id}`, asset: usdc.addresses[base.id], amount: 100_000n },
    ],
  },
})

const response = await fetchPaid('https://api.example.com/weather')
console.log(await response.json())
