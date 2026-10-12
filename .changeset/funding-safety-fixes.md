---
'machine-fetch': minor
---

Fix funding edge cases found in review.

- Release cross-chain claims that expire or are cancelled before submission through a new optional
  `CrossChainOperationStore.release`, implemented by every built-in store, so their IDs can be
  retried. Expiry or cancellation before a claim is a plain failure instead of
  `CrossChainRecoveryError`.
- Encode cross-chain requirement keys as JSON so colon-containing networks and resources cannot
  collide.
- `tempoDex` accepts `{ address, currency }` tokens, stops labeling every output as USD, and honors
  `sameCurrencyOnly` when choosing swap inputs.
- `evmFund` ranks cross-currency candidates deterministically and reports an expired funding
  deadline as `FundingError` instead of `NoRouteError`.
- Deliver `onEvent` observers asynchronously so they never delay payment.
- Normalize x402 requirements identically in the Mppx and x402 adapters.
- `fileStore` uses asynchronous I/O; built-in stores throw the new `OperationStoreError`.
  `localStorageStore` storage overrides must implement `removeItem`.
