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
  allowedOrigins?: readonly string[]
  allowedNetworks?: readonly string[]
  allowedProtocols?: readonly string[]
  maxAtomicAmount?: bigint
  maxPayment?: Money
  sameCurrencyOnly?: boolean
  maxSlippageBps?: number
  deadlineSeconds?: number
}>

/** Fully resolved policy passed to payment sources. */
export type ResolvedPaymentPolicy = Readonly<{
  allowedOrigins?: readonly string[]
  allowedNetworks?: readonly string[]
  allowedProtocols?: readonly string[]
  maxAtomicAmount?: bigint
  maxPayment?: Money
  sameCurrencyOnly: boolean
  maxSlippageBps: number
  deadlineSeconds: number
}>

/** Evidence that a payment asset was already available or acquired. */
export type FundingReceipt = Readonly<{
  source: string
  status: 'available' | 'acquired'
  network: string
  assetIn?: string
  amountIn?: bigint
  assetOut: string
  amountOut: bigint
  reference?: string
}>

/** Data returned after a source prepares a selected payment. */
export type PaymentPreparation = Readonly<{
  context?: unknown
  funding?: FundingReceipt
}>

/** Context available while a source prepares funds. */
export type PaymentSourceContext = Readonly<{
  policy: ResolvedPaymentPolicy
}>

/** Resolves payment metadata and makes the requested asset available. */
export type PaymentSource = Readonly<{
  name: string
  resolve?(requirement: PaymentRequirement): MaybePromise<PaymentRequirement | undefined>
  prepare(
    requirement: PaymentRequirement,
    context: PaymentSourceContext,
  ): MaybePromise<PaymentPreparation | undefined>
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
  name: string
  protocols: readonly string[]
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
  payment: PaymentClient
  sources?: readonly PaymentSource[]
  policy?: PaymentPolicy
  onEvent?(event: MachineFetchEvent): MaybePromise<void>
}>

/** Per-request machine-fetch options. */
export type MachineFetchRequestInit = RequestInit & Readonly<{ payment?: boolean }>

/** A Fetch-compatible function with an unwrapped escape hatch. */
export type MachineFetch = {
  (input: RequestInfo | URL, init?: MachineFetchRequestInit): Promise<Response>
  readonly raw: typeof globalThis.fetch
  dispose(): void
}
