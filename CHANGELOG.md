# machine-fetch

## 0.6.2

### Patch Changes

- 9a89e2b: Raised the `viem` peer floor to 2.58.10, the first release whose `ws` is patched for GHSA-37g9-w4hg-h9qr.

## 0.6.1

### Patch Changes

- c58d8af: Sized the gas fee of Stargate and Relay Protocol quotes on Tempo by preparing the transaction the source client signs, so a client that fills more gas than an estimate, such as one signing with an access key, no longer fails with `gas exceeds the quoted fee`. A built-in route that refuses a submission before signing now releases the claim and fails with a plain `Funder.FundingError` instead of `Funder.FundingRecoveryError`.

## 0.6.0

### Minor Changes

- a690e41: `MppxFunder.from` takes `zone`, the `zone` of mppx's `tempo.charge`, and skips funding charges mppx pays from that Zone's balance. `MppxFunder` and `MppxFunder.requirement` reject challenges whose amount or EVM network is not canonical with `Policy.InvalidPaymentError`, and a payment whose challenge expired during funding no longer uses up its operation ID. The examples and guides set `maxPaymentRetries: 1` so an mppx client funds and signs one payment per request, and the access-key swap example keeps mppx's parity cap on the swap.
- 4c42f43: Removed `MppxFetch` and the built-in Tempo auto-swap funder: mppx's own client now enforces `maxPayment`, budgets and receipts, and swaps Tempo stablecoins with `tempo.charge({ autoSwap })`. Added `MppxFunder.from`, which passes machine-fetch funders to mppx's `funders` option.

### Patch Changes

- 7476255: Clarified the `Payment.Hooks` `paymentFailed` reference: a client that may have sent the payment while signing does not call it. Dropped references to the removed Tempo auto-swap funder from the `Payment.Client` and `Funder.FundingLimitError` references.
- 20f9ce1: `StargateRoute` checks cancellation again after signing and after saving the transaction hash, so a request cancelled meanwhile broadcasts nothing. Reconciling an operation read without a reference rereads it before accepting a `refunded` or `actionRequired` status, and polls again with a reference another worker saved since, only when the reread operation is the same claim. `RelayProtocolRoute` rejects orders whose addresses are not spelled `0x` and 40 hex digits, or whose `extraData` is not even-length `0x` hex.

## 0.5.1

### Patch Changes

- 15e96c5: The mppx adapter now reads a challenge as x402 only when mppx translated it from an x402 response, requires Tempo and EVM challenges to name `methodDetails.chainId`, and counts a Tempo push payment as paid when credential creation fails. x402 schemes other than `exact` are rejected as non-charge payments, and Relay status no longer reads a deposit-address quote's order deadline.
- ca205f5: The optional mppx peer dependency now accepts mppx 0.17 through 0.21.

## 0.5.0

### Minor Changes

