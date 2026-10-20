import { type Address, getAddress } from 'viem'
import { base, tempo } from 'viem/chains'
import { defineToken, ousd, type Token, usdc } from 'viem/tokens'
import { evmTokenAccount } from './funders/tokens.js'
import type { EvmTokenAccount } from './interfaces/cross-chain.js'

const baseUsdcAddress = getAddress(usdc.addresses[base.id])
const tempoOusdAddress = getAddress(ousd.addresses[tempo.id])

/** Returns Base USDC metadata without enabling any route or provider. */
export function baseUsdcToken(): Token {
  return frozenToken(
    defineToken({
      addresses: Object.freeze({ [base.id]: baseUsdcAddress }),
      currency: 'USD',
      decimals: 6,
      name: 'USD Coin',
      symbol: 'USDC',
    }),
  )
}

/** Returns Tempo mainnet OUSD metadata, from Viem's token registry, without enabling any route. */
export function tempoOusdToken(): Token {
  return frozenToken(
    defineToken({
      addresses: Object.freeze({ [tempo.id]: tempoOusdAddress }),
      currency: ousd.currency,
      decimals: ousd.decimals,
      name: ousd.name,
      symbol: ousd.symbol,
    }),
  )
}

/** Creates the canonical Tempo OUSD account held by `owner`, such as a relay source. */
export function tempoOusdAccount(owner: Address): EvmTokenAccount {
  return evmTokenAccount({ token: tempoOusdToken(), chainId: tempo.id, owner })
}

/** Creates the canonical Base USDC account held by `owner`, such as a relay destination. */
export function baseUsdcAccount(owner: Address): EvmTokenAccount {
  return evmTokenAccount({ token: baseUsdcToken(), chainId: base.id, owner })
}

/** Viem tokens are callable; freezing in place keeps the call signature in the type. */
function frozenToken(token: Token): Token {
  Object.freeze(token)
  return token
}
