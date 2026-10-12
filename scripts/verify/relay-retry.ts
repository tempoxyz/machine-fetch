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
 * Allows a run directory only if it records every funded Relay case that holds a ledger
 * reservation. Cases are recorded as RUNNING before they reserve, so any other directory, including
 * an empty or unrelated one, lacks the operations and results that guard reconciliation and could
 * fund those cases again.
 */
export function canUseRunDirectory(input: {
  recordedCases: readonly string[]
  reservedCases: readonly string[]
  fundedCases: readonly string[]
}) {
  return input.reservedCases.every(
    (id) => !input.fundedCases.includes(id) || input.recordedCases.includes(id),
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
