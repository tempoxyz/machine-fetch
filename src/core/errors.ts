/** Base error for machine-fetch failures. */
export class MachineFetchError extends Error {
  override readonly name: string = 'MachineFetchError'
}

/** A payment was rejected by local safety policy. */
export class PaymentPolicyError extends MachineFetchError {
  override readonly name: string = 'PaymentPolicyError'
}

/** A funder could not prepare the required asset. */
export class FundingError extends MachineFetchError {
  override readonly name: string = 'FundingError'
}

/** No trusted route could acquire the required asset; `cause` preserves quote failures. */
export class NoRouteError extends FundingError {
  override readonly name: string = 'NoRouteError'
}

/** The configured account does not have enough spendable balance. */
export class InsufficientFundsError extends FundingError {
  override readonly name: string = 'InsufficientFundsError'
}

/** An operation store rejected a read or write; never treat this as an absent operation. */
export class OperationStoreError extends MachineFetchError {
  override readonly name: string = 'OperationStoreError'
}

/** Relay submission may have moved funds and must be reconciled before retrying. */
export class CrossChainRecoveryError extends FundingError {
  override readonly name: string = 'CrossChainRecoveryError'
  /** Identity of the ambiguous funding operation; reconcile it before submitting another. */
  readonly operationId: string

  constructor(operationId: string, options: Readonly<{ cause?: unknown; message?: string }> = {}) {
    super(
      options.message ??
        `Relay state is ambiguous; reconcile operation ${operationId} before retrying`,
      { cause: options.cause },
    )
    this.operationId = operationId
  }
}
