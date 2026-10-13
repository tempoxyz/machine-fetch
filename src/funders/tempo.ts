import { type Address, getAddress, isAddress } from 'viem'
import { tempo } from 'viem/chains'
import { FundingError } from '../core/errors.js'
import type { Funder } from '../interfaces/funder.js'

const pathUsd = '0x20c0000000000000000000000000000000000000'
const tempoUsdc = '0x20C000000000000000000000b9537d11c60E8b50'

/** TIP-20 tokens always use six decimals. */
const tip20Decimals = 6

/** Currency of the inputs Mppx 0.12 appends to every auto-swap list (pathUSD and USDC). */
const mppxDefaultInputCurrency = 'USD'

/** A TIP-20 token and its reference currency. */
export type TempoToken = Readonly<{
  address: Address
  /** Reference currency reported by the token, such as USD or EUR. */
  currency: string
}>

/** Options for Mppx's canonical Tempo stablecoin DEX route. */
export type TempoDexOptions = Readonly<{
  /** Tempo chain ID; set explicitly for testnet or local Tempo nodes. Defaults to mainnet. */
  chainId?: number
  /**
   * Allowed funding tokens. Replaces the canonical pathUSD and USDC defaults when supplied. A bare
   * address is a USD token; pass `{ address, currency }` for any other currency.
   */
  inputs?: readonly (Address | TempoToken)[]
  /** Requested tokens eligible for automatic acquisition, in the same form as `inputs`. */
  outputs?: readonly (Address | TempoToken)[]
}>

/**
 * Uses Mppx's atomic canonical Tempo stablecoin DEX path.
 *
 * Slippage comes from machine-fetch `maxSlippageBps`; method-level Mppx auto-swap configuration is
 * unnecessary because the funder supplies credential context immediately before signing. With
 * `sameCurrencyOnly`, only inputs in the requested token's currency are offered to the swap.
 */
export function tempoDex(options: TempoDexOptions = {}): Funder {
  const chainId = options.chainId ?? tempo.id
  if (!Number.isSafeInteger(chainId) || chainId <= 0)
    throw new FundingError('Tempo chain ID must be a positive safe integer')
  const inputs = tokens(options.inputs)
  const outputs = tokens(options.outputs)
  const network = `eip155:${chainId}`
  const output = (asset: string) =>
    isAddress(asset) ? outputs.find((token) => token.address === getAddress(asset)) : undefined
  return Object.freeze({
    name: 'tempo-dex',
    resolve(requirement) {
      const token = output(requirement.asset)
      if (
        requirement.protocol !== 'mpp' ||
        requirement.method !== 'tempo' ||
        requirement.network !== network ||
        !token
      )
        return undefined
      return Object.freeze({
        ...requirement,
        asset: token.address,
        currency: token.currency,
        decimals: tip20Decimals,
      })
    },
    prepare(requirement, { policy, signal }) {
      signal.throwIfAborted()
      if (policy.maxFundingSpend)
        throw new FundingError('Tempo DEX funder does not support maxFundingSpend')
      const requested = output(requirement.asset)
      const tokenIn = inputs
        .filter(
          (token) =>
            token.address !== requested?.address &&
            (!policy.sameCurrencyOnly || token.currency === requested?.currency),
        )
        .map((token) => token.address)
      // Mppx appends its USD default inputs to any list, and falls back to them (or the method's own
      // auto-swap settings) for an empty one, so a same-currency swap into another currency cannot be
      // enforced. Explicitly disable swapping then, and when nothing is eligible. Payment then uses
      // the existing balance, and Mppx rejects a shortfall.
      if (
        tokenIn.length === 0 ||
        // Stryker disable next-line OptionalChaining: same-currency inputs imply a requested token
        (policy.sameCurrencyOnly && requested?.currency !== mppxDefaultInputCurrency)
      )
        return Object.freeze({ context: Object.freeze({ autoSwap: false }) })
      return Object.freeze({
        context: Object.freeze({
          autoSwap: Object.freeze({
            tokenIn: Object.freeze(tokenIn),
            slippage: policy.maxSlippageBps / 100,
          }),
        }),
      })
    },
  })
}

function tokens(configured: TempoDexOptions['inputs']): readonly TempoToken[] {
  return Object.freeze(
    (configured ?? [pathUsd, tempoUsdc]).map((token) =>
      Object.freeze(
        typeof token === 'string'
          ? { address: getAddress(token), currency: 'USD' }
          : { address: getAddress(token.address), currency: token.currency.toUpperCase() },
      ),
    ),
  )
}
