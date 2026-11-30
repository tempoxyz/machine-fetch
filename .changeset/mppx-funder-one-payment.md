---
"machine-fetch": minor
---

`MppxFunder.from` takes `zone`, the `zone` of mppx's `tempo.charge`, and skips funding charges mppx pays from that Zone's balance. `MppxFunder` and `MppxFunder.requirement` reject challenges whose amount or EVM network is not canonical with `Policy.InvalidPaymentError`, and a payment whose challenge expired during funding no longer uses up its operation ID. The examples and guides set `maxPaymentRetries: 1` so an mppx client funds and signs one payment per request, and the access-key swap example keeps mppx's parity cap on the swap.
