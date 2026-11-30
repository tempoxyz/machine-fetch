---
"machine-fetch": patch
---

`StargateRoute` checks cancellation again after signing and after saving the transaction hash, so a request cancelled meanwhile broadcasts nothing. Reconciling an operation read without a reference rereads it before accepting a `refunded` or `actionRequired` status, and polls again with a reference another worker saved since, only when the reread operation is the same claim. `RelayProtocolRoute` rejects orders whose addresses are not spelled `0x` and 40 hex digits, or whose `extraData` is not even-length `0x` hex.
