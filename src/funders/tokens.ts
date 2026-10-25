import { type Address, getAddress } from 'viem'
import type { Token } from 'viem/tokens'
import { InvalidConfigurationError } from '../core/errors.js'
import { isEvmAddress, isTokenDecimals } from '../core/validate.js'
import type { EvmTokenAccount } from '../interfaces/cross-chain.js'
import type { PaymentToken } from '../interfaces/payment.js'
import type { AssetAmount } from '../interfaces/policy.js'

const decimal = /^(\d+)(?:\.(\d+))?$/

/** Bounds human-readable input before decimal expansion, as policy does. */
const maxDecimalLength = 1_024

/** The token's checksummed address and CAIP-2 network on one chain. */
function onChain(token: Token, chainId: number) {
  if (!Number.isSafeInteger(chainId) || chainId <= 0)
    throw new InvalidConfigurationError('chainId must be a positive safe integer')
  if (!isTokenDecimals(token.decimals))
    throw new InvalidConfigurationError('Token decimals must be an integer from 0 to 255')
  const address = token.addresses[chainId]
  if (typeof address !== 'string' || !isEvmAddress(address))
    throw new InvalidConfigurationError(`Token has no address on chain ${chainId}`)
  return { asset: getAddress(address), network: `eip155:${chainId}` as const }
}

/** Implements `Evm.amount`. */
export function evmAmount(
  options: Readonly<{ token: Token; chainId: number; value: string }>,
): AssetAmount {
  const { token, chainId, value } = options
  const { asset, network } = onChain(token, chainId)
  // Check the type first: a bigint such as 100_000n would coerce to '100000' whole tokens.
  const match =
    typeof value !== 'string' || value.length > maxDecimalLength ? null : decimal.exec(value)
  if (!match) throw new InvalidConfigurationError('value must be a non-negative decimal string')
  const fraction = match[2] ?? ''
  if (fraction.length > token.decimals)
    throw new InvalidConfigurationError('value has more decimal places than the token')
  return Object.freeze({
    network,
    asset,
    amount: BigInt(`${match[1]}${fraction.padEnd(token.decimals, '0')}`),
  })
}

/** The token's reference currency, which trusted metadata and accounts require. */
function currencyOf(token: Token): string {
  if (typeof token.currency !== 'string' || !token.currency.trim())
    throw new InvalidConfigurationError('Token currency is required')
  return token.currency
}

/** Implements `Evm.token`. */
export function evmToken(options: Readonly<{ token: Token; chainId: number }>): PaymentToken {
  const { token, chainId } = options
  const currency = currencyOf(token)
  const { asset, network } = onChain(token, chainId)
  return Object.freeze({ network, asset, currency, decimals: token.decimals })
}

/** Implements `Evm.tokenAccount`. */
export function evmTokenAccount(
  parameters: Readonly<{ token: Token; chainId: number; owner: Address }>,
): EvmTokenAccount {
  const { token, chainId, owner } = parameters
  if (typeof owner !== 'string' || !isEvmAddress(owner))
    throw new InvalidConfigurationError('Owner must be an EVM address')
  const currency = currencyOf(token)
  const { asset, network } = onChain(token, chainId)
  return Object.freeze({
    owner: getAddress(owner),
    asset,
    chainId,
    currency,
    decimals: token.decimals,
    network,
  })
}
