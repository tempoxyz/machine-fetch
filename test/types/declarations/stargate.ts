/**
 * Declaration-emit contract: a consumer exporting values it built from machine-fetch/stargate with inferred types.
 * `pnpm check:package` emits declarations, so a type the entry does not name fails (TS2742).
 */
import { StargateRoute } from 'machine-fetch/stargate'

declare const options: StargateRoute.create.Options

export const route = StargateRoute.create(options)
export const preset = StargateRoute.tempoUsdce
