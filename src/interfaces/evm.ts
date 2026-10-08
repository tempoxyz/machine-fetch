import type { Account, Address, Chain, Client, Transport } from 'viem'

/** Viem client shape accepted by EVM funders and routes. */
export type EvmClient = Client<Transport, Chain | undefined, Account | undefined>

/** Chain-specific token metadata resolved from a Viem token definition. */
export type EvmToken = Readonly<{
  address: Address
  decimals: number
  currency?: string | undefined
  name?: string | undefined
  symbol?: string | undefined
}>

/** Canonical metadata for one account-held EVM asset used by a relay route. */
export type EvmAccount = Readonly<{
  account: Address
  asset: Address
  chainId: number
  currency: string
  decimals: number
  network: `eip155:${number}`
}>
