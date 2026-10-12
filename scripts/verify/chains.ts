import { base, mainnet, tempo } from 'viem/chains'

const tempoOusd = '0x20c0000000000000000000006a37da5c996874be'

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
    usdc: '0x20C000000000000000000000b9537d11c60E8b50',
  },
  8453: {
    name: 'base',
    chain: base,
    rpc: 'https://mainnet.base.org',
    fallbackRpc: 'https://base-rpc.publicnode.com',
    ousd: '0xb2000000000000000000002feb517dfec7415344',
    usdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  },
  1: {
    name: 'ethereum',
    chain: mainnet,
    rpc: 'https://ethereum.publicnode.com',
    ousd: '0x9f6f3991d525015a6f8caf062c83b62fd3ac4436',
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
