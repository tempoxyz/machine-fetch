---
"machine-fetch": minor
---

Add `balance` and `defer` to the Tempo `autoSwap` options, next to `spendLimit`. `balance` reads the
payer's token balances: a payer that holds the requested token gets an `available` receipt and no
swap, only inputs it holds the maximum input of are offered, and a payment no input can fund is
refused before signing with a `Funder.NoRouteError` whose cause says why each input was skipped, a
`Funder.SourceBalanceError` or a `Funder.FundingLimitError` with `setting: 'spendLimit'`. `defer`
returns `true` to leave a payment to another settlement, such as a machine token. `FundingLimitError`
gains `setting`, which defaults to `'maxFundingSpend'`.
