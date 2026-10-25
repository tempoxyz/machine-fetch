import { type Address, getAddress } from 'viem'
import type { Token } from 'viem/tokens'
import { InvalidConfigurationError } from '../core/errors.js'
import { assetKey, isEvmAddress, isRecord, isText, isTokenDecimals } from '../core/validate.js'
import type { EvmTokenAccount } from '../interfaces/cross-chain.js'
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

/** Implements `Evm.tokenAccount`. */
export function evmTokenAccount(
  parameters: Readonly<{ token: Token; chainId: number; owner: Address }>,
): EvmTokenAccount {
  const { token, chainId, owner } = parameters
  if (typeof owner !== 'string' || !isEvmAddress(owner))
    throw new InvalidConfigurationError('Owner must be an EVM address')
  if (typeof token.currency !== 'string' || !token.currency.trim())
    throw new InvalidConfigurationError('Token currency is required')
  const { asset, network } = onChain(token, chainId)
  return Object.freeze({
    owner: getAddress(owner),
    asset,
    chainId,
    currency: token.currency,
    decimals: token.decimals,
    network,
  })
}

/** Currency and decimals an integrator configured for one token. */
export type TokenMetadata = Readonly<{ currency: string; decimals: number }>

/**
 * Validates the `tokens` option once, at construction, into trusted metadata keyed by `assetKey`
 * for each chain a token lists. Tokens that list one address with different metadata are
 * rejected, since neither can be trusted over the other.
 */
export function tokenMetadata(
  tokens: readonly Token[] | undefined,
): ReadonlyMap<string, TokenMetadata> {
  const metadata = new Map<string, TokenMetadata>()
  if (tokens === undefined) return metadata
  if (!Array.isArray(tokens)) throw new InvalidConfigurationError('tokens must be an array')
  for (const token of tokens as readonly unknown[]) {
    // Viem tokens are callable, so a function is a token too.
    if (typeof token !== 'function' && !isRecord(token))
      throw new InvalidConfigurationError('Each token must be a Viem token')
    const { addresses, currency, decimals } = token as Partial<Token>
    if (!isText(currency)) throw new InvalidConfigurationError('Token currency is required')
    if (typeof decimals !== 'number' || !isTokenDecimals(decimals))
      throw new InvalidConfigurationError('Token decimals must be an integer from 0 to 255')
    if (!isRecord(addresses))
      throw new InvalidConfigurationError('Token addresses must be an object')
    for (const [chainId, address] of Object.entries(addresses)) {
      if (!/^[1-9]\d*$/.test(chainId) || !Number.isSafeInteger(Number(chainId)))
        throw new InvalidConfigurationError('Token chain IDs must be positive safe integers')
      if (typeof address !== 'string' || !isEvmAddress(address))
        throw new InvalidConfigurationError(
          `Token address on chain ${chainId} must be an EVM address`,
        )
      const key = assetKey({ network: `eip155:${chainId}`, asset: address })
      const existing = metadata.get(key)
      if (
        existing &&
        (existing.currency.toUpperCase() !== currency.toUpperCase() ||
          existing.decimals !== decimals)
      )
        throw new InvalidConfigurationError(
          `Tokens configure conflicting metadata for ${address} on chain ${chainId}`,
        )
      metadata.set(key, Object.freeze({ currency, decimals }))
    }
  }
  return metadata
}
