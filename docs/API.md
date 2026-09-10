# Public API

## `machine-fetch`

### `machineFetch(options)`

Creates a Fetch-compatible function. The protocol adapter observes the selected payment, then
`machineFetch` resolves metadata, enforces policy, prepares funds, and lets the protocol client
create its credential.

```ts
type MachineFetchOptions = {
  paymentClient: PaymentClient
  fundingSources?: readonly FundingSource[]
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
  fundingSource: string
  route?: string
  status: 'available' | 'acquired'
  network: string
  assetIn?: string
  amountIn?: bigint
  assetOut: string
  amountOut: bigint
  reference?: string
}

type FundingSourceContext = {
  policy: ResolvedPaymentPolicy
}

type BoundPaymentClient = {
  fetch: typeof globalThis.fetch
  raw: typeof globalThis.fetch
  dispose?(): void
}

type PaymentPlan =
  | { kind: 'direct'; requirement: PaymentRequirement; policy: ResolvedPaymentPolicy }
  | {
      kind: 'funding'
      fundingSource: FundingSource
      requirement: PaymentRequirement
      policy: ResolvedPaymentPolicy
    }
```

`ResolvedPaymentPolicy` has the same optional ceiling as `PaymentPolicy`; its `sameCurrencyOnly`,
`maxSlippageBps`, and `deadlineSeconds` fields are required after defaults are applied.
`BeforePayment` is the hook signature connecting a `PaymentClient` to this pipeline.

### `FundingSource`

```ts
type FundingSource = {
  name: string
  resolve?(requirement: PaymentRequirement):
    | PaymentRequirement
    | undefined
    | Promise<PaymentRequirement | undefined>
  prepare(requirement: PaymentRequirement, context: FundingSourceContext):
    | PaymentPreparation
    | undefined
    | Promise<PaymentPreparation | undefined>
}
```

`fundingSource` is the selected `FundingSource.name`. `route` identifies the optional concrete
executor selected within that funding source.

Funding sources are tried in order. `resolve` returns `undefined` when unsupported. A funding
source without `resolve` is a catch-all. `prepare` may acquire funds and/or return
protocol-specific credential context.

### `createPaymentPlan(requirement, options)` / `executePaymentPlan(plan)`

`createPaymentPlan` resolves metadata, chooses at most one funding source, and enforces policy without
moving funds. Resolution may add missing currency and decimals or enrich metadata, but cannot change
the selected protocol, method, intent, network, asset, amount, recipient, resource, or existing
currency metadata. The returned requirement, policy, and plan are immutable snapshots.
`executePaymentPlan` performs the selected plan.
`machineFetch` composes both; they are exported for adapters and callers that need an inspectable
control-flow boundary.

### Events

`payment.challenge`, `funding.complete`, `payment.ready`, and `payment.failed`. Observers are
best-effort: thrown observer errors never alter payment control flow.

```ts
type MachineFetchEvent =
  | { type: 'payment.challenge'; requirement: PaymentRequirement }
  | { type: 'funding.complete'; requirement: PaymentRequirement; receipt: FundingReceipt }
  | { type: 'payment.ready'; requirement: PaymentRequirement }
  | { type: 'payment.failed'; requirement: PaymentRequirement; error: Error }
```

### Errors

`MachineFetchError`, `PaymentPolicyError`, `FundingError`, `NoRouteError`,
`InsufficientFundsError`, and `RelayReconciliationError`.

## `machine-fetch/mppx`

### `mppxFetch(options)`

Creates a paid Fetch function directly from Mppx methods. It accepts Mppx's create-time options
plus `policy`, `fundingSources`, and `onEvent`; global Fetch polyfilling is always disabled.

```ts
const fetchPaid = mppxFetch({
  methods: [tempo({ account })],
  fundingSources: [tempoStablecoinDex({ sourceTokens: [ousd] })],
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

For an OUSD-funded Tempo account, add `tempoStablecoinDex({ sourceTokens: [ousd] })` as a funding source. Mppx
owns the atomic DEX swap; machine-fetch supplies the policy-derived slippage immediately before
Mppx signs.

Also exported: `MppxClient`, `MppxFetchOptions`, `FromMppxOptions`, and
`normalizeMppxChallenge`.

### `extension(options?)`

Creates a method-agnostic Mppx CLI payment extension from machine-fetch `fundingSources`, `policy`, and
`onEvent` options. Import the subpath as a namespace to keep configuration compact:

```ts
import { defineConfig } from 'mppx/cli'
import * as Mppx from 'machine-fetch/mppx'

