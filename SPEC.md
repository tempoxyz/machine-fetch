# machine-fetch Specification

## Summary

`machine-fetch` is a programmable Fetch wrapper for machine-paid APIs. It composes an existing
payment client with local spend policy, payment-asset preparation, and lifecycle events.

MPP or x402 remains responsible for challenge negotiation, credential creation, and request retry.
`machine-fetch` runs after the protocol client selects a payment and immediately before it signs.

For stablecoin-funded payments, this lets a client acquire the token requested by the server from a
different configured token on the same network:

```text
OUSD balance -> exact-output acquisition -> requested token -> normal payment
```

If the requested token is already available, no acquisition occurs.

> The server chooses what it receives. The client chooses what it spends.

## Goals

- Wrap MPP, x402, and custom payment clients behind Fetch.
- Enforce local payment policy before credential creation.
- Let applications resolve currency metadata for protocol challenges.
- Make the requested payment asset available through caller-configured funders.
- Preserve existing payment-client methods, schemes, selectors, hooks, and retry behavior.
- Support direct payment without requiring a funder.
- Keep protocol and chain integrations in optional package entrypoints.

## Non-goals

- Implementing a payment protocol or credential format.
- Selecting between payment challenges inside the core package.
- Changing the token, amount, network, recipient, or resource selected by the protocol client.
- Discovering or selecting routes, bridges, relays, or solvers that the application did not
  configure.
- Selecting or signing with a relay route that the application did not explicitly configure.
- General-purpose asset routing outside payment preparation.
- Trusting routers, spenders, pools, programs, or calldata supplied by a paid server.
- Guaranteeing atomic funding and payment on networks where the payment client cannot batch them.

## Architecture

```text
paid server
    |
    | challenge
    v
MPP / x402 payment client
    |
    | selected PaymentRequirement
    v
machineFetch
    |
    +--> policy
    |
    +--> first matching Funder
    |        |
    |        +--> resolve metadata
    |        +--> check balance
    |        +--> acquire shortfall when needed
    |
    v
payment client creates credential and retries request
```

The core is protocol- and chain-neutral. Adapters normalize a selected challenge into a common
requirement. Funders optionally enrich that requirement and prepare funds. The payment client then
uses its original challenge and its own registered implementation to create the credential.

Implementation layout:

- `src/interfaces/`: shared payment, policy, funding, route, and operation contracts.
- `src/core/`: protocol- and chain-neutral orchestration, policy, and operation lifecycle.
- `src/adapters/`: Mppx and x402 integrations.
- `src/funders/`: EVM, Tempo, and cross-chain funding implementations.
- `src/routes/`: provider implementations, including Relay Protocol.

Core depends on interfaces; integrations depend on core and interfaces. Shared interfaces
use type-only imports. Public subpaths point directly to these modules;
`machine-fetch/funders/cross-chain` is the cross-chain funding API, while `machine-fetch/routes/relay-protocol`
selects the Relay Protocol provider.

Tests live beside their implementation. `test/vitest.config.ts` defines unit, integration,
fixture, and verification projects. Opt-in funded tooling lives in `scripts/verify/`, outside
the published package. Importing its mainnet module does not load wallets or execute a run;
the CLI invokes it explicitly. Persistent case IDs, result paths, and budget records are
unchanged. Run the CLI with `pnpm verify`; previous CLI paths are removed.
Historical authorization attempts without durable nonce metadata require manual reconciliation.

## Package surface

```text
machine-fetch        core orchestration and errors
machine-fetch/interfaces chain-neutral payment, policy, and funding contracts
machine-fetch/interfaces/evm EVM and cross-chain route and operation contracts
machine-fetch/adapters/mppx   Mppx adapter, direct Fetch constructor, and CLI extension
machine-fetch/adapters/x402   official x402 adapter and direct Fetch constructor
machine-fetch/funders/evm    Viem token resolution and trusted exact-output routes
machine-fetch/presets canonical funding-account and token metadata
machine-fetch/routes/privy  Privy wallet-action swap and relay routes
machine-fetch/funders/cross-chain  exact-output relay orchestration and route contracts
machine-fetch/routes/<service> explicitly selected provider routes
machine-fetch/funders/<chain> chain-specific funding implementations
```

Importing the core entrypoint does not load Mppx, x402, or Viem at runtime.

## Core interface

### `machineFetch`

