import type { MaybePromise } from './common.js'
import type { PaymentRequirement } from './payment.js'
import type { ResolvedPaymentPolicy } from './policy.js'

/** Evidence that a payment asset was already available or acquired. */
export type FundingReceipt = Readonly<{
  /** Route used for acquisition, when funds were not already available. */
  route?: string
  /** Whether the payment asset was already available or was acquired. */
  status: 'available' | 'acquired'
  /** Network holding the prepared payment asset. */
  network: string
  /** Funding asset spent, when acquisition was necessary. */
  assetIn?: string
  /** Provider estimate used for route selection when actual spend is reported separately. */
  estimatedAmountIn?: bigint
  /** Input amount reported by the source, in atomic units of assetIn; may be the quote amount. */
  amountIn?: bigint
  /** Prepared payment asset. */
  assetOut: string
  /** Atomic output amount; included acquisition funders report the acquired shortfall. */
  amountOut: bigint
  /** Source-specific transaction or completion reference; not proof of payment settlement. */
  reference?: string
}>

/** Data returned after a funder prepares a selected payment. */
export type PaymentPreparation = Readonly<{
  /** Opaque credential context for the protocol adapter. The official x402 adapter rejects it. */
  context?: unknown
  /** Optional funding evidence; does not establish final payment settlement. */
  funding?: FundingReceipt
}>

/** Context available while a funder prepares funds. */
export type FundContext = Readonly<{
  /** Validated funding controls that custom funders are responsible for enforcing. */
  policy: ResolvedPaymentPolicy
  signal?: AbortSignal
}>

/** Resolves payment metadata and makes the requested asset available. */
export type Funder = Readonly<{
  /** Stable funder name used for identification and observability. */
  name: string
  /** Declares that preparation enforces every configured funding spend ceiling. */
  supportsFundingSpend?: true
  /**
   * Return undefined to decline, or enrich missing metadata while preserving the selected payment.
   * Funders are tried in order; omitting resolve makes this funder a catch-all.
   */
  resolve?(requirement: PaymentRequirement): MaybePromise<PaymentRequirement | undefined>
  /**
   * Called only for the first matching funder, after policy validation.
   * Ensure the requested balance or return adapter context; rejection aborts credential creation.
   */
  prepare(
    requirement: PaymentRequirement,
    context: FundContext,
  ): MaybePromise<PaymentPreparation | undefined>
}>

/** A selected payment after metadata resolution and policy validation. */
export type PaymentPlan =
  | Readonly<{
      kind: 'direct'
      requirement: PaymentRequirement
      policy: ResolvedPaymentPolicy
    }>
  | Readonly<{
      kind: 'fund'
      requirement: PaymentRequirement
      policy: ResolvedPaymentPolicy
      funder: Funder
    }>
