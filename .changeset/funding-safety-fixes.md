---
'machine-fetch': minor
---

Fix funding edge cases found in review.

- Release cross-chain claims that expire or are cancelled before submission through a new optional
  `CrossChainOperationStore.release`, implemented by every built-in store, so their IDs can be
  retried. Expiry or cancellation after the store shows no saved operation, and before a claim, is a
  plain failure instead of `CrossChainRecoveryError`.
- Encode cross-chain requirement keys as JSON so colon-containing networks and resources cannot
  collide. Breaking: the key passed to the ID resolver changes format, so applications that derived
  operation IDs from it must reconcile in-flight operations before upgrading. Operations saved with
  the earlier colon-delimited key still reconcile under their original IDs.
- `tempoDex` accepts `{ address, currency }` tokens, stops labeling every output as USD, honors
  `sameCurrencyOnly` when choosing swap inputs, and disables auto-swap when none are eligible or
  when the payment token is not USD, because Mppx always appends its USD defaults.
- `evmFund` ranks cross-currency candidates deterministically and reports an expired funding
  deadline as `FundingError` instead of `NoRouteError`.
- Deliver `onEvent` observers asynchronously so they never delay payment.
- Normalize x402 requirements identically in the Mppx and x402 adapters.
- `fileStore` uses asynchronous I/O and stores numbered generations whose single reference file
  holds either a reference or a release marker, so the two cannot race. Generation 0 keeps the
  original file names, so existing directories and earlier-version workers share its claims.
  Built-in stores report every failure as the new `OperationStoreError`, preserving the original
  error as `cause`, and reject empty or NUL-containing references.
  `localStorageStore` storage overrides must implement `removeItem`.