```ts
type MachineFetchOptions = {
  client: PaymentClient
  funders?: readonly Funder[]
  policy?: PaymentPolicy
  onEvent?(event: MachineFetchEvent): void | Promise<void>
}

declare function machineFetch(options: MachineFetchOptions): MachineFetch

type MachineFetch = {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  readonly raw: typeof globalThis.fetch
  dispose(): void
}
```

The returned function follows the Fetch call shape. `raw` exposes the unwrapped Fetch
implementation and bypasses all payment handling. `dispose()` releases adapter state when an
adapter requires explicit cleanup.

### `PaymentRequirement`

```ts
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
```

`amount` is expressed in atomic units of `asset`. `network` and `asset` identify the actual payment
target; display symbols do not identify assets. `currency` and `decimals` are optional metadata used
for human-readable limits and same-currency funding.

Adapters may retain protocol data in `metadata`, but funders must treat it as untrusted input.

### `PaymentClient`

```ts
type PaymentClient = {
  bind(options: { beforePayment: BeforePayment }): BoundPaymentClient
}

type BeforePayment = (
  requirement: PaymentRequirement,
  context?: { signal?: AbortSignal },
) => PaymentPreparation | undefined | Promise<PaymentPreparation | undefined>

type BoundPaymentClient = {
  fetch: typeof globalThis.fetch
  raw: typeof globalThis.fetch
  dispose?(): void
}
```

A payment adapter calls `beforePayment` after selecting a challenge and immediately before creating
a credential. Rejection from the hook must abort credential creation and propagate through Fetch.

The adapter owns protocol negotiation, challenge ordering, credential creation, retry behavior, and
response handling. It must not reinterpret a resolved requirement as permission to change the
selected payment.

### `Funder`

```ts
type Funder = {
  name: string
  resolve?(
    requirement: PaymentRequirement,
  ): PaymentRequirement | undefined | Promise<PaymentRequirement | undefined>
  prepare(
    requirement: PaymentRequirement,
    context: FundContext,
  ): PaymentPreparation | undefined | Promise<PaymentPreparation | undefined>
}

type FundContext = {
  policy: ResolvedPaymentPolicy
  signal?: AbortSignal
}

type PaymentPreparation = {
  context?: unknown
  funding?: FundingReceipt
}
```

Funders are evaluated in configuration order. A funder with `resolve` matches when
it returns a requirement and declines by returning `undefined`. A funder without `resolve`
is a catch-all. Only the first matching funder prepares the payment.

`resolve` may add missing trusted metadata such as token decimals and reference currency. It must
preserve the selected payment's protocol, method, intent, network, asset, amount, recipient,
resource, and any existing currency metadata; machine-fetch rejects any change. `prepare` may
confirm an existing balance, acquire a
shortfall, or provide context understood by the payment adapter.

No funder is required. Without a match, policy still runs and the payment client proceeds
with its normal credential flow.

### `PaymentPlan`

```ts
type PaymentPlan =
  | { kind: 'direct'; requirement: PaymentRequirement; policy: ResolvedPaymentPolicy }
  | {
      kind: 'fund'
      funder: Funder
      requirement: PaymentRequirement
      policy: ResolvedPaymentPolicy
    }
```

`plan` resolves funders, selects exactly one, validates the normalized requirement,
and applies policy without moving funds. `prepare` performs the selected plan's funding
work. The options object is optional and accepts `policy?: PaymentPolicy` plus
`funders?: readonly Funder[]`. Partial policy values receive the standard defaults internally.
The explicit union prevents direct payments from carrying an executable funder.

### `FundingReceipt`

```ts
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
```

`route` identifies the optional concrete executor selected by the funder. Machine-fetch adds the
selected `Funder.name` to `funding.complete` events.

A receipt describes preparation, not final payment settlement. `available` means the requested
asset was already present. `acquired` means the funder obtained the reported output amount.
Provider-managed routes include `estimatedAmountIn` when `amountIn` is terminal actual spend.

## Request lifecycle

For each selected payment, `machineFetch` performs these steps:

1. Emit `payment.challenge` with the adapter-normalized requirement.
2. Create a `PaymentPlan`: evaluate funders in order, accept the first match, validate that
   resolution only enriched metadata, and freeze the resolved requirement.
