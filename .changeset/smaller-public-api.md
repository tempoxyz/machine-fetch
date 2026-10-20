---
"machine-fetch": patch
---

Shrink the public API toward viem, ox, and Mppx conventions. Breaking:

- Errors have no `code`. Narrow with `instanceof` or on `name`; `Errors.Code`, `Policy.ErrorCode`, and `Funder.ErrorCode` are removed. `Funder.FundingError` takes an optional `hint`.
- `fetchPaid.withOperation(id)(url, init)` is now `fetchPaid(url, { ...init, operationId: id })`. `operationId` is never sent upstream.
- Policy fields are flat options: `MachineFetch.create({ methods, maxPayment, maxSlippageBps })` instead of `policy: { ... }`. The same applies to `MachineFetch.from`, `X402Fetch.from`, `MppxFetch.extension`, `Payment.plan`, and `CrossChainFunder.create(...).ensureBalance`.
- `Presets` and `machine-fetch/presets` are removed. Use `Evm.tokenAccount({ token: usdc, chainId: base.id, owner })` with tokens from `viem/tokens`.
- No longer exported: root `MaybePromise`, `Policy.Resolved` (use `Funder.Context['policy']`), `RelayProtocolRoute.Tx`, `Step`, `Item`, and `CurrencyAmount`, and Privy SDK mirror types other than `PrivyRoute.Client` and `PrivyRoute.Options`.
