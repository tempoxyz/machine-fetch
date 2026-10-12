import type { PaymentRequirement } from '../interfaces/payment.js'

/** The abort signal governing a Fetch call; an explicit `init.signal: null` opts out. */
export function requestSignal(
  input: RequestInfo | URL,
  init?: RequestInit,
): AbortSignal | undefined {
  if (init?.signal === null) return undefined
  return init?.signal ?? (input instanceof Request ? input.signal : undefined)
}

/** Fields shared by official and Mppx-translated x402 payment requirements. */
type X402Selection = Readonly<{
  scheme: string
  network: string
  asset: string
  amount: string
  payTo: string
  extra?: Readonly<Record<string, unknown>> | undefined
}>

/** Converts a selected x402 requirement to the common model, identically for every adapter. */
export function x402PaymentRequirement(
  selection: X402Selection,
  resource: string,
  x402Version: number,
): PaymentRequirement {
  return {
    protocol: 'x402',
    method: selection.scheme,
    intent: 'charge',
    network: selection.network,
    asset: selection.asset,
    amount: BigInt(selection.amount),
    recipient: selection.payTo,
    resource,
    metadata: { extra: selection.extra, x402Version },
  }
}
