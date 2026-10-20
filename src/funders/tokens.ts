import { type Address, getAddress } from 'viem'
import type { Token } from 'viem/tokens'
import { InvalidConfigurationError } from '../core/errors.js'
import { isEvmAddress, isTokenDecimals } from '../core/validate.js'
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

/**
 * An {@link AssetAmount} for `maxPayment` or `maxFundingSpend`, from a Viem token, a chain, and a
 * decimal amount in the token's units.
 *
 * @example
 * ```ts
 * import { base } from 'viem/chains'
 * import { usdc } from 'viem/tokens'
 *
 * Evm.amount({ token: usdc, chainId: base.id, amount: '0.10' })
 * // { network: 'eip155:8453', asset: '0x8335…2913', amount: 100000n }
 * ```
 */
export function evmAmount(
  parameters: Readonly<{ token: Token; chainId: number; amount: string }>,
): AssetAmount {
  const { token, chainId, amount } = parameters
  const { asset, network } = onChain(token, chainId)
  const match = amount.length > maxDecimalLength ? null : decimal.exec(amount)
  if (!match) throw new InvalidConfigurationError('amount must be a non-negative decimal string')
  const fraction = match[2] ?? ''
  if (fraction.length > token.decimals)
    throw new InvalidConfigurationError('amount has more decimal places than the token')
  return Object.freeze({
    network,
    asset,
    amount: BigInt(`${match[1]}${fraction.padEnd(token.decimals, '0')}`),
  })
}

/**
 * The account that holds a Viem token on one chain for `owner`, as `CrossChainFunder.create` takes
 * for `from` and `to`.
 *
 * @example
 * ```ts
 * Evm.tokenAccount({ token: usdc, chainId: base.id, owner: account.address })
 * ```
 */
export function evmTokenAccount(
  parameters: Readonly<{ token: Token; chainId: number; owner: Address }>,
): EvmTokenAccount {
  const { token, chainId, owner } = parameters
  if (!isEvmAddress(owner)) throw new InvalidConfigurationError('Owner must be an EVM address')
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
