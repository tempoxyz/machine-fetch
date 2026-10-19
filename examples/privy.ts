import type { PrivyClient } from '@privy-io/node'
import { createViemAccount } from '@privy-io/node/viem'
import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { x402Fetch } from 'machine-fetch/adapters/x402'
import { evmFunder } from 'machine-fetch/funders/evm'
import type { EvmClient } from 'machine-fetch/interfaces/evm'
import { baseUsdcToken } from 'machine-fetch/presets'
import { privyEvmRoute } from 'machine-fetch/routes/privy'
import type { Address } from 'viem'
import { base } from 'viem/chains'
import type { Token } from 'viem/tokens'

/** Pays Base x402 challenges from a Privy server wallet, swapping `input` into USDC through Privy. */
export function createPrivyFetch(
  privy: PrivyClient,
  wallet: Readonly<{ id: string; address: Address }>,
  input: Token,
  client: EvmClient,
) {
  const account = createViemAccount(privy, { walletId: wallet.id, address: wallet.address })
  const x402 = new x402Client().register(`eip155:${base.id}`, new ExactEvmScheme(account))
  return x402Fetch(x402, {
    payer: account.address,
    funders: [
      evmFunder({
        outputs: [baseUsdcToken()],
        inputs: [input],
        routes: [privyEvmRoute({ client: privy, wallet })],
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
