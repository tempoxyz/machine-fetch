---
'machine-fetch': minor
---

`extension().preparePayment` accepts a caller-chosen `attemptId` and returns the funder's `funding`
receipt beside `credentialContext`. Hosts that drive Mppx themselves can persist the attempt ID and
recover cross-chain funding interrupted by a crash.
