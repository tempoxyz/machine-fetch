import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { CrossChainFunder } from 'machine-fetch/cross-chain'
import { X402Fetch } from 'machine-fetch/x402'
import type { PrivateKeyAccount } from 'viem'

/** Funds destination USDC through a trusted relay, then pays the x402 endpoint. */
export async function run(
  account: PrivateKeyAccount,
  funding: Parameters<typeof CrossChainFunder.create>[0],
  url: string,
) {
  const { network, asset } = funding.to
  const client = new x402Client()
    .setSpendControls({ allowedAssets: [{ network, asset, maxAmountPerPayment: '250000' }] })
    .register(network, new ExactEvmScheme(account))
  const fetchPaid = X402Fetch.from(client, {
    funders: [CrossChainFunder.create(funding)],
    policy: { maxPayment: { amount: '0.25', currency: 'USD' }, maxSlippageBps: 50 },
  })
  try {
    return await fetchPaid(url)
  } finally {
    fetchPaid.dispose()
  }
}
