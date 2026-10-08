import type { MaybePromise } from './common.js'
import type { FundingSpend } from './policy.js'
import type { RelayExec, RelayQuote, RelayRequest } from './route.js'

/** A fee maximum; included fees are already covered by maxAmountIn. */
export type RelayFee = FundingSpend &
  Readonly<{
    kind: 'provider' | 'gas'
    includedInAmountIn: boolean
  }>

/** Executable delivery and spending guarantees, validated by the trusted route. */
export type GuaranteedRelayQuote = RelayQuote &
  Readonly<{
    amountOut: bigint
    minAmountOut: bigint
    maxAmountIn: bigint
    expiresAt: number
    /** Complete maximum fees, including source gas and approval transactions. */
    fees: readonly RelayFee[]
  }>

/** Durable identity and immutable funding intent saved before any submission. */
export type RelayOperation<quote extends RelayQuote = GuaranteedRelayQuote> = Readonly<{
  id: string
  route: string
  requirementKey: string
  request: Omit<RelayRequest, 'signal'>
  quote: quote
  reference?: string
}>

/** Application-owned durable storage; claim must atomically insert only when absent. */
export type RelayOperationStore<operation extends ResumableRelayOperation = RelayOperation> =
  Readonly<{
    get(id: string): MaybePromise<operation | undefined>
    claim(operation: operation): MaybePromise<boolean>
    /** Atomically attach a reference; reject attempts to replace a different reference. */
    setReference(id: string, reference: string): MaybePromise<void>
  }>

/** Provider state; only completed permits payment credential creation. */
export type RelayStatus = Readonly<{
  status: 'pending' | 'completed' | 'refunded' | 'actionRequired'
  /** Actual source spend when the provider reports it after completion. */
  amountIn?: bigint
  /** Actual destination delivery when the provider reports it after completion. */
  amountOut?: bigint
}>

/** Backward-compatible strict resumable relay integration. */
export type ResumableRelayRoute = GuaranteedResumableRelayRoute

/** Estimate-only quote for providers that bind slippage during their own execution. */
export type ProviderManagedRelayQuote = RelayQuote &
  Readonly<{
    amountOut: bigint
    minAmountOut: bigint
    expiresAt: number
  }>

/** Quote persisted for resumable strict or provider-managed execution. */
export type ResumableRelayQuote = GuaranteedRelayQuote | ProviderManagedRelayQuote

/** Durable strict or provider-managed operation used by shared storage. */
export type ResumableRelayOperation = RelayOperation<ResumableRelayQuote>

/** Strict resumable route whose status lookup also works after an ambiguous submit. */
export type GuaranteedResumableRelayRoute = Readonly<{
  name: string
  executionMode?: 'bounded'
  quote(request: RelayRequest): MaybePromise<GuaranteedRelayQuote>
  /** Use request.id for provider idempotency and recovery, before broadcasting. */
  submit(
    input: RelayExec & Readonly<{ quote: GuaranteedRelayQuote }>,
  ): MaybePromise<{ reference: string }>
  /** Recover using operation.id/quote when submit returned no reference; never resubmit. */
  status(
    operation: RelayOperation,
    context: Readonly<{ signal: AbortSignal }>,
  ): MaybePromise<RelayStatus>
}>

/** Resumable route whose provider manages execution slippage without a hard input cap. */
export type ProviderManagedRelayRoute = Readonly<{
  name: string
  executionMode: 'provider-managed'
  quote(request: RelayRequest): MaybePromise<ProviderManagedRelayQuote>
  submit(
    input: RelayExec & Readonly<{ quote: ProviderManagedRelayQuote }>,
  ): MaybePromise<{ reference: string }>
  status(
    operation: RelayOperation<ProviderManagedRelayQuote>,
    context: Readonly<{ signal: AbortSignal }>,
  ): MaybePromise<RelayStatus>
}>

/** Strict or explicitly estimate-only resumable relay integration. */
export type AnyResumableRelayRoute = ResumableRelayRoute | ProviderManagedRelayRoute
