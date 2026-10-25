---
"machine-fetch": patch
---

Cross-chain funding now bounds a same-currency route's maximum input by the output plus slippage at parity (plus the provider fees it declares), treats a bounded route that reports spending above its maximum as needing reconciliation, and fails a claim cancelled before submission with a plain `Funder.FundingError` once it is released. The Relay route saves its request ID before signing, reports a request with no deposit as `refunded` once its order deadline passes, and refuses orders whose refunds do not go to the sender or close before the order.
