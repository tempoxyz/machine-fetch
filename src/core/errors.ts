/**
 * Stable, machine-readable failure reasons; messages are for people and may change. Minor releases
 * may add codes, so handle unknown codes with a default branch instead of an exhaustive switch.
 */
export type MachineFetchErrorCode =
  /** The payment wrapper was disposed. */
  | 'DISPOSED'
  /** Policy, funder, route, store, or adapter options are invalid, or an API is misused. */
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

/** Where every error code, and what to do about it, is documented. */
const ERRORS_DOCS_URL = 'https://github.com/tempoxyz/machine-fetch#typed-errors'

/** Options shared by every machine-fetch error. */
export type MachineFetchErrorOptions = Readonly<{
  /** The underlying failure. Its message is not copied into this error's message. */
  cause?: unknown
  /** Bounded, safe diagnostic detail appended to the message. */
  details?: string | undefined
  /** Extra context lines rendered between the summary and the hint. */
  metaMessages?: readonly string[] | undefined
}>

/**
 * Base error for machine-fetch failures. Narrow on the class, on `name`, or on `code`, never on
 * the message. `shortMessage` is the one-line summary; `message` adds context, a hint, and a link
 * to the error reference.
 */
export class MachineFetchError extends Error {
  override readonly name: string = 'Errors.BaseError'
  /** Stable failure reason. */
  readonly code: MachineFetchErrorCode
  /** One-line summary, without context, hint, or docs link. */
  readonly shortMessage: string
  /** Bounded diagnostic detail, when the thrower supplied it. */
  readonly details: string | undefined
  /** Extra context lines. */
  readonly metaMessages: readonly string[] | undefined
  /** The next step to resolve the failure. */
  readonly hint: string | undefined
  /** Reference for this error's code. */
  readonly docsUrl: string = ERRORS_DOCS_URL

  constructor(
    shortMessage: string,
    options: MachineFetchErrorOptions &
      Readonly<{ code: MachineFetchErrorCode; hint?: string | undefined }>,
  ) {
    super(
      [
        shortMessage,
        ...(options.metaMessages?.length ? ['', ...options.metaMessages] : []),
        '',
        ...(options.hint ? [`Hint: ${options.hint}`] : []),
        `Docs: ${ERRORS_DOCS_URL}`,
        ...(options.details ? [`Details: ${options.details}`] : []),
      ].join('\n'),
      { cause: options.cause },
    )
    this.code = options.code
    this.shortMessage = shortMessage
    this.details = options.details
    this.metaMessages = options.metaMessages
    this.hint = options.hint
  }

  /** The deepest error in the `cause` chain, starting with this error. */
  walk(): unknown
  /** The first error in the `cause` chain, starting with this error, that `match` accepts. */
  walk(match: (error: unknown) => boolean): unknown
  walk(match?: (error: unknown) => boolean): unknown {
    let error: unknown = this
    for (;;) {
      if (match?.(error)) return error
      const cause = error instanceof Error ? error.cause : undefined
      if (cause === undefined) return match ? undefined : error
      error = cause
    }
  }
}

/** A disposed payment wrapper or x402 binding was called. */
export class DisposedError extends MachineFetchError {
  override readonly name: string = 'MachineFetch.DisposedError'
  declare readonly code: 'DISPOSED'

  constructor(shortMessage: string, options: MachineFetchErrorOptions = {}) {
    super(shortMessage, { ...options, code: 'DISPOSED', hint: 'Create a new client.' })
  }
}

/** Options are invalid, or an API is misused. Raised before any funds move. */
export class InvalidConfigurationError extends MachineFetchError {
  override readonly name: string = 'Errors.InvalidConfigurationError'
  declare readonly code: 'INVALID_CONFIGURATION'

  constructor(shortMessage: string, options: MachineFetchErrorOptions = {}) {
    super(shortMessage, {
      ...options,
      code: 'INVALID_CONFIGURATION',
      hint: 'Fix the options or API usage.',
    })
  }
}

/** Codes raised by {@link PaymentPolicyError}. */
export type PolicyErrorCode = 'INVALID_PAYMENT' | 'LIMIT_EXCEEDED'

/** A payment was rejected by local safety policy before anything was signed or any funds moved. */
export abstract class PaymentPolicyError extends MachineFetchError {
  // Stryker disable next-line StringLiteral: the class is abstract, so every instance overrides it.
  override readonly name: string = 'Policy.PaymentPolicyError'
  declare readonly code: PolicyErrorCode
}

/** The payment challenge is malformed, or a `Money` limit has no token metadata to compare. */
export class InvalidPaymentError extends PaymentPolicyError {
  override readonly name: string = 'Policy.InvalidPaymentError'
  declare readonly code: 'INVALID_PAYMENT'

  constructor(shortMessage: string, options: MachineFetchErrorOptions = {}) {
    super(shortMessage, {
      ...options,
      code: 'INVALID_PAYMENT',
      hint: 'The server sent a challenge that cannot be evaluated; do not pay it.',
    })
  }
}

/** The payment exceeds `maxPayment`, or its asset has no `maxPayment` entry. */
export class LimitExceededError extends PaymentPolicyError {
  override readonly name: string = 'Policy.LimitExceededError'
  declare readonly code: 'LIMIT_EXCEEDED'

  constructor(shortMessage: string, options: MachineFetchErrorOptions = {}) {
    super(shortMessage, {
      ...options,
      code: 'LIMIT_EXCEEDED',
      hint: 'Raise `maxPayment`, or skip the request.',
    })
  }
}

/** Codes raised by {@link FundingError} and its subclasses. */
export type FundingErrorCode =
  | 'FUNDING_FAILED'
  | 'NO_ROUTE'
  | 'INSUFFICIENT_FUNDS'
  | 'RECOVERY_REQUIRED'

