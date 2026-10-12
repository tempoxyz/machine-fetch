# Public API

Import chain-neutral types from `machine-fetch/interfaces` and EVM/cross-chain types from `machine-fetch/interfaces/evm`. Runtime entry points use
`machine-fetch/adapters/*`, `machine-fetch/funders/*`, and `machine-fetch/routes/*`.
The root exports `machineFetch`, `planPayment`, `fundPayment`, and errors.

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
  quotedAmountIn?: bigint
  amountIn?: bigint
  assetOut: string
  amountOut: bigint
  reference?: string
}

type FundContext = {
  policy: ResolvedPaymentPolicy
  signal: AbortSignal
}

type BoundPaymentClient = {
  fetch: typeof globalThis.fetch
  raw: typeof globalThis.fetch
  dispose?(): void
}

type PaymentPlan = {
  requirement: PaymentRequirement
  policy: ResolvedPaymentPolicy
  funder?: Funder
}
```

`ResolvedPaymentPolicy` has the same optional ceiling as `PaymentPolicy`; its `sameCurrencyOnly`,
`maxSlippageBps`, and `deadlineSeconds` fields are required after defaults are applied.
`BeforePayment` is the hook signature connecting a `PaymentClient` to this pipeline. `FundContext`
always carries a signal; `fundPayment` supplies one when the caller does not.

### `Funder`

```ts
type Funder = {
  name: string
  enforcesFundingSpend?: boolean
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
`quotedAmountIn` is the quote that selected the route; `amountIn` appears only when the route or
provider reported actual spend.

Funders are tried in order. `resolve` returns `undefined` when unsupported. A
funder without `resolve` is a catch-all. `prepare` may acquire funds and/or return
protocol-specific credential context.

### `planPayment(requirement, options?)` / `fundPayment(plan, { signal? }?)`

`planPayment` resolves metadata, chooses at most one funder, and enforces policy without
moving funds. Resolution may add missing currency and decimals or enrich metadata, but cannot change
the selected protocol, method, intent, network, asset, amount, recipient, resource, or existing
currency metadata. The returned requirement, policy, and plan are immutable snapshots.
The options object and its `policy` may be omitted. Options accept partial `PaymentPolicy` values
and `funders?: readonly Funder[]`; defaults are resolved internally.

```ts
const paymentPlan = await planPayment(requirement, { policy: { maxPayment: 100_000n } })
```

`fundPayment` runs the plan's funder, if any; a plan without `funder` performs no funding work.
It rejects a plan whose policy sets `maxFundingSpend` unless the funder declares
`enforcesFundingSpend`. `BeforePayment` also accepts an
optional second argument `{ signal? }`, which adapters use to forward request cancellation.
`machineFetch` composes both; they are exported for adapters and callers that need an inspectable
control-flow boundary.

### Events

`payment.challenge`, `funding.complete`, `payment.ready`, and `payment.failed`. Observers are
best-effort and asynchronous: they never delay payment, and thrown observer errors are ignored.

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
`InsufficientFundsError`, and `OperationStoreError`. `CrossChainRecoveryError` is exported from
`machine-fetch/funders/cross-chain`.

Mppx and official x402 Fetch wrappers preserve preparation `Error` instances, including the
`operationId` on `CrossChainRecoveryError`. Non-Error failures become a generic `Error`.
The x402 hook throws before signing and outside upstream credential recovery, so recovery hooks
cannot bypass rejected preparation. See [client integrations](./INTEGRATIONS.md) for typed handling.

`NoRouteError.cause` preserves a sole route quote failure or aggregates multiple failures.
`CrossChainRecoveryError` exposes the stable `operationId` and preserves the underlying `cause`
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
  execute(parameters: EvmExecuteRequest): MaybePromise<
    { amountIn?: bigint; reference?: string } | undefined
  >
}
```

Omitted `executionMode` means `bounded` and requires execution to enforce `maxAmountIn`.
`provider-managed` routes receive `maxSlippageBps`, may execute from a fresh provider price, and
report actual `amountIn` separately from the estimate. They cannot satisfy `maxFundingSpend`.

`EvmQuoteRequest` carries the exact output, chain, client, deadline, policy `maxSlippageBps`, signal,
and tokens; `EvmExecuteRequest` adds the payer `account`, the selected `quote`, and `maxAmountIn`.
`machine-fetch/interfaces/evm` exports `EvmClient`, `EvmToken`, `EvmQuote`, `EvmQuoteRequest`,
`EvmExecuteRequest`, `EvmRoute`, and `EvmFundOptions`.

## `machine-fetch/routes/privy`

### `privySwap(options)`

Creates a provider-managed `EvmRoute` backed by Privy wallet actions. Quote and execution use
`amount_type: 'exact_output'` and policy slippage. The route validates action identity and terminal
amounts; `evmFund` independently verifies the resulting token balance.
`options.operationId(request)` must return one stable non-empty ID per intended acquisition. Privy uses it
as the idempotency key so retrying an ambiguous execution reconciles the same wallet action.

### `privyRoute(options)`

Creates a provider-managed `CrossChainRoute` for cross-chain Privy swaps. The relay operation ID
is the Privy idempotency key. The returned wallet-action ID is durably saved by `crossChainFund`, polled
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
  operationId(request: EvmExecuteRequest): MaybePromise<string>
}
```

