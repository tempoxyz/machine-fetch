/** Where every error, and what to do about it, is documented. */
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
 * Base error for machine-fetch failures. Narrow with `instanceof` or on the namespaced `name`,
 * never on the message. `shortMessage` is the one-line summary; `message` adds context, a hint,
 * and a link to the error reference.
 */
export class MachineFetchError extends Error {
  override readonly name: string = 'Errors.BaseError'
  /** One-line summary, without context, hint, or docs link. */
  readonly shortMessage: string
  /** Bounded diagnostic detail, when the thrower supplied it. */
  readonly details: string | undefined
  /** Extra context lines. */
  readonly metaMessages: readonly string[] | undefined
  /** The next step to resolve the failure. */
  readonly hint: string | undefined
  /** Reference for every error class. */
  readonly docsUrl: string = ERRORS_DOCS_URL

  constructor(
    shortMessage: string,
    options: MachineFetchErrorOptions & Readonly<{ hint?: string | undefined }> = {},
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

  constructor(shortMessage: string, options: MachineFetchErrorOptions = {}) {
    super(shortMessage, { ...options, hint: 'Create a new client.' })
  }
}

/** Options are invalid, or an API is misused. Raised before any funds move. */
export class InvalidConfigurationError extends MachineFetchError {
  override readonly name: string = 'Errors.InvalidConfigurationError'

  constructor(shortMessage: string, options: MachineFetchErrorOptions = {}) {
    super(shortMessage, { ...options, hint: 'Fix the options or API usage.' })
  }
}

/** A payment was rejected by local safety policy before anything was signed or any funds moved. */
export abstract class PaymentPolicyError extends MachineFetchError {
  // Stryker disable next-line StringLiteral: the class is abstract, so every instance overrides it.
  override readonly name: string = 'Policy.PaymentPolicyError'
}

/** The payment challenge is malformed, or a `Money` limit has no token metadata to compare. */
export class InvalidPaymentError extends PaymentPolicyError {
  override readonly name: string = 'Policy.InvalidPaymentError'

  constructor(shortMessage: string, options: MachineFetchErrorOptions = {}) {
    super(shortMessage, {
      ...options,
      hint: 'The server sent a challenge that cannot be evaluated; do not pay it.',
    })
  }
}

/** The payment exceeds `maxPayment`, or its asset has no `maxPayment` entry. */
export class LimitExceededError extends PaymentPolicyError {
  override readonly name: string = 'Policy.LimitExceededError'

  constructor(shortMessage: string, options: MachineFetchErrorOptions = {}) {
    super(shortMessage, { ...options, hint: 'Raise `maxPayment`, or skip the request.' })
  }
}

/**
 * A funder could not prepare the required asset, and no funds moved. Custom funders throw it
 * directly, optionally with their own `hint`.
 */
export class FundingError extends MachineFetchError {
  override readonly name: string = 'Funder.FundingError'

  constructor(
    shortMessage: string,
    options: MachineFetchErrorOptions & Readonly<{ hint?: string | undefined }> = {},
  ) {
    super(shortMessage, { ...options, hint: options.hint ?? 'Retry under the same operation ID.' })
  }
}

/** No trusted route could acquire the required asset; `cause` preserves quote failures. */
export class NoRouteError extends FundingError {
  override readonly name: string = 'Funder.NoRouteError'

  constructor(shortMessage: string, options: MachineFetchErrorOptions = {}) {
    super(shortMessage, { ...options, hint: 'Add a funder or route for the payment token.' })
  }
}

/** The configured account does not have enough spendable balance. */
export class InsufficientFundsError extends FundingError {
  override readonly name: string = 'Funder.InsufficientFundsError'

  constructor(
    shortMessage: string,
    options: MachineFetchErrorOptions & Readonly<{ hint?: string | undefined }> = {},
  ) {
    super(shortMessage, {
      ...options,
      hint: options.hint ?? "Top up one of the funder's input tokens.",
    })
  }
}

/** The amounts a route refusal reports, in atomic units of `asset` on `network`. */
export type RefusalAmounts = Readonly<{
  /** Network of the debited asset. */
  network: string
  /** The debited asset. */
  asset: string
  /** What funding through the refusing route needs of `asset`, in atomic units. */
  required: bigint
}>

/** Which setting bounds a {@link FundingLimitError}. */
export type FundingLimitSetting = 'maxFundingSpend' | 'spendLimit'

/**
 * Funding would debit more of one asset than a limit allows, so it was refused before anything was
 * signed. With `setting: 'maxFundingSpend'`, a route's quote exceeds that policy ceiling: `required`
 * is its maximum debit of `asset`, fees and gas included, and `limit` the ceiling, zero for an
 * asset with no entry. With `setting: 'spendLimit'`, a Tempo auto-swap input's remaining signer
 * spending limit, `limit`, is below the `required` budget of the swap's approve and pull.
 */
export class FundingLimitError extends FundingError {
  override readonly name: string = 'Funder.FundingLimitError'
  readonly network: string
  readonly asset: string
  readonly required: bigint
  /** The ceiling `required` exceeds, in atomic units of `asset`. */
  readonly limit: bigint
  /**
   * The setting that set `limit`: policy `maxFundingSpend`, or the signer's remaining spending
   * limit that an auto-swap `spendLimit` reader returned, such as an access key's.
   */
  readonly setting: FundingLimitSetting

