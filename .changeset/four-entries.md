---
"machine-fetch": minor
---

**Breaking:** the package has four entry points instead of eleven. `machine-fetch/cross-chain`, `machine-fetch/relay`, `machine-fetch/stargate`, `machine-fetch/privy`, `machine-fetch/stores/memory`, `machine-fetch/stores/local-storage`, and `machine-fetch/stores/file` are merged into `machine-fetch/evm`, which now exports `CrossChain`, `CrossChainFunder`, `OperationStore`, `RelayProtocolRoute`, `StargateRoute`, `PrivyRoute`, `MemoryStore`, `LocalStorageStore`, and `FileStore` beside `Evm`, `EvmFunder`, and `EvmRoute`; the modules and their members are unchanged, so only import paths move. Every module stays tree-shakable: a bundle that imports `MemoryStore` alone includes neither route. Outside Node.js, `machine-fetch/evm` resolves to a build whose `FileStore.create` throws `Errors.InvalidConfigurationError`.

Removed `MppxFetch.createCredential` and `MppxFetch.CredentialClient`. A host that drives mppx itself calls `MppxFetch.extension(options).preparePayment({ challenge, operationId })` and signs with the returned `credentialContext`, which also returns the funding receipt.

Added `Payment.requirementKey({ requirement })`, the identity of a payment's terms that cross-chain operations record, so a host can persist an `operationId` and reuse it only for the same payment.

The package no longer ships TypeScript sources, source maps, declaration maps, or `SPEC.md`.
