---
"machine-fetch": patch
---

Review follow-ups for the operation stores, funders, and adapters:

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
