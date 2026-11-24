---
"machine-fetch": patch
---

The mppx adapter now reads a challenge as x402 only when mppx translated it from an x402 response, requires Tempo and EVM challenges to name `methodDetails.chainId`, and counts a Tempo push payment as paid when credential creation fails. x402 schemes other than `exact` are rejected as non-charge payments, and Relay status no longer reads a deposit-address quote's order deadline.
