/**
 * Compile-time contracts for the Mppx entry. Every `@ts-expect-error` line must fail to compile.
 */
import { MppxFetch } from 'machine-fetch/mppx'
import type { Mppx } from 'mppx/client'

declare const mppx: Mppx.Mppx
declare const response: Response

// Any Mppx client creates a credential through the extension's policy.
export const credential: Promise<string> = MppxFetch.createCredential(mppx, response, {
  extension: MppxFetch.extension({ maxPayment: { amount: '0.25', currency: 'USD' } }),
  operationId: 'attempt-1',
})
// @ts-expect-error the extension is required
MppxFetch.createCredential(mppx, response, {})
