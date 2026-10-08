/** Allows a validation-only retry when no durable evidence of submission or spending exists. */
export function canRetryValidation(input: {
  status: string | undefined
  phase?: unknown
  hasOperation: boolean
  hasReservation: boolean
  hasTransaction: boolean
}) {
  return (
    input.status === 'FAIL' &&
    input.phase === 'validate-quote' &&
    !input.hasOperation &&
    !input.hasReservation &&
    !input.hasTransaction
  )
}

/** Recovery is limited to payment cases that stopped before any payment authorization reservation. */
export function canResumeFunding(input: {
  name: string
  status?: string
  phase?: unknown
  reservationDebits: readonly bigint[]
  sourceDebits: readonly bigint[]
}) {
  return (
    ['mppx-relay-payment', 'x402-relay-payment'].includes(input.name) &&
    ['FAIL', 'RUNNING'].includes(input.status ?? '') &&
    ['poll-relay-status', 'verify-destination-receipt'].includes(String(input.phase)) &&
    input.sourceDebits.length > 0 &&
    input.reservationDebits.length === input.sourceDebits.length &&
    input.reservationDebits.every((amount, index) => amount === input.sourceDebits[index])
  )
}

/** Recognizes the legacy single-authorization failure; expiry and chain checks are still required. */
export function canRecoverLegacyAuthorization(input: {
  name: string
  status?: string
  phase?: unknown
  reservationDebits: readonly bigint[]
  sourceDebits: readonly bigint[]
  authorizationCount: number
}) {
  return (
    input.name === 'mppx-relay-payment' &&
    input.status === 'FAIL' &&
    input.phase === 'authorize-payment' &&
    input.authorizationCount === 1 &&
    input.sourceDebits.length > 0 &&
    input.reservationDebits.length === input.sourceDebits.length + 1 &&
    input.reservationDebits.at(-1) === 10000n &&
    input.sourceDebits.every((amount, index) => input.reservationDebits[index] === amount)
  )
}
