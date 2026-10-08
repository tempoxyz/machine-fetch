# Public API

Import shared types from `machine-fetch/interfaces`. Runtime entry points use
`machine-fetch/adapters/*`, `machine-fetch/funders/*`, and `machine-fetch/routes/*`.
The root exports `machineFetch`, `plan`, `runPlan`, and errors.

## `machine-fetch`

### `machineFetch(options)`

Creates a Fetch-compatible function. The protocol adapter observes the selected payment, then
`machineFetch` resolves metadata, enforces policy, prepares funds, and lets the protocol client
create its credential.

```ts
type MachineFetchOptions = {
  client: PaymentClient
  funders?: readonly Funder[]
  policy?: PaymentPolicy
  onEvent?(event: MachineFetchEvent): void | Promise<void>
}

type MachineFetch = {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  readonly raw: typeof globalThis.fetch
  dispose(): void
}
```

`raw` is the underlying unwrapped Fetch function. Call `dispose()` when a long-lived x402 adapter
is no longer needed.

### `PaymentPolicy`

```ts
type PaymentPolicy = {
  maxPayment?: bigint | { amount: string; currency: string }
  maxFundingSpend?: readonly FundingSpend[]
  sameCurrencyOnly?: boolean // default true
  maxSlippageBps?: number // default 100
  deadlineSeconds?: number // default 30
}
```

Payment policy runs after a payment is selected and metadata is resolved, but before funding or
signing. A `bigint` ceiling uses the payment asset's atomic units. A currency-denominated ceiling
fails closed when currency or decimals are unavailable.

### `PaymentClient`

```ts
type PaymentClient = {
  bind(options: { beforePayment: BeforePayment }): {
    fetch: typeof globalThis.fetch
    raw: typeof globalThis.fetch
    dispose?(): void
  }
}
```

Implement this interface to add another payment protocol. The adapter must invoke
`beforePayment` after selecting a challenge and immediately before credential creation.

### Common models

```ts
type MaybePromise<T> = T | Promise<T>

type PaymentRequirement = {
  protocol: string
  method: string
  intent: string
  network: string
  asset: string
  amount: bigint
  recipient?: string
  resource?: string
  currency?: string
  decimals?: number
  metadata?: Readonly<Record<string, unknown>>
}

type PaymentPreparation = {
  context?: unknown
  funding?: FundingReceipt
}

type FundingReceipt = {
  route?: string
  status: 'available' | 'acquired'
  network: string
  assetIn?: string
  estimatedAmountIn?: bigint
  amountIn?: bigint
  assetOut: string
  amountOut: bigint
  reference?: string
}

type FundContext = {
  policy: ResolvedPaymentPolicy
  signal?: AbortSignal
}

type BoundPaymentClient = {
  fetch: typeof globalThis.fetch
  raw: typeof globalThis.fetch
  dispose?(): void
}

type PaymentPlan =
  | { kind: 'direct'; requirement: PaymentRequirement; policy: ResolvedPaymentPolicy }
  | {
      kind: 'fund'
      funder: Funder
      requirement: PaymentRequirement
      policy: ResolvedPaymentPolicy
    }
```

`ResolvedPaymentPolicy` has the same optional ceiling as `PaymentPolicy`; its `sameCurrencyOnly`,
`maxSlippageBps`, and `deadlineSeconds` fields are required after defaults are applied.
`BeforePayment` is the hook signature connecting a `PaymentClient` to this pipeline.

### `Funder`

```ts
type Funder = {
  name: string
  resolve?(requirement: PaymentRequirement):
    | PaymentRequirement
    | undefined
    | Promise<PaymentRequirement | undefined>
  prepare(requirement: PaymentRequirement, context: FundContext):
    | PaymentPreparation
    | undefined
    | Promise<PaymentPreparation | undefined>
}
```

`route` identifies the optional concrete executor selected by the funder. Machine-fetch adds the
selected `Funder.name` to `funding.complete` events.
`estimatedAmountIn` distinguishes provider route-selection estimates from terminal actual
`amountIn`.

Funders are tried in order. `resolve` returns `undefined` when unsupported. A
funder without `resolve` is a catch-all. `prepare` may acquire funds and/or return
protocol-specific credential context.

### `plan(requirement, options?)` / `runPlan(plan)`

