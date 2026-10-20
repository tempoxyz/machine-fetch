---
"machine-fetch": patch
---

Reject Tempo auto-swap and Mppx machine-token payments under `maxFundingSpend` instead of silently allowing unbounded debits, and keep the built-in Tempo context out of a CLI extension's `compose`.
