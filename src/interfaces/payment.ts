import type { Funder, FundingReceipt, PaymentPlan, PaymentPreparation } from './funder.js'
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
  recipient?: string | undefined
  /** Resource selected by the protocol client; funders must preserve it. */
  resource?: string | undefined
  /** Reference currency used for display-value limits and same-currency funding. */
  currency?: string | undefined
  /** Number of atomic decimal places, an integer from 0 to 255, used for display-value limits. */
  decimals?: number | undefined
  /**
   * Set when the payment client may itself spend assets other than `asset` to pay, in amounts it
   * cannot bound before signing, such as mppx's Tempo machine-token route. Every `maxFundingSpend`
   * policy rejects such a payment, whichever funder matches; funders must preserve it.
   */
  unboundedFunding?: boolean | undefined
  /** Protocol data may be untrusted. Never include credentials, signatures, or private keys. */
  metadata?: Readonly<Record<string, unknown>> | undefined
}>

/** Identity and cancellation of one paid Fetch call, shared by every hook and funder it reaches. */
export type PaymentContext = Readonly<{
  /**
   * Correlates events and funding work for one Fetch call. Random unless the caller passes
   * `operationId` in the request init; supply and persist it to recover funding after a crash.
   */
  operationId: string
  /** Request cancellation; abort does not prove that funds have not moved. */
  signal: AbortSignal
  /**
   * Account that will sign the payment credential, when the host knows it. Funders that deliver
   * funds to an account reject a payment whose payer is a different account, before funds move.
   */
  payer?: string | undefined
}>

/** Hook called immediately before a protocol client creates a credential. */
export type BeforePayment<context = never> = (
  requirement: PaymentRequirement,
  context: PaymentContext,
) => Promise<PaymentPreparation<context> | undefined>

/**
 * Reports that credential creation failed after {@link BeforePayment} resolved for `context`, so
 * nothing was signed or sent: the payment is released and `onPaymentFailed` fires. A client that
 * may have sent the payment while creating the credential, such as one that broadcasts a payment
 * transaction itself, does not call it: the request's settlement counts that payment as paid and
 * reports the failure.
 */
export type PaymentFailed = (error: Error, context: PaymentContext) => void

/** Hooks machine-fetch hands a protocol client when binding it. */
export type PaymentHooks<context = never> = Readonly<{
  /** Runs policy, authorization, and funding; rejection must stop signing. */
  beforePayment: BeforePayment<context>
  /**
   * Call when signing fails after `beforePayment` resolved, unless the payment may have been sent
   * while signing, then propagate the error. Machine-fetch always supplies it; it is optional only
   * for hosts that bind a client themselves.
   */
  paymentFailed?: PaymentFailed | undefined
}>

/** A payment client bound to machine-fetch's pre-payment hook. */
export type BoundPaymentClient = Readonly<{
  /** Protocol-aware transport; pass `context` to every hook call made for this request. */
  fetch(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    context: PaymentContext,
  ): Promise<Response>
  /** Unwrapped transport that bypasses payment handling and local policy. */
  raw: typeof globalThis.fetch
  /** Release adapter state; afterwards `fetch` must reject without creating credentials. */
  dispose?: (() => void) | undefined
}>

/**
 * Adapter implemented by an MPP, x402, or future payment client. `context` is the credential
 * context type the client accepts from funders; `never` means funders cannot provide one.
 */
export type PaymentClient<context = never> = Readonly<{
  /**
   * Bind the payment hooks. `beforePayment` rejection must stop signing and propagate to the
   * caller; a signing failure after it resolved must be reported with `paymentFailed`, unless the
   * payment may have been sent while signing. Declared as
   * a property so the credential context type is checked strictly.
   */
  bind: (hooks: PaymentHooks<context>) => BoundPaymentClient
  /**
   * Funders the client supplies for payments it knows how to fund, tried after the configured
   * ones.
   * @default []
   */
  funders?: readonly Funder<context>[] | undefined
}>

/** Payload of every lifecycle callback; `operationId` correlates the callbacks of one Fetch call. */
export type PaymentEvent = Readonly<{ operationId: string; requirement: PaymentRequirement }>

/** Payload of `onFundingComplete`: the funder that ran and its receipt. */
export type FundingCompleteEvent = PaymentEvent &
  Readonly<{ funder: string; receipt: FundingReceipt }>

/**
 * Payload of `onPaymentFailed`: the error that stopped the payment. `credentials` counts the
 * credentials already sent for this request; when it is above zero, funds may have moved.
 */
export type PaymentFailedEvent = PaymentEvent & Readonly<{ error: Error; credentials: number }>

/**
 * A decoded protocol receipt: an MPP `Payment-Receipt` or x402 `PAYMENT-RESPONSE` header that
 * reports success. Decoded from server data, so it is untrusted evidence, not proof of settlement.
 */
export type PaymentReceipt = Readonly<{
  protocol: 'mpp' | 'x402'
  /** Settlement reference: the MPP receipt's `reference` or the x402 `transaction`. */
  reference?: string | undefined
  /** The reference when it is a 32-byte hex transaction hash. */
  transactionHash?: `0x${string}` | undefined
  /** The decoded header JSON. */
  raw: Readonly<Record<string, unknown>>
}>

/**
 * Payload of `onPaymentComplete`: the response to the paid request. `requirement` and `amount`
 * are the last payment signed; `credentials` counts every credential sent for this request.
 */
