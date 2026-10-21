---
"machine-fetch": minor
---

Report why routes refused to fund, with the amounts. `Funder.FundingLimitError` names the asset
whose maximum debit exceeded `maxFundingSpend`, with `required` and `limit`;
`Funder.SourceBalanceError`, an `InsufficientFundsError`, names the source asset a route found
short, with `required` and `held`. Cross-chain funding now records a `FundingLimitError` for each
bounded quote over a ceiling among the `NoRouteError` causes, where it previously dropped the quote
without a cause. `Funder.cheapestRefusal(error, type?)` returns the refusal needing the least, so an
application can tell the user which limit to raise or how much to add.
