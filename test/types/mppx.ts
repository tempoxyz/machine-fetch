/**
 * Compile-time contracts for the Mppx entry. Every `@ts-expect-error` line must fail to compile.
 */
import { MachineFetch } from 'machine-fetch'
import { MppxFetch } from 'machine-fetch/mppx'
import type { Mppx } from 'mppx/client'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

declare const mppx: Mppx.Mppx
declare const response: Response

// Any Mppx client creates a credential through the extension's policy.
export const credential: Promise<string> = MppxFetch.createCredential(mppx, response, {
  extension: MppxFetch.extension({ maxPayment: { value: '0.25', currency: 'USD' } }),
  operationId: 'attempt-1',
})
// @ts-expect-error the extension is required
MppxFetch.createCredential(mppx, response, {})

// Tempo auto-swap is on by default; it takes a boolean or Viem tokens, never bare addresses.
export const autoSwapOff: MppxFetch.AutoSwap = false
export const autoSwapTokens: MppxFetch.AutoSwap = { tokens: [usdc] }
// @ts-expect-error auto-swap tokens are Viem tokens carrying their chain addresses and currency
export const autoSwapAddress: MppxFetch.AutoSwap = { tokens: [usdc.addresses[base.id]] }
export const autoSwapOptions: MppxFetch.AutoSwapOptions = { autoSwap: false }

// An adapted Mppx client builds the same paid Fetch as any other client.
export const created: MachineFetch.MachineFetch = MachineFetch.create({
  client: MppxFetch.client(mppx),
})
