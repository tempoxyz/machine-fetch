/**
 * Declaration-emit contract: a consumer exporting values it built from machine-fetch/privy with inferred types.
 * `pnpm check:package` emits declarations, so a type the entry does not name fails (TS2742).
 */
import { PrivyRoute } from 'machine-fetch/privy'

declare const options: PrivyRoute.Options

export const evm = PrivyRoute.evm(options)
export const crossChain = PrivyRoute.crossChain(options)
