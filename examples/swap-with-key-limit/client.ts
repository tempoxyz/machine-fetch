import { Mppx, tempo } from 'mppx/client'
import type { Address, Chain, Client, Transport } from 'viem'
import { Actions, Addresses, type Account as TempoAccount } from 'viem/tempo'

/**
 * Pays through a Tempo access key, swapping pathUSD only when the key's remaining spending limit
 * covers the swap: its `approve` of the DEX and the DEX's pull of the input each count, so the
 * swap may spend at most half of it.
 */
export async function run(
  wallet: Client<Transport, Chain, TempoAccount.AccessKeyAccount>,
  usdc: Address,
  url: string,
) {
  const { account } = wallet
  const mppx = Mppx.create({
    methods: [
      tempo.charge({
        account,
        currencies: [usdc],
        decimals: 6,
        maxAmount: '0.25',
        // The wallet holds no USDC before the swap, so it pays fees in pathUSD.
        feeToken: Addresses.pathUsd,
        expectedChainId: wallet.chain.id,
        getClient: () => wallet,
      }),
    ],
    polyfill: false,
  })
  const { remaining } = await Actions.accessKey.getRemainingLimit(wallet, {
    account: account.address,
    accessKey: account,
    token: Addresses.pathUsd,
  })
  // A swap whose input exceeds `maxAmountIn` is never offered, so payment uses the balance.
  const maxAmountIn = remaining / 2n
  return mppx.fetch(url, {
    context: {
      autoSwap:
        maxAmountIn > 0n
          ? { tokenIn: [Addresses.pathUsd], fallback: false, slippage: 0.5, maxAmountIn }
          : false,
    },
  })
}