export default defineConfig({
  extensions: [Mppx.extension({ fundingSources: [source], policy })],
})
```

Mppx selects and displays the MPP or x402 challenge first. After optional user confirmation, the
extension resolves metadata, enforces policy, prepares funds, and returns any funding-source context
to Mppx credential creation. Existing object context is preserved through a shallow merge, with
funding-source fields taking precedence. Set `composeCredentialContext(current, prepared)` for
custom semantics or non-object contexts. Throwing aborts without signing. No separate executable is
installed.

Also exported: `MppxExtension` and `MppxExtensionOptions`.

## `machine-fetch/x402`

### `x402Fetch(client, options?)`

Creates a paid Fetch function directly from an existing official x402 client. It accepts `policy`,
`fundingSources`, and `onEvent`.

```ts
const fetchPaid = x402Fetch(x402, { policy: { maxPayment: 100_000n } })
```

### `fromX402(client, options?)`

Adapts an official `x402Client`. Existing scheme registrations, extensions, selectors, spend
controls, and hooks remain active. `options.fetch` selects the raw Fetch implementation.

One active machine-fetch binding is allowed per x402 client; call `dispose()` before rebinding.
Also exported: `X402FetchOptions`, `FromX402Options`, and `normalizeX402Payment`.

## `machine-fetch/evm`

### `evmPayWith(options)`

Creates a `FundingSource` backed by Viem token definitions and caller-trusted exact-output routes.

```ts
type EvmPayWithOptions = {
  paymentTokens: readonly Token[]
  sourceTokens: readonly Token[]
  routes: readonly EvmRoute[]
  getClient(chainId: number): EvmClient | undefined | Promise<EvmClient | undefined>
  account?: Address
  quoteConcurrency?: number // default 4
  quoteTimeoutSeconds?: number // default 10
  readBalance?(parameters: { client: EvmClient; account: Address; token: EvmToken }):
    bigint | Promise<bigint>
}
```

`paymentTokens` defines assets a server may request. `sourceTokens` defines assets the account may spend.
Routes are trusted integrations, not server input. The funding source checks target balance first, obtains
exact-output quotes for any shortfall, applies the policy's slippage and deadline, verifies source
and post-route target balances, chooses the cheapest decimal-normalized quote for same-currency
assets, and serializes acquisitions per chain/account. Every funded-input/route pair is tried;
support and quote failures are isolated. At most `quoteConcurrency` calls run concurrently, and
each support-and-quote operation has its own timeout.

### `defineEvmRoute(route)`

Defines and freezes a route with `supports`, `quoteExactOutput`, and `execute` operations. The route
owns router allowlisting, allowance strategy, simulation, and transaction submission.

```ts
type EvmRoute = {
  name: string
  supports(parameters: EvmRouteSupportParameters): MaybePromise<boolean>
  quoteExactOutput(parameters: EvmRouteQuoteParameters): MaybePromise<{
    amountIn: bigint
    expiresAt?: number
    data?: unknown
  }>
  execute(parameters: EvmRouteExecutionParameters): MaybePromise<
    { reference?: string } | undefined
  >
}
```

The subpath also exports `EvmClient`, `EvmToken`, `EvmRouteQuote`,
`EvmRouteSupportParameters`, `EvmRouteQuoteParameters`, `EvmRouteExecutionParameters`,
`EvmRoute`, and `EvmPayWithOptions`.

## `machine-fetch/presets`

### `tempoOusdAccount({ account, asset })` / `baseUsdcAccount(account)`

Return explicit `EvmFundingAccount` records. Both set chain ID, CAIP-2 network, USD currency, and six
decimals. `baseUsdcAccount` also selects canonical Base USDC. `tempoOusdAccount` requires the deployed OUSD address
because machine-fetch does not guess application token deployments. `baseUsdcToken()` returns the
corresponding Viem token definition for `evmPayWith`.

## `machine-fetch/routes/tempo-stablecoin-dex`

### `tempoStablecoinDex(options?)`

Returns a `FundingSource` for Mppx's atomic canonical Tempo stablecoin DEX. It supports Tempo
mainnet MPP payments in canonical pathUSD and Tempo USDC, uses those tokens as default funding
inputs, and converts machine-fetch `maxSlippageBps` into Mppx auto-swap context. `sourceTokens`
prepends explicit source tokens such as OUSD; `paymentTokens` replaces the requested-token allowlist.

## `machine-fetch/relay`

### `relayPayWith(options)`

```ts
type RelayPayWithOptions = {
  source: EvmFundingAccount
  destination: EvmFundingAccount
  routes: readonly RelayRoute[]
  readDestinationBalance(account: EvmFundingAccount): MaybePromise<bigint>
  createOperationId?(requirementKey: string): string
  quoteConcurrency?: number // default 4
  quoteTimeoutSeconds?: number // default 10
}

type RelayRoute = {
  name: string
  quoteExactOutput(request: RelayQuoteRequest): MaybePromise<RelayQuote>
  execute(request: RelayExecutionRequest): MaybePromise<{
    reference: string
    status: 'confirmed'
  }>
}
```

The funding source calculates only the destination shortfall, quotes all trusted routes independently,
chooses the lowest valid `amountIn`, executes it once, and verifies the final destination balance.
The request carries policy slippage, deadline, abort signal, and stable operation ID. Quote errors
are isolated; quotes are revalidated before execution. Execution errors do not fall through to
another route and require operation-ID reconciliation before retrying.

Also exported: `relayQuoteConcurrency`, `relayQuoteTimeoutSeconds`, `RelayQuoteRequest`,
`RelayQuote`, `RelayExecutionRequest`, `RelayExecutionResult`, `RelayRoute`, and
`RelayPayWithOptions`.

## `machine-fetch/relay/relay-protocol`

### `relayProtocol({ executeQuoteAndWait, fetch?, apiUrl? })`

Returns the named Relay Protocol route. It posts an exact-output quote to Relay's v2 API and
validates source/destination chains, assets, accounts, and amounts. The required
`executeQuoteAndWait` callback executes the returned steps through an application-trusted wallet
integration and waits for terminal Relay success. It returns `{ status: 'confirmed' }` only after
destination completion. `fetch` and `apiUrl` are optional test/private-endpoint overrides.
