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
- Give every paid request an identity that funding work can be recovered under after a crash.
- Preserve existing payment-client methods, schemes, selectors, hooks, and retry behavior.
- Support direct payment without requiring a funder.
- Keep protocol and chain integrations in optional package entrypoints.

## Non-goals

- Implementing a payment protocol or credential format.
- Selecting between payment challenges inside the core package.
- Changing the token, amount, network, recipient, or resource selected by the protocol client.
- Discovering or selecting routes, bridges, relays, or solvers that the application did not
  configure.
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
    | selected Payment.Requirement + Payment.Context
    v
MachineFetch.create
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
- `src/core/`: protocol- and chain-neutral orchestration, policy, validation, and errors.
- `src/adapters/`: mppx and x402 integrations.
- `src/funders/`: EVM, Tempo, and cross-chain funding implementations, and Viem token helpers.
- `src/routes/`: provider implementations, including Relay Protocol and Privy.
- `src/stores/`: operation stores.
- `src/modules/`: the public namespace modules, which re-export the implementations under public
  names and attach `Options` and `ErrorType` types to their functions.
- `src/entries/`: one file per package subpath, exporting that subpath's modules.

Core depends on interfaces; integrations depend on core and interfaces. Shared interfaces use
type-only imports. Implementation files are not public; only `src/index.ts` and `src/entries/`
are package entry points.

## Package surface

```text
machine-fetch                      MachineFetch, Payment, Policy, Funder, Budget, Errors
machine-fetch/mppx                 MppxFetch: existing mppx clients, the CLI extension, challenges
machine-fetch/x402                 X402Fetch: official x402 client adapter
machine-fetch/evm                  Evm, EvmFunder, EvmRoute: Viem tokens, limits, and accounts, and
                                   same-chain exact-output swaps
machine-fetch/cross-chain          CrossChainFunder, CrossChain: exact-output relay orchestration;
                                   RelayProtocolRoute, StargateRoute, PrivyRoute: provider routes
machine-fetch/stores               OperationStore, MemoryStore, LocalStorageStore, FileStore:
                                   durable operations and the stores' record format
```

`viem` is a required peer dependency. The root entry `machine-fetch` and every entry except
`machine-fetch/mppx` must load without the `mppx` package installed, at runtime and in their
declarations; `mppx` is an optional peer needed only by `machine-fetch/mppx`, and the optional
`@x402/core` and `@x402/fetch` peers only by `machine-fetch/x402`. Every module of an entry is
tree-shakable: a bundle that imports one module, such as `CrossChainFunder`, includes no other
module's implementation, such as the Relay or Stargate routes.

No entry may run timers, random values, I/O, or `new AbortController()` at module scope, so every
entry loads in workerd. Outside Node.js (no `node` export condition), `machine-fetch/stores` resolves
to a build whose `FileStore` is a stand-in: `FileStore.create` throws
`Errors.InvalidConfigurationError` ("FileStore needs Node.js filesystem access").

### Naming

Every export belongs to a PascalCase module, in the style of ox and mppx, named for what it
returns or groups: `MachineFetch`, `X402Fetch`, `EvmFunder`, `RelayProtocolRoute`,
`FileStore`. A module's type of the same name is its main type (`Funder.Funder`,
`MachineFetch.MachineFetch`). Functions are `create` when they build something new and `from` when
they adapt or validate an input (`EvmRoute.from`); a provider with several route
kinds names each (`PrivyRoute.evm`, `PrivyRoute.crossChain`), and `client` adapts an existing
protocol client into a `Payment.Client`. Types specific to one function attach to it as a
namespace: `create.Options` and `create.ErrorType`. Error classes live in the module whose
operation raises them, and their `name` is namespaced (`Policy.LimitExceededError`). Optional fields
accept an explicit `undefined`, and defaults are documented with `@default`. `operationId` is the
only name for the identity of a paid request and its funding work. String literal members of public
unions are camelCase (`'providerManaged'`); a function's options are one object (`create.Options`,
never `Parameters`), such as `FileStore.create({ directory })`; durations are milliseconds named
with an `Ms` suffix (`deadlineMs`, `timeoutMs`), and points in time are Unix milliseconds named
with an `At` suffix (`deadlineAt`, `expiresAt`, `completedAt`), converted at the boundary where a
chain or provider uses seconds.

## Core interface

Type signatures live in [docs/API.md](./docs/API.md). This section states the behavior every
implementation must preserve.

### `MachineFetch.create`

