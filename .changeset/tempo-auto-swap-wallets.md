---
"machine-fetch": minor
---

Tempo auto-swap now enforces `maxFundingSpend` through Mppx's `maxAmountIn` instead of rejecting it, always sends Mppx an exact input allowlist (`fallback: false`), adds `autoSwap: { tokens, only: true }` and OUSD to the default inputs, and reports an `acquired` funding receipt for a swap a `balance` reader proved necessary. A failed read of a swap input now skips that input, `spendLimit` is also checked for the requested token, a configured token with no TIP-20 address is rejected, and the Tempo funder implements `Funder.quote`.
