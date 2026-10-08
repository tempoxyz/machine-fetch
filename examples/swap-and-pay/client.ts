import { mppxFetch } from 'machine-fetch/adapters/mppx'
import { tempoDex } from 'machine-fetch/funders/tempo'
import { tempo } from 'mppx/client'
import type { Address, Chain, Client, PrivateKeyAccount, Transport } from 'viem'
import { Addresses } from 'viem/tempo'

/** Pays a USDC endpoint by atomically swapping pathUSD on Tempo. */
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
      tempoDex({
        chainId: wallet.chain.id,
        inputs: [Addresses.pathUsd],
        outputs: [usdc],
      }),
    ],
  })
  try {
    return await fetchPaid(url)
  } finally {
    fetchPaid.dispose()
  }
}
