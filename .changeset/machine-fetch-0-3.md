---
'machine-fetch': minor
---

Rebuild machine-fetch around explicit funders, durable cross-chain funding, and per-request
payment attempts.

Added:

- `planPayment` and `fundPayment` to inspect and fund a payment before credentials are created.
  Only plans returned by `planPayment` can be funded.
- `crossChainFund` for exact-output funding across networks with durable operation stores
  (`memoryStore`, `localStorageStore`, `fileStore`), per-asset `maxFundingSpend` limits,
  `ensureBalance` replenishment, and status-only `recover`.
- Routes: `relayProtocol` with application-owned signing, and provider-managed `privySwap` and
  `privyRoute`.
- `tempoDex` for Tempo auto-swaps through Mppx, an Mppx CLI `extension`, a custom Fetch
  transport for `x402Fetch`, and the `tempoOusd`/`baseUsdc` presets.
- A per-request `PaymentContext { attemptId, signal }` passed to every hook, funder, and event.
  `fetchPaid.withAttempt(id)` uses a caller-chosen attempt ID; persist it to recover funding
  interrupted by a crash.
- A stable `code` on every error, and `FundingRecoveryError { operationId, reference? }` whenever
  funds may have moved.
- Credential context typed by payment client: x402 rejects funders that return context at compile
  time.

Breaking changes from 0.2.2:

| 0.2.2 | 0.3 |
| --- | --- |
| `machine-fetch/mppx`, `machine-fetch/x402`, `machine-fetch/evm` | `machine-fetch/adapters/mppx`, `machine-fetch/adapters/x402`, `machine-fetch/funders/evm`; shared types in `machine-fetch/interfaces` and `machine-fetch/interfaces/evm` |
| `machineFetch({ payment, sources })` | `machineFetch({ client, funders })` |
| `PaymentSource`, `PaymentSourceContext` | `Funder`, `FundContext` (adds `attemptId` and `signal`) |
| `evmPayWith`, `defineEvmRoute` | `evmFund`, `evmRoute` |
| `EvmRouteQuote`, `EvmRouteQuoteParameters`, `EvmRouteExecutionParameters` | `EvmQuote`, `EvmQuoteRequest` (with `account` and `attemptId`), `EvmExecuteRequest` |
| `normalizeMppxChallenge`, `normalizeX402Payment` | `mppxRequirement`, `x402Requirement` |
| `maxPayment: 100_000n` | `maxPayment: [{ network, asset, amount: 100_000n }]`; payments in unlisted assets are rejected |
| `FundingReceipt { source, network, assetIn, amountIn, assetOut, amountOut }` | `{ status: 'available', network, asset, amount }` or `{ status: 'acquired', route, input: { network, asset, quotedAmount, amount? }, output: { network, asset, amount }, reference? }` |
| `BoundPaymentClient.fetch(input, init)`, `beforePayment(requirement)` | `fetch(input, init, context)`, `beforePayment(requirement, context)` |
| Events without correlation | every `MachineFetchEvent` carries `attemptId` |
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

Requires Node 22+, `mppx` 0.12, and `viem` 2.57.1+. Documentation is now plain Markdown in the
repository.