`plan` resolves metadata, chooses at most one funder, and enforces policy without
moving funds. Resolution may add missing currency and decimals or enrich metadata, but cannot change
the selected protocol, method, intent, network, asset, amount, recipient, resource, or existing
currency metadata. The returned requirement, policy, and plan are immutable snapshots.
The options object and its `policy` may be omitted. Options accept partial `PaymentPolicy` values
and `funders?: readonly Funder[]`; defaults are resolved internally.

```ts
const paymentPlan = await plan(requirement, { policy: { maxPayment: 100_000n } })
```

`runPlan(plan, { signal? }?)` performs the selected plan. `BeforePayment` also accepts an
optional second argument `{ signal? }`, which adapters use to forward request cancellation.
`machineFetch` composes both; they are exported for adapters and callers that need an inspectable
control-flow boundary.

### Events

`payment.challenge`, `funding.complete`, `payment.ready`, and `payment.failed`. Observers are
best-effort: thrown observer errors never alter payment control flow.

```ts
type MachineFetchEvent =
  | { type: 'payment.challenge'; requirement: PaymentRequirement }
  | {
      type: 'funding.complete'
      funder: string
      requirement: PaymentRequirement
      receipt: FundingReceipt
    }
  | { type: 'payment.ready'; requirement: PaymentRequirement }
  | { type: 'payment.failed'; requirement: PaymentRequirement; error: Error }
```

### Errors

`MachineFetchError`, `PaymentPolicyError`, `FundingError`, `NoRouteError`,
`InsufficientFundsError`, and `RelayReconciliationError`.

Mppx and official x402 Fetch wrappers preserve preparation `Error` instances, including the
`operationId` on `RelayReconciliationError`. Non-Error failures become a generic `Error`.
The x402 hook throws before signing and outside upstream credential recovery, so recovery hooks
cannot bypass rejected preparation. See [client integrations](./INTEGRATIONS.md) for typed handling.

`NoRouteError.cause` preserves a sole route quote failure or aggregates multiple failures.
`RelayReconciliationError` exposes the stable `operationId` and preserves the underlying `cause`
for diagnostics. Its constructor is `(operationId, { cause?, message? }?)`. Reconcile the operation
before retrying.

## `machine-fetch/adapters/mppx`

### `mppxFetch(options)`

Creates a paid Fetch function directly from Mppx methods. It accepts Mppx's create-time options
plus `policy`, `funders`, and `onEvent`; global Fetch polyfilling is always disabled.

```ts
const fetchPaid = mppxFetch({
  methods: [tempo({ account })],
  funders: [tempoDex({ inputs: [ousd] })],
  policy: { maxPayment: { amount: '0.25', currency: 'USD' }, maxSlippageBps: 50 },
})
```

### `fromMppx(client, options?)`

Adapts an existing `Mppx.create(...)` client. It reuses the client's methods, transport, and raw
Fetch function. Mppx continues to negotiate native MPP and x402, retry requests, and create the
actual credentials.

```ts
const payment = fromMppx(mppx, {
  maxPaymentRetries: 3,
  acceptPaymentPolicy: 'same-origin',
})
```

Mppx does not expose its create-time attestation, payment preferences, challenge ordering, or
retry configuration on the returned client. Pass any of those settings again in `options`. Event
handlers registered on the original instance are not transferred; use `machineFetch.onEvent` on
the wrapper or register handlers on a client created specifically for the wrapper.

The adapter uses Mppx's public client and transport types plus its public x402 constants and
schemas. It creates a second Mppx wrapper only to install `onChallenge`: Mppx event listeners are
observational and swallow listener errors, so they cannot safely enforce a spend policy. The
`onChallenge` path propagates rejection and guarantees no credential is created. Native MPP
request bodies remain method-defined, so their common amount, asset, network, and decimal fields
are normalized at the adapter boundary.

For an OUSD-funded Tempo account, add `tempoDex({ inputs: [ousd] })` as a funder. Mppx
owns the atomic DEX swap; machine-fetch supplies the policy-derived slippage immediately before
Mppx signs.

Also exported: `MppxClient`, `MppxFetchOptions`, `FromMppxOptions`, and
`mppxRequirement`.

### `extension(options?)`

Creates a method-agnostic Mppx CLI payment extension from machine-fetch `funders`, `policy`, and
`onEvent` options. Import the subpath as a namespace to keep configuration compact:

```ts
import { defineConfig } from 'mppx/cli'
import * as Mppx from 'machine-fetch/adapters/mppx'

export default defineConfig({
  extensions: [Mppx.extension({ funders: [source], policy })],
})
```

