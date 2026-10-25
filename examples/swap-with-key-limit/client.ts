import { MachineFetch } from 'machine-fetch'
import { MppxFetch } from 'machine-fetch/mppx'
import { Mppx, tempo } from 'mppx/client'
import type { Address, Chain, Client, Transport } from 'viem'
import { Actions, Addresses, type Account as TempoAccount } from 'viem/tempo'
import { defineToken } from 'viem/tokens'

/**
 * Pays through a Tempo access key, swapping pathUSD only when the key's remaining spending limit
 * covers the swap: its `approve` of the DEX and the DEX's pull of the input each count.
 */
export async function run(
  wallet: Client<Transport, Chain, TempoAccount.AccessKeyAccount>,
  usdc: Address,
  url: string,
) {
  const localUsd = (address: Address) =>
    defineToken({ addresses: { [wallet.chain.id]: address }, currency: 'USD', decimals: 6 })
  const { account } = wallet
  const mppx = Mppx.create({
    methods: [tempo.charge({ account, expectedChainId: wallet.chain.id, getClient: () => wallet })],
    polyfill: false,
  })
  const fetchPaid = MachineFetch.create({
    client: MppxFetch.client(mppx, {
      autoSwap: {
        tokens: [localUsd(Addresses.pathUsd), localUsd(usdc)],
        spendLimit: ({ token }) =>
          Actions.accessKey
            .getRemainingLimit(wallet, { account: account.address, accessKey: account, token })
            .then(({ remaining }) => remaining),
      },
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
