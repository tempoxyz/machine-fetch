# API reference

<!-- Generated from TSDoc comments by API Extractor. Do not edit; run `pnpm docs:api`. -->

Behavior is specified in [SPEC.md](../SPEC.md); guides are in [INTEGRATIONS.md](./INTEGRATIONS.md).

| Entry point | Modules |
| --- | --- |
| [`machine-fetch`](#machine-fetch) | [`Errors`](#errors), [`Funder`](#funder), [`MachineFetch`](#machinefetch), [`Payment`](#payment), [`Policy`](#policy) |
| [`machine-fetch/cross-chain`](#machine-fetchcross-chain) | [`CrossChain`](#crosschain), [`CrossChainFunder`](#crosschainfunder) |
| [`machine-fetch/evm`](#machine-fetchevm) | [`Evm`](#evm), [`EvmFunder`](#evmfunder), [`EvmRoute`](#evmroute) |
| [`machine-fetch/mppx`](#machine-fetchmppx) | [`MppxFetch`](#mppxfetch) |
| [`machine-fetch/presets`](#machine-fetchpresets) | [`Presets`](#presets) |
| [`machine-fetch/privy`](#machine-fetchprivy) | [`PrivyRoute`](#privyroute) |
| [`machine-fetch/relay`](#machine-fetchrelay) | [`RelayProtocolRoute`](#relayprotocolroute) |
| [`machine-fetch/stores/file`](#machine-fetchstoresfile) | [`FileStore`](#filestore) |
| [`machine-fetch/stores/local-storage`](#machine-fetchstoreslocal-storage) | [`LocalStorageStore`](#localstoragestore) |
| [`machine-fetch/stores/memory`](#machine-fetchstoresmemory) | [`MemoryStore`](#memorystore) |
| [`machine-fetch/tempo`](#machine-fetchtempo) | [`TempoDexFunder`](#tempodexfunder) |
| [`machine-fetch/x402`](#machine-fetchx402) | [`X402Fetch`](#x402fetch) |

## `machine-fetch`

### `Errors`

The base error, shared configuration and store errors, and the union of every error machine-fetch raises. Policy and funding errors live in {@link Policy} and {@link Funder}.

#### `class Errors.BaseError`

Base error for machine-fetch failures. Narrow on the class, on `name`, or on `code`, never on the message. `shortMessage` is the one-line summary; `message` adds context, a hint, and a link to the error reference.

```ts
class BaseError extends Error {
  constructor(shortMessage: string, options: Errors.Options & Readonly<{
        code: Errors.Code;
        hint?: string | undefined;
    }>);
  readonly code: Errors.Code;
  readonly details: string | undefined;
  readonly docsUrl: string;
  readonly hint: string | undefined;
  readonly metaMessages: readonly string[] | undefined;
  readonly shortMessage: string;
  walk(): unknown;
  walk(match: (error: unknown) => boolean): unknown;
}
```

#### `class Errors.InvalidConfigurationError`

Options are invalid, or an API is misused. Raised before any funds move.

```ts
class InvalidConfigurationError extends Errors.BaseError {
  constructor(shortMessage: string, options?: Errors.Options);
  readonly code: 'INVALID_CONFIGURATION';
}
```

#### `class Errors.OperationStoreError`

An operation store rejected a read or write; never treat this as an absent operation.

```ts
class OperationStoreError extends Errors.BaseError {
  constructor(shortMessage: string, options?: Errors.Options);
  readonly code: 'STORE_FAILED';
}
```

#### `Errors.BaseErrorType`

`Errors.BaseError` narrowed by `name`; machine-fetch throws only its subclasses.

```ts
type BaseErrorType = Errors.BaseError & {
    name: 'Errors.BaseError';
};
```

#### `Errors.Code`

Stable, machine-readable failure reasons; messages are for people and may change. Minor releases may add codes, so handle unknown codes with a default branch instead of an exhaustive switch.

```ts
type Code = 
/** The payment wrapper was disposed. */
'DISPOSED'
/** Policy, funder, route, store, or adapter options are invalid, or an API is misused. */
 | 'INVALID_CONFIGURATION'
/** The payment challenge is malformed or lacks metadata that policy needs. */
 | 'INVALID_PAYMENT'
/** The payment exceeds `maxPayment`. Funding over `maxFundingSpend` leaves no route: `NO_ROUTE`. */
 | 'LIMIT_EXCEEDED'
/** Funding failed before any funds could have moved. */
 | 'FUNDING_FAILED'
/** No trusted route could acquire the payment asset. */
 | 'NO_ROUTE'
/** The account cannot spend enough of any configured input. */
 | 'INSUFFICIENT_FUNDS'
/** Funds may have moved; reconcile the operation before retrying. */
 | 'RECOVERY_REQUIRED'
/** An operation store read or write failed. */
 | 'STORE_FAILED';
```

#### `Errors.ErrorType`

Every error machine-fetch raises, discriminated by `name` (or `code`). A paid request can also reject with upstream errors from Fetch, the protocol client, or a funder, so keep a default branch.

```ts
type ErrorType = MachineFetch.DisposedErrorType | Errors.InvalidConfigurationErrorType | Policy.InvalidPaymentErrorType | Policy.LimitExceededErrorType | Funder.FundingErrorType | Funder.NoRouteErrorType | Funder.InsufficientFundsErrorType | Funder.FundingRecoveryErrorType | Errors.OperationStoreErrorType;
```

#### `Errors.GlobalErrorType`

Any other error a call can reject with, such as a Fetch `TypeError` or an upstream protocol error. Narrow known machine-fetch errors first.

```ts
type GlobalErrorType<name extends string = 'Error'> = Error & {
    name: name;
};
```

#### `Errors.InvalidConfigurationErrorType`

`Errors.InvalidConfigurationError` narrowed by `name`.

```ts
type InvalidConfigurationErrorType = Errors.InvalidConfigurationError & {
    name: 'Errors.InvalidConfigurationError';
};
```

#### `Errors.OperationStoreErrorType`

`Errors.OperationStoreError` narrowed by `name`.

```ts
type OperationStoreErrorType = Errors.OperationStoreError & {
    name: 'Errors.OperationStoreError';
};
```

#### `Errors.Options`

Options shared by every machine-fetch error.

```ts
type Options = Readonly<{
    /** The underlying failure. Its message is not copied into this error's message. */
    cause?: unknown;
    /** Bounded, safe diagnostic detail appended to the message. */
    details?: string | undefined;
    /** Extra context lines rendered between the summary and the hint. */
    metaMessages?: readonly string[] | undefined;
}>;
```

### `Funder`

The funder interface, its receipts, and the errors funders raise. A funder acquires the payment asset when the wallet does not hold it.

#### `class Funder.FundingError`

A funder could not prepare the required asset, and no funds moved. Custom funders throw it directly; `code` is FUNDING_FAILED unless a subclass sets it.

```ts
class FundingError extends Errors.BaseError {
  constructor(shortMessage: string, options?: Errors.Options & Readonly<{
        code?: Funder.ErrorCode | undefined;
    }>);
  readonly code: Funder.ErrorCode;
}
```

#### `class Funder.FundingRecoveryError`

Funding may have moved assets; reconcile `operationId` before retrying under a new one.

```ts
class FundingRecoveryError extends Funder.FundingError {
  constructor(operationId: string, options?: Errors.Options & Readonly<{
        message?: string | undefined;
        reference?: string | undefined;
    }>);
  readonly code: 'RECOVERY_REQUIRED';
  readonly operationId: string;
  readonly reference: string | undefined;
}
```

#### `class Funder.InsufficientFundsError`

The configured account does not have enough spendable balance.

```ts
class InsufficientFundsError extends Funder.FundingError {
  constructor(shortMessage: string, options?: Errors.Options);
  readonly code: 'INSUFFICIENT_FUNDS';
}
```

#### `class Funder.NoRouteError`

No trusted route could acquire the required asset; `cause` preserves quote failures.

```ts
class NoRouteError extends Funder.FundingError {
  constructor(shortMessage: string, options?: Errors.Options);
  readonly code: 'NO_ROUTE';
}
```

#### `Funder.AcquiredReceipt`

Evidence that the payment asset was acquired; not proof of payment settlement.

```ts
type AcquiredReceipt = Readonly<{
    status: 'acquired';
    /** Route that performed the acquisition. */
    route: string;
    /** Funding asset spent. */
    input: Readonly<{
        network: string;
        asset: string;
        /** Quoted input that selected the route, in atomic units. */
        quotedAmount: bigint;
        /** Actual input reported by the route or provider; absent when only the quote is known. */
        amount?: bigint | undefined;
    }>;
    /** Payment asset acquired; `amount` is the acquired shortfall in atomic units. */
    output: Readonly<{
        network: string;
        asset: string;
        amount: bigint;
    }>;
    /** Source-specific transaction or completion reference. */
    reference?: string | undefined;
}>;
```

#### `Funder.AvailableReceipt`

Evidence that the payment asset was already held.

```ts
type AvailableReceipt = Readonly<{
    status: 'available';
    /** Network holding the payment asset. */
    network: string;
    asset: string;
    /** Atomic payment amount confirmed available. */
    amount: bigint;
}>;
```

#### `Funder.Context`

Context available while a funder prepares funds.

```ts
type Context = Payment.Context & Readonly<{
    /** Validated funding controls that custom funders are responsible for enforcing. */
    policy: Policy.Resolved;
}>;
```

#### `Funder.ErrorCode`

Codes raised by `Funder.FundingError` and its subclasses.

```ts
type ErrorCode = 'FUNDING_FAILED' | 'NO_ROUTE' | 'INSUFFICIENT_FUNDS' | 'RECOVERY_REQUIRED';
```

#### `Funder.Funder`

Resolves payment metadata and makes the requested asset available. `context` is the credential context type it may return; the default `never` fits every payment client.

```ts
type Funder<context = never> = Readonly<{
    /** Stable funder name used for identification and observability. */
    name: string;
    /** Declares that preparation enforces every configured `maxFundingSpend` ceiling. */
    enforcesFundingSpend?: boolean | undefined;
    /**
     * Return undefined to decline, or enrich missing metadata while preserving the selected payment.
     * Funders are tried in order; omitting resolve makes this funder a catch-all.
     */
    resolve?: ((requirement: Payment.Requirement) => MaybePromise<Payment.Requirement | undefined>) | undefined;
    /**
     * Called only for the first matching funder, after policy validation.
     * Ensure the requested balance or return adapter context; rejection aborts credential creation.
     */
    prepare(requirement: Payment.Requirement, context: Funder.Context): MaybePromise<Payment.Preparation<context> | undefined>;
}>;
```

#### `Funder.FundingErrorType`

`Funder.FundingError` narrowed by `name`; `code` is FUNDING_FAILED.

```ts
type FundingErrorType = Funder.FundingError & {
    name: 'Funder.FundingError';
    code: 'FUNDING_FAILED';
};
```

#### `Funder.FundingRecoveryErrorType`

`Funder.FundingRecoveryError` narrowed by `name`.

```ts
type FundingRecoveryErrorType = Funder.FundingRecoveryError & {
    name: 'Funder.FundingRecoveryError';
};
```

#### `Funder.InsufficientFundsErrorType`

`Funder.InsufficientFundsError` narrowed by `name`.

```ts
type InsufficientFundsErrorType = Funder.InsufficientFundsError & {
    name: 'Funder.InsufficientFundsError';
};
```

#### `Funder.NoRouteErrorType`

`Funder.NoRouteError` narrowed by `name`.

```ts
type NoRouteErrorType = Funder.NoRouteError & {
    name: 'Funder.NoRouteError';
};
```

#### `Funder.Receipt`

Evidence that a payment asset was already available or acquired.

```ts
type Receipt = Funder.AvailableReceipt | Funder.AcquiredReceipt;
```

### `MachineFetch`

Creates a paid Fetch function from any protocol client. For Mppx or x402, use `MppxFetch` from `machine-fetch/mppx` or `X402Fetch` from `machine-fetch/x402`.

#### `MachineFetch.create`

Creates a Fetch-compatible client that checks policy and prepares funds before payment signing.

```ts
const fetchPaid = MachineFetch.create({ client, funders, policy })
const response = await fetchPaid('https://api.example.com/data')
```

```ts
const create: <context = never>(options: create.Options<context>) => MachineFetch.MachineFetch
```

#### `MachineFetch.create.ErrorType`

Errors `create` can throw while validating options.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType;
```

#### `MachineFetch.create.Options`

Options for `create`.

```ts
type Options<context = never> = Readonly<{
    /** Protocol adapter responsible for negotiation, signing, and paid retries. */
    client: Payment.Client<context>;
    /** Ordered funders; only the first match prepares funds. @default [] */
    funders?: readonly Funder.Funder<context>[] | undefined;
    /** Local limits applied before funding and signing; maxPayment is unset by default. */
    policy?: Policy.Policy | undefined;
    /**
     * Account that signs this wrapper's payment credentials, such as the x402 signer address. Every
     * request carries it in `Payment.Context`, so funders that deliver funds to an account reject a
     * payment they would fund for a different one. Unset, funders cannot check the payer.
     */
    payer?: string | undefined;
}> & MachineFetch.Observers;
```

#### `class MachineFetch.DisposedError`

A disposed payment wrapper or x402 binding was called.

```ts
class DisposedError extends Errors.BaseError {
  constructor(shortMessage: string, options?: Errors.Options);
  readonly code: 'DISPOSED';
}
```

#### `MachineFetch.DisposedErrorType`

`MachineFetch.DisposedError` narrowed by `name`.

```ts
type DisposedErrorType = MachineFetch.DisposedError & {
    name: 'MachineFetch.DisposedError';
};
```

#### `MachineFetch.ErrorType`

Errors a paid request can reject with: any machine-fetch error, or an upstream error from Fetch, the protocol client, or a funder.

```ts
type ErrorType = Errors.ErrorType | Errors.GlobalErrorType;
```

#### `MachineFetch.FundingCompleteEvent`

Payload of `onFundingComplete`: the funder that ran and its receipt.

```ts
type FundingCompleteEvent = MachineFetch.PaymentEvent & Readonly<{
    funder: string;
    receipt: Funder.Receipt;
}>;
```

#### `MachineFetch.MachineFetch`

A Fetch-compatible function with an unwrapped escape hatch.

```ts
type MachineFetch = {
    (input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
    /**
     * A Fetch function whose payments use a caller-chosen operation ID. Persist the ID before calling
     * so funding interrupted by a crash can be recovered; use one ID per paid request.
     */
    withOperation(operationId: string): typeof globalThis.fetch;
    /** Unwrapped Fetch transport; explicitly bypasses payment handling and policy. */
    readonly raw: typeof globalThis.fetch;
    /** Release adapter state after all requests finish; later calls reject. */
    dispose(): void;
};
```

#### `MachineFetch.Observers`

Lifecycle observers. Each runs beside the payment without blocking it, and thrown errors are ignored. Do not log sensitive metadata.

```ts
type Observers = Readonly<{
    /** Called when a request receives a payment challenge. */
    onPaymentRequired?: ((event: MachineFetch.PaymentEvent) => MaybePromise<void>) | undefined;
    /** Called after a funder acquired or confirmed the payment asset. */
    onFundingComplete?: ((event: MachineFetch.FundingCompleteEvent) => MaybePromise<void>) | undefined;
    /** Called when the payment passed policy and funding, just before the credential is signed. */
    onPaymentReady?: ((event: MachineFetch.PaymentEvent) => MaybePromise<void>) | undefined;
    /** Called when policy, funding, or preparation rejected the payment. */
    onPaymentFailed?: ((event: MachineFetch.PaymentFailedEvent) => MaybePromise<void>) | undefined;
}>;
```

#### `MachineFetch.PaymentEvent`

Payload of every lifecycle callback; `operationId` correlates the callbacks of one Fetch call.

```ts
type PaymentEvent = Readonly<{
    operationId: string;
    requirement: Payment.Requirement;
}>;
```

#### `MachineFetch.PaymentFailedEvent`

Payload of `onPaymentFailed`: the error that stopped the payment.

```ts
type PaymentFailedEvent = MachineFetch.PaymentEvent & Readonly<{
    error: Error;
}>;
```

### `MaybePromise`

A value or a promise for that value.

```ts
type MaybePromise<value> = value | Promise<value>;
```

### `Payment`

Payment requirements, the protocol client interface, and the two steps a paid request runs before signing: {@link plan} and {@link fund}.

#### `Payment.fund`

Runs the plan's funder, if any. Only plans returned by `plan` are accepted, so a modified copy cannot bypass the policy it was validated against.

```ts
const fund: <context = never>(plan: Payment.Plan<context>, context?: Partial<Payment.Context>) => Promise<Payment.Preparation<context> | undefined>
```

#### `Payment.fund.ErrorType`

Errors `fund` can throw.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Funder.FundingErrorType | Funder.NoRouteErrorType | Funder.InsufficientFundsErrorType | Funder.FundingRecoveryErrorType | Errors.OperationStoreErrorType | Errors.GlobalErrorType;
```

#### `Payment.plan`

Resolves metadata, selects one funder, and validates policy without moving funds.

```ts
const plan = await Payment.plan(requirement, { policy, funders })
if (plan.funder) console.log(plan.funder.name)
```

```ts
const plan: <context = never>(requirement: Payment.Requirement, options?: plan.Options<context>) => Promise<Payment.Plan<context>>
```

#### `Payment.plan.ErrorType`

Errors `plan` can throw. A funder's `resolve` may also throw its own errors.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Policy.InvalidPaymentErrorType | Policy.LimitExceededErrorType | Errors.GlobalErrorType;
```

#### `Payment.plan.Options`

Options for `plan`.

```ts
type Options<context = never> = Readonly<{
        /** Partial policy; omitted fields receive the standard funding defaults. */
        policy?: Policy.Policy | undefined;
        /** Ordered funders; only the first match prepares funds. @default [] */
        funders?: readonly Funder.Funder<context>[] | undefined;
    }>;
```

#### `Payment.BeforePayment`

Hook called immediately before a protocol client creates a credential.

```ts
type BeforePayment<context = never> = (requirement: Payment.Requirement, context: Payment.Context) => Promise<Payment.Preparation<context> | undefined>;
```

#### `Payment.BoundClient`

A payment client bound to machine-fetch's pre-payment hook.

```ts
type BoundClient = Readonly<{
    /** Protocol-aware transport; pass `context` to every hook call made for this request. */
    fetch(input: RequestInfo | URL, init: RequestInit | undefined, context: Payment.Context): Promise<Response>;
    /** Unwrapped transport that bypasses payment handling and local policy. */
    raw: typeof globalThis.fetch;
    /** Release adapter state; afterwards `fetch` must reject without creating credentials. */
    dispose?: (() => void) | undefined;
}>;
```

#### `Payment.Client`

Adapter implemented by an MPP, x402, or future payment client. `context` is the credential context type the client accepts from funders; `never` means funders cannot provide one.

```ts
type Client<context = never> = Readonly<{
    /**
     * Bind the pre-payment hook. Hook rejection must stop signing and propagate to the caller.
     * Declared as a property so the credential context type is checked strictly.
     */
    bind: (options: Readonly<{
        beforePayment: Payment.BeforePayment<context>;
    }>) => Payment.BoundClient;
}>;
```

#### `Payment.Context`

Identity and cancellation of one paid Fetch call, shared by every hook and funder it reaches.

```ts
type Context = Readonly<{
    /**
     * Correlates events and funding work for one Fetch call. Random unless supplied through
     * {@link MachineFetch.withOperation}; supply and persist it to recover funding after a crash.
     */
    operationId: string;
    /** Request cancellation; abort does not prove that funds have not moved. */
    signal: AbortSignal;
    /**
     * Account that will sign the payment credential, when the host knows it. Funders that deliver
     * funds to an account reject a payment whose payer is a different account, before funds move.
     */
    payer?: string | undefined;
}>;
```

#### `Payment.Plan`

A selected payment after metadata resolution and policy validation. Only plans returned by `planPayment` can be funded; copies and hand-built plans are rejected.

```ts
type Plan<context = never> = Readonly<{
    requirement: Payment.Requirement;
    policy: Policy.Resolved;
    /** The first matching funder; absent when the payment proceeds directly. */
    funder?: Funder.Funder<context> | undefined;
}>;
```

#### `Payment.Preparation`

Data returned after a funder prepares a selected payment. `context` is credential context for the protocol adapter; its type is fixed by the adapter's `Payment.Client` parameter.

```ts
type Preparation<context = never> = Readonly<{
    context?: context | undefined;
    /** Optional funding evidence; does not establish final payment settlement. */
    funding?: Funder.Receipt | undefined;
}>;
```

#### `Payment.Requirement`

A chain-agnostic payment challenge selected by a protocol client.

```ts
type Requirement = Readonly<{
    /** Wire protocol selected by the payment client, such as mpp or x402. */
    protocol: string;
    /** Protocol payment method or scheme, such as tempo or exact. */
    method: string;
    /** Selected payment intent, such as charge. */
    intent: string;
    /** Network identifier; EVM adapters use CAIP-2 eip155:<chainId>. */
    network: string;
    /** Payment asset identifier on the selected network; a symbol is not an asset address. */
    asset: string;
    /** Non-negative payment amount in atomic units of asset. */
    amount: bigint;
    /** Recipient selected by the protocol client; funders must preserve it. */
    recipient?: string | undefined;
    /** Resource selected by the protocol client; funders must preserve it. */
    resource?: string | undefined;
    /** Reference currency used for display-value limits and same-currency funding. */
    currency?: string | undefined;
    /** Number of atomic decimal places, an integer from 0 to 255, used for display-value limits. */
    decimals?: number | undefined;
    /** Protocol data may be untrusted. Never include credentials, signatures, or private keys. */
    metadata?: Readonly<Record<string, unknown>> | undefined;
}>;
```

### `Policy`

Local spending limits, and the errors raised when a payment breaks them. Policy errors occur before anything is signed or any funds move.

#### `class Policy.InvalidPaymentError`

The payment challenge is malformed, or a `Policy.Money` limit has no token metadata to compare.

```ts
class InvalidPaymentError extends Policy.PaymentPolicyError {
  constructor(shortMessage: string, options?: Errors.Options);
  readonly code: 'INVALID_PAYMENT';
}
```

#### `class Policy.LimitExceededError`

The payment exceeds `maxPayment`, or its asset has no `maxPayment` entry.

```ts
class LimitExceededError extends Policy.PaymentPolicyError {
  constructor(shortMessage: string, options?: Errors.Options);
  readonly code: 'LIMIT_EXCEEDED';
}
```

#### `class Policy.PaymentPolicyError`

A payment was rejected by local safety policy before anything was signed or any funds moved.

```ts
abstract class PaymentPolicyError extends Errors.BaseError {
  readonly code: Policy.ErrorCode;
}
```

#### `Policy.AssetAmount`

An atomic amount of one asset on one network. EVM addresses match case-insensitively.

```ts
type AssetAmount = Readonly<{
    network: string;
    asset: string;
    /** Non-negative amount in atomic units of asset. */
    amount: bigint;
}>;
```

#### `Policy.ErrorCode`

Codes raised by `Policy.PaymentPolicyError`.

```ts
type ErrorCode = 'INVALID_PAYMENT' | 'LIMIT_EXCEEDED';
```

#### `Policy.Funding`

Funding controls shared by payment funding and explicit balance replenishment.

```ts
type Funding = Readonly<{
    /** Per-funding-operation ceilings, including gas; every debited asset needs a limit. */
    maxFundingSpend?: readonly Policy.AssetAmount[] | undefined;
    /** Restricts funding to matching reference currencies. Custom funders must enforce it. @default true */
    sameCurrencyOnly?: boolean | undefined;
    /** Maximum funding slippage, an integer from 0 to 10000 basis points. @default 100 */
    maxSlippageBps?: number | undefined;
    /** Funding deadline, an integer from 1 to 86400 seconds; not an HTTP/RPC timeout. @default 30 */
    deadlineSeconds?: number | undefined;
}>;
```

#### `Policy.InvalidPaymentErrorType`

`Policy.InvalidPaymentError` narrowed by `name`.

```ts
type InvalidPaymentErrorType = Policy.InvalidPaymentError & {
    name: 'Policy.InvalidPaymentError';
};
```

#### `Policy.LimitExceededErrorType`

`Policy.LimitExceededError` narrowed by `name`.

```ts
type LimitExceededErrorType = Policy.LimitExceededError & {
    name: 'Policy.LimitExceededError';
};
```

#### `Policy.Money`

A human-readable payment ceiling.

```ts
type Money = Readonly<{
    /** Non-negative base-10 decimal string, without exponent notation. */
    amount: string;
    /** Reference currency matched case-insensitively against the payment metadata. */
    currency: string;
}>;
```

#### `Policy.Policy`

Safety policy applied before any payment credential is created.

```ts
type Policy = Policy.Funding & Readonly<{
    /**
     * Per-payment ceiling; unset means no ceiling. A display amount rejects payments without
     * matching currency and decimals; asset amounts reject payments in any unlisted asset.
     */
    maxPayment?: Policy.Money | readonly Policy.AssetAmount[] | undefined;
}>;
```

#### `Policy.Resolved`

Fully resolved policy passed to funders; funding controls carry their defaults.

```ts
type Resolved = Pick<Policy.Policy, 'maxPayment' | 'maxFundingSpend'> & {
    readonly [key in 'sameCurrencyOnly' | 'maxSlippageBps' | 'deadlineSeconds']-?: NonNullable<Policy.Policy[key]>;
};
```

## `machine-fetch/cross-chain`

### `CrossChain`

Types shared by cross-chain routes, quotes, operations, and operation stores.

#### `CrossChain.BoundedQuote`

Executable delivery and spending guarantees, validated by the trusted route.

```ts
type BoundedQuote = CrossChain.QuoteBase & Readonly<{
    amountOut: bigint;
    minAmountOut: bigint;
    maxAmountIn: bigint;
    expiresAt: number;
    /** Complete maximum fees, including source gas and approval transactions. */
    fees: readonly CrossChain.Fee[];
}>;
```

#### `CrossChain.EstimatedQuote`

Estimate-only quote for providers that bind slippage during their own execution.

```ts
type EstimatedQuote = CrossChain.QuoteBase & Readonly<{
    amountOut: bigint;
    minAmountOut: bigint;
    expiresAt: number;
}>;
```

#### `CrossChain.Fee`

A fee maximum; included fees are already covered by maxAmountIn.

```ts
type Fee = Policy.AssetAmount & Readonly<{
    kind: 'provider' | 'gas';
    includedInAmountIn: boolean;
}>;
```

#### `CrossChain.Operation`

Durable identity and immutable funding intent saved before any submission.

```ts
type Operation<quote extends CrossChain.Quote = CrossChain.Quote> = Readonly<{
    id: string;
    route: string;
    requirementKey: string;
    request: Omit<CrossChain.Request, 'signal'>;
    quote: quote;
    reference?: string | undefined;
}>;
```

#### `CrossChain.OperationStore`

Application-owned durable storage; claim must atomically insert only when absent.

```ts
type OperationStore = Readonly<{
    get(id: string): MaybePromise<CrossChain.Operation | undefined>;
    /**
     * Every claimed operation that was not released, with its reference when attached, in no
     * particular order. Completed operations are retained, so reconcile each with `recover`.
     */
    list(): MaybePromise<readonly CrossChain.Operation[]>;
    claim(operation: CrossChain.Operation): MaybePromise<boolean>;
    /** Atomically attach a reference; reject attempts to replace a different reference. */
    setReference(id: string, reference: string): MaybePromise<void>;
    /**
     * Remove a claimed operation that was never submitted, so its ID can be retried with a fresh
     * quote. Must reject when a reference is attached. Without it, such operations stay claimed.
     */
    release?: ((id: string) => MaybePromise<void>) | undefined;
}>;
```

#### `CrossChain.Quote`

Quote persisted for resumable bounded or provider-managed execution.

```ts
type Quote = CrossChain.BoundedQuote | CrossChain.EstimatedQuote;
```

#### `CrossChain.QuoteBase`

Fields every route-bound exact-output quote carries.

```ts
type QuoteBase = Readonly<{
    /** Quoted input in atomic units of the source asset. */
    amountIn: bigint;
    /** Opaque provider-owned quote data; execution must independently validate it. */
    data?: unknown;
    /** Unix timestamp in seconds; an expired quote cannot execute. */
    expiresAt?: number | undefined;
    reference: string;
}>;
```

#### `CrossChain.Request`

Inputs shared by every quote for one exact-output relay operation.

```ts
type Request = Readonly<{
    /** Exact destination shortfall in atomic units of the destination asset. */
    amountOut: bigint;
    /** Unix timestamp in seconds bounding the funding operation. */
    deadline: number;
    from: Evm.TokenAccount;
    maxSlippageBps: number;
    /**
     * Shared by quoting and execution: the paid request's operation ID, or the explicit top-up ID.
     * Use it as the provider idempotency key.
     */
    operationId: string;
    /** Cooperative cancellation signal; abort does not prove funds have not moved. */
    signal: AbortSignal;
    to: Evm.TokenAccount;
}>;
```

#### `CrossChain.Route`

Resumable relay integration. `bounded` routes (the default) must return `CrossChain.BoundedQuote` guarantees; `provider-managed` routes return estimates and are ineligible under `maxFundingSpend`. Quotes are validated against the mode at runtime.

```ts
type Route<quote extends CrossChain.Quote = CrossChain.Quote> = Readonly<{
    name: string;
    executionMode?: 'bounded' | 'provider-managed' | undefined;
    quote(request: CrossChain.Request): MaybePromise<quote>;
    /** Use request.id for provider idempotency and recovery, before broadcasting. */
    submit(input: Readonly<{
        quote: quote;
        request: CrossChain.Request;
    }>): MaybePromise<{
        reference: string;
    }>;
    /** Recover using operation.id/quote when submit returned no reference; never resubmit. */
    status(operation: CrossChain.Operation<quote>, context: Readonly<{
        signal: AbortSignal;
    }>): MaybePromise<CrossChain.Status>;
}>;
```

#### `CrossChain.Status`

Provider state; only completed permits payment credential creation.

```ts
type Status = Readonly<{
    status: 'pending' | 'completed' | 'refunded' | 'actionRequired';
    /** Actual source spend when the provider reports it after completion. */
    amountIn?: bigint | undefined;
    /** Actual destination delivery when the provider reports it after completion. */
    amountOut?: bigint | undefined;
}>;
```

### `CrossChainFunder`

Acquires the payment token on another chain through a route, with durable operations.

#### `CrossChainFunder.create`

Creates a funder that bridges from `from` to `to` through `routes`, recording each operation in `operations` so a crash can be reconciled.

```ts
const create: (options: create.Options) => CrossChainFunder.CrossChainFunder
```

#### `CrossChainFunder.create.ErrorType`

Errors `create` can throw while validating options.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType;
```

#### `CrossChainFunder.create.Options`

Options for `create`.

```ts
type Options = Readonly<{
    /** Read the destination balance independently of the relay; return atomic units. */
    balance(account: Evm.TokenAccount): MaybePromise<bigint>;
    from: Evm.TokenAccount;
    routes: readonly CrossChain.Route[];
    to: Evm.TokenAccount;
    /** Maximum simultaneous route quote calls. @default 4 */
    concurrency?: number | undefined;
    /** Maximum time allowed for one route quote. @default 10000 */
    timeoutMs?: number | undefined;
    /** Durable storage; atomic claims must survive process restarts. */
    operations: CrossChain.OperationStore;
    /** Status polling interval. @default 1000 */
    pollIntervalMs?: number | undefined;
}>;
```

#### `CrossChainFunder.CrossChainFunder`

Payment funding plus explicit, independently budgeted balance replenishment.

```ts
type CrossChainFunder = Funder.Funder & Readonly<{
    ensureBalance(options: CrossChainFunder.EnsureBalanceOptions): Promise<Funder.Receipt | undefined>;
    /** Reconciles an existing operation without quoting or submitting again. */
    recover(operationId: string, options?: Readonly<{
        signal?: AbortSignal | undefined;
        deadlineSeconds?: number | undefined;
    }> | undefined): Promise<Funder.Receipt>;
}>;
```

#### `CrossChainFunder.EnsureBalanceOptions`

Explicit replenishment settings for the funder's configured destination account.

```ts
type EnsureBalanceOptions = Readonly<{
    minimum: bigint;
    target: bigint;
    /** Identity shared by quoting and execution; persist it to reconcile ambiguous submission. */
    operationId: string;
    policy?: Policy.Funding | undefined;
    signal?: AbortSignal | undefined;
}>;
```

## `machine-fetch/evm`

### `Evm`

EVM types shared by funders and routes, and helpers that build limits and accounts from Viem tokens.

#### `Evm.amount`

A per-asset limit for `maxPayment` or `maxFundingSpend`, from a Viem token, a chain, and a decimal amount in the token's units.

```ts
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

Evm.amount({ token: usdc, chainId: base.id, amount: '0.10' })
// { network: 'eip155:8453', asset: '0x8335…2913', amount: 100000n }
```

```ts
const amount: (parameters: amount.Parameters) => Policy.AssetAmount
```

#### `Evm.amount.ErrorType`

Errors `amount` can throw.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType;
```

#### `Evm.amount.Parameters`

Parameters for `amount`.

```ts
type Parameters = Readonly<{
        /** Viem token, such as `usdc` from `viem/tokens`. */
        token: ViemToken;
        /** Chain the token is paid on; the token must have an address there. */
        chainId: number;
        /** Decimal amount in the token's units, such as `'0.10'`. Atomic bigints are rejected. */
        amount: string;
    }>;
```

#### `Evm.tokenAccount`

The account that holds a Viem token on one chain for `owner`, as `CrossChainFunder.create` takes for `from` and `to`.

```ts
Evm.tokenAccount({ token: usdc, chainId: base.id, owner: account.address })
```

```ts
const tokenAccount: (parameters: tokenAccount.Parameters) => Evm.TokenAccount
```

#### `Evm.tokenAccount.ErrorType`

Errors `tokenAccount` can throw.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType;
```

#### `Evm.tokenAccount.Parameters`

Parameters for `tokenAccount`.

```ts
type Parameters = Readonly<{
        /** Viem token with a reference currency, such as `usdc` from `viem/tokens`. */
        token: ViemToken;
        /** Chain the account holds the token on. */
        chainId: number;
        /** Address that holds the token and signs or receives funding. */
        owner: Address;
    }>;
```

#### `Evm.Client`

Viem client shape accepted by EVM funders and routes.

```ts
type Client = Client<Transport, Chain | undefined, Account | undefined>;
```

#### `Evm.Token`

Chain-specific token metadata resolved from a Viem token definition.

```ts
type Token = Readonly<{
    address: Address;
    decimals: number;
    currency?: string | undefined;
    name?: string | undefined;
    symbol?: string | undefined;
}>;
```

#### `Evm.TokenAccount`

One EVM token held by one owner: the source or destination of cross-chain funding.

```ts
type TokenAccount = Readonly<{
    /** Address that holds the token and signs or receives funding. */
    owner: Address;
    /** Token contract address. */
    asset: Address;
    chainId: number;
    currency: string;
    decimals: number;
    network: `eip155:${number}`;
}>;
```

### `EvmFunder`

Swaps ERC-20 tokens into the payment token through caller-trusted routes before paying.

#### `EvmFunder.create`

Creates a funder that acquires the payment token on the same EVM chain through `routes`.

```ts
const create: (options: create.Options) => Funder.Funder
```

#### `EvmFunder.create.ErrorType`

Errors `create` can throw while validating options.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType;
```

#### `EvmFunder.create.Options`

Options for `create`.

```ts
type Options = Readonly<{
    /** Trusted metadata for payment assets the server may request. */
    outputs: readonly Token[];
    /** Trusted funding assets the account may spend. */
    inputs: readonly Token[];
    /** Caller-trusted exact-output integrations; never populate from server metadata. */
    routes: readonly EvmRoute.EvmRoute[];
    /** Resolve a client for the requested chain; undefined means unavailable. */
    client(chainId: number): MaybePromise<Evm.Client | undefined>;
    /** Payer address override. @default the resolved client's account */
    account?: Address | undefined;
    /** Maximum simultaneous route quote calls. @default 4 */
    concurrency?: number | undefined;
    /** Maximum time allowed for one route quote. @default 10000 */
    timeoutMs?: number | undefined;
    /** Override ERC-20 balanceOf reads; return atomic units for the requested token. */
    balance?: ((parameters: Readonly<{
        client: Evm.Client;
        account: Address;
        token: Evm.Token;
    }>) => MaybePromise<bigint>) | undefined;
}>;
```

### `EvmRoute`

The swap integration an `EvmFunder` quotes and executes.

#### `EvmRoute.from`

Validates a route and returns a frozen copy, so later mutation cannot change trusted behavior.

```ts
const from: (route: EvmRoute.EvmRoute) => EvmRoute.EvmRoute
```

#### `EvmRoute.from.ErrorType`

Errors `from` can throw while validating the route.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType;
```

#### `EvmRoute.EvmRoute`

Trusted swap or acquisition integration configured entirely by the caller.

```ts
type EvmRoute = Readonly<{
    name: string;
    /** Omission requires execution to enforce maxAmountIn; provider-managed is estimate-only. */
    executionMode?: 'bounded' | 'provider-managed' | undefined;
    quote(request: EvmRoute.QuoteRequest): MaybePromise<EvmRoute.Quote | undefined>;
    /** Report `amountIn` when actual spend is known; receipts otherwise carry only the quote. */
    execute(request: EvmRoute.ExecuteRequest): MaybePromise<Readonly<{
        amountIn?: bigint | undefined;
        reference?: string | undefined;
    }> | undefined>;
}>;
```

#### `EvmRoute.ExecuteRequest`

Parameters used to execute a previously returned quote.

```ts
type ExecuteRequest = EvmRoute.QuoteRequest & Readonly<{
    quote: EvmRoute.Quote;
    /** Maximum atomic input including slippage; bounded execution must enforce it. */
    maxAmountIn: bigint;
}>;
```

#### `EvmRoute.Quote`

A trusted exact-output route quote.

```ts
type Quote = Readonly<{
    /** Quoted input in atomic units of tokenIn. */
    amountIn: bigint;
    /** Unix timestamp in seconds after which the quote is invalid. */
    expiresAt?: number | undefined;
    /** Opaque route-owned quote data; execution must independently validate it. */
    data?: unknown;
}>;
```

#### `EvmRoute.QuoteRequest`

Parameters used to quote an exact target amount.

```ts
type QuoteRequest = Readonly<{
    /** Payer whose funds the route may spend. */
    account: Address;
    /** Operation ID of the paid request being funded; a stable idempotency key for one acquisition. */
    operationId: string;
    /** Exact shortfall to acquire in atomic units of tokenOut. */
    amountOut: bigint;
    chainId: number;
    client: Evm.Client;
    /** Unix timestamp in seconds; execution must enforce this bound. */
    deadline: number;
    /** Maximum execution slippage from local policy, in basis points. */
    maxSlippageBps: number;
    signal: AbortSignal;
    tokenIn: Evm.Token;
    tokenOut: Evm.Token;
}>;
```

## `machine-fetch/mppx`

### `MppxFetch`

Paid Fetch for Mppx, which pays both MPP and x402 challenges.

#### `MppxFetch.client`

Adapts an existing Mppx client into a payment client for `MachineFetch.create`, reusing its methods, transport, and raw fetch. Mppx does not expose its other create-time settings, so supply them again in `options`.

```ts
const client: <const methods extends Mppx.Methods, const transport extends Transport.AnyTransport>(client: MppxFetch.Client<methods, transport>, options?: client.Options<methods, transport>) => Payment.Client<unknown>
```

#### `MppxFetch.client.Options`

Mppx create-time settings the existing client does not expose.

```ts
type Options<methods extends Mppx.Methods = Mppx.Methods, transport extends Transport.AnyTransport = Transport.Transport> = Readonly<Omit<Mppx.create.Config<methods, transport>, 'fetch' | 'methods' | 'onChallenge' | 'polyfill' | 'transport'>>;
```

#### `MppxFetch.create`

Creates a paid Fetch function from Mppx methods plus machine-fetch funders and policy.

```ts
import { MppxFetch } from 'machine-fetch/mppx'
import { tempo } from 'mppx/client'

const fetchPaid = MppxFetch.create({
  methods: [tempo({ account })],
  policy: { maxPayment: { amount: '0.25', currency: 'USD' } },
})
```

```ts
const create: <const methods extends Mppx.Methods, const transport extends Transport.AnyTransport = Transport.Transport>(options: create.Options<methods, transport>) => MachineFetch.MachineFetch
```

#### `MppxFetch.create.ErrorType`

Errors `create` can throw while validating options.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType;
```

#### `MppxFetch.create.Options`

Options for `create`: Mppx's own options, minus `onChallenge` and `polyfill`, plus machine-fetch's.

```ts
type Options<methods extends Mppx.Methods = Mppx.Methods, transport extends Transport.AnyTransport = Transport.Transport> = Readonly<Omit<Mppx.create.Config<methods, transport>, 'onChallenge' | 'polyfill'> & Omit<MachineFetch.create.Options<unknown>, 'client'>>;
```

#### `MppxFetch.extension`

Creates an Mppx CLI extension backed by machine-fetch policy and funders. Each payment uses the host's operation ID, or a random one, and the host's signal, when it supplies one.

```ts
const extension: (options?: extension.Options) => MppxFetch.Extension
```

#### `MppxFetch.extension.ErrorType`

Errors `extension` can throw while validating options.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType;
```

#### `MppxFetch.extension.Options`

Options for `extension`.

```ts
type Options = Readonly<Omit<MachineFetch.create.Options<unknown>, 'client'> & {
    /** Combines existing method context with context returned by a funder. */
    compose?: ((current: unknown, prepared: unknown) => unknown) | undefined;
}>;
```

#### `MppxFetch.requirement`

Normalizes an Mppx challenge into the payment requirement policy and funders evaluate.

```ts
const requirement: (challenge: Challenge.Challenge) => Payment.Requirement
```

#### `MppxFetch.Client`

Public Mppx client accepted by `fromMppx`.

```ts
type Client<methods extends Mppx.Methods = Mppx.Methods, transport extends Transport.AnyTransport = Transport.Transport> = Readonly<{
    methods: methods;
    rawFetch: Mppx.Mppx<readonly [], transport>['rawFetch'];
    transport: transport;
}>;
```

#### `MppxFetch.Extension`

Mppx CLI payment-extension contract, also usable by hosts that drive Mppx directly.

```ts
type Extension = Readonly<{
    preparePayment(context: Readonly<{
        challenge: Challenge.Challenge;
        credentialContext?: unknown;
        signal?: AbortSignal | undefined;
        /**
         * Caller-chosen operation ID. Persist it before calling so funding interrupted by a crash
         * can be recovered; use one ID per payment.
         * @default crypto.randomUUID()
         */
        operationId?: string | undefined;
        /**
         * Account that will sign the credential; funders reject delivering funds to another. Defaults
         * to the extension's configured `payer` and must match it when both are set.
         */
        payer?: string | undefined;
    }>): MaybePromise<MppxFetch.Preparation | undefined>;
}>;
```

#### `MppxFetch.Preparation`

Credential context for Mppx and, when a funder reported it, the funding evidence.

```ts
type Preparation = Readonly<{
    /** Replaces the method-specific context supplied to credential creation. */
    credentialContext?: unknown;
    /** Funding evidence from the funder; not proof of payment settlement. */
    funding?: Funder.Receipt | undefined;
}>;
```

## `machine-fetch/presets`

### `Presets`

Canonical tokens and accounts for common funding paths. Presets only describe assets; they never enable a route or provider.

#### `Presets.baseUsdcAccount`

Creates the canonical Base USDC account held by `owner`, such as a relay destination.

```ts
function baseUsdcAccount(owner: Address): Evm.TokenAccount;
```

#### `Presets.baseUsdcToken`

Returns Base USDC metadata without enabling any route or provider.

```ts
function baseUsdcToken(): Token;
```

#### `Presets.tempoOusdAccount`

Creates the canonical Tempo OUSD account held by `owner`, such as a relay source.

```ts
function tempoOusdAccount(owner: Address): Evm.TokenAccount;
```

#### `Presets.tempoOusdToken`

Returns Tempo mainnet OUSD metadata, from Viem's token registry, without enabling any route.

```ts
function tempoOusdToken(): Token;
```

## `machine-fetch/privy`

### `PrivyRoute`

Routes that fund through Privy wallet actions.

#### `PrivyRoute.crossChain`

Creates a cross-chain route for `CrossChainFunder.create` through Privy wallet actions.

```ts
const crossChain: (options: PrivyRoute.Options) => CrossChain.Route<CrossChain.EstimatedQuote>
```

#### `PrivyRoute.crossChain.ErrorType`

Errors `crossChain` can throw while validating options.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType;
```

#### `PrivyRoute.evm`

Creates a same-chain swap route for `EvmFunder.create` through Privy wallet actions.

```ts
const evm: (options: PrivyRoute.Options) => EvmRoute.EvmRoute
```

#### `PrivyRoute.evm.ErrorType`

Errors `evm` can throw while validating options.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType;
```

#### `PrivyRoute.Action`

Privy wallet-action fields used for reconciliation and actual-spend reporting.

```ts
type Action = Readonly<{
    id: string;
    type: string;
    status: 'pending' | 'succeeded' | 'rejected' | 'failed';
    wallet_id: string;
    caip2: string;
    destination_caip2?: string;
    input_token: string;
    output_token: string;
    input_amount: string | null;
    output_amount: string | null;
}>;
```

#### `PrivyRoute.AuthorizationContext`

Privy request authorization material passed directly to the SDK. Like the other request types here, it mirrors the SDK's shape exactly, so optional fields do not accept `undefined`.

```ts
type AuthorizationContext = Readonly<{
    authorization_private_keys?: string[];
    user_jwts?: string[];
    signatures?: string[];
    sign_fns?: ((payload: Uint8Array) => Promise<string>)[];
}>;
```

#### `PrivyRoute.Client`

Narrow Privy SDK surface consumed by the adapters.

```ts
type Client = Readonly<{
    wallets(): Readonly<{
        swaps(): Readonly<{
            quote(walletId: string, parameters: PrivyRoute.SwapParameters): Promise<PrivyRoute.QuoteResponse>;
            execute(walletId: string, parameters: PrivyRoute.SwapParameters): Promise<PrivyRoute.Action>;
        }>;
        actions: Readonly<{
            get(actionId: string, parameters: Readonly<{
                wallet_id: string;
            }>): Promise<unknown>;
        }>;
    }>;
}>;
```

#### `PrivyRoute.Options`

Configuration for Privy-managed swap routes.

```ts
type Options = Readonly<{
    client: PrivyRoute.Client;
    wallet: PrivyRoute.Wallet;
    /** Privy signer authorization; retained privately and never copied into quotes or receipts. */
    authorizationContext?: PrivyRoute.AuthorizationContext | undefined;
    /** Status polling interval for same-chain swaps. @default 1000 */
    pollIntervalMs?: number | undefined;
}>;
```

#### `PrivyRoute.QuoteResponse`

Privy quote fields validated by machine-fetch.

```ts
type QuoteResponse = Readonly<{
    caip2: string;
    destination_caip2?: string;
    input_token: string;
    output_token: string;
    input_amount: string;
    est_output_amount: string;
    minimum_output_amount: string;
    expires_at?: number | undefined;
}>;
```

#### `PrivyRoute.SwapParameters`

Exact-output parameters shared by Privy quote and execution calls.

```ts
type SwapParameters = Readonly<{
    base_amount: string;
    amount_type: 'exact_output';
    source: Readonly<{
        asset_address: string;
        caip2: string;
    }>;
    destination: Readonly<{
        asset_address: string;
        caip2: string;
        destination_address?: string;
    }>;
    slippage_bps: number;
    authorization_context?: PrivyRoute.AuthorizationContext;
    idempotency_key?: string;
}>;
```

#### `PrivyRoute.Wallet`

Privy wallet identity used for signing and wallet actions.

```ts
type Wallet = Readonly<{
    id: string;
    address: Address;
}>;
```

## `machine-fetch/relay`

### `RelayProtocolRoute`

A cross-chain route through Relay Protocol.

#### `RelayProtocolRoute.create`

Creates a bounded cross-chain route that quotes, submits, and tracks Relay Protocol requests.

```ts
const create: (options: create.Options) => CrossChain.Route<CrossChain.BoundedQuote>
```

#### `RelayProtocolRoute.create.ErrorType`

Errors `create` can throw while validating options.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType;
```

#### `RelayProtocolRoute.create.Options`

Options for `create`.

```ts
type Options = Readonly<{
    /** Route name; set distinct names to configure several Relay endpoints. @default relay-protocol */
    name?: string | undefined;
    /** Relay API base URL. @default https://api.relay.link */
    url?: string | undefined;
    /** Fetch implementation override. @default globalThis.fetch */
    fetch?: typeof globalThis.fetch | undefined;
    /** Request a strict single-use deposit address; unsupported origins reject the quote. */
    useDepositAddress?: boolean | undefined;
    /** Validate executable source debits, gas maxima, and quote validity before submission. */
    guarantees(input: Readonly<{
        quote: RelayProtocolRoute.ApiQuote;
        request: CrossChain.Request;
    }>): MaybePromise<RelayProtocolRoute.Limits>;
    /** Sign and submit the revalidated quote within the saved `limits`. */
    submit(input: Readonly<{
        quote: RelayProtocolRoute.ApiQuote;
        limits: RelayProtocolRoute.Limits;
        request: CrossChain.Request;
    }>): MaybePromise<{
        reference: string;
    }>;
    /** Recover via operation.quote.reference even when no submission reference was saved. */
    status: CrossChain.Route<CrossChain.BoundedQuote>['status'];
}>;
```

#### `RelayProtocolRoute.ApiQuote`

A parsed Relay Protocol quote response. Typed fields are validated, and `details` matches the request; other provider-specific fields are untrusted.

```ts
type ApiQuote = Readonly<Record<string, unknown>> & Readonly<{
    details: Readonly<Record<string, unknown>> & Readonly<{
        currencyIn: RelayProtocolRoute.CurrencyAmount;
        currencyOut: RelayProtocolRoute.CurrencyAmount;
        recipient: string;
        sender: string;
    }>;
    steps: readonly RelayProtocolRoute.Step[];
}>;
```

#### `RelayProtocolRoute.CurrencyAmount`

A source or destination amount in a Relay Protocol quote.

```ts
type CurrencyAmount = Readonly<Record<string, unknown>> & Readonly<{
    /** Canonical decimal integer string in atomic units. */
    amount: string;
    currency: Readonly<Record<string, unknown>> & Readonly<{
        address: string;
        chainId: number;
    }>;
}>;
```

#### `RelayProtocolRoute.Item`

One executable or checkable item in a Relay Protocol step.

```ts
type Item = Readonly<Record<string, unknown>> & Readonly<{
    check?: (Readonly<Record<string, unknown>> & Readonly<{
        endpoint?: string | undefined;
        method?: string | undefined;
    }>) | undefined;
    data?: RelayProtocolRoute.Tx | undefined;
    status?: string | undefined;
}>;
```

#### `RelayProtocolRoute.Limits`

Executable spending bounds; `submit` must enforce them against the signed wallet actions.

```ts
type Limits = Pick<CrossChain.BoundedQuote, 'maxAmountIn' | 'fees' | 'expiresAt'>;
```

#### `RelayProtocolRoute.Step`

One Relay Protocol execution step.

```ts
type Step = Readonly<Record<string, unknown>> & Readonly<{
    id?: string | undefined;
    items?: readonly RelayProtocolRoute.Item[] | undefined;
    kind?: string | undefined;
    requestId?: string | undefined;
    depositAddress?: string | undefined;
}>;
```

#### `RelayProtocolRoute.Tx`

Transaction fields returned in a Relay Protocol step. Execution must validate them before use.

```ts
type Tx = Readonly<Record<string, unknown>> & Readonly<{
    chainId?: number | undefined;
    data?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    value?: string | undefined;
}>;
```

## `machine-fetch/stores/file`

### `FileStore`

A Node operation store that keeps one file per operation on a local macOS or Linux filesystem.

#### `FileStore.create`

Creates an operation store in `directory`, which must not be shared with other data.

```ts
const create: (directory: string) => CrossChain.OperationStore
```

#### `FileStore.create.ErrorType`

Errors `create` can throw.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.OperationStoreErrorType | Errors.GlobalErrorType;
```

## `machine-fetch/stores/local-storage`

### `LocalStorageStore`

A browser operation store backed by `localStorage`, with Web Locks coordinating tabs.

#### `LocalStorageStore.create`

Creates an operation store in browser storage. Site-data clearing erases its records.

```ts
const create: (options?: create.Options) => CrossChain.OperationStore
```

#### `LocalStorageStore.create.ErrorType`

Errors `create` can throw.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.OperationStoreErrorType | Errors.GlobalErrorType;
```

#### `LocalStorageStore.create.Options`

Options for `create`.

```ts
type Options = Readonly<{
    /** Namespace within localStorage. @default machine-fetch:operations */
    prefix?: string | undefined;
    /** Storage to write; `key` and `length` enumerate operations for `list`. @default globalThis.localStorage */
    storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'> | undefined;
    /** Lock manager for atomic cross-tab claims. @default navigator.locks */
    locks?: Pick<LockManager, 'request'> | undefined;
}>;
```

## `machine-fetch/stores/memory`

### `MemoryStore`

An in-memory operation store for tests and short-lived processes; records do not survive a restart.

#### `MemoryStore.create`

Creates an empty in-memory operation store.

```ts
const create: () => CrossChain.OperationStore
```

## `machine-fetch/tempo`

### `TempoDexFunder`

Funds Mppx Tempo payments through the canonical Stablecoin DEX, atomically with the payment.

#### `TempoDexFunder.create`

Creates a funder that swaps into the requested TIP-20 token atomically with the payment.

```ts
import { TempoDexFunder } from 'machine-fetch/tempo'

MppxFetch.create({ methods, funders: [TempoDexFunder.create()] })
```

```ts
const create: (options?: create.Options) => Funder.Funder<TempoDexFunder.Context>
```

#### `TempoDexFunder.create.ErrorType`

Errors `create` can throw while validating options.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType;
```

#### `TempoDexFunder.create.Options`

Options for `create`.

```ts
type Options = Readonly<{
    /** Tempo chain ID; set explicitly for testnet or local Tempo nodes. @default 4217 (Tempo mainnet) */
    chainId?: number | undefined;
    /**
     * Funding tokens to try first, in order. Mppx appends pathUSD and USDC to every swap list, so
     * this sets priority and is not an allowlist. Inputs that are the requested token, or in another
     * currency under `sameCurrencyOnly`, are skipped; when none remains, auto-swap is disabled for
     * that payment. A bare address is a USD token; pass `{ address, currency }` for any other
     * currency.
     * @default [pathUSD, USDC]
     */
    preferredInputs?: readonly (Address | TempoDexFunder.Token)[] | undefined;
    /**
     * Requested tokens eligible for automatic acquisition, in the same form as `preferredInputs`.
     * @default [pathUSD, USDC]
     */
    outputs?: readonly (Address | TempoDexFunder.Token)[] | undefined;
}>;
```

#### `TempoDexFunder.Context`

Mppx Tempo charge context that `tempoDexFunder` supplies for each payment.

```ts
type Context = Readonly<{
    /**
     * `false` disables auto-swap for the payment. Otherwise Mppx tries `tokenIn` in order, then its
     * own pathUSD and USDC defaults, with `slippage` in percent.
     */
    autoSwap: false | Readonly<{
        tokenIn: readonly Address[];
        slippage: number;
    }>;
}>;
```

#### `TempoDexFunder.Token`

A TIP-20 token and its reference currency.

```ts
type Token = Readonly<{
    address: Address;
    /** Reference currency reported by the token, such as USD or EUR. */
    currency: string;
}>;
```

## `machine-fetch/x402`

### `X402Fetch`

Paid Fetch for an existing official x402 client. Mppx also pays x402 challenges; use this only when your app already configures `@x402/fetch`.

#### `X402Fetch.client`

Exposes a configured x402 client as a payment client for `MachineFetch.create`.

```ts
const client: (client: x402Client, options?: client.Options) => Payment.Client<never>
```

#### `X402Fetch.client.Options`

Transport options for `client`.

```ts
type Options = Readonly<{
    /** Unwrapped transport used for both the initial request and paid retry. @default globalThis.fetch */
    fetch?: typeof globalThis.fetch | undefined;
}>;
```

#### `X402Fetch.from`

Wraps a configured x402 client, keeping its registered schemes and hooks.

```ts
import { X402Fetch } from 'machine-fetch/x402'

const fetchPaid = X402Fetch.from(x402, { policy })
```

```ts
const from: (client: x402Client, options?: from.Options) => MachineFetch.MachineFetch
```

#### `X402Fetch.from.ErrorType`

Errors `from` can throw while validating options.

```ts
type ErrorType = Errors.InvalidConfigurationErrorType | Errors.GlobalErrorType;
```

#### `X402Fetch.from.Options`

Options for `from`: machine-fetch's options plus the transport for paid requests.

```ts
type Options = Omit<MachineFetch.create.Options, 'client'> & X402Fetch.client.Options;
```

#### `X402Fetch.requirement`

Normalizes an x402 payment context into the requirement policy and funders evaluate.

```ts
const requirement: (context: PaymentCreationContext) => Payment.Requirement
```
