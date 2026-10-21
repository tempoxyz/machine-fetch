# machine-fetch

## 0.3.2

### Patch Changes

- 49099ad: Budget an access key's spending limit for Tempo auto-swap. `autoSwap: { spendLimit }` reads the signer's remaining limit per input; because a swap's `approve` and the DEX's pull of the input each count against an access key, an input is offered only when its limit covers twice the maximum input. Ineligible inputs are dropped and the context asks Mppx 0.13.6+ to swap only from the rest (`fallback: false`), so a key that covers the input once no longer passes and then reverts in simulation.
- 6b91f4b: Give cross-chain funding a 300-second default deadline instead of the 30-second policy default, which bridges routinely outlast. A funder may declare `defaultDeadlineSeconds` for payments whose policy leaves `deadlineSeconds` unset; an explicit policy deadline still wins. `CrossChainFunder.create` takes `deadlineSeconds` (default 300), which also bounds `ensureBalance` and `recover` without their own.
- b3c427f: Let `recover` confirm a cross-chain delivery a payment already spent. `CrossChain.Status` takes optional `destinationTxs`, and `CrossChainFunder.create` a `delivered` reader (defaulting to the first route's): once the named transactions transferred at least the operation's `amountOut` to the destination owner, recovery accepts it without the balance. Payment funding still needs the balance and now says when the operation delivered but the balance no longer covers the payment. `RelayProtocolRoute` reports Relay's destination hashes and, with `clients`, reads delivered amounts from their `Transfer` logs.
- b3c427f: Keep reading the destination balance after a cross-chain route reports `completed`, every `pollIntervalMs` until the funding deadline, instead of once. Relay and LayerZero report success before Base's RPC shows the transfer, which surfaced delivered bridges as `FundingRecoveryError`. Rejected reads are retried; a malformed reading still fails at once.
- cb0aefa: Make a crash between broadcast and the saved reference reconcilable. `CrossChain.Route.submit` now receives `saveReference(reference)`, which persists a reference known before broadcasting, such as a signed transaction's hash, on the operation, so `status` can find the submission even if the process dies before `submit` returns.

## 0.3.1

### Patch Changes

- 4c6bc47: Reject the removed nested `policy` option with `Errors.InvalidConfigurationError` instead of silently dropping its limits, and keep every `RequestInit` field, including those of a `Request` or class-instance init, when removing `operationId`.
- bafeca5: Harden the Viem-backed Relay route: non-Tempo quotes last until the request or order deadline so a deposit always follows its approval; fetch is called without a receiver for browsers and Workers; a missing gas figure is estimated as Tempo's single transaction or bounded for a dependent call; transient status, body, and receipt failures keep polling; balance reads wait for, and retry at, the delivery block; steps that name a request must share one ID; one caller's cancellation no longer fails a shared chain-registry load; and status checks at most eight destination transactions.
- c9478bc: `RelayProtocolRoute.create` takes Viem `clients` and verifies, signs, and tracks Relay steps itself; `guarantees`, `submit`, and `status` become optional overrides. `CrossChainFunder.create` reads the destination balance through a route's `balance` reader when `balance` is omitted.
- a92e851: Shrink the public API toward viem, ox, and Mppx conventions. Breaking:
  
  - Errors have no `code`. Narrow with `instanceof` or on `name`; `Errors.Code`, `Policy.ErrorCode`, and `Funder.ErrorCode` are removed. `Funder.FundingError` takes an optional `hint`.
  - `fetchPaid.withOperation(id)(url, init)` is now `fetchPaid(url, { ...init, operationId: id })`. `operationId` is never sent upstream.
  - Policy fields are flat options: `MachineFetch.create({ methods, maxPayment, maxSlippageBps })` instead of `policy: { ... }`. The same applies to `MachineFetch.from`, `X402Fetch.from`, `MppxFetch.extension`, `Payment.plan`, and `CrossChainFunder.create(...).ensureBalance`.
  - `Presets` and `machine-fetch/presets` are removed. Use `Evm.tokenAccount({ token: usdc, chainId: base.id, owner })` with tokens from `viem/tokens`.
  - No longer exported: root `MaybePromise`, `Policy.Resolved` (use `Funder.Context['policy']`), `RelayProtocolRoute.Tx`, `Step`, `Item`, and `CurrencyAmount`, and Privy SDK mirror types other than `PrivyRoute.Client` and `PrivyRoute.Options`.
- 1c38c28: Reject Tempo auto-swap and Mppx machine-token payments under `maxFundingSpend` instead of silently allowing unbounded debits, and keep the built-in Tempo context out of a CLI extension's `compose`.
- cec3535: Swap on Tempo with no funder: every Mppx entry point now auto-swaps Tempo stablecoins under machine-fetch policy, configured with `autoSwap`. Removes `TempoDexFunder` and the `machine-fetch/tempo` subpath.

## 0.3.0

### Minor Changes

- 3fd5d61, 5651a5e: Rebuild machine-fetch around explicit funders, durable cross-chain funding, and per-request
  payment operations.
  
  Added:
  
  - `planPayment` and `fundPayment` to inspect and fund a payment before credentials are created.
    Only plans returned by `planPayment` can be funded.
  - `crossChainFunder` for exact-output funding across networks with durable operation stores
    (`memoryStore`, `localStorageStore`, `fileStore`), per-asset `maxFundingSpend` limits,
    `ensureBalance` replenishment, and status-only `recover`. Every store implements `list()`, so an
    application can reconcile each saved operation after a restart.
  - Routes: `relayProtocolRoute` with application-owned signing, and provider-managed
    `privyEvmRoute` and `privyCrossChainRoute`.
  - `tempoDexFunder` for Tempo auto-swaps through Mppx, the `mppxExtension` Mppx CLI extension, a
    custom Fetch transport for `x402Fetch`, and the `tempoOusdAccount`, `baseUsdcAccount`,
    `tempoOusdToken`, and `baseUsdcToken` presets.
  - A per-request `PaymentContext { operationId, signal, payer? }` passed to every hook, funder, and
    event. `fetchPaid.withOperation(id)` uses a caller-chosen operation ID; persist it to recover
    funding interrupted by a crash. `mppxExtension().preparePayment` accepts the same `operationId`
    and returns the funder's `funding` receipt beside `credentialContext`.
  - A `payer` option on `machineFetch`, `mppxFetch`, `x402Fetch`, and `mppxExtension`, also accepted
    per call by `fundPayment` and `preparePayment`. `crossChainFunder` and `evmFunder` reject a
    payment whose payer is not their destination or funding account before any funds move.
  - A stable `code` on every error, with `PolicyErrorCode` and `FundingErrorCode` exported, and
    `FundingRecoveryError { operationId, reference? }` whenever funds may have moved. Minor releases
    may add error codes and event types.
  - Credential context typed by payment client: x402 rejects funders that return context at compile
    time.
  - One naming pattern for every export: factories are `<scope><Kind>` (`crossChainFunder`,
    `relayProtocolRoute`, `fileStore`), `from<Client>` adapts a client, and `operationId` is the only
    name for a payment's identity.
  
  Breaking changes from 0.2.2:
  
  | 0.2.2 | 0.3 |
  | --- | --- |
  | `machine-fetch/mppx`, `machine-fetch/x402`, `machine-fetch/evm` | `machine-fetch/adapters/mppx`, `machine-fetch/adapters/x402`, `machine-fetch/funders/evm`; shared types in `machine-fetch/interfaces` and `machine-fetch/interfaces/evm` |
  | `machineFetch({ payment, sources })` | `machineFetch({ client, funders })` |
  | `PaymentSource`, `PaymentSourceContext` | `Funder`, `FundContext` (adds `operationId`, `signal`, and `payer`) |
  | `evmPayWith`, `defineEvmRoute` | `evmFunder`, `evmRoute` |
  | `EvmRouteQuote`, `EvmRouteQuoteParameters`, `EvmRouteExecutionParameters` | `EvmQuote`, `EvmQuoteRequest` (with `account` and `operationId`), `EvmExecuteRequest` |
  | `normalizeMppxChallenge`, `normalizeX402Payment` | `mppxRequirement`, `x402Requirement` |
  | `maxPayment: 100_000n` | `maxPayment: [{ network, asset, amount: 100_000n }]`; payments in unlisted assets are rejected |
  | `FundingReceipt { source, network, assetIn, amountIn, assetOut, amountOut }` | `{ status: 'available', network, asset, amount }` or `{ status: 'acquired', route, input: { network, asset, quotedAmount, amount? }, output: { network, asset, amount }, reference? }` |
  | `BoundPaymentClient.fetch(input, init)`, `beforePayment(requirement)` | `fetch(input, init, context)`, `beforePayment(requirement, context)` |
  | Events without correlation | every `MachineFetchEvent` carries `operationId` |
  | Errors without codes; `TypeError` for invalid options | `code` on every error; invalid options use `INVALID_CONFIGURATION` |
  
  Safety behavior:
  
  - A currency `maxPayment` is evaluated only with `currency` and `decimals` from a matching
    funder's `resolve`; challenge metadata alone is rejected with `INVALID_PAYMENT`. Use asset
    limits for payments that no funder resolves.
  - `deadlineSeconds` must be from 1 to 86400, `sameCurrencyOnly` a boolean, and payment decimals an
    integer from 0 to 255.
  - Challenge amounts must be canonical decimal integer strings, EVM networks canonical
    `eip155:<chainId>`, Mppx chain IDs positive safe integers, and x402 challenges version 2;
    otherwise the payment fails with `INVALID_PAYMENT`.
  - A disposed wrapper or x402 binding rejects with `DISPOSED`, and a bound x402 client rejects
    credential creation outside its binding.
  - `onEvent` observers run asynchronously and never delay payment.
  
  Requires Node 22+, `viem` 2.57.1+, and, for the adapter you use, `mppx` 0.12 or 0.13, or
  `@x402/core` and `@x402/fetch` 2.25+. The package no longer ships source maps. Documentation is
  plain Markdown in the repository.

### Patch Changes

- de5dcae: Use viem's chain-specific token constants for built-in Tempo currency addresses.

## 0.2.2

### Patch Changes

- 398514a: Rewrite the specification around the implemented payment and funding model.

## 0.2.1

### Patch Changes

- 8d90ed2: Document the current architecture and proposed relay-backed payment account API.

## 0.2.0

### Minor Changes

- d95ca44: Add direct Mppx and x402 Fetch wrappers and simplify payment policy, funding, and raw-fetch options.

## 0.1.1

### Patch Changes

- b462075: Refactored the Mppx adapter around public Mppx types and x402 helpers, colocated tests with source, and added live HTTP integration suites.
- 2a3d5d3: Make OUSD-funded Tempo auto-swaps the primary usage examples.
- 7871cda: Move the package to `tempoxyz` and add automated verification, package previews, and releases.
- e4ac21b: Fix README status badges and document the ESM runtime requirement.