3. Validate the planned requirement and enforce `maxPayment`.
4. Execute the plan by calling the selected funder's `prepare`, if any.
5. Emit `funding.complete` when preparation returns a funding receipt.
6. Emit `payment.ready`.
7. Return preparation data to the adapter so its payment client may create the credential.

If resolution, policy, or preparation fails, `machine-fetch` emits `payment.failed` and rejects the
payment hook. It does not create a fallback credential or silently skip policy.

Observer failures are ignored. An `onEvent` callback cannot change payment control flow.

## Policy

```ts
type PaymentPolicy = {
  maxPayment?: bigint | { amount: string; currency: string }
  maxFundingSpend?: readonly { network: string; asset: string; amount: bigint }[]
  sameCurrencyOnly?: boolean
  maxSlippageBps?: number
  deadlineSeconds?: number
}
```

Defaults:

```ts
{
  sameCurrencyOnly: true,
  maxSlippageBps: 100,
  deadlineSeconds: 30,
}
```

Policy is resolved once when the wrapper is created.

- A `bigint` `maxPayment` is compared directly with the selected payment's atomic amount.
- A currency-denominated `maxPayment` requires matching `currency` metadata and known `decimals`.
- Currency comparison is case-insensitive.
- A display-value limit fails closed when it cannot be evaluated.
- `sameCurrencyOnly`, `maxSlippageBps`, and `deadlineSeconds` are passed to funders.
- The included EVM funder enforces all three funding controls.
- A custom funder is responsible for applying the resolved funding controls it receives.

Payment amounts cannot be negative. Slippage must be an integer from zero through 10,000 basis
points. Funding deadlines must be positive whole seconds.

## Protocol integrations

### Mppx

`mppxFetch(options)` creates a paid Fetch function from Mppx methods plus machine-fetch funders,
policy, and events.

```ts
const fetchPaid = mppxFetch({
  methods: [tempo({ account })],
  policy: { maxPayment: 250_000n },
})
```

`fromMppx(client, options?)` adapts an existing Mppx client. It reuses that client's methods,
transport, and raw Fetch implementation. Create-time Mppx settings that are not exposed by the
client must be supplied again through `options` when they are required.

Mppx selects native MPP or x402 challenges, creates their credentials, and retries requests.
`machine-fetch` observes the selected challenge through Mppx's rejecting challenge hook, allowing
policy or funding failures to stop credential creation.

`extension(options?)` exposes the same policy and funder pipeline as a method-agnostic Mppx CLI
extension. Mppx selects and displays the challenge, obtains optional user confirmation, then calls
the extension immediately before credential creation. Extensions run only when explicitly listed
in `mppx.config.ts`; `machine-fetch` does not install a separate CLI. Rejection aborts signing.
When both Mppx and a funder provide object credential contexts, they are shallow-merged
with funder fields taking precedence. `compose(current, prepared)` defines the
combination for non-object contexts or custom merge semantics.

Native MPP request bodies are method-defined. The adapter normalizes their common amount, asset,
network, recipient, currency, and decimal fields. Mppx x402 challenges are parsed through Mppx's
public x402 schema before normalization.

### Official x402 client

`x402Fetch(client, options?)` creates a paid Fetch function from an existing official x402 client.
Its optional `fetch` transport is used for initial requests and paid retries and exposed as `raw`.
`fromX402(client, options?)` exposes that client as a `PaymentClient` for the core constructor.

```ts
const x402 = new x402Client().register('eip155:8453', new ExactEvmScheme(account))
const fetchPaid = x402Fetch(x402, { policy: { maxPayment: 100_000n } })
```

Existing scheme registrations, extensions, selection policy, spend controls, and hooks remain
active. The adapter runs preparation through the client's pre-credential hook and uses the official
Fetch wrapper for challenge and retry behavior.

One active machine-fetch binding is allowed per x402 client. Call `dispose()` before rebinding the
same client. x402 funders cannot provide credential context because credential construction remains
fully owned by the registered x402 scheme.

## Stablecoin funding

### Tempo atomic auto-swap

`tempoDex({ chainId? })` is the named adapter for Mppx's canonical Tempo stablecoin DEX. Mppx checks
the requested TIP-20 balance and may batch an exact-output stablecoin swap with payment in one
transaction.

```ts
const fetchPaid = mppxFetch({
  methods: [tempo({ account })],
  funders: [tempoDex({ inputs: [ousd] })],
  policy: { maxPayment: { amount: '0.25', currency: 'USD' }, maxSlippageBps: 50 },
})
```

