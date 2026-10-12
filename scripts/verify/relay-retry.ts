/**
 * Allows rerunning an unfinished case only when it left no durable evidence of spending. Every
 * signature is preceded by a persisted ledger reservation and every funding submission by a
 * claimed operation, so a case without either (or a source transaction) never signed anything.
 * This holds for any failed phase and for a crashed RUNNING case.
 */
export function canRetryCase(input: {
  status: string | undefined
  hasOperation: boolean
  hasReservation: boolean
  hasTransaction: boolean
}) {
  return (
    input.status !== undefined &&
    input.status !== 'PASS' &&
    !input.hasOperation &&
    !input.hasReservation &&
    !input.hasTransaction
  )
}

/**
 * Allows a run directory only if it already exists or no funded Relay case holds a reservation.
 * A fresh directory would drop the operations and results that guard reconciliation.
 */
export function canUseRunDirectory(input: {
  exists: boolean
  reservedCases: readonly string[]
  fundedCases: readonly string[]
}) {
  return input.exists || !input.reservedCases.some((id) => input.fundedCases.includes(id))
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
