// Type-only, so the funder module that raises it is not loaded with every error.
import type { OperationMismatchErrorType } from '../funders/cross-chain.js'
import { version } from '../version.js'

/** The generated API reference, which documents every error class under its own heading. */
const docsBaseUrl = 'https://github.com/tempoxyz/machine-fetch/blob/main/docs/API.md'

/**
 * The API reference anchor of the error class named `name`, as `scripts/docs/api.mjs` renders its
 * heading `class <Module>.<Class>`: lowercase, without dots.
 */
export function docsPath(name: string): string {
  return `#class-${name.toLowerCase().replace(/[^\w-]/g, '')}`
}

/** Options shared by every machine-fetch error. */
export type ErrorOptions = Readonly<{
  /** The underlying failure. Its message is not copied into this error's message. */
  cause?: unknown
  /** Bounded, safe diagnostic detail appended to the message. */
  details?: string | undefined
  /** Extra context lines rendered between the summary and the hint. */
  metaMessages?: readonly string[] | undefined
}>

/** The `name` of every error machine-fetch raises. */
export type ErrorName =
  | 'Errors.BaseError'
  | 'Errors.InvalidConfigurationError'
  | 'Errors.OperationStoreError'
  | 'MachineFetch.DisposedError'
  | 'Policy.InvalidPaymentError'
  | 'Policy.LimitExceededError'
  | 'Funder.FundingError'
  | 'Funder.NoRouteError'
  | 'Funder.InsufficientFundsError'
  | 'Funder.SourceBalanceError'
  | 'Funder.FundingLimitError'
  | 'Funder.FundingRecoveryError'
  | 'CrossChainFunder.OperationMismatchError'

/**
 * Base error for machine-fetch failures. Narrow with `instanceof` or on the namespaced `name`,
 * never on the message. `shortMessage` is the one-line summary; `message` adds context, a hint,
 * details, a link to the error's reference, and the machine-fetch version.
 */
export class BaseError extends Error {
  /** Every subclass's literal `name`; a `BaseError` itself is `'Errors.BaseError'`. */
  override readonly name: ErrorName = 'Errors.BaseError'
  /** One-line summary, without context, hint, or docs link. */
  readonly shortMessage: string
  /** Bounded diagnostic detail, when the thrower supplied it. */
  readonly details: string | undefined
  /** Extra context lines. */
  readonly metaMessages: readonly string[] | undefined
  /** The next step to resolve the failure. */
  readonly hint: string | undefined
  /** Reference for this error class in the API reference. */
  readonly docsUrl: string
  /** The machine-fetch version that raised the error. */
  readonly version: string = `machine-fetch@${version}`

