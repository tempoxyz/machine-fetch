import { type Address, getAddress, isAddress } from 'viem'
import { tempo } from 'viem/chains'
import type { PaymentSource } from '../types.js'

const pathUsd = '0x20c0000000000000000000000000000000000000' as Address
const tempoUsdc = '0x20C000000000000000000000b9537d11c60E8b50' as Address

/** Options for Mppx's canonical Tempo stablecoin DEX route. */
export type TempoStablecoinDexOptions = Readonly<{
  /** Source tokens considered before the canonical pathUSD and USDC defaults. */
  payWith?: readonly Address[]
  /** Requested Tempo USD tokens eligible for automatic acquisition. */
  tokens?: readonly Address[]
}>

/**
 * Uses Mppx's atomic canonical Tempo stablecoin DEX path.
 *
 * Slippage comes from machine-fetch `maxSlippageBps`; method-level Mppx auto-swap configuration is
 * unnecessary because the source supplies credential context immediately before signing.
 */
export function tempoStablecoinDex(options: TempoStablecoinDexOptions = {}): PaymentSource {
  const tokenIn = Object.freeze(
    (options.payWith ?? [pathUsd, tempoUsdc]).map((token) => getAddress(token)),
  )
  const tokens = Object.freeze(
    (options.tokens ?? [pathUsd, tempoUsdc]).map((token) => getAddress(token)),
  )
  const network = `eip155:${tempo.id}`
  return Object.freeze({
    name: 'tempo-stablecoin-dex',
    resolve(requirement) {
      if (
        requirement.protocol !== 'mpp' ||
        requirement.method !== 'tempo' ||
        requirement.network !== network ||
        !isAddress(requirement.asset) ||
        !tokens.includes(getAddress(requirement.asset))
      )
        return undefined
      return Object.freeze({
        ...requirement,
        asset: getAddress(requirement.asset),
        currency: 'USD',
        decimals: 6,
      })
    },
    prepare(_requirement, { policy }) {
      return Object.freeze({
        context: Object.freeze({
          autoSwap: Object.freeze({
            tokenIn,
            slippage: policy.maxSlippageBps / 100,
          }),
        }),
      })
    },
  })
}
