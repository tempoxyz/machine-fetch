---
"machine-fetch": patch
---

Release an operation ID through the payment client's `paymentFailed` hook only while the failed payment still owns it, and keep in-flight reservations apart from the bounded paid set. A forged plan's error now names `Payment.plan`.