The optional positive safe-integer `chainId` selects a Tempo network; mainnet remains the default.
Testnet and local integrations should explicitly configure their input and output tokens.
The funder supplies Mppx credential context immediately before signing. `maxSlippageBps` is
converted to Mppx's percent unit, so machine-fetch policy is authoritative even when the method has
its own auto-swap configuration. The default input and output allowlist is canonical pathUSD and
Tempo USDC. Supplying `inputs` replaces the default funding inputs, for example with OUSD.

### Viem-backed EVM funding

`evmFund(options)` creates a `Funder` for EVM requirements whose network is expressed as
`eip155:<chainId>`.

```ts
const source = evmFund({
  outputs: [requestedToken],
  inputs: [ousd],
  routes: [trustedRoute],
  client,
})
```

- `outputs` are Viem token definitions for assets a server may request.
- `inputs` are Viem token definitions the account may spend.
- `routes` are exact-output integrations trusted and configured by the caller.
- `client` resolves the Viem client for a chain.
- `account` optionally overrides the account address exposed by the client.
- `balance` optionally overrides ERC-20 `balanceOf` reads.

Token definitions resolve the challenged address into chain-specific decimals and optional
reference currency. Symbols are descriptive only.

The funder performs this algorithm:

1. Resolve the requested token for the challenged EVM chain.
2. Read the payer's requested-token balance.
3. Return an `available` receipt when the balance covers the payment.
4. Compute only the requested-token shortfall.
5. Filter configured input tokens by chain, different token address, and reference currency when
   `sameCurrencyOnly` is enabled.
6. Read source balances concurrently, then try every funded-input/configured-route pair with at
   most `concurrency` calls active (default four).
   Each quote has an independent timeout (default ten seconds), bounded by
   the funding deadline, so a hung route cannot occupy a worker indefinitely.
7. Reject non-positive or expired quotes and quotes whose slippage-adjusted maximum exceeds the
   available input balance. A failed or declined quote invalidates only that candidate.
8. Choose the lowest decimal-normalized input amount among comparable same-currency candidates.
9. Execute the selected route with bounded input and deadline.
10. Verify that the post-route requested-token balance covers the payment.

Acquisitions are serialized per chain and payer address to reduce concurrent balance races. Funding
and payment remain separate operations unless the upstream payment client provides atomic batching.

### Cross-network relay funding

`crossChainFund()` prepares an exact payment across networks through explicitly configured
`CrossChainRoute` values. For example, it can acquire Base USDC from OUSD held on Tempo:

```text
Base USDC x402 challenge
    -> check payer's Base USDC balance
    -> relay exact OUSD shortfall from Tempo to Base
    -> verify payer's Base USDC balance
    -> create x402 credential
```

`tempoOusd({ account, asset })` and `baseUsdc(account)` construct the `from` and `to` accounts.
OUSD's deployed Tempo address remains explicit; Base USDC is taken from Viem's canonical
token registry. Relay routes receive exact output, slippage, deadline, `from`, `to`,
abort signal, and stable operation ID in `CrossChainRequest`.

All routes are quoted independently with at most `concurrency` active calls (default four)
and a per-route timeout (default ten seconds). A route rejection, timeout, or malformed quote
affects only that route. Quotes are revalidated after collection and immediately before
execution. The cheapest live quote is executed once; execution never falls through to another
route because submission can be ambiguous. The destination balance is then independently
verified.

`relayProtocol({ guarantees, submit, status })` is the Relay Protocol implementation. It requests
`EXACT_OUTPUT` quotes from Relay v2 and validates accounts, assets, chains, and amounts. Application
callbacks validate executable spending bounds, sign and submit wallet actions, and verify status.

The Relay Protocol adapter accepts `useDepositAddress: true` to request a strict,
single-use deposit address while retaining exact-output semantics and the configured
refund account. Unsupported origin chains reject the quote; the adapter never silently
downgrades to an open-ended address or changes the trade type. Executors validate the
deposit transfer and await completion exactly as for contract deposits. Quote requests
include protocol data so contract-deposit executors can recompute and validate order IDs.

### Resumable relay funding

Every `CrossChainRoute` uses `quote`, `submit`, and `status`. All cross-chain funders require an
application-owned durable `CrossChainOperationStore` and stable `id` callback. Each payment attempt
needs its own persisted ID; identical requirement keys across separate purchases must not share
one. Reuse an ID only for recovery of the original attempt.