- b351fc4: `CrossChainFunder` takes one or several source accounts, quotes them with `quote` without claiming an operation, saves operation metadata, marks settled operations complete, and raises `CrossChainFunder.OperationMismatchError` when an operation ID is reused for other terms. Relay and Stargate routes accept a `spendLimit` reader for access keys and report a balance-related gas estimation failure as `Funder.SourceBalanceError`; their Tempo detection no longer imports Viem's Tempo chain config.
- b351fc4: Every error has a literal `name` (`Errors.Name` lists them), a `docsUrl` to its own heading in the API reference, and a `version`; messages now end with `Details:`, `Docs:`, and `Version: machine-fetch@x.y.z` lines, in that order.
- 1dd7cc2: `EvmFunder.create` now enforces `maxFundingSpend` on bounded routes (`enforcesFundingSpend: true`), caps same-currency quotes at the payment amount plus `maxSlippageBps`, and raises `Funder.FundingRecoveryError` when a bounded route reports spending more than `maxAmountIn`. Its `resolve` vouches only for configured token `currency` and `decimals`, and each acquisition, including the wait for the account lock, times out after the funding deadline plus `timeoutMs`, releasing the lock.
- 0f66081: `MachineFetch.create({ client, ...options })`, from the root entry, is now the one way to build a paid Fetch; `MachineFetch.from`, the mppx-backed `MachineFetch.create({ methods })`, and `X402Fetch.from` are removed, and protocol entries only adapt clients. Migrate `MachineFetch.create({ methods, autoSwap, ...options })` to `MachineFetch.create({ client: MppxFetch.client(Mppx.create({ methods, polyfill: false }), { autoSwap }), ...options })`, `X402Fetch.from(x402, { fetch, ...options })` to `MachineFetch.create({ client: X402Fetch.client(x402, { fetch }), ...options })`, and `MachineFetch.from(client, options)` to `MachineFetch.create({ client, ...options })`. Each constructor rejects the other's options with `Errors.InvalidConfigurationError`, so a policy field, funder, or `authorize` left in an adapter's options, or `autoSwap` or `fetch` left in `MachineFetch.create`'s, fails instead of being ignored. A new `tokens` option of `MachineFetch.create` and `Payment.plan` takes trusted `Payment.Token` entries, `{ network, asset, currency, decimals }`, as the currency and decimals of payments no funder vouches for; the new `Evm.token({ token, chainId })` in `machine-fetch/evm` builds one from a Viem token, so `tokens: [Evm.token({ token: usdc, chainId: base.id })]` with `maxPayment: { value: '1', currency: 'USD' }` caps x402 USDC on Base without a funder; a server value that conflicts with a configured token rejects the payment with `Policy.InvalidPaymentError`.
- 1dd7cc2: Support mppx 0.15. The mppx peer range is now `>=0.13.6 <0.16`, which drops 0.12: the `fallback: false` auto-swap allowlist needs 0.13.6 or later.
- b351fc4: The root entry no longer depends on Mppx: mppx clients adapt through `MppxFetch.client` in `machine-fetch/mppx` (with the `AutoSwap` types), and `mppx` is an optional peer. Every entry loads in Cloudflare Workers, `FileStore.create` outside Node.js throws `Errors.InvalidConfigurationError` when used, and module return types (`MemoryStore.MemoryStore`, `RelayProtocolRoute.RelayProtocolRoute`, `MachineFetch.Options`, and others) are named so consumers' inferred declarations stay portable.
- b351fc4: Breaking naming pass: durations are milliseconds with an `Ms` suffix (`deadlineSeconds` → `deadlineMs`, `defaultDeadlineSeconds` → `defaultDeadlineMs`, Stargate `quoteTtlSeconds` → `quoteTtlMs`) and timestamps are Unix milliseconds with an `At` suffix (route requests' `deadline` → `deadlineAt`; EVM and cross-chain quotes' `expiresAt` are now milliseconds,; stored operations keep record format 1 in Unix seconds, with the exact milliseconds alongside). `Policy.Money` and `Evm.amount` take `value` instead of `amount`, `FileStore.create` takes `{ directory }`, `'provider-managed'` is `'providerManaged'`, and `Evm.amount.Parameters`, `Evm.tokenAccount.Parameters`, and `PrivyRoute.SwapParameters` are `Evm.amount.Options`, `Evm.tokenAccount.Options`, and `PrivyRoute.SwapRequest`.
- b351fc4: Operation stores persist caller-supplied `metadata` (a JSON object of at most 4096 bytes), record settlement with `complete(id)`, and delete settled operations with `prune({ completedBefore })`. **Breaking:** `list()` now returns `{ operations, errors }`, reporting unreadable records per item instead of failing, and `claim()` validates operations like stored records. The new `OperationStore` module exports the built-in stores' `serialize` and `deserialize` for custom stores.
- 1dd7cc2: Pay at most once per operation: Mppx paid retries default to one, a second payment under an `operationId` needs `allowRepay`, and only `charge` intents pass policy. A currency `maxPayment` now trusts only the `currency` and `decimals` a funder vouches for with `Funder.Resolution`, `MppxFetch.client` rejects a polyfilled `globalThis.fetch`, and `MppxFetch.createCredential` gates signing for hosts that drive Mppx directly.
- b351fc4: Added `authorize` and `Budget.create` to cap spend across concurrent payments, the `onPaymentComplete` observer and `MachineFetch.receipt` for MPP and x402 receipts, and `Payment.quote` with the optional `Funder.quote`. Signing failures now fire `onPaymentFailed`, and x402 spend-control rejections raise `Policy.LimitExceededError`. Breaking: protocol clients' `bind` receives `{ beforePayment, paymentFailed }`, plans carry `trusted`, and `onPaymentFailed` events carry `credentials`.
- 9014389: **Breaking:** the package has six entry points instead of eleven. `machine-fetch/relay`, `machine-fetch/stargate`, and `machine-fetch/privy` are merged into `machine-fetch/cross-chain`, and `machine-fetch/stores/memory`, `machine-fetch/stores/local-storage`, and `machine-fetch/stores/file` into `machine-fetch/stores` with `OperationStore`, which moves there from `machine-fetch/cross-chain`; modules and members are unchanged, so only import paths move. Every module stays tree-shakable, and outside Node.js `FileStore.create` from `machine-fetch/stores` throws `Errors.InvalidConfigurationError`.
  
  Added `Payment.requirementKey({ requirement })`, the identity of a payment's terms that cross-chain operations record, so a host can confirm that a retry after a crash is for the same payment as the `operationId` it saved.
  
  The package no longer ships TypeScript sources, source maps, declaration maps, or `SPEC.md`.
