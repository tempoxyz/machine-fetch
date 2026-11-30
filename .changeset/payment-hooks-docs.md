---
"machine-fetch": patch
---

Clarified the `Payment.Hooks` `paymentFailed` reference: a client that may have sent the payment while signing does not call it. Dropped references to the removed Tempo auto-swap funder from the `Payment.Client` and `Funder.FundingLimitError` references.
