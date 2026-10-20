# API reference

<!-- Generated from TSDoc comments by API Extractor. Do not edit; run `pnpm docs:api`. -->

Behavior is specified in [SPEC.md](../SPEC.md); guides are in [INTEGRATIONS.md](./INTEGRATIONS.md).

| Entry point | Exports |
| --- | --- |
| [`machine-fetch`](#machine-fetch) | 28 |
| [`machine-fetch/adapters/mppx`](#machine-fetchadaptersmppx) | 10 |
| [`machine-fetch/adapters/x402`](#machine-fetchadaptersx402) | 5 |
| [`machine-fetch/funders/cross-chain`](#machine-fetchfunderscross-chain) | 1 |
| [`machine-fetch/funders/evm`](#machine-fetchfundersevm) | 2 |
| [`machine-fetch/funders/tempo`](#machine-fetchfunderstempo) | 4 |
| [`machine-fetch/interfaces`](#machine-fetchinterfaces) | 21 |
| [`machine-fetch/interfaces/evm`](#machine-fetchinterfacesevm) | 21 |
| [`machine-fetch/presets`](#machine-fetchpresets) | 4 |
| [`machine-fetch/routes/privy`](#machine-fetchroutesprivy) | 9 |
| [`machine-fetch/routes/relay-protocol`](#machine-fetchroutesrelay-protocol) | 8 |
| [`machine-fetch/stores/file`](#machine-fetchstoresfile) | 1 |
| [`machine-fetch/stores/local-storage`](#machine-fetchstoreslocal-storage) | 2 |
| [`machine-fetch/stores/memory`](#machine-fetchstoresmemory) | 1 |

## `machine-fetch`

### `fundPayment(paymentPlan, context?)`

Runs the plan's funder, if any. Only plans returned by [`planPayment`](#planpayment) are accepted, so a modified copy cannot bypass the policy it was validated against.

```ts
export declare function fundPayment<context = never>(paymentPlan: PaymentPlan<context>, context?: Partial<PaymentContext>): Promise<PaymentPreparation<context> | undefined>;
```

### `machineFetch(options)`

Creates a Fetch-compatible client that prepares funds before payment signing.

```ts
export declare function machineFetch<context = never>(options: MachineFetchOptions<context>): MachineFetch;
```

### `planPayment(initial, options?)`

Resolves metadata, selects one funder, and validates policy without moving funds.

```ts
export declare function planPayment<context = never>(initial: PaymentRequirement, options?: Readonly<{
    policy?: PaymentPolicy;
    funders?: readonly Funder<context>[];
}>): Promise<PaymentPlan<context>>;
```

### `class DisposedError`

A disposed payment wrapper or x402 binding was called.

```ts
export declare class DisposedError extends MachineFetchError
```

### `DisposedErrorType`

[`DisposedError`](#disposederror) narrowed by `name`.

```ts
export type DisposedErrorType = DisposedError & {
    name: 'DisposedError';
};
```

### `class FundingError`

A funder could not prepare the required asset, and no funds moved. Custom funders throw it directly; `code` is FUNDING_FAILED unless a subclass sets it.

```ts
export declare class FundingError extends MachineFetchError
```

### `FundingErrorCode`

Codes raised by [`FundingError`](#fundingerror) and its subclasses.

```ts
export type FundingErrorCode = 'FUNDING_FAILED' | 'NO_ROUTE' | 'INSUFFICIENT_FUNDS' | 'RECOVERY_REQUIRED';
```

### `FundingErrorType`

[`FundingError`](#fundingerror) narrowed by `name`; `code` is FUNDING_FAILED.

```ts
export type FundingErrorType = FundingError & {
    name: 'FundingError';
    code: 'FUNDING_FAILED';
};
```

### `class FundingRecoveryError`

Funding may have moved assets; reconcile `operationId` before retrying under a new one.

```ts
export declare class FundingRecoveryError extends FundingError
```

### `FundingRecoveryErrorType`

[`FundingRecoveryError`](#fundingrecoveryerror) narrowed by `name`.

```ts
export type FundingRecoveryErrorType = FundingRecoveryError & {
    name: 'FundingRecoveryError';
};
```

### `class InsufficientFundsError`

The configured account does not have enough spendable balance.

```ts
export declare class InsufficientFundsError extends FundingError
```

### `InsufficientFundsErrorType`

[`InsufficientFundsError`](#insufficientfundserror) narrowed by `name`.

```ts
export type InsufficientFundsErrorType = InsufficientFundsError & {
    name: 'InsufficientFundsError';
};
```

### `class InvalidConfigurationError`

Options are invalid, or an API is misused. Raised before any funds move.

```ts
export declare class InvalidConfigurationError extends MachineFetchError
```

### `InvalidConfigurationErrorType`

[`InvalidConfigurationError`](#invalidconfigurationerror) narrowed by `name`.

```ts
export type InvalidConfigurationErrorType = InvalidConfigurationError & {
    name: 'InvalidConfigurationError';
};
```

### `class InvalidPaymentError`

The payment challenge is malformed, or a `Money` limit has no token metadata to compare.

```ts
export declare class InvalidPaymentError extends PaymentPolicyError
```

### `InvalidPaymentErrorType`

[`InvalidPaymentError`](#invalidpaymenterror) narrowed by `name`.

```ts
export type InvalidPaymentErrorType = InvalidPaymentError & {
    name: 'InvalidPaymentError';
};
```

### `class LimitExceededError`

The payment exceeds `maxPayment`, or its asset has no `maxPayment` entry.

```ts
export declare class LimitExceededError extends PaymentPolicyError
```

### `LimitExceededErrorType`

[`LimitExceededError`](#limitexceedederror) narrowed by `name`.

```ts
export type LimitExceededErrorType = LimitExceededError & {
    name: 'LimitExceededError';
};
```

### `class MachineFetchError`

Base error for machine-fetch failures. Narrow on the class, on `name`, or on `code`, never on the message. `shortMessage` is the one-line summary; `message` adds context, a hint, and a link to the error reference.

```ts
export declare class MachineFetchError extends Error
```

### `MachineFetchErrorCode`

Stable, machine-readable failure reasons; messages are for people and may change. Minor releases may add codes, so handle unknown codes with a default branch instead of an exhaustive switch.

```ts
export type MachineFetchErrorCode = 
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

### `MachineFetchErrorOptions`

Options shared by every machine-fetch error.

```ts
export type MachineFetchErrorOptions = Readonly<{
    /** The underlying failure. Its message is not copied into this error's message. */
    cause?: unknown;
    /** Bounded, safe diagnostic detail appended to the message. */
    details?: string;
    /** Extra context lines rendered between the summary and the hint. */
    metaMessages?: readonly string[];
}>;
```

### `MachineFetchErrorType`

Every error machine-fetch raises, discriminated by `name` (or `code`). A paid request can also reject with upstream errors from Fetch, the protocol client, or a funder, so keep a default branch.

```ts
export type MachineFetchErrorType = DisposedErrorType | InvalidConfigurationErrorType | InvalidPaymentErrorType | LimitExceededErrorType | FundingErrorType | NoRouteErrorType | InsufficientFundsErrorType | FundingRecoveryErrorType | OperationStoreErrorType;
```

### `class NoRouteError`

No trusted route could acquire the required asset; `cause` preserves quote failures.

```ts
export declare class NoRouteError extends FundingError
```

### `NoRouteErrorType`

[`NoRouteError`](#norouteerror) narrowed by `name`.

```ts
export type NoRouteErrorType = NoRouteError & {
    name: 'NoRouteError';
};
```

### `class OperationStoreError`

An operation store rejected a read or write; never treat this as an absent operation.

```ts
export declare class OperationStoreError extends MachineFetchError
```

### `OperationStoreErrorType`

[`OperationStoreError`](#operationstoreerror) narrowed by `name`.

```ts
export type OperationStoreErrorType = OperationStoreError & {
    name: 'OperationStoreError';
};
```

### `class PaymentPolicyError`

A payment was rejected by local safety policy before anything was signed or any funds moved.

```ts
export declare abstract class PaymentPolicyError extends MachineFetchError
```

### `PolicyErrorCode`

Codes raised by [`PaymentPolicyError`](#paymentpolicyerror).

```ts
export type PolicyErrorCode = 'INVALID_PAYMENT' | 'LIMIT_EXCEEDED';
```

## `machine-fetch/adapters/mppx`

### `fromMppx(client, options?)`

Adapts an existing Mppx client, reusing its methods, transport, and raw fetch. Mppx does not expose its other create-time settings, so supply `attestation`, `acceptPaymentPolicy`, `maxPaymentRetries`, `orderChallenges`, and `paymentPreferences` again in `options`; omitted settings take Mppx's defaults for an unpolyfilled client, so `acceptPaymentPolicy` defaults to `'always'`. The client's `onChallenge` and event handlers are not used.

```ts
export declare function fromMppx<const methods extends Mppx.Methods, const transport extends Transport.AnyTransport>(client: MppxClient<methods, transport>, options?: FromMppxOptions<methods, transport>): PaymentClient<unknown>;
```

### `mppxExtension(options?)`

Creates an Mppx CLI extension backed by machine-fetch policy and funders. Each payment uses the host's operation ID, or a random one, and the host's signal, when it supplies one.

```ts
export declare function mppxExtension(options?: MppxExtensionOptions): MppxExtension;
```

### `mppxFetch(options)`

Creates a paid Fetch function from Mppx methods and machine-fetch policy.

```ts
export declare function mppxFetch<const methods extends Mppx.Methods, const transport extends Transport.AnyTransport = Transport.Transport>(options: MppxFetchOptions<methods, transport>): MachineFetch;
```

### `mppxRequirement(challenge)`

Converts an MPP or Mppx-translated x402 challenge to the common model.

```ts
export declare function mppxRequirement(challenge: Challenge.Challenge): PaymentRequirement;
```

### `FromMppxOptions`

Mppx create-time settings that an existing client does not expose: `attestation`, `acceptPaymentPolicy`, `maxPaymentRetries`, `orderChallenges`, and `paymentPreferences`.

```ts
export type FromMppxOptions<methods extends Mppx.Methods = Mppx.Methods, transport extends Transport.AnyTransport = Transport.Transport> = Readonly<Omit<Mppx.create.Config<methods, transport>, 'fetch' | 'methods' | 'onChallenge' | 'polyfill' | 'transport'>>;
```

### `MppxClient`

Public Mppx client accepted by [`fromMppx`](#frommppx).

```ts
export type MppxClient<methods extends Mppx.Methods = Mppx.Methods, transport extends Transport.AnyTransport = Transport.Transport> = Readonly<{
    methods: methods;
    rawFetch: Mppx.Mppx<readonly [], transport>['rawFetch'];
    transport: transport;
}>;
```

### `MppxExtension`

Mppx CLI payment-extension contract, also usable by hosts that drive Mppx directly.

```ts
export type MppxExtension = Readonly<{
    preparePayment(context: Readonly<{
        challenge: Challenge.Challenge;
        credentialContext?: unknown;
        signal?: AbortSignal;
        /**
         * Caller-chosen operation ID; defaults to a random UUID. Persist it before calling so funding
         * interrupted by a crash can be recovered; use one ID per payment.
         */
        operationId?: string;
        /**
         * Account that will sign the credential; funders reject delivering funds to another. Defaults
         * to the extension's configured `payer` and must match it when both are set.
         */
        payer?: string;
    }>): MaybePromise<MppxPreparation | undefined>;
}>;
```

### `MppxExtensionOptions`

Machine-fetch options accepted by [`mppxExtension`](#mppxextension); funders may return any Mppx context.

```ts
export type MppxExtensionOptions = Readonly<Omit<MachineFetchOptions<unknown>, 'client'> & {
    /** Combines existing method context with context returned by a funder. */
    compose?(current: unknown, prepared: unknown): unknown;
}>;
```

### `MppxFetchOptions`

Mppx and machine-fetch options for the direct Fetch wrapper; funders may return Mppx context.

```ts
export type MppxFetchOptions<methods extends Mppx.Methods = Mppx.Methods, transport extends Transport.AnyTransport = Transport.Transport> = Readonly<Omit<Mppx.create.Config<methods, transport>, 'onChallenge' | 'polyfill'> & Omit<MachineFetchOptions<unknown>, 'client'>>;
```

### `MppxPreparation`

Credential context for Mppx and, when a funder reported it, the funding evidence.

```ts
export type MppxPreparation = Readonly<{
    /** Replaces the method-specific context supplied to credential creation. */
    credentialContext?: unknown;
    /** Funding evidence from the funder; not proof of payment settlement. */
    funding?: FundingReceipt;
}>;
```

## `machine-fetch/adapters/x402`

### `fromX402(client, options?)`

Adapts an existing official x402 client and preserves all registered schemes and policies. While bound, the client creates payments only through the bound fetch; other credential creation on it is rejected. After `dispose`, the binding's fetch rejects and the client may be rebound.

```ts
export declare function fromX402(client: x402Client, options?: FromX402Options): PaymentClient<never>;
```

### `x402Fetch(client, options?)`

Wraps an existing official x402 client as a paid Fetch function.

```ts
export declare function x402Fetch(client: x402Client, options?: X402FetchOptions): MachineFetch;
```

### `x402Requirement(context)`

Converts an official x402 selection to the common payment model.

```ts
export declare function x402Requirement(context: PaymentCreationContext): PaymentRequirement;
```

### `FromX402Options`

Options for adapting an existing official x402 client.

```ts
export type FromX402Options = Readonly<{
    /** Unwrapped transport used for both the initial request and paid retry. @default globalThis.fetch */
    fetch?: typeof globalThis.fetch | undefined;
}>;
```

### `X402FetchOptions`

Core machine-fetch options for the x402 convenience wrapper; funders cannot return context.

```ts
export type X402FetchOptions = Omit<MachineFetchOptions, 'client'> & FromX402Options;
```

## `machine-fetch/funders/cross-chain`

### `crossChainFunder(options)`

Creates a funder that obtains an exact payment shortfall through trusted cross-chain routes. Payment funding uses the request's operation ID as its durable operation ID.

```ts
export declare function crossChainFunder(options: CrossChainFunderOptions): CrossChainFunder;
```

## `machine-fetch/funders/evm`

### `evmFunder(options)`

Creates a funder that acquires exact EVM payment assets through caller-trusted routes. It does not enforce `maxFundingSpend`, so payment funding rejects that policy before calling it.

```ts
export declare function evmFunder(options: EvmFunderOptions): Funder;
```

### `evmRoute(route)`

Validates a caller-owned route and returns a frozen snapshot of its route fields.

```ts
export declare function evmRoute(route: EvmRoute): EvmRoute;
```

## `machine-fetch/funders/tempo`

### `tempoDexFunder(options?)`

Uses Mppx's atomic canonical Tempo stablecoin DEX path.

Slippage comes from machine-fetch `maxSlippageBps`; method-level Mppx auto-swap configuration is unnecessary because the funder supplies credential context immediately before signing. With `sameCurrencyOnly`, only inputs in the requested token's currency are offered to the swap, and swaps into a non-USD token are disabled because Mppx's appended inputs are USD. It does not enforce `maxFundingSpend`, so payment funding rejects that policy before calling it.

```ts
export declare function tempoDexFunder(options?: TempoDexFunderOptions): Funder<TempoDexContext>;
```

### `TempoDexContext`

Mppx Tempo charge context that [`tempoDexFunder`](#tempodexfunder) supplies for each payment.

```ts
export type TempoDexContext = Readonly<{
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

### `TempoDexFunderOptions`

Options for Mppx's canonical Tempo stablecoin DEX route.

```ts
export type TempoDexFunderOptions = Readonly<{
    /** Tempo chain ID; set explicitly for testnet or local Tempo nodes. Defaults to mainnet. */
    chainId?: number;
    /**
     * Funding tokens to try first, in order; defaults to canonical pathUSD then USDC. Mppx appends
     * pathUSD and USDC to every swap list, so this sets priority and is not an allowlist.
     * Inputs that are the requested token, or in another currency under `sameCurrencyOnly`, are
     * skipped; when none remains, auto-swap is disabled for that payment. A bare address is a USD
     * token; pass `{ address, currency }` for any other currency.
     */
    preferredInputs?: readonly (Address | TempoToken)[];
    /**
     * Requested tokens eligible for automatic acquisition, in the same form as `preferredInputs`;
     * defaults to canonical pathUSD and USDC.
     */
    outputs?: readonly (Address | TempoToken)[];
}>;
```

### `TempoToken`

A TIP-20 token and its reference currency.

```ts
export type TempoToken = Readonly<{
    address: Address;
    /** Reference currency reported by the token, such as USD or EUR. */
    currency: string;
}>;
```

## `machine-fetch/interfaces`

### `AcquiredReceipt`

Evidence that the payment asset was acquired; not proof of payment settlement.

```ts
export type AcquiredReceipt = Readonly<{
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
        amount?: bigint;
    }>;
    /** Payment asset acquired; `amount` is the acquired shortfall in atomic units. */
    output: Readonly<{
        network: string;
        asset: string;
        amount: bigint;
    }>;
    /** Source-specific transaction or completion reference. */
    reference?: string;
}>;
```

### `AssetAmount`

An atomic amount of one asset on one network. EVM addresses match case-insensitively.

```ts
export type AssetAmount = Readonly<{
    network: string;
    asset: string;
    /** Non-negative amount in atomic units of asset. */
    amount: bigint;
}>;
```

### `AvailableReceipt`

Evidence that the payment asset was already held.

```ts
export type AvailableReceipt = Readonly<{
    status: 'available';
    /** Network holding the payment asset. */
    network: string;
    asset: string;
    /** Atomic payment amount confirmed available. */
    amount: bigint;
}>;
```

### `BeforePayment`

Hook called immediately before a protocol client creates a credential.

```ts
export type BeforePayment<context = never> = (requirement: PaymentRequirement, context: PaymentContext) => Promise<PaymentPreparation<context> | undefined>;
```

### `BoundPaymentClient`

A payment client bound to machine-fetch's pre-payment hook.

```ts
export type BoundPaymentClient = Readonly<{
    /** Protocol-aware transport; pass `context` to every hook call made for this request. */
    fetch(input: RequestInfo | URL, init: RequestInit | undefined, context: PaymentContext): Promise<Response>;
    /** Unwrapped transport that bypasses payment handling and local policy. */
    raw: typeof globalThis.fetch;
    /** Release adapter state; afterwards `fetch` must reject without creating credentials. */
    dispose?(): void;
}>;
```

### `FundContext`

Context available while a funder prepares funds.

```ts
export type FundContext = PaymentContext & Readonly<{
    /** Validated funding controls that custom funders are responsible for enforcing. */
    policy: ResolvedPaymentPolicy;
}>;
```

### `Funder`

Resolves payment metadata and makes the requested asset available. `context` is the credential context type it may return; the default `never` fits every payment client.

```ts
export type Funder<context = never> = Readonly<{
    /** Stable funder name used for identification and observability. */
    name: string;
    /** Declares that preparation enforces every configured `maxFundingSpend` ceiling. */
    enforcesFundingSpend?: boolean;
    /**
     * Return undefined to decline, or enrich missing metadata while preserving the selected payment.
     * Funders are tried in order; omitting resolve makes this funder a catch-all.
     */
    resolve?(requirement: PaymentRequirement): MaybePromise<PaymentRequirement | undefined>;
    /**
     * Called only for the first matching funder, after policy validation.
     * Ensure the requested balance or return adapter context; rejection aborts credential creation.
     */
    prepare(requirement: PaymentRequirement, context: FundContext): MaybePromise<PaymentPreparation<context> | undefined>;
}>;
```

### `FundingPolicy`

Funding controls shared by payment funding and explicit balance replenishment.

```ts
export type FundingPolicy = Readonly<{
    /** Per-funding-operation ceilings, including gas; every debited asset needs a limit. */
    maxFundingSpend?: readonly AssetAmount[];
    /** Restricts funding to matching reference currencies. Custom funders must enforce it. @default true */
    sameCurrencyOnly?: boolean;
    /** Maximum funding slippage, an integer from 0 to 10000 basis points. @default 100 */
    maxSlippageBps?: number;
    /** Funding deadline, an integer from 1 to 86400 seconds; not an HTTP/RPC timeout. @default 30 */
    deadlineSeconds?: number;
}>;
```

### `FundingReceipt`

Evidence that a payment asset was already available or acquired.

```ts
export type FundingReceipt = AvailableReceipt | AcquiredReceipt;
```

### `MachineFetch`

A Fetch-compatible function with an unwrapped escape hatch.

```ts
export type MachineFetch = {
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

### `MachineFetchEvent`

Lifecycle event emitted for observability; `operationId` correlates events of one Fetch call. Minor releases may add event types, so ignore unknown types instead of switching exhaustively.

```ts
export type MachineFetchEvent = Readonly<{
    operationId: string;
    requirement: PaymentRequirement;
}> & (Readonly<{
    type: 'payment.challenge';
}> | Readonly<{
    type: 'funding.complete';
    funder: string;
    receipt: FundingReceipt;
}> | Readonly<{
    type: 'payment.ready';
}> | Readonly<{
    type: 'payment.failed';
    error: Error;
}>);
```

### `MachineFetchOptions`

Options accepted by [`machineFetch`](#machinefetch).

```ts
export type MachineFetchOptions<context = never> = Readonly<{
    /** Protocol adapter responsible for negotiation, signing, and paid retries. */
    client: PaymentClient<context>;
    /** Ordered funders; only the first match prepares funds. Defaults to none. */
    funders?: readonly Funder<context>[] | undefined;
    /** Local limits applied before funding and signing; maxPayment is unset by default. */
    policy?: PaymentPolicy | undefined;
    /**
     * Account that signs this wrapper's payment credentials, such as the x402 signer address. Every
     * request carries it in `PaymentContext`, so funders that deliver funds to an account reject a
     * payment they would fund for a different one. Unset, funders cannot check the payer.
     */
    payer?: string | undefined;
    /** Observer called without blocking payment; failures are ignored. Do not log sensitive metadata. */
    onEvent?: ((event: MachineFetchEvent) => MaybePromise<void>) | undefined;
}>;
```

### `MaybePromise`

A value or a promise for that value.

```ts
export type MaybePromise<value> = value | Promise<value>;
```

### `Money`

A human-readable payment ceiling.

```ts
export type Money = Readonly<{
    /** Non-negative base-10 decimal string, without exponent notation. */
    amount: string;
    /** Reference currency matched case-insensitively against the payment metadata. */
    currency: string;
}>;
```

### `PaymentClient`

Adapter implemented by an MPP, x402, or future payment client. `context` is the credential context type the client accepts from funders; `never` means funders cannot provide one.

```ts
export type PaymentClient<context = never> = Readonly<{
    /**
     * Bind the pre-payment hook. Hook rejection must stop signing and propagate to the caller.
     * Declared as a property so the credential context type is checked strictly.
     */
    bind: (options: Readonly<{
        beforePayment: BeforePayment<context>;
    }>) => BoundPaymentClient;
}>;
```

### `PaymentContext`

Identity and cancellation of one paid Fetch call, shared by every hook and funder it reaches.

```ts
export type PaymentContext = Readonly<{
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
    payer?: string;
}>;
```

### `PaymentPlan`

A selected payment after metadata resolution and policy validation. Only plans returned by `planPayment` can be funded; copies and hand-built plans are rejected.

```ts
export type PaymentPlan<context = never> = Readonly<{
    requirement: PaymentRequirement;
    policy: ResolvedPaymentPolicy;
    /** The first matching funder; absent when the payment proceeds directly. */
    funder?: Funder<context>;
}>;
```

### `PaymentPolicy`

Safety policy applied before any payment credential is created.

```ts
export type PaymentPolicy = FundingPolicy & Readonly<{
    /**
     * Per-payment ceiling; unset means no ceiling. A display amount rejects payments without
     * matching currency and decimals; asset amounts reject payments in any unlisted asset.
     */
    maxPayment?: Money | readonly AssetAmount[];
}>;
```

### `PaymentPreparation`

Data returned after a funder prepares a selected payment. `context` is credential context for the protocol adapter; its type is fixed by the adapter's [`PaymentClient`](#paymentclient) parameter.

```ts
export type PaymentPreparation<context = never> = Readonly<{
    context?: context;
    /** Optional funding evidence; does not establish final payment settlement. */
    funding?: FundingReceipt;
}>;
```

### `PaymentRequirement`

A chain-agnostic payment challenge selected by a protocol client.

```ts
export type PaymentRequirement = Readonly<{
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
    recipient?: string;
    /** Resource selected by the protocol client; funders must preserve it. */
    resource?: string;
    /** Reference currency used for display-value limits and same-currency funding. */
    currency?: string;
    /** Number of atomic decimal places, an integer from 0 to 255, used for display-value limits. */
    decimals?: number;
    /** Protocol data may be untrusted. Never include credentials, signatures, or private keys. */
    metadata?: Readonly<Record<string, unknown>>;
}>;
```

### `ResolvedPaymentPolicy`

Fully resolved policy passed to funders; funding controls carry their defaults.

```ts
export type ResolvedPaymentPolicy = Pick<PaymentPolicy, 'maxPayment' | 'maxFundingSpend'> & Required<Pick<PaymentPolicy, 'sameCurrencyOnly' | 'maxSlippageBps' | 'deadlineSeconds'>>;
```

## `machine-fetch/interfaces/evm`

### `BoundedCrossChainQuote`

Executable delivery and spending guarantees, validated by the trusted route.

```ts
export type BoundedCrossChainQuote = CrossChainQuoteBase & Readonly<{
    amountOut: bigint;
    minAmountOut: bigint;
    maxAmountIn: bigint;
    expiresAt: number;
    /** Complete maximum fees, including source gas and approval transactions. */
    fees: readonly CrossChainFee[];
}>;
```

### `CrossChainFee`

A fee maximum; included fees are already covered by maxAmountIn.

```ts
export type CrossChainFee = AssetAmount & Readonly<{
    kind: 'provider' | 'gas';
    includedInAmountIn: boolean;
}>;
```

### `CrossChainFunder`

Payment funding plus explicit, independently budgeted balance replenishment.

```ts
export type CrossChainFunder = Funder & Readonly<{
    ensureBalance(options: EnsureBalanceOptions): Promise<FundingReceipt | undefined>;
    /** Reconciles an existing operation without quoting or submitting again. */
    recover(operationId: string, options?: Readonly<{
        signal?: AbortSignal;
        deadlineSeconds?: number;
    }>): Promise<FundingReceipt>;
}>;
```

### `CrossChainFunderOptions`

Options for exact-output cross-network payment funding.

```ts
export type CrossChainFunderOptions = Readonly<{
    /** Read the destination balance independently of the relay; return atomic units. */
    balance(account: EvmTokenAccount): MaybePromise<bigint>;
    from: EvmTokenAccount;
    routes: readonly CrossChainRoute[];
    to: EvmTokenAccount;
    /** Maximum simultaneous route quote calls. @default 4 */
    concurrency?: number;
    /** Maximum time allowed for one route quote. @default 10000 */
    timeoutMs?: number;
    /** Durable storage; atomic claims must survive process restarts. */
    operations: CrossChainOperationStore;
    /** Status polling interval. @default 1000 */
    pollIntervalMs?: number;
}>;
```

### `CrossChainOperation`

Durable identity and immutable funding intent saved before any submission.

```ts
export type CrossChainOperation<quote extends CrossChainQuote = CrossChainQuote> = Readonly<{
    id: string;
    route: string;
    requirementKey: string;
    request: Omit<CrossChainRequest, 'signal'>;
    quote: quote;
    reference?: string;
}>;
```

### `CrossChainOperationStore`

Application-owned durable storage; claim must atomically insert only when absent.

```ts
export type CrossChainOperationStore = Readonly<{
    get(id: string): MaybePromise<CrossChainOperation | undefined>;
    /**
     * Every claimed operation that was not released, with its reference when attached, in no
     * particular order. Completed operations are retained, so reconcile each with `recover`.
     */
    list(): MaybePromise<readonly CrossChainOperation[]>;
    claim(operation: CrossChainOperation): MaybePromise<boolean>;
    /** Atomically attach a reference; reject attempts to replace a different reference. */
    setReference(id: string, reference: string): MaybePromise<void>;
    /**
     * Remove a claimed operation that was never submitted, so its ID can be retried with a fresh
     * quote. Must reject when a reference is attached. Without it, such operations stay claimed.
     */
    release?(id: string): MaybePromise<void>;
}>;
```

### `CrossChainQuote`

Quote persisted for resumable bounded or provider-managed execution.

```ts
export type CrossChainQuote = BoundedCrossChainQuote | EstimatedCrossChainQuote;
```

### `CrossChainQuoteBase`

Fields every route-bound exact-output quote carries.

```ts
export type CrossChainQuoteBase = Readonly<{
    /** Quoted input in atomic units of the source asset. */
    amountIn: bigint;
    /** Opaque provider-owned quote data; execution must independently validate it. */
    data?: unknown;
    /** Unix timestamp in seconds; an expired quote cannot execute. */
    expiresAt?: number;
    reference: string;
}>;
```

### `CrossChainRequest`

Inputs shared by every quote for one exact-output relay operation.

```ts
export type CrossChainRequest = Readonly<{
    /** Exact destination shortfall in atomic units of the destination asset. */
    amountOut: bigint;
    /** Unix timestamp in seconds bounding the funding operation. */
    deadline: number;
    from: EvmTokenAccount;
    maxSlippageBps: number;
    /**
     * Shared by quoting and execution: the paid request's operation ID, or the explicit top-up ID.
     * Use it as the provider idempotency key.
     */
    operationId: string;
    /** Cooperative cancellation signal; abort does not prove funds have not moved. */
    signal: AbortSignal;
    to: EvmTokenAccount;
}>;
```

### `CrossChainRoute`

Resumable relay integration. `bounded` routes (the default) must return [`BoundedCrossChainQuote`](#boundedcrosschainquote) guarantees; `provider-managed` routes return estimates and are ineligible under `maxFundingSpend`. Quotes are validated against the mode at runtime.

```ts
export type CrossChainRoute<quote extends CrossChainQuote = CrossChainQuote> = Readonly<{
    name: string;
    executionMode?: 'bounded' | 'provider-managed';
    quote(request: CrossChainRequest): MaybePromise<quote>;
    /** Use request.id for provider idempotency and recovery, before broadcasting. */
    submit(input: Readonly<{
        quote: quote;
        request: CrossChainRequest;
    }>): MaybePromise<{
        reference: string;
    }>;
    /** Recover using operation.id/quote when submit returned no reference; never resubmit. */
    status(operation: CrossChainOperation<quote>, context: Readonly<{
        signal: AbortSignal;
    }>): MaybePromise<CrossChainStatus>;
}>;
```

### `CrossChainStatus`

Provider state; only completed permits payment credential creation.

```ts
export type CrossChainStatus = Readonly<{
    status: 'pending' | 'completed' | 'refunded' | 'actionRequired';
    /** Actual source spend when the provider reports it after completion. */
    amountIn?: bigint;
    /** Actual destination delivery when the provider reports it after completion. */
    amountOut?: bigint;
}>;
```

### `EnsureBalanceOptions`

Explicit replenishment settings for the funder's configured destination account.

```ts
export type EnsureBalanceOptions = Readonly<{
    minimum: bigint;
    target: bigint;
    /** Identity shared by quoting and execution; persist it to reconcile ambiguous submission. */
    operationId: string;
    policy?: FundingPolicy;
    signal?: AbortSignal;
}>;
```

### `EstimatedCrossChainQuote`

Estimate-only quote for providers that bind slippage during their own execution.

```ts
export type EstimatedCrossChainQuote = CrossChainQuoteBase & Readonly<{
    amountOut: bigint;
    minAmountOut: bigint;
    expiresAt: number;
}>;
```

### `EvmClient`

Viem client shape accepted by EVM funders and routes.

```ts
export type EvmClient = Client<Transport, Chain | undefined, Account | undefined>;
```

### `EvmExecuteRequest`

Parameters used to execute a previously returned quote.

```ts
export type EvmExecuteRequest = EvmQuoteRequest & Readonly<{
    quote: EvmQuote;
    /** Maximum atomic input including slippage; bounded execution must enforce it. */
    maxAmountIn: bigint;
}>;
```

### `EvmFunderOptions`

Options for the Viem-backed EVM funder.

```ts
export type EvmFunderOptions = Readonly<{
    /** Trusted metadata for payment assets the server may request. */
    outputs: readonly Token[];
    /** Trusted funding assets the account may spend. */
    inputs: readonly Token[];
    /** Caller-trusted exact-output integrations; never populate from server metadata. */
    routes: readonly EvmRoute[];
    /** Resolve a client for the requested chain; undefined means unavailable. */
    client(chainId: number): MaybePromise<EvmClient | undefined>;
    /** Payer address override; defaults to the resolved client account. */
    account?: Address;
    /** Maximum simultaneous route quote calls. @default 4 */
    concurrency?: number;
    /** Maximum time allowed for one route quote. @default 10000 */
    timeoutMs?: number;
    /** Override ERC-20 balanceOf reads; return atomic units for the requested token. */
    balance?(parameters: Readonly<{
        client: EvmClient;
        account: Address;
        token: EvmToken;
    }>): MaybePromise<bigint>;
}>;
```

### `EvmQuote`

A trusted exact-output route quote.

```ts
export type EvmQuote = Readonly<{
    /** Quoted input in atomic units of tokenIn. */
    amountIn: bigint;
    /** Unix timestamp in seconds after which the quote is invalid. */
    expiresAt?: number;
    /** Opaque route-owned quote data; execution must independently validate it. */
    data?: unknown;
}>;
```

### `EvmQuoteRequest`

Parameters used to quote an exact target amount.

```ts
export type EvmQuoteRequest = Readonly<{
    /** Payer whose funds the route may spend. */
    account: Address;
    /** Operation ID of the paid request being funded; a stable idempotency key for one acquisition. */
    operationId: string;
    /** Exact shortfall to acquire in atomic units of tokenOut. */
    amountOut: bigint;
    chainId: number;
    client: EvmClient;
    /** Unix timestamp in seconds; execution must enforce this bound. */
    deadline: number;
    /** Maximum execution slippage from local policy, in basis points. */
    maxSlippageBps: number;
    signal: AbortSignal;
    tokenIn: EvmToken;
    tokenOut: EvmToken;
}>;
```

### `EvmRoute`

Trusted swap or acquisition integration configured entirely by the caller.

```ts
export type EvmRoute = Readonly<{
    name: string;
    /** Omission requires execution to enforce maxAmountIn; provider-managed is estimate-only. */
    executionMode?: 'bounded' | 'provider-managed';
    quote(request: EvmQuoteRequest): MaybePromise<EvmQuote | undefined>;
    /** Report `amountIn` when actual spend is known; receipts otherwise carry only the quote. */
    execute(request: EvmExecuteRequest): MaybePromise<Readonly<{
        amountIn?: bigint;
        reference?: string;
    }> | undefined>;
}>;
```

### `EvmToken`

Chain-specific token metadata resolved from a Viem token definition.

```ts
export type EvmToken = Readonly<{
    address: Address;
    decimals: number;
    currency?: string | undefined;
    name?: string | undefined;
    symbol?: string | undefined;
}>;
```

### `EvmTokenAccount`

One EVM token held by one owner: the source or destination of cross-chain funding.

```ts
export type EvmTokenAccount = Readonly<{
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

## `machine-fetch/presets`

### `baseUsdcAccount(owner)`

Creates the canonical Base USDC account held by `owner`, such as a relay destination.

```ts
export declare function baseUsdcAccount(owner: Address): EvmTokenAccount;
```

### `baseUsdcToken()`

Returns Base USDC metadata without enabling any route or provider.

```ts
export declare function baseUsdcToken(): Token;
```

### `tempoOusdAccount(owner)`

Creates the canonical Tempo OUSD account held by `owner`, such as a relay source.

```ts
export declare function tempoOusdAccount(owner: Address): EvmTokenAccount;
```

### `tempoOusdToken()`

Returns Tempo mainnet OUSD metadata, from Viem's token registry, without enabling any route.

```ts
export declare function tempoOusdToken(): Token;
```

## `machine-fetch/routes/privy`

### `privyCrossChainRoute(options)`

Creates a resumable, estimate-only Privy route for cross-network exact-output funding. The request ID is Privy's idempotency key, and every accepted wallet action, even a failed one, is returned for persistence so its status is reconciled rather than resubmitted.

```ts
export declare function privyCrossChainRoute(options: PrivyRouteOptions): CrossChainRoute<EstimatedCrossChainQuote>;
```

### `privyEvmRoute(options)`

Creates an estimate-only, exact-output EVM route executed as a Privy wallet action. The request's `operationId` is Privy's idempotency key, so retrying an operation resumes its action rather than swapping again. Once Privy execution may have started, failures are `FundingRecoveryError`s for the operation, with the wallet-action ID as `reference` when it is known.

```ts
export declare function privyEvmRoute(options: PrivyRouteOptions): EvmRoute;
```

### `PrivyAction`

Privy wallet-action fields used for reconciliation and actual-spend reporting.

```ts
export type PrivyAction = Readonly<{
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

### `PrivyAuthorizationContext`

Privy request authorization material passed directly to the SDK.

```ts
export type PrivyAuthorizationContext = Readonly<{
    authorization_private_keys?: string[];
    user_jwts?: string[];
    signatures?: string[];
    sign_fns?: ((payload: Uint8Array) => Promise<string>)[];
}>;
```

### `PrivyClient`

Narrow Privy SDK surface consumed by the adapters.

```ts
export type PrivyClient = Readonly<{
    wallets(): Readonly<{
        swaps(): Readonly<{
            quote(walletId: string, parameters: PrivySwapParameters): Promise<PrivyQuoteResponse>;
            execute(walletId: string, parameters: PrivySwapParameters): Promise<PrivyAction>;
        }>;
        actions: Readonly<{
            get(actionId: string, parameters: Readonly<{
                wallet_id: string;
            }>): Promise<unknown>;
        }>;
    }>;
}>;
```

### `PrivyQuoteResponse`

Privy quote fields validated by machine-fetch.

```ts
export type PrivyQuoteResponse = Readonly<{
    caip2: string;
    destination_caip2?: string;
    input_token: string;
    output_token: string;
    input_amount: string;
    est_output_amount: string;
    minimum_output_amount: string;
    expires_at?: number;
}>;
```

### `PrivyRouteOptions`

Configuration for Privy-managed swap routes.

```ts
export type PrivyRouteOptions = Readonly<{
    client: PrivyClient;
    wallet: PrivyWallet;
    /** Privy signer authorization; retained privately and never copied into quotes or receipts. */
    authorizationContext?: PrivyAuthorizationContext;
    /** Status polling interval for same-chain swaps. @default 1000 */
    pollIntervalMs?: number;
}>;
```

### `PrivySwapParameters`

Exact-output parameters shared by Privy quote and execution calls.

```ts
export type PrivySwapParameters = Readonly<{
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
    authorization_context?: PrivyAuthorizationContext;
    idempotency_key?: string;
}>;
```

### `PrivyWallet`

Privy wallet identity used for signing and wallet actions.

```ts
export type PrivyWallet = Readonly<{
    id: string;
    address: Address;
}>;
```

## `machine-fetch/routes/relay-protocol`

### `relayProtocolRoute(options)`

Creates a resumable Relay route with application-supplied signing and status lookup.

```ts
export declare function relayProtocolRoute(options: RelayProtocolRouteOptions): CrossChainRoute<BoundedCrossChainQuote>;
```

### `RelayApiQuote`

A parsed Relay Protocol quote response. Typed fields are validated, and `details` matches the request; other provider-specific fields are untrusted.

```ts
export type RelayApiQuote = Readonly<Record<string, unknown>> & Readonly<{
    details: Readonly<Record<string, unknown>> & Readonly<{
        currencyIn: RelayProtocolCurrencyAmount;
        currencyOut: RelayProtocolCurrencyAmount;
        recipient: string;
        sender: string;
    }>;
    steps: readonly RelayStep[];
}>;
```

### `RelayItem`

One executable or checkable item in a Relay Protocol step.

```ts
export type RelayItem = Readonly<Record<string, unknown>> & Readonly<{
    check?: Readonly<Record<string, unknown>> & Readonly<{
        endpoint?: string;
        method?: string;
    }>;
    data?: RelayTx;
    status?: string;
}>;
```

### `RelayProtocolCurrencyAmount`

A source or destination amount in a Relay Protocol quote.

```ts
export type RelayProtocolCurrencyAmount = Readonly<Record<string, unknown>> & Readonly<{
    /** Canonical decimal integer string in atomic units. */
    amount: string;
    currency: Readonly<Record<string, unknown>> & Readonly<{
        address: string;
        chainId: number;
    }>;
}>;
```

### `RelayProtocolLimits`

Executable spending bounds; `submit` must enforce them against the signed wallet actions.

```ts
export type RelayProtocolLimits = Pick<BoundedCrossChainQuote, 'maxAmountIn' | 'fees' | 'expiresAt'>;
```

### `RelayProtocolRouteOptions`

Wallet-owned spending bounds and recoverable execution for Relay Protocol.

```ts
export type RelayProtocolRouteOptions = Readonly<{
    /** Route name; set distinct names to configure several Relay endpoints. @default relay-protocol */
    name?: string;
    /** Relay API base URL. @default https://api.relay.link */
    url?: string;
    /** Fetch implementation override. @default globalThis.fetch */
    fetch?: typeof globalThis.fetch;
    /** Request a strict single-use deposit address; unsupported origins reject the quote. */
    useDepositAddress?: boolean;
    /** Validate executable source debits, gas maxima, and quote validity before submission. */
    guarantees(input: Readonly<{
        quote: RelayApiQuote;
        request: CrossChainRequest;
    }>): MaybePromise<RelayProtocolLimits>;
    /** Sign and submit the revalidated quote within the saved `limits`. */
    submit(input: Readonly<{
        quote: RelayApiQuote;
        limits: RelayProtocolLimits;
        request: CrossChainRequest;
    }>): MaybePromise<{
        reference: string;
    }>;
    /** Recover via operation.quote.reference even when no submission reference was saved. */
    status: CrossChainRoute<BoundedCrossChainQuote>['status'];
}>;
```

### `RelayStep`

One Relay Protocol execution step.

```ts
export type RelayStep = Readonly<Record<string, unknown>> & Readonly<{
    id?: string;
    items?: readonly RelayItem[];
    kind?: string;
    requestId?: string;
    depositAddress?: string;
}>;
```

### `RelayTx`

Transaction fields returned in a Relay Protocol step. Execution must validate them before use.

```ts
export type RelayTx = Readonly<Record<string, unknown>> & Readonly<{
    chainId?: number;
    data?: string;
    from?: string;
    to?: string;
    value?: string;
}>;
```

## `machine-fetch/stores/file`

### `fileStore(directory)`

Creates a persistent store in a private directory on a local POSIX filesystem supporting hard links.

Each ID holds numbered generations of immutable files. A generation's single reference file holds either its submission reference or a release marker, so publishing one excludes the other. Releasing lets the next claim create a new generation; nothing is ever deleted, so no write can race a removal. Generation 0 uses the original `<hash>.json` and `<hash>.reference` names, so stores written by, and workers running, earlier versions contend for the same claims.

```ts
export declare function fileStore(directory: string): CrossChainOperationStore;
```

## `machine-fetch/stores/local-storage`

### `localStorageStore(options?)`

Persists browser operations across reloads using localStorage and exclusive Web Locks.

```ts
export declare function localStorageStore(options?: LocalStorageStoreOptions): CrossChainOperationStore;
```

### `LocalStorageStoreOptions`

Browser storage and same-origin locks; use the same prefix in every tab sharing operations.

```ts
export type LocalStorageStoreOptions = Readonly<{
    /** Namespace within localStorage. @default machine-fetch:operations */
    prefix?: string;
    /** Defaults to globalThis.localStorage; `key` and `length` enumerate operations for `list`. */
    storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;
    /** Defaults to navigator.locks; required for atomic cross-tab claims. */
    locks?: Pick<LockManager, 'request'>;
}>;
```

## `machine-fetch/stores/memory`

### `memoryStore()`

Creates isolated process-local state for tests and demos; it does not survive a restart.

```ts
export declare function memoryStore(): CrossChainOperationStore;
```
