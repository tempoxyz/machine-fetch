---
"machine-fetch": minor
---

Breaking naming pass: durations are milliseconds with an `Ms` suffix (`deadlineSeconds` → `deadlineMs`, `defaultDeadlineSeconds` → `defaultDeadlineMs`, Stargate `quoteTtlSeconds` → `quoteTtlMs`) and timestamps are Unix milliseconds with an `At` suffix (route requests' `deadline` → `deadlineAt`; EVM and cross-chain quotes' `expiresAt` are now milliseconds,; stored operations keep record format 1 in Unix seconds, with the exact milliseconds alongside). `Policy.Money` and `Evm.amount` take `value` instead of `amount`, `FileStore.create` takes `{ directory }`, `'provider-managed'` is `'providerManaged'`, and `Evm.amount.Parameters`, `Evm.tokenAccount.Parameters`, and `PrivyRoute.SwapParameters` are `Evm.amount.Options`, `Evm.tokenAccount.Options`, and `PrivyRoute.SwapRequest`.
