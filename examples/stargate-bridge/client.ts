import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { MachineFetch } from 'machine-fetch'
import { CrossChainFunder } from 'machine-fetch/cross-chain'
import { StargateRoute } from 'machine-fetch/stargate'
import { X402Fetch } from 'machine-fetch/x402'
import type { PrivateKeyAccount } from 'viem'

/**
 * Bridges the exact USDC shortfall from Tempo through Stargate, then pays the x402 endpoint. On
 * mainnet, spread `StargateRoute.tempoUsdce` into `stargate`.
 */
export async function run(
  account: PrivateKeyAccount,
  funding: Omit<Parameters<typeof CrossChainFunder.create>[0], 'routes'>,
  stargate: StargateRoute.create.Options,
  url: string,
) {
  const { network, asset } = funding.to
  const client = new x402Client()
    .setSpendControls({ allowedAssets: [{ network, asset, maxAmountPerPayment: '250000' }] })
    .register(network, new ExactEvmScheme(account))
  const fetchPaid = MachineFetch.create({
    client: X402Fetch.client(client),
    funders: [
      CrossChainFunder.create({
        ...funding,
        // Refuses a send the Tempo account cannot cover before anything is signed.
        routes: [StargateRoute.create({ ...stargate, balance: true })],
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
