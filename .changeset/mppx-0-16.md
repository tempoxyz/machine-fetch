---
"machine-fetch": patch
---

Supported mppx 0.16. The mppx peer range is now `>=0.13.6 <0.17`. `MachineFetch.create` also rejects mppx 0.16's `identity` option (formerly `attestation`), which belongs to `MppxFetch.client`.
