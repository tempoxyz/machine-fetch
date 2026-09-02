import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { machineFetch } from 'machine-fetch'
import { fromX402 } from 'machine-fetch/x402'
import { privateKeyToAccount } from 'viem/accounts'

const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY as `0x${string}`)
const x402 = new x402Client().register('eip155:8453', new ExactEvmScheme(account))

const fetchPaid = machineFetch({
  payment: fromX402(x402),
  policy: {
    allowedOrigins: ['https://api.example.com'],
    allowedNetworks: ['eip155:8453'],
    maxAtomicAmount: 100_000n,
  },
})

const response = await fetchPaid('https://api.example.com/weather')
console.log(await response.json())
