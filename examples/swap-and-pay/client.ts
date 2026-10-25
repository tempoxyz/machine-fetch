import { MachineFetch } from 'machine-fetch'
import { MppxFetch } from 'machine-fetch/mppx'
import { Mppx, tempo } from 'mppx/client'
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
  const mppx = Mppx.create({
    methods: [
      tempo.charge({
        account: wallet.account,
        expectedChainId: wallet.chain.id,
        getClient: () => wallet,
      }),
    ],
    polyfill: false,
  })
  const fetchPaid = MachineFetch.create({
    // A local chain has no canonical tokens: declare pathUSD to spend and USDC to pay in.
    client: MppxFetch.client(mppx, {
      autoSwap: { tokens: [localUsd(Addresses.pathUsd), localUsd(usdc)] },
    }),
    maxPayment: { value: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
  })
  try {
    return await fetchPaid(url)
  } finally {
    fetchPaid.dispose()
  }
}
