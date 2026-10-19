/**
 * Stable, machine-readable failure reasons; messages are for people and may change. Minor releases
 * may add codes, so handle unknown codes with a default branch instead of an exhaustive switch.
 */
export type MachineFetchErrorCode =
  /** The payment wrapper was disposed. */
  | 'DISPOSED'
  /** Policy, funder, route, or store options are invalid. */
  | 'INVALID_CONFIGURATION'
  /** The payment challenge is malformed or lacks metadata that policy needs. */
  | 'INVALID_PAYMENT'
  /** The payment exceeds `maxPayment`. Funding over `maxFundingSpend` leaves no route: `NO_ROUTE`. */
  | 'LIMIT_EXCEEDED'
  /** Funding failed before any funds could have moved. */
  | 'FUNDING_FAILED'
  /** No trusted route could acquire the payment asset. */
  | 'NO_ROUTE'
  /** The account cannot spend enough of any configured input. */
  | 'INSUFFICIENT_FUNDS'
  /** Funds may have moved; reconcile the operation before retrying. */
  | 'RECOVERY_REQUIRED'
  /** An operation store read or write failed. */
  | 'STORE_FAILED'

/** Base error for machine-fetch failures; branch on `code`, not on the message. */
export class MachineFetchError extends Error {
  override readonly name: string = 'MachineFetchError'
  readonly code: MachineFetchErrorCode

  constructor(
    message: string,
    options: Readonly<{ cause?: unknown; code: MachineFetchErrorCode }>,
  ) {
    super(message, { cause: options.cause })
    this.code = options.code
  }
}

/** Codes raised by {@link PaymentPolicyError}. */
export type PolicyErrorCode = 'INVALID_CONFIGURATION' | 'INVALID_PAYMENT' | 'LIMIT_EXCEEDED'

/** A payment or configuration was rejected by local safety policy before any funds moved. */
export class PaymentPolicyError extends MachineFetchError {
  override readonly name: string = 'PaymentPolicyError'
  declare readonly code: PolicyErrorCode

  constructor(message: string, options: Readonly<{ cause?: unknown; code: PolicyErrorCode }>) {
    super(message, options)
  }
}

/** Codes raised by {@link FundingError} and its subclasses. */
export type FundingErrorCode =
  | 'INVALID_CONFIGURATION'
  | 'FUNDING_FAILED'
  | 'NO_ROUTE'
  | 'INSUFFICIENT_FUNDS'
  | 'RECOVERY_REQUIRED'

/** A funder could not prepare the required asset. `code` defaults to FUNDING_FAILED. */
export class FundingError extends MachineFetchError {
  override readonly name: string = 'FundingError'
  declare readonly code: FundingErrorCode

  constructor(
    message: string,
    options: Readonly<{ cause?: unknown; code?: FundingErrorCode }> = {},
  ) {
    super(message, { cause: options.cause, code: options.code ?? 'FUNDING_FAILED' })
  }
}

/** No trusted route could acquire the required asset; `cause` preserves quote failures. */
export class NoRouteError extends FundingError {
  override readonly name: string = 'NoRouteError'
  declare readonly code: 'NO_ROUTE'

  constructor(message: string, options: Readonly<{ cause?: unknown }> = {}) {
    super(message, { cause: options.cause, code: 'NO_ROUTE' })
  }
}

/** The configured account does not have enough spendable balance. */
export class InsufficientFundsError extends FundingError {
  override readonly name: string = 'InsufficientFundsError'
  declare readonly code: 'INSUFFICIENT_FUNDS'

  constructor(message: string, options: Readonly<{ cause?: unknown }> = {}) {
    super(message, { cause: options.cause, code: 'INSUFFICIENT_FUNDS' })
  }
}

/** Funding may have moved assets; reconcile `operationId` before retrying under a new one. */
export class FundingRecoveryError extends FundingError {
  override readonly name: string = 'FundingRecoveryError'
  declare readonly code: 'RECOVERY_REQUIRED'
  /** Identity of the ambiguous funding operation. */
  readonly operationId: string
  /** Provider reference of a submitted operation, when one is known. */
  readonly reference: string | undefined

  constructor(
    operationId: string,
    options: Readonly<{ cause?: unknown; message?: string; reference?: string }> = {},
  ) {
    super(
      options.message ??
        `Funding state is ambiguous; reconcile operation ${operationId} before retrying`,
      { cause: options.cause, code: 'RECOVERY_REQUIRED' },
    )
    this.operationId = operationId
    this.reference = options.reference
  }
}

/** An operation store rejected a read or write; never treat this as an absent operation. */
export class OperationStoreError extends MachineFetchError {
  override readonly name: string = 'OperationStoreError'
  declare readonly code: 'STORE_FAILED'

  constructor(message: string, options: Readonly<{ cause?: unknown }> = {}) {
    super(message, { cause: options.cause, code: 'STORE_FAILED' })
  }
}