Mppx selects and displays the MPP or x402 challenge first. After optional user confirmation, the
extension resolves metadata, enforces policy, prepares funds, and returns any funder context
to Mppx credential creation. Existing object context is preserved through a shallow merge, with
funder fields taking precedence. Set `compose(current, prepared)` for
custom semantics or non-object contexts. Throwing aborts without signing. No separate executable is
installed.

Also exported: `MppxExtension` and `MppxExtensionOptions`.

## `machine-fetch/adapters/x402`

### `x402Fetch(client, options?)`

Creates a paid Fetch function directly from an existing official x402 client. It accepts `policy`,
`funders`, `onEvent`, and `fetch`. The optional `fetch` transport is used for the initial request and
paid retry, and exposed unchanged as `raw`.

```ts
const fetchPaid = x402Fetch(x402, { policy: { maxPayment: 100_000n } })
```

### `fromX402(client, options?)`

Adapts an official `x402Client`. Existing scheme registrations, extensions, selectors, spend
controls, and hooks remain active. `options.fetch` selects the raw Fetch implementation.

One active machine-fetch binding is allowed per x402 client; call `dispose()` before rebinding.
Also exported: `X402FetchOptions`, `FromX402Options`, and `x402Requirement`.

## `machine-fetch/funders/evm`

### `evmFund(options)`

Creates a `Funder` backed by Viem token definitions and caller-trusted exact-output routes.

```ts
type EvmFundOptions = {
  outputs: readonly Token[]
  inputs: readonly Token[]
  routes: readonly EvmRoute[]
  client(chainId: number): EvmClient | undefined | Promise<EvmClient | undefined>
  account?: Address
  concurrency?: number // default 4
  timeoutMs?: number // default 10000
  balance?(parameters: { client: EvmClient; account: Address; token: EvmToken }):
    bigint | Promise<bigint>
}
```

`outputs` defines assets a server may request. `inputs` defines assets the account may spend.
Routes are trusted integrations, not server input. The funder checks target balance first, obtains
exact-output quotes for any shortfall, applies the policy's slippage and deadline, verifies source
and post-route target balances, chooses the cheapest decimal-normalized quote for same-currency
assets, and serializes acquisitions per chain/account. Every funded-input/route pair is tried;
quote failures are isolated. At most `concurrency` calls run concurrently, and each quote has
its own timeout. If every quote fails, `NoRouteError.cause` preserves one failure or aggregates
several.

### `evmRoute(route)`

Defines and freezes a route with `quote` and `execute` operations. The route
owns router allowlisting, allowance strategy, simulation, and transaction submission.

```ts
type EvmRoute = {
  name: string
  executionMode?: 'bounded' | 'provider-managed'
  quote(parameters: EvmQuoteRequest): MaybePromise<{
    amountIn: bigint
    expiresAt?: number
    data?: unknown
  } | undefined>
  execute(parameters: EvmExec): MaybePromise<
    { amountIn?: bigint; reference?: string } | undefined
  >
}
```

Omitted `executionMode` means `bounded` and requires execution to enforce `maxAmountIn`.
`provider-managed` routes receive `maxSlippageBps`, may execute from a fresh provider price, and
report actual `amountIn` separately from the estimate. They cannot satisfy `maxFundingSpend`.

`machine-fetch/interfaces` exports `EvmClient`, `EvmToken`, `EvmQuote`, `EvmQuoteRequest`, `EvmExec`,
`EvmRoute`, and `EvmFundOptions`.

## `machine-fetch/routes/privy`

### `privySwap(options)`

Creates a provider-managed `EvmRoute` backed by Privy wallet actions. Quote and execution use
`amount_type: 'exact_output'` and policy slippage. The route validates action identity and terminal
amounts; `evmFund` independently verifies the resulting token balance.
`options.id(request)` must return one stable non-empty ID per intended acquisition. Privy uses it
as the idempotency key so retrying an ambiguous execution reconciles the same wallet action.

### `privyRoute(options)`

Creates a `ProviderManagedRelayRoute` for cross-chain Privy swaps. The relay operation ID
is the Privy idempotency key. The returned wallet-action ID is durably saved by `relayFund`, polled
to terminal success, and followed by destination-balance verification. `maxFundingSpend` rejects
the route because Privy does not expose a machine-fetch-enforceable input/fee maximum.

