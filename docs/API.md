# API reference

<!-- Generated from TSDoc comments by API Extractor. Do not edit; run `pnpm docs:api`. -->

Behavior is specified in [SPEC.md](../SPEC.md); guides are in [INTEGRATIONS.md](./INTEGRATIONS.md).

| Entry point | Modules |
| --- | --- |
| [`machine-fetch`](#machine-fetch) | [`Budget`](#budget), [`Errors`](#errors), [`Funder`](#funder), [`MachineFetch`](#machinefetch), [`Payment`](#payment), [`Policy`](#policy) |
| [`machine-fetch/cross-chain`](#machine-fetchcross-chain) | [`CrossChain`](#crosschain), [`CrossChainFunder`](#crosschainfunder), [`OperationStore`](#operationstore) |
| [`machine-fetch/evm`](#machine-fetchevm) | [`Evm`](#evm), [`EvmFunder`](#evmfunder), [`EvmRoute`](#evmroute) |
| [`machine-fetch/mppx`](#machine-fetchmppx) | [`MppxFetch`](#mppxfetch) |
| [`machine-fetch/privy`](#machine-fetchprivy) | [`PrivyRoute`](#privyroute) |
| [`machine-fetch/relay`](#machine-fetchrelay) | [`RelayProtocolRoute`](#relayprotocolroute) |
| [`machine-fetch/stargate`](#machine-fetchstargate) | [`StargateRoute`](#stargateroute) |
| [`machine-fetch/stores/file`](#machine-fetchstoresfile) | [`FileStore`](#filestore) |
| [`machine-fetch/stores/local-storage`](#machine-fetchstoreslocal-storage) | [`LocalStorageStore`](#localstoragestore) |
| [`machine-fetch/stores/memory`](#machine-fetchstoresmemory) | [`MemoryStore`](#memorystore) |
| [`machine-fetch/x402`](#machine-fetchx402) | [`X402Fetch`](#x402fetch) |

## `machine-fetch`

The protocol-neutral core. Paid Fetch (`MachineFetch`), spending limits (`Policy`), shared budgets (`Budget`), the funder interface (`Funder`), the payment steps (`Payment`), and the shared errors (`Errors`). It does not need mppx.

### `Budget`

Spending caps shared by many payments. A budget is an `authorize` hook: pass it as `authorize`, or call it from your own hook, to reserve each payment against one total.

#### `Budget.create`

Creates a budget of `total`, shared by every payment it authorizes, concurrent ones included. A payment reserves its amount when authorized, is committed once its credential may have reached the server, and is released when nothing was signed or sent. A payment that does not fit what remains fails with `Policy.LimitExceededError` before funding or signing.

```ts
const budget = Budget.create({ total: { value: '5', currency: 'USD' } })
const fetchPaid = MachineFetch.create({ client, funders, authorize: budget })
await fetchPaid(url)
console.log(budget.remaining())
```

```ts
const create: <const total extends Budget.Total>(options: create.Options<total>) => BudgetType<total>
```

#### `Budget.create.ErrorType`

Errors `create` can throw while validating `total`.

#### `Budget.create.Options`

Options for `create`.

#### `Budget.Amount`

The shape of a budget's amounts: `Policy.Money` for a currency total, else `Policy.AssetAmount`.

```ts
type Amount<total extends Budget.Total> = total extends Policy.Money ? Policy.Money : Policy.AssetAmount;
```

#### `Budget.Budget`

A spending cap shared by concurrent payments, usable as machine-fetch's `authorize` hook. Each authorized payment reserves its amount; machine-fetch commits it when a credential may have reached the server and releases it when nothing was signed or sent.

```ts
type Budget<total extends Budget.Total = Budget.Total> = {
    /** Reserves the plan's amount, or throws when it does not fit the remaining budget. */
    <context>(plan: Payment.Plan<context>, context: Payment.Context): MachineFetch.Authorization;
    /** The configured total. */
    readonly total: Budget.Amount<total>;
    /** Total minus spent and reserved amounts. */
    remaining(): Budget.Amount<total>;
    /** Amounts committed by payments whose credential may have reached a server. */
    spent(): Budget.Amount<total>;
    /** Amounts held by payments in flight. */
    reserved(): Budget.Amount<total>;
};
```

#### `Budget.Total`

A budget's total: a display amount in a reference currency, or an amount of one asset.

```ts
type Total = Policy.Money | Policy.AssetAmount;
```

### `Errors`

The base error, shared configuration and store errors, and the union of every error machine-fetch raises. Policy and funding errors live in `Policy` and `Funder`.

#### `class Errors.BaseError`

Base error for machine-fetch failures. Narrow with `instanceof` or on the namespaced `name`, never on the message. `shortMessage` is the one-line summary; `message` adds context, a hint, details, a link to the error's reference, and the machine-fetch version.

```ts
class BaseError extends Error {
  constructor(shortMessage: string, options?: Errors.Options & Readonly<{
        hint?: string | undefined;
        docsPath?: string | undefined;
    }>);
  readonly details: string | undefined;
  readonly docsUrl: string;
  readonly hint: string | undefined;
  readonly metaMessages: readonly string[] | undefined;
  readonly shortMessage: string;
  readonly version: string;
  walk(): unknown;
  walk(match: (error: unknown) => boolean): unknown;
}
```

#### `class Errors.InvalidConfigurationError`

Options are invalid, or an API is misused. Raised before any funds move.

```ts
class InvalidConfigurationError extends Errors.BaseError {
  constructor(shortMessage: string, options?: Errors.Options);
}
```

#### `class Errors.OperationStoreError`

An operation store rejected a read or write; never treat this as an absent operation.

```ts
class OperationStoreError extends Errors.BaseError {
  constructor(shortMessage: string, options?: Errors.Options);
}
```

#### `Errors.BaseErrorType`

`Errors.BaseError` narrowed by `name`; machine-fetch throws only its subclasses.

```ts
type BaseErrorType = Errors.BaseError & {
    name: 'Errors.BaseError';
};
```

#### `Errors.ErrorType`

Every error machine-fetch raises, discriminated by `name`. A paid request can also reject with upstream errors from Fetch, the protocol client, or a funder, so keep a default branch.

```ts
type ErrorType = Errors.ErrorType | Errors.GlobalErrorType;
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

#### `Errors.Name`

The `name` of every error machine-fetch raises.

```ts
type Name = 'Errors.BaseError' | 'Errors.InvalidConfigurationError' | 'Errors.OperationStoreError' | 'MachineFetch.DisposedError' | 'Policy.InvalidPaymentError' | 'Policy.LimitExceededError' | 'Funder.FundingError' | 'Funder.NoRouteError' | 'Funder.InsufficientFundsError' | 'Funder.SourceBalanceError' | 'Funder.FundingLimitError' | 'Funder.FundingRecoveryError' | 'CrossChainFunder.OperationMismatchError';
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

#### `Funder.cheapestRefusal`

The refusal needing the least among `error` and its causes, searched breadth first through `cause` and every `AggregateError`'s `errors`, such as the route quotes a `Funder.NoRouteError` preserves. Pass `type` to consider only `Funder.FundingLimitError`s or only `Funder.SourceBalanceError`s. Without it, a `Funder.FundingLimitError` wins over any `Funder.SourceBalanceError`: its route quoted and passed the route's own checks, so raising the limit to its `required` lets it run. Amounts in different assets are never compared: only refusals in `asset` compete, or, without it, those in the asset of the first refusal found. A cross-chain funder lists its routes' refusals in route order, so that is the first configured route's; pass the funder's `from` to compare source-asset refusals. Ties go to the refusal found first; undefined means no matching refusal was found.

```ts
try {
  await fetchPaid(url, { operationId })
} catch (error) {
  const limit = Funder.cheapestRefusal(error, Funder.FundingLimitError, source)
  if (limit) console.log(`Raise maxFundingSpend to ${limit.required} of ${limit.asset}`)
}
```

```ts
const cheapestRefusal: <refusal extends Funder.Refusal = Funder.Refusal>(error: unknown, type?: (abstract new (...args: never[]) => refusal) | undefined, asset?: Readonly<{
    network: string;
    asset: string;
}> | undefined) => refusal | undefined
```

#### `class Funder.FundingError`

A funder could not prepare the required asset, and no funds moved. Custom funders throw it directly, optionally with their own `hint`.

```ts
class FundingError extends Errors.BaseError {
  constructor(shortMessage: string, options?: Errors.Options & Readonly<{
        hint?: string | undefined;
        docsPath?: string | undefined;
    }>);
}
```

#### `class Funder.FundingLimitError`

Funding would debit more of one asset than a limit allows, so it was refused before anything was signed. With `setting: 'maxFundingSpend'`, a route's quote exceeds that policy ceiling: `required` is its maximum debit of `asset`, fees and gas included, and `limit` the ceiling, zero for an asset with no entry. With `setting: 'spendLimit'`, a Tempo auto-swap input's remaining signer spending limit, `limit`, is below the `required` budget of the swap's approve and pull.

```ts
class FundingLimitError extends Funder.FundingError {
  constructor(amounts: Funder.RefusalAmounts & Readonly<{
        limit: bigint;
        setting?: Funder.LimitSetting | undefined;
    }>, options?: Errors.Options & Readonly<{
        message?: string | undefined;
        hint?: string | undefined;
    }>);
  readonly asset: string;
  readonly limit: bigint;
  readonly network: string;
  readonly required: bigint;
  readonly setting: Funder.LimitSetting;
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
  readonly operationId: string;
  readonly reference: string | undefined;
}
```

#### `class Funder.InsufficientFundsError`

The configured account does not have enough spendable balance.

```ts
class InsufficientFundsError extends Funder.FundingError {
  constructor(shortMessage: string, options?: Errors.Options & Readonly<{
        hint?: string | undefined;
        docsPath?: string | undefined;
    }>);
}
```

#### `class Funder.NoRouteError`

No trusted route could acquire the required asset; `cause` preserves quote failures.

```ts
class NoRouteError extends Funder.FundingError {
  constructor(shortMessage: string, options?: Errors.Options);
}
```

#### `class Funder.SourceBalanceError`

The funding account holds less of the source asset than a route's quote would debit, so the route refused it before signing a transaction that would revert. `required` is the debit the route checked, which includes gas only where the route pays gas in the same asset; `held` is the balance read.

```ts
class SourceBalanceError extends Funder.InsufficientFundsError {
  constructor(amounts: Funder.RefusalAmounts & Readonly<{
        held: bigint;
    }>, options?: Errors.Options & Readonly<{
        message?: string | undefined;
        hint?: string | undefined;
    }>);
  readonly asset: string;
  readonly held: bigint;
  readonly network: string;
  readonly required: bigint;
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
    /**
     * Validated policy, with the funding defaults applied, that custom funders are responsible for
     * enforcing.
     */
    policy: Policy.Policy & Readonly<{
        sameCurrencyOnly: boolean;
        maxSlippageBps: number;
        deadlineMs: number;
    }>;
}>;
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
     * Funding deadline in milliseconds, an integer from 1 to 86400000, that this funder receives in
     * `context.policy.deadlineMs` when policy leaves `deadlineMs` unset. An explicit policy
     * deadline always wins. Declare it when funding routinely outlasts the policy default, as
     * cross-chain delivery does.
     * @default the policy default, 30000
     */
    defaultDeadlineMs?: number | undefined;
    /**
     * Return undefined to decline, or enrich missing metadata while preserving the selected payment.
     * Funders are tried in order; omitting resolve makes this funder a catch-all.
     *
     * A bare requirement vouches for nothing. Return a Funder.Resolution listing the fields in
     * `trusted` whose values come from integrator configuration, such as a configured token's
     * `decimals`; a currency `maxPayment` is enforced only when both `currency` and `decimals`
     * are trusted. Never list a field whose value the server sent.
     */
    resolve?: ((requirement: Payment.Requirement) => Payment.Requirement | Funder.Resolution | undefined | Promise<Payment.Requirement | Funder.Resolution | undefined>) | undefined;
    /**
     * Quotes how the funder would fund `requirement`, one entry per viable route in its preference
     * order, without claiming an operation or moving funds. Return an empty list when no route
     * applies. Omitting it makes `Payment.quote` return no quotes for this funder.
     */
    quote?: ((requirement: Payment.Requirement, context: Funder.QuoteContext) => readonly Funder.Quote[] | Promise<readonly Funder.Quote[]>) | undefined;
    /**
     * Called only for the first matching funder, after policy validation.
     * Ensure the requested balance or return adapter context; rejection aborts credential creation.
     */
    prepare(requirement: Payment.Requirement, context: Funder.Context): Payment.Preparation<context> | undefined | Promise<Payment.Preparation<context> | undefined>;
}>;
```

#### `Funder.FundingErrorType`

`Funder.FundingError` narrowed by `name`.

```ts
type FundingErrorType = Funder.FundingError & {
    name: 'Funder.FundingError';
};
```

#### `Funder.FundingLimitErrorType`

`Funder.FundingLimitError` narrowed by `name`.

```ts
type FundingLimitErrorType = Funder.FundingLimitError & {
    name: 'Funder.FundingLimitError';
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

#### `Funder.LimitSetting`

Which setting bounds a `Funder.FundingLimitError`.

```ts
type LimitSetting = 'maxFundingSpend' | 'spendLimit';
```

#### `Funder.NoRouteErrorType`

`Funder.NoRouteError` narrowed by `name`.

```ts
type NoRouteErrorType = Funder.NoRouteError & {
    name: 'Funder.NoRouteError';
};
```

#### `Funder.Quote`

A funder's estimate of what funding one payment would cost, without moving funds. Amounts are what funding debits on top of the payment itself.

```ts
type Quote = Readonly<{
    /** Route that would fund the payment, or the funder's name when it has a single route. */
    route: string;
    /**
     * Most of each asset funding may debit, fees and gas included, in atomic units; empty when the
     * payment asset is already held.
     */
    maxDebit: readonly Policy.AssetAmount[];
    /** Fees and gas, already included in `maxDebit`, itemized per asset. @default [] */
    fees?: readonly Policy.AssetAmount[] | undefined;
    /** When the quote stops being valid, in milliseconds since the Unix epoch; unset never expires. */
    expiresAt?: number | undefined;
}>;
```

#### `Funder.QuoteContext`

Context available while a funder quotes; quoting claims no operation and moves no funds.

```ts
type QuoteContext = Omit<Funder.Context, 'operationId'>;
```

#### `Funder.Receipt`

Evidence that a payment asset was already available or acquired.

```ts
type Receipt = Funder.AvailableReceipt | Funder.AcquiredReceipt;
```

#### `Funder.Refusal`

A refusal that reports what funding needed.

```ts
type Refusal = Funder.FundingLimitError | Funder.SourceBalanceError;
```

#### `Funder.RefusalAmounts`

The amounts a route refusal reports, in atomic units of `asset` on `network`.

```ts
type RefusalAmounts = Readonly<{
    /** Network of the debited asset. */
    network: string;
    /** The debited asset. */
    asset: string;
    /** What funding through the refusing route needs of `asset`, in atomic units. */
    required: bigint;
}>;
```

#### `Funder.Resolution`

A funder's resolved requirement and the fields it vouches for. Policy compares a currency `maxPayment` only with `currency` and `decimals` listed in `trusted`, so a server that sends a wrong currency or understates decimals cannot shrink the payment it is checked against.

```ts
type Resolution = Readonly<{
    /** The selected payment, with any missing metadata filled in. */
    requirement: Payment.Requirement;
    /** Fields whose values come from integrator configuration, not from the server. */
    trusted: readonly Funder.TrustedField[];
}>;
```

#### `Funder.SourceBalanceErrorType`

`Funder.SourceBalanceError` narrowed by `name`.

```ts
type SourceBalanceErrorType = Funder.SourceBalanceError & {
    name: 'Funder.SourceBalanceError';
};
```

#### `Funder.TrustedField`

Requirement fields a funder can vouch for from integrator configuration.

```ts
type TrustedField = 'currency' | 'decimals';
```

### `MachineFetch`

The paid Fetch function. `create` builds it from any protocol client, such as an mppx client adapted by `MppxFetch.client` in `machine-fetch/mppx`.

#### `MachineFetch.create`

Creates a paid Fetch function from a protocol client, such as an mppx client adapted by `MppxFetch.client`, an x402 client adapted by `X402Fetch.client`, or a custom `Payment.Client`, plus funders, policy, and lifecycle callbacks.

```ts
import { MachineFetch } from 'machine-fetch'
import { MppxFetch } from 'machine-fetch/mppx'
import { Mppx, tempo } from 'mppx/client'

const mppx = Mppx.create({ methods: [tempo.charge({ account })], polyfill: false })
const fetchPaid = MachineFetch.create({
  client: MppxFetch.client(mppx),
  maxPayment: { value: '0.25', currency: 'USD' },
})
const response = await fetchPaid('https://api.example.com/data')
```

```ts
const create: <context = never>(options: create.Options<context>) => MachineFetch.MachineFetch
```

#### `MachineFetch.create.ErrorType`

Errors `create` can throw while validating options.

#### `MachineFetch.create.Options`

Options for `create`: the protocol client plus `MachineFetch.Options`.

#### `MachineFetch.receipt`

Decodes the protocol receipt of a paid response: an MPP `Payment-Receipt` or x402 `PAYMENT-RESPONSE` header that reports success. Returns undefined for a response without one or with a malformed one. The receipt is server data: evidence, not proof of settlement.

```ts
const response = await fetchPaid(url)
const receipt = MachineFetch.receipt(response)
if (receipt?.transactionHash) console.log(receipt.transactionHash)
```

```ts
const receipt: (response: Response) => MachineFetch.Receipt | undefined
```

#### `class MachineFetch.DisposedError`

A disposed payment wrapper or x402 binding was called.

```ts
class DisposedError extends Errors.BaseError {
  constructor(shortMessage: string, options?: Errors.Options);
}
```

#### `MachineFetch.Authorization`

Settles one authorized payment. Machine-fetch calls exactly one of them, at most once: `commit` when a credential may have reached the server, `release` when nothing was signed or sent.

```ts
type Authorization = Readonly<{
    commit?: (() => void) | undefined;
    release?: (() => void) | undefined;
}>;
```

#### `MachineFetch.Authorize`

Approves a planned payment after metadata resolution and policy, before funding. Throw to block it, such as with `Policy.LimitExceededError`; return an authorization to learn how it settled.

```ts
type Authorize<context = never> = (plan: Payment.Plan<context>, context: Payment.Context) => MachineFetch.Authorization | undefined | void | Promise<MachineFetch.Authorization | undefined | void>;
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
    (input: RequestInfo | URL, init?: MachineFetch.RequestInit): Promise<Response>;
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
    onPaymentRequired?: ((event: MachineFetch.PaymentEvent) => unknown) | undefined;
    /** Called after a funder acquired or confirmed the payment asset. */
    onFundingComplete?: ((event: MachineFetch.FundingCompleteEvent) => unknown) | undefined;
    /** Called when the payment passed policy and funding, just before the credential is signed. */
    onPaymentReady?: ((event: MachineFetch.PaymentEvent) => unknown) | undefined;
    /** Called when policy, authorization, funding, signing, or the paid request failed. */
    onPaymentFailed?: ((event: MachineFetch.PaymentFailedEvent) => unknown) | undefined;
    /** Called when the paid request returned a response after a credential was sent. */
    onPaymentComplete?: ((event: MachineFetch.PaymentCompleteEvent) => unknown) | undefined;
}>;
```

#### `MachineFetch.Options`

Options of a paid Fetch function besides its protocol client: funders, trusted tokens, policy, authorization, payer, and lifecycle callbacks.

```ts
type Options<context = never> = MachineFetchOptions<context>;
```

#### `MachineFetch.PaymentCompleteEvent`

Payload of `onPaymentComplete`: the response to the paid request. `requirement` and `amount` are the last payment signed; `credentials` counts every credential sent for this request.

```ts
type PaymentCompleteEvent = MachineFetch.PaymentEvent & Readonly<{
    /** Atomic amount of the last payment signed. */
    amount: bigint;
    /** Credentials signed and sent for this request; above one only with `allowRepay`. */
    credentials: number;
    /** HTTP status of the final response. */
    status: number;
    /** The response's protocol receipt, when it carries one. */
    receipt?: MachineFetch.Receipt | undefined;
    /** The receipt's transaction hash, when it has one. */
    transactionHash?: `0x${string}` | undefined;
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

Payload of `onPaymentFailed`: the error that stopped the payment. `credentials` counts the credentials already sent for this request; when it is above zero, funds may have moved.

```ts
type PaymentFailedEvent = MachineFetch.PaymentEvent & Readonly<{
    error: Error;
    credentials: number;
}>;
```

#### `MachineFetch.Receipt`

A decoded protocol receipt: an MPP `Payment-Receipt` or x402 `PAYMENT-RESPONSE` header that reports success. Decoded from server data, so it is untrusted evidence, not proof of settlement.

```ts
type Receipt = Readonly<{
    protocol: 'mpp' | 'x402';
    /** Settlement reference: the MPP receipt's `reference` or the x402 `transaction`. */
    reference?: string | undefined;
    /** The reference when it is a 32-byte hex transaction hash. */
    transactionHash?: `0x${string}` | undefined;
    /** The decoded header JSON. */
    raw: Readonly<Record<string, unknown>>;
}>;
```

#### `MachineFetch.RequestInit`

Fetch's `RequestInit` plus the paid request's identity, as mppx adds `context`.

```ts
type RequestInit = globalThis.RequestInit & {
    /**
     * Caller-chosen operation ID for this request's payment and funding work, never sent to the paid
     * server.
     * Persist it before calling so funding interrupted by a crash can be recovered; use one ID per
     * paid request.
     * @default crypto.randomUUID()
     */
    operationId?: string | undefined;
};
```

### `Payment`

Payment requirements, the protocol client interface, and the two steps a paid request runs before signing: `plan` and `fund`.

#### `Payment.fund`

Runs the plan's funder, if any. Only plans returned by `plan` are accepted, so a modified copy cannot bypass the policy it was validated against.

```ts
const fund: <context = never>(plan: Payment.Plan<context>, context?: Partial<Payment.Context>) => Promise<Payment.Preparation<context> | undefined>
```

#### `Payment.fund.ErrorType`

Errors `fund` can throw.

#### `Payment.plan`

Resolves metadata, selects one funder, and validates policy without moving funds.

```ts
const plan = await Payment.plan(requirement, { maxPayment, funders })
if (plan.funder) console.log(plan.funder.name)
```

```ts
const plan: <context = never>(requirement: Payment.Requirement, options?: plan.Options<context>) => Promise<Payment.Plan<context>>
```

#### `Payment.plan.ErrorType`

Errors `plan` can throw. A funder's `resolve` may also throw its own errors.

#### `Payment.plan.Options`

Options for `plan`: funders, trusted token metadata, and local policy, whose omitted fields take their defaults.

#### `Payment.quote`

Quotes how the plan's funder would fund it, without claiming an operation or moving funds. A funder without `quote`, or a plan without a funder, yields no quotes. Quotes over `maxFundingSpend` and expired ones are dropped; the rest are ranked, those debiting nothing first, then cheapest first among quotes whose first debit is in the same asset.

```ts
const plan = await Payment.plan(requirement, { funders, maxFundingSpend })
const [best] = await Payment.quote(plan)
if (best) console.log(best.route, best.maxDebit)
```

```ts
const quote: <context = never>(plan: Payment.Plan<context>, context?: quote.Context) => Promise<readonly Payment.Quote[]>
```

#### `Payment.quote.Context`

Optional cancellation and payer passed to the funder's `quote`.

#### `Payment.quote.ErrorType`

Errors `quote` can throw. A funder's `quote` may also throw its own errors.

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
     * Bind the payment hooks. `beforePayment` rejection must stop signing and propagate to the
     * caller; a signing failure after it resolved must be reported with `paymentFailed`. Declared as
     * a property so the credential context type is checked strictly.
     */
    bind: (hooks: Payment.Hooks<context>) => Payment.BoundClient;
    /**
     * Funders the client supplies for payments it knows how to fund, tried after the configured
     * ones. The mppx client supplies Tempo auto-swap.
     * @default []
     */
    funders?: readonly Funder.Funder<context>[] | undefined;
}>;
```

#### `Payment.Context`

Identity and cancellation of one paid Fetch call, shared by every hook and funder it reaches.

```ts
type Context = Readonly<{
    /**
     * Correlates events and funding work for one Fetch call. Random unless the caller passes
     * `operationId` in the request init; supply and persist it to recover funding after a crash.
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

#### `Payment.Hooks`

Hooks machine-fetch hands a protocol client when binding it.

```ts
type Hooks<context = never> = Readonly<{
    /** Runs policy, authorization, and funding; rejection must stop signing. */
    beforePayment: Payment.BeforePayment<context>;
    /**
     * Call when signing fails after `beforePayment` resolved, then propagate the error. Machine-fetch
     * always supplies it; it is optional only for hosts that bind a client themselves.
     */
    paymentFailed?: Payment.PaymentFailed | undefined;
}>;
```

#### `Payment.PaymentFailed`

Reports that credential creation failed after `Payment.BeforePayment` resolved for `context`, so nothing was signed or sent: the payment is released and `onPaymentFailed` fires.

```ts
type PaymentFailed = (error: Error, context: Payment.Context) => void;
```

#### `Payment.Plan`

A selected payment after metadata resolution and policy validation. Only plans returned by `Payment.plan` can be funded; copies and hand-built plans are rejected.

```ts
type Plan<context = never> = Readonly<{
    requirement: Payment.Requirement;
    policy: Funder.Context['policy'];
    /** The first matching funder; absent when the payment proceeds directly. */
    funder?: Funder.Funder<context> | undefined;
    /** Requirement fields the matching funder vouched for from integrator configuration. */
    trusted: readonly Funder.TrustedField[];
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

#### `Payment.Quote`

A `Funder.Quote` that passed policy, labeled with the funder that gave it.

```ts
type Quote = Funder.Quote & Readonly<{
    funder: string;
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
    /**
     * Set when the payment client may itself spend assets other than `asset` to pay, in amounts it
     * cannot bound before signing, such as mppx's Tempo machine-token route. Every `maxFundingSpend`
     * policy rejects such a payment, whichever funder matches; funders must preserve it.
     */
    unboundedFunding?: boolean | undefined;
    /** Protocol data may be untrusted. Never include credentials, signatures, or private keys. */
    metadata?: Readonly<Record<string, unknown>> | undefined;
}>;
```

#### `Payment.Token`

Trusted metadata an integrator configures for one asset on one network. It never comes from a challenge or another server response.

```ts
type Token = Readonly<{
    /** CAIP-2 network the asset is paid on, such as `eip155:8453`. */
    network: string;
    /** Asset identifier on `network`, such as an ERC-20 address; EVM addresses match in any case. */
    asset: string;
    /** Reference currency the asset counts as, such as `USD`; compared case-insensitively. */
    currency: string;
    /** Decimals of the asset's atomic unit, an integer from 0 to 255. */
    decimals: number;
}>;
```

### `Policy`

Local spending limits, and the errors raised when a payment breaks them. Policy errors occur before anything is signed or any funds move.

#### `class Policy.InvalidPaymentError`

The payment challenge is malformed, or a `Policy.Money` limit has no token metadata to compare.

```ts
class InvalidPaymentError extends Policy.PaymentPolicyError {
  constructor(shortMessage: string, options?: Errors.Options);
}
```

#### `class Policy.LimitExceededError`

The payment exceeds `maxPayment` or a budget, its asset has no `maxPayment` entry, or its operation already paid. The `hint` names the limit to change.

```ts
class LimitExceededError extends Policy.PaymentPolicyError {
  constructor(shortMessage: string, options?: Errors.Options & Readonly<{
        hint?: string | undefined;
    }>);
}
```

#### `class Policy.PaymentPolicyError`

A payment was rejected by local safety policy before anything was signed or any funds moved.

```ts
abstract class PaymentPolicyError extends Errors.BaseError {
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
    /**
     * Funding deadline in milliseconds, an integer from 1 to 86400000; not an HTTP/RPC timeout.
     * @default 30000
     */
    deadlineMs?: number | undefined;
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
    value: string;
    /** Reference currency matched case-insensitively against the payment metadata. */
    currency: string;
}>;
```

#### `Policy.Policy`

Local limits applied before funding and signing; `maxPayment` is unset by default.

```ts
type Policy = Policy.Funding & Readonly<{
    /**
     * Per-payment ceiling; unset means no ceiling. A display amount rejects payments without
     * matching currency and decimals; asset amounts reject payments in any unlisted asset.
     */
    maxPayment?: Policy.Money | readonly Policy.AssetAmount[] | undefined;
}>;
```

## `machine-fetch/cross-chain`

Acquire the payment token on another chain through a route, with durable operations (`CrossChainFunder`, `CrossChain`, `OperationStore`).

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

#### `CrossChain.DeliveredReader`

Reads how much one destination transaction delivered to an account.

```ts
type DeliveredReader = (input: Readonly<{
    account: Evm.TokenAccount;
    transaction: string;
}>) => bigint | Promise<bigint>;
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

A fee maximum; included fees are already covered by maxAmountIn. A `provider` fee outside `amountIn` is charged as quoted, so it also ranks the route; a fee that varies belongs in `amountIn` and `maxAmountIn` instead. Gas fees are maxima and do not rank routes.

```ts
type Fee = Policy.AssetAmount & Readonly<{
    kind: 'provider' | 'gas';
    includedInAmountIn: boolean;
}>;
```

#### `CrossChain.MetadataValue`

A JSON value that operation metadata may hold: finite numbers and plain objects only.

```ts
type MetadataValue = string | number | boolean | null | readonly MetadataValue[] | Readonly<{
    [key: string]: MetadataValue;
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
    /**
     * Caller-supplied JSON, such as an order or invoice ID, persisted with the operation and returned
     * by `get` and `list`. At most 4096 bytes as UTF-8 JSON; never put secrets in it.
     */
    metadata?: CrossChain.OperationMetadata | undefined;
    /**
     * Unix time in milliseconds at which the store recorded the operation settled through
     * `complete`. Set only by the store; a claimed operation must not carry it.
     */
    completedAt?: number | undefined;
}>;
```

#### `CrossChain.OperationList`

Every readable operation, plus each record that could not be read.

```ts
type OperationList = Readonly<{
    operations: readonly CrossChain.Operation[];
    errors: readonly CrossChain.OperationListError[];
}>;
```

#### `CrossChain.OperationListError`

A stored record that could not be read, reported by `list` instead of failing the listing.

```ts
type OperationListError = Readonly<{
    /** Where the record lives in the backend, such as a localStorage key or a file name. */
    key: string;
    /** Why the record could not be read; its message never includes record contents. */
    error: Error;
}>;
```

#### `CrossChain.OperationMetadata`

Caller-supplied operation metadata: a JSON object of at most 4096 bytes.

```ts
type OperationMetadata = Readonly<{
    [key: string]: CrossChain.MetadataValue;
}>;
```

#### `CrossChain.OperationStore`

Application-owned durable storage; claim must atomically insert only when absent.

```ts
type OperationStore = Readonly<{
    get(id: string): CrossChain.Operation | undefined | Promise<CrossChain.Operation | undefined>;
    /**
     * Every claimed operation that was neither released nor pruned, with its reference when attached,
     * in no particular order, and each record that could not be read under `errors`. Operations are
     * retained until pruned, so reconcile each one without `completedAt` with `recover`.
     */
    list(): CrossChain.OperationList | Promise<CrossChain.OperationList>;
    /**
     * Validates the operation like a stored record, then atomically inserts it only when its ID is
     * absent. Rejects an operation that carries `completedAt`.
     */
    claim(operation: CrossChain.Operation): boolean | Promise<boolean>;
    /** Atomically attach a reference; reject attempts to replace a different reference. */
    setReference(id: string, reference: string): void | Promise<void>;
    /**
     * Remove a claimed operation that was never submitted, so its ID can be retried with a fresh
     * quote. Must reject when a reference is attached. Without it, such operations stay claimed.
     */
    release?: ((id: string) => void | Promise<void>) | undefined;
    /**
     * Records that an operation settled, setting `completedAt` to the store's clock once; later
     * calls keep the first time. The funder calls it only after confirming delivery, which recovery
     * may do for a submission that saved no reference, so it must accept one without a reference;
     * `release` and `setReference` must then reject that operation.
     */
    complete?: ((id: string) => void | Promise<void>) | undefined;
    /**
     * Deletes every operation whose `completedAt` is before `completedBefore` and returns their
     * IDs. A pruned ID can be claimed again, so never reuse an operation ID after pruning it.
     */
    prune?: ((options: Readonly<{
        completedBefore: Date;
    }>) => readonly string[] | Promise<readonly string[]>) | undefined;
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
    /**
     * Quoted input in atomic units of the source asset. Routes are ranked by it plus the quote's
     * `provider` fees in the source asset that are not `includedInAmountIn`.
     */
    amountIn: bigint;
    /** Opaque provider-owned quote data; execution must independently validate it. */
    data?: unknown;
    /** Unix time in milliseconds; an expired quote cannot execute. */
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
    /** Unix time in milliseconds bounding the funding operation. */
    deadlineAt: number;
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

Resumable relay integration. `bounded` routes (the default) must return `CrossChain.BoundedQuote` guarantees; `providerManaged` routes return estimates and are ineligible under `maxFundingSpend`. Quotes are validated against the mode at runtime.

```ts
type Route<quote extends CrossChain.Quote = CrossChain.Quote> = Readonly<{
    name: string;
    executionMode?: 'bounded' | 'providerManaged' | undefined;
    quote(request: CrossChain.Request): quote | Promise<quote>;
    /**
     * Use `request.operationId` for provider idempotency and recovery, before broadcasting. When the
     * submission's reference is known before it is broadcast, such as a signed transaction's hash,
     * await `saveReference` with it first: the operation keeps that reference even if the process
     * dies before `submit` returns, so `status` can find the submission. A rejection means it was
     * not saved, so do not broadcast. Return the same reference. A saved operation can no longer be
     * released, so `status` must also report a reference that was never broadcast, for example as
     * `refunded` once it can no longer land.
     */
    submit(input: Readonly<{
        quote: quote;
        request: CrossChain.Request;
        /** Supplied by `CrossChainFunder.create` on every submission. */
        saveReference?: ((reference: string) => Promise<void>) | undefined;
    }>): {
        reference: string;
    } | Promise<{
        reference: string;
    }>;
    /** Recover using operation.id/quote when submit returned no reference; never resubmit. */
    status(operation: CrossChain.Operation<quote>, context: Readonly<{
        signal: AbortSignal;
    }>): CrossChain.Status | Promise<CrossChain.Status>;
    /**
     * Reads an account's balance on chain, in atomic units, through the application's own client,
     * never the provider. `CrossChainFunder.create` uses the first route that has one when no
     * `balance` option is set.
     */
    balance?: ((account: Evm.TokenAccount) => bigint | Promise<bigint>) | undefined;
    /**
     * Reads, through the application's own client, how much of `account.asset` one destination
     * transaction transferred to `account.owner`, in atomic units: zero for a failed transaction.
     * `CrossChainFunder.create` uses the first route that has one when no `delivered` option is set.
     */
    delivered?: CrossChain.DeliveredReader | undefined;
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
    /**
     * Destination-chain transaction hashes the provider reports delivering a completed operation.
     * With a `delivered` reader, `recover` confirms an operation whose transactions transferred at
     * least its `amountOut` to the destination owner, even after a payment spent that balance. Name
     * only transactions the provider attributes to this operation.
     */
    destinationTxs?: readonly string[] | undefined;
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

#### `CrossChainFunder.create.Options`

Options for `create`.

#### `class CrossChainFunder.OperationMismatchError`

An operation ID was reused for a different payment, or a different funder configuration: the operation saved under it funds other terms. Nothing was quoted or submitted for this call. `operation` is the saved operation and `status` its route's report, when it could be read.

Recipe: reconcile the saved operation with `recover(error.operation.id)` (its funds may have moved), then retry this payment under a new operation ID. Never reuse an ID for other terms.

```ts
class OperationMismatchError extends Errors.BaseError {
  constructor(operation: CrossChain.Operation, status: CrossChain.Status | undefined, options?: Errors.Options);
  readonly operation: CrossChain.Operation;
  readonly status: CrossChain.Status | undefined;
}
```

#### `CrossChainFunder.CrossChainFunder`

Payment funding plus explicit, independently budgeted balance replenishment.

```ts
type CrossChainFunder = Funder.Funder & Readonly<{
    /**
     * Quotes every route from every source for the destination shortfall, ranked like `prepare`
     * ranks them, without claiming an operation or moving funds; one entry per eligible route and
     * source, or one with an empty `maxDebit` when the destination already holds the payment.
     */
    quote(requirement: Payment.Requirement, context: Funder.QuoteContext): Promise<readonly Funder.Quote[]>;
    ensureBalance(options: CrossChainFunder.EnsureBalanceOptions): Promise<Funder.Receipt | undefined>;
    /**
     * Reconciles an existing operation without quoting or submitting again, within
     * `deadlineMs`, which defaults to the funder's own.
     */
    recover(operationId: string, options?: Readonly<{
        signal?: AbortSignal | undefined;
        deadlineMs?: number | undefined;
    }> | undefined): Promise<Funder.Receipt>;
}>;
```

#### `CrossChainFunder.EnsureBalanceOptions`

Explicit replenishment settings for the funder's configured destination account, plus funding limits. `maxPayment` does not apply: replenishment is not a payment.

```ts
type EnsureBalanceOptions = Readonly<{
    minimum: bigint;
    target: bigint;
    /** Identity shared by quoting and execution; persist it to reconcile ambiguous submission. */
    operationId: string;
    signal?: AbortSignal | undefined;
    /** Metadata saved with the operation; a JSON object of at most 4096 bytes. */
    metadata?: CrossChain.OperationMetadata | undefined;
}> & Policy.Funding;
```

#### `CrossChainFunder.OperationMismatchErrorType`

`CrossChainFunder.OperationMismatchError` narrowed by `name`.

```ts
type OperationMismatchErrorType = CrossChainFunder.OperationMismatchError & {
    name: 'CrossChainFunder.OperationMismatchError';
};
```

### `OperationStore`

The record format the built-in operation stores persist, for custom stores to reuse: versioned JSON that round-trips bigints and validates every field on both write and read.

#### `OperationStore.deserialize`

Decodes and validates a record that `serialize` wrote for operation `id`. A corrupt, incompatible, or incomplete record, or one for another ID, throws instead of reading as absent.

```ts
const deserialize: (serialized: string, id: string) => CrossChain.Operation
```

#### `OperationStore.deserialize.ErrorType`

Errors `deserialize` can throw.

#### `OperationStore.serialize`

Encodes an operation as one versioned JSON string, after validating it exactly as `deserialize` validates a stored record, so an operation that could not be read back is never written. Strings that look like the format's internal tags are escaped.

```ts
const serialize: (operation: CrossChain.Operation) => string
```

#### `OperationStore.serialize.ErrorType`

Errors `serialize` can throw.

#### `OperationStore.maxMetadataBytes`

Largest operation `metadata`, in bytes of UTF-8 JSON.

```ts
const maxMetadataBytes: number
```

#### `OperationStore.OperationStore`

Durable storage for cross-chain operations; the same type as `CrossChain.OperationStore`.

```ts
type OperationStore = Readonly<{
    get(id: string): CrossChain.Operation | undefined | Promise<CrossChain.Operation | undefined>;
    /**
     * Every claimed operation that was neither released nor pruned, with its reference when attached,
     * in no particular order, and each record that could not be read under `errors`. Operations are
     * retained until pruned, so reconcile each one without `completedAt` with `recover`.
     */
    list(): CrossChain.OperationList | Promise<CrossChain.OperationList>;
    /**
     * Validates the operation like a stored record, then atomically inserts it only when its ID is
     * absent. Rejects an operation that carries `completedAt`.
     */
    claim(operation: CrossChain.Operation): boolean | Promise<boolean>;
    /** Atomically attach a reference; reject attempts to replace a different reference. */
    setReference(id: string, reference: string): void | Promise<void>;
    /**
     * Remove a claimed operation that was never submitted, so its ID can be retried with a fresh
     * quote. Must reject when a reference is attached. Without it, such operations stay claimed.
     */
    release?: ((id: string) => void | Promise<void>) | undefined;
    /**
     * Records that an operation settled, setting `completedAt` to the store's clock once; later
     * calls keep the first time. The funder calls it only after confirming delivery, which recovery
     * may do for a submission that saved no reference, so it must accept one without a reference;
     * `release` and `setReference` must then reject that operation.
     */
    complete?: ((id: string) => void | Promise<void>) | undefined;
    /**
     * Deletes every operation whose `completedAt` is before `completedBefore` and returns their
     * IDs. A pruned ID can be claimed again, so never reuse an operation ID after pruning it.
     */
    prune?: ((options: Readonly<{
        completedBefore: Date;
    }>) => readonly string[] | Promise<readonly string[]>) | undefined;
}>;
```

## `machine-fetch/evm`

EVM limits and accounts from Viem tokens (`Evm`), and same-chain swaps before payment (`EvmFunder`, `EvmRoute`).

### `Evm`

EVM types shared by funders and routes, and helpers that build limits, trusted token metadata, and accounts from Viem tokens.

#### `Evm.amount`

A per-asset limit for `maxPayment` or `maxFundingSpend`, from a Viem token, a chain, and a decimal amount in the token's units.

```ts
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

Evm.amount({ token: usdc, chainId: base.id, value: '0.10' })
// { network: 'eip155:8453', asset: '0x8335…2913', amount: 100000n }
```

```ts
const amount: (options: amount.Options) => Policy.AssetAmount
```

#### `Evm.amount.ErrorType`

Errors `amount` can throw.

#### `Evm.amount.Options`

Options for `amount`.

#### `Evm.token`

Trusted metadata for a Viem token on one chain, as the `tokens` option of `MachineFetch.create` and `Payment.plan` takes it: a payment in the token's address there counts as its `currency` with its `decimals`.

```ts
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

Evm.token({ token: usdc, chainId: base.id })
// { network: 'eip155:8453', asset: '0x8335…2913', currency: 'USD', decimals: 6 }
```

```ts
const token: (options: token.Options) => Payment.Token
```

#### `Evm.token.ErrorType`

Errors `token` can throw.

#### `Evm.token.Options`

Options for `token`.

#### `Evm.tokenAccount`

The account that holds a Viem token on one chain for `owner`, as `CrossChainFunder.create` takes for `from` and `to`.

```ts
Evm.tokenAccount({ token: usdc, chainId: base.id, owner: account.address })
```

```ts
const tokenAccount: (options: tokenAccount.Options) => Evm.TokenAccount
```

#### `Evm.tokenAccount.ErrorType`

Errors `tokenAccount` can throw.

#### `Evm.tokenAccount.Options`

Options for `tokenAccount`.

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
const create: (options: create.Options) => EvmFunder
```

#### `EvmFunder.create.ErrorType`

Errors `create` can throw while validating options.

#### `EvmFunder.create.Options`

Options for `create`.

#### `EvmFunder.EvmFunder`

The funder `create` returns: a `Funder.Funder` that swaps on one EVM chain.

```ts
interface EvmFunder extends Funder.Funder
```

### `EvmRoute`

The swap integration an `EvmFunder` quotes and executes.

#### `EvmRoute.from`

Validates a route and returns a frozen copy, so later mutation cannot change trusted behavior.

```ts
const from: (route: EvmRoute) => EvmRoute
```

#### `EvmRoute.from.ErrorType`

Errors `from` can throw while validating the route.

#### `EvmRoute.ExecuteRequest`

Request to execute a previously returned quote.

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
    /** Unix time in milliseconds after which the quote is invalid. */
    expiresAt?: number | undefined;
    /** Opaque route-owned quote data; execution must independently validate it. */
    data?: unknown;
}>;
```

#### `EvmRoute.QuoteRequest`

Request to quote an exact target amount.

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
    /** Unix time in milliseconds by which execution must finish; execution must enforce it. */
    deadlineAt: number;
    /** Maximum execution slippage from local policy, in basis points. */
    maxSlippageBps: number;
    signal: AbortSignal;
    tokenIn: Evm.Token;
    tokenOut: Evm.Token;
}>;
```

#### `EvmRoute.EvmRoute`

Trusted swap or acquisition integration configured entirely by the caller.

```ts
interface EvmRoute
```

## `machine-fetch/mppx`

Adapts mppx clients, which pay MPP and x402 challenges, for `MachineFetch.create` (`MppxFetch`). Requires the optional `mppx` peer dependency.

### `MppxFetch`

mppx integration: adapt an mppx client for `MachineFetch.create`, extend the mppx CLI, create credentials for hosts that drive mppx, or normalize an mppx challenge.

#### `MppxFetch.client`

Adapts an mppx client into a payment client for `MachineFetch.create`, reusing its methods, transport, and raw fetch. mppx pays both MPP and x402 challenges: add the `evm` method for x402 offers on EVM chains. mppx does not expose its other create-time settings, so supply them again in `options`; `maxPaymentRetries` defaults to 1, so one request signs once. The client supplies Tempo auto-swap as its own funder: Tempo payments in pathUSD, USDC.e, or OUSD swap from the others atomically when the wallet lacks the requested token; see `autoSwap`.

Create the mppx client with `polyfill: false`. A polyfilled `globalThis.fetch` pays without machine-fetch's limits, so this throws, and every request rejects, while any mppx wrapper replaces `globalThis.fetch`.

```ts
import { MachineFetch } from 'machine-fetch'
import { MppxFetch } from 'machine-fetch/mppx'
import { Mppx, tempo } from 'mppx/client'

const mppx = Mppx.create({ methods: [tempo.charge({ account })], polyfill: false })
const fetchPaid = MachineFetch.create({
  client: MppxFetch.client(mppx),
  maxPayment: { value: '0.25', currency: 'USD' },
})
```

```ts
const client: <const methods extends Mppx.Methods, const transport extends Transport.AnyTransport>(client: MppxFetch.Client<methods, transport>, options?: client.Options<methods, transport>) => Payment.Client
```

#### `MppxFetch.client.ErrorType`

Errors `client` can throw while validating options.

#### `MppxFetch.client.Options`

mppx create-time settings the existing client does not expose.

#### `MppxFetch.createCredential`

Creates the credential for a 402 response, the supported pattern for hosts that drive an mppx client directly. mppx selects the challenge; the extension then resolves it, checks policy, and funds it; only then does mppx sign. Any rejection stops signing, and a credential that answers a different challenge than the one checked is rejected. Do not run the extension from mppx's `onChallengeReceived`, where mppx ignores its errors.

```ts
import { MppxFetch } from 'machine-fetch/mppx'
import { Mppx, tempo } from 'mppx/client'

const mppx = Mppx.create({ methods: [tempo.charge({ account })], polyfill: false })
const extension = MppxFetch.extension({ maxPayment: { value: '0.25', currency: 'USD' } })

const challenge = await mppx.rawFetch(url)
if (challenge.status === 402) {
  const credential = await MppxFetch.createCredential(mppx, challenge, { extension, operationId })
  const response = await mppx.rawFetch(url, { headers: { Authorization: credential } })
}
```

```ts
const createCredential: <const transport extends Transport.AnyTransport>(mppx: MppxFetch.CredentialClient<transport>, response: Transport.ResponseOf<transport>, options: createCredential.Options) => Promise<string>
```

#### `MppxFetch.createCredential.ErrorType`

Errors `createCredential` can throw before or while signing.

#### `MppxFetch.createCredential.Options`

Options for `createCredential`.

#### `MppxFetch.extension`

Creates an mppx CLI extension backed by machine-fetch policy and funders. Each payment uses the host's operation ID, or a random one, and the host's signal, when it supplies one. Without `allowRepay`, one extension prepares at most one payment per operation ID.

A host that drives mppx itself must call `createCredential`. Never call `preparePayment` from mppx's `onChallengeReceived` or another event listener: mppx ignores listener errors, so a policy rejection there would not stop signing.

```ts
const extension: (options?: extension.Options) => MppxExtension
```

#### `MppxFetch.extension.ErrorType`

Errors `extension` can throw while validating options.

#### `MppxFetch.extension.Options`

Options for `extension`.

#### `MppxFetch.requirement`

Normalizes an mppx challenge into the payment requirement policy and funders evaluate.

```ts
const requirement: (challenge: Challenge.Challenge) => Payment.Requirement
```

#### `MppxFetch.AutoSwap`

Tempo auto-swap settings for mppx charges. `false` never swaps; `true` swaps from the default inputs (pathUSD, USDC.e, and OUSD, on the Tempo chains Viem lists them for); `{ tokens }` also trusts and swaps from the given Viem tokens, first and in order, and `{ tokens, only: true }` swaps from those tokens alone. mppx swaps only from the inputs machine-fetch offers (`fallback: false`), and only inputs with the requested token's decimals are offered, so the parity bound on each swap's input holds in every input's units.

```ts
type AutoSwap = boolean | Readonly<{
    /**
     * Viem tokens to swap from first, in order, on each Tempo chain in their `addresses`;
     * addresses on other chains are ignored, and a token with no TIP-20 address is rejected.
     * They are also trusted payment tokens: a Tempo payment in one resolves the token's
     * `currency` and `decimals`, which a currency `maxPayment` needs. Each must declare a
     * `currency`.
     * @default []
     */
    tokens?: readonly Token[] | undefined;
    /**
     * `true` swaps only from `tokens`, never from the default inputs, which stay trusted payment
     * tokens. Requires at least one token.
     * @default false
     */
    only?: boolean | undefined;
    /**
     * Reads how much of a token the signer may still spend, in atomic units, or `undefined` when
     * it is unrestricted: an access key's remaining spending limit, such as from Viem's
     * `Actions.accessKey.getRemainingLimit`. It is read for the requested token, which must cover
     * the payment amount, else `prepare` rejects with `Funder.FundingLimitError`, and for each
     * input: a swap's `approve` of the DEX and the DEX's pull of the input each count against
     * that limit, so an input is offered only when it covers twice the swap's maximum input. A
     * failed read of an input skips that input; a failed read of the requested token rejects.
     */
    spendLimit?: StargateRoute.SpendLimit | undefined;
    /**
     * Reads the payer's balance of a Tempo token, in atomic units. With it, a payer that holds
     * the requested token is not offered a swap, and the payment gets an `available` receipt;
     * otherwise the swap is offered from the first input the payer holds at least the swap's
     * maximum input of (the shortfall plus `maxSlippageBps`), and the payment gets an
     * `acquired` receipt naming it, whose `input.quotedAmount` is that maximum. When no input
     * qualifies, `prepare` rejects before signing with `Funder.NoRouteError`, whose cause holds
     * one refusal per input. A failed read of an input skips that input; a failed read of the
     * requested token rejects. Without it, a `spendLimit` or `maxFundingSpend` that rules out
     * every input disables the swap instead, because the payer may already hold the requested
     * token.
     */
    balance?: MppxFetch.AutoSwapBalance | undefined;
    /**
     * Return `true` to leave the payment to another settlement the method supports, such as a
     * machine token mppx tries first: auto-swap is disabled for it, and no balance or limit is
     * read. Called before any other read, for every payment the funder would prepare; the
     * requested token is `requirement.asset`.
     */
    defer?: MppxFetch.AutoSwapDefer | undefined;
}>;
```

#### `MppxFetch.AutoSwapBalance`

Balance of a Tempo token held by one payment's payer, in atomic units.

```ts
type AutoSwapBalance = (input: Readonly<{
    network: string;
    token: Address;
    /** The account that will sign the payment, when the host supplied it. */
    payer?: string | undefined;
}>) => bigint | Promise<bigint>;
```

#### `MppxFetch.AutoSwapDefer`

Whether another settlement takes a payment, so the Tempo funder must not swap for it.

```ts
type AutoSwapDefer = (requirement: Payment.Requirement, context: Readonly<{
    payer?: string | undefined;
}>) => boolean | Promise<boolean>;
```

#### `MppxFetch.AutoSwapOptions`

Tempo auto-swap setting shared by every mppx entry point.

```ts
type AutoSwapOptions = Readonly<{
    /**
     * Swaps into the requested Tempo stablecoin atomically with a charge, through mppx and the
     * Tempo Stablecoin DEX, under machine-fetch's `maxSlippageBps` and `sameCurrencyOnly`. `false`
     * never swaps; `{ tokens }` adds Viem tokens to trust and swap from first, and
     * `{ tokens, only: true }` swaps from those tokens alone. Machine-fetch supplies this per
     * payment, so it overrides the Tempo method's own `autoSwap`, and mppx swaps only from the
     * inputs it offers (`fallback: false`). Each swap's input is capped at the shortfall (the whole
     * amount when no `balance` reader measured it) plus `maxSlippageBps`, at parity, whatever the
     * DEX quotes: machine-fetch passes that cap as `maxAmountIn` under `maxFundingSpend` or a
     * measured shortfall, and mppx applies the same cap to its own deficit otherwise.
     * `maxFundingSpend` is enforced: an input is offered only when its ceiling covers that cap.
     * @default true
     */
    autoSwap?: MppxFetch.AutoSwap | undefined;
}>;
```

#### `MppxFetch.AutoSwapSpendLimit`

Remaining spendable amount of a Tempo token for one payment's signer.

```ts
type AutoSwapSpendLimit = (input: Readonly<{
    /** Network of the token. */
    network: string;
    /** Token the limit applies to. */
    token: Address;
    /** Account that holds the token; its signer, such as an access key, carries the limit. */
    owner: Address;
}>) => bigint | undefined | Promise<bigint | undefined>;
```

#### `MppxFetch.Client`

Public mppx client accepted by `MppxFetch.client`.

```ts
type Client<methods extends Mppx.Methods = Mppx.Methods, transport extends Transport.AnyTransport = Transport.Transport> = Readonly<{
    methods: methods;
    rawFetch: Mppx.Mppx<readonly [], transport>['rawFetch'];
    transport: transport;
}>;
```

#### `MppxFetch.CredentialClient`

The part of an mppx client `mppxCreateCredential` drives: mppx's own challenge selection and signing. Any `Mppx.create` client fits.

```ts
type CredentialClient<transport extends Transport.AnyTransport = Transport.Transport> = Readonly<{
    preparePayment(response: Transport.ResponseOf<transport>): Promise<Readonly<{
        challenge: Challenge.Challenge;
        createCredential(context?: never): Promise<string>;
    }>>;
}>;
```

#### `MppxFetch.Preparation`

Credential context for mppx and, when a funder reported it, the funding evidence.

```ts
type Preparation = Readonly<{
    /** Replaces the method-specific context supplied to credential creation. */
    credentialContext?: unknown;
    /** Funding evidence from the funder; not proof of payment settlement. */
    funding?: Funder.Receipt | undefined;
}>;
```

#### `MppxFetch.Extension`

mppx CLI payment-extension contract, also usable by hosts that drive mppx directly.

```ts
interface Extension
```

#### `MppxFetch.PaymentClient`

The payment client `client` returns: a `Payment.Client` that pays through Mppx.

```ts
interface PaymentClient extends PaymentClientBase<unknown>
```

## `machine-fetch/privy`

Same-chain and cross-chain routes that fund through Privy wallet actions (`PrivyRoute`).

### `PrivyRoute`

Routes that fund through Privy wallet actions.

#### `PrivyRoute.crossChain`

Creates a cross-chain route for `CrossChainFunder.create` through Privy wallet actions.

```ts
const crossChain: (options: PrivyRoute.Options) => CrossChain.Route
```

#### `PrivyRoute.crossChain.ErrorType`

Errors `crossChain` can throw while validating options.

#### `PrivyRoute.evm`

Creates a same-chain swap route for `EvmFunder.create` through Privy wallet actions.

```ts
const evm: (options: PrivyRoute.Options) => EvmRoute
```

#### `PrivyRoute.evm.ErrorType`

Errors `evm` can throw while validating options.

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
            quote(walletId: string, parameters: PrivyRoute.SwapRequest): Promise<PrivyRoute.QuoteResponse>;
            execute(walletId: string, parameters: PrivyRoute.SwapRequest): Promise<PrivyRoute.Action>;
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

#### `PrivyRoute.SwapRequest`

Exact-output request body shared by Privy quote and execution calls.

```ts
type SwapRequest = Readonly<{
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

#### `PrivyRoute.CrossChainRoute`

The estimated cross-chain route `crossChain` returns: a `CrossChain.Route` through Privy.

```ts
interface CrossChainRoute extends CrossChainRouteBase<CrossChain.EstimatedQuote>
```

#### `PrivyRoute.EvmRoute`

The same-chain swap route `evm` returns: an `EvmRoute.EvmRoute` through Privy.

```ts
interface EvmRoute extends EvmRouteBase
```

## `machine-fetch/relay`

A cross-chain route through Relay Protocol (`RelayProtocolRoute`).

### `RelayProtocolRoute`

A cross-chain route through Relay Protocol.

#### `RelayProtocolRoute.create`

Creates a bounded cross-chain route that quotes, submits, and tracks Relay Protocol requests.

```ts
const create: (options: create.Options) => RelayProtocolRoute
```

#### `RelayProtocolRoute.create.ErrorType`

Errors `create` can throw while validating options.

#### `RelayProtocolRoute.create.Options`

Options for `create`.

#### `RelayProtocolRoute.ApiQuote`

A parsed Relay Protocol quote response. Typed fields are validated, and `details` matches the request; other provider-specific fields are untrusted. The `relayer` and `app` entries of `fees` are validated too, and `quote` declares them as provider fees inside the input.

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

Executable spending bounds; `submit` enforces them against the signed wallet actions.

```ts
type Limits = Pick<CrossChain.BoundedQuote, 'maxAmountIn' | 'fees' | 'expiresAt'>;
```

#### `RelayProtocolRoute.SpendLimit`

Reads how much of a token the signer of a source account may still spend, in atomic units, or `undefined` when it is unrestricted, such as an access key's remaining spending limit.

```ts
type SpendLimit = (input: Readonly<{
    /** Network of the token. */
    network: string;
    /** Token the limit applies to. */
    token: Address;
    /** Account that holds the token; its signer, such as an access key, carries the limit. */
    owner: Address;
}>) => bigint | undefined | Promise<bigint | undefined>;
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
    /** Provider gas estimate; used only as an upper bound, never as the signed gas limit. */
    gas?: string | undefined;
    to?: string | undefined;
    value?: string | undefined;
}>;
```

#### `RelayProtocolRoute.RelayProtocolRoute`

The bounded cross-chain route `create` returns, through Relay Protocol. An interface, so consumers' inferred types name it.

```ts
interface RelayProtocolRoute extends CrossChain.Route<CrossChain.BoundedQuote>
```

## `machine-fetch/stargate`

A cross-chain route from Tempo through Stargate's OFT (`StargateRoute`).

### `StargateRoute`

A cross-chain route through Stargate's OFT from Tempo, signed with Viem clients.

#### `StargateRoute.create`

Creates a bounded route that bridges a token from Tempo through Stargate's OFT, delivering the exact output. It sizes the amount sent so the receipt covers the output, wraps the LayerZero fee into LZD, and sends every call in one atomic Tempo transaction, paying fees in the source token. It saves the signed transaction's hash before broadcasting and tracks delivery through LayerZero Scan.

```ts
const route = StargateRoute.create({
  ...StargateRoute.tempoUsdce,
  clients: { [tempo.id]: tempoClient, [base.id]: baseClient },
  balance: true,
})
```

```ts
const create: (options: create.Options) => StargateRoute
```

#### `StargateRoute.create.ErrorType`

Errors `create` can throw while validating options.

#### `StargateRoute.create.Options`

Options for `create`.

#### `StargateRoute.tempoUsdce`

Stargate's USDC.e OFT on Tempo mainnet (`0x8c76…4392`), its LZEndpointDollar fee wrapper (`0x0cEb…4cBb`), and native USDC on Base, LayerZero endpoint 30184. Spread it into `create` with `clients`.

```ts
const tempoUsdce: Preset
```

#### `StargateRoute.SpendLimit`

Reads how much of a token the signer of a source account may still spend, in atomic units, or `undefined` when it is unrestricted, such as an access key's remaining spending limit.

```ts
type SpendLimit = (input: Readonly<{
    /** Network of the token. */
    network: string;
    /** Token the limit applies to. */
    token: Address;
    /** Account that holds the token; its signer, such as an access key, carries the limit. */
    owner: Address;
}>) => bigint | undefined | Promise<bigint | undefined>;
```

#### `StargateRoute.Preset`

A route preset: every `create` option except `clients`.

```ts
interface Preset extends Readonly<Omit<StargateRouteOptions, 'clients'>>
```

#### `StargateRoute.StargateRoute`

The bounded cross-chain route `create` returns, through Stargate's OFT. An interface, so consumers' inferred types name it.

```ts
interface StargateRoute extends CrossChain.Route<CrossChain.BoundedQuote>
```

## `machine-fetch/stores/file`

A Node.js operation store with one file per operation (`FileStore`).

### `FileStore`

A Node operation store that keeps one file per operation on a local macOS or Linux filesystem.

#### `FileStore.create`

Creates an operation store in `options.directory`, which must not be shared with other data.

```ts
const create: (options: create.Options) => FileStore
```

#### `FileStore.create.ErrorType`

Errors `create` can throw.

#### `FileStore.create.Options`

Options for `create`.

#### `FileStore.FileStore`

The operation store `create` returns: a `CrossChain.OperationStore` kept in files. An interface, so consumers' inferred types name it.

```ts
interface FileStore extends CrossChain.OperationStore
```

## `machine-fetch/stores/local-storage`

A browser operation store backed by `localStorage` (`LocalStorageStore`).

### `LocalStorageStore`

A browser operation store backed by `localStorage`, with Web Locks coordinating tabs.

#### `LocalStorageStore.create`

Creates an operation store in browser storage. Site-data clearing erases its records.

```ts
const create: (options?: create.Options) => LocalStorageStore
```

#### `LocalStorageStore.create.ErrorType`

Errors `create` can throw.

#### `LocalStorageStore.create.Options`

Options for `create`.

#### `LocalStorageStore.LocalStorageStore`

The operation store `create` returns: a `CrossChain.OperationStore` kept in browser storage. An interface, so consumers' inferred types name it.

```ts
interface LocalStorageStore extends CrossChain.OperationStore
```

## `machine-fetch/stores/memory`

An in-memory operation store for tests and short-lived processes (`MemoryStore`).

### `MemoryStore`

An in-memory operation store for tests and short-lived processes; records do not survive a restart.

#### `MemoryStore.create`

Creates an empty in-memory operation store.

```ts
const create: () => MemoryStore
```

#### `MemoryStore.MemoryStore`

The operation store `create` returns: a `CrossChain.OperationStore` held in memory. An interface, so consumers' inferred types name it.

```ts
interface MemoryStore extends CrossChain.OperationStore
```

## `machine-fetch/x402`

Adapts an existing official `@x402/fetch` client for `MachineFetch.create` (`X402Fetch`). Requires the optional `@x402/core` and `@x402/fetch` peer dependencies.

### `X402Fetch`

Adapts an existing official x402 client for `MachineFetch.create`. mppx also pays x402 challenges; use this only when your app already configures `@x402/fetch`.

#### `X402Fetch.client`

Adapts a configured x402 client into a payment client for `MachineFetch.create`, keeping its registered schemes and hooks. While bound, the client creates payments only through the paid Fetch function.

```ts
import { MachineFetch } from 'machine-fetch'
import { X402Fetch } from 'machine-fetch/x402'

const fetchPaid = MachineFetch.create({ client: X402Fetch.client(x402), funders, maxPayment })
```

```ts
const client: (client: x402Client, options?: client.Options) => Client
```

#### `X402Fetch.client.ErrorType`

Errors `client` can throw while validating options.

#### `X402Fetch.client.Options`

Options for `client`: the transport for paid requests.

#### `X402Fetch.requirement`

Normalizes an x402 payment context into the requirement policy and funders evaluate.

```ts
const requirement: (context: PaymentCreationContext) => Payment.Requirement
```

#### `X402Fetch.Client`

The payment client `client` returns: a `Payment.Client` that pays through x402.

```ts
interface Client extends Payment.Client<never>
```
