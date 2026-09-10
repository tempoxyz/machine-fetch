import { type Address, getAddress } from 'viem'
import { base } from 'viem/chains'
import { defineToken, type Token, usdc } from 'viem/tokens'

const baseUsdc = usdc.addresses[base.id] as Address

/** Returns Base USDC metadata without enabling any route or provider. */
export function baseUsdcToken(): Token {
  const token = defineToken({
    addresses: Object.freeze({ [base.id]: getAddress(baseUsdc) }),
    currency: 'USD',
    decimals: 6,
    name: 'USD Coin',
    symbol: 'USDC',
  })
  return Object.freeze(token)
}

/** Canonical metadata for one account-held EVM asset used by a relay route. */
export type EvmFundingAccount = Readonly<{
  account: Address
  asset: Address
  chainId: number
  currency: string
  decimals: number
  network: `eip155:${number}`
}>

/** Creates the explicit Tempo OUSD side of a relay operation. */
export function tempoOusdAccount(
  options: Readonly<{ account: Address; asset: Address }>,
): EvmFundingAccount {
  const chainId = 4217
  return Object.freeze({
    account: getAddress(options.account),
    asset: getAddress(options.asset),
    chainId,
    currency: 'USD',
    decimals: 6,
    network: `eip155:${chainId}`,
  })
}

/** Creates the canonical Base USDC side of a relay operation. */
export function baseUsdcAccount(account: Address): EvmFundingAccount {
  const token = baseUsdcToken()
  const asset = token.addresses[base.id] as Address
  return Object.freeze({
    account: getAddress(account),
    asset: getAddress(asset),
    chainId: base.id,
    currency: 'USD',
    decimals: token.decimals,
    network: `eip155:${base.id}`,
  })
}
