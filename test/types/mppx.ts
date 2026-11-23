/**
 * Compile-time contracts for the Mppx entry. Every `@ts-expect-error` line must fail to compile.
 */
import { MachineFetch } from 'machine-fetch'
import { MppxFetch } from 'machine-fetch/mppx'
import type { Challenge } from 'mppx'
import type { Mppx } from 'mppx/client'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

declare const mppx: Mppx.Mppx
declare const challenge: Challenge.Challenge

// A host that drives mppx itself gates each challenge through the extension before signing.
export const prepared: Promise<MppxFetch.Preparation | undefined> = Promise.resolve(
  MppxFetch.extension({ maxPayment: { value: '0.25', currency: 'USD' } }).preparePayment({
    challenge,
    operationId: 'attempt-1',
  }),
)
// @ts-expect-error the challenge is required
MppxFetch.extension().preparePayment({})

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