- b351fc4: Tempo auto-swap now enforces `maxFundingSpend` through Mppx's `maxAmountIn` instead of rejecting it, always sends Mppx an exact input allowlist (`fallback: false`), adds `autoSwap: { tokens, only: true }` and OUSD to the default inputs, and reports an `acquired` funding receipt for a swap a `balance` reader proved necessary. A failed read of a swap input now skips that input, `spendLimit` is also checked for the requested token, a configured token with no TIP-20 address is rejected, and the Tempo funder implements `Funder.quote`.

### Patch Changes

- 1dd7cc2: Cross-chain funding now bounds a same-currency route's maximum input by the output plus slippage at parity (plus the provider fees it declares), treats a bounded route that reports spending above its maximum as needing reconciliation, and fails a claim cancelled before submission with a plain `Funder.FundingError` once it is released. The Relay route saves its request ID before signing, reports a request with no deposit as `refunded` once its order deadline passes, and refuses orders whose refunds do not go to the sender or close before the order.
- 1dd7cc2: The custom funder example now matches only Tempo charges in integrator-configured tokens and returns a `Funder.Resolution` that vouches for their `currency` and `decimals`, so a currency `maxPayment` applies to it.
- b351fc4: Documented every public member and entry point in the shipped declarations, wrote mppx in lowercase in prose, and replaced stale references to internal names (`planPayment`, `fromMppx`) with `Payment.plan` and `MppxFetch.client`. The README now flags the package as pre-1.0 and unaudited, and `SECURITY.md` asks for reports at security@tempo.xyz.
- b351fc4: License the package under MIT OR Apache-2.0, matching the Tempo MPP SDKs.
- 8d08b09: `FileStore` records the completion of an operation without a reference in its completion file instead of its reference file, which held a value machine-fetch 0.4 cannot read: one such completion made every `list()` on 0.4 workers sharing the directory throw, and `get` fail for that ID. A release now settles against completion in the completion file too, so the two still exclude each other, and a read finishes a release that 0.4 or an interrupted worker left. A reference that races the completion of an operation without one may now attach to it.
- 369334b: Bump `hono` and `@hono/node-server` to patched versions.
- b351fc4: Examples, scripts, and docs use `MachineFetch.create` with `MppxFetch.client`; `EvmRoute.EvmRoute` is an interface, so declarations that infer it stay portable on TypeScript 5.0.
- f5a2369: Supported mppx 0.16. The mppx peer range is now `>=0.13.6 <0.17`. `MachineFetch.create` also rejects mppx 0.16's `identity` option (formerly `attestation`), which belongs to `MppxFetch.client`.
- b351fc4: Added the changelog to the package. Releases are published with npm provenance through trusted publishing.
- b351fc4: Release an operation ID through the payment client's `paymentFailed` hook only while the failed payment still owns it, and keep in-flight reservations apart from the bounded paid set. A forged plan's error now names `Payment.plan`.
- b351fc4: Documented budgets and `authorize`, payment receipts, `Payment.quote`, multi-source cross-chain funding, access-key spending limits, operation ID mismatches, store pruning, Tempo auto-swap under `maxFundingSpend`, and optional `mppx` in the README, SPEC, SECURITY, and integration guides.
- 1dd7cc2: Relay Protocol quotes declare Relay's itemized relayer and app fees as provider fees inside the input, validated against the source asset and the quoted input, so the cross-chain same-currency cap admits honest Relay quotes and still refuses undeclared markups. On OP-stack source chains (OP Mainnet, Base, and their Sepolia testnets) the Relay gas bound and the signing check include the L1 data fee.
- b351fc4: Review follow-ups for the operation stores, funders, and adapters:
  
  - `FileStore.prune` is safe while other workers use the directory. It publishes a marker naming the generation after the pruned ones before deleting anything, reads start past every marker, and every read, claim, and write checks that no prune overtook it, so no worker sees a submitted operation as unsubmitted or attaches a stale reference or release to a later claim. A prune interrupted while deleting is finished by the next one. Markers stay, a few bytes per pruned ID.
  - Stored records stay in format 1, which machine-fetch 0.4 reads, with times in Unix seconds and the exact milliseconds in a top-level `milliseconds` object 0.4 ignores, so 0.4 and this version can share a store during a rolling upgrade or rollback. Prune a shared `FileStore` only once every worker runs this version.
  - Cross-chain recovery now completes an operation whose submission saved no reference once delivery is confirmed, so it can be pruned. Stores accept `complete` without a reference and then reject `release` and `setReference` for that operation.
  - Removed spellings fail with `Errors.InvalidConfigurationError` naming the rename instead of being ignored: `deadlineSeconds` (policy options, `ensureBalance`, `recover`, `CrossChainFunder.create`), a custom funder's `defaultDeadlineSeconds`, Stargate's `quoteTtlSeconds`, and `executionMode: 'provider-managed'` on EVM and cross-chain routes. A cross-chain route with any other unknown `executionMode` is rejected too.
  - `RelayProtocolRoute.create` with a custom `submit` and the default `status` saves Relay's request ID before submitting and names the submission by it, so `status` never polls Relay with a custody reference. A negative Relay relayer or app fee (a rebate) is dropped like a zero fee instead of refusing the quote.
  - An EVM route that reports a negative or non-bigint `amountIn` raises `Funder.FundingRecoveryError`.
  - An x402 payment queued for signing behind a hung signer rejects as soon as its request is cancelled or its binding disposed, releasing its preparation. `X402Fetch` rejects a transport that is an Mppx payment wrapper.
  - `onPaymentFailed` fires once per request when a retry fails after an earlier credential.
  - `Policy.LimitExceededError` accepts a `hint`; pay-at-most-once suggests `allowRepay` and a `Budget` suggests raising its total.
  - `Errors.ErrorType` includes `CrossChainFunder.OperationMismatchErrorType`.
