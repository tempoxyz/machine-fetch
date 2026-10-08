import type { Account, Address, Chain, Client, Transport } from 'viem'
import type { Token } from 'viem/tokens'
import type { MaybePromise } from './common.js'
import type { Funder, FundingReceipt } from './funder.js'
import type { CrossChainOperation, CrossChainOperationStore, CrossChainRoute } from './operation.js'
import type { PaymentPolicy } from './policy.js'
import type { EvmRoute } from './route.js'

/** Viem client shape accepted by EVM funders and routes. */
export type EvmClient = Client<Transport, Chain | undefined, Account | undefined>

/** Chain-specific token metadata resolved from a Viem token definition. */
export type EvmToken = Readonly<{
  address: Address
  decimals: number
  currency?: string | undefined
  name?: string | undefined
  symbol?: string | undefined
}>

/** Canonical metadata for one account-held EVM asset used by a relay route. */
export type EvmAccount = Readonly<{
  account: Address
  asset: Address
  chainId: number
  currency: string
  decimals: number
  network: `eip155:${number}`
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
export type CrossChainFundOptions = Readonly<{
  /** Read the destination balance independently of the relay; return atomic units. */
  balance(account: EvmAccount): MaybePromise<bigint>
  from: EvmAccount
  routes: readonly CrossChainRoute[]
  to: EvmAccount
  /** Stable identity for this payment attempt; reuse only to recover that same attempt. */
  id(requirementKey: string): string
  /** Maximum simultaneous route quote calls. @default 4 */
  concurrency?: number
  /** Maximum time allowed for one route quote. @default 10000 */
  timeoutMs?: number
  /** Durable storage; atomic claims must survive process restarts. */
  operations: CrossChainOperationStore<CrossChainOperation>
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
export type CrossChainFunder = Funder &
  Readonly<{
    ensureBalance(options: EnsureBalanceOptions): Promise<FundingReceipt | undefined>
    /** Reconciles an existing operation without quoting or submitting again. */
    recover(
      operationId: string,
      options?: Readonly<{ signal?: AbortSignal; deadlineSeconds?: number }>,
    ): Promise<FundingReceipt>
  }>

export type {
  BoundedCrossChainQuote,
  CrossChainFee,
  CrossChainOperation,
  CrossChainOperationStore,
  CrossChainQuote,
  CrossChainRoute,
  CrossChainStatus,
  EstimatedCrossChainQuote,
} from './operation.js'
export type {
  CrossChainRequest,
  CrossChainResult,
  CrossChainSubmission,
  EvmExec,
  EvmQuote,
  EvmQuoteRequest,
  EvmRoute,
} from './route.js'
