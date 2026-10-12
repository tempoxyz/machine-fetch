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

/** Fully resolved policy passed to funders; funding controls carry their defaults. */
export type ResolvedPaymentPolicy = Pick<PaymentPolicy, 'maxPayment' | 'maxFundingSpend'> &
  Required<Pick<PaymentPolicy, 'sameCurrencyOnly' | 'maxSlippageBps' | 'deadlineSeconds'>>