The client type is structural and accepts `PrivyClient` from `@privy-io/node` v0.20.0 or later.
Create Mppx/Viem signing accounts with `createViemAccount` from `@privy-io/node/viem`.

## `machine-fetch/presets`

### `tempoOusd(account)` / `baseUsdc(account)`

Return `EvmAccount` records for canonical Tempo mainnet OUSD and Base USDC, taken from Viem's token
registry. Both set chain ID, CAIP-2 network, USD currency, and six decimals. For another token,
spread the preset and override `asset`. `baseUsdcToken()` returns the Base USDC Viem token
definition for `evmFund`. Import `EvmAccount` from `machine-fetch/interfaces/evm`.

## `machine-fetch/funders/tempo`

### `tempoDex(options?)`

Returns a `Funder` for Mppx's atomic canonical Tempo stablecoin DEX. It defaults to Tempo
mainnet MPP payments in canonical pathUSD and Tempo USDC, uses those tokens as default funding
inputs, and converts machine-fetch `maxSlippageBps` into Mppx auto-swap context. `inputs`
puts explicit tokens such as OUSD first; Mppx 0.12 still appends pathUSD and USDC as fallbacks, so
it is a priority order, not an exclusive allowlist. `outputs` replaces the requested-token allowlist.
Each entry is a bare address (a USD token) or `{ address, currency }`:

```ts
tempoDex({ inputs: [ousd, { address: eurc, currency: 'EUR' }] })
```

With `sameCurrencyOnly`, only inputs in the requested token's currency are offered to Mppx, and
swaps into a non-USD token are disabled because Mppx's appended defaults are USD.
Set `chainId` to a positive safe integer for Tempo testnet or a local Tempo node, with explicit
`inputs` and `outputs` for its deployed tokens. Omitting `chainId` preserves the mainnet default.
The subpath also exports `TempoDexOptions` and `TempoToken`.

## `machine-fetch/funders/cross-chain`

### `crossChainFund(options)`

```ts
type CrossChainFundOptions = {
  from: EvmAccount
  to: EvmAccount
  routes: readonly CrossChainRoute[]
  balance(account: EvmAccount): MaybePromise<bigint>
  operationId(requirementKey: string): string
  operations: CrossChainOperationStore
  concurrency?: number // default 4
  timeoutMs?: number // default 10000
  pollIntervalMs?: number // default 1000
}
```

All cross-chain routes use `quote → submit → status`. The funder calculates the destination
shortfall, independently quotes trusted routes, chooses the cheapest valid quote, persists an
operation before submission, and verifies completion against the destination balance. Quote
failures are isolated. Submission failures never fall through to another route.

`operationId` must return a persisted, unique ID for each payment attempt. Reuse it only to recover that
same attempt. The requirement key describes payment terms; it is not a globally unique payment ID,
and its encoding may change between versions, so never derive persisted IDs from it. Two separate
purchases with identical terms still need different IDs.

