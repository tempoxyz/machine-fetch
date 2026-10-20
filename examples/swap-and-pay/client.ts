import { MachineFetch } from 'machine-fetch'
import { tempo } from 'mppx/client'
import type { Address, Chain, Client, PrivateKeyAccount, Transport } from 'viem'
import { Addresses } from 'viem/tempo'
import { defineToken } from 'viem/tokens'

/** Pays up to $0.25 by atomically swapping pathUSD on Tempo; pricier challenges are rejected. */
export async function run(
  wallet: Client<Transport, Chain, PrivateKeyAccount>,
  usdc: Address,
  url: string,
) {
  const localUsd = (address: Address) =>
    defineToken({ addresses: { [wallet.chain.id]: address }, currency: 'USD', decimals: 6 })
  const fetchPaid = MachineFetch.create({
    methods: [
      tempo.charge({
        account: wallet.account,
        expectedChainId: wallet.chain.id,
        getClient: () => wallet,
      }),
    ],
    // A local chain has no canonical tokens: declare pathUSD to spend and USDC to pay in.
    autoSwap: { tokens: [localUsd(Addresses.pathUsd), localUsd(usdc)] },
    maxPayment: { amount: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
  })
  try {
    return await fetchPaid(url)
  } finally {
    fetchPaid.dispose()
  }
}
