/** A value or a promise for that value. */
export type MaybePromise<value> = value | Promise<value>

/** A chain-agnostic payment challenge selected by a protocol client. */
export type PaymentRequirement = Readonly<{
  /** Wire protocol selected by the payment client, such as mpp or x402. */
  protocol: string
  /** Protocol payment method or scheme, such as tempo or exact. */
  method: string
  /** Selected payment intent, such as charge. */
  intent: string
  /** Network identifier; EVM adapters use CAIP-2 eip155:<chainId>. */
  network: string
  /** Payment asset identifier on the selected network; a symbol is not an asset address. */
  asset: string
  /** Non-negative payment amount in atomic units of asset. */
  amount: bigint
  /** Recipient selected by the protocol client; funders must preserve it. */
  recipient?: string
  /** Resource selected by the protocol client; funders must preserve it. */
  resource?: string
  /** Reference currency used for display-value limits and same-currency funding. */
  currency?: string
  /** Number of atomic decimal places used to evaluate display-value limits. */
  decimals?: number
  /** Protocol data may be untrusted. Never include credentials, signatures, or private keys. */
  metadata?: Readonly<Record<string, unknown>>
}>

/** A human-readable payment ceiling. */
export type Money = Readonly<{
  /** Non-negative base-10 decimal string, without exponent notation. */
  amount: string
  /** Reference currency matched case-insensitively against the payment metadata. */
  currency: string
}>

/** An asset-denominated maximum debit, including any gas paid in that asset. */
export type FundingSpend = Readonly<{
  /** Network on which the funding debit occurs. */
  network: string
  /** Asset being debited, including any gas or approval costs paid in that asset. */
  asset: string
  /** Maximum non-negative funding debit in atomic units of asset. */
  amount: bigint
}>

/** Safety policy applied before any payment credential is created. */
export type PaymentPolicy = Readonly<{
  /**
   * Per-selected-payment ceiling in atomic units or display currency; unset means no ceiling.
   * Display limits reject payments without matching currency and decimal metadata.
   */
  maxPayment?: bigint | Money
  /** Per-funding-operation ceilings; every debited asset needs a limit. */
  maxFundingSpend?: readonly FundingSpend[]
  /** Restricts funding to matching reference currencies. Custom funders must enforce it. @default true */
  sameCurrencyOnly?: boolean
  /** Maximum funding slippage, an integer from 0 to 10000 basis points. @default 100 */
  maxSlippageBps?: number
  /** Positive whole seconds for funding deadlines; not a general HTTP/RPC timeout. @default 30 */
  deadlineSeconds?: number
}>

/** Fully resolved policy passed to funders. */
export type ResolvedPaymentPolicy = Readonly<{
  /** Per-selected-payment ceiling; undefined means no ceiling. */
  maxPayment?: bigint | Money
  maxFundingSpend?: readonly FundingSpend[]
  /** Whether the funder must restrict funding to the same reference currency. */
  sameCurrencyOnly: boolean
  /** Maximum funding slippage in basis points. */
  maxSlippageBps: number
  /** Funding deadline duration in whole seconds; not a general request timeout. */
  deadlineSeconds: number
}>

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

/** Hook called immediately before a protocol client creates a credential. */
export type BeforePayment = (
  requirement: PaymentRequirement,
  context?: Readonly<{ signal?: AbortSignal }>,
) => MaybePromise<PaymentPreparation | undefined>

/** A payment client bound to machine-fetch's pre-payment hook. */
export type BoundPaymentClient = Readonly<{
  /** Protocol-aware transport that invokes the bound hook before credential creation. */
  fetch: typeof globalThis.fetch
  /** Unwrapped transport that bypasses payment handling and local policy. */
  raw: typeof globalThis.fetch
  /** Release adapter state when the wrapper is no longer used; do not reuse a disposed wrapper. */
  dispose?(): void
}>

/** Adapter implemented by an MPP, x402, or future payment client. */
export type PaymentClient = Readonly<{
  /** Bind the pre-payment hook. Hook rejection must stop signing and propagate to the caller. */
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
  /** Protocol adapter responsible for negotiation, signing, and paid retries. */
  client: PaymentClient
  /** Ordered funders; only the first match prepares funds. Defaults to none. */
  funders?: readonly Funder[]
  /** Local limits applied before funding and signing; maxPayment is unset by default. */
  policy?: PaymentPolicy
  /** Awaited observer; thrown errors are ignored. Do not log sensitive event metadata. */
  onEvent?(event: MachineFetchEvent): MaybePromise<void>
}>

/** A Fetch-compatible function with an unwrapped escape hatch. */
export type MachineFetch = {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  /** Unwrapped Fetch transport; explicitly bypasses payment handling and policy. */
  readonly raw: typeof globalThis.fetch
  /**
   * Release adapter state after all requests finish. Do not call this wrapper again.
   * The official x402 client can then be bound to another wrapper.
   */
  dispose(): void
}
