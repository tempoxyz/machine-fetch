import { Mppx, tempo } from 'mppx/client'
import type { Address, Chain, Client, PrivateKeyAccount, Transport } from 'viem'
import { Addresses } from 'viem/tempo'

/**
 * Pays up to $0.25 in USDC, atomically swapping pathUSD into it through mppx's `autoSwap` on
 * Tempo. The method skips pricier offers, so a request offering only those fails unpaid.
 */
export async function run(
  wallet: Client<Transport, Chain, PrivateKeyAccount>,
  usdc: Address,
  url: string,
) {
  const mppx = Mppx.create({
    methods: [
      tempo.charge({
        account: wallet.account,
        // A local chain has no canonical tokens: swap only from pathUSD.
        autoSwap: { tokenIn: [Addresses.pathUsd], fallback: false, slippage: 0.5 },
        // mppx refuses swaps under its spend options, so the method caps each charge instead.
        currencies: [usdc],
        decimals: 6,
        maxAmount: '0.25',
        // The wallet holds no USDC before the swap, so it pays fees in pathUSD.
        feeToken: Addresses.pathUsd,
        expectedChainId: wallet.chain.id,
        getClient: () => wallet,
      }),
    ],
    // mppx pays again whenever a paid retry gets another 402, and `maxAmount` checks each charge
    // alone: pay once per request.
    maxPaymentRetries: 1,
    polyfill: false,
  })
  return mppx.fetch(url)
}
