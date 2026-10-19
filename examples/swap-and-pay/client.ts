import { mppxFetch } from 'machine-fetch/adapters/mppx'
import { tempoDexFunder } from 'machine-fetch/funders/tempo'
import { tempo } from 'mppx/client'
import type { Address, Chain, Client, PrivateKeyAccount, Transport } from 'viem'
import { Addresses } from 'viem/tempo'

/** Pays up to $0.25 by atomically swapping pathUSD on Tempo; pricier challenges are rejected. */
export async function run(
  wallet: Client<Transport, Chain, PrivateKeyAccount>,
  usdc: Address,
  url: string,
) {
  const fetchPaid = mppxFetch({
    methods: [
      tempo.charge({
        account: wallet.account,
        expectedChainId: wallet.chain.id,
        getClient: () => wallet,
      }),
    ],
    funders: [
      tempoDexFunder({
        chainId: wallet.chain.id,
        preferredInputs: [Addresses.pathUsd],
        outputs: [usdc],
      }),
    ],
    policy: { maxPayment: { amount: '0.25', currency: 'USD' }, maxSlippageBps: 50 },
  })
  try {
    return await fetchPaid(url)
  } finally {
    fetchPaid.dispose()
  }
}
