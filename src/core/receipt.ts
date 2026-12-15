import type { AcquiredReceipt, AvailableReceipt } from '../interfaces/funder.js'
import type { PaymentReceipt } from '../interfaces/payment.js'
import { isRecord } from './validate.js'

/** Longest receipt header decoded; a receipt is a small JSON object. */
const maxReceiptHeaderLength = 8_192

const transactionHashPattern = /^0x[\da-fA-F]{64}$/

/**
 * Decodes the protocol receipt a paid response carries: an MPP `Payment-Receipt` header (base64url
 * JSON whose `status` is `success`) or an x402 `PAYMENT-RESPONSE` header (base64 JSON whose
 * `success` is true). MPP wins when both are present. Plain decoding keeps the root entry free of
 * protocol SDKs; a missing, oversized, malformed, or unsuccessful receipt yields undefined.
 */
export function readReceipt(response: Response): PaymentReceipt | undefined {
  const mpp = decodeHeader(response.headers.get('Payment-Receipt'))
  if (mpp) return mpp.status === 'success' ? receipt('mpp', mpp.reference, mpp) : undefined
  const x402 = decodeHeader(response.headers.get('PAYMENT-RESPONSE'))
  if (x402?.success === true) return receipt('x402', x402.transaction, x402)
  return undefined
}

function receipt(
  protocol: PaymentReceipt['protocol'],
  reference: unknown,
  raw: Readonly<Record<string, unknown>>,
): PaymentReceipt {
  const known = typeof reference === 'string' && reference !== '' ? reference : undefined
  return Object.freeze({
    protocol,
    ...(known === undefined
      ? {}
      : {
          reference: known,
          ...(transactionHashPattern.test(known)
            ? { transactionHash: known as `0x${string}` }
            : {}),
        }),
    raw: Object.freeze(raw),
  })
}

/** Base64 or base64url JSON object, or undefined. */
function decodeHeader(value: string | null): Readonly<Record<string, unknown>> | undefined {
  if (value === null || value.length > maxReceiptHeaderLength) return undefined
  try {
    // atob ignores ASCII whitespace, so surrounding whitespace needs no trimming.
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'))
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    const decoded: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (isRecord(decoded)) return decoded
  } catch {
    // Malformed base64, UTF-8, or JSON carries no receipt.
  }
  return undefined
}

/** Receipt for a payment asset that was already held. */
export function availableReceipt(network: string, asset: string, amount: bigint): AvailableReceipt {
  return Object.freeze({ status: 'available', network, asset, amount })
}

/** Receipt for an acquisition; `input.amount` appears only when actual spend was reported. */
export function acquiredReceipt(
  acquisition: Readonly<{
    route: string
    input: Readonly<{
      network: string
      asset: string
      quotedAmount: bigint
      amount?: bigint | undefined
    }>
    output: Readonly<{ network: string; asset: string; amount: bigint }>
    reference?: string | undefined
  }>,
): AcquiredReceipt {
  const { input, output } = acquisition
  return Object.freeze({
    status: 'acquired',
    route: acquisition.route,
    input: Object.freeze({
      network: input.network,
      asset: input.asset,
      quotedAmount: input.quotedAmount,
      ...(input.amount !== undefined ? { amount: input.amount } : {}),
    }),
    output: Object.freeze({ network: output.network, asset: output.asset, amount: output.amount }),
    ...(acquisition.reference ? { reference: acquisition.reference } : {}),
  })
}
