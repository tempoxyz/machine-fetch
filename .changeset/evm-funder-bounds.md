---
"machine-fetch": minor
---

`EvmFunder.create` now enforces `maxFundingSpend` on bounded routes (`enforcesFundingSpend: true`), caps same-currency quotes at the payment amount plus `maxSlippageBps`, and raises `Funder.FundingRecoveryError` when a bounded route reports spending more than `maxAmountIn`. Its `resolve` vouches only for configured token `currency` and `decimals`, and each acquisition, including the wait for the account lock, times out after the funding deadline plus `timeoutMs`, releasing the lock.
