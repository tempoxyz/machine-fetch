/**
 * Declaration-emit contract: a consumer exporting values it built from machine-fetch/relay with inferred types.
 * `pnpm check:package` emits declarations, so a type the entry does not name fails (TS2742).
 */
import { RelayProtocolRoute } from 'machine-fetch/relay'

declare const options: RelayProtocolRoute.create.Options

export const route = RelayProtocolRoute.create(options)
