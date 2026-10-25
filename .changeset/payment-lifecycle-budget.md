---
"machine-fetch": minor
---

Added `authorize` and `Budget.create` to cap spend across concurrent payments, the `onPaymentComplete` observer and `MachineFetch.receipt` for MPP and x402 receipts, and `Payment.quote` with the optional `Funder.quote`. Signing failures now fire `onPaymentFailed`, and x402 spend-control rejections raise `Policy.LimitExceededError`. Breaking: protocol clients' `bind` receives `{ beforePayment, paymentFailed }`, plans carry `trusted`, and `onPaymentFailed` events carry `credentials`.
