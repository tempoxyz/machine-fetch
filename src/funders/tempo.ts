import { type Address, getAddress } from 'viem'
import { tempo } from 'viem/chains'
import { pathusd, usdce } from 'viem/tokens'
import { FundingError } from '../core/errors.js'
import { assetKey, isEvmAddress } from '../core/validate.js'
import type { Funder } from '../interfaces/funder.js'

const pathUsd = pathusd(42431).address
const tempoUsdc = getAddress(usdce(4217).address)

/** TIP-20 tokens always use six decimals. */
const tip20Decimals = 6

/** Currency of the inputs Mppx appends to every auto-swap list (pathUSD and USDC). */
const mppxDefaultInputCurrency = 'USD'

/** A TIP-20 token and its reference currency. */
export type TempoToken = Readonly<{
  address: Address
  /** Reference currency reported by the token, such as USD or EUR. */
  currency: string
}>

/** Mppx Tempo charge context that {@link tempoDexFunder} supplies for each payment. */
export type TempoDexContext = Readonly<{
  /**
   * `false` disables auto-swap for the payment. Otherwise Mppx tries `tokenIn` in order, then its
   * own pathUSD and USDC defaults, with `slippage` in percent.
   */
  autoSwap: false | Readonly<{ tokenIn: readonly Address[]; slippage: number }>
}>

/** Options for Mppx's canonical Tempo stablecoin DEX route. */
export type TempoDexFunderOptions = Readonly<{
  /** Tempo chain ID; set explicitly for testnet or local Tempo nodes. Defaults to mainnet. */
  chainId?: number
  /**
   * Funding tokens to try first, in order; defaults to canonical pathUSD then USDC. Mppx appends
   * pathUSD and USDC to every swap list, so this sets priority and is not an allowlist.
   * Inputs that are the requested token, or in another currency under `sameCurrencyOnly`, are
   * skipped; when none remains, auto-swap is disabled for that payment. A bare address is a USD
   * token; pass `{ address, currency }` for any other currency.
   */
  preferredInputs?: readonly (Address | TempoToken)[]
  /**
   * Requested tokens eligible for automatic acquisition, in the same form as `preferredInputs`;
   * defaults to canonical pathUSD and USDC.
   */
  outputs?: readonly (Address | TempoToken)[]
}>

/**
 * Uses Mppx's atomic canonical Tempo stablecoin DEX path.
 *
 * Slippage comes from machine-fetch `maxSlippageBps`; method-level Mppx auto-swap configuration is
 * unnecessary because the funder supplies credential context immediately before signing. With
 * `sameCurrencyOnly`, only inputs in the requested token's currency are offered to the swap, and
 * swaps into a non-USD token are disabled because Mppx's appended inputs are USD. It does not
 * enforce `maxFundingSpend`, so payment funding rejects that policy before calling it.
 */
export function tempoDexFunder(options: TempoDexFunderOptions = {}): Funder<TempoDexContext> {
  const chainId = options.chainId ?? tempo.id
  if (!Number.isSafeInteger(chainId) || chainId <= 0)
    throw configuration('Tempo chain ID must be a positive safe integer')
  const inputs = tokens(options.preferredInputs)
  const outputs = tokens(options.outputs)
  const network = `eip155:${chainId}`
  const output = (asset: string) => {
    const key = assetKey({ network, asset })
    return outputs.find((token) => assetKey({ network, asset: token.address }) === key)
  }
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
        return Object.freeze({ context: Object.freeze({ autoSwap: false as const }) })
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

function tokens(configured: TempoDexFunderOptions['outputs']): readonly TempoToken[] {
  return Object.freeze((configured ?? [pathUsd, tempoUsdc]).map(token))
}

function token(configured: Address | TempoToken): TempoToken {
  const { address, currency } =
    typeof configured === 'string' ? { address: configured, currency: 'USD' } : configured
  if (!isEvmAddress(address)) throw configuration('Tempo token address must be an EVM address')
  if (typeof currency !== 'string' || !currency.trim())
    throw configuration('Tempo token currency must be a non-empty string')
  return Object.freeze({ address: getAddress(address), currency: currency.toUpperCase() })
}

function configuration(message: string): FundingError {
  return new FundingError(message, { code: 'INVALID_CONFIGURATION' })
}
