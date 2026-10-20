import { CrossChainFunder } from 'machine-fetch/cross-chain'
import { Evm } from 'machine-fetch/evm'
import { RelayProtocolRoute } from 'machine-fetch/relay'
import { type Address, getAddress } from 'viem'
import { base, tempo } from 'viem/chains'
import { ousd, usdc } from 'viem/tokens'

/**
 * A Relay funder whose deposit an external signer, such as a custody API, submits. The route still
 * verifies quotes, bounds gas, and polls status with read-only Viem clients; `submit` replaces only
 * the signing default and must stay within `limits`.
 */
export function relayProtocolFunder(
  options: Readonly<{
    account: Address
    tempoClient: Evm.Client
    baseClient: Evm.Client
    submit: NonNullable<RelayProtocolRoute.create.Options['submit']>
    operations: CrossChainFunder.create.Options['operations']
  }>,
) {
  const account = getAddress(options.account)
  return CrossChainFunder.create({
    operations: options.operations,
    from: Evm.tokenAccount({ token: ousd, chainId: tempo.id, owner: account }),
    to: Evm.tokenAccount({ token: usdc, chainId: base.id, owner: account }),
    routes: [
      RelayProtocolRoute.create({
        clients: { [tempo.id]: options.tempoClient, [base.id]: options.baseClient },
        submit: options.submit,
      }),
    ],
  })
}
