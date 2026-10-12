import type { MaybePromise } from './common.js'
import type { Funder, FundingReceipt, PaymentPreparation } from './funder.js'
import type { PaymentPolicy } from './policy.js'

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
  /** Observer called without blocking payment; failures are ignored. Do not log sensitive metadata. */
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
