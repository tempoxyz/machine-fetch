import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { machineFetch } from 'machine-fetch'
import { defineEvmRoute, type EvmRouteExecutionParameters, evmPayWith } from 'machine-fetch/evm'
import { fromX402 } from 'machine-fetch/x402'
import { createWalletClient, type Hash, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import { defineToken, usdc } from 'viem/tokens'

const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY as `0x${string}`)
const client = createWalletClient({ account, chain: base, transport: http() })
const cash = defineToken({
  addresses: { [base.id]: '0x0000000000000000000000000000000000000001' },
  currency: 'USD',
  decimals: 6,
  symbol: 'CASH',
})

declare const trustedAggregator: {
  quoteExactOutput(input: {
    tokenIn: string
    tokenOut: string
    amountOut: bigint
  }): Promise<{ amountIn: bigint; data: unknown }>
  execute(input: EvmRouteExecutionParameters): Promise<Hash>
}

const aggregator = defineEvmRoute({
  name: 'trusted-aggregator',
  supports: ({ chainId }) => chainId === base.id,
  quoteExactOutput: async ({ tokenIn, tokenOut, amountOut }) =>
    trustedAggregator.quoteExactOutput({
      tokenIn: tokenIn.address,
      tokenOut: tokenOut.address,
      amountOut,
    }),
  execute: async (parameters) => ({ reference: await trustedAggregator.execute(parameters) }),
})

const x402 = new x402Client().register('eip155:8453', new ExactEvmScheme(account))
const fetchPaid = machineFetch({
  payment: fromX402(x402),
  sources: [
    evmPayWith({
      tokens: [cash],
      payWith: [usdc],
      routes: [aggregator],
      getClient: (chainId) => (chainId === base.id ? client : undefined),
    }),
  ],
  policy: {
    allowedNetworks: ['eip155:8453'],
    maxPayment: { amount: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
  },
})

await fetchPaid('https://api.example.com/paid')
