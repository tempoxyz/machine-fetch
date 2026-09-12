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

/** An asset-denominated maximum debit, including any gas paid in that asset. */
export type FundingSpend = Readonly<{
  network: string
  asset: string
  amount: bigint
}>

/** Safety policy applied before any payment credential is created. */
export type PaymentPolicy = Readonly<{
  maxPayment?: bigint | Money
  /** Per-funding-operation ceilings; every debited asset needs a limit. */
  maxFundingSpend?: readonly FundingSpend[]
  sameCurrencyOnly?: boolean
  maxSlippageBps?: number
  deadlineSeconds?: number
}>

/** Fully resolved policy passed to funders. */
export type ResolvedPaymentPolicy = Readonly<{
  maxPayment?: bigint | Money
  maxFundingSpend?: readonly FundingSpend[]
  sameCurrencyOnly: boolean
  maxSlippageBps: number
  deadlineSeconds: number
}>

/** Evidence that a payment asset was already available or acquired. */
export type FundingReceipt = Readonly<{
  route?: string
  status: 'available' | 'acquired'
  network: string
  assetIn?: string
  amountIn?: bigint
  assetOut: string
  amountOut: bigint
  reference?: string
}>

/** Data returned after a funder prepares a selected payment. */
export type PaymentPreparation = Readonly<{
  context?: unknown
  funding?: FundingReceipt
}>

/** Context available while a funder prepares funds. */
export type FundContext = Readonly<{
  policy: ResolvedPaymentPolicy
  signal?: AbortSignal
}>

/** Resolves payment metadata and makes the requested asset available. */
export type Funder = Readonly<{
  name: string
  /** Declares that preparation enforces every configured funding spend ceiling. */
  supportsFundingSpend?: true
  resolve?(requirement: PaymentRequirement): MaybePromise<PaymentRequirement | undefined>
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

/** Hook called immediately before a protocol client creates a credential. */
export type BeforePayment = (
  requirement: PaymentRequirement,
  context?: Readonly<{ signal?: AbortSignal }>,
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
  | Readonly<{
      type: 'funding.complete'
      funder: string
      requirement: PaymentRequirement
      receipt: FundingReceipt
    }>
  | Readonly<{ type: 'payment.ready'; requirement: PaymentRequirement }>
  | Readonly<{ type: 'payment.failed'; requirement: PaymentRequirement; error: Error }>

/** Options accepted by {@link machineFetch}. */
export type MachineFetchOptions = Readonly<{
  client: PaymentClient
  funders?: readonly Funder[]
  policy?: PaymentPolicy
  onEvent?(event: MachineFetchEvent): MaybePromise<void>
}>

/** A Fetch-compatible function with an unwrapped escape hatch. */
export type MachineFetch = {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  readonly raw: typeof globalThis.fetch
  dispose(): void
}
