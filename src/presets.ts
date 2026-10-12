import { type Address, getAddress } from 'viem'
import { base } from 'viem/chains'
import { defineToken, type Token, usdc } from 'viem/tokens'
import type { EvmAccount } from './interfaces/evm.js'

const baseUsdcAddress = getAddress(usdc.addresses[base.id])
const tempoChainId = 4217

/** Returns Base USDC metadata without enabling any route or provider. */
export function baseUsdcToken(): Token {
  const token = defineToken({
    addresses: Object.freeze({ [base.id]: baseUsdcAddress }),
    currency: 'USD',
    decimals: 6,
    name: 'USD Coin',
    symbol: 'USDC',
  })
  // Viem tokens are callable; freezing in place keeps the call signature in the type.
  Object.freeze(token)
  return token
}

/** Creates the explicit Tempo OUSD side of a relay operation. */
export function tempoOusd(options: Readonly<{ account: Address; asset: Address }>): EvmAccount {
  return Object.freeze({
    account: getAddress(options.account),
    asset: getAddress(options.asset),
    chainId: tempoChainId,
    currency: 'USD',
    decimals: 6,
    network: `eip155:${tempoChainId}`,
  })
}

/** Creates the canonical Base USDC side of a relay operation. */
export function baseUsdc(account: Address): EvmAccount {
  return Object.freeze({
    account: getAddress(account),
    asset: baseUsdcAddress,
    chainId: base.id,
    currency: 'USD',
    decimals: 6,
    network: `eip155:${base.id}`,
  })
}