- 1dd7cc2: Let an operation ID retry after its credential creation fails, never forget a paid ID for a preparation that later fails, and keep the EVM account locked (reporting `Funder.FundingRecoveryError`) until a cancelled or timed-out route settles. Relay routes with a custom `submit` keep the reference it returns, Stargate quotes declare the pool fee so the same-currency cap admits them, and the file store reads generations earlier versions wrote past its claim limit.
- 1dd7cc2: The built-in Tempo funder now funds and vouches for Tempo charges only: sessions, subscriptions and other intents get no auto-swap context and no trusted metadata. It vouches for `currency` and `decimals` from its configured tokens through `Funder.Resolution`, never from the challenge, and offers only auto-swap inputs with the requested token's decimals, so Mppx's parity bound on each swap's input holds whatever the DEX quotes.
- 1dd7cc2: The x402 adapter funds concurrent requests in parallel and serializes only signing, and rejects malformed server requirement fields with `Policy.InvalidPaymentError`. `FileStore` rejects directories owned by another user or writable by group or others, caps each operation ID at 100 generations, and removes its stale temporary files on creation. Privy routes fail closed on unrecognized wallet-action statuses and bound provider text in error messages to 200 characters.

## 0.4.1

### Patch Changes

- 06430d0: Fund from an access key the chain has not published yet, as a fresh login's is until its first transaction. Every view read (the Relay and Stargate routes' source balances, Stargate's `quoteOFT` and `quoteSend`, and the EVM funder's default `balanceOf`) is now a bare `eth_call` that names no sender. viem's `readContract` sends from the client's account, and an unpublished key fails that call with `KeyNotFound`. They also estimate gas as the signing account when it signs for the funding owner, so the quoted fee covers the authorization the key attaches to its first transaction. Before, submit refused with "gas exceeds the quoted fee".

