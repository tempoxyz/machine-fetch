/**
 * Declaration-emit contract: a consumer exporting values it built from machine-fetch/cross-chain with inferred types.
 * `pnpm check:package` emits declarations, so a type the entry does not name fails (TS2742).
 */
import { CrossChainFunder } from 'machine-fetch/cross-chain'

declare const options: CrossChainFunder.create.Options

export const funder = CrossChainFunder.create(options)