`CrossChainRoute<quote>` exposes `name`, optional `executionMode` (`bounded` by default, or
`provider-managed`), `quote(request)`, `submit({ quote, request })`, and
`status(operation, { signal })`. The quote parameter types a route's own quotes; quotes are
validated against the execution mode at runtime.
`CrossChainRequest` includes immutable endpoints, exact output, slippage, deadline, signal, and ID.

A `BoundedCrossChainQuote` contains `amountIn`, `amountOut`, `minAmountOut`, `maxAmountIn`,
`expiresAt` (Unix seconds), `reference`, complete `fees`, and optional provider `data`.
Each fee specifies `network`, `asset`, atomic `amount`, `kind` (`provider` or `gas`), and
`includedInAmountIn`. The trusted route must validate those bounds against executable actions.
An `EstimatedCrossChainQuote` omits maximum input and fee guarantees; it is allowed only on
`executionMode: 'provider-managed'` routes and only without `maxFundingSpend`.

### Durable operations and recovery

```ts
type CrossChainOperation = {
  id: string
  route: string
  requirementKey: string
  request: Omit<CrossChainRequest, 'signal'>
  quote: CrossChainQuote
  reference?: string
}
type CrossChainOperationStore = {
  get(id: string): MaybePromise<CrossChainOperation | undefined>
  claim(operation: CrossChainOperation): MaybePromise<boolean>
  setReference(id: string, reference: string): MaybePromise<void>
  release?(id: string): MaybePromise<void>
}
```

`claim` must durably and atomically insert only when the ID is absent. `setReference` must reject
replacement of a different reference. Optional `release` removes a claimed operation that was
never submitted and must reject when a reference is attached; without it, a claim interrupted
before submission stays for reconciliation. Serialize bigint amounts explicitly and restore them on
read. Store validated public quote/transaction data, never credentials or keys. Storage and
retention belong to the application.

Retrying with the same ID reconciles the saved operation without quoting or submitting again.
`status` returns `pending`, `completed`, `refunded`, or `actionRequired`, with optional actual
`amountIn` and `amountOut`. It must work from the saved ID/quote even if a submission response was
lost. Only completion plus sufficient destination balance permits payment. Ambiguous outcomes
raise `CrossChainRecoveryError` with an `operationId`; never delete that operation to retry it.

The returned `CrossChainFunder` exposes status-only recovery independently of a new challenge:

```ts
const receipt = await funding.recover(savedOperationId, {
  deadlineSeconds: 30,
  signal,
})
```

Recovery checks the configured accounts and route, polls status, and verifies destination balance.
It returns a funding receipt; it does not create or retry a payment credential.

Explicit top-ups use the same lifecycle:

```ts
await funding.ensureBalance({
  minimum: 5_000_000n,
  target: 20_000_000n,
  operationId: savedTopUpId,
  policy: { maxFundingSpend: limits },
  signal,
})
```

This reconciles existing operations first, otherwise funds to `target` only below `minimum`.
It returns `undefined` when no top-up is needed. Use a new ID for each new top-up. Scheduling and
coordination across operations belong to the application.

`maxFundingSpend` caps per-operation debits in atomic units. Additional gas and provider fees
are added to maximum input; included fees are not counted twice. Every spent asset needs a limit.
Custom funders must declare `enforcesFundingSpend: true` and enforce it; EVM/Tempo DEX funders reject this
policy. It is independent of `maxPayment` and is not a cumulative wallet budget.

Import cross-chain and EVM contracts from `machine-fetch/interfaces/evm`, including
`CrossChainFundOptions`, `CrossChainFunder`, `CrossChainRoute`, `CrossChainQuote`,
`BoundedCrossChainQuote`, `EstimatedCrossChainQuote`, `CrossChainQuoteBase`, `CrossChainRequest`,
`CrossChainOperation`, `CrossChainOperationStore`, `CrossChainStatus`, `CrossChainFee`,
`EnsureBalanceOptions`, and `EvmAccount`. `CrossChainRecoveryError` is exported from
`machine-fetch/funders/cross-chain`.

