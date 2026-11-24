/**
 * Declaration-emit contract: a consumer exporting values it built from machine-fetch/mppx with inferred types.
 * `pnpm check:package` emits declarations, so a type the entry does not name fails (TS2742).
 */
import type { EvmFunder } from 'machine-fetch/evm'
import { MppxFunder } from 'machine-fetch/mppx'
import type { Spend } from 'mppx/client'

declare const funder: EvmFunder.EvmFunder
declare const requirement: Spend.Requirement
declare const context: Spend.Context

export const funded = MppxFunder.from({ funders: [funder] })
export const converted = MppxFunder.requirement({ requirement, challenge: context.challenge })
