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

/** Allows status-only reconciliation of saved funding, including a lost submission response. */
export function canResumeFunding(input: {
  name: string
  status?: string
  phase?: unknown
  hasOperation: boolean
  authorizationCount: number
  reservationDebits: readonly bigint[]
  sourceDebits: readonly bigint[]
}) {
  if (
    !['mppx-relay-payment', 'x402-relay-payment'].includes(input.name) ||
    !['FAIL', 'RUNNING'].includes(input.status ?? '') ||
    !input.hasOperation ||
    input.authorizationCount !== 0 ||
    !input.sourceDebits.every((amount, index) => amount === input.reservationDebits[index])
  )
    return false
  // The final reservation can precede a broadcast whose response never arrives.
  // This permits only reconciliation; it is never evidence that resubmission is safe.
  if (input.phase === 'submit-source-transaction')
    return input.reservationDebits.length === input.sourceDebits.length + 1
  return (
    ['wait-source-receipt', 'poll-relay-status', 'verify-destination-receipt'].includes(
      String(input.phase),
    ) &&
    input.sourceDebits.length > 0 &&
    input.reservationDebits.length === input.sourceDebits.length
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
