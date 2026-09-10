import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { type EvmExec, evmFund, evmRoute } from 'machine-fetch/evm'
import { x402Fetch } from 'machine-fetch/x402'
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
  quote(input: {
    tokenIn: string
    tokenOut: string
    amountOut: bigint
  }): Promise<{ amountIn: bigint; data: unknown }>
  execute(input: EvmExec): Promise<Hash>
}

const aggregator = evmRoute({
  name: 'trusted-aggregator',
  quote: async ({ chainId, tokenIn, tokenOut, amountOut }) =>
    chainId === base.id
      ? trustedAggregator.quote({
          tokenIn: tokenIn.address,
          tokenOut: tokenOut.address,
          amountOut,
        })
      : undefined,
  execute: async (parameters) => ({ reference: await trustedAggregator.execute(parameters) }),
})

const x402 = new x402Client().register('eip155:8453', new ExactEvmScheme(account))
const fetchPaid = x402Fetch(x402, {
  funders: [
    evmFund({
      outputs: [cash],
      inputs: [usdc],
      routes: [aggregator],
      client: (chainId) => (chainId === base.id ? client : undefined),
    }),
  ],
  policy: {
    maxPayment: { amount: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
  },
})

await fetchPaid('https://api.example.com/paid')
