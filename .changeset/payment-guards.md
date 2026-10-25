---
"machine-fetch": minor
---

Pay at most once per operation: Mppx paid retries default to one, a second payment under an `operationId` needs `allowRepay`, and only `charge` intents pass policy. A currency `maxPayment` now trusts only the `currency` and `decimals` a funder vouches for with `Funder.Resolution`, `MppxFetch.client` rejects a polyfilled `globalThis.fetch`, and `MppxFetch.createCredential` gates signing for hosts that drive Mppx directly.
