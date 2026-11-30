/**
 * Compile-time contracts for the Mppx entry. Every `@ts-expect-error` line must fail to compile.
 */
import type { EvmFunder } from 'machine-fetch/evm'
import { MppxFunder } from 'machine-fetch/mppx'
import { Fetch, Mppx, type Spend, type tempo } from 'mppx/client'

declare const funder: EvmFunder.EvmFunder
declare const methods: Mppx.Methods
declare const requirement: Spend.Requirement
declare const context: Spend.Context
declare const zone: NonNullable<NonNullable<Parameters<typeof tempo.charge>[0]>['zone']>

// Machine-fetch funders become one entry of mppx's own funders option.
export const funded: Spend.Funder = MppxFunder.from({ funders: [funder], maxSlippageBps: 50 })
// The annotation names the client: Mppx.create infers a transport type consumers cannot name.
export const mppx: Mppx.Mppx = Mppx.create({ methods, funders: [funded], polyfill: false })
export const fetchPaid = Fetch.from({ methods, funders: [MppxFunder.from({ funders: [funder] })] })
// @ts-expect-error funders are required
MppxFunder.from({})
// @ts-expect-error mppx enforces maxPayment itself, so the funder does not take it
MppxFunder.from({ funders: [funder], maxPayment: { value: '0.25', currency: 'USD' } })
// @ts-expect-error the operation ID is derived per payment, never fixed
MppxFunder.from({ funders: [funder], operationId: 'operation-1' })
// The funder takes the same `zone` as mppx's `tempo.charge`.
export const zoned = MppxFunder.from({ funders: [funder], zone })
// @ts-expect-error a Zone is read from its client's chain
MppxFunder.from({ funders: [funder], zone: { zoneId: 1 } })

// mppx's requirement converts to the one Payment.plan, quote, and requirementKey take.
export const converted = MppxFunder.requirement({ requirement, challenge: context.challenge })
