# Public API

Import chain-neutral types from `machine-fetch/interfaces` and EVM and cross-chain types from
`machine-fetch/interfaces/evm`. Runtime entry points use `machine-fetch/adapters/*`,
`machine-fetch/funders/*`, `machine-fetch/routes/*`, `machine-fetch/stores/*`, and
`machine-fetch/presets`. The root exports `machineFetch`, `planPayment`, `fundPayment`, the errors,
and their code types.

Every type below is deeply `Readonly` in the published declarations, and optional fields also
accept `undefined` where the declarations say so; the signatures omit both for brevity. Required
behavior is specified in [SPEC.md](../SPEC.md). Names follow one pattern, described in
[Naming](../SPEC.md#naming).

## `machine-fetch`

### `machineFetch(options)`

```ts
function machineFetch<context = never>(options: MachineFetchOptions<context>): MachineFetch

type MachineFetchOptions<context = never> = {
  client: PaymentClient<context>
  funders?: readonly Funder<context>[]
  policy?: PaymentPolicy
  payer?: string
  onEvent?(event: MachineFetchEvent): MaybePromise<void>
}

type MachineFetch = {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  withOperation(operationId: string): typeof globalThis.fetch
  readonly raw: typeof globalThis.fetch
  dispose(): void
}

type PaymentContext = {
  operationId: string
  signal: AbortSignal
  payer?: string
}
```

Each call runs under a new `PaymentContext` with a random UUID. `withOperation(id)` returns a Fetch
function whose calls use `id`; it throws `MachineFetchError` with code `INVALID_CONFIGURATION` for
an empty, blank, or non-string ID. `init.signal: null` opts out of cancellation. `raw` is the
unwrapped transport. After `dispose()`, every call rejects with code `DISPOSED`.

`payer` is the account that signs this wrapper's payment credentials. Every request carries it in
`PaymentContext`, and funders that deliver funds to an account (`evmFunder`, `crossChainFunder`)
reject a payment whose payer is a different account before any funds move. It must be a non-empty
string; otherwise `machineFetch` throws `INVALID_CONFIGURATION` when the wrapper is created. Leave
it unset only when no funder delivers funds to a fixed account.

```ts
const fetchPaid = machineFetch({ client, funders, policy, payer: account.address })
const response = await fetchPaid.withOperation(savedOperationId)('https://api.example.com/data')
```

### `PaymentPolicy`

```ts
type Money = { amount: string; currency: string }

type AssetAmount = { network: string; asset: string; amount: bigint }

type FundingPolicy = {
  maxFundingSpend?: readonly AssetAmount[]
  sameCurrencyOnly?: boolean // default true
  maxSlippageBps?: number // integer 0-10000, default 100
  deadlineSeconds?: number // integer 1-86400, default 30
}

type PaymentPolicy = FundingPolicy & {
  maxPayment?: Money | readonly AssetAmount[]
}

type ResolvedPaymentPolicy = Pick<PaymentPolicy, 'maxPayment' | 'maxFundingSpend'> &
  Required<Pick<PaymentPolicy, 'sameCurrencyOnly' | 'maxSlippageBps' | 'deadlineSeconds'>>
```

`Money.amount` is a decimal string such as `'0.25'`. A `Money` ceiling applies only to payments
whose `currency` and `decimals` a matching funder's `resolve` supplied; any other payment is
rejected. An `AssetAmount` list caps each listed asset in atomic units, applies to every payment,
and rejects payments in any other asset. See [Policy](../SPEC.md#policy) for
validation and the error code of each rejection.

```ts
const policy: PaymentPolicy = {
  maxPayment: [{ network: 'eip155:8453', asset: baseUsdcAddress, amount: 250_000n }],
  maxSlippageBps: 50,
}
```

### `PaymentClient`

```ts
type PaymentClient<context = never> = {
  bind: (options: { beforePayment: BeforePayment<context> }) => BoundPaymentClient
}

type BoundPaymentClient = {
  fetch(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    context: PaymentContext,
  ): Promise<Response>
  raw: typeof globalThis.fetch
  dispose?(): void
}

type BeforePayment<context = never> = (
  requirement: PaymentRequirement,
  context: PaymentContext,
) => Promise<PaymentPreparation<context> | undefined>
```

Implement `PaymentClient` to add another payment protocol. `context` is the credential context the
client accepts from funders; the default `never` accepts none, and TypeScript then rejects funders
that return context. The bound `fetch` must pass its `context` argument unchanged to
`beforePayment`, after selecting a challenge and immediately before credential creation.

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
  decimals?: number // integer 0-255
  metadata?: Readonly<Record<string, unknown>>
}

type PaymentPreparation<context = never> = {
  context?: context
  funding?: FundingReceipt
}

type FundingReceipt = AvailableReceipt | AcquiredReceipt

type AvailableReceipt = {
  status: 'available'
  network: string
  asset: string
  amount: bigint
}

type AcquiredReceipt = {
  status: 'acquired'
  route: string
  input: { network: string; asset: string; quotedAmount: bigint; amount?: bigint }
  output: { network: string; asset: string; amount: bigint }
  reference?: string
}

type FundContext = PaymentContext & { policy: ResolvedPaymentPolicy }
```

`input.amount` appears only when the route or provider reported actual spend. `input.network` is
the network where the input was spent.

### `Funder`

```ts
type Funder<context = never> = {
  name: string
  enforcesFundingSpend?: boolean
  resolve?(requirement: PaymentRequirement): MaybePromise<PaymentRequirement | undefined>
  prepare(
    requirement: PaymentRequirement,
    context: FundContext,
  ): MaybePromise<PaymentPreparation<context> | undefined>
}
```

`context` is the credential context type the funder may return. A funder that never returns
context is a plain `Funder` and fits every payment client. Use the operation ID in `FundContext` as
the idempotency key for any durable or provider-side work.

### `planPayment(requirement, options?)` / `fundPayment(plan, context?)`

```ts
function planPayment<context = never>(
  requirement: PaymentRequirement,
  options?: { policy?: PaymentPolicy; funders?: readonly Funder<context>[] },
): Promise<PaymentPlan<context>>

function fundPayment<context = never>(
  plan: PaymentPlan<context>,
  context?: Partial<PaymentContext>,
): Promise<PaymentPreparation<context> | undefined>

type PaymentPlan<context = never> = {
  requirement: PaymentRequirement
  policy: ResolvedPaymentPolicy
  funder?: Funder<context>
}
```

`planPayment` resolves metadata, chooses at most one funder, and enforces policy without moving
funds. `fundPayment` runs the plan's funder, if any. Plans are opaque: only a plan returned by
`planPayment` can be funded, and copies or hand-built plans are rejected with
`INVALID_CONFIGURATION`. A missing `operationId` becomes a random UUID and a missing `signal` never
aborts. `payer`, when supplied, names the account that will sign the credential; it must be a
non-empty string and reaches the funder in `FundContext`. `machineFetch` composes both steps.

### Events

```ts
type MachineFetchEvent = { operationId: string; requirement: PaymentRequirement } & (
  | { type: 'payment.challenge' }
  | { type: 'funding.complete'; funder: string; receipt: FundingReceipt }
  | { type: 'payment.ready' }
  | { type: 'payment.failed'; error: Error }
)
```

Observers are best-effort and asynchronous: they never delay payment, and thrown observer errors
are ignored. Minor releases may add event types; ignore types you do not recognize rather than
switching exhaustively.

### Errors

```ts
type MachineFetchErrorCode =
  | 'DISPOSED'
  | 'INVALID_CONFIGURATION'
  | 'INVALID_PAYMENT'
  | 'LIMIT_EXCEEDED'
  | 'FUNDING_FAILED'
  | 'NO_ROUTE'
  | 'INSUFFICIENT_FUNDS'
  | 'RECOVERY_REQUIRED'
  | 'STORE_FAILED'

class MachineFetchError extends Error {
  readonly code: MachineFetchErrorCode
  constructor(message: string, options: { code: MachineFetchErrorCode; cause?: unknown })
}

class PaymentPolicyError extends MachineFetchError {
  readonly code: 'INVALID_CONFIGURATION' | 'INVALID_PAYMENT' | 'LIMIT_EXCEEDED'
  constructor(message: string, options: { code: PaymentPolicyError['code']; cause?: unknown })
}

class FundingError extends MachineFetchError {
  readonly code:
    | 'INVALID_CONFIGURATION'
    | 'FUNDING_FAILED'
    | 'NO_ROUTE'
    | 'INSUFFICIENT_FUNDS'
    | 'RECOVERY_REQUIRED'
  constructor(message: string, options?: { code?: FundingError['code']; cause?: unknown })
}

class NoRouteError extends FundingError {
  readonly code: 'NO_ROUTE'
  constructor(message: string, options?: { cause?: unknown })
}

class InsufficientFundsError extends FundingError {
  readonly code: 'INSUFFICIENT_FUNDS'
  constructor(message: string, options?: { cause?: unknown })
}

class FundingRecoveryError extends FundingError {
  readonly code: 'RECOVERY_REQUIRED'
  readonly operationId: string
  readonly reference: string | undefined
  constructor(
    operationId: string,
    options?: { cause?: unknown; message?: string; reference?: string },
  )
}

class OperationStoreError extends MachineFetchError {
  readonly code: 'STORE_FAILED'
  constructor(message: string, options?: { cause?: unknown })
}
```

`FundingError` defaults to `FUNDING_FAILED`. `FundingRecoveryError` defaults its message to one
naming the operation. [Errors](../SPEC.md#errors) defines when each code is raised. The root also
exports `PolicyErrorCode` and `FundingErrorCode`, the codes of each class. Minor releases may add
codes, so give a `switch (error.code)` a default branch. Mppx and
official x402 Fetch wrappers preserve preparation `Error` instances; non-Error failures become a
generic `Error`.

## `machine-fetch/adapters/mppx`

### `mppxFetch(options)`

```ts
function mppxFetch(options: MppxFetchOptions): MachineFetch

type MppxFetchOptions = Omit<Mppx.create.Config, 'onChallenge' | 'polyfill'> &
  Omit<MachineFetchOptions<unknown>, 'client'>
```

Creates a paid Fetch function directly from Mppx methods. Funders may return any Mppx credential
context. Global Fetch polyfilling is always disabled.

```ts
import { ousd } from 'viem/tokens'

const fetchPaid = mppxFetch({
  methods: [tempo.charge({ account })],
  funders: [tempoDexFunder({ preferredInputs: [ousd.addresses[4217]] })],
  policy: { maxPayment: { amount: '0.25', currency: 'USD' }, maxSlippageBps: 50 },
})
```

### `fromMppx(client, options?)`

```ts
function fromMppx(client: MppxClient, options?: FromMppxOptions): PaymentClient<unknown>

type MppxClient = {
  methods: Mppx.Methods
  rawFetch: typeof globalThis.fetch
  transport: Transport.AnyTransport
}

type FromMppxOptions = Omit<
  Mppx.create.Config,
  'fetch' | 'methods' | 'onChallenge' | 'polyfill' | 'transport'
>
```

Adapts an existing `Mppx.create(...)` client, reusing its methods, transport, and raw Fetch
function. Mppx does not expose `attestation`, `acceptPaymentPolicy`, `maxPaymentRetries`,
`orderChallenges`, or `paymentPreferences` on the returned client; pass them again in `options`.
Omitted settings take Mppx's defaults for an unpolyfilled client, so `acceptPaymentPolicy`
defaults to `'always'`, which pays challenges from any origin; set `'same-origin'` to restrict it.
The same default applies to `mppxFetch`. The client's `onChallenge` and event handlers are not
used; use `onEvent` on the wrapper.

```ts
const fetchPaid = machineFetch({
  client: fromMppx(mppx, { maxPaymentRetries: 3, acceptPaymentPolicy: 'same-origin' }),
  policy,
})
```

`mppxRequirement(challenge)` converts an MPP or Mppx-translated x402 challenge to a
`PaymentRequirement`, rejecting malformed challenges with `INVALID_PAYMENT`.

### `mppxExtension(options?)`

```ts
function mppxExtension(options?: MppxExtensionOptions): MppxExtension

type MppxExtensionOptions = Omit<MachineFetchOptions<unknown>, 'client'> & {
  compose?(current: unknown, prepared: unknown): unknown
}

type MppxExtension = {
  preparePayment(context: {
    challenge: Challenge.Challenge
    credentialContext?: unknown
    signal?: AbortSignal
    operationId?: string
    payer?: string
  }): MaybePromise<MppxPreparation | undefined>
}

type MppxPreparation = { credentialContext?: unknown; funding?: FundingReceipt }
```

Creates a method-agnostic Mppx CLI payment extension:

```ts
import { mppxExtension } from 'machine-fetch/adapters/mppx'
import { defineConfig } from 'mppx/cli'

export default defineConfig({
  extensions: [mppxExtension({ funders: [source], policy })],
})
```

Each payment runs as its own operation: `operationId`, when supplied, otherwise a random ID. The
Mppx CLI (0.12 and 0.13) passes only `challenge` and `credentialContext`, so CLI-driven funding uses
a random ID per payment and cannot be resumed after a crash. A host that drives Mppx itself, calling
the Mppx client's `createCredential(response, context)`, persists the operation ID before calling
`preparePayment` and passes it again on a rerun, so interrupted funding is reconciled instead of
repeated. An empty or blank operation ID is rejected with `INVALID_CONFIGURATION`.

`payer`, per call or in the options, names the account that will sign the credential and must be a
non-empty string. A per-call `payer` defaults to the configured one; when both are set they must
name the same account (EVM addresses compare case-insensitively), or preparation rejects with
`INVALID_CONFIGURATION` before any funding.
Existing object credential context is shallow-merged with funder context, funder fields taking
precedence; set `compose` for non-object contexts or custom semantics. The result carries the
funder's `funding` receipt, when it reported one, beside `credentialContext`; Mppx ignores it.
Also exported: `MppxExtension`, `MppxPreparation`.

## `machine-fetch/adapters/x402`

### `x402Fetch(client, options?)` / `fromX402(client, options?)`

```ts
function x402Fetch(client: x402Client, options?: X402FetchOptions): MachineFetch
function fromX402(client: x402Client, options?: FromX402Options): PaymentClient

type FromX402Options = { fetch?: typeof globalThis.fetch }
type X402FetchOptions = Omit<MachineFetchOptions, 'client'> & FromX402Options
```

`x402Fetch` wraps an official `x402Client`; `fromX402` exposes it as a `PaymentClient` for
`machineFetch`. Existing scheme registrations, extensions, selectors, spend controls, and hooks
remain active. `fetch` is used for the initial request and paid retry and exposed as `raw`.
Funders cannot return credential context. One binding is active per client: a second binding
throws `INVALID_CONFIGURATION`, and a disposed binding rejects with `DISPOSED`.

```ts
const fetchPaid = x402Fetch(x402, {
  policy: { maxPayment: [{ network: 'eip155:8453', asset: baseUsdcAddress, amount: 100_000n }] },
})
```

`x402Requirement(context)` converts an official x402 selection to a `PaymentRequirement`.

## `machine-fetch/funders/evm`

### `evmFunder(options)`

```ts
function evmFunder(options: EvmFunderOptions): Funder

type EvmFunderOptions = {
  outputs: readonly Token[]
  inputs: readonly Token[]
  routes: readonly EvmRoute[]
  client(chainId: number): MaybePromise<EvmClient | undefined>
  account?: Address
  concurrency?: number // default 4
  timeoutMs?: number // default 10000
  balance?(parameters: { client: EvmClient; account: Address; token: EvmToken }):
    MaybePromise<bigint>
}
```

`outputs` are assets a server may request and `inputs` are assets the account may spend, as Viem
token definitions. Routes are trusted integrations, not server input. If every quote fails,
`NoRouteError.cause` preserves one failure or aggregates several. When `FundContext.payer` is set
and is not `account`, it rejects with `FundingError` code `INVALID_CONFIGURATION` before reading
balances or quoting. `INSUFFICIENT_FUNDS` means no configured input has enough balance.

### `evmRoute(route)`

```ts
function evmRoute(route: EvmRoute): EvmRoute

type EvmRoute = {
  name: string
  executionMode?: 'bounded' | 'provider-managed' // default 'bounded'
  quote(request: EvmQuoteRequest): MaybePromise<EvmQuote | undefined>
  execute(request: EvmExecuteRequest):
    MaybePromise<{ amountIn?: bigint; reference?: string } | undefined>
}

type EvmQuote = { amountIn: bigint; expiresAt?: number; data?: unknown }

type EvmQuoteRequest = {
  account: Address
  operationId: string
  amountOut: bigint
  chainId: number
  client: EvmClient
  deadline: number
  maxSlippageBps: number
  signal: AbortSignal
  tokenIn: EvmToken
  tokenOut: EvmToken
}

type EvmExecuteRequest = EvmQuoteRequest & { quote: EvmQuote; maxAmountIn: bigint }

type EvmToken = {
  address: Address
  decimals: number
  currency?: string
  name?: string
  symbol?: string
}

type EvmClient = Client<Transport, Chain | undefined, Account | undefined>
```

`evmRoute` validates the route and returns a frozen `EvmRoute` with bound methods. Bounded routes
must enforce `maxAmountIn`; `provider-managed` routes execute with `maxSlippageBps`, report actual
`amountIn`, and cannot satisfy `maxFundingSpend`. `operationId` is a stable idempotency key for one
acquisition. `machine-fetch/interfaces/evm` exports these types and `EvmFunderOptions`.

## `machine-fetch/routes/privy`

### `privyEvmRoute(options)` / `privyCrossChainRoute(options)`

```ts
function privyEvmRoute(options: PrivyRouteOptions): EvmRoute
function privyCrossChainRoute(options: PrivyRouteOptions): CrossChainRoute<EstimatedCrossChainQuote>

type PrivyRouteOptions = {
  client: PrivyClient
  wallet: PrivyWallet // { id: string; address: Address }
  authorizationContext?: PrivyAuthorizationContext
  pollIntervalMs?: number // default 1000; privyEvmRoute only (crossChainFunder polls privyCrossChainRoute)
}
```

`privyEvmRoute` is a provider-managed same-chain `EvmRoute` whose Privy idempotency key is the
request's `operationId`. `privyCrossChainRoute` is a provider-managed `CrossChainRoute` keyed by the operation
ID. Once a Privy swap may have started, `privyEvmRoute` failures are `FundingRecoveryError` with the
wallet-action ID as `reference` when known. `maxFundingSpend` rejects both routes.

`PrivyClient` is structural and accepts `PrivyClient` from `@privy-io/node` v0.20.0 or later. Create
Mppx or Viem signing accounts with `createViemAccount` from `@privy-io/node/viem`. Also exported:
`PrivyAction`, `PrivyQuoteResponse`, and `PrivySwapParameters`.

## `machine-fetch/presets`

### `tempoOusdAccount(owner)` / `baseUsdcAccount(owner)` / `tempoOusdToken()` / `baseUsdcToken()`

```ts
function tempoOusdAccount(owner: Address): EvmTokenAccount
function baseUsdcAccount(owner: Address): EvmTokenAccount
function tempoOusdToken(): Token
function baseUsdcToken(): Token
```

`tempoOusdAccount` and `baseUsdcAccount` return `EvmTokenAccount` records for canonical Tempo
mainnet OUSD and Base USDC from Viem's token registry, with chain ID, CAIP-2 network, USD currency,
and six decimals. They checksum `owner` and reject an invalid one with `INVALID_CONFIGURATION`. For
another token, spread a preset and override `asset`. `tempoOusdToken()` and `baseUsdcToken()`
return Viem token definitions limited to that one chain, for `evmFunder` `inputs` and `outputs`.
For a bare address, read it from Viem: `ousd.addresses[tempo.id]` from `viem/tokens`.

## `machine-fetch/funders/tempo`

### `tempoDexFunder(options?)`

```ts
function tempoDexFunder(options?: TempoDexFunderOptions): Funder<TempoDexContext>

type TempoDexFunderOptions = {
  chainId?: number // default Tempo mainnet
  preferredInputs?: readonly (Address | TempoToken)[] // default pathUSD, USDC
  outputs?: readonly (Address | TempoToken)[] // default pathUSD, USDC
}

type TempoToken = { address: Address; currency: string }

type TempoDexContext = {
  autoSwap: false | { tokenIn: readonly Address[]; slippage: number }
}
```

Funds Mppx Tempo payments through Mppx's atomic stablecoin DEX swap. Its credential context is
Mppx auto-swap configuration, so it works with the Mppx adapter and not with x402.
`preferredInputs` is a priority order: Mppx (0.12 and 0.13) appends pathUSD and USDC to every
list. A bare address is a USD token. In the example, `ousd` is Tempo mainnet OUSD's address
(`ousd.addresses[4217]` from `viem/tokens`) and `eurc` an EUR-denominated TIP-20 address.

```ts
tempoDexFunder({ preferredInputs: [ousd, { address: eurc, currency: 'EUR' }] })
```

## `machine-fetch/funders/cross-chain`

### `crossChainFunder(options)`

```ts
function crossChainFunder(options: CrossChainFunderOptions): CrossChainFunder

type CrossChainFunderOptions = {
  from: EvmTokenAccount
  to: EvmTokenAccount
  routes: readonly CrossChainRoute[]
  balance(account: EvmTokenAccount): MaybePromise<bigint>
  operations: CrossChainOperationStore
  concurrency?: number // default 4
  timeoutMs?: number // default 10000
  pollIntervalMs?: number // default 1000
}

type CrossChainFunder = Funder & {
  ensureBalance(options: EnsureBalanceOptions): Promise<FundingReceipt | undefined>
  recover(
    operationId: string,
    options?: { signal?: AbortSignal; deadlineSeconds?: number },
  ): Promise<FundingReceipt>
}

type EnsureBalanceOptions = {
  minimum: bigint
  target: bigint
  operationId: string
  policy?: FundingPolicy
  signal?: AbortSignal
}

type EvmTokenAccount = {
  owner: Address
  asset: Address
  chainId: number
  currency: string
  decimals: number
  network: `eip155:${number}`
}
```

Payment funding uses the request's operation ID. When `FundContext.payer` is set and is not
`to.owner`, it rejects with `FundingError` code `INVALID_CONFIGURATION` before reading balances,
quoting, or claiming an operation. `ensureBalance` funds to `target` only below `minimum` and
returns `undefined` when no top-up is needed; use a new `operationId` for each top-up. `recover`
reconciles a saved operation without quoting or submitting and returns its receipt;
`deadlineSeconds` defaults to 30. To reconcile everything a crash may have left in flight, call
`recover(operation.id)` for each operation from the store's `list()`.

```ts
const receipt = await funding.recover(error.operationId, { deadlineSeconds: 30, signal })

for (const operation of await operations.list()) await funding.recover(operation.id)

await funding.ensureBalance({
  minimum: 5_000_000n,
  target: 20_000_000n,
  operationId: savedTopUpId,
  policy: { maxFundingSpend: limits },
})
```

### Routes and quotes

```ts
type CrossChainRoute<quote extends CrossChainQuote = CrossChainQuote> = {
  name: string
  executionMode?: 'bounded' | 'provider-managed' // default 'bounded'
  quote(request: CrossChainRequest): MaybePromise<quote>
  submit(input: { quote: quote; request: CrossChainRequest }): MaybePromise<{ reference: string }>
  status(
    operation: CrossChainOperation<quote>,
    context: { signal: AbortSignal },
  ): MaybePromise<CrossChainStatus>
}

type CrossChainRequest = {
  operationId: string // use it as the provider idempotency key
  amountOut: bigint
  deadline: number // Unix seconds
  from: EvmTokenAccount
  to: EvmTokenAccount
  maxSlippageBps: number
  signal: AbortSignal
}

type CrossChainQuoteBase = {
  amountIn: bigint
  reference: string
  expiresAt?: number
  data?: unknown
}

type BoundedCrossChainQuote = CrossChainQuoteBase & {
  amountOut: bigint
  minAmountOut: bigint
  maxAmountIn: bigint
  expiresAt: number
  fees: readonly CrossChainFee[]
}

type EstimatedCrossChainQuote = CrossChainQuoteBase & {
  amountOut: bigint
  minAmountOut: bigint
  expiresAt: number
}

type CrossChainQuote = BoundedCrossChainQuote | EstimatedCrossChainQuote

type CrossChainFee = AssetAmount & {
  kind: 'provider' | 'gas'
  includedInAmountIn: boolean
}

type CrossChainStatus = {
  status: 'pending' | 'completed' | 'refunded' | 'actionRequired'
  amountIn?: bigint
  amountOut?: bigint
}
```

An `EstimatedCrossChainQuote` is allowed only on `provider-managed` routes and only without
`maxFundingSpend`. Quotes are validated against the execution mode at runtime.

### Durable operations

```ts
type CrossChainOperation<quote extends CrossChainQuote = CrossChainQuote> = {
  id: string
  route: string
  requirementKey: string
  request: Omit<CrossChainRequest, 'signal'>
  quote: quote
  reference?: string
}

type CrossChainOperationStore = {
  get(id: string): MaybePromise<CrossChainOperation | undefined>
  list(): MaybePromise<readonly CrossChainOperation[]>
  claim(operation: CrossChainOperation): MaybePromise<boolean>
  setReference(id: string, reference: string): MaybePromise<void>
  release?(id: string): MaybePromise<void>
}
```

`claim` must durably and atomically insert only when the ID is absent. `list` returns every claimed
operation that was not released, with its reference when attached, in no particular order; stores
retain completed operations, so `list` grows until the application prunes its storage. `setReference` must reject
replacement of a different reference. Optional `release` removes a claimed operation that was never
submitted and must reject when a reference is attached. Serialize bigint amounts explicitly and
restore them on read. Store validated public quote and transaction data, never credentials or keys.
`machine-fetch/interfaces/evm` exports every type in this section.

## `machine-fetch/routes/relay-protocol`

### `relayProtocolRoute(options)`

```ts
function relayProtocolRoute(options: RelayProtocolRouteOptions): CrossChainRoute<BoundedCrossChainQuote>

type RelayProtocolRouteOptions = {
  guarantees(input: {
    quote: RelayApiQuote
    request: CrossChainRequest
  }): MaybePromise<RelayProtocolLimits>
  submit(input: {
    quote: RelayApiQuote
    limits: RelayProtocolLimits
    request: CrossChainRequest
  }): MaybePromise<{ reference: string }>
  status: CrossChainRoute<BoundedCrossChainQuote>['status']
  name?: string // default 'relay-protocol'
  url?: string // default 'https://api.relay.link'
  fetch?: typeof globalThis.fetch
  useDepositAddress?: boolean
}

type RelayProtocolLimits = Pick<BoundedCrossChainQuote, 'maxAmountIn' | 'fees' | 'expiresAt'>
```

`guarantees` validates executable bounds and returns them; `submit` signs and submits within the
saved `limits`; `status` verifies provider state. `RelayApiQuote` is the parsed Relay v2 quote:
`details` (`currencyIn`, `currencyOut`, `sender`, `recipient`) and `steps` are validated, and other
fields are untrusted provider data. Set distinct `name`s to configure several Relay endpoints.
Also exported for typing `guarantees` and `submit`: `RelayStep`, `RelayItem`, `RelayTx`, and
`RelayProtocolCurrencyAmount`, the step, item, transaction, and amount shapes inside a
`RelayApiQuote`.

## Operation stores

Choose a store explicitly when constructing `crossChainFunder`. Each implements
`CrossChainOperationStore`, including `list` and `release`, and throws `OperationStoreError` for
corrupt or invalid records and I/O or quota errors, with the original error as `cause`. Creation
also throws `OperationStoreError`: `localStorageStore()` when localStorage or Web Locks is missing,
and `fileStore()` when it cannot create the directory.

| Import | Factory | Persistence and coordination |
| --- | --- | --- |
| `machine-fetch/stores/memory` | `memoryStore()` | One instance in one process; tests and disposable demos only. |
| `machine-fetch/stores/local-storage` | `localStorageStore(options?)` | Browser localStorage across reloads; Web Locks serialize same-origin tabs. |
| `machine-fetch/stores/file` | `fileStore(directory)` | Node, local POSIX filesystem; atomic hard-link publication coordinates processes. |

```ts
type LocalStorageStoreOptions = {
  prefix?: string // default 'machine-fetch:operations'
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'> // default localStorage
  locks?: Pick<LockManager, 'request'> // default navigator.locks
}
```

```ts
// Browser (HTTPS or localhost with Web Locks support)
import { localStorageStore } from 'machine-fetch/stores/local-storage'
const operations = localStorageStore({ prefix: 'my-app:funding' })

// Node
import { fileStore } from 'machine-fetch/stores/file'
const operations = fileStore('./private/funding-operations')
```

Use the same storage, lock manager, and prefix in every cooperating context. Web Locks are required;
unsupported contexts, quota errors, blocked storage, and corrupt records fail rather than permitting
an untracked submission. Site-data clearing, private browsing, and browser eviction can erase
records: keep important operation IDs in application state, and use server-backed storage when
browser retention is insufficient. localStorage is accessible to scripts on the same origin.

`fileStore` creates directories with mode `0700` and records with `0600`; existing directory
permissions are not changed. It targets small local stores on macOS and Linux, not network
filesystems or a multi-host database. Use a trusted persistent directory and retain it across
application restarts. An interrupted process may leave an ignored `.tmp` file; it does not
authorize submission.

Persistent stores use versioned JSON and preserve bigint values, including nested quote data.
Provider `data` must otherwise be JSON serializable; functions, symbols, and cycles are rejected.