`BoundedCrossChainQuote` requires `amountOut`, `minAmountOut`, `maxAmountIn`, `expiresAt`, and
complete itemized `fees`. Minimum delivery must cover the requested shortfall; overdelivery is
allowed. Maximum input cannot exceed the quoted input plus policy slippage. Each fee identifies
its network, asset, maximum atomic amount, kind (`provider` or `gas`), and whether it is already
included in `maxAmountIn`. The route must validate these guarantees against executable actions.

An explicitly `provider-managed` resumable route instead returns `amountOut`, `minAmountOut`, and
`expiresAt` with an estimated `amountIn`. It remains exact-output and durable but is eligible only
without `maxFundingSpend`. Terminal status may report actual input and output amounts.

`maxFundingSpend` caps the maximum debit in each asset for one funding operation. The input
maximum and all additional fees are summed per network/asset; included fees are not added twice.
Every debited asset needs a ceiling. No exchange rate or gas price is inferred. Quotes missing
accounting are ineligible when a cap is configured. The core rejects capped funding through a
funder that does not declare `supportsFundingSpend: true`; custom funders making that declaration
must enforce the limits. The existing EVM and Tempo DEX funders reject this policy because their
contracts cannot currently bound all gas fees. Payment-only `maxPayment` remains independent.

Before submitting, the orchestrator atomically claims and persists the operation ID, route,
funding intent, request, and validated quote. Only the successful claimant may submit. It saves
the returned provider reference even if cancellation arrived during submission. On retry, an
existing operation is reconciled before checking balance or requesting quotes; reuse for a
different intent or account is rejected. A lost claim never authorizes another submission.

`status` returns `pending`, `completed`, `refunded`, or `actionRequired`. Only `completed` followed
by an independent destination balance check allows payment. Pending operations are polled until
the local deadline or cancellation. All ambiguous outcomes preserve `CrossChainRecoveryError`.
Recovery must work using the operation ID and saved quote even when no submission reference was
saved. Providers unable to recover that identity require operator reconciliation, never blind
resubmission. This is not an exactly-once guarantee from an arbitrary external provider.

`crossChainFund(...).ensureBalance({ minimum, target, operationId, policy?, signal? })` explicitly
replenishes the configured `to` account. With no existing operation and a balance at least
`minimum`, it does nothing. Otherwise it obtains the shortfall to `target`, using the same
funding machinery and an independent policy. Callers schedule it; the library starts no background
worker. Reuse its ID for recovery only; each new replenishment needs a new ID. Limits apply per
operation, not as a cumulative wallet budget. Separate operations do not reserve wallet balances.

`relayProtocol` provides Relay v2 quoting with required application callbacks for
`guarantees`, `submit`, and `status`. The guarantees callback bounds wallet-side gas, approvals,
input spend, and executable expiry; the library does not invent those values from a quote estimate.
Signing and provider status verification remain application responsibilities.

`crossChainFund(...).recover(operationId, { signal?, deadlineSeconds? })` reconciles a saved
operation without a payment challenge. It validates the configured endpoints, polls the saved
route, and independently verifies destination balance. It never quotes, claims, submits, or creates
a payment credential. The default recovery deadline is 30 seconds and includes storage lookup. Cancellation is checked
before lookup and after it completes; a late storage response cannot restart provider polling.
Unknown IDs fail explicitly. Failed or invalid destination balance reads after submission or during
recovery preserve the operation ID and original cause in `CrossChainRecoveryError`.

### Cancellation

`BeforePayment` accepts an optional request context containing `signal`, passed into `runPlan`
and `FundContext`. Mppx uses request-local challenge hooks. The x402 adapter serializes credential
creation for its shared client to associate hooks with the correct request; HTTP requests remain
concurrent. Avoid independently invoking credential creation on that client while it is bound.
CLI extensions forward a signal when supplied by their host.

The pipeline checks cancellation before funding and before returning for signing. Relay funding
stops waiting and aborts active quote/status work; queued work checks cancellation before submission.
EVM quote signals are linked to request cancellation and EVM execution receives an optional signal.
Custom funders/executors must honor the signal before each external submission. Aborting cannot
reverse a submitted transaction; durable operations remain available for reconciliation.

### EVM route shape

