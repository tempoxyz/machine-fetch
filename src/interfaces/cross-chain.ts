import type { Address } from 'viem'
import type { Funder, FundingQuote, FundingReceipt, QuoteContext } from './funder.js'
import type { PaymentRequirement } from './payment.js'
import type { AssetAmount, FundingPolicy } from './policy.js'

/** One EVM token held by one owner: the source or destination of cross-chain funding. */
export type EvmTokenAccount = Readonly<{
  /** Address that holds the token and signs or receives funding. */
  owner: Address
  /** Token contract address. */
  asset: Address
  chainId: number
  currency: string
  decimals: number
  network: `eip155:${number}`
}>

/** Inputs shared by every quote for one exact-output relay operation. */
export type CrossChainRequest = Readonly<{
  /** Exact destination shortfall in atomic units of the destination asset. */
  amountOut: bigint
  /** Unix time in milliseconds bounding the funding operation. */
  deadlineAt: number
  from: EvmTokenAccount
  maxSlippageBps: number
  /**
   * Shared by quoting and execution: the paid request's operation ID, or the explicit top-up ID.
   * Use it as the provider idempotency key.
   */
  operationId: string
  /** Cooperative cancellation signal; abort does not prove funds have not moved. */
  signal: AbortSignal
  to: EvmTokenAccount
}>

/** Fields every route-bound exact-output quote carries. */
export type CrossChainQuoteBase = Readonly<{
  /**
   * Quoted input in atomic units of the source asset. Routes are ranked by it plus the quote's
   * `provider` fees in the source asset that are not `includedInAmountIn`.
   */
  amountIn: bigint
  /** Opaque provider-owned quote data; execution must independently validate it. */
  data?: unknown
  /** Unix time in milliseconds; an expired quote cannot execute. */
  expiresAt?: number | undefined
  reference: string
}>

/**
 * A fee maximum; included fees are already covered by maxAmountIn. A `provider` fee outside
 * `amountIn` is charged as quoted, so it also ranks the route; a fee that varies belongs in
 * `amountIn` and `maxAmountIn` instead. Gas fees are maxima and do not rank routes.
 */
export type CrossChainFee = AssetAmount &
  Readonly<{
    kind: 'provider' | 'gas'
    includedInAmountIn: boolean
  }>

/** Executable delivery and spending guarantees, validated by the trusted route. */
export type BoundedCrossChainQuote = CrossChainQuoteBase &
  Readonly<{
    amountOut: bigint
    minAmountOut: bigint
    maxAmountIn: bigint
    expiresAt: number
    /** Complete maximum fees, including source gas and approval transactions. */
    fees: readonly CrossChainFee[]
  }>

/** Estimate-only quote for providers that bind slippage during their own execution. */
export type EstimatedCrossChainQuote = CrossChainQuoteBase &
  Readonly<{
    amountOut: bigint
    minAmountOut: bigint
    expiresAt: number
  }>

/** Quote persisted for resumable bounded or provider-managed execution. */
export type CrossChainQuote = BoundedCrossChainQuote | EstimatedCrossChainQuote

/** Durable identity and immutable funding intent saved before any submission. */
export type CrossChainOperation<quote extends CrossChainQuote = CrossChainQuote> = Readonly<{
  id: string
  route: string
  requirementKey: string
  request: Omit<CrossChainRequest, 'signal'>
  quote: quote
  reference?: string | undefined
  /**
   * Caller-supplied JSON, such as an order or invoice ID, persisted with the operation and returned
   * by `get` and `list`. At most 4096 bytes as UTF-8 JSON; never put secrets in it.
   */
  metadata?: CrossChainOperationMetadata | undefined
  /**
   * Unix time in milliseconds at which the store recorded the operation settled through
   * `complete`. Set only by the store; a claimed operation must not carry it.
   */
  completedAt?: number | undefined
}>

/** A JSON value that operation metadata may hold: finite numbers and plain objects only. */
export type CrossChainMetadataValue =
  | string
  | number
  | boolean
  | null
  | readonly CrossChainMetadataValue[]
  | Readonly<{ [key: string]: CrossChainMetadataValue }>

/** Caller-supplied operation metadata: a JSON object of at most 4096 bytes. */
export type CrossChainOperationMetadata = Readonly<{ [key: string]: CrossChainMetadataValue }>

/** A stored record that could not be read, reported by `list` instead of failing the listing. */
export type CrossChainOperationListError = Readonly<{
  /** Where the record lives in the backend, such as a localStorage key or a file name. */
  key: string
  /** Why the record could not be read; its message never includes record contents. */
  error: Error
}>

