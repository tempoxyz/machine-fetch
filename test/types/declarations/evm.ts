/**
 * Declaration-emit contract: a consumer exporting values it built from machine-fetch/evm with inferred types.
 * `pnpm check:package` emits declarations, so a type the entry does not name fails (TS2742).
 */
import { EvmFunder, EvmRoute } from 'machine-fetch/evm'

declare const options: EvmFunder.create.Options
declare const route: EvmRoute.EvmRoute

export const funder = EvmFunder.create(options)
export const checked = EvmRoute.from(route)