```ts
type EvmRoute = {
  name: string
  executionMode?: 'bounded' | 'provider-managed'
  quote(
    parameters: EvmQuoteRequest,
  ): EvmQuote | undefined | Promise<EvmQuote | undefined>
  execute(
    parameters: EvmExec,
  ): { reference?: string } | undefined | Promise<{ reference?: string } | undefined>
}

type EvmQuote = {
  amountIn: bigint
  expiresAt?: number
  data?: unknown
}
```

`evmRoute(route)` creates a frozen route snapshot while preserving its concrete TypeScript type.
The route implementation owns router allowlisting, allowance strategy, quote validation,
simulation, transaction construction, submission, and confirmation.

The execution parameters include the quoted exact output, the slippage-adjusted `maxAmountIn`,
`maxSlippageBps`, and a deadline bounded by both local policy and quote expiry. Routes default to
bounded execution and must enforce `maxAmountIn`. An explicitly `provider-managed` route may
instead execute a fresh exact-output request using `maxSlippageBps`; its quote is an estimate, it
reports actual spend after confirmation, and it is ineligible when `maxFundingSpend` requires a
hard budget.

### Privy wallet actions

`privySwap({ client, wallet, id })` implements provider-managed same-chain EVM funding. It requests
and executes exact output with policy slippage, validates chain and token identity, waits for
terminal wallet-action success, reports estimated and actual input, and relies on independent
post-balance verification. `id` returns a stable identifier per intended acquisition and becomes
Privy's idempotency key; retries reuse it, while later acquisitions require a new identifier.

`privyRoute({ client, wallet })` implements a provider-managed resumable relay route. It uses the
stable operation ID as Privy's idempotency key, persists the returned wallet-action ID, reconciles
terminal status, reports actual input/output, and relies on destination-balance verification. If
submission succeeds but its action ID is lost, automatic resubmission is forbidden and operator
reconciliation is required. Cross-chain quotes and actions must explicitly report the requested
destination network.

## Events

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

Events are observability signals, not an authorization interface. Applications must not place
credentials, signatures, authorization headers, or private keys in event data.

## Errors

```text
MachineFetchError
├── PaymentPolicyError
└── FundingError
    ├── NoRouteError
    ├── InsufficientFundsError
    └── CrossChainRecoveryError
```

- `PaymentPolicyError`: invalid policy or a selected payment rejected by policy.
- `FundingError`: payment-asset preparation failed.
- `NoRouteError`: no configured trusted route can acquire the required asset; preserves one quote
  failure as `cause`, or multiple failures in an `AggregateError`.
- `InsufficientFundsError`: no configured source asset has spendable balance.
- `CrossChainRecoveryError`: relay work may have moved funds and must be reconciled before retry;
  exposes the stable operation ID and preserves the underlying cause for diagnostics.

Protocol-client and route errors may propagate unchanged when they are already `Error` values.
Both Mppx and official x402 preserve preparation Error identity, including typed reconciliation
errors and their operation IDs. The x402 pre-credential hook throws outside upstream credential
recovery, preventing recovery hooks from bypassing preparation failures. Capture of the original
error is request-local and preserves the existing serialization of credential creation and signals.
Non-Error preparation failures are replaced with a bounded generic error.

## Invariants

- Policy runs after challenge selection and before credential creation.
- The protocol client retains ownership of challenge selection, signing, and request retry.
- Funding never changes the challenged network or requested output asset.
- Included EVM funding keeps input, output, route, client, and account on one chain.
- Relay funding preserves the configured challenged destination and confirms its balance before
  credential creation.
- Exact output is fixed by the payment; input is bounded by quote and slippage policy.
- Provider-managed routes are an explicit exception: input is estimated, provider slippage is
  requested, actual spend is reported afterward, and hard funding budgets reject the route.
- Only application-configured funders and routes may execute.
- Paid-server metadata cannot introduce executable contracts, programs, spenders, or calldata.
- Plain payment data is copied and frozen at trust boundaries. Opaque clients and wallet contexts
  retain their runtime identity.
- A route is successful only when a post-execution balance check covers the payment.
- Direct payment remains available when no funder is configured or funding is unnecessary.
- Observer failures cannot permit or deny a payment.

## Failure semantics

- Policy failure occurs before funder preparation or credential creation.
- Failure before route execution leaves balances unchanged except for work performed by custom
  funder implementations.
- Failure after a non-atomic EVM acquisition may leave the requested token in the payer's wallet.
  A retry rechecks that balance before quoting another acquisition.
