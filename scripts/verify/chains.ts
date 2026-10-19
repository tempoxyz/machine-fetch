import { type Address, getAddress } from 'viem'
import { base, mainnet, tempo } from 'viem/chains'
import { ousd as core_ousd, usdc as core_usdc, usdce } from 'viem/tokens'

const tempoOusd = core_ousd(4217).address.toLowerCase() as Address

/**
 * Mainnet chains, assets, and RPC endpoints used by the funded runners. Addresses compared
 * against lowercased values must stay lowercase.
 */
export const chains = {
  4217: {
    name: 'tempo',
    chain: tempo.extend({ feeToken: tempoOusd }),
    rpc: 'https://rpc.tempo.xyz',
    ousd: tempoOusd,
    usdc: getAddress(usdce(4217).address),
  },
  8453: {
    name: 'base',
    chain: base,
    rpc: 'https://mainnet.base.org',
    fallbackRpc: 'https://base-rpc.publicnode.com',
    ousd: core_ousd(8453).address.toLowerCase() as Address,
    usdc: core_usdc(8453).address.toLowerCase() as Address,
  },
  1: {
    name: 'ethereum',
    chain: mainnet,
    rpc: 'https://ethereum.publicnode.com',
    ousd: core_ousd(1).address.toLowerCase() as Address,
  },
} as const

/** Chain ID registered in {@link chains}. */
export type ChainId = keyof typeof chains

/** Narrows a numeric chain ID to a registered verification chain. */
export function isChainId(id: number): id is ChainId {
  return Object.hasOwn(chains, id)
}

/** Every registered chain ID. */
export const chainIds = Object.keys(chains).map(Number).filter(isChainId)
