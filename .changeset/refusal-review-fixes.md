---
"machine-fetch": patch
---

Follow up the unreleased refusal, ranking, and Tempo auto-swap changes. `Funder.cheapestRefusal`
takes an optional `asset` and never compares amounts in different assets, which have unrelated
units. `Payment.fund.ErrorType` lists `Funder.SourceBalanceErrorType` and
`Funder.FundingLimitErrorType`, which custom funders may throw. Tempo auto-swap compares an input's
balance and spending limit in that input's own decimals, and reports cancellation over a malformed
`defer` answer. A provider fee outside `amountIn` is documented as the quoted fee, which ranks the
route.
