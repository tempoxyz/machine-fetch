import type { Address } from 'viem'
import type { MaybePromise } from './common.js'
import type { EvmAccount, EvmClient, EvmToken } from './evm.js'

/** A trusted exact-output route quote. */
export type EvmQuote = Readonly<{
  /** Quoted input in atomic units of tokenIn. */
  amountIn: bigint
  /** Unix timestamp in seconds after which the quote is invalid. */
  expiresAt?: number
  /** Opaque route-owned quote data; execution must independently validate it. */
  data?: unknown
}>

/** Parameters used to quote an exact target amount. */
export type EvmQuoteRequest = Readonly<{
  /** Exact shortfall to acquire in atomic units of tokenOut. */
  amountOut: bigint
  chainId: number
  client: EvmClient
  /** Unix timestamp in seconds; execution must enforce this bound. */
  deadline: number
  /** Maximum provider-managed execution slippage from local policy. */
  maxSlippageBps?: number
  signal: AbortSignal
  tokenIn: EvmToken
  tokenOut: EvmToken
}>

/** Parameters used to execute a previously returned quote. */
export type EvmExec = Omit<EvmQuoteRequest, 'deadline' | 'signal'> &
  Readonly<{
    /** Payer whose funds the route may spend. */
    account: Address
    quote: EvmQuote
    /** Maximum atomic input including slippage; execution must enforce this bound. */
    maxAmountIn: bigint
    /** Unix timestamp in seconds; execution must enforce this bound. */
    deadline: number
    signal?: AbortSignal
  }>

/** Trusted swap or acquisition integration configured entirely by the caller. */
export type EvmRoute = Readonly<{
  name: string
  /** Omission requires execution to enforce maxAmountIn; provider-managed is estimate-only. */
  executionMode?: 'bounded' | 'provider-managed'
  quote(parameters: EvmQuoteRequest): MaybePromise<EvmQuote | undefined>
  execute(
    parameters: EvmExec,
  ): MaybePromise<Readonly<{ amountIn?: bigint; reference?: string }> | undefined>
}>

/** Inputs shared by every quote for one exact-output relay operation. */
export type RelayRequest = Readonly<{
  /** Exact destination shortfall in atomic units of the destination asset. */
  amountOut: bigint
  /** Unix timestamp in seconds bounding the funding operation. */
  deadline: number
  from: EvmAccount
  maxSlippageBps: number
  /** Stable operation identity shared by quoting and execution. */
  id: string
  /** Cooperative cancellation signal; abort does not prove funds have not moved. */
  signal: AbortSignal
  to: EvmAccount
}>

/** A route-bound exact-output quote. */
export type RelayQuote = Readonly<{
  /** Quoted input in atomic units of the source asset. */
  amountIn: bigint
  /** Opaque provider-owned quote data; execution must independently validate it. */
  data?: unknown
  /** Unix timestamp in seconds; an expired quote cannot execute. */
  expiresAt?: number
  reference: string
}>

/** Inputs used to execute a previously validated relay quote. */
export type RelayExec = Readonly<{
  quote: RelayQuote
  request: RelayRequest
}>

/** Proof that route execution reached a terminal, successful destination state. */
export type RelayResult = Readonly<{
  reference: string
  status: 'confirmed'
  amountIn?: bigint
  amountOut?: bigint
}>

/** A relay route explicitly trusted by the application. */
export type RelayRoute = Readonly<{
  name: string
  quote(request: RelayRequest): MaybePromise<RelayQuote>
  execute(request: RelayExec): MaybePromise<RelayResult>
}>