/** Every readable operation, plus each record that could not be read. */
export type CrossChainOperationList = Readonly<{
  operations: readonly CrossChainOperation[]
  errors: readonly CrossChainOperationListError[]
}>

/** Application-owned durable storage; claim must atomically insert only when absent. */
export type CrossChainOperationStore = Readonly<{
  get(id: string): CrossChainOperation | undefined | Promise<CrossChainOperation | undefined>
  /**
   * Every claimed operation that was neither released nor pruned, with its reference when attached,
   * in no particular order, and each record that could not be read under `errors`. Operations are
   * retained until pruned, so reconcile each one without `completedAt` with `recover`.
   */
  list(): CrossChainOperationList | Promise<CrossChainOperationList>
  /**
   * Validates the operation like a stored record, then atomically inserts it only when its ID is
   * absent. Rejects an operation that carries `completedAt`.
   */
  claim(operation: CrossChainOperation): boolean | Promise<boolean>
  /** Atomically attach a reference; reject attempts to replace a different reference. */
  setReference(id: string, reference: string): void | Promise<void>
  /**
   * Remove a claimed operation that was never submitted, so its ID can be retried with a fresh
   * quote. Must reject when a reference is attached. Without it, such operations stay claimed.
   */
  release?: ((id: string) => void | Promise<void>) | undefined
  /**
   * Records that an operation settled, setting `completedAt` to the store's clock once; later
   * calls keep the first time. The funder calls it only after confirming delivery, which recovery
   * may do for a submission that saved no reference, so it must accept one without a reference;
   * `release` and `setReference` must then reject that operation.
   */
  complete?: ((id: string) => void | Promise<void>) | undefined
  /**
   * Deletes every operation whose `completedAt` is before `completedBefore` and returns their
   * IDs. A pruned ID can be claimed again, so never reuse an operation ID after pruning it.
   */
  prune?:
    | ((
        options: Readonly<{ completedBefore: Date }>,
      ) => readonly string[] | Promise<readonly string[]>)
    | undefined
}>

/** Provider state; only completed permits payment credential creation. */
export type CrossChainStatus = Readonly<{
  status: 'pending' | 'completed' | 'refunded' | 'actionRequired'
  /** Actual source spend when the provider reports it after completion. */
  amountIn?: bigint | undefined
  /** Actual destination delivery when the provider reports it after completion. */
  amountOut?: bigint | undefined
  /**
   * Destination-chain transaction hashes the provider reports delivering a completed operation.
   * With a `delivered` reader, `recover` confirms an operation whose transactions transferred at
   * least its `amountOut` to the destination owner, even after a payment spent that balance. Name
   * only transactions the provider attributes to this operation.
   */
  destinationTxs?: readonly string[] | undefined
}>

/** Reads how much one destination transaction delivered to an account. */
export type DeliveredReader = (
  input: Readonly<{ account: EvmTokenAccount; transaction: string }>,
) => bigint | Promise<bigint>

/**
 * Resumable relay integration. `bounded` routes (the default) must return
 * {@link BoundedCrossChainQuote} guarantees; `providerManaged` routes return estimates and are
 * ineligible under `maxFundingSpend`. Quotes are validated against the mode at runtime.
 */
export type CrossChainRoute<quote extends CrossChainQuote = CrossChainQuote> = Readonly<{
  name: string
  executionMode?: 'bounded' | 'providerManaged' | undefined
  quote(request: CrossChainRequest): quote | Promise<quote>
  /**
   * Use `request.operationId` for provider idempotency and recovery, before broadcasting. When the
   * submission's reference is known before it is broadcast, such as a signed transaction's hash,
   * await `saveReference` with it first: the operation keeps that reference even if the process
   * dies before `submit` returns, so `status` can find the submission. A rejection means it was
   * not saved, so do not broadcast. Return the same reference. A saved operation can no longer be
   * released, so `status` must also report a reference that was never broadcast, for example as
   * `refunded` once it can no longer land.
   */
  submit(
    input: Readonly<{
      quote: quote
      request: CrossChainRequest
      /** Supplied by `CrossChainFunder.create` on every submission. */
      saveReference?: ((reference: string) => Promise<void>) | undefined
    }>,
  ): { reference: string } | Promise<{ reference: string }>
  /** Recover using operation.id/quote when submit returned no reference; never resubmit. */
  status(
    operation: CrossChainOperation<quote>,
    context: Readonly<{ signal: AbortSignal }>,
  ): CrossChainStatus | Promise<CrossChainStatus>
  /**
   * Reads an account's balance on chain, in atomic units, through the application's own client,
   * never the provider. `CrossChainFunder.create` uses the first route that has one when no
   * `balance` option is set.
   */
  balance?: ((account: EvmTokenAccount) => bigint | Promise<bigint>) | undefined
  /**
   * Reads, through the application's own client, how much of `account.asset` one destination
   * transaction transferred to `account.owner`, in atomic units: zero for a failed transaction.
   * `CrossChainFunder.create` uses the first route that has one when no `delivered` option is set.
   */
  delivered?: DeliveredReader | undefined
}>