  constructor(
    shortMessage: string,
    options: ErrorOptions &
      Readonly<{
        /** The next step to resolve the failure; a subclass supplies its own. */
        hint?: string | undefined
        /**
         * Anchor of the error's API reference heading, such as `#class-fundernorouteerror`; a
         * subclass supplies its own.
         */
        docsPath?: string | undefined
      }> = {},
  ) {
    const docsUrl = `${docsBaseUrl}${options.docsPath ?? docsPath('Errors.BaseError')}`
    super(
      [
        shortMessage,
        ...(options.metaMessages?.length ? ['', ...options.metaMessages] : []),
        '',
        ...(options.hint ? [`Hint: ${options.hint}`] : []),
        ...(options.details ? [`Details: ${options.details}`] : []),
        `Docs: ${docsUrl}`,
        `Version: machine-fetch@${version}`,
      ].join('\n'),
      { cause: options.cause },
    )
    this.shortMessage = shortMessage
    this.details = options.details
    this.metaMessages = options.metaMessages
    this.hint = options.hint
    this.docsUrl = docsUrl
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
export class DisposedError extends BaseError {
  /** The error's literal name, for narrowing without `instanceof`. */
  override readonly name = 'MachineFetch.DisposedError' as const

  constructor(shortMessage: string, options: ErrorOptions = {}) {
    super(shortMessage, {
      ...options,
      docsPath: docsPath('MachineFetch.DisposedError'),
      hint: 'Create a new client.',
    })
  }
}

/** Options are invalid, or an API is misused. Raised before any funds move. */
export class InvalidConfigurationError extends BaseError {
  /** The error's literal name, for narrowing without `instanceof`. */
  override readonly name = 'Errors.InvalidConfigurationError' as const

  constructor(shortMessage: string, options: ErrorOptions = {}) {
    super(shortMessage, {
      ...options,
      docsPath: docsPath('Errors.InvalidConfigurationError'),
      hint: 'Fix the options or API usage.',
    })
  }
}

/** A payment was rejected by local safety policy before anything was signed or any funds moved. */
export abstract class PaymentPolicyError extends BaseError {
  /** Each subclass's literal `name`. */
  abstract override readonly name: 'Policy.InvalidPaymentError' | 'Policy.LimitExceededError'
}

/** The payment challenge is malformed, or a `Money` limit has no token metadata to compare. */
export class InvalidPaymentError extends PaymentPolicyError {
  /** The error's literal name, for narrowing without `instanceof`. */
  override readonly name = 'Policy.InvalidPaymentError' as const

  constructor(shortMessage: string, options: ErrorOptions = {}) {
    super(shortMessage, {
      ...options,
      docsPath: docsPath('Policy.InvalidPaymentError'),
      hint: 'The server sent a challenge that cannot be evaluated; do not pay it.',
    })
  }
}

/**
 * The payment exceeds `maxPayment` or a budget, its asset has no `maxPayment` entry, or its
 * operation already paid. The `hint` names the limit to change.
 */
export class LimitExceededError extends PaymentPolicyError {
  /** The error's literal name, for narrowing without `instanceof`. */
  override readonly name = 'Policy.LimitExceededError' as const

  constructor(
    shortMessage: string,
    options: ErrorOptions &
      Readonly<{
        /** The next step, for a limit other than `maxPayment`. @default 'Raise `maxPayment`, or skip the request.' */
        hint?: string | undefined
      }> = {},
  ) {
    super(shortMessage, {
      ...options,
      docsPath: docsPath('Policy.LimitExceededError'),
      hint: options.hint ?? 'Raise `maxPayment`, or skip the request.',
    })
  }
}

/**
 * A funder could not prepare the required asset, and no funds moved. Custom funders throw it
 * directly, optionally with their own `hint`.
 */
export class FundingError extends BaseError {
  /** `'Funder.FundingError'`, or a subclass's literal `name`. */
  override readonly name:
    | 'Funder.FundingError'
    | 'Funder.NoRouteError'
    | 'Funder.InsufficientFundsError'
    | 'Funder.SourceBalanceError'
    | 'Funder.FundingLimitError'
    | 'Funder.FundingRecoveryError' = 'Funder.FundingError'

  constructor(
    shortMessage: string,
    options: ErrorOptions &
      Readonly<{
        /** The next step to resolve the failure; a subclass supplies its own. */
        hint?: string | undefined
        /**
         * Anchor of the error's API reference heading, such as `#class-fundernorouteerror`; a
         * subclass supplies its own.
         */
        docsPath?: string | undefined
      }> = {},
  ) {
    super(shortMessage, {
      ...options,
      docsPath: options.docsPath ?? docsPath('Funder.FundingError'),
      hint: options.hint ?? 'Retry under the same operation ID.',
    })
  }
}

/**
 * A built-in route refused a submission before it signed, saved, or broadcast anything, so the
 * funder can release the claim. Internal: no entry point exports it, and the funder reports it as
 * a plain FundingError.
 */
export class UnsubmittedError extends FundingError {}

/** No trusted route could acquire the required asset; `cause` preserves quote failures. */
export class NoRouteError extends FundingError {
  /** The error's literal name, for narrowing without `instanceof`. */
  override readonly name = 'Funder.NoRouteError' as const

  constructor(shortMessage: string, options: ErrorOptions = {}) {
    super(shortMessage, {
      ...options,
      docsPath: docsPath('Funder.NoRouteError'),
      hint: 'Add a funder or route for the payment token.',
    })
  }
}

/** The configured account does not have enough spendable balance. */
export class InsufficientFundsError extends FundingError {
  /** `'Funder.InsufficientFundsError'`, or `'Funder.SourceBalanceError'` for that subclass. */
  override readonly name: 'Funder.InsufficientFundsError' | 'Funder.SourceBalanceError' =
    'Funder.InsufficientFundsError'

  constructor(
    shortMessage: string,
    options: ErrorOptions &
      Readonly<{
        /** The next step to resolve the failure; a subclass supplies its own. */
        hint?: string | undefined
        /**
         * Anchor of the error's API reference heading, such as `#class-fundernorouteerror`; a
         * subclass supplies its own.
         */
        docsPath?: string | undefined
      }> = {},
  ) {
    super(shortMessage, {
      ...options,
      docsPath: options.docsPath ?? docsPath('Funder.InsufficientFundsError'),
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
 * asset with no entry. With `setting: 'spendLimit'`, a route's `spendLimit` reader returned a
 * remaining signer spending limit for the source asset, `limit`, below the `required` budget of
 * the route's approvals and pulls of its input.
 */
export class FundingLimitError extends FundingError {
  /** The error's literal name, for narrowing without `instanceof`. */
  override readonly name = 'Funder.FundingLimitError' as const
  /** Network of the debited asset. */
  readonly network: string
  /** The debited asset. */
  readonly asset: string
  /** What funding through the refusing route needs of `asset`, in atomic units. */
  readonly required: bigint
  /** The ceiling `required` exceeds, in atomic units of `asset`. */
  readonly limit: bigint
  /**
   * The setting that set `limit`: policy `maxFundingSpend`, or the signer's remaining spending
   * limit that a route's `spendLimit` reader returned, such as an access key's.
   */
  readonly setting: FundingLimitSetting

  constructor(
    amounts: RefusalAmounts &
      Readonly<{
        limit: bigint
        /**
         * The setting that set `limit`.
         * @default 'maxFundingSpend'
         */
        setting?: FundingLimitSetting | undefined
      }>,
    options: ErrorOptions &
      Readonly<{ message?: string | undefined; hint?: string | undefined }> = {},
  ) {
    const setting = amounts.setting ?? 'maxFundingSpend'
    super(
      options.message ??
        `Funding needs ${amounts.required} atomic units of ${amounts.asset} on ${amounts.network}, above the ${amounts.limit} allowed`,
      {
        ...options,
        docsPath: docsPath('Funder.FundingLimitError'),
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
  /** The error's literal name, for narrowing without `instanceof`. */
  override readonly name = 'Funder.SourceBalanceError' as const
  /** Network of the debited asset. */
  readonly network: string
  /** The debited asset. */
  readonly asset: string
  /** What funding through the refusing route needs of `asset`, in atomic units. */
  readonly required: bigint
  /** What the funding account holds of `asset`, in atomic units. */
  readonly held: bigint

  constructor(
    amounts: RefusalAmounts & Readonly<{ held: bigint }>,
    options: ErrorOptions &
      Readonly<{ message?: string | undefined; hint?: string | undefined }> = {},
  ) {
    super(
      options.message ??
        `Funding needs ${amounts.required} atomic units of ${amounts.asset} on ${amounts.network}; the funding account holds ${amounts.held}`,
      {
        ...options,
        docsPath: docsPath('Funder.SourceBalanceError'),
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

/** Funding may have moved assets; reconcile `operationId` before retrying under a new one. */
export class FundingRecoveryError extends FundingError {
  /** The error's literal name, for narrowing without `instanceof`. */
  override readonly name = 'Funder.FundingRecoveryError' as const
  /** Identity of the ambiguous funding operation. */
  readonly operationId: string
  /** Provider reference of a submitted operation, when one is known. */
  readonly reference: string | undefined

  constructor(
    operationId: string,
    options: ErrorOptions &
      Readonly<{ message?: string | undefined; reference?: string | undefined }> = {},
  ) {
    super(
      options.message ??
        `Funding state is ambiguous; reconcile operation ${operationId} before retrying`,
      {
        ...options,
        docsPath: docsPath('Funder.FundingRecoveryError'),
        hint: 'Reconcile `error.operationId` before retrying.',
      },
    )
    this.operationId = operationId
    this.reference = options.reference
  }
}

/** An operation store rejected a read or write; never treat this as an absent operation. */
export class OperationStoreError extends BaseError {
  /** The error's literal name, for narrowing without `instanceof`. */
  override readonly name = 'Errors.OperationStoreError' as const

  constructor(shortMessage: string, options: ErrorOptions = {}) {
    super(shortMessage, {
      ...options,
      docsPath: docsPath('Errors.OperationStoreError'),
      hint: 'Fix the store, then retry under the same operation ID.',
    })
  }
}

/** {@link BaseError} narrowed by `name`; machine-fetch throws only its subclasses. */
export type BaseErrorType = BaseError & { name: 'Errors.BaseError' }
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
export type ErrorType =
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
  | OperationMismatchErrorType

/**
 * Any other error a call can reject with, such as a Fetch `TypeError` or an upstream protocol
 * error. Narrow known machine-fetch errors first.
 */
export type GlobalErrorType<name extends string = 'Error'> = Error & { name: name }
