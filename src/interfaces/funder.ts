import type { PaymentContext, PaymentRequirement } from './payment.js'
import type { AssetAmount, PaymentPolicy } from './policy.js'

/** Evidence that the payment asset was already held. */
export type AvailableReceipt = Readonly<{
  status: 'available'
  /** Network holding the payment asset. */
  network: string
  asset: string
  /** Atomic payment amount confirmed available. */
  amount: bigint
}>

/** Evidence that the payment asset was acquired; not proof of payment settlement. */
export type AcquiredReceipt = Readonly<{
  status: 'acquired'
  /** Route that performed the acquisition. */
  route: string
  /** Funding asset spent. */
  input: Readonly<{
    network: string
    asset: string
    /** Quoted input that selected the route, in atomic units. */
    quotedAmount: bigint
    /** Actual input reported by the route or provider; absent when only the quote is known. */
    amount?: bigint | undefined
  }>
  /** Payment asset acquired; `amount` is the acquired shortfall in atomic units. */
  output: Readonly<{ network: string; asset: string; amount: bigint }>
  /** Source-specific transaction or completion reference. */
  reference?: string | undefined
}>

/** Evidence that a payment asset was already available or acquired. */
export type FundingReceipt = AvailableReceipt | AcquiredReceipt

/**
 * Data returned after a funder prepares a selected payment. `context` is credential context for
 * the protocol adapter; its type is fixed by the adapter's {@link PaymentClient} parameter.
 */
export type PaymentPreparation<context = never> = Readonly<{
  context?: context | undefined
  /** Optional funding evidence; does not establish final payment settlement. */
  funding?: FundingReceipt | undefined
}>

/** Context available while a funder prepares funds. */
export type FundContext = PaymentContext &
  Readonly<{
    /**
     * Validated policy, with the funding defaults applied, that custom funders are responsible for
     * enforcing.
     */
    policy: PaymentPolicy &
      Readonly<{ sameCurrencyOnly: boolean; maxSlippageBps: number; deadlineMs: number }>
  }>

/** Context available while a funder quotes; quoting claims no operation and moves no funds. */
export type QuoteContext = Omit<FundContext, 'operationId'>

/**
 * A funder's estimate of what funding one payment would cost, without moving funds. Amounts are
 * what funding debits on top of the payment itself.
 */
export type FundingQuote = Readonly<{
  /** Route that would fund the payment, or the funder's name when it has a single route. */
  route: string
  /**
   * Most of each asset funding may debit, fees and gas included, in atomic units; empty when the
   * payment asset is already held.
   */
  maxDebit: readonly AssetAmount[]
  /** Fees and gas, already included in `maxDebit`, itemized per asset. @default [] */
  fees?: readonly AssetAmount[] | undefined
  /** When the quote stops being valid, in milliseconds since the Unix epoch; unset never expires. */
  expiresAt?: number | undefined
}>

/** Requirement fields a funder can vouch for from integrator configuration. */
export type TrustedField = 'currency' | 'decimals'

/**
 * A funder's resolved requirement and the fields it vouches for. Policy compares a currency
 * `maxPayment` only with `currency` and `decimals` listed in `trusted`, so a server that sends a
 * wrong currency or understates decimals cannot shrink the payment it is checked against.
 */
export type FunderResolution = Readonly<{
  /** The selected payment, with any missing metadata filled in. */
  requirement: PaymentRequirement
  /** Fields whose values come from integrator configuration, not from the server. */
  trusted: readonly TrustedField[]
}>

/**
 * Resolves payment metadata and makes the requested asset available. `context` is the credential
 * context type it may return; the default `never` fits every payment client.
 */
export type Funder<context = never> = Readonly<{
  /** Stable funder name used for identification and observability. */
  name: string
  /** Declares that preparation enforces every configured `maxFundingSpend` ceiling. */
  enforcesFundingSpend?: boolean | undefined
  /**
   * Funding deadline in milliseconds, an integer from 1 to 86400000, that this funder receives in
   * `context.policy.deadlineMs` when policy leaves `deadlineMs` unset. An explicit policy
   * deadline always wins. Declare it when funding routinely outlasts the policy default, as
   * cross-chain delivery does.
   * @default the policy default, 30000
   */
  defaultDeadlineMs?: number | undefined
  /**
   * Return undefined to decline, or enrich missing metadata while preserving the selected payment.
   * Funders are tried in order; omitting resolve makes this funder a catch-all.
   *
   * A bare requirement vouches for nothing. Return a {@link FunderResolution} listing the fields in
   * `trusted` whose values come from integrator configuration, such as a configured token's
   * `decimals`; a currency `maxPayment` is enforced only when both `currency` and `decimals`
   * are trusted. Never list a field whose value the server sent.
   */
  resolve?:
    | ((
        requirement: PaymentRequirement,
      ) =>
        | PaymentRequirement
        | FunderResolution
        | undefined
        | Promise<PaymentRequirement | FunderResolution | undefined>)
    | undefined
  /**
   * Quotes how the funder would fund `requirement`, one entry per viable route in its preference
   * order, without claiming an operation or moving funds. Return an empty list when no route
   * applies. Omitting it makes `Payment.quote` return no quotes for this funder.
   */
  quote?:
    | ((
        requirement: PaymentRequirement,
        context: QuoteContext,
      ) => readonly FundingQuote[] | Promise<readonly FundingQuote[]>)
    | undefined
  /**
   * Called only for the first matching funder, after policy validation.
   * Ensure the requested balance or return adapter context; rejection aborts credential creation.
   */
  prepare(
    requirement: PaymentRequirement,
    context: FundContext,
  ): PaymentPreparation<context> | undefined | Promise<PaymentPreparation<context> | undefined>
}>

/**
 * A selected payment after metadata resolution and policy validation. Only plans returned by
 * `Payment.plan` can be funded; copies and hand-built plans are rejected.
 */
export type PaymentPlan<context = never> = Readonly<{
  requirement: PaymentRequirement
  policy: FundContext['policy']
  /** The first matching funder; absent when the payment proceeds directly. */
  funder?: Funder<context> | undefined
  /** Requirement fields the matching funder vouched for from integrator configuration. */
  trusted: readonly TrustedField[]
}>

/** A {@link FundingQuote} that passed policy, labeled with the funder that gave it. */
export type PaymentQuote = FundingQuote & Readonly<{ funder: string }>