const FUNDING_HINTS = {
  FUNDING_FAILED: 'Retry under the same operation ID.',
  NO_ROUTE: 'Add a funder or route for the payment token.',
  INSUFFICIENT_FUNDS: "Top up one of the funder's input tokens.",
  RECOVERY_REQUIRED: 'Reconcile `error.operationId` before retrying.',
} as const satisfies Record<FundingErrorCode, string>

/**
 * A funder could not prepare the required asset, and no funds moved. Custom funders throw it
 * directly; `code` is FUNDING_FAILED unless a subclass sets it.
 */
export class FundingError extends MachineFetchError {
  override readonly name: string = 'Funder.FundingError'
  declare readonly code: FundingErrorCode

  constructor(
    shortMessage: string,
    options: MachineFetchErrorOptions & Readonly<{ code?: FundingErrorCode | undefined }> = {},
  ) {
    const code = options.code ?? 'FUNDING_FAILED'
    super(shortMessage, { ...options, code, hint: FUNDING_HINTS[code] })
  }
}

/** No trusted route could acquire the required asset; `cause` preserves quote failures. */
export class NoRouteError extends FundingError {
  override readonly name: string = 'Funder.NoRouteError'
  declare readonly code: 'NO_ROUTE'

  constructor(shortMessage: string, options: MachineFetchErrorOptions = {}) {
    super(shortMessage, { ...options, code: 'NO_ROUTE' })
  }
}

/** The configured account does not have enough spendable balance. */
export class InsufficientFundsError extends FundingError {
  override readonly name: string = 'Funder.InsufficientFundsError'
  declare readonly code: 'INSUFFICIENT_FUNDS'

  constructor(shortMessage: string, options: MachineFetchErrorOptions = {}) {
    super(shortMessage, { ...options, code: 'INSUFFICIENT_FUNDS' })
  }
}

/** Funding may have moved assets; reconcile `operationId` before retrying under a new one. */
export class FundingRecoveryError extends FundingError {
  override readonly name: string = 'Funder.FundingRecoveryError'
  declare readonly code: 'RECOVERY_REQUIRED'
  /** Identity of the ambiguous funding operation. */
  readonly operationId: string
  /** Provider reference of a submitted operation, when one is known. */
  readonly reference: string | undefined

  constructor(
    operationId: string,
    options: MachineFetchErrorOptions &
      Readonly<{ message?: string | undefined; reference?: string | undefined }> = {},
  ) {
    super(
      options.message ??
        `Funding state is ambiguous; reconcile operation ${operationId} before retrying`,
      { ...options, code: 'RECOVERY_REQUIRED' },
    )
    this.operationId = operationId
    this.reference = options.reference
  }
}

/** An operation store rejected a read or write; never treat this as an absent operation. */
export class OperationStoreError extends MachineFetchError {
  override readonly name: string = 'Errors.OperationStoreError'
  declare readonly code: 'STORE_FAILED'

  constructor(shortMessage: string, options: MachineFetchErrorOptions = {}) {
    super(shortMessage, {
      ...options,
      code: 'STORE_FAILED',
      hint: 'Fix the store, then retry under the same operation ID.',
    })
  }
}

/** {@link MachineFetchError} narrowed by `name`; machine-fetch throws only its subclasses. */
export type BaseErrorType = MachineFetchError & { name: 'Errors.BaseError' }
/** {@link DisposedError} narrowed by `name`. */
export type DisposedErrorType = DisposedError & { name: 'MachineFetch.DisposedError' }
/** {@link InvalidConfigurationError} narrowed by `name`. */
export type InvalidConfigurationErrorType = InvalidConfigurationError & {
  name: 'Errors.InvalidConfigurationError'
}
/** {@link InvalidPaymentError} narrowed by `name`. */
export type InvalidPaymentErrorType = InvalidPaymentError & { name: 'Policy.InvalidPaymentError' }
/** {@link LimitExceededError} narrowed by `name`. */
export type LimitExceededErrorType = LimitExceededError & { name: 'Policy.LimitExceededError' }
/** {@link FundingError} narrowed by `name`; `code` is FUNDING_FAILED. */
export type FundingErrorType = FundingError & {
  name: 'Funder.FundingError'
  code: 'FUNDING_FAILED'
}
/** {@link NoRouteError} narrowed by `name`. */
export type NoRouteErrorType = NoRouteError & { name: 'Funder.NoRouteError' }
/** {@link InsufficientFundsError} narrowed by `name`. */
export type InsufficientFundsErrorType = InsufficientFundsError & {
  name: 'Funder.InsufficientFundsError'
}
/** {@link FundingRecoveryError} narrowed by `name`. */
export type FundingRecoveryErrorType = FundingRecoveryError & {
  name: 'Funder.FundingRecoveryError'
}
/** {@link OperationStoreError} narrowed by `name`. */
export type OperationStoreErrorType = OperationStoreError & { name: 'Errors.OperationStoreError' }

/**
 * Every error machine-fetch raises, discriminated by `name` (or `code`). A paid request can also
 * reject with upstream errors from Fetch, the protocol client, or a funder, so keep a default branch.
 */
export type MachineFetchErrorType =
  | DisposedErrorType
  | InvalidConfigurationErrorType
  | InvalidPaymentErrorType
  | LimitExceededErrorType
  | FundingErrorType
  | NoRouteErrorType
  | InsufficientFundsErrorType
  | FundingRecoveryErrorType
  | OperationStoreErrorType

/**
 * Any other error a call can reject with, such as a Fetch `TypeError` or an upstream protocol
 * error. Narrow known machine-fetch errors first.
 */
export type GlobalErrorType<name extends string = 'Error'> = Error & { name: name }