## 0.4.0

### Minor Changes

- 52fc48d: Report why routes refused to fund, with the amounts. `Funder.FundingLimitError` names the asset
  whose maximum debit exceeded `maxFundingSpend`, with `required` and `limit`;
  `Funder.SourceBalanceError`, an `InsufficientFundsError`, names the source asset a route found
  short, with `required` and `held`. Cross-chain funding now records a `FundingLimitError` for each
  bounded quote over a ceiling among the `NoRouteError` causes, where it previously dropped the quote
  without a cause. `Funder.cheapestRefusal(error, type?)` returns the refusal needing the least, so an
  application can tell the user which limit to raise or how much to add.
- 52f0326: Rank cross-chain routes by what they cost in the source asset: `amountIn` plus every `provider` fee
  in the source asset that is not `includedInAmountIn`. Ranking used `amountIn` alone, so a route
  with a separate flat fee, such as Stargate's LayerZero messaging fee, could win while debiting more.
  Gas maxima and fees in other assets still do not count. A route that declares its provider fee
  outside `amountIn` may now lose to one it used to beat.
- 0e90bdb: Add two `RelayProtocolRoute.create` options. `depositories` pins the Relay depository the
  application trusts, by chain ID: a `/chains` registry entry naming another one is refused, and so is
  an order paying another one. `balance` (`true` to read through the source client, or a function)
  reads the funding account's balance of the source asset before gas is estimated, and refuses a
  quote it cannot cover, input and source-token gas together, with `Funder.SourceBalanceError`,
  rather than sign a deposit that reverts. Pins are checked before any callback, so they also hold
  with custom `guarantees` and `submit`.
- ec03ce3: Add `machine-fetch/stargate`: `StargateRoute.create`, a bounded cross-chain route from Tempo through
  Stargate's OFT that signs with Viem clients, a sibling of `RelayProtocolRoute`. It sizes the amount
  sent with `quoteOFT` so the receipt covers the exact output, wraps LayerZero's messaging fee into
  LZD, sends the five calls in one expiring Tempo transaction paying fees in the source token, saves
  the signed transaction's hash before broadcasting, treats a reverted or dropped source transaction
  as refunded, and tracks delivery through LayerZero Scan, reporting `destinationTxs`. `balance`
  refuses a send the Tempo account cannot cover with `Funder.SourceBalanceError` before signing.
  `StargateRoute.tempoUsdce` configures USDC.e on Tempo mainnet to native USDC on Base.
- 52fc48d: Add `balance` and `defer` to the Tempo `autoSwap` options, next to `spendLimit`. `balance` reads the
  payer's token balances: a payer that holds the requested token gets an `available` receipt and no
  swap, only inputs it holds the maximum input of are offered, and a payment no input can fund is
  refused before signing with a `Funder.NoRouteError` whose cause says why each input was skipped, a
  `Funder.SourceBalanceError` or a `Funder.FundingLimitError` with `setting: 'spendLimit'`. `defer`
  returns `true` to leave a payment to another settlement, such as a machine token. `FundingLimitError`
  gains `setting`, which defaults to `'maxFundingSpend'`.

### Patch Changes

- 75a86da: Follow up the unreleased refusal, ranking, and Tempo auto-swap changes. `Funder.cheapestRefusal`
  takes an optional `asset` and never compares amounts in different assets, which have unrelated
  units. `Payment.fund.ErrorType` lists `Funder.SourceBalanceErrorType` and
  `Funder.FundingLimitErrorType`, which custom funders may throw. Tempo auto-swap compares an input's
  balance and spending limit in that input's own decimals, offers an input in another currency
  unchecked rather than bound it at parity, and reports cancellation over a malformed `defer` answer.
  Funders report route failures in route order rather than completion order. A provider fee outside `amountIn` is documented as the quoted fee, which ranks the
  route.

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
