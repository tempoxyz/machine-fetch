import type { PaymentToken } from '../interfaces/payment.js'
import { InvalidConfigurationError } from './errors.js'
import { assetKey, isRecord, isText, isTokenDecimals } from './validate.js'

/** Currency and decimals an integrator configured for one asset. */
export type TokenMetadata = Readonly<{ currency: string; decimals: number }>

/**
 * Validates the `tokens` option once, at construction, into trusted metadata keyed by `assetKey`, so
 * assets compare by their network's canonical identifier. Entries that name one asset with different
 * metadata are rejected, since neither can be trusted over the other.
 */
export function tokenMetadata(
  tokens: readonly PaymentToken[] | undefined,
): ReadonlyMap<string, TokenMetadata> {
  const metadata = new Map<string, TokenMetadata>()
  if (tokens === undefined) return metadata
  if (!Array.isArray(tokens)) throw new InvalidConfigurationError('tokens must be an array')
  for (const token of tokens as readonly unknown[]) {
    if (!isRecord(token)) throw new InvalidConfigurationError('Each token must be an object')
    const { asset, currency, decimals, network } = token
    if (!isText(network)) throw new InvalidConfigurationError('Token network is required')
    if (!isText(asset)) throw new InvalidConfigurationError('Token asset is required')
    if (!isText(currency)) throw new InvalidConfigurationError('Token currency is required')
    // Stryker disable next-line ConditionalExpression: isTokenDecimals rejects any non-number too (Number.isSafeInteger); the typeof check narrows the type
    if (typeof decimals !== 'number' || !isTokenDecimals(decimals))
      throw new InvalidConfigurationError('Token decimals must be an integer from 0 to 255')
    const key = assetKey({ network, asset })
    const existing = metadata.get(key)
    if (
      existing &&
      (existing.currency.toUpperCase() !== currency.toUpperCase() || existing.decimals !== decimals)
    )
      throw new InvalidConfigurationError(
        `Tokens configure conflicting metadata for ${asset} on ${network}`,
      )
    metadata.set(key, Object.freeze({ currency, decimals }))
  }
  return metadata
}