```ts
type PrivyRouteOptions = {
  client: PrivyClient
  wallet: { id: string; address: Address }
  authorizationContext?: PrivyAuthorizationContext
  pollIntervalMs?: number // default 1000; same-chain confirmation polling
}
type PrivySwapOptions = PrivyRouteOptions & {
  id(request: EvmExec): MaybePromise<string>
}
```

The client type is structural and accepts `PrivyClient` from `@privy-io/node` v0.20.0 or later.
Create Mppx/Viem signing accounts with `createViemAccount` from `@privy-io/node/viem`.

## `machine-fetch/presets`

### `tempoOusd({ account, asset })` / `baseUsdc(account)`

Return explicit `EvmAccount` records. Both set chain ID, CAIP-2 network, USD currency, and six
decimals. `baseUsdc` also selects canonical Base USDC. `tempoOusd` requires the deployed OUSD address
because machine-fetch does not guess application token deployments. `baseUsdcToken()` returns the
corresponding Viem token definition for `evmFund`. Import `EvmAccount` from `machine-fetch/interfaces`.

## `machine-fetch/funders/tempo`

### `tempoDex(options?)`

Returns a `Funder` for Mppx's atomic canonical Tempo stablecoin DEX. It defaults to Tempo
mainnet MPP payments in canonical pathUSD and Tempo USDC, uses those tokens as default funding
inputs, and converts machine-fetch `maxSlippageBps` into Mppx auto-swap context. `inputs`
replaces default funding inputs with explicit tokens such as OUSD; `outputs` replaces the requested-token allowlist.
Set `chainId` to a positive safe integer for Tempo testnet or a local Tempo node, with explicit
`inputs` and `outputs` for its deployed six-decimal USD tokens. Omitting `chainId` preserves the
mainnet default. The subpath also exports `TempoDexOptions`.

## `machine-fetch/funders/cross-chain`

### `relayFund(options)`

```ts
type RelayFundOptions = {
  from: EvmAccount
  to: EvmAccount
  routes: readonly (RelayRoute | GuaranteedResumableRelayRoute)[]
  balance(account: EvmAccount): MaybePromise<bigint>
  id?(requirementKey: string): string
  concurrency?: number // default 4
  timeoutMs?: number // default 10000
  operations?: RelayOperationStore // required for resumable routes
  pollIntervalMs?: number // default 1000
}

type RelayRoute = {
  name: string
  quote(request: RelayRequest): MaybePromise<RelayQuote>
  execute(request: RelayExec): MaybePromise<{
    reference: string
    status: 'confirmed'
  }>
}
```

The funder calculates only the destination shortfall, quotes all trusted routes independently,
chooses the lowest valid `amountIn`, executes it once, and verifies the final destination balance.
The request carries policy slippage, deadline, abort signal, and stable operation ID. Quote errors
are isolated; quotes are revalidated before execution. Execution errors do not fall through to
another route and require operation-ID reconciliation before retrying.

Exported from `machine-fetch/interfaces`: `RelayRequest`, `RelayQuote`, `RelayExec`, `RelayResult`, `RelayRoute`, and
`RelayFundOptions`.

### Resumable routes and funding budgets

```ts
type FundingSpend = { network: string; asset: string; amount: bigint }
type RelayFee = FundingSpend & {
  kind: 'provider' | 'gas'
  includedInAmountIn: boolean
}
type GuaranteedRelayQuote = RelayQuote & {
  amountOut: bigint
  minAmountOut: bigint
  maxAmountIn: bigint
  expiresAt: number // Unix seconds
  fees: readonly RelayFee[]
}
type ProviderManagedRelayQuote = RelayQuote & {
  amountOut: bigint
  minAmountOut: bigint
  expiresAt: number
}
type GuaranteedResumableRelayRoute = {
  name: string
  quote(request: RelayRequest): MaybePromise<GuaranteedRelayQuote>
  submit(input: RelayExec & { quote: GuaranteedRelayQuote }): MaybePromise<{ reference: string }>
  status(operation: RelayOperation, context: { signal: AbortSignal }): MaybePromise<{
    status: 'pending' | 'completed' | 'refunded' | 'actionRequired'
    amountIn?: bigint
    amountOut?: bigint
  }>
}
type ProviderManagedRelayRoute = {
  name: string
  executionMode: 'provider-managed'
  quote(request: RelayRequest): MaybePromise<ProviderManagedRelayQuote>
  submit(input: RelayExec & { quote: ProviderManagedRelayQuote }): MaybePromise<{
    reference: string
  }>
  status: GuaranteedResumableRelayRoute['status']
}
type AnyResumableRelayRoute = GuaranteedResumableRelayRoute | ProviderManagedRelayRoute
type RelayOperation<Quote extends RelayQuote = GuaranteedRelayQuote> = {
  id: string
  route: string
  requirementKey: string
  request: Omit<RelayRequest, 'signal'>
  quote: Quote
  reference?: string
}
type RelayOperationStore = {
  get(id: string): MaybePromise<RelayOperation | undefined>
  claim(operation: RelayOperation): MaybePromise<boolean>
  setReference(id: string, reference: string): MaybePromise<void>
}
```

