import type { MaybePromise } from './common.js'
import type { FundingSpend } from './policy.js'
import type { CrossChainQuoteBase, CrossChainRequest, CrossChainSubmission } from './route.js'

/** A fee maximum; included fees are already covered by maxAmountIn. */
export type CrossChainFee = FundingSpend &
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

/** Durable identity and immutable funding intent saved before any submission. */
export type CrossChainOperation<quote extends CrossChainQuoteBase = CrossChainQuote> = Readonly<{
  id: string
  route: string
  requirementKey: string
  request: Omit<CrossChainRequest, 'signal'>
  quote: quote
  reference?: string
}>

/** Application-owned durable storage; claim must atomically insert only when absent. */
export type CrossChainOperationStore<operation extends CrossChainOperation = CrossChainOperation> =
  Readonly<{
    get(id: string): MaybePromise<operation | undefined>
    claim(operation: operation): MaybePromise<boolean>
    /** Atomically attach a reference; reject attempts to replace a different reference. */
    setReference(id: string, reference: string): MaybePromise<void>
    /**
     * Remove a claimed operation that was never submitted, so its ID can be retried with a fresh
     * quote. Must reject when a reference is attached. Without it, such operations stay claimed.
     */
    release?(id: string): MaybePromise<void>
  }>

/** Provider state; only completed permits payment credential creation. */
export type CrossChainStatus = Readonly<{
  status: 'pending' | 'completed' | 'refunded' | 'actionRequired'
  /** Actual source spend when the provider reports it after completion. */
  amountIn?: bigint
  /** Actual destination delivery when the provider reports it after completion. */
  amountOut?: bigint
}>

/** Estimate-only quote for providers that bind slippage during their own execution. */
export type EstimatedCrossChainQuote = CrossChainQuoteBase &
  Readonly<{
    amountOut: bigint
    minAmountOut: bigint
    expiresAt: number
  }>

/** Quote persisted for resumable strict or provider-managed execution. */
export type CrossChainQuote = BoundedCrossChainQuote | EstimatedCrossChainQuote

/** Strict resumable route whose status lookup also works after an ambiguous submit. */
export type BoundedCrossChainRoute = Readonly<{
  name: string
  executionMode?: 'bounded'
  quote(request: CrossChainRequest): MaybePromise<BoundedCrossChainQuote>
  /** Use request.id for provider idempotency and recovery, before broadcasting. */
  submit(
    input: CrossChainSubmission & Readonly<{ quote: BoundedCrossChainQuote }>,
  ): MaybePromise<{ reference: string }>
  /** Recover using operation.id/quote when submit returned no reference; never resubmit. */
  status(
    operation: CrossChainOperation<BoundedCrossChainQuote>,
    context: Readonly<{ signal: AbortSignal }>,
  ): MaybePromise<CrossChainStatus>
}>

/** Resumable route whose provider manages execution slippage without a hard input cap. */
export type EstimatedCrossChainRoute = Readonly<{
  name: string
  executionMode: 'provider-managed'
  quote(request: CrossChainRequest): MaybePromise<EstimatedCrossChainQuote>
  submit(
    input: CrossChainSubmission & Readonly<{ quote: EstimatedCrossChainQuote }>,
  ): MaybePromise<{ reference: string }>
  status(
    operation: CrossChainOperation<EstimatedCrossChainQuote>,
    context: Readonly<{ signal: AbortSignal }>,
  ): MaybePromise<CrossChainStatus>
}>

/** Strict or explicitly estimate-only resumable relay integration. */
export type CrossChainRoute = BoundedCrossChainRoute | EstimatedCrossChainRoute
