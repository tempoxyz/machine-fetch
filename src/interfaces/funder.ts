import type { Address } from 'viem'
import type { Token } from 'viem/tokens'
import type { MaybePromise } from './common.js'
import type { EvmAccount, EvmClient, EvmToken } from './evm.js'
import type {
  AnyResumableRelayRoute,
  RelayOperationStore,
  ResumableRelayOperation,
} from './operation.js'
import type { PaymentRequirement } from './payment.js'
import type { PaymentPolicy, ResolvedPaymentPolicy } from './policy.js'
import type { EvmRoute, RelayRoute } from './route.js'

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

/** Options for the Viem-backed EVM funder. */
export type EvmFundOptions = Readonly<{
  /** Trusted metadata for payment assets the server may request. */
  outputs: readonly Token[]
  /** Trusted funding assets the account may spend. */
  inputs: readonly Token[]
  /** Caller-trusted exact-output integrations; never populate from server metadata. */
  routes: readonly EvmRoute[]
  /** Resolve a client for the requested chain; undefined means unavailable. */
  client(chainId: number): MaybePromise<EvmClient | undefined>
  /** Payer address override; defaults to the resolved client account. */
  account?: Address
  /** Maximum simultaneous route quote calls. @default 4 */
  concurrency?: number
  /** Maximum time allowed for one route quote. @default 10000 */
  timeoutMs?: number
  /** Override ERC-20 balanceOf reads; return atomic units for the requested token. */
  balance?(
    parameters: Readonly<{
      client: EvmClient
      account: Address
      token: EvmToken
    }>,
  ): MaybePromise<bigint>
}>

/** Options for exact-output cross-network payment funding. */
export type RelayFundOptions = Readonly<{
  /** Read the destination balance independently of the relay; return atomic units. */
  balance(account: EvmAccount): MaybePromise<bigint>
  from: EvmAccount
  routes: readonly (RelayRoute | AnyResumableRelayRoute)[]
  to: EvmAccount
  /** Stable operation identity override for durable reconciliation. */
  id?(requirementKey: string): string
  /** Maximum simultaneous route quote calls. @default 4 */
  concurrency?: number
  /** Maximum time allowed for one route quote. @default 10000 */
  timeoutMs?: number
  /** Required for resumable routes; storage must survive process restarts. */
  operations?: RelayOperationStore<ResumableRelayOperation>
  /** Status polling interval; defaults to 1000 milliseconds. */
  pollIntervalMs?: number
}>

/** Explicit replenishment settings for the funder's configured destination account. */
export type EnsureBalanceOptions = Readonly<{
  minimum: bigint
  target: bigint
  /** Identity shared by quoting and execution; persist it to reconcile ambiguous submission. */
  operationId: string
  policy?: PaymentPolicy
  signal?: AbortSignal
}>

/** Payment funding plus explicit, independently budgeted balance replenishment. */
export type RelayFunder = Funder &
  Readonly<{
    ensureBalance(options: EnsureBalanceOptions): Promise<FundingReceipt | undefined>
  }>