/** Options for exact-output cross-network payment funding. */
export type CrossChainFunderOptions = Readonly<{
  /**
   * Read the destination balance independently of the relay; return atomic units.
   * @default the first route's `balance`, such as a `RelayProtocolRoute` created with `clients`
   */
  balance?: ((account: EvmTokenAccount) => bigint | Promise<bigint>) | undefined
  /**
   * Reads what one destination transaction delivered, independently of the relay; return atomic
   * units. Lets `recover` confirm a completed operation from the `destinationTxs` its route names
   * after the destination balance was spent.
   * @default the first route's `delivered`, if any
   */
  delivered?: DeliveredReader | undefined
  /**
   * Source accounts the funder may spend, in priority order. Every route is quoted from every
   * source, and the cheapest eligible quote wins: sources are grouped by currency in the order the
   * group first appears, and within a currency quotes compare by source cost scaled to the same
   * decimals; ties keep the earlier source, then the earlier route.
   */
  from: EvmTokenAccount | readonly EvmTokenAccount[]
  /**
   * Metadata saved with each payment's operation, such as an order ID: a JSON object of at most
   * 4096 bytes, or a function that returns one for the operation. Never put secrets in it.
   */
  metadata?:
    | CrossChainOperationMetadata
    | ((
        input: Readonly<{ operationId: string; requirement: PaymentRequirement }>,
      ) => CrossChainOperationMetadata | undefined)
    | undefined
  routes: readonly CrossChainRoute[]
  to: EvmTokenAccount
  /** Maximum simultaneous route quote calls. @default 4 */
  concurrency?: number | undefined
  /** Maximum time allowed for one route quote. @default 10000 */
  timeoutMs?: number | undefined
  /** Durable storage; atomic claims must survive process restarts. */
  operations: CrossChainOperationStore
  /** Status polling interval. @default 1000 */
  pollIntervalMs?: number | undefined
  /**
   * Funding deadline in milliseconds, an integer from 1 to 86400000, for payments whose policy
   * leaves `deadlineMs` unset, and for `ensureBalance` and `recover` without one. Bridges
   * routinely outlast the 30-second policy default, so an explicit policy deadline applies to
   * cross-chain funding only when set.
   * @default 300000
   */
  deadlineMs?: number | undefined
}>

/**
 * Explicit replenishment settings for the funder's configured destination account, plus funding
 * limits. `maxPayment` does not apply: replenishment is not a payment.
 */
export type EnsureBalanceOptions = Readonly<{
  minimum: bigint
  target: bigint
  /** Identity shared by quoting and execution; persist it to reconcile ambiguous submission. */
  operationId: string
  signal?: AbortSignal | undefined
  /** Metadata saved with the operation; a JSON object of at most 4096 bytes. */
  metadata?: CrossChainOperationMetadata | undefined
}> &
  FundingPolicy

/** Payment funding plus explicit, independently budgeted balance replenishment. */
export type CrossChainFunder = Funder &
  Readonly<{
    /**
     * Quotes every route from every source for the destination shortfall, ranked like `prepare`
     * ranks them, without claiming an operation or moving funds; one entry per eligible route and
     * source, or one with an empty `maxDebit` when the destination already holds the payment.
     */
    quote(requirement: PaymentRequirement, context: QuoteContext): Promise<readonly FundingQuote[]>
    ensureBalance(options: EnsureBalanceOptions): Promise<FundingReceipt | undefined>
    /**
     * Reconciles an existing operation without quoting or submitting again, within
     * `deadlineMs`, which defaults to the funder's own.
     */
    recover(
      operationId: string,
      options?:
        | Readonly<{ signal?: AbortSignal | undefined; deadlineMs?: number | undefined }>
        | undefined,
    ): Promise<FundingReceipt>
  }>
