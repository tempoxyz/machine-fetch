import { Mppx, tempo } from 'mppx/client'
import type { Address, Chain, Client, Transport } from 'viem'
import { Actions, Addresses, type Account as TempoAccount } from 'viem/tempo'

/** The most one charge may cost: $0.25 of 6-decimal USDC. */
const maxAmount = 250_000n
/**
 * The most mppx's swap may spend for one charge: its shortfall plus 0.5% slippage at parity, at
 * most `maxAmount` plus 0.5%.
 */
const maxSwapIn = maxAmount + (maxAmount * 50n) / 10_000n

/**
 * Pays through a Tempo access key, swapping pathUSD only when the key's remaining spending limit
 * covers the swap: its `approve` of the DEX and the DEX's pull of the input each count, so the
 * limit must cover the most the swap can spend twice.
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
    // mppx pays again whenever a paid retry gets another 402, and `maxAmount` checks each charge
    // alone: pay once per request.
    maxPaymentRetries: 1,
    polyfill: false,
  })
  const { remaining } = await Actions.accessKey.getRemainingLimit(wallet, {
    account: account.address,
    accessKey: account,
    token: Addresses.pathUsd,
  })
  // Without `maxAmountIn`, mppx caps the swap at its shortfall plus `slippage` at parity; a
  // `maxAmountIn` would replace that cap. A swap the key cannot cover is never offered, so
  // payment uses the balance.
  return mppx.fetch(url, {
    context: {
      autoSwap:
        remaining >= 2n * maxSwapIn
          ? { tokenIn: [Addresses.pathUsd], fallback: false, slippage: 0.5 }
          : false,
    },
  })
}
