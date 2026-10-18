---
'machine-fetch': minor
---

`PaymentContext` accepts an optional `payer`, the account that will sign the credential, through
`fundPayment` and `extension().preparePayment`. `crossChainFund` and `evmFund` reject a payment
whose payer is not their destination or funding account before any funds move, instead of funding
an account that cannot pay.
