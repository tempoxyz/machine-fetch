import type { Address } from 'viem'
import type { Funder, FundingReceipt } from './funder.js'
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
  /** Unix timestamp in seconds bounding the funding operation. */
  deadline: number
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
  /** Unix timestamp in seconds; an expired quote cannot execute. */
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
}>

/** Application-owned durable storage; claim must atomically insert only when absent. */
export type CrossChainOperationStore = Readonly<{
  get(id: string): CrossChainOperation | undefined | Promise<CrossChainOperation | undefined>
  /**
   * Every claimed operation that was not released, with its reference when attached, in no
   * particular order. Completed operations are retained, so reconcile each with `recover`.
   */
  list(): readonly CrossChainOperation[] | Promise<readonly CrossChainOperation[]>
  claim(operation: CrossChainOperation): boolean | Promise<boolean>
  /** Atomically attach a reference; reject attempts to replace a different reference. */
  setReference(id: string, reference: string): void | Promise<void>
  /**
   * Remove a claimed operation that was never submitted, so its ID can be retried with a fresh
   * quote. Must reject when a reference is attached. Without it, such operations stay claimed.
   */
  release?: ((id: string) => void | Promise<void>) | undefined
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
 * {@link BoundedCrossChainQuote} guarantees; `provider-managed` routes return estimates and are
 * ineligible under `maxFundingSpend`. Quotes are validated against the mode at runtime.
 */
export type CrossChainRoute<quote extends CrossChainQuote = CrossChainQuote> = Readonly<{
  name: string
  executionMode?: 'bounded' | 'provider-managed' | undefined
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
  from: EvmTokenAccount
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
   * Funding deadline in seconds, an integer from 1 to 86400, for payments whose policy leaves
   * `deadlineSeconds` unset, and for `ensureBalance` and `recover` without one. Bridges routinely
   * outlast the 30-second policy default, so an explicit policy deadline applies to cross-chain
   * funding only when set.
   * @default 300
   */
  deadlineSeconds?: number | undefined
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
}> &
  FundingPolicy

/** Payment funding plus explicit, independently budgeted balance replenishment. */
export type CrossChainFunder = Funder &
  Readonly<{
    ensureBalance(options: EnsureBalanceOptions): Promise<FundingReceipt | undefined>
    /**
     * Reconciles an existing operation without quoting or submitting again, within
     * `deadlineSeconds`, which defaults to the funder's own.
     */
    recover(
      operationId: string,
      options?:
        | Readonly<{ signal?: AbortSignal | undefined; deadlineSeconds?: number | undefined }>
        | undefined,
    ): Promise<FundingReceipt>
  }>
