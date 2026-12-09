---
"machine-fetch": patch
---

Sized the gas fee of Stargate and Relay Protocol quotes on Tempo by preparing the transaction the source client signs, so a client that fills more gas than an estimate, such as one signing with an access key, no longer fails with `gas exceeds the quoted fee`. A built-in route that refuses a submission before signing now releases the claim and fails with a plain `Funder.FundingError` instead of `Funder.FundingRecoveryError`.
