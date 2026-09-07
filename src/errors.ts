/** Base error for machine-fetch failures. */
export class MachineFetchError extends Error {
  override readonly name: string = 'MachineFetchError'
}

/** A payment was rejected by local safety policy. */
export class PaymentPolicyError extends MachineFetchError {
  override readonly name: string = 'PaymentPolicyError'
}

/** A payment source could not prepare the required asset. */
export class FundingError extends MachineFetchError {
  override readonly name: string = 'FundingError'
}

/** No trusted route could acquire the required asset. */
export class NoRouteError extends FundingError {
  override readonly name: string = 'NoRouteError'
}

/** The configured account does not have enough spendable balance. */
export class InsufficientFundsError extends FundingError {
  override readonly name: string = 'InsufficientFundsError'
}

/** Relay submission may have moved funds and must be reconciled before retrying. */
export class RelayReconciliationError extends FundingError {
  override readonly name: string = 'RelayReconciliationError'
  readonly operationId: string

  constructor(operationId: string, message?: string) {
    super(message ?? `Relay state is ambiguous; reconcile operation ${operationId} before retrying`)
    this.operationId = operationId
  }
}
