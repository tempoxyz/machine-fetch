import type { PrivyClient } from '@privy-io/node'
import { createViemAccount } from '@privy-io/node/viem'
import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { type Evm, EvmFunder } from 'machine-fetch/evm'
import { Presets } from 'machine-fetch/presets'
import { PrivyRoute } from 'machine-fetch/privy'
import { X402Fetch } from 'machine-fetch/x402'
import type { Address } from 'viem'
import { base } from 'viem/chains'
import type { Token } from 'viem/tokens'

/** Pays Base x402 challenges from a Privy server wallet, swapping `input` into USDC through Privy. */
export function createPrivyFetch(
  privy: PrivyClient,
  wallet: Readonly<{ id: string; address: Address }>,
  input: Token,
  client: Evm.Client,
) {
  const account = createViemAccount(privy, { walletId: wallet.id, address: wallet.address })
  const x402 = new x402Client().register(`eip155:${base.id}`, new ExactEvmScheme(account))
  return X402Fetch.from(x402, {
    payer: account.address,
    funders: [
      EvmFunder.create({
        outputs: [Presets.baseUsdcToken()],
        inputs: [input],
        routes: [PrivyRoute.evm({ client: privy, wallet })],
        client: () => client,
        account: account.address,
      }),
    ],
    policy: {
      maxPayment: { amount: '0.25', currency: 'USD' },
      maxSlippageBps: 50,
    },
  })
}