`claim` must durably and atomically insert only when the ID is absent. `setReference` attaches
the provider reference without overwriting a different one. Serialize bigint amounts explicitly
in database adapters and restore them on read. Persist only validated public transaction/quote
data, never credentials or private keys. The application owns storage and retention.

Resumable routes require both `operations` and `id`. A retry with the same ID uses `status`
without another quote or submission. Status must support recovery from the saved ID/quote when a
submission response was lost. Only completion plus a sufficient destination balance permits payment.
An unknown or unresolvable operation needs reconciliation, not a new ID and automatic retry.

`maxFundingSpend` is a list of per-operation maximum debits in atomic units. All additional gas
and provider fees are added to maximum source spend; included fees are not counted twice. Every
asset spent needs an explicit limit. Quotes lacking complete accounting fail closed. Custom
funders must declare `supportsFundingSpend: true` and enforce this policy; the existing EVM/Tempo
DEX funders reject it. It is independent of `maxPayment` and is not a cumulative spending budget.

`RelayFundOptions.routes` accepts `RelayRoute | AnyResumableRelayRoute`. Provider-managed resumable
routes omit strict input and fee guarantees. They remain exact-output,
durable, status-reconciled, and destination-balance-verified, but are eligible only when
`maxFundingSpend` is absent. Successful status may report terminal `amountIn` and `amountOut`.

The returned `RelayFunder` additionally exposes:

```ts
await funding.ensureBalance({
  minimum: 5_000_000n,
  target: 20_000_000n,
  operationId: 'persisted-unique-top-up-id',
  policy: { maxFundingSpend: limits },
  signal,
})
```

This uses the configured destination account and returns a `FundingReceipt`, or `undefined`
when no top-up is needed. It reconciles existing operations first. Use a new ID for each new
top-up and reuse it only for recovery. Scheduling and coordination across separate top-ups belong
to the application. Exported from `machine-fetch/interfaces`: `RelayFunder`, `EnsureBalanceOptions`, `GuaranteedRelayQuote`,
`RelayFee`, `RelayOperation`, `RelayOperationStore`, `RelayStatus`, `ResumableRelayOperation`, and
`GuaranteedResumableRelayRoute`.

## `machine-fetch/routes/relay-protocol`

### `relayProtocol({ execute, fetch?, url? })`

Returns the named Relay Protocol route. It posts an exact-output quote to Relay's v2 API and
validates source/destination chains, assets, accounts, and amounts. The required
`execute` callback executes the returned steps through an application-trusted wallet
integration and waits for terminal Relay success. It returns `{ status: 'confirmed' }` only after
destination completion. `fetch` and `url` are optional test/private-endpoint overrides.
The subpath also exports `RelayApiQuote` and `RelayProtocolOptions`.

Set `useDepositAddress: true` on either Relay Protocol adapter to request a strict,
single-use deposit address. Exact output and `refundTo` remain fixed. Some origins
do not support strict addresses and return a quote error; there is no automatic
fallback to an open address. The application executor must validate the returned
transfer and independently verify destination delivery before allowing payment.

### `resumableRelayProtocol({ guarantees, submit, status, fetch?, url? })`

Creates the same validated exact-output Relay v2 quotes with the resumable route contract.
`guarantees(quote, request)` returns `{ maxAmountIn, fees, expiresAt }` after validating the
executable input bounds, all gas/approval fee maxima, and expiry. `submit(quote, request)` returns
`{ reference }` after application-owned signing/submission. `status(operation, { signal })`
verifies provider state, using `operation.quote.reference` when no submission reference exists.
The adapter never signs, infers missing gas costs, or automatically re-submits a saved operation.
Also exported: `ResumableRelayProtocolOptions`.