export type PaymentCompleteEvent = PaymentEvent &
  Readonly<{
    /** Atomic amount of the last payment signed. */
    amount: bigint
    /** Credentials signed and sent for this request; above one only with `allowRepay`. */
    credentials: number
    /** HTTP status of the final response. */
    status: number
    /** The response's protocol receipt, when it carries one. */
    receipt?: PaymentReceipt | undefined
    /** The receipt's transaction hash, when it has one. */
    transactionHash?: `0x${string}` | undefined
  }>

/**
 * Settles one authorized payment. Machine-fetch calls exactly one of them, at most once: `commit`
 * when a credential may have reached the server, `release` when nothing was signed or sent.
 */
export type PaymentAuthorization = Readonly<{
  commit?: (() => void) | undefined
  release?: (() => void) | undefined
}>

/**
 * Approves a planned payment after metadata resolution and policy, before funding. Throw to block
 * it, such as with `Policy.LimitExceededError`; return an authorization to learn how it settled.
 */
export type Authorize<context = never> = (
  plan: PaymentPlan<context>,
  context: PaymentContext,
  // biome-ignore lint/suspicious/noConfusingVoidType: a hook that returns nothing is the common case
) => PaymentAuthorization | undefined | void | Promise<PaymentAuthorization | undefined | void>

/**
 * Lifecycle observers. Each runs beside the payment without blocking it, and thrown errors are
 * ignored. Do not log sensitive metadata.
 */
export type PaymentObservers = Readonly<{
  /** Called when a request receives a payment challenge. */
  onPaymentRequired?: ((event: PaymentEvent) => unknown) | undefined
  /** Called after a funder acquired or confirmed the payment asset. */
  onFundingComplete?: ((event: FundingCompleteEvent) => unknown) | undefined
  /** Called when the payment passed policy and funding, just before the credential is signed. */
  onPaymentReady?: ((event: PaymentEvent) => unknown) | undefined
  /** Called when policy, authorization, funding, signing, or the paid request failed. */
  onPaymentFailed?: ((event: PaymentFailedEvent) => unknown) | undefined
  /** Called when the paid request returned a response after a credential was sent. */
  onPaymentComplete?: ((event: PaymentCompleteEvent) => unknown) | undefined
}>

/**
 * Options of a paid Fetch function besides its protocol client: funders, payer, authorization,
 * local policy, and observers.
 */
export type MachineFetchOptions<context = never> = Readonly<{
  /** Ordered funders; only the first match prepares funds. @default [] */
  funders?: readonly Funder<context>[] | undefined
  /**
   * Account that signs this wrapper's payment credentials, such as the x402 signer address. Every
   * request carries it in `PaymentContext`, so funders that deliver funds to an account reject a
   * payment they would fund for a different one. Unset, funders cannot check the payer.
   */
  payer?: string | undefined
  /**
   * Lets a second payment be prepared under an operation ID that already passed preparation, such
   * as when the server rejects a credential. Off, a protocol client's 402 retry, or a repeated call
   * with the same `operationId`, fails with `Policy.LimitExceededError` before signing. Tracking
   * is in memory, per wrapper, and remembers the latest 10000 operation IDs.
   * @default false
   */
  allowRepay?: boolean | undefined
  /**
   * Approves each planned payment before funding; see {@link Authorize}. Pass a `Budget` to cap
   * total spend across payments.
   */
  authorize?: Authorize<context> | undefined
  /**
   * Integrator-configured token metadata, one entry per network and asset, such as
   * `Evm.token({ token: usdc, chainId: base.id })` from `machine-fetch/evm`. When no matching
   * funder vouches for a payment's currency and decimals, a payment in a listed asset on its network
   * takes the entry's `currency` and `decimals` as trusted metadata, so a currency `maxPayment`
   * can check it. A server value that conflicts with them rejects the payment.
   * @default []
   */
  tokens?: readonly PaymentToken[] | undefined
}> &
  PaymentPolicy &
  PaymentObservers

/**
 * Trusted metadata an integrator configures for one asset on one network. It never comes from a
 * challenge or another server response.
 */
export type PaymentToken = Readonly<{
  /** CAIP-2 network the asset is paid on, such as `eip155:8453`. */
  network: string
  /** Asset identifier on `network`, such as an ERC-20 address; EVM addresses match in any case. */
  asset: string
  /** Reference currency the asset counts as, such as `USD`; compared case-insensitively. */
  currency: string
  /** Decimals of the asset's atomic unit, an integer from 0 to 255. */
  decimals: number
}>

/** Options of `MachineFetch.create`: the protocol client plus {@link MachineFetchOptions}. */
export type MachineFetchCreateOptions<context = never> = MachineFetchOptions<context> &
  Readonly<{
    /** Protocol adapter responsible for negotiation, signing, and paid retries. */
    client: PaymentClient<context>
  }>

/** Fetch's `RequestInit` plus the paid request's identity, as mppx adds `context`. */
export type MachineFetchRequestInit = globalThis.RequestInit & {
  /**
   * Caller-chosen operation ID for this request's payment and funding work, never sent to the paid
   * server.
   * Persist it before calling so funding interrupted by a crash can be recovered; use one ID per
   * paid request.
   * @default crypto.randomUUID()
   */
  operationId?: string | undefined
}

/** A Fetch-compatible function with an unwrapped escape hatch. */
export type MachineFetch = {
  (input: RequestInfo | URL, init?: MachineFetchRequestInit): Promise<Response>
  /** Unwrapped Fetch transport; explicitly bypasses payment handling and policy. */
  readonly raw: typeof globalThis.fetch
  /** Release adapter state after all requests finish; later calls reject. */
  dispose(): void
}