## `machine-fetch/routes/relay-protocol`

### `relayProtocol({ guarantees, submit, status, name?, fetch?, url?, useDepositAddress? })`

Creates the Relay Protocol implementation of the durable route contract. It requests exact-output
Relay v2 quotes and validates chains, assets, accounts, and amounts. Returned provider data is an
immutable snapshot. Signing and execution remain application-owned:

- `guarantees(quote, request)` validates executable bounds and returns `{ maxAmountIn, fees, expiresAt }`.
- `submit(quote, request)` validates, signs, and submits wallet actions, returning `{ reference }`.
- `status(operation, { signal })` verifies provider state, using the saved quote/ID when no submission reference exists.

The adapter never signs, infers missing gas costs, or automatically resubmits a saved operation.
`name` (default `relay-protocol`) distinguishes several configured Relay endpoints. `fetch` and
`url` override transport and endpoint. `useDepositAddress: true` requests a strict,
single-use deposit address with fixed exact output and refund account. Unsupported routes fail
without falling back to an open address. Executors must validate every transfer and its destination.
The subpath exports `relayProtocol`, `RelayApiQuote`, and `RelayProtocolOptions`.

## Operation stores

Choose a store explicitly when constructing `crossChainFund`. Each implements
`CrossChainOperationStore`: `get`, atomic `claim`, immutable `setReference`, and `release` for
operations that were never submitted. Store failures, including corrupt records and I/O or quota
errors, throw `OperationStoreError` with the original error as `cause`.
Repeated writes of the same reference are allowed; a different reference is rejected.
Operations are copied on write/read, and persistent stores preserve bigint amounts.
No store creates operation IDs, clears records, or silently falls back to memory.

| Import | Factory | Persistence and coordination |
| --- | --- | --- |
| `machine-fetch/stores/memory` | `memoryStore()` | One instance in one process; tests and disposable demos only. |
| `machine-fetch/stores/local-storage` | `localStorageStore({ prefix? })` | Browser localStorage across reloads; Web Locks serialize same-origin tabs. |
| `machine-fetch/stores/file` | `fileStore(directory)` | Node, local POSIX filesystem; atomic hard-link publication coordinates processes. |

```ts
// Browser (HTTPS or localhost with Web Locks support)
import { localStorageStore } from 'machine-fetch/stores/local-storage'
const operations = localStorageStore({ prefix: 'my-app:funding' })

const funding = crossChainFund({
  from, to, routes: [route], balance,
  operationId: () => persistedPaymentAttemptId,
  operations,
})
```

```ts
// Node
import { fileStore } from 'machine-fetch/stores/file'
const operations = fileStore('./private/funding-operations')
```

`localStorageStore` also accepts `storage` (`getItem`/`setItem`/`removeItem`) and `locks` (`request`)
overrides.
Use the same storage, lock manager, and prefix in every cooperating context. Web Locks are required;
unsupported contexts, quota errors, blocked storage, and corrupt records fail rather than permitting
an untracked submission. Site-data clearing, private browsing, and browser eviction can erase
records: keep important operation IDs in application state, and use server-backed storage when
browser retention is insufficient. localStorage is accessible to scripts on the same origin.

`fileStore` creates directories with mode `0700` and records with `0600`; existing directory
permissions are not changed. IDs are hashed into filenames. Complete records are flushed before
atomic publication, and the containing directory is synced before success. Each operation and its
reference (or release marker) are separate immutable files, and a release starts a new generation
rather than deleting anything; a lost response never makes a saved claim reusable. The first
generation keeps the original file names, so directories written by earlier versions remain valid.
It targets small local stores on macOS/Linux, not network filesystems or a
multi-host database. Use a trusted persistent directory and retain it across application restarts.
An interrupted process may leave an ignored `.tmp` file; it does not authorize submission.

Persistent stores use versioned JSON and preserve bigint values, including nested quote data.
Provider `data` must otherwise be JSON serializable; functions, symbols, and cycles are rejected.
Store only public operation metadata, never wallet keys, credentials, or signed authorizations.
