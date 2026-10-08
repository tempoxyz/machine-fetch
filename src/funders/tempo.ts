import { type Address, getAddress, isAddress } from 'viem'
import { tempo } from 'viem/chains'
import { FundingError } from '../core/errors.js'
import type { Funder } from '../interfaces/funder.js'

const pathUsd = '0x20c0000000000000000000000000000000000000' as Address
const tempoUsdc = '0x20C000000000000000000000b9537d11c60E8b50' as Address

/** Options for Mppx's canonical Tempo stablecoin DEX route. */
export type TempoDexOptions = Readonly<{
  /** Tempo chain ID; set explicitly for testnet or local Tempo nodes. Defaults to mainnet. */
  chainId?: number
  /** Allowed funding tokens. Replaces the canonical pathUSD and USDC defaults when supplied. */
  inputs?: readonly Address[]
  /** Requested Tempo USD tokens eligible for automatic acquisition. */
  outputs?: readonly Address[]
}>

/**
 * Uses Mppx's atomic canonical Tempo stablecoin DEX path.
 *
 * Slippage comes from machine-fetch `maxSlippageBps`; method-level Mppx auto-swap configuration is
 * unnecessary because the funder supplies credential context immediately before signing.
 */
export function tempoDex(options: TempoDexOptions = {}): Funder {
  const chainId = options.chainId ?? tempo.id
  if (!Number.isSafeInteger(chainId) || chainId <= 0)
    throw new FundingError('Tempo chain ID must be a positive safe integer')
  const tokenIn = Object.freeze(
    (options.inputs ?? [pathUsd, tempoUsdc]).map((token) => getAddress(token)),
  )
  const outputs = Object.freeze(
    (options.outputs ?? [pathUsd, tempoUsdc]).map((token) => getAddress(token)),
  )
  const network = `eip155:${chainId}`
  return Object.freeze({
    name: 'tempo-dex',
    resolve(requirement) {
      if (
        requirement.protocol !== 'mpp' ||
        requirement.method !== 'tempo' ||
        requirement.network !== network ||
        !isAddress(requirement.asset) ||
        !outputs.includes(getAddress(requirement.asset))
      )
        return undefined
      return Object.freeze({
        ...requirement,
        asset: getAddress(requirement.asset),
        currency: 'USD',
        decimals: 6,
      })
    },
    prepare(_requirement, { policy, signal }) {
      signal?.throwIfAborted()
      if (policy.maxFundingSpend)
        throw new FundingError('Tempo DEX funder does not support maxFundingSpend')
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
