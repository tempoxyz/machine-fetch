---
"machine-fetch": patch
---

Make a crash between broadcast and the saved reference reconcilable. `CrossChain.Route.submit` now receives `saveReference(reference)`, which persists a reference known before broadcasting, such as a signed transaction's hash, on the operation, so `status` can find the submission even if the process dies before `submit` returns.
