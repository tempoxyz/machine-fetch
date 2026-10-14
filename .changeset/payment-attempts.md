---
'machine-fetch': minor
---

Give every paid request an attempt ID and signal, type funder credential context by payment
client, make payment plans opaque, add stable error codes, and validate policy and challenges
strictly.

Migration:

| Before | After |
| --- | --- |
| `maxPayment: 100_000n` | `maxPayment: [{ network, asset, amount: 100_000n }]` or `{ amount, currency }`; unlisted assets are rejected |
| `FundingSpend` | `AssetAmount` |
| `CrossChainRecoveryError` from `machine-fetch/funders/cross-chain` | `FundingRecoveryError` from `machine-fetch`, with `operationId`, optional `reference`, and code `RECOVERY_REQUIRED` |
| `crossChainFund({ operationId })`, `privySwap({ operationId })`, `PrivySwapOptions` | removed; funding is keyed by the request's attempt ID: persist it and retry with `fetchPaid.withAttempt(id)` |
| Receipt `network`, `assetIn`, `assetOut`, `amountIn`, `amountOut`, `quotedAmountIn` | `available`: `network`, `asset`, `amount`; `acquired`: `input { network, asset, quotedAmount, amount? }`, `output { network, asset, amount }` |
| `tempoDex({ inputs })` returning `Funder` | `tempoDex({ preferredInputs })` returning `Funder<TempoDexContext>`, usable with Mppx only |
| `BoundPaymentClient.fetch(input, init)`; `beforePayment(requirement, { signal? })` | `fetch(input, init, context)` passing that exact `PaymentContext` to `beforePayment(requirement, context)` |
| `FundContext { policy, signal }` | adds `attemptId`; events also carry `attemptId` |
| `Funder`, `PaymentClient`, `PaymentPreparation` with `context: unknown` | generic over the context type; x402 accepts funders without context only |
| `relayProtocol` `guarantees(quote, request)`, `submit(quote, request)` | `guarantees({ quote, request })`, `submit({ quote, limits, request })` |
| `evmRoute(route)` returning the input type; `EvmExecuteRequest.account` | returns `EvmRoute`; `EvmQuoteRequest` gains `account` and `attemptId` |
| Hand-built or copied `PaymentPlan` | only plans returned by `planPayment` can be funded |
| `ensureBalance({ policy: PaymentPolicy })` | `policy: FundingPolicy`; `maxPayment` is rejected |
| Errors without codes; `TypeError` for invalid options | `code` on every error; invalid options throw code `INVALID_CONFIGURATION` |

Also:

- A currency `maxPayment` is evaluated only with `currency` and `decimals` from a matching funder's
  `resolve`; otherwise the payment is rejected with `INVALID_PAYMENT`. Use asset limits for
  payments no funder resolves, such as direct Mppx or Stripe payments.
- A disposed wrapper or x402 binding rejects with code `DISPOSED`; a bound x402 client rejects
  credential creation outside its binding.
- `deadlineSeconds` must be from 1 to 86400, `sameCurrencyOnly` a boolean, and payment decimals an
  integer from 0 to 255.
- Challenge amounts must be canonical decimal integer strings, EVM networks canonical
  `eip155:<chainId>`, and Mppx chain IDs positive safe integers; otherwise code `INVALID_PAYMENT`.
- EVM funding raises `FundingRecoveryError` when verification fails after a route has executed.
- Cross-chain requirement keys include the payment intent, and keys from earlier versions are no
  longer reconciled by payment funding: reconcile in-flight operations before upgrading. Stores
  reject records that do not match the operation schema.
