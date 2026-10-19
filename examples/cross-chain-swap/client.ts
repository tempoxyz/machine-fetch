import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { x402Fetch } from 'machine-fetch/adapters/x402'
import { crossChainFunder } from 'machine-fetch/funders/cross-chain'
import type { PrivateKeyAccount } from 'viem'

/** Funds destination USDC through a trusted relay, then pays the x402 endpoint. */
export async function run(
  account: PrivateKeyAccount,
  funding: Parameters<typeof crossChainFunder>[0],
  url: string,
) {
  const { network, asset } = funding.to
  const client = new x402Client()
    .setSpendControls({ allowedAssets: [{ network, asset, maxAmountPerPayment: '250000' }] })
    .register(network, new ExactEvmScheme(account))
  const fetchPaid = x402Fetch(client, {
    funders: [crossChainFunder(funding)],
    policy: { maxPayment: { amount: '0.25', currency: 'USD' }, maxSlippageBps: 50 },
  })
  try {
    return await fetchPaid(url)
  } finally {
    fetchPaid.dispose()
  }
}