  constructor(
    amounts: RefusalAmounts &
      Readonly<{ limit: bigint; setting?: FundingLimitSetting | undefined }>,
    options: MachineFetchErrorOptions &
      Readonly<{ message?: string | undefined; hint?: string | undefined }> = {},
  ) {
    const setting = amounts.setting ?? 'maxFundingSpend'
    super(
      options.message ??
        `Funding needs ${amounts.required} atomic units of ${amounts.asset} on ${amounts.network}, above the ${amounts.limit} allowed`,
      {
        ...options,
        hint:
          options.hint ??
          (setting === 'spendLimit'
            ? "Raise the signer's spending limit for `error.asset` to at least `error.required`, or hold the payment token."
            : 'Raise `maxFundingSpend` for `error.asset` to at least `error.required`, or skip the request.'),
      },
    )
    this.network = amounts.network
    this.asset = amounts.asset
    this.required = amounts.required
    this.limit = amounts.limit
    this.setting = setting
  }
}

/**
 * The funding account holds less of the source asset than a route's quote would debit, so the
 * route refused it before signing a transaction that would revert. `required` is the debit the
 * route checked, which includes gas only where the route pays gas in the same asset; `held` is the
 * balance read.
 */
export class SourceBalanceError extends InsufficientFundsError {
  override readonly name: string = 'Funder.SourceBalanceError'
  readonly network: string
  readonly asset: string
  readonly required: bigint
  /** What the funding account holds of `asset`, in atomic units. */
  readonly held: bigint

  constructor(
    amounts: RefusalAmounts & Readonly<{ held: bigint }>,
    options: MachineFetchErrorOptions &
      Readonly<{ message?: string | undefined; hint?: string | undefined }> = {},
  ) {
    super(
      options.message ??
        `Funding needs ${amounts.required} atomic units of ${amounts.asset} on ${amounts.network}; the funding account holds ${amounts.held}`,
      {
        ...options,
        hint:
          options.hint ??
          'Top up the funding account with `error.required - error.held` of `error.asset`, then retry.',
      },
    )
    this.network = amounts.network
    this.asset = amounts.asset
    this.required = amounts.required
    this.held = amounts.held
  }
}

/** A refusal that reports what funding needed. */
export type FundingRefusal = FundingLimitError | SourceBalanceError

/**
 * The refusal needing the least among `error` and its causes, breadth first through `cause` and
 * `AggregateError.errors`; limit refusals win over balance refusals unless `type` narrows them.
 */
export function cheapestRefusal<refusal extends FundingRefusal = FundingRefusal>(
  error: unknown,
  type?: (abstract new (...args: never[]) => refusal) | undefined,
): refusal | undefined {
  const found: FundingRefusal[] = []
  const seen = new Set<unknown>()
  const queue = [error]
  while (queue.length > 0) {
    const current = queue.shift()
    if (!(current instanceof Error) || seen.has(current)) continue
    seen.add(current)
    if (current instanceof FundingLimitError || current instanceof SourceBalanceError)
      found.push(current)
    // Stryker disable next-line ArrayDeclaration: non-Error entries are skipped, so filler changes nothing
    queue.push(current.cause, ...(current instanceof AggregateError ? current.errors : []))
  }
  const least = (candidates: readonly FundingRefusal[]) =>
    candidates.reduce<FundingRefusal | undefined>(
      (best, candidate) => (!best || candidate.required < best.required ? candidate : best),
      undefined,
    )
  if (type) return least(found.filter((refusal) => refusal instanceof type)) as refusal | undefined
  return (least(found.filter((refusal) => refusal instanceof FundingLimitError)) ?? least(found)) as
    | refusal
    | undefined
}

/** Funding may have moved assets; reconcile `operationId` before retrying under a new one. */
export class FundingRecoveryError extends FundingError {
  override readonly name: string = 'Funder.FundingRecoveryError'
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
      { ...options, hint: 'Reconcile `error.operationId` before retrying.' },
    )
    this.operationId = operationId
    this.reference = options.reference
  }
}

/** An operation store rejected a read or write; never treat this as an absent operation. */
export class OperationStoreError extends MachineFetchError {
  override readonly name: string = 'Errors.OperationStoreError'

  constructor(shortMessage: string, options: MachineFetchErrorOptions = {}) {
    super(shortMessage, {
      ...options,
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
/** {@link FundingError} narrowed by `name`. */
export type FundingErrorType = FundingError & { name: 'Funder.FundingError' }
/** {@link NoRouteError} narrowed by `name`. */
export type NoRouteErrorType = NoRouteError & { name: 'Funder.NoRouteError' }
/** {@link InsufficientFundsError} narrowed by `name`. */
export type InsufficientFundsErrorType = InsufficientFundsError & {
  name: 'Funder.InsufficientFundsError'
}
/** {@link FundingLimitError} narrowed by `name`. */
export type FundingLimitErrorType = FundingLimitError & { name: 'Funder.FundingLimitError' }
/** {@link SourceBalanceError} narrowed by `name`. */
export type SourceBalanceErrorType = SourceBalanceError & { name: 'Funder.SourceBalanceError' }
/** {@link FundingRecoveryError} narrowed by `name`. */
export type FundingRecoveryErrorType = FundingRecoveryError & {
  name: 'Funder.FundingRecoveryError'
}
/** {@link OperationStoreError} narrowed by `name`. */
export type OperationStoreErrorType = OperationStoreError & { name: 'Errors.OperationStoreError' }

/**
 * Every error machine-fetch raises, discriminated by `name`. A paid request can also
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
  | FundingLimitErrorType
  | SourceBalanceErrorType
  | FundingRecoveryErrorType
  | OperationStoreErrorType

/**
 * Any other error a call can reject with, such as a Fetch `TypeError` or an upstream protocol
 * error. Narrow known machine-fetch errors first.
 */
export type GlobalErrorType<name extends string = 'Error'> = Error & { name: name }