`MachineFetch.create(options)`, from the root entry, is the only constructor of a paid Fetch
function. `options.client` is any `Payment.Client`: an mppx client adapted by `MppxFetch.client`
(see [mppx](#mppx)), an official x402 client adapted by `X402Fetch.client` (see [Official x402 client](#official-x402-client)), or a
custom one. Protocol entries only adapt clients; every paid Fetch function runs the same pipeline.
Options without a `client` that has a `bind` function, including a client passed in place of the
options, throw `Errors.InvalidConfigurationError`. The root entry never loads mppx.

The returned function follows the Fetch call shape; each call is one payment operation. Its init
accepts every `RequestInit` field plus `operationId`, the caller-chosen operation ID, the way mppx
adds `context`. An init without `operationId` reaches the payment client unchanged. Otherwise the
client receives a plain copy without it, made by reading every standard `RequestInit` member by
property access, as Fetch does, plus the init's other own fields; a `Request` or class-instance
init keeps its method, headers, body, and signal. `raw` exposes
the unwrapped Fetch implementation and bypasses all payment handling and policy.

Policy fields (`maxPayment`, `maxFundingSpend`, `sameCurrencyOnly`, `maxSlippageBps`,
`deadlineMs`) sit directly in the options, beside `funders`, `tokens`, `payer`, and `authorize`. Policy is resolved and
validated once, when the wrapper is created and before the payment client is bound. Invalid policy
throws. Options that still carry the removed nested `policy` key, even `policy: undefined`, are
rejected with `Errors.InvalidConfigurationError` rather than ignored, so a caller migrating from the
old shape never loses its limits silently.

Options in the wrong constructor are rejected the same way, even with an `undefined` value, naming
the constructor that takes them. `MppxFetch.client` and `X402Fetch.client` throw for any
`MachineFetch.create` option: a policy field, `funders`, `tokens`, `payer`, `allowRepay`,
`authorize`, or an `on<Event>` observer. `MachineFetch.create` throws for an adapter option:
`autoSwap`, `identity` (`attestation` before mppx 0.16), `acceptPaymentPolicy`, `maxPaymentRetries`, `orderChallenges`, and
`paymentPreferences` (`MppxFetch.client`), and `fetch` (`X402Fetch.client`).

`dispose()` marks the wrapper disposed, then releases adapter state. Every later call rejects with
`MachineFetch.DisposedError` before validating its init or reaching the payment client. `raw` is unaffected. Dispose only after pending requests finish.

### Payment operations

Each Fetch call creates one frozen `Payment.Context` and passes it to the payment client. The same
object reaches every `beforePayment` call made for the request; funders receive its fields plus the
resolved policy as `Funder.Context`, and every lifecycle event carries its `operationId`.

- `operationId` is `init.operationId` unchanged when one is given, otherwise a random UUID per call.
  A given ID must be a string containing a non-whitespace character; otherwise the call rejects with
  `Errors.InvalidConfigurationError` before reaching the payment client.
- `signal` is `init.signal` when one is given. An explicit `init.signal: null` opts out and yields a
  signal that never aborts, even when a `Request` input carries its own. Otherwise it is the
  `Request` input's signal, or a signal that never aborts.
- `payer` is optional: the account that will sign the payment credential. `MachineFetch.create`
  takes it as the `payer` option and puts it in every request's context;
  `Payment.fund` and `MppxFetch.extension` also accept it per call. Each rejects an empty, blank, or
  non-string value with `Errors.InvalidConfigurationError`, `MachineFetch.create` and `MppxFetch.extension` when they are
  created. `MppxFetch.extension` rejects a per-call payer that is not its configured payer.

Funders that deliver funds to an account must not deliver them to an account that will not pay.
When `payer` is set and is not that account (EVM addresses compare case-insensitively),
`CrossChainFunder.create` and `EvmFunder.create` reject the payment with `Errors.InvalidConfigurationError`
before reading balances, quoting, or claiming an operation.

Funders that perform durable or idempotent work key it on the operation ID: `CrossChainFunder.create` uses it
as the operation ID, and Privy routes use it as the provider idempotency key. To recover funding
interrupted by a crash, persist an ID before the call and retry the same request with
`{ operationId: id }`; the funder then reconciles the earlier work instead of funding again. One
operation funds one payment: never reuse an operation ID for a different payment.

Unless `allowRepay` is `true`, each paid Fetch function and `MppxFetch.extension` prepares at most
one payment per operation ID: a later preparation under an ID whose payment already passed
preparation, such as a protocol client's paid retry or a repeated call, rejects with
`Policy.LimitExceededError` before signing. A failed preparation does not count, nor one whose
credential creation then fails or is cancelled, which the client reports with `paymentFailed` (the
mppx and x402 adapters do), so the request may be retried under the same ID; a produced credential
counts. Tracking is in memory, per wrapper,
and keeps the latest 10,000 IDs whose payment passed preparation; only a preparation that succeeds
forgets the oldest, never one that fails. A non-boolean `allowRepay` throws
`Errors.InvalidConfigurationError`. `operationId` is never sent to the paid server, so funding never
repeats under one ID, but whether a retried request is charged again depends on the server.

### `Payment.Requirement`

`amount` is expressed in atomic units of `asset`. `network` and `asset` identify the actual payment
target; display symbols do not identify assets. `currency` and `decimals` are optional metadata used
for human-readable limits and same-currency funding.

Adapters may retain protocol data in `metadata`, but funders must treat it as untrusted input.

An adapter sets `unboundedFunding` when its payment client may itself spend assets other than
`asset` to pay, in amounts it cannot bound before signing. Planning then rejects the payment with
`Policy.LimitExceededError` under any `maxFundingSpend`, before any funder resolves it. Funders must
preserve the flag; resolution that sets or clears it is rejected with
`Errors.InvalidConfigurationError`.

Wherever machine-fetch compares asset or account identifiers (funder resolution, `maxPayment` and
`maxFundingSpend` entries, and cross-chain operation terms), EVM addresses on canonical EVM
networks compare case-insensitively and every other identifier compares exactly. An EVM address is
`0x`, with a lowercase `x`, followed by 40 hex digits. A canonical EVM network is
`eip155:<chainId>` with a positive decimal chain ID and no leading zeros.

### `Payment.Client`

`bind` receives `beforePayment` and `paymentFailed` and returns a bound client. Its `fetch(input, init, context)` must
pass that exact `context` to every `beforePayment` call it makes for the request, after selecting a
challenge and immediately before creating a credential. Adapters must not derive their own signal or
operation ID. Rejection from the hook must abort credential creation and propagate through Fetch.
When creating a credential fails or is cancelled after `beforePayment` resolved, the adapter calls
`paymentFailed(error, context)` once for that payment and propagates the error; that payment's
authorization is released and its operation ID may pay again, unless a later payment under the ID
has since passed preparation. A failure that may follow a sent payment is not released: the mppx
adapter counts a Tempo challenge that allows push mode (its `methodDetails.supportedModes` is absent
or includes `push`) as paid when credential creation fails, since mppx broadcasts that payment
before the credential exists, and reports the failure when the request settles.
After `dispose()`, the bound `fetch` must reject without creating credentials.

The adapter owns protocol negotiation, challenge ordering, credential creation, retry behavior, and
response handling. It must not reinterpret a resolved requirement as permission to change the
selected payment.

### Credential context

A funder may return credential context for the payment client, such as mppx auto-swap settings.
The context type is part of the contract: a payment client declares the context it accepts, and
every configured funder must return a compatible type. A client that accepts none, the default,
cannot be combined with a funder that returns context; TypeScript rejects that configuration.
Funders that never return context fit every client. Adapters still reject context they cannot use
at run time.

The mppx adapter accepts any context. The x402 adapter accepts none.

### `Funder.Funder`

Funders are evaluated in configuration order. A funder with `resolve` matches when it returns a
requirement and declines by returning `undefined`. A funder without `resolve` is a catch-all. Only
the first matching funder prepares the payment. Funders are captured when the wrapper or plan is
created: `name`, `enforcesFundingSpend` (true only when exactly `true`), and bound `resolve` and
`prepare` methods.

`resolve` may fill in missing metadata such as token decimals and reference currency. A bare
requirement vouches for nothing. To vouch for metadata, `resolve` returns a `Funder.Resolution`: the
requirement plus `trusted`, the fields (`currency`, `decimals`) whose values come from integrator
configuration, never from the server. A currency `maxPayment` uses only vouched fields, and a
malformed resolution throws `Errors.InvalidConfigurationError`. The built-in Tempo funder vouches for
both from its configured tokens, `EvmFunder.create` for `decimals` and, when the configured token
has one, `currency`, and `CrossChainFunder.create` for the destination's configured `currency` and
`decimals`. Resolution must preserve the selected payment's protocol, method, intent, network,
asset, amount, recipient, resource, and `unboundedFunding`, and keep any currency and decimals the
payment names; a change or removal throws `Errors.InvalidConfigurationError`. A server-sent
currency or decimals that disagrees with the funder's value rejects the payment with
`Policy.InvalidPaymentError`, so a challenge that misstates a known token's metadata fails closed.
`prepare` may confirm an existing balance, acquire a shortfall, or provide credential context.

No funder is required. Without a match, policy still runs and the payment client proceeds with its
normal credential flow. When the matching funder vouches for less than both fields, or none
matches, [configured tokens](#trusted-token-metadata) may vouch for them.

A `Payment.Client` may supply its own `funders` for payments it knows how to fund. They are tried
after the configured funders, under the same rules. The mppx client supplies
[Tempo auto-swap](#tempo-atomic-auto-swap) this way.

### `Payment.Plan`

`Payment.plan` resolves funders, selects at most one, validates the normalized requirement, and
applies policy without moving funds. Its options take `funders`, `tokens`, and the same flat policy
fields as `MachineFetch.create`; omitted policy fields receive the standard defaults.
`Payment.fund(plan, context?)` performs the selected plan's funding work under `context.operationId`
(default: a random UUID) and `context.signal` (default: never aborts). A supplied operation ID follows
the same rule as a request's `operationId`. A plan without `funder` proceeds directly.

Plans are frozen and opaque. `Payment.fund` accepts only objects returned by `Payment.plan`; copies,
spreads, objects inheriting from a plan, and hand-built plans are rejected with
`Errors.InvalidConfigurationError` before any funder runs, so a plan cannot be
edited to bypass the policy it was validated against. `Payment.fund` also rejects a plan whose policy
sets `maxFundingSpend` unless its funder declares `enforcesFundingSpend: true`.

### `Funder.Receipt`

A receipt describes preparation, not final payment settlement. It has one of two forms:

- `available`: the payment `asset` was already held on `network`; `amount` is the payment amount.
- `acquired`: `route` obtained the payment asset. `input` is the funding asset spent, on the network
  where it was actually spent (the source network for cross-chain funding), with `quotedAmount` from
  the quote that selected the route and `amount` only when the route or provider reported actual
  spend. `output` is the payment asset on the payment network; its `amount` is the acquired
  shortfall. `reference` is an optional transaction or completion reference.

machine-fetch adds the selected funder's `name` to the `onFundingComplete` payload.

## Request lifecycle

```text
protocol challenge selection
  -> immutable Payment.Requirement and Payment.Context
  -> Payment.plan       no funds move: funder resolution and policy validation
  -> Payment.fund       funds may move: the selected funder's prepare
  -> credential creation (owned by mppx or x402)
  -> authenticated retry
```

For each selected payment, the paid Fetch function performs these steps:

1. Snapshot the adapter-normalized requirement and call `onPaymentRequired`.
2. Reject if the request signal has aborted.
3. Reject a payment whose intent is not `charge` with `Policy.InvalidPaymentError`, and, without
   `allowRepay`, an operation ID that already prepared a payment with `Policy.LimitExceededError`.
4. Evaluate funders in order, accept the first match, verify that resolution only enriched
   metadata, and freeze the resolved requirement. When the funder vouched for less than both
   `currency` and `decimals`, or none matched, apply a configured token's metadata.
5. Validate the resolved requirement and enforce `maxPayment`, trusting `currency` and
   `decimals` only when the matching funder or a configured token vouched for them.
6. Call `authorize`, when configured; see [Authorization](#authorization).
7. Reject if the signal has aborted, or if `maxFundingSpend` is set and the funder does not enforce
   it. Call the selected funder's `prepare`, if any, then reject if the signal aborted meanwhile.
8. Call `onFundingComplete` when preparation returns a funding receipt.
9. Call `onPaymentReady`.
10. Reject if the signal has aborted; otherwise return preparation data so the payment client may
    create the credential.

After the paid request settles, the paid Fetch function calls `onPaymentComplete` or
`onPaymentFailed`; see [Completion](#completion).

Every callback receives the operation ID. If any step fails, `machine-fetch` calls `onPaymentFailed` and
rejects the hook with the original `Error`; a non-Error failure becomes a generic `Error`. It never
creates a fallback credential or skips policy.

Observer failures are ignored. Callback payloads are frozen and delivered asynchronously, so a
callback can neither delay nor change payment control flow.

### Authorization

After metadata resolution and policy validation, and before funding, machine-fetch calls
`authorize(plan, context)` if it is configured. A throw blocks the payment: nothing is funded or
signed. The hook may return `{ commit, release }`, and machine-fetch calls exactly one of them, at
most once. `release` runs when funding or signing fails, so nothing was sent. `commit` runs when a
credential may have reached the server: the paid request returned a response or failed after
signing, or `MppxFetch` handed the credential to the host (`MppxFetch.extension` commits when
`preparePayment` returns; `MppxFetch.createCredential` commits after signing).

### Budget

`Budget.create({ total })` returns an `authorize` hook shared by every payment it approves. It
reserves each payment's amount synchronously when it authorizes the payment, so concurrent payments
cannot together exceed `total`. A payment that does not fit the remaining amount fails with
`Policy.LimitExceededError` before funding. A currency total counts a payment only when its funder's
resolution trusts both `currency` and `decimals`; otherwise it fails with
`Policy.InvalidPaymentError`. An asset total accepts only that asset; a payment in another fails
with `Policy.LimitExceededError`. `remaining()` is `total` minus `spent()` and `reserved()`.

### Completion

`onPaymentComplete` fires once per Fetch call that sent at least one credential and received a
response, whatever its status. It carries the amount of the last payment signed, the number of
credentials sent (more than one only with `allowRepay`), the response status, and the decoded
receipt with its transaction hash. `onPaymentFailed` also fires when signing fails after
preparation, and when the paid request fails after signing. It fires at most once per Fetch call:
a retry whose preparation or signing fails after an earlier credential reports that failure, and
the request's settlement then reports nothing more, while the earlier payments' authorizations
still commit. Its `credentials` counts the credentials already sent: at zero the operation ID may
pay again, and above zero funds may have moved.

### Receipts

`MachineFetch.receipt(response)` decodes an MPP `Payment-Receipt` header (base64url JSON with
`status: "success"`) or an x402 `PAYMENT-RESPONSE` header (base64 JSON with `success: true`);
MPP wins when both are present. It returns undefined when neither header is present, or the header
is malformed, longer than 8 KiB, or reports failure. `transactionHash` is set only when the
reference is a 32-byte hex hash.

### Quotes

`Payment.quote(plan)` calls the plan funder's optional `quote(requirement, { policy, signal, payer? })`,
which must not claim an operation, write stores, sign, or move funds. It drops quotes that are
expired (`expiresAt` at or before now, in milliseconds) or exceed `maxFundingSpend`, and ranks the
rest: quotes that debit nothing first, then groups by the asset of each quote's first debit, in the
order the groups first appear, cheapest first within a group. Plans without a funder, or funders
without `quote`, yield `[]`.

## Policy

Policy fields are flat options of `MachineFetch.create`, `Payment.plan`, and `MppxFetch.extension`. Policy is
resolved once, when the wrapper or plan is created, into a frozen snapshot with defaults applied,
which funders receive as `Funder.Context['policy']`. Any invalid value, a leftover nested
`policy` option, or the renamed `deadlineSeconds` (now `deadlineMs`), throws
`Errors.InvalidConfigurationError`; `ensureBalance` rejects them too. Every option that a
millisecond one replaced is rejected the same way, naming its replacement: `deadlineSeconds` in
`CrossChainFunder.create` and `recover`, a custom funder's `defaultDeadlineSeconds`, and
Stargate's `quoteTtlSeconds`, so an untyped caller never silently falls back to a default.

| Field | Accepted values | Default |
| --- | --- | --- |
| `maxPayment` | a `Policy.Money` display ceiling or a list of per-asset `Policy.AssetAmount` ceilings | none |
| `maxFundingSpend` | a list of per-asset `Policy.AssetAmount` ceilings | none |
| `sameCurrencyOnly` | a boolean | `true` |
| `maxSlippageBps` | an integer from 0 to 10000 | `100` |
| `deadlineMs` | an integer from 1 to 86400000 (milliseconds) | `30000`, or the matching funder's `defaultDeadlineMs` |

A `Policy.Money` ceiling needs a non-empty `currency` and a `value` in the display grammar below. Every
`Policy.AssetAmount` entry needs a non-empty `network` and `asset` and a non-negative bigint `amount`; two
entries for the same asset on the same network are rejected. A bare bigint `maxPayment` is invalid.

Policy bounds one charge. A session's or subscription's amount is per unit or per period, so its
total cannot be bounded before signing: any payment whose intent is not `charge` is rejected with
`Policy.InvalidPaymentError`, with or without a ceiling. Only the x402 `exact` scheme is a `charge`;
any other x402 scheme, such as a batch settlement that signs a deposit larger than its amount, has
the intent `x402:<scheme>` and is rejected the same way.

`maxPayment` is checked against the resolved requirement:

- A `Policy.Money` ceiling is evaluated only when the matching funder vouched for both `currency`
  and `decimals` through a `Funder.Resolution`, or a [configured token](#trusted-token-metadata)
  did. Challenge-supplied values are untrusted: a server
  claiming 18 decimals for a 6-decimal token, or another currency, could otherwise pass a large
  payment under a currency cap. When neither vouches for both, the payment is rejected with
  `Policy.InvalidPaymentError`. The resolved `currency` must match case-insensitively and `decimals` must be
  known, otherwise `Policy.InvalidPaymentError`; a ceiling with more fractional digits than the payment's
  `decimals` is also `Policy.InvalidPaymentError`.
- An asset list needs no metadata and applies to every payment, so it is the cap to use when no
  funder resolves the payment, such as direct mppx or Stripe payments. It applies the entry for the
  payment's network and asset. A payment in an unlisted asset is rejected with `Policy.LimitExceededError`;
  an empty list therefore rejects every payment.

### Trusted token metadata

`tokens`, an option of `MachineFetch.create`, `Payment.plan`, and `MppxFetch.extension`, lists
integrator-configured metadata entries, `Payment.Token`: `{ network, asset, currency, decimals }`.
Entries are chain-agnostic data; the payment core never loads a chain library to read them.
`Evm.token({ token, chainId })` in `machine-fetch/evm` builds one from a Viem token (`usdc` from
`viem/tokens`, or `defineToken`) on one chain: `network` is `eip155:<chainId>`, `asset` the token's
checksummed address there, and `currency` and `decimals` the token's; a token without a non-blank
`currency`, with `decimals` outside 0 to 255, or without an address on that chain is rejected. The
`tokens` option is validated once, when the wrapper, plan, or extension is created: it must be an
array, and every entry an object with a non-blank `network`, `asset`, and `currency` and integer
`decimals` from 0 to 255. Two entries that name one asset on one network with a different currency
(compared case-insensitively) or decimals are rejected. Anything else throws
`Errors.InvalidConfigurationError`.

An entry matches a payment whose `network` equals its own and whose `asset` equals its own under the
network's identifier rules: EVM addresses on `eip155` networks compare case-insensitively, and every
other identifier exactly. When the matching funder vouched for both `currency` and `decimals`,
tokens are not consulted. Otherwise, a matching entry sets the payment's `currency` and `decimals`
to its own and vouches for both, so a currency `maxPayment` or `Budget` total applies to it. A
`currency` or `decimals` the payment already carries, from the server or from a funder that
vouched for one field, must agree with the entry's (currency case-insensitively), or the payment is
rejected with `Policy.InvalidPaymentError`. A payment no entry matches keeps its metadata
untrusted. Tokens never fund a payment or change its asset, amount, or recipient.
- A payment above its ceiling is rejected with `Policy.LimitExceededError`.

Every payment, with or without a ceiling, must have a non-negative `amount` and, when present,
`decimals` that is an integer from 0 to 255; otherwise it is rejected with `Policy.InvalidPaymentError`.

A funder may declare `defaultDeadlineMs`, an integer from 1 to 86400000; any other value throws
`Errors.InvalidConfigurationError` when funders are captured. When policy leaves `deadlineMs`
unset, that funder receives its own default in `Funder.Context['policy']` instead of 30000; an explicit
policy deadline always wins. `Payment.plan` still reports the resolved policy. `CrossChainFunder`
declares 300000 (five minutes), because bridges routinely outlast 30 seconds.

`maxFundingSpend`, `sameCurrencyOnly`, `maxSlippageBps`, and `deadlineMs` are funding controls
passed to funders. The included EVM funder enforces all four, `maxFundingSpend` on bounded
routes' source-asset input; custom funders are responsible for the controls they receive. `Policy.Funding` is the same set without `maxPayment`.

### Amount grammar

- Display amounts (`Policy.Money.value`) are base-10 digits with an optional `.` and fractional digits, at
  most 1,024 characters. Leading zeros are allowed; signs, exponents, whitespace, and separators are
  not. They are converted with exact integer arithmetic.
- Atomic amounts read from payment challenges and provider quotes (x402, native mppx, and Relay
  Protocol) must be canonical non-negative decimal integer strings: `0`, or a nonzero digit
  followed by digits. Relay's relayer and app fees may also be canonical negative integers (a
  rebate, such as `-3`): a negative fee is dropped like a zero one, since declared fees only raise
  the same-currency cap. Signs, leading zeros, whitespace, exponents, fractions, and hex are rejected,
  so one amount has exactly one spelling. Adapters reject a violating challenge with
  `Policy.InvalidPaymentError`.

## Errors

```text
BaseError
├── DisposedError
├── InvalidConfigurationError
├── PaymentPolicyError (abstract)
│   ├── InvalidPaymentError
│   └── LimitExceededError
├── FundingError
│   ├── NoRouteError
│   ├── InsufficientFundsError
│   │   └── SourceBalanceError
│   ├── FundingLimitError
│   └── FundingRecoveryError
├── OperationMismatchError
└── OperationStoreError
```

Every failure has its own class and a fixed, namespaced `name`, as in viem and ox; there are no
error codes. Branch with `instanceof` or on `name`; messages are for people and may change.
`Errors.ErrorType` is the union of every class narrowed by `name`. Minor releases may add classes
and event types; consumers must tolerate unknown values.

Errors follow the wevm convention. `shortMessage` is the one-line summary. `message` renders it,
then any `metaMessages` context lines, a `hint` with the next step, `details` when the thrower
supplied bounded detail, a `Docs:` link to the class's own heading in the API reference
(`docsUrl`), and a `Version: machine-fetch@x.y.z` line (`version`). The `cause` is preserved but its
message is never copied into `message`, so upstream data does not leak into logs through it.
`walk()` returns the deepest error in the `cause` chain, and `walk(match)` the first error, starting
with the error itself, that `match` accepts.

| Class | Raised when |
| --- | --- |
| `MachineFetch.DisposedError` | A disposed wrapper or x402 binding is called. |
| `Errors.InvalidConfigurationError` | Policy, funder, route, store, or adapter options are invalid, or an API is misused, such as an empty operation ID, a forged plan, or a second x402 binding. |
| `Policy.InvalidPaymentError` | A challenge is malformed (amount, network, chain ID, decimals, or x402 requirement fields), its intent is not `charge`, its currency or decimals conflict with the matching funder's or a configured token's, or a currency `maxPayment` or `Budget` total lacks `currency` and `decimals` vouched for by a matching funder or configured token. |
| `Policy.LimitExceededError` | The payment exceeds `maxPayment` or what remains of a `Budget`, its asset has no `maxPayment` entry or is outside an asset `Budget`, the official x402 client's spend controls or policies reject every requirement, or, without `allowRepay`, its operation ID already prepared a payment. Its `hint` names the limit to change: `maxPayment`, the budget, or `allowRepay`. Funding over `maxFundingSpend` makes quotes ineligible and raises `Funder.NoRouteError` instead, with a `Funder.FundingLimitError` for each refused quote among its causes. |
| `Funder.FundingError` | Funding failed before any funds could have moved. |
| `Funder.NoRouteError` | No trusted route can acquire the payment asset; `cause` preserves one quote failure or aggregates several. |
| `Funder.InsufficientFundsError` | `EvmFunder.create` finds no configured input with spendable balance. Cross-chain funders do not read the source balance; a route that cannot fund fails its quote. |
| `Funder.SourceBalanceError` | A route refused a quote because the funding account holds less of the source asset than it debits, before signing. Carries `network`, `asset`, `required` (the debit the route checked, which includes gas only when the route pays gas in that asset), and `held`. Raised by routes and reported among `Funder.NoRouteError` causes. |
| `Funder.FundingLimitError` | A quote's maximum debit of one asset exceeds its `maxFundingSpend` ceiling (`setting: 'maxFundingSpend'`), or the signer's spending limit on a Tempo auto-swap or a Relay or Stargate route is below what it needs (`setting: 'spendLimit'`), so it was refused before signing. Carries `network`, `asset`, `required`, and `limit` (zero for an asset with no `maxFundingSpend` entry). Reported among `Funder.NoRouteError` causes. |
| `Funder.FundingRecoveryError` | Funds may have moved; reconcile `operationId` before retrying. |
| `CrossChainFunder.OperationMismatchError` | An operation ID already holds a record for different payment terms or accounts. Carries the saved `operation` and its route's `status`. |
| `Errors.OperationStoreError` | A store could not be created, or a read or write failed, such as a corrupt record, a conflicting reference, or an I/O or quota error; `cause` is the original error. |

`Funder.cheapestRefusal(error, type?, asset?)` searches an error and its causes, breadth first
through `cause` and every `AggregateError`'s `errors`, for `Funder.FundingLimitError` and
`Funder.SourceBalanceError` refusals, and returns the one with the smallest `required`, the first
found on a tie. Amounts in different assets are never compared: only refusals in `asset` (network
and asset) compete, or, without it, those in the asset of the first refusal considered. Funders
report route failures in route order, not completion order, so that choice is the same every run. Without
`type`, a limit refusal wins over any balance refusal, because its route quoted and passed the
route's own checks; with `type`, only that class is considered. It returns undefined when no
matching refusal is found. Routes and custom funders should raise these two classes, rather
than a plain `Funder.FundingError`, whenever they know the amounts, so applications can report the
fix.

Policy errors occur before any funds move. Custom funders throw `Funder.FundingError` directly, with
an optional `hint`, when funding failed before any funds could have moved. Funders and routes must raise `Funder.FundingRecoveryError` whenever funds may have
moved. Its `operationId` names the ambiguous operation: the operation ID for payment funding, or the
explicit ID of a balance replenishment. Its `reference` carries the provider reference of a
submitted operation when one is known, such as a Privy wallet-action ID.

Protocol-client and route errors propagate unchanged when they are already `Error` values. Both
mppx and official x402 preserve preparation `Error` identity, including `Funder.FundingRecoveryError` and
its fields. The x402 pre-credential hook throws outside upstream credential recovery, so recovery
hooks cannot bypass preparation failures. Non-Error preparation failures are replaced with a
bounded generic error.

## Protocol integrations

### mppx

`MppxFetch.client(client, options?)` adapts an mppx client into a `Payment.Client` for
`MachineFetch.create`. mppx pays both MPP and x402 challenges. The adapter reuses the client's
methods, transport, and raw Fetch implementation; create-time mppx settings that the client does not
expose (`identity`, or `attestation` before mppx 0.16, `acceptPaymentPolicy`, `maxPaymentRetries`, `orderChallenges`, and
`paymentPreferences`) must be supplied again through `options`. Omitted settings take mppx's
defaults for an unpolyfilled client; in particular `acceptPaymentPolicy` defaults to `'always'`,
paying challenges from any origin. `maxPaymentRetries` defaults to 1, so one request signs at most
once. Funders may return any mppx credential context. `options.autoSwap` configures the client's
own funder; see [Tempo atomic auto-swap](#tempo-atomic-auto-swap).

A polyfilled `globalThis.fetch` pays without machine-fetch's limits. `MppxFetch.client` throws
`Errors.InvalidConfigurationError` when it is created, and its requests reject the same way, while
any mppx payment wrapper replaces `globalThis.fetch` or is the client's raw Fetch. Create the mppx
client with `polyfill: false`. Each request runs through a fresh mppx wrapper over the client's raw
Fetch, so the client's own `onChallenge` and event handlers are not used.

mppx selects native MPP or x402 challenges, creates their credentials, and retries requests. Only a
challenge mppx marks as translated from an x402 response is read as x402; any other challenge,
whatever its ID, is read as the native challenge mppx signs. A native `tempo` or `evm` challenge
must name `methodDetails.chainId`, which is the chain mppx signs on; a top-level `network` or
`chainId` that differs from it is rejected with `Policy.InvalidPaymentError`. mppx
event listeners are observational and swallow errors, so each request runs through a request-local
mppx wrapper whose `onChallenge` hook calls `beforePayment` with that request's payment context and
lets policy or funding failures stop credential creation.

`MppxFetch.extension(options?)` exposes the same policy and funder pipeline as a method-agnostic mppx CLI
extension. mppx selects and displays the challenge, obtains optional user confirmation, then calls
the extension immediately before credential creation. Each payment is its own operation, with the
host's operation ID and signal when it supplies them, otherwise a random ID and a signal that never
aborts. The mppx CLI supplies neither, so CLI-driven funding cannot resume after a crash. Hosts
that supply an operation ID must persist it before preparation and use one ID per payment;
preparation then reconciles funding interrupted by a crash, exactly as a request's `operationId`
does. The
result also carries the funder's funding receipt, when it reported one. Extensions run only when
explicitly listed in `mppx.config.ts`; `machine-fetch` does not install a separate CLI. It takes
`autoSwap` and tries Tempo auto-swap after its configured funders. Rejection aborts signing. When
both mppx and a funder provide object credential contexts, they are shallow-merged with funder
fields taking precedence. `compose(current, prepared)` defines the combination for non-object
contexts or custom merge semantics; without it, non-object contexts are rejected with
`Errors.InvalidConfigurationError`. A funder's undefined context counts as none; `null` is a context and reaches `compose`. `compose` sees only
the configured funders' contexts: the built-in Tempo context sets only `autoSwap` on the host's
object context, and a non-object host context for a Tempo payment is rejected with
`Errors.InvalidConfigurationError`.

A host that drives an mppx client itself calls `MppxFetch.createCredential(mppx, response, options)`
with the 402 response and an extension. mppx selects the challenge; the extension resolves, checks
policy, and funds it; only then does mppx sign. Any rejection, or cancellation observed before
signing, stops signing, and a credential that answers a different challenge than the one checked
rejects with `Errors.InvalidConfigurationError`. Running the extension from mppx's
`onChallengeReceived` or another event listener is unsupported: mppx ignores listener errors, so a
policy rejection there would not stop signing.

Native MPP request bodies are method-defined. The adapter normalizes their common amount, asset,
network, recipient, currency, and decimal fields. The amount must follow the atomic grammar, chain
IDs must be positive safe integers, every network a challenge names must agree, and EVM networks
must be canonical. mppx x402 challenges are parsed through mppx's public x402 schema. A challenge
that fails any of these checks, or names no asset, is rejected with `Policy.InvalidPaymentError`.

### Official x402 client

`X402Fetch.client(client, options?)` adapts an existing official x402 client into a
`Payment.Client` for `MachineFetch.create`. Its optional `fetch` transport, `globalThis.fetch` by default, is used for initial requests and
paid retries and exposed as `raw`. A transport that is an mppx payment wrapper, such as the
polyfill `Mppx.create` installs by default, would pay mppx challenges without machine-fetch's
limits, so it throws `Errors.InvalidConfigurationError` when the client is adapted.

Existing scheme registrations, extensions, selection policy, spend controls, and hooks remain
active. The adapter runs preparation through the client's pre-credential hook and uses the official
Fetch wrapper for challenge and retry behavior. Credential construction is fully owned by the
registered x402 scheme, so x402 funders cannot provide credential context: TypeScript rejects a
funder that returns one, and a preparation that returns context anyway is rejected with
`Errors.InvalidConfigurationError`.

One active binding is allowed per x402 client; a second `bind` throws `Errors.InvalidConfigurationError`. `dispose()` releases the binding: afterwards its `fetch` rejects with
`MachineFetch.DisposedError` before any upstream call, and the client may be bound again.

The upstream hook has no request context. The adapter matches each hook call to the request that
started it by the identity of its parsed challenge and hands the hook that request's whole payment
context. Requests and their funding run concurrently; only signing is serialized per client, and a
request cancelled or disposed while waiting to sign never signs. It stops waiting as soon as it is
cancelled or disposed, even while an earlier signer hangs, so it rejects and releases its
preparation; its place in the queue passes on only once the signer before it finishes. The hook fails closed: credential creation that the current binding did not start
through its `fetch`, such as direct use of a bound client or a request whose binding was disposed or
replaced, is rejected rather than allowed to skip policy. A request never runs under another
binding's hook. Only x402 version 2 challenges are supported, amounts must follow the atomic
grammar, and EVM networks must be canonical. The selected requirement needs non-empty string
`scheme`, `network`, `asset`, and `payTo`, and an object or absent `extra`. Otherwise the
challenge is rejected with `Policy.InvalidPaymentError`.

When the official x402 client's `spendControls` or `policies` reject every requirement, the request
fails with `Policy.LimitExceededError`, with the upstream error as `cause`.

## Stablecoin funding

### Tempo atomic auto-swap

Every mppx entry point (`MppxFetch.client` and `MppxFetch.extension`) funds
MPP `tempo` payments through mppx's canonical Tempo Stablecoin DEX auto-swap, with no funder to
configure. mppx checks the requested TIP-20 balance and may batch an exact-output swap with the
payment in one transaction. Machine-fetch adds a built-in funder after the configured funders, so a
configured funder that matches a payment takes precedence.

The built-in funder knows pathUSD, USDC.e, and OUSD on every Tempo chain Viem lists them for, plus
any tokens configured through `autoSwap`. It matches only `tempo` charges in a known token on that
token's network, and vouches for the token's configured currency and decimals through a
`Funder.Resolution`, never the challenge's. Only these tokens get trusted metadata. Sessions,
subscriptions, and other intents are declined, with no auto-swap context and no trusted metadata.
Any other Tempo payment is declined, so a currency `maxPayment` rejects it with
`Policy.InvalidPaymentError`.

`autoSwap` takes one of four forms:

- `true`, the default: swap from pathUSD, USDC.e, and OUSD.
- `{ tokens }`: Viem tokens (`viem/tokens`, or `defineToken`) to trust and swap from first, in
  order, before the defaults. Only a token's TIP-20 addresses (prefix
  `0x20c000000000000000000000`) are used; a configured token with none is rejected. Each must
  declare a non-empty `currency` and valid `decimals`; chain IDs must be positive safe integers
  and addresses EVM addresses. Otherwise the entry point throws `Errors.InvalidConfigurationError`
  when it is created. When two tokens declare the same address on a network, the first wins. Local
  chains have no canonical tokens, so declare both the payment token and its inputs.
- `{ tokens, only: true }`: swap only from `tokens`, which must not be empty. The defaults stay
  trusted payment tokens.
- `false`: never swap. The funder still vouches for known tokens' metadata.

Machine-fetch passes mppx an exact input list (`fallback: false`), so mppx never adds its own
defaults. It supplies the auto-swap context immediately before signing, so its policy overrides the
Tempo method's own `autoSwap` setting:

- `maxSlippageBps` is converted to mppx's percent unit.
- The requested token is never offered as its own input.
- Only inputs with the requested token's decimals are offered, so mppx's cap on each swap's input,
  in the requested token's atomic units, is a parity bound whatever the DEX quotes.
- With `sameCurrencyOnly`, only inputs in the requested token's currency are offered.
- When no input is eligible, or `autoSwap` is `false`, auto-swap is disabled for the payment.

A swap's maximum input is parity plus `maxSlippageBps`, rounded up, on the shortfall, or on the
whole payment amount when the balance is unknown. Under `maxFundingSpend`, an input is offered only
when its ceiling (zero without an entry) covers that maximum, and mppx enforces it as
`maxAmountIn`. When `autoSwap` is passed explicitly and no input has a ceiling, creating the entry
point throws `Errors.InvalidConfigurationError`.

The object form also takes three readers, each a function or `Errors.InvalidConfigurationError` at
creation. They run only when some input is eligible. `spendLimit` and `balance` receive the
payment's `network`, the `token`, and the `payer` when the host supplied one.

- `defer` receives the requirement and `{ payer }`, before any other reader. `true` leaves the
  payment to another settlement the method supports, such as a machine token mppx tries first:
  swapping is disabled and nothing else is read. A value that is not a boolean rejects with
  `Funder.FundingError`.
- `spendLimit` reads how much of a token the signer may still spend, such as an access key's
  remaining limit; `undefined` means unrestricted. The requested token's limit must cover the
  payment amount, otherwise the payment is rejected with `Funder.FundingLimitError` (`setting:
  'spendLimit'`). An access key's limit pays for both the swap's `approve` of the DEX and the
  DEX's pull of the input, so an input's limit must cover twice its maximum input.
- `balance` reads the payer's balance of a token. When the payer already holds the payment amount
  of the requested token, swapping is disabled and the payment gets an `available` receipt.
  Otherwise an input must hold at least its maximum input. The swap uses the first eligible input,
  with `maxAmountIn` set, and the payment gets an `acquired` receipt: route `tempo`,
  `input.quotedAmount` the maximum input, and `output.amount` the shortfall. When no input
  qualifies, the payment is rejected before signing with `Funder.NoRouteError`, whose `cause` holds
  one refusal per input: a `Funder.FundingLimitError` for a `maxFundingSpend` ceiling or a spending
  limit, a `Funder.SourceBalanceError` for a balance below the maximum input, or a
  `Funder.FundingError` for a failed read. Without `balance`, a payment no input qualifies for runs
  with auto-swap disabled, because the payer may already hold the requested token.

The requested token's balance and limit are read first, then every input's, concurrently. If the
requested token's can't be read, the payment is rejected; if an input's can't be read, only that
input is skipped. A value that is neither `undefined` (for a limit) nor a non-negative bigint
rejects with `Funder.FundingError`, and cancellation during a read rejects with the signal's
reason. An input in another currency, eligible only without `sameCurrencyOnly`, has no exchange
rate to bound it, so no reader is called for it and it is offered unchecked; a swap it cannot fund
fails in mppx's simulation before signing. Fees the signer pays in an input token count against its
limit too and are not included.

Payment then uses the existing balance, and mppx rejects a shortfall. A `tempo` payment that no
funder supplies context for also runs with auto-swap disabled, so the method's own setting never
swaps outside machine-fetch policy. This covers unknown tokens and configured funders that return
no context or an undefined one.

The funder's `quote` returns one quote per eligible input, with `maxDebit` that input's maximum
input. When the payer holds the payment, it returns one quote with an empty `maxDebit`; when
swapping is disabled or no input qualifies, it returns `[]`.

The funder declares `enforcesFundingSpend`. A nonzero `tempo` charge with `machineTokenEnabled`
lets mppx pay by swapping its machine token, whatever the auto-swap context says, and debit the
transaction fee in a pathUSD or USDC.e fee token it selects. Neither debit is known before signing.
The mppx adapter marks such a payment `unboundedFunding`, unless it is in the machine token itself,
so every `maxFundingSpend` policy rejects it whichever funder matches. A zero-amount challenge is a
signed proof and is not marked.

### Viem-backed EVM funding

`EvmFunder.create(options)` creates a `Funder.Funder` for EVM requirements on canonical `eip155:<chainId>` networks.
Requirements on other networks, or for assets that are not configured outputs, are declined.

- `outputs` are Viem token definitions for assets a server may request.
- `inputs` are Viem token definitions the account may spend.
- `routes` are exact-output integrations trusted and configured by the caller.
- `client` resolves the Viem client for a chain.
- `account` optionally overrides the account address exposed by the client.
- `balance` optionally overrides ERC-20 `balanceOf` reads.

Empty token or route lists, invalid decimals, and non-EVM token addresses are rejected with
`Errors.InvalidConfigurationError`. Token definitions resolve the challenged address into chain-specific
decimals and optional reference currency. `resolve` vouches for `decimals`, and for `currency`
only when the configured token has one. Symbols are descriptive only.

The funder performs this algorithm:

1. Resolve the requested token for the challenged EVM chain.
2. Read the payer's requested-token balance.
3. Return an `available` receipt when the balance covers the payment.
4. Compute only the requested-token shortfall.
5. Filter configured input tokens by chain, different token address, and reference currency when
   `sameCurrencyOnly` is enabled.
6. Read source balances concurrently, then try every funded-input/configured-route pair with at
   most `concurrency` calls active (default four). Each quote has an independent timeout (default
   ten seconds), bounded by the funding deadline, so a hung route cannot occupy a worker
   indefinitely.
7. Reject non-positive or expired quotes and quotes whose slippage-adjusted maximum exceeds the
   available input balance. When the input's currency matches the requested token's, the parity bound is
   the shortfall in the input's decimals, rounded up, plus `maxSlippageBps`. A quote whose input
   exceeds it is ineligible, whatever the route quotes, and the route's `maxAmountIn` is clamped to
   it, so fees and price impact use up the slippage allowance instead of adding to it. Under `maxFundingSpend`, an input's `maxAmountIn`
   above its ceiling is refused with `Funder.FundingLimitError` (limit zero for an input without an
   entry), and provider-managed routes are ineligible and not quoted. A failed or declined quote
   invalidates only that candidate.
8. Order candidates by the requested token's currency first, then by currency code, then by the
   lowest decimal-normalized input. Amounts are compared only within one currency.
9. Fail without executing when the funding deadline has passed; otherwise execute the selected
   route with bounded input and deadline.
10. Verify that the post-route requested-token balance covers the payment. Because the route has
    executed, a balance that is still short, or a balance read that fails, raises
    `Funder.FundingRecoveryError` for the operation, with the route's reference when it reported one.
    So does a bounded route that reports an actual input above its `maxAmountIn`.

Quotes and execution receive the payer `account` and the request's `operationId`, a stable
idempotency key for one acquisition. Acquisitions are serialized per chain and payer address to
reduce concurrent balance races. Funding and payment remain separate operations unless the
upstream payment client provides atomic batching. The funding deadline is fixed when preparation
starts; the whole acquisition, lock wait included, must settle within `deadlineMs` plus
`timeoutMs`, otherwise it fails with `Funder.FundingError` before execution or
`Funder.FundingRecoveryError` after it. Cancelling the request's signal likewise rejects with
`Funder.FundingRecoveryError` once a route has started executing. A timeout or cancellation before
execution releases the account lock at once; after execution starts, the lock is held until the
route's `execute` settles, however long that takes, so a later payment cannot buy the same
shortfall again while these funds may still arrive. No balance is reserved between
a finished preparation and the payment it funds, so two back-to-back payments from one account can
count the same balance. `EvmFunder.create` declares `enforcesFundingSpend` and caps bounded routes'
`maxAmountIn` in the source asset; gas, paid in the native asset, is not counted.

### EVM route shape

`EvmRoute.from(route)` validates a route (a non-empty `name`, a known `executionMode`, rejecting the renamed `'provider-managed'` by name, and `quote` and
`execute` functions, otherwise `Errors.InvalidConfigurationError`) and returns a frozen `EvmRoute.EvmRoute` whose
methods are bound to the original route. It does not preserve other members of the input. The
route implementation owns router allowlisting, allowance strategy, quote validation, simulation,
transaction construction, submission, and confirmation.

The execution parameters include the quoted exact output, the slippage-adjusted `maxAmountIn`,
`maxSlippageBps`, and a deadline bounded by both local policy and quote expiry. Routes default to
bounded execution and must enforce `maxAmountIn`. An explicitly `providerManaged` route may
instead execute a fresh exact-output request using `maxSlippageBps`; its quote is an estimate, it
reports actual spend after confirmation, and it is ineligible when `maxFundingSpend` requires a
hard budget.

### Privy wallet actions

`PrivyRoute.evm(options)` implements provider-managed same-chain EVM funding. It requests and executes
exact output with policy slippage, validates chain and token identity, waits for terminal
wallet-action success, reports estimated and actual input, and relies on independent post-balance
verification. The request's operation ID is Privy's idempotency key: retrying an operation resumes its
wallet action instead of swapping again, and a new operation is a new acquisition. Cancellation and
the deadline are rechecked immediately before Privy executes the swap. Once execution may have
started, every failure is a `Funder.FundingRecoveryError` for the operation, with the wallet-action ID as
`reference` when it is known. Only the wallet-action statuses `pending`, `succeeded`, `rejected`,
and `failed` are accepted; any other is a `Funder.FundingError`. Provider text in error messages is
JSON-quoted and capped at 200 characters; the full upstream error is kept only as `cause`.

`PrivyRoute.crossChain(options)` implements a provider-managed resumable relay route. It uses the operation ID
as Privy's idempotency key and returns every accepted wallet-action ID as the submission reference,
even for a failed or rejected action, so the ID is persisted and `status` reports `actionRequired`
instead of the operation being resubmitted. It reports actual input and output and relies on
destination-balance verification. If submission succeeds but its action ID is lost, automatic
resubmission is forbidden and operator reconciliation is required. Cross-chain quotes and actions
must explicitly report the requested destination network.

### Cross-network relay funding

`CrossChainFunder.create()` prepares an exact payment across networks through explicitly configured
`CrossChain.Route` values. For example, it can acquire Base USDC from OUSD held on Tempo:

```text
Base USDC x402 challenge
    -> check payer's Base USDC balance
    -> relay exact OUSD shortfall from Tempo to Base
    -> verify payer's Base USDC balance
    -> create x402 credential
```

`Evm.tokenAccount({ token, chainId, owner })` constructs the `from` and `to` accounts from Viem
tokens, such as `ousd` on Tempo and `usdc` on Base, and rejects an invalid owner address with
`Errors.InvalidConfigurationError`. Relay
routes receive exact output, slippage, deadline, `from`, `to`, abort signal, and operation ID in
`CrossChain.Request`.

All routes are quoted independently with at most `concurrency` active calls (default four) and a
per-route timeout (default ten seconds). A route rejection, timeout, or malformed quote affects only
that route. Quotes are revalidated after collection and immediately before execution. `CrossChainFunder.create` takes one source account or a list (`from`). It quotes every route from
every eligible source (with `sameCurrencyOnly`, only sources in the destination currency). Quotes
are grouped by source currency, in the order each currency first appears in `from`; within a group,
they compare by source cost, scaled to the largest source decimals: a quote's `amountIn` plus every
`provider` fee in the source asset that is not `includedInAmountIn`. Gas fees are maxima rather
than estimates, and fees in other assets have no exchange rate, so neither counts. Ties keep source
order, then route order. The first live
quote in that order is executed once; execution never falls through to another route because submission can
be ambiguous. The destination balance is then independently verified.

The whole operation is bounded by the policy's `deadlineMs` when it sets one, else by the
funder's `deadlineMs` option, an integer from 1 to 86400000 that defaults to 300000 (five minutes); an
invalid value throws `Errors.InvalidConfigurationError` at creation.

`quote(requirement, context)` returns the same ranking as read-only `Funder.Quote` entries, one per
eligible route and source, with `maxDebit` the maximum input plus every fee outside it, per asset.
It never claims an operation, writes to the store, or signs. It uses a fresh `quote:` operation ID,
returns `[]` for another destination or no eligible source, and returns one entry with an empty
`maxDebit` when the destination already holds the payment. Quotes over `maxFundingSpend` are
returned for `Payment.quote` to drop.

### Resumable relay funding

Every `CrossChain.Route` uses `quote`, `submit`, and `status`, and every cross-chain funder requires
an application-owned durable `CrossChain.OperationStore`. The destination balance comes from the
funder's `balance` option or, when it is omitted, from the first route that has a `balance` reader;
with neither, creation fails with `Errors.InvalidConfigurationError`. Payment funding uses the request's operation
ID; `ensureBalance` takes an explicit one. Each operation records a requirement
key encoding the payment's protocol, method, intent, network, asset, amount, recipient, and
resource, and the saved operation records the source it used. An operation ID is bound to one
payment's terms and the funder's accounts: reusing it for other terms rejects with
`CrossChainFunder.OperationMismatchError` before anything is quoted. The error carries the saved
`operation` and its route's `status` (undefined when unreadable). To proceed, reconcile the saved
operation with `recover(error.operation.id)`, then retry the payment under a new operation ID. Keys
written by earlier versions are not reconciled by payment funding.

Operations may carry caller `metadata` (a JSON object of at most 4096 bytes), set per funder
(`metadata`, an object or a function of `{ operationId, requirement }`) or per `ensureBalance`.
Invalid metadata rejects with `Errors.InvalidConfigurationError` before quoting. After an
operation is confirmed, the funder calls the store's `complete(id)` when present, including for an
operation recovered without a submission reference, so it can be pruned; a failing `complete` does
not fail the payment.

`CrossChain.BoundedQuote` requires `amountOut`, `minAmountOut`, `maxAmountIn`, `expiresAt`, and
complete itemized `fees`. Minimum delivery must cover the requested shortfall; overdelivery is
allowed. Maximum input cannot exceed the quoted input plus policy slippage. Each fee identifies its
network, asset, maximum atomic amount, kind (`provider` or `gas`), and whether it is already
included in `maxAmountIn`. A `provider` fee outside `maxAmountIn` is charged as quoted, so its
amount is both its maximum and what ranks the route; a route whose provider fee varies includes it
in `amountIn` and `maxAmountIn` instead, where slippage bounds it. Gas fees are maxima. The route
must validate these guarantees against executable actions.

An explicitly `providerManaged` resumable route instead returns `amountOut`, `minAmountOut`, and
`expiresAt` with an estimated `amountIn`. It remains exact-output and durable but is eligible only
without `maxFundingSpend`. Terminal status may report actual input and output amounts.

`maxFundingSpend` caps the maximum debit in each asset for one funding operation. The input maximum
and all additional fees are summed per network and asset; included fees are not added twice. Every
debited asset needs a ceiling. No exchange rate or gas price is inferred. Quotes missing accounting
are ineligible when a cap is configured. Payment-only `maxPayment` remains independent. A
well-formed bounded quote over a ceiling is refused with a `Funder.FundingLimitError` for the first
asset over its ceiling, the source asset first and then fees in quote order, which joins the other
route failures in the `Funder.NoRouteError` cause.

Before submitting, the orchestrator atomically claims and persists the operation ID, route,
requirement key, request, and validated quote. Only the successful claimant may submit. It saves
the returned provider reference even if cancellation arrived during submission. On retry, an
existing operation is reconciled before checking balance or requesting quotes. A lost claim never
authorizes another submission.

Operation stores validate every operation on `claim` exactly as they validate stored records, and
reject an operation that carries `completedAt`. An operation's `metadata` is a plain JSON object of
at most 4096 bytes of UTF-8 JSON, with finite numbers and at most 32 levels of nesting. Stores
persist it unchanged and return it from `get` and `list`. `list()` returns `{ operations, errors }`:
each record that cannot be read is reported in `errors` with its backend `key` (localStorage key or
file name) and an `Errors.OperationStoreError`, and the other operations are still listed. Stores
may implement `complete(id)`, which records `completedAt` (Unix milliseconds, store clock) once,
for an operation with or without a reference (recovery may confirm a submission that saved none);
`release` and `setReference` then reject a completed operation without a reference (in `FileStore`,
a reference that races the completion may still attach), and `prune({ completedBefore })`, which
deletes operations whose `completedAt` is before the given `Date` and returns their IDs. Prune never
deletes unreadable records, and an invalid cutoff throws `Errors.InvalidConfigurationError`.
`OperationStore.serialize` and `OperationStore.deserialize` expose the built-in record format for
custom stores.

When the source and destination currencies match (case-insensitively), a quote's `maxAmountIn`
must not exceed the output plus `maxSlippageBps`, rounded up, converted to the source decimals at
parity and rounded up again, plus the `provider` fees it declares inside `amountIn` in the source
asset; otherwise the quote is ineligible. This applies to provider-managed estimates that name a
`maxAmountIn` too. A bounded route that reports a completed `amountIn` above the saved
`maxAmountIn` raises `Funder.FundingRecoveryError`. An EVM route that reports an `amountIn` that
is not a non-negative bigint raises it too, whatever its execution mode. `CrossChainFunder.create`
rejects a route whose `executionMode` is neither `'bounded'`, `'providerManaged'`, nor absent with
`Errors.InvalidConfigurationError`, naming the rename for `'provider-managed'`, so an old route
never reads as bounded. `resolve` vouches for the destination's
configured `currency` and `decimals`.

A crash between broadcast and the saved reference would otherwise leave `status` only the
operation ID and quote. So `submit` also receives `saveReference(reference)`: a route that knows
its reference before broadcasting, such as a signed transaction's hash, awaits it first, and the
operation keeps that reference however the process ends. It rejects an empty reference with
`Funder.FundingError` and writes nothing. Saving the same reference again writes nothing; a
different one rejects with `Funder.FundingError`, as does returning a reference other than the one
saved, and either raises `Funder.FundingRecoveryError` carrying the saved reference. A failed write
rejects, and the route must not broadcast. An operation with a saved reference cannot be released,
so `status` must also resolve a reference that was never broadcast, for example as `refunded` once
it can no longer land.

Cancellation before funding work starts is a plain failure. Once it starts, expiry and cancellation
raise `Funder.FundingRecoveryError`, because another worker sharing the operation ID may claim and
submit it at any time. From the claim until submission starts, cancellation is held back: if the
quote expired or the request was cancelled after this call's claim but before its submission, the
orchestrator first releases the claim through the store's optional `release`, then rejects with a
plain `Funder.FundingError` (cancellation keeps its reason as `cause`), and the ID can be retried
with a fresh quote. A store without `release`, or a failed release, leaves the claim for
reconciliation through `Funder.FundingRecoveryError`. Cancellation after submission starts raises
`Funder.FundingRecoveryError`.

`status` returns `pending`, `completed`, `refunded`, or `actionRequired`. Only `completed` followed
by an independent destination balance check allows payment. Pending operations are polled until the
local deadline or cancellation. Providers report completion before every destination RPC node shows
the transfer, so after `completed` the destination balance is read every `pollIntervalMs` until it
covers the need. A read that rejects, such as from a lagging node, is retried. A malformed reading,
not a non-negative bigint, raises `Funder.FundingRecoveryError` at once. When the next read would
pass the deadline, a balance that is still short raises `Funder.FundingRecoveryError` with the
reference and "did not acquire the required balance", or with the last read's error as its cause
when reads kept failing.

A completed status may name `destinationTxs`, the destination transactions that delivered it.
Duplicates (case-insensitive) are read once; a list that is not an array of non-empty strings, or
names more than eight distinct transactions, is ignored. With a `delivered` reader, from the
funder's option or else the first route that has one, confirmation reads what those transactions
transferred of `to.asset` to `to.owner`, retrying rejected reads and failing at once on a value that
is not a non-negative bigint. Recovery accepts an operation once they transferred at least its
`amountOut` together, even when a payment already spent that balance. Payment funding still needs
the balance itself, because a load-balanced RPC can serve the receipt before the balance. When
the transactions prove delivery but the balance stays short until the deadline, the
`Funder.FundingRecoveryError` says the operation delivered but the balance did not cover the
payment, which can mean an earlier attempt already paid.

Every ambiguous outcome raises `Funder.FundingRecoveryError` with the
operation ID and, when saved, the provider reference. Recovery must work using the operation ID and
saved quote even when no submission reference was saved. Providers unable to recover that identity
require operator reconciliation, never blind resubmission. This is not an exactly-once guarantee
from an arbitrary external provider.

`CrossChainFunder.create(...).ensureBalance(options)` explicitly replenishes the configured `to` account.
With no existing operation and a balance at least `minimum`, it does nothing. Otherwise it obtains
the shortfall to `target`, using the same funding machinery and its own flat `Policy.Funding` fields,
with the funder's `deadlineMs` when they set none; a
`maxPayment` key is rejected with `Errors.InvalidConfigurationError`. Callers
schedule it; the library starts no background worker. Reuse its ID for recovery only; each new
replenishment needs a new ID. Limits apply per operation, not as a cumulative wallet budget.
Separate operations do not reserve wallet balances.

`CrossChainFunder.create(...).recover(operationId, options?)` reconciles a saved operation without a payment
challenge, from any configured source. It validates the configured endpoints, polls the saved route, and independently verifies
destination balance. It never quotes, claims, submits, or creates a payment credential. The default
recovery deadline is the funder's `deadlineMs` and includes storage lookup. Cancellation is checked before lookup
and after it completes; a late storage response cannot restart provider polling. Unknown IDs fail
explicitly. Recovery confirms the balance the same way, polling until its deadline, and also
accepts named destination transactions that delivered the operation's output. Destination
balance reads that keep failing, or return an invalid value, after submission or during recovery
raise `Funder.FundingRecoveryError` with the original cause.

### Relay Protocol

`RelayProtocolRoute.create(options)` is the Relay Protocol implementation of the bounded route contract. It
requests `EXACT_OUTPUT` quotes from Relay v2 and parses the response strictly: a non-object body,
malformed `details` or `steps`, non-string addresses, accounts, or request ID, and amounts outside
the atomic grammar are rejected with `Funder.FundingError`, never a `TypeError`. The quote must match the
request's chains, assets, accounts, and exact output. Status is polled by the first request ID among the steps,
so every other step that names a request, and the quote when it names one, must name the same. Fetch is always called
without a receiver, as browser and Workers runtimes require.

`clients` maps chain IDs to Viem clients; each client's chain must match its key. With `clients`,
the route verifies, signs, and tracks Relay steps itself. The `guarantees`, `submit`, and `status`
callbacks each replace one default, for custom signers or provider checks. Without `clients`, both
`guarantees` and `submit` are required; `status` always defaults.

The default `guarantees` trusts no calldata from the quote. It loads the depository and protocol
chain name for each chain from Relay's `/chains` registry, once per route, and rebuilds every source
call locally. The registry request has its own ten-second timeout and no caller's signal, so one
cancelled lookup never fails another; a cancelled caller stops waiting, leaving no listener on its
signal, and a failed load is retried by the next lookup. `depositories` pins the depository the
application trusts for any chain, by chain ID, as a plain object; any other shape, or an invalid
pin, throws `Errors.InvalidConfigurationError` at creation. A lookup for a pinned chain whose
registry entry names another depository, compared case-insensitively, rejects with
`Funder.FundingError`, so a changed or tampered registry cannot redirect an approval or deposit.
For contract deposits, `quote` looks up the pinned chains among the request's two before any
callback runs, so the pins hold with custom `guarantees` and `submit` too. Because the default
`guarantees` requires the order's payment details to name the looked-up depository, an order paying
any other is refused as well. Unpinned chains use the registry's depository.

- A contract deposit has at most one ERC-20 `approve` of exactly the quoted input to the
  registry's depository, followed by exactly one `depositErc20` from the `from` owner of the source
  asset and quoted input. The deposit carries the order ID recomputed from the quote's order data as
  an EIP-712 struct hash. The order has one input, one output, no destination calls, and no order
  fees; its input pays the quoted source amount; its output pays the `to` owner at least the
  requested output in the destination asset before an unexpired deadline; at least one refund is on
  the source chain; every refund goes to the `from` owner (the quote's `refundTo`), on the source
  chain in the source asset or on the destination chain in the destination asset, with a
  decimal-integer `minimumAmount` and an integer deadline no earlier than the order's output
  deadline; and its payment details name the registry's depository.
- With `useDepositAddress`, the quote is exactly one ERC-20 `transfer` of the quoted input to its
  single-use deposit address. No order exists to bind delivery; the address is trusted from Relay.
- Every step is a transaction on the source chain from the `from` owner with no native value.

With `balance`, `quote` reads the `from` owner's balance of the source asset once, after parsing
and before `guarantees`, so no gas is estimated for a deposit that would revert. `true` reads it
through the source client, and a function, called with the options as `this`, reads it itself. A
balance below the quoted input rejects with `Funder.SourceBalanceError`, carrying the quoted input
as `required` and the balance as `held`. After `guarantees`, the balance must also cover
`maxAmountIn` plus every fee outside it charged in the source asset on the source network, such as
Tempo gas paid in the source token, or the quote is refused the same way with that total as
`required`. A reading that is not a non-negative bigint rejects with
`Funder.FundingError`. `balance` must be a boolean or a function, and `true` needs `clients`;
otherwise creation throws `Errors.InvalidConfigurationError`. It defaults to `false`.

With `spendLimit`, the route reads the source signer's remaining spending limit per token before
estimating gas, and refuses with `Funder.FundingLimitError` (`setting: 'spendLimit'`) when it is
below what the source transactions approve and pull: the quoted input once per step transaction
(twice for an approval and deposit, once for a deposit-address transfer). `undefined` means
unrestricted. A gas estimation that fails because the funding account cannot pay (insufficient funds
for gas, or a token transfer that exceeds the balance) is reported as `Funder.SourceBalanceError`
with the balance read again.

Any mismatch rejects the quote with `Funder.FundingError`. The limits are the quoted input as
`maxAmountIn`, an expiry, and one `gas` fee, not included in `maxAmountIn`. The quote never outlives the request deadline or the
verified order's deadline, which must be an integer. On Tempo it also expires after at most 25
seconds, the longest an expiring nonce allows; elsewhere those deadlines are its only bound, so a
sequence of separate transactions is never cut off between an approval and its deposit. The gas fee is twice the source client's estimated cost of every call, priced at the
client's estimated maximum fee per gas. Each call's gas is the quote's gas figure. Where the quote
gives none, Tempo estimates every call together as the one transaction it sends; elsewhere the
first call is estimated, and a later call, which depends on the approval before it, is bounded at
500,000 gas. On Tempo the fee is in the
chain's configured fee token, or else the source asset, in its atomic units; elsewhere it is
native gas in wei at the zero address.

The default `submit` rebuilds and reverifies the calls from the saved quote and needs a source
client whose account is the `from` owner. On Tempo it sends every call as one atomic transaction
paying fees in the declared fee token, with an expiring nonce valid only until the quote expires.
Elsewhere it sends each call in order and waits for its receipt. Before each signature, the prepared
gas limit times its maximum fee per gas must be positive and fit in what remains of the saved gas
fee, and the request must not be cancelled. The quote must not have expired before the first
signature; once an approval is broadcast, its deposit follows. A reverted source transaction fails
the submission. It returns Relay's request ID as the reference. With the default `submit` or the
default `status`, the route awaits `saveReference` with that request ID first, so nothing is signed
until the reference is saved; a failed save submits nothing. The default `status` polls Relay by
that request ID, so with it the route returns the request ID whatever a custom `submit` returns,
and never polls Relay with another reference. Only a custom `submit` with a custom `status` keeps
its own reference: the route does not save the request ID, and the funder saves the reference the
callback returns once it settles.

The default `status` polls Relay's `/intents/status/v3` by the saved reference, or else the quoted
request ID. `refund` is `refunded`, `failure` is `actionRequired`, `waiting`, which means Relay
has seen no deposit, is `refunded` once the saved order's output deadline, or for a deposit-address
quote signed on Tempo its quote expiry, is more than 60 seconds behind the local clock; a
deposit-address quote's order data is not validated, so its deadline is never read; otherwise it
is `pending`, as are `depositing`, `pending`, `submitted`, and `delayed`. `success` must list destination transaction
hashes, at most eight. With a destination client, each needs a successful receipt, checked only
while the request is not cancelled: a reverted one is `actionRequired`, and one not yet visible or
unreadable is `pending`. Network failures, including a body that fails to arrive, and HTTP 429 or
5xx responses are also `pending`, so polling retries them until the deadline; cancellation still
rejects. Any other failed request,
malformed success, or unknown status is a `Funder.FundingError`.

A route created with `clients` also exposes `balance`, which reads an account's ERC-20
`balanceOf`, or its native balance for the zero address, through that chain's client.
`CrossChainFunder.create` uses it when no `balance` option is set. After `status` confirms a
delivery to an account, its balance reads wait until the client's head reaches the latest delivery
block and read at that head, so a lagging RPC node cannot hide the delivery. A head or pinned read
that fails is retried too. Four attempts, 250 milliseconds apart, that never read the balance at or
after that block are a `Funder.FundingError` carrying the last RPC failure.

Its `status` names Relay's destination `txHashes` as `destinationTxs`, and a route created with
`clients` also exposes `delivered`, which sums the ERC-20 `Transfer` logs of the account's token to
its owner in one destination receipt. A failed transaction, a value that is not a 32-byte hash, and
the native asset count as nothing delivered.

Custom callbacks own what they replace:

- `guarantees({ quote, request })` validates executable source debits, gas and approval maxima, and
  quote validity, and returns the limits `{ maxAmountIn, fees, expiresAt }`. The library does not
  invent those values from a quote estimate.
- `submit({ quote, limits, request })` signs and submits wallet actions within `limits`, the
  validated limits saved with the bounded quote. The saved quote is revalidated against the request
  first. It returns the reference that names its submission for `status`, such as a custody
  transfer ID, which is saved only after it returns.
- `status(operation, { signal })` verifies provider state, using the saved quote and ID when no
  submission reference was saved.

`useDepositAddress: true` requests a strict, single-use deposit address while retaining
exact-output semantics and the configured refund account. Unsupported origin chains reject the
quote; the adapter never silently downgrades to an open-ended address or changes the trade type.
Executors validate the deposit transfer and await completion exactly as for contract deposits.
Quote requests include protocol data so contract-deposit executors can recompute and validate order
IDs.

### Stargate

`StargateRoute.create(options)` is a bounded route that bridges a token from Tempo through
Stargate's OFT, delivering the exact output, as the Relay route's sibling: it signs with the
source chain's Viem client in `clients` and builds every call locally from checked values.
`oft`, `token`, and `feeWrapper` (LZEndpointDollar) are EVM addresses; `endpointIds` maps each
destination chain ID to its LayerZero endpoint ID, a positive uint32, and `destinationTokens` maps
it to the token Stargate delivers there. Both must be plain objects. `quoteTtlMs` is an integer
from 1000 to 25000 and defaults to 25000, the longest an expiring nonce allows; `name` defaults to
`stargate` and `scanUrl`, an absolute HTTP(S) URL, to `https://scan.layerzero-api.com`. Any invalid option throws
`Errors.InvalidConfigurationError` at creation. `StargateRoute.tempoUsdce` configures Stargate's
USDC.e OFT on Tempo mainnet (`0x8c76e2F6C5ceDA9AA7772e7efF30280226c44392`), its LZEndpointDollar
(`0x0cEb237E109eE22374a567c6b09F373C73FA4cBb`), and native USDC on Base, endpoint 30184.

A request is declined with `Funder.FundingError`, before any read, when its source asset is not
`token`, its destination chain has no endpoint ID or delivered token, or the destination asset is
not the delivered token. Tokens with different decimals are declined, because the send is sized in
the source token's units and the exact output is in the destination's; a source chain that is not
Tempo is declined too, because only Tempo's fee wrapper turns the source token into the LayerZero
fee.

`quote` sizes the amount sent with `quoteOFT` so its receipt covers the exact output: starting from
the output, it scales the amount by the quoted receipt ratio, rounded up, for at most four rounds,
then steps it down at most twice while the receipt still covers the output. An amount above the
OFT's current maximum, a zero receipt, or a receipt still short after four rounds rejects with
`Funder.FundingError`. `quoteSend` gives the messaging fee, which must be positive with no
LayerZero token fee. With `balance` (`true` for the source client, or a function called with the
options as `this`), a balance below the amount plus the fee rejects with `Funder.SourceBalanceError`
before gas is estimated, and a balance below that plus the declared gas fee rejects the same way
after it. The quote's `amountIn` and `maxAmountIn` are the amount plus the messaging fee, which is
listed as an included `provider` fee, as is the pool's fee, the amount beyond the exact output, when
positive; the `gas` fee, outside the input, is twice the estimated gas
of the five calls together at the client's maximum fee per gas, in the source token. With
`spendLimit`, the signer's remaining limit must cover twice the amount plus messaging fee of
`token`, and twice the fee of `feeWrapper` (LZD), before gas is estimated, otherwise the quote is
refused with `Funder.FundingLimitError` (`setting: 'spendLimit'`); `undefined` means
unrestricted. A failed gas estimation is reported as for the Relay route. The quote
expires after `quoteTtlMs`, or at the request deadline when that comes first, rounded down to the
whole second the transaction's `validBefore` names, and saves the
endpoint ID, amount, fee, and expiry as its data.

`submit` checks the saved data against the quote and needs a source client that signs as the `from`
owner and a `saveReference`. It sends five calls in one atomic Tempo transaction that pays fees in
the source token, uses an expiring nonce, and is valid only before the quote expires: approve the
fee to the fee wrapper, wrap it into LZD for the `from` owner, approve the LZD to the OFT, approve
the amount to the OFT, and `sendToken` with the exact output as `minAmountLD` and the `from` owner
as refund address. The prepared gas limit times its maximum fee per gas must be positive and fit in
the quote's gas fees in the source token, and the quote must not have expired. The signed
transaction's hash is saved with `saveReference` before it is broadcast; a failed save broadcasts
nothing. A broadcast that returns another hash, or a reverted source transaction, rejects with
`Funder.FundingError`. The reference is the transaction hash.

The hash is saved before broadcasting, so `status` reports an operation with no saved hash as
`pending` while a live submitter could still sign and send it, and as `refunded` once the source
chain's latest block is more than 60 seconds past the quote's expiry. A malformed reference is
`actionRequired`. A reverted source transaction is `refunded`. One with no receipt is `refunded`
past the same expiry margin, and `pending` until then; either stays `pending` while the block
cannot be read, and a receipt read that fails otherwise is `pending`. A landed send is then looked up on LayerZero Scan
at `/v1/messages/tx/{hash}`, with fetch called without a receiver. Not found, rate limited, server
errors, network failures, and an unreadable body are `pending`, unless the request was cancelled;
another HTTP error, a body without a message list, an unknown status, or a delivery without a
destination transaction hash rejects with `Funder.FundingError`. `INFLIGHT` and `CONFIRMING` are
`pending`; `PAYLOAD_STORED`, `FAILED`, `BLOCKED`, `APPLICATION_BURNED`, `APPLICATION_SKIPPED`,
`UNRESOLVABLE_COMMAND`, and `MALFORMED_COMMAND` are `actionRequired`; `DELIVERED` completes with
the destination transaction as `destinationTxs`, which, with a destination client, needs a
successful receipt like a Relay delivery. The route reads balances and delivered amounts through
`clients` like `RelayProtocolRoute`.

### Cancellation

`Payment.Context.signal` is the request's only cancellation source: adapters pass it through, and
funders receive it in `Funder.Context`. mppx uses request-local challenge hooks. The x402 adapter
matches hooks to their request by challenge identity and serializes only signing for its shared
client; HTTP requests and funding remain concurrent. CLI extensions forward a signal when their host supplies one.

The pipeline checks cancellation before funding, after preparation, and before returning for
signing. Relay funding stops waiting and aborts active quote and status work; queued work checks
cancellation before submission. EVM quote and execution requests carry the request signal, and the
Privy route rechecks it immediately before executing. Custom funders and executors must honor the
signal before each external submission. Aborting cannot reverse a submitted transaction; durable
operations remain available for reconciliation.

## Lifecycle callbacks

The paid Fetch function calls `onPaymentRequired`, `onFundingComplete`, `onPaymentReady`, and
`onPaymentFailed`, each with the operation ID and the requirement; `onFundingComplete` adds the
funder name and receipt, and `onPaymentFailed` the error and the credentials sent. It calls
`onPaymentComplete` after a paid response; see [Completion](#completion). Callbacks are observability signals, not
an authorization interface. Applications must not place credentials, signatures, authorization
headers, or private keys in callback data.

## Invariants

- Policy runs after challenge selection and before credential creation.
- Policy trusts only the `currency` and `decimals` a funder vouches for from configuration.
- Every paid request has one operation ID and signal, shared by its hooks, funders, and callbacks.
- The protocol client retains ownership of challenge selection, signing, and request retry.
- Only plans returned by `Payment.plan` can be funded.
- A disposed wrapper or x402 binding never creates credentials.
- Funding never changes the challenged network or requested output asset.
- Included EVM funding keeps input, output, route, client, and account on one chain.
- Relay funding preserves the configured challenged destination and confirms its balance before
  credential creation.
- Exact output is fixed by the payment; input is bounded by quote and slippage policy.
- Provider-managed routes are an explicit exception: input is estimated, provider slippage is
  requested, actual spend is reported afterward, and hard funding budgets reject the route.
- Only application-configured funders and routes may execute.
- Paid-server metadata cannot introduce executable contracts, programs, spenders, or calldata.
- Plain payment data is copied and frozen at trust boundaries, keeping array length and holes and
  never invoking accessors. Opaque clients and wallet contexts retain their runtime identity.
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
- A completed route that fails the post-balance check raises `Funder.FundingRecoveryError`.
- Payment failure after funding does not reverse the funding operation.
- `deadlineMs` bounds route execution data and quote timeouts. It is not a general HTTP or RPC
  execution timeout.

## Security model

Payment challenges, protocol metadata, RPC responses, quotes, and HTTP responses are untrusted.
Applications configure the payment clients, accounts, tokens, funders, and routes they trust.
Importing a named adapter does not make server-supplied execution data trusted. See
[SECURITY.md](./SECURITY.md) for the trust model and operational guidance.

## Conformance

An implementation conforms to this specification when:

- Free responses pass through without invoking a payment hook.
- A selected payment is normalized before policy and preparation, and malformed challenges are
  rejected with `Policy.InvalidPaymentError`.
- Each request's payment context reaches every hook, funder, and event unchanged.
- Policy rejection prevents credential creation.
- Funders are selected in configuration order and only the first match prepares funds.
- Plans not issued by `Payment.plan` are rejected before any funder runs.
- Directly funded payments do not execute an acquisition route.
- Currency-denominated limits fail closed without currency and decimals vouched for by the matching
  funder, and per-asset limits reject unlisted assets.
- Only `charge` payments pass policy, and without `allowRepay` one wrapper prepares at most one
  payment per operation ID.
- mppx and x402 adapters preserve their upstream clients' payment responsibilities.
- A disposed wrapper rejects with `MachineFetch.DisposedError`; the x402 adapter prevents simultaneous bindings to one
  client, and a disposed binding rejects before any upstream call.
- EVM acquisition uses exact output, bounded input, a bounded deadline, and post-balance
  verification.
- EVM and relay quote failures cannot suppress valid independent candidates.
- Route, relay, and observer failures cannot bypass policy.
- Outcomes in which funds may have moved raise `Funder.FundingRecoveryError`.

## Built-in operation stores

Operation persistence is explicitly selected; `CrossChainFunder.create` never defaults to volatile state.
Every store is exported from `machine-fetch/stores`.
`MemoryStore.create()` is for tests and demos, isolated per factory call.
`LocalStorageStore.create({ prefix?, storage?, locks? })` uses browser
localStorage plus required origin-scoped exclusive Web Locks for claims and reference attachment.
`FileStore.create({ directory })` is for small Node applications on local POSIX filesystems;
it throws `Errors.OperationStoreError` when it cannot create the directory, and
`Errors.InvalidConfigurationError` when the directory is not owned by the current user, is writable
by group or others, or the platform has no user IDs.
It publishes flushed immutable files with atomic hard links; filenames hash IDs, directories default
to `0700`, and records to `0600`. Existing directory modes are retained. It syncs the directory
before returning publication success. A claim creates at most 100 numbered generations per ID
since its last prune; a claim past the last throws `Errors.OperationStoreError`. Reads walk every
existing generation, so an operation that an earlier, unbounded version claimed beyond the limit
stays visible to `get` and `list`. Every file is published only if absent, so the first value
wins. A generation's reference file records either its reference or a release marker, so a release
and a reference can never both succeed. Its completion file records either the time `complete`
first recorded or the release marker, so a release and a completion can never both succeed either:
a release publishes its marker in the reference file, then in the completion file, and throws
`Errors.OperationStoreError` (`Cannot release a completed operation`) when a completion time is
there first, in which case the operation stays completed; a completion that finds the release marker
there throws `Unknown operation`. A read that finds a released reference file without a completion
file, as a 0.4 worker's release or an interrupted one leaves it, publishes the release marker there
first, so a generation reads as released, and the next claim starts a new generation, only once no
completion can follow. A reference that races the completion of an operation without one may still
attach, and the operation then reads as completed with that reference. Records are deleted only by
`prune`.
`prune` first publishes a marker naming the generation after the pruned one, then deletes the
pruned generations' files, newest first. Reads start past every marker, so a pruned ID reads as
absent at once and its next claim starts a new generation that no leftover file can reach. Every
read checks that no marker appeared while it read, and reads again otherwise, so concurrent workers
never see a half-deleted generation, such as a submitted one without its reference; a claim that a
prune overtakes claims again past it, and a reference, release, or completion that a prune
overtakes throws `Errors.OperationStoreError` (`Unknown operation`). A prune interrupted while
deleting leaves files no read reaches, and the next `prune` finishes deleting them. Markers stay, a
few bytes per pruned ID.
Generation 0 keeps the original file names, records stay in the format 0.4 reads, and reference
files hold only references and release markers, as 0.4 writes them, so workers on 0.4 and on this
version can share a store during a rolling upgrade or a rollback and contend for the same claims.
Workers on 0.4 ignore completion files: as before this version, they may release, or attach a
reference to, an operation completed without a reference, which this version still reads as
completed, and once a 0.4 worker released it, a 0.4 claim may start a new generation for its ID.
They also do not know prune markers: call `prune` only once every worker sharing the directory runs
this version. Concurrent claim
losers never submit; a reference cannot overwrite a different winner. Temporary files older than
one hour, left by interrupted writes, are removed when the store is created; newer ones are
ignored.

All stores implement `get`, `list`, `claim`, `setReference`, `release`, `complete`, and `prune`.
`list` returns every claimed, unreleased, unpruned operation with its reference when attached;
operations are retained until pruned, so applications reconcile listed operations without
`completedAt` with `recover`. The file store derives listed IDs from
generation-0 records and prune markers and rejects a record whose ID does not hash to its file name. `release` removes
only an operation without a reference. Returned snapshots cannot mutate stored state. Same-reference
retries are idempotent; missing operations, conflicting references, and empty or NUL-containing
references fail, whether written or loaded. Persistent stores use versioned JSON with
collision-safe bigint encoding and require otherwise JSON-serializable quote data.

Persistent stores validate every loaded record against the operation schema: non-empty `id`,
`route`, and `requirementKey`; a `request` whose `operationId` is the same ID, a bigint `amountOut`, integer `deadlineAt`
and slippage, and complete EVM accounts; a `quote` with bigint amounts, a non-empty `reference`, an
integer `expiresAt`, and bigint `maxAmountIn` and fees when present; and a valid optional
`reference`. Anything else throws `Errors.OperationStoreError`. Invalid records and I/O or quota errors are
never interpreted as missing operations. Records are format version 1, which machine-fetch 0.4
reads, so a store shared with 0.4 workers, including localStorage shared with tabs running an older
bundle, stays readable by both: `request.deadline` and `quote.expiresAt` are in Unix seconds,
rounded so a 0.4 reader never sees a deadline pass early or a quote outlive its expiry, and a
top-level `milliseconds` object, which 0.4 ignores, holds the exact `deadlineAt` and `expiresAt`.
Readers use `milliseconds` when it matches the seconds, the seconds otherwise (0.4 drops it when it
rewrites a record), and reject a mismatched one. There is no automatic deletion, other migration,
retry submission, or memory fallback; `prune` deletes only when called.

Browser retention depends on browser storage policy and user clearing; the memory implementation
has no restart durability. File storage is not a distributed database or network-filesystem lock.
Applications retain their payment operation IDs separately and choose storage appropriate to their
recovery requirements. All metadata is plaintext and must exclude secrets and credentials.
