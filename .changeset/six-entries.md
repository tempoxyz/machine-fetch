---
"machine-fetch": minor
---

**Breaking:** the package has six entry points instead of eleven. `machine-fetch/relay`, `machine-fetch/stargate`, and `machine-fetch/privy` are merged into `machine-fetch/cross-chain`, and `machine-fetch/stores/memory`, `machine-fetch/stores/local-storage`, and `machine-fetch/stores/file` into `machine-fetch/stores` with `OperationStore`, which moves there from `machine-fetch/cross-chain`; modules and members are unchanged, so only import paths move. Every module stays tree-shakable, and outside Node.js `FileStore.create` from `machine-fetch/stores` throws `Errors.InvalidConfigurationError`.

Added `Payment.requirementKey({ requirement })`, the identity of a payment's terms that cross-chain operations record, so a host can confirm that a retry after a crash is for the same payment as the `operationId` it saved.

The package no longer ships TypeScript sources, source maps, declaration maps, or `SPEC.md`.
