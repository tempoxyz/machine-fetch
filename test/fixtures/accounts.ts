import type { Address } from 'viem'
import { base, tempo } from 'viem/chains'
import { ousd, usdc } from 'viem/tokens'
import { evmTokenAccount } from '../../src/funders/tokens.js'
import type { EvmTokenAccount } from '../../src/interfaces/cross-chain.js'

/** Tempo mainnet OUSD held by `owner`, such as a relay source. */
export function tempoOusdAccount(owner: Address): EvmTokenAccount {
  return evmTokenAccount({ token: ousd, chainId: tempo.id, owner })
}

/** Base USDC held by `owner`, such as a relay destination. */
export function baseUsdcAccount(owner: Address): EvmTokenAccount {
  return evmTokenAccount({ token: usdc, chainId: base.id, owner })
}
