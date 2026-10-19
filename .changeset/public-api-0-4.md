---
'machine-fetch': minor
---

Unify the public API before the first open-source release. Every factory is now named
`<scope><Kind>` for the interface it returns, and `operationId` is the only name for a payment's
identity.

Breaking changes from 0.3.0:

| 0.3.0 | 0.4.0 |
| --- | --- |
| `tempoDex`, `evmFund`, `crossChainFund` | `tempoDexFunder`, `evmFunder`, `crossChainFunder` |
| `TempoDexOptions`, `EvmFundOptions`, `CrossChainFundOptions` | `TempoDexFunderOptions`, `EvmFunderOptions`, `CrossChainFunderOptions` |
| `privySwap`, `privyRoute`, `relayProtocol`, `RelayProtocolOptions` | `privyEvmRoute`, `privyCrossChainRoute`, `relayProtocolRoute`, `RelayProtocolRouteOptions` |
| `extension` | `mppxExtension` |
| `tempoOusd(account)`, `baseUsdc(account)` | `tempoOusdAccount(owner)`, `baseUsdcAccount(owner)` |
| `EvmAccount { account }` | `EvmTokenAccount { owner }` |
| `attemptId`, `withAttempt(id)` | `operationId`, `withOperation(id)`, in `PaymentContext`, events, `EvmQuoteRequest`, and `preparePayment` |
| `CrossChainRequest.id` | `CrossChainRequest.operationId` |
| `CrossChainOperationStore` without `list` | `list()` is required |
| `LocalStorageStoreOptions.storage` with `getItem`, `setItem`, `removeItem` | also needs `key` and `length` |

Added:

- A `payer` option on `machineFetch`, `mppxFetch`, `x402Fetch`, and `mppxExtension`, so funders
  that deliver funds to an account reject a payment signed by another before any funds move.
- `list()` on every built-in operation store, to reconcile saved operations with `recover`.
- `tempoOusdToken()`, and exported `PolicyErrorCode`, `FundingErrorCode`, `RelayStep`,
  `RelayItem`, `RelayTx`, and `RelayProtocolCurrencyAmount`.
- Support for `mppx` 0.13.

Changed:

- `fileStore()` throws `OperationStoreError` when it cannot create its directory.
- The package no longer ships source maps, which referenced unpublished sources.
- Error codes and event types are documented as open: minor releases may add values.