- Quotes are revalidated after concurrent collection and immediately before execution; an expired
  quote is not executed.
- Route and relay quote failures are isolated; execution failures are not retried through another
  route.
- A completed route that fails the post-balance check is a funding failure.
- Payment failure after funding does not reverse the funding operation.
- `deadlineSeconds` bounds route execution data and quote timeouts. It is not a general HTTP or RPC
  execution timeout.

## Security model

Payment challenges, protocol metadata, RPC responses, quotes, and HTTP responses are untrusted.
Applications configure the payment clients, accounts, tokens, funders, and routes
they trust. Importing a named adapter does not make server-supplied execution data trusted.

- Set `maxPayment` for production use.
- Keep same-currency funding enabled unless explicit price-risk handling exists.
- Use narrowly scoped wallet accounts and token allowances.
- Validate route contracts and chain IDs inside every route implementation.
- Simulate transactions where the route and network support it.
- Never sign server-provided or quote-provided opaque transactions without independent validation.
- Never log keys, credentials, signatures, authorization headers, or unbounded upstream errors.

## Conformance

An implementation conforms to this specification when:

- Free responses pass through without invoking a payment hook.
- A selected payment is normalized before policy and preparation.
- Policy rejection prevents credential creation.
- Funders are selected in configuration order and only the first match prepares funds.
- Directly funded payments do not execute an acquisition route.
- Currency-denominated limits fail closed without matching currency and decimal metadata.
- Mppx and x402 adapters preserve their upstream clients' payment responsibilities.
- The x402 adapter prevents simultaneous bindings to one client and releases its binding on
  `dispose()`.
- EVM acquisition uses exact output, bounded input, a bounded deadline, and post-balance
  verification.
- EVM and relay quote failures cannot suppress valid independent candidates.
- Route, relay, and observer failures cannot bypass policy.

## Runnable swap examples

The four featured examples default to disposable local networks, not mainnet or public testnet.
Docker Compose runs Anvil Tempo (31337) and EVM (31338) containers without forks. Shared fixtures
in `test/e2e` seed a pathUSD/USDC Tempo order book and a USDT/USDC Uniswap V3 pool. USDC and USDT
are local test tokens; the EVM payment token verifies EIP-3009 authorizations. Payers and recipients
are generated in memory. Example clients contain only payment configuration and the paid request.

`pnpm test:e2e` runs all four scenarios with real HTTP, signing, transactions, receipts, and
balance assertions. The atomic scenario checks source spending and recipient delivery within
the same transaction. The policy example verifies unchanged balances after rejection. EVM and
cross-chain examples check settlement and funding transfers. CI runs the same Docker suite.

The cross-chain example uses a local inventory relay with a fixed 1:1 exchange rate and real
source/destination transfers. It emulates the relay boundary, not a production provider, bridge,
or solver. Nodes and state are discarded after each run, including failures.

## Built-in operation stores

Operation persistence is explicitly selected; `crossChainFund` never defaults to volatile state.
`stores/memory` exports `memoryStore()` for tests and demos, isolated per factory call.
`stores/local-storage` exports `localStorageStore({ prefix?, storage?, locks? })`, using browser
localStorage plus required origin-scoped exclusive Web Locks for claims and reference attachment.
`stores/file` exports `fileStore(directory)` for small Node applications on local POSIX filesystems.
It publishes flushed immutable operation and reference files with atomic hard links; filenames
hash IDs, directories default to `0700`, and records to `0600`. Existing directory modes are retained.
It syncs the directory before returning publication success. Concurrent claim losers never submit;
a reference cannot overwrite a different winner. Orphaned temporary files are ignored.

All stores implement `get`, `claim`, and `setReference`. Returned snapshots cannot mutate stored
state. Same-reference retries are idempotent; missing operations and conflicting references fail.
Persistent stores use versioned JSON with collision-safe bigint encoding and require otherwise
JSON-serializable quote data. Invalid records and I/O/quota errors are never interpreted as missing
operations. There is no automatic deletion, migration, retry submission, or memory fallback.

Browser retention depends on browser storage policy and user clearing; the memory implementation
has no restart durability. File storage is not a distributed database or network-filesystem lock.
Applications retain their unique payment-attempt IDs separately and choose storage appropriate to
their recovery requirements. All metadata is plaintext and must exclude secrets and credentials.
