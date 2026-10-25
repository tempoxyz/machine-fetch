import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { MachineFetch } from 'machine-fetch'
import { EvmFunder } from 'machine-fetch/evm'
import { X402Fetch } from 'machine-fetch/x402'
import type { Chain, Client, PrivateKeyAccount, Transport } from 'viem'
import { defineToken } from 'viem/tokens'
import { type UniswapDeployment, uniswap } from './uniswap.js'

/** Swaps USDT into USDC through Uniswap, then pays with the official x402 client. */
export async function run(
  wallet: Client<Transport, Chain, PrivateKeyAccount>,
  deployment: UniswapDeployment,
  url: string,
) {
  const network = `eip155:${wallet.chain.id}` as const
  const client = new x402Client()
    .setSpendControls({
      allowedAssets: [{ network, asset: deployment.tokenOut, maxAmountPerPayment: '250000' }],
    })
    .register(network, new ExactEvmScheme(wallet.account))
  const token = (address: `0x${string}`) =>
    defineToken({
      addresses: { [wallet.chain.id]: address },
      currency: 'USD',
      decimals: 6,
    })
  const fetchPaid = MachineFetch.create({
    client: X402Fetch.client(client),
    funders: [
      EvmFunder.create({
        inputs: [token(deployment.tokenIn)],
        outputs: [token(deployment.tokenOut)],
        routes: [uniswap(500, deployment)],
        client: (chainId) => (chainId === wallet.chain.id ? wallet : undefined),
      }),
    ],
    maxPayment: { value: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
  })
  try {
    return await fetchPaid(url)
  } finally {
    fetchPaid.dispose()
  }
}
