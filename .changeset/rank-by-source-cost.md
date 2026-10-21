---
"machine-fetch": minor
---

Rank cross-chain routes by what they cost in the source asset: `amountIn` plus every `provider` fee
in the source asset that is not `includedInAmountIn`. Ranking used `amountIn` alone, so a route
with a separate flat fee, such as Stargate's LayerZero messaging fee, could win while debiting more.
Gas maxima and fees in other assets still do not count. A route that declares its provider fee
outside `amountIn` may now lose to one it used to beat.
