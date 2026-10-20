---
"machine-fetch": patch
---

Reject Tempo auto-swap under `maxFundingSpend` instead of silently disabling it, bound Mppx machine-token payments by `maxFundingSpend`, and keep the built-in Tempo context out of a CLI extension's `compose`.
