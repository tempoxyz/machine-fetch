---
"machine-fetch": patch
---

The custom funder example now matches only Tempo charges in integrator-configured tokens and returns a `Funder.Resolution` that vouches for their `currency` and `decimals`, so a currency `maxPayment` applies to it.
