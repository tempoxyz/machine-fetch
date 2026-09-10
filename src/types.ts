/** A value or a promise for that value. */
export type MaybePromise<value> = value | Promise<value>

/** A chain-agnostic payment challenge selected by a protocol client. */
export type PaymentRequirement = Readonly<{
  protocol: string
  method: string
  intent: string
  network: string
  asset: string
  amount: bigint
  recipient?: string
  resource?: string
  currency?: string
  decimals?: number
  metadata?: Readonly<Record<string, unknown>>
}>

/** A human-readable payment ceiling. */
export type Money = Readonly<{
  amount: string
  currency: string
}>

/** Safety policy applied before any payment credential is created. */
export type PaymentPolicy = Readonly<{
  maxPayment?: bigint | Money
  sameCurrencyOnly?: boolean
  maxSlippageBps?: number
  deadlineSeconds?: number
}>

/** Fully resolved policy passed to funding sources. */
export type ResolvedPaymentPolicy = Readonly<{
  maxPayment?: bigint | Money
  sameCurrencyOnly: boolean
  maxSlippageBps: number
  deadlineSeconds: number
}>

/** Evidence that a payment asset was already available or acquired. */
export type FundingReceipt = Readonly<{
  fundingSource: string
  route?: string
  status: 'available' | 'acquired'
  network: string
  assetIn?: string
  amountIn?: bigint
  assetOut: string
  amountOut: bigint
  reference?: string
}>

/** Data returned after a funding source prepares a selected payment. */
export type PaymentPreparation = Readonly<{
  context?: unknown
  funding?: FundingReceipt
}>

/** Context available while a funding source prepares funds. */
export type FundingSourceContext = Readonly<{
  policy: ResolvedPaymentPolicy
}>

/** Resolves payment metadata and makes the requested asset available. */
export type FundingSource = Readonly<{
  name: string
  resolve?(requirement: PaymentRequirement): MaybePromise<PaymentRequirement | undefined>
  prepare(
    requirement: PaymentRequirement,
    context: FundingSourceContext,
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
      kind: 'funding'
      requirement: PaymentRequirement
      policy: ResolvedPaymentPolicy
      fundingSource: FundingSource
    }>

/** Hook called immediately before a protocol client creates a credential. */
export type BeforePayment = (
  requirement: PaymentRequirement,
) => MaybePromise<PaymentPreparation | undefined>

/** A payment client bound to machine-fetch's pre-payment hook. */
export type BoundPaymentClient = Readonly<{
  fetch: typeof globalThis.fetch
  raw: typeof globalThis.fetch
  dispose?(): void
}>

/** Adapter implemented by an MPP, x402, or future payment client. */
export type PaymentClient = Readonly<{
  bind(options: Readonly<{ beforePayment: BeforePayment }>): BoundPaymentClient
}>

/** Lifecycle event emitted for observability. */
export type MachineFetchEvent =
  | Readonly<{ type: 'payment.challenge'; requirement: PaymentRequirement }>
  | Readonly<{ type: 'funding.complete'; requirement: PaymentRequirement; receipt: FundingReceipt }>
  | Readonly<{ type: 'payment.ready'; requirement: PaymentRequirement }>
  | Readonly<{ type: 'payment.failed'; requirement: PaymentRequirement; error: Error }>

/** Options accepted by {@link machineFetch}. */
export type MachineFetchOptions = Readonly<{
  paymentClient: PaymentClient
  fundingSources?: readonly FundingSource[]
  policy?: PaymentPolicy
  onEvent?(event: MachineFetchEvent): MaybePromise<void>
}>

/** A Fetch-compatible function with an unwrapped escape hatch. */
export type MachineFetch = {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  readonly raw: typeof globalThis.fetch
  dispose(): void
}
