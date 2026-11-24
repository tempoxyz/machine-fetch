---
"machine-fetch": minor
---

Removed `MppxFetch` and the built-in Tempo auto-swap funder: mppx's own client now enforces `maxPayment`, budgets and receipts, and swaps Tempo stablecoins with `tempo.charge({ autoSwap })`. Added `MppxFunder.from`, which passes machine-fetch funders to mppx's `funders` option.
